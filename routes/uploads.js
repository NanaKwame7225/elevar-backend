/**
 * Authenticated chunked uploads backed by the academy's existing MongoDB GridFS.
 * Accepts arbitrary file bytes; no external storage credentials are required.
 */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { requireAuth, requireApproved } = require('../middleware/auth');
const { getGridFSBucket } = require('../gridfs');
const Course = require('../models/Course');
const Exam = require('../models/Exam');
const { sendSMS, templates } = require('../utils/sms');
const User = require('../models/User');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const ffmpegPath = require('ffmpeg-static');
const sharp = require('sharp');

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 50 * 1024 ** 3);
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_UPLOAD_BYTES / CHUNK_BYTES);
const sessions = new Map();

function safeName(v) { const slash = String.fromCharCode(92); return String(v || 'download').replaceAll('/', '_').replaceAll(slash, '_').replaceAll(String.fromCharCode(10), '_').replaceAll(String.fromCharCode(13), '_').replaceAll('"', '_').slice(0, 240); }
function owned(id, userId) {
  const s = sessions.get(String(id));
  if (!s || s.createdBy !== String(userId)) return null;
  if (Date.now() - s.createdAt > 6 * 60 * 60 * 1000) {
    sessions.delete(String(id));
    try { s.stream.abort(); } catch (_) {}
    return null;
  }
  return s;
}
function mime(v) {
  const s = String(v || 'application/octet-stream').trim().slice(0, 160);
  const parts = s.split('/');
  if (parts.length !== 2 || parts.some(part => !part || ![...part].every(ch => /[A-Za-z0-9.+-]/.test(ch)))) return 'application/octet-stream';
  return s;
}


const MAX_WATERMARK_VIDEO_BYTES = Number(process.env.MAX_WATERMARK_VIDEO_BYTES || 2 * 1024 ** 3);

// Permanently burns the academy watermark into the video pixels before the
// course record is created. The original upload is never exposed as a course.
async function watermarkVideo(originalFileId, originalName, uploadedBy) {
  const bucket = getGridFSBucket();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'elevar-watermark-'));
  const inputPath = path.join(dir, 'source-video');
  const outputPath = path.join(dir, 'watermarked.mp4');
  const watermarkPath = path.join(dir, 'watermark.png');
  let newFileId = null;
  try {
    await pipeline(bucket.openDownloadStream(originalFileId), fs.createWriteStream(inputPath));
    const svg = Buffer.from(`<svg width="1500" height="110" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="1500" height="110" rx="12" fill="#111" fill-opacity="0.58"/><text x="1470" y="74" text-anchor="end" font-family="Arial, sans-serif" font-size="48" font-weight="700" fill="#fff">Lesson by Mr. Agya Yaw Asomani</text></svg>`);
    await sharp(svg).png().toFile(watermarkPath);
    await new Promise((resolve, reject) => {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-i', watermarkPath,
        '-filter_complex', '[0:v][1:v]overlay=W-w-24:H-h-24',
        '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart', outputPath
      ];
      const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', chunk => { stderr += chunk.toString(); if (stderr.length > 12000) stderr = stderr.slice(-12000); });
      proc.on('error', reject);
      proc.on('close', code => code === 0 ? resolve() : reject(new Error('Video watermark processing failed: ' + stderr)));
    });
    const outputStat = await fs.promises.stat(outputPath);
    const filename = path.parse(String(originalName || 'lesson')).name.replace(/[^a-zA-Z0-9._-]/g, '_') + '-watermarked.mp4';
    const upload = bucket.openUploadStream(filename, {
      contentType: 'video/mp4',
      metadata: { uploadedBy: String(uploadedBy), kind: 'course', watermarked: true, watermarkText: 'Lesson by Mr. Agya Yaw Asomani' }
    });
    newFileId = upload.id;
    await pipeline(fs.createReadStream(outputPath), upload);
    await bucket.delete(originalFileId);
    return { fileId: newFileId, fileName: filename, fileSize: outputStat.size, contentType: 'video/mp4' };
  } catch (err) {
    if (newFileId) await bucket.delete(newFileId).catch(() => {});
    throw err;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const router = express.Router();
router.use(requireAuth, requireApproved);

router.post('/init', async (req, res) => {
  try {
    const { kind = 'course', title, description, level, instrument, fileName, fileSize, contentType, examId, questionId } = req.body || {};
    const size = Number(fileSize);
    if (!['course', 'exam-answer'].includes(kind)) return res.status(400).json({ error: 'Unsupported upload type' });
    if (kind === 'course' && req.user.role !== 'manager') return res.status(403).json({ error: 'Only managers can upload course materials' });
    if (kind === 'exam-answer') {
      if (req.user.role !== 'student') return res.status(403).json({ error: 'Only students can upload exam answers' });
      const exam = await Exam.findById(examId);
      if (!exam || exam.level !== req.user.level || exam.instrument !== req.user.instrument) return res.status(404).json({ error: 'Exam not found for your assigned level and instrument' });
      if (!exam.questions.some(q => String(q._id) === String(questionId) && q.type === 'file')) return res.status(400).json({ error: 'Invalid file-upload question' });
    }
    if (!fileName || !Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: 'Invalid file name or size. Configured maximum is ' + Math.floor(MAX_UPLOAD_BYTES / 1024 ** 3) + ' GB.' });
    }
    if (kind === 'course' && (!title || !level || !instrument)) return res.status(400).json({ error: 'Title, level and instrument are required' });
    if (kind === 'course' && String(contentType || '').toLowerCase().startsWith('video/') && size > MAX_WATERMARK_VIDEO_BYTES) return res.status(413).json({ error: 'Videos must be 2 GB or smaller for automatic permanent watermarking. Please compress the video and upload again.' });

    const id = crypto.randomUUID();
    const filename = safeName(fileName);
    const contentTypeValue = mime(contentType);
    const stream = getGridFSBucket().openUploadStream(filename, {
      contentType: contentTypeValue,
      metadata: {
        uploadedBy: String(req.user._id), kind,
        ...(examId ? { examId: String(examId), questionId: String(questionId) } : {})
      }
    });
    sessions.set(id, {
      id, stream, fileId: stream.id, createdBy: String(req.user._id), kind,
      title, description: description || '', level, instrument,
      examId: examId ? String(examId) : null,
      questionId: questionId ? String(questionId) : null,
      fileName: filename, fileSize: size, contentType: contentTypeValue,
      received: 0, nextPart: 1, createdAt: Date.now()
    });
    res.status(201).json({ uploadId: id, partSizeHint: CHUNK_BYTES, maxParts: MAX_PARTS, storage: 'MongoDB GridFS' });
  } catch (err) {
    console.error('[uploads:init]', err);
    res.status(500).json({ error: err.message || 'Could not start upload' });
  }
});

router.post('/part-url', (req, res) => {
  const { uploadId, partNumber } = req.body || {};
  const s = owned(uploadId, req.user._id);
  const part = Number(partNumber);
  if (!s) return res.status(404).json({ error: 'Upload session not found' });
  if (!Number.isInteger(part) || part !== s.nextPart || part > MAX_PARTS) return res.status(400).json({ error: 'Chunks must be uploaded in order' });
  res.json({ url: '/uploads/chunk?uploadId=' + encodeURIComponent(uploadId) + '&partNumber=' + part });
});

router.put('/chunk', express.raw({ type: 'application/octet-stream', limit: '9mb' }), async (req, res) => {
  const s = owned(req.query.uploadId, req.user._id);
  const part = Number(req.query.partNumber);
  if (!s) return res.status(404).json({ error: 'Upload session not found' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 1 || req.body.length > CHUNK_BYTES) return res.status(400).json({ error: 'Each chunk must be between 1 byte and 8 MiB.' });
  if (!Number.isInteger(part) || part !== s.nextPart || part > MAX_PARTS) return res.status(409).json({ error: 'Chunk is out of sequence.' });
  if (s.received + req.body.length > s.fileSize) return res.status(413).json({ error: 'Uploaded data exceeds the declared file size.' });
  try {
    await new Promise((resolve, reject) => s.stream.write(req.body, err => err ? reject(err) : resolve()));
    s.received += req.body.length;
    s.nextPart += 1;
    res.json({ ok: true, partNumber: part, bytesReceived: s.received });
  } catch (err) {
    console.error('[uploads:chunk]', err);
    res.status(500).json({ error: 'Could not save this file chunk' });
  }
});

router.post('/complete', async (req, res) => {
  const { uploadId, parts } = req.body || {};
  const s = owned(uploadId, req.user._id);
  if (!s) return res.status(404).json({ error: 'Upload session not found or expired' });
  try {
    if (s.received !== s.fileSize) return res.status(400).json({ error: 'Upload incomplete: received ' + s.received + ' of ' + s.fileSize + ' bytes.' });
    if (!Array.isArray(parts) || parts.length !== s.nextPart - 1 || parts.some((p, i) => Number(p.PartNumber) !== i + 1)) {
      return res.status(400).json({ error: 'Invalid upload manifest' });
    }
    await new Promise((resolve, reject) => {
      s.stream.once('finish', resolve);
      s.stream.once('error', reject);
      s.stream.end();
    });
    sessions.delete(String(uploadId));

    if (s.kind === 'exam-answer') {
      return res.json({ ok: true, fileRef: {
        fileId: String(s.fileId), fileName: s.fileName, fileSize: s.fileSize,
        contentType: s.contentType, questionId: s.questionId
      } });
    }

    if (String(s.contentType || '').toLowerCase().startsWith('video/')) {
      const processed = await watermarkVideo(s.fileId, s.fileName, req.user._id);
      s.fileId = processed.fileId;
      s.fileName = processed.fileName;
      s.fileSize = processed.fileSize;
      s.contentType = processed.contentType;
    }

    const course = await Course.create({
      title: s.title, description: s.description, level: s.level, instrument: s.instrument,
      fileId: s.fileId, fileKey: null, fileName: s.fileName,
      fileSize: s.fileSize, contentType: s.contentType, fileType: s.contentType,
      uploadedBy: req.user._id
    });
    try {
      const students = await User.find({ role: 'student', status: 'approved', level: course.level, instrument: course.instrument }).select('phone');
      const recipients = students.map(x => x.phone).filter(Boolean);
      if (recipients.length) await sendSMS(recipients, templates.newCourseUploaded(course.title, course.instrument, course.level));
    } catch (err) { console.error('[uploads:sms]', err.message); }
    res.json({ ok: true, course });
  } catch (err) {
    console.error('[uploads:complete]', err);
    sessions.delete(String(uploadId));
    try { s.stream.abort(); } catch (_) {}
    if (s.kind === 'course' && s.fileId) await getGridFSBucket().delete(s.fileId).catch(() => {});
    res.status(500).json({ error: err.message || 'Could not complete upload' });
  }
});

router.post('/abort', (req, res) => {
  const s = owned(req.body && req.body.uploadId, req.user._id);
  if (s) {
    sessions.delete(String(s.id));
    try { s.stream.abort(); } catch (_) {}
  }
  res.json({ ok: true });
});

async function courseDownloadUrl(req, res) {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    if (req.user.role === 'student' && (course.level !== req.user.level || course.instrument !== req.user.instrument)) {
      return res.status(403).json({ error: 'This material is not assigned to your level/instrument' });
    }
    if (!course.fileId) return res.status(404).json({ error: 'The stored file reference is missing' });
    res.json({ legacy: true, downloadPath: '/api/courses/' + course._id + '/download', fileName: course.fileName });
  } catch (err) {
    console.error('[courses:download-url]', err);
    res.status(500).json({ error: 'Could not prepare download' });
  }
}

async function verifyExamAnswerFile(fileId, userId, examId, questionId) {
  let id;
  try { id = new mongoose.Types.ObjectId(String(fileId)); } catch (_) { return null; }
  const file = await getGridFSBucket().find({ _id: id }).next();
  if (!file || !file.metadata) return null;
  const m = file.metadata;
  if (m.kind !== 'exam-answer' || m.uploadedBy !== String(userId) || m.examId !== String(examId) || m.questionId !== String(questionId)) return null;
  return { fileId: id, fileName: file.filename, contentType: file.contentType || 'application/octet-stream', fileSize: file.length || 0 };
}

async function deleteStoredFile(fileId) {
  if (!fileId) return;
  let id;
  try { id = new mongoose.Types.ObjectId(String(fileId)); } catch (_) { return; }
  await getGridFSBucket().delete(id);
}

module.exports = { uploadsRouter: router, courseDownloadUrl, deleteStoredFile, verifyExamAnswerFile };
