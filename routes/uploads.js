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
