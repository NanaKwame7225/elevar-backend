/**
 * Elevar Music Academy — large-file upload + download routes
 * Works with Cloudflare R2, Backblaze B2, or AWS S3 (any S3-compatible storage).
 *
 * INSTALL
 *   npm i @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
 *
 * ENV VARS
 *   S3_ENDPOINT    R2:  https://<ACCOUNT_ID>.r2.cloudflarestorage.com
 *                  B2:  https://s3.<region>.backblazeb2.com
 *                  S3:  (leave unset)
 *   S3_REGION      R2: auto   |  B2/S3: your region
 *   S3_BUCKET      bucket name
 *   S3_ACCESS_KEY  access key id
 *   S3_SECRET_KEY  secret access key
 *
 * MOUNT (in server.js, next to your other routes)
 *   const { uploadsRouter, deleteStoredFile } = require('./routes/uploads');
 *   app.use('/api/uploads', uploadsRouter);
 *   app.get('/api/courses/:id/download-url', auth, courseDownloadUrl);   // exported below
 *
 * BUCKET CORS (set once in the R2/B2/S3 dashboard; replace the origin with your GitHub Pages URL)
 *   [{
 *     "AllowedOrigins": ["https://YOURNAME.github.io"],
 *     "AllowedMethods": ["GET", "PUT"],
 *     "AllowedHeaders": ["*"],
 *     "ExposeHeaders": ["ETag"],
 *     "MaxAgeSeconds": 3600
 *   }]
 *
 * ASSUMPTIONS ABOUT YOUR EXISTING CODE — adjust the three requires/stubs below to match:
 *   - `auth` middleware sets req.user = { id, role, level, instrument }
 *   - Course mongoose model with: title, description, level, instrument,
 *     fileName, fileSize, fileKey (NEW), contentType (NEW), uploadedBy
 *   - notifyStudents(level, instrument, message) sends your existing SMS
 */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const {
  S3Client, CreateMultipartUploadCommand, UploadPartCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
  GetObjectCommand, DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const auth = require('../middleware/auth');          // <-- your JWT middleware
const Course = require('../models/Course');          // <-- your Course model
const { notifyStudents } = require('../utils/sms');  // <-- your SMS helper

const BUCKET = process.env.S3_BUCKET;
const s3 = new S3Client({
  region: process.env.S3_REGION || 'auto',
  endpoint: process.env.S3_ENDPOINT || undefined,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY
  }
});

/* Pending uploads live in MongoDB so they survive server restarts. */
const UploadSession = mongoose.model('UploadSession', new mongoose.Schema({
  s3UploadId: String,
  key: String,
  meta: Object,
  fileName: String,
  fileSize: Number,
  contentType: String,
  createdBy: String,
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 } // auto-clean after 7 days
}));

function managerOnly(req, res, next){
  if (req.user.role !== 'manager') return res.status(403).json({ error: 'Managers only' });
  next();
}
const router = express.Router();
router.use(auth, managerOnly);

/* 1. Start a multipart upload */
router.post('/init', async (req, res) => {
  try {
    const { kind, title, description, level, instrument, fileName, fileSize, contentType } = req.body;
    if (!fileName || !fileSize) return res.status(400).json({ error: 'Missing file details' });
    if (kind === 'course' && (!title || !level || !instrument)){
      return res.status(400).json({ error: 'Title, level and instrument are required' });
    }
    const safeName = String(fileName).replace(/[^\w.\- ]+/g, '_');
    const key = `${kind || 'course'}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safeName}`;

    const out = await s3.send(new CreateMultipartUploadCommand({
      Bucket: BUCKET, Key: key, ContentType: contentType || 'application/octet-stream'
    }));
    const session = await UploadSession.create({
      s3UploadId: out.UploadId, key, fileName, fileSize,
      contentType: contentType || 'application/octet-stream',
      meta: { kind, title, description, level, instrument },
      createdBy: req.user.id
    });
    res.json({ uploadId: session._id });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not start upload' }); }
});

/* 2. Signed URL for one chunk (browser PUTs the bytes straight to storage) */
router.post('/part-url', async (req, res) => {
  try {
    const { uploadId, partNumber } = req.body;
    const s = await UploadSession.findById(uploadId);
    if (!s) return res.status(404).json({ error: 'Upload not found' });
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000){
      return res.status(400).json({ error: 'Bad part number' });
    }
    const url = await getSignedUrl(
      s3,
      new UploadPartCommand({ Bucket: BUCKET, Key: s.key, UploadId: s.s3UploadId, PartNumber: partNumber }),
      { expiresIn: 60 * 60 } // 1 hour per chunk
    );
    res.json({ url });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not sign part' }); }
});

/* 3. Finish: stitch chunks together, save the Course, notify students */
router.post('/complete', async (req, res) => {
  try {
    const { uploadId, parts } = req.body;
    const s = await UploadSession.findById(uploadId);
    if (!s) return res.status(404).json({ error: 'Upload not found' });

    const ordered = [...parts].sort((a, b) => a.PartNumber - b.PartNumber)
      .map(p => ({ PartNumber: p.PartNumber, ETag: p.ETag }));
    await s3.send(new CompleteMultipartUploadCommand({
      Bucket: BUCKET, Key: s.key, UploadId: s.s3UploadId,
      MultipartUpload: { Parts: ordered }
    }));

    const course = await Course.create({
      title: s.meta.title,
      description: s.meta.description || '',
      level: s.meta.level,
      instrument: s.meta.instrument,
      fileName: s.fileName,
      fileSize: s.fileSize,
      fileKey: s.key,
      contentType: s.contentType,
      uploadedBy: s.createdBy
    });
    await UploadSession.deleteOne({ _id: s._id });

    // Don't fail the upload if SMS has a problem
    try {
      await notifyStudents(course.level, course.instrument,
        `Elevar Music Academy: new ${course.instrument} material "${course.title}" is available.`);
    } catch (e) { console.error('SMS notify failed', e.message); }

    res.json({ ok: true, course });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not finish upload' }); }
});

/* 4. Cancel and free the partial data in storage */
router.post('/abort', async (req, res) => {
  try {
    const s = await UploadSession.findById(req.body.uploadId);
    if (s){
      await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: s.key, UploadId: s.s3UploadId }));
      await UploadSession.deleteOne({ _id: s._id });
    }
    res.json({ ok: true });
  } catch (err) { console.error(err); res.json({ ok: true }); }
});

/* 5. Signed download link (students: only their own level + instrument) */
async function courseDownloadUrl(req, res) {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Not found' });

    if (req.user.role !== 'manager' &&
        (course.level !== req.user.level || course.instrument !== req.user.instrument)) {
      return res.status(403).json({ error: 'This material is not for your level/instrument' });
    }
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: BUCKET, Key: course.fileKey,
        ResponseContentDisposition: `attachment; filename="${course.fileName.replace(/"/g, '')}"`
      }),
      { expiresIn: 60 * 60 * 6 } // 6 hours, enough for a slow 100 GB download to start and finish
    );
    res.json({ url });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Could not create download link' }); }
}

/* Call this from your existing DELETE /courses/:id so storage doesn't keep orphaned files */
async function deleteStoredFile(key) {
  if (!key) return;
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

module.exports = { uploadsRouter: router, courseDownloadUrl, deleteStoredFile };
