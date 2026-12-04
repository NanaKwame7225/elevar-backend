/**
 * Large-file course storage using S3-compatible object storage.
 * The browser uploads parts directly to storage; the API only coordinates
 * multipart sessions and issues short-lived, user-scoped signed URLs.
 */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const {
  S3Client, CreateMultipartUploadCommand, UploadPartCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
  GetObjectCommand, HeadObjectCommand, DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { requireAuth, requireRole, requireApproved } = require('../middleware/auth');
const Course = require('../models/Course');
const Exam = require('../models/Exam');
const { sendSMS, templates } = require('../utils/sms');
const User = require('../models/User');

const BUCKET = process.env.S3_BUCKET;
const R2_MAX_UPLOAD_BYTES = 5 * 1024 ** 4 - 5 * 1024 ** 3; // Cloudflare R2 multipart maximum: 4.995 TiB
const MAX_UPLOAD_BYTES = Math.min(Number(process.env.MAX_UPLOAD_BYTES || R2_MAX_UPLOAD_BYTES), R2_MAX_UPLOAD_BYTES);
const MAX_PARTS = 10000;
const URL_TTL_SECONDS = 60 * 60;

const s3Config = { region: process.env.S3_REGION || 'auto' };
if (process.env.S3_ENDPOINT) {
  s3Config.endpoint = process.env.S3_ENDPOINT;
  s3Config.forcePathStyle = true;
}
if (process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY) {
  s3Config.credentials = {
    accessKeyId: process.env.S3_ACCESS_KEY,
    secretAccessKey: process.env.S3_SECRET_KEY
  };
}
const s3 = new S3Client(s3Config);

const uploadSessionSchema = new mongoose.Schema({
  s3UploadId: { type: String, required: true },
  key: { type: String, required: true, unique: true },
  meta: { type: mongoose.Schema.Types.Mixed, default: {} },
  fileName: { type: String, required: true },
  fileSize: { type: Number, required: true },
  contentType: { type: String, default: 'application/octet-stream' },
  createdBy: { type: String, required: true },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 }
});
const UploadSession = mongoose.models.UploadSession ||
  mongoose.model('UploadSession', uploadSessionSchema);

function requireStorageConfig() {
  if (!BUCKET) throw new Error('S3_BUCKET is not configured');
  if (!process.env.S3_ACCESS_KEY || !process.env.S3_SECRET_KEY) {
    throw new Error('S3_ACCESS_KEY and S3_SECRET_KEY are not configured');
  }
}
function safeFileName(value) {
  return String(value || 'download').replace(/[\\/\r\n"]/g, '_').slice(0, 240);
}
function ownedSessionQuery(uploadId, userId) {
  return { _id: uploadId, createdBy: String(userId) };
}

const router = express.Router();
router.use(requireAuth, requireApproved);

router.post('/init', async (req, res) => {
  let storageUploadId;
  let key;
  try {
    requireStorageConfig();
    const { kind = 'course', title, description, level, instrument, fileName, fileSize, contentType, examId, questionId } = req.body || {};
    const size = Number(fileSize);
    if (!['course', 'exam-answer'].includes(kind)) return res.status(400).json({ error: 'Unsupported upload type' });
    if (kind === 'course' && req.user.role !== 'manager') return res.status(403).json({ error: 'Only managers can upload course materials' });
    if (kind === 'exam-answer') {
      if (req.user.role !== 'student') return res.status(403).json({ error: 'Only students can upload exam answers' });
      const exam = await Exam.findById(examId);
      if (!exam || exam.level !== req.user.level || exam.instrument !== req.user.instrument) return res.status(404).json({ error: 'Exam not found for your assigned level and instrument' });
      const question = exam.questions.find(q => String(q._id) === String(questionId) && q.type === 'file');
      if (!question) return res.status(400).json({ error: 'Invalid file-upload question' });
    }
    if (!fileName || !Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: 'Invalid file name or file size. Maximum supported size is 4.995 TiB (Cloudflare R2 limit).' });
    }
    if (kind === 'course' && (!title || !level || !instrument)) {
      return res.status(400).json({ error: 'Title, level and instrument are required' });
    }
    key = kind === 'course' ? `courses/${req.user._id}/${Date.now()}-${crypto.randomBytes(12).toString('hex')}-${safeFileName(fileName)}` : `exam-answers/${req.user._id}/${examId}/${questionId}/${Date.now()}-${crypto.randomBytes(12).toString('hex')}-${safeFileName(fileName)}`;
    const created = await s3.send(new CreateMultipartUploadCommand({
      Bucket: BUCKET, Key: key,
      ContentType: contentType || 'application/octet-stream',
      Metadata: { uploadedby: String(req.user._id), kind, ...(examId ? { examid: String(examId), questionid: String(questionId) } : {}) }
    }));
    storageUploadId = created.UploadId;
    if (!storageUploadId) throw new Error('Storage did not return an upload session');
    const session = await UploadSession.create({
      s3UploadId: storageUploadId, key, fileName: safeFileName(fileName), fileSize: size,
      contentType: contentType || 'application/octet-stream',
      meta: { kind, title, description: description || '', level, instrument, examId, questionId },
      createdBy: String(req.user._id)
    });
    res.status(201).json({ uploadId: session._id, partSizeHint: 64 * 1024 * 1024, maxParts: MAX_PARTS });
  } catch (err) {
    if (storageUploadId && key && BUCKET) {
      await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId: storageUploadId })).catch(() => {});
    }
    console.error('[uploads:init]', err);
    res.status(500).json({ error: err.message || 'Could not start upload' });
  }
});

router.post('/part-url', async (req, res) => {
  try {
    requireStorageConfig();
    const { uploadId, partNumber } = req.body || {};
    const part = Number(partNumber);
    if (!Number.isInteger(part) || part < 1 || part > MAX_PARTS) {
      return res.status(400).json({ error: 'Part number must be between 1 and 10,000' });
    }
    const session = await UploadSession.findOne(ownedSessionQuery(uploadId, req.user._id));
    if (!session) return res.status(404).json({ error: 'Upload session not found' });
    if ((session.meta.kind === 'course' && req.user.role !== 'manager') || (session.meta.kind === 'exam-answer' && req.user.role !== 'student')) return res.status(403).json({ error: 'Not authorized for this upload' });
    const url = await getSignedUrl(s3, new UploadPartCommand({
      Bucket: BUCKET, Key: session.key, UploadId: session.s3UploadId, PartNumber: part
    }), { expiresIn: URL_TTL_SECONDS });
    res.json({ url });
  } catch (err) {
    console.error('[uploads:part-url]', err);
    res.status(500).json({ error: 'Could not create upload URL' });
  }
});

router.post('/complete', async (req, res) => {
  try {
    requireStorageConfig();
    const { uploadId, parts } = req.body || {};
    const session = await UploadSession.findOne(ownedSessionQuery(uploadId, req.user._id));
    if (!session) return res.status(404).json({ error: 'Upload session not found' });
    if ((session.meta.kind === 'course' && req.user.role !== 'manager') || (session.meta.kind === 'exam-answer' && req.user.role !== 'student')) return res.status(403).json({ error: 'Not authorized for this upload' });
    if (!Array.isArray(parts) || parts.length < 1 || parts.length > MAX_PARTS) {
      return res.status(400).json({ error: 'Invalid multipart manifest' });
    }
    const seen = new Set();
    const ordered = parts.map(p => {
      const PartNumber = Number(p.PartNumber);
      const ETag = String(p.ETag || '');
      if (!Number.isInteger(PartNumber) || PartNumber < 1 || PartNumber > MAX_PARTS || !ETag || seen.has(PartNumber)) {
        throw new Error('Invalid or duplicate uploaded part');
      }
      seen.add(PartNumber);
      return { PartNumber, ETag };
    }).sort((a, b) => a.PartNumber - b.PartNumber);
    for (let i = 0; i < ordered.length; i++) {
      if (ordered[i].PartNumber !== i + 1) throw new Error('Upload manifest has missing parts');
    }

    await s3.send(new CompleteMultipartUploadCommand({
      Bucket: BUCKET, Key: session.key, UploadId: session.s3UploadId,
      MultipartUpload: { Parts: ordered }
    }));
    if (session.meta.kind === 'exam-answer') {
      await UploadSession.deleteOne({ _id: session._id });
      return res.json({ ok: true, fileRef: { fileKey: session.key, fileName: session.fileName, fileSize: session.fileSize, contentType: session.contentType, questionId: session.meta.questionId }});
    }
    const course = await Course.create({
      title: session.meta.title, description: session.meta.description || '',
      level: session.meta.level, instrument: session.meta.instrument,
      fileName: session.fileName, fileSize: session.fileSize,
      contentType: session.contentType, fileType: session.contentType,
      fileKey: session.key, uploadedBy: req.user._id
    });
    await UploadSession.deleteOne({ _id: session._id });
    try {
      const students = await User.find({
        role: 'student', status: 'approved',
        level: course.level, instrument: course.instrument
      }).select('phone');
      const recipients = students.map(s => s.phone).filter(Boolean);
      if (recipients.length) {
        await sendSMS(recipients, templates.newCourseUploaded(course.title, course.instrument, course.level));
      }
    } catch (e) { console.error('[uploads:sms]', e.message); }
    res.json({ ok: true, course });
  } catch (err) {
    console.error('[uploads:complete]', err);
    res.status(400).json({ error: err.message || 'Could not complete upload' });
  }
});

router.post('/abort', async (req, res) => {
  try {
    requireStorageConfig();
    const session = await UploadSession.findOne(ownedSessionQuery(req.body && req.body.uploadId, req.user._id));
    if (!session) return res.json({ ok: true });
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: BUCKET, Key: session.key, UploadId: session.s3UploadId
    }));
    await UploadSession.deleteOne({ _id: session._id });
    res.json({ ok: true });
  } catch (err) {
    console.error('[uploads:abort]', err);
    res.status(500).json({ error: 'Could not abort upload' });
  }
});

async function courseDownloadUrl(req, res) {
  try {
    requireStorageConfig();
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    if (req.user.role === 'student' &&
        (course.level !== req.user.level || course.instrument !== req.user.instrument)) {
      return res.status(403).json({ error: 'This material is not assigned to your level/instrument' });
    }
    if (!course.fileKey) return res.status(409).json({ error: 'This is an older library item; use the legacy download endpoint' });
    const url = await getSignedUrl(s3, new GetObjectCommand({
      Bucket: BUCKET, Key: course.fileKey,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(safeFileName(course.fileName))}`
    }), { expiresIn: 60 * 60 * 6 });
    res.json({ url, expiresIn: 60 * 60 * 6 });
  } catch (err) {
    console.error('[courses:download-url]', err);
    res.status(500).json({ error: 'Could not create download link' });
  }
}

async function verifyExamAnswerFile(fileKey, userId, examId, questionId) {
  const prefix = 'exam-answers/' + userId + '/' + examId + '/' + questionId + '/';
  if (typeof fileKey !== 'string' || !fileKey.startsWith(prefix)) return null;
  requireStorageConfig();
  const result = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: fileKey }));
  if (!result.Metadata || result.Metadata.uploadedby !== String(userId) || result.Metadata.examid !== String(examId) || result.Metadata.questionid !== String(questionId)) return null;
  return { fileKey, contentType: result.ContentType || 'application/octet-stream', fileSize: result.ContentLength || 0 };
}

async function getObjectDownloadUrl(key, fileName) {
  requireStorageConfig();
  const command = new GetObjectCommand({ Bucket: BUCKET, Key: key, ResponseContentDisposition: "attachment; filename*=UTF-8''" + encodeURIComponent(safeFileName(fileName)) });
  return getSignedUrl(s3, command, { expiresIn: 60 * 60 * 6 });
}
async function deleteStoredFile(key) {
  if (!key) return;
  requireStorageConfig();
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

module.exports = { uploadsRouter: router, courseDownloadUrl, deleteStoredFile, verifyExamAnswerFile, getObjectDownloadUrl };
