/**
 * Authenticated chunked uploads backed by the academy's existing MongoDB GridFS.
 * Accepts arbitrary file bytes; no external storage credentials are required.
 */
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { requireAuth, requireApproved, requireRole } = require('../middleware/auth');
const { getGridFSBucket } = require('../gridfs');
const Course = require('../models/Course');
const Exam = require('../models/Exam');
const { sendSMS, templates } = require('../utils/sms');
const User = require('../models/User');
const Submission = require('../models/Submission');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const ffmpegPath = require('ffmpeg-static');
const sharp = require('sharp');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const { beginTigrisUpload, removeTigris } = require('../storage/file-store');
const { uploadFile: uploadTigrisFile, newObjectKey: newTigrisObjectKey, isConfigured: isTigrisConfigured } = require('../storage/tigris');
const { headObject: tigrisHead } = require('../storage/tigris');

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 50 * 1024 ** 3);
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_UPLOAD_BYTES / CHUNK_BYTES);
const sessions = new Map();

function safeName(v) { const slash = String.fromCharCode(92); return String(v || 'download').replaceAll('/', '_').replaceAll(slash, '_').replaceAll(String.fromCharCode(10), '_').replaceAll(String.fromCharCode(13), '_').replaceAll('"', '_').slice(0, 240); }
async function cleanupUploadSession(s, reason = 'cleanup') {
  if (!s) return;
  try { if (s.stream && !s.stream.destroyed) s.stream.destroy(); } catch (_) {}
  // Wait for the S3 multipart helper to stop before deleting the final object;
  // otherwise a late completion could recreate an object after cleanup.
  if (s.uploadDone && typeof s.uploadDone.then === 'function') await s.uploadDone.catch(() => {});
  if (s.storage === 'tigris') {
    const keys = [...new Set([s.fileKey, s.originalFileKey].filter(Boolean))];
    await Promise.all(keys.map(key => removeTigris(key).catch(err => {
      console.error('[uploads:cleanup]', reason, key, err.message);
    })));
  } else if (s.storage === 'gridfs' && s.fileId) {
    await getGridFSBucket().delete(s.fileId).catch(err => {
      console.error('[uploads:cleanup]', reason, String(s.fileId), err.message);
    });
  }
}
function owned(id, userId) {
  const s = sessions.get(String(id));
  if (!s || s.createdBy !== String(userId)) return null;
  if (Date.now() - s.createdAt > 6 * 60 * 60 * 1000) {
    sessions.delete(String(id));
    cleanupUploadSession(s, 'expired').catch(err => console.error('[uploads:expiry-cleanup]', err));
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
const WATERMARK_TEXT = 'Elevar Music Academy';
const MAX_WATERMARK_DOCUMENT_BYTES = Number(process.env.MAX_WATERMARK_DOCUMENT_BYTES || 250 * 1024 ** 2);

// Permanently burns the academy watermark into the video pixels before the
// course record is created. The original upload is never exposed as a course.
async function watermarkVideo(originalFileId, originalName, uploadedBy, originalFileKey = null) {
  const bucket = getGridFSBucket();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'elevar-watermark-'));
  const inputPath = path.join(dir, 'source-video');
  const outputPath = path.join(dir, 'watermarked.mp4');
  const watermarkPath = path.join(dir, 'watermark.png');
  let newFileId = null;
  try {
    console.log('[watermark:video:download:start]', String(originalFileId));
    await pipeline(originalFileKey ? (await require('../storage/tigris').getObject(originalFileKey)).Body : bucket.openDownloadStream(originalFileId), fs.createWriteStream(inputPath));
    console.log('[watermark:video:download:done]', String(originalFileId));
    const svg = Buffer.from(`<svg width="1500" height="110" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="1500" height="110" rx="12" fill="#111" fill-opacity="0.58"/><text x="1470" y="74" text-anchor="end" font-family="Arial, sans-serif" font-size="48" font-weight="700" fill="#fff">${WATERMARK_TEXT}</text></svg>`);
    await sharp(svg).png().toFile(watermarkPath);
    console.log('[watermark:video:ffmpeg:start]', String(originalFileId));
    await new Promise((resolve, reject) => {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath, '-i', watermarkPath,
        '-filter_complex', '[1:v][0:v]scale2ref=w=main_w*0.45:h=ow/13.636[wm][base];[base][wm]overlay=W-w-12:H-h-12',
        '-map', '0:v:0', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart', outputPath
      ];
      const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      const timeout = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error('Video watermark processing timed out after 60 minutes'));
      }, 60 * 60 * 1000);
      proc.stderr.on('data', chunk => { stderr += chunk.toString(); if (stderr.length > 12000) stderr = stderr.slice(-12000); });
      proc.on('error', err => { clearTimeout(timeout); reject(err); });
      proc.on('close', code => {
        clearTimeout(timeout);
        if (code === 0) { console.log('[watermark:video:ffmpeg:done]', String(originalFileId)); resolve(); }
        else reject(new Error('Video watermark processing failed: ' + stderr));
      });
    });
    const outputStat = await fs.promises.stat(outputPath);
    console.log('[watermark:video:upload:start]', String(originalFileId), outputStat.size);
    const filename = path.parse(String(originalName || 'lesson')).name.replace(/[^a-zA-Z0-9._-]/g, '_') + '-watermarked.mp4';
    const metadata = { uploadedBy: String(uploadedBy), kind: 'course', watermarked: true, watermarkText: WATERMARK_TEXT };
    if (originalFileKey) {
      const fileKey = newTigrisObjectKey('course-materials');
      await uploadTigrisFile(fileKey, fs.createReadStream(outputPath), 'video/mp4', metadata);
      console.log('[watermark:video:upload:done]', String(originalFileKey), fileKey);
      return { fileKey, fileId: null, fileName: filename, fileSize: outputStat.size, contentType: 'video/mp4' };
    }
    const upload = bucket.openUploadStream(filename, { contentType: 'video/mp4', metadata });
    newFileId = upload.id;
    await pipeline(fs.createReadStream(outputPath), upload);
    console.log('[watermark:video:upload:done]', String(originalFileId), String(newFileId));
    return { fileId: newFileId, fileKey: null, fileName: filename, fileSize: outputStat.size, contentType: 'video/mp4' };
  } catch (err) {
    if (newFileId) await bucket.delete(newFileId).catch(() => {});
    throw err;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}


async function watermarkPdf(originalFileId, originalName, uploadedBy, originalFileKey = null) {
  const bucket = getGridFSBucket();
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'elevar-pdfmark-'));
  const inputPath = path.join(dir, 'source.pdf');
  const outputPath = path.join(dir, 'watermarked.pdf');
  let newFileId = null;
  try {
    await pipeline(originalFileKey ? (await require('../storage/tigris').getObject(originalFileKey)).Body : bucket.openDownloadStream(originalFileId), fs.createWriteStream(inputPath));
    const source = await fs.promises.readFile(inputPath);
    const pdf = await PDFDocument.load(source, { ignoreEncryption: false });
    const font = await pdf.embedFont(StandardFonts.HelveticaBold);
    for (const page of pdf.getPages()) {
      const { width, height } = page.getSize();
      const fontSize = Math.max(10, Math.min(18, width / 38));
      page.drawText(WATERMARK_TEXT, {
        x: Math.max(12, width * 0.035),
        y: Math.max(12, height * 0.035),
        size: fontSize,
        font,
        color: rgb(0.35, 0.35, 0.35),
        opacity: 0.72
      });
      page.drawText(WATERMARK_TEXT, {
        x: width * 0.12,
        y: height * 0.48,
        size: Math.max(18, Math.min(42, width / 16)),
        font,
        color: rgb(0.55, 0.55, 0.55),
        opacity: 0.14,
        rotate: degrees(-28)
      });
    }
    const bytes = await pdf.save();
    await fs.promises.writeFile(outputPath, bytes);
    const filename = path.parse(String(originalName || 'document.pdf')).name.replace(/[^a-zA-Z0-9._-]/g, '_') + '-watermarked.pdf';
    const metadata = { uploadedBy: String(uploadedBy), kind: 'course', watermarked: true, watermarkText: WATERMARK_TEXT, watermarkType: 'burned-in-pdf' };
    if (originalFileKey) {
      const fileKey = newTigrisObjectKey('course-materials');
      await uploadTigrisFile(fileKey, fs.createReadStream(outputPath), 'application/pdf', metadata);
      return { fileKey, fileId: null, fileName: filename, fileSize: bytes.length, contentType: 'application/pdf' };
    }
    const upload = bucket.openUploadStream(filename, { contentType: 'application/pdf', metadata });
    newFileId = upload.id;
    await pipeline(fs.createReadStream(outputPath), upload);
    return { fileId: newFileId, fileKey: null, fileName: filename, fileSize: bytes.length, contentType: 'application/pdf' };
  } catch (err) {
    if (newFileId) await bucket.delete(newFileId).catch(() => {});
    throw err;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function isVideoFile(name, contentType) {
  const type = String(contentType || '').toLowerCase();
  const filename = String(name || '').toLowerCase();
  return type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi)$/.test(filename);
}
function isPdfFile(name, contentType) {
  return String(contentType || '').toLowerCase() === 'application/pdf' || String(name || '').toLowerCase().endsWith('.pdf');
}

function courseFileKind(course) {
  const type = String(course.contentType || course.fileType || '').toLowerCase();
  const name = String(course.fileName || '').toLowerCase();
  if (isVideoFile(course.fileName, type)) return 'video';
  if (type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  return 'unsupported';
}

async function applyCourseWatermark(course, uploadedBy) {
  if (!course.fileId) return { skipped: 'not-stored-in-gridfs' };
  const bucket = getGridFSBucket();
  const stored = await bucket.find({ _id: course.fileId }).next();
  if (!stored) return { skipped: 'stored-file-missing' };
  const kind = courseFileKind(course);
  const hasWatermark = stored.metadata && stored.metadata.watermarked === true;
  if (hasWatermark && (stored.metadata.watermarkText === WATERMARK_TEXT || kind !== 'video')) return { skipped: 'already-watermarked' };
  // Re-process legacy videos whose old personal watermark was permanently burned in.
  // The new opaque Elevar watermark occupies the same lower-right overlay area.
  if (kind === 'unsupported') return { skipped: 'unsupported-format' };
  if (kind === 'video' && Number(stored.length || 0) > MAX_WATERMARK_VIDEO_BYTES) return { skipped: 'video-over-size-limit' };
  if (kind === 'pdf' && Number(stored.length || 0) > MAX_WATERMARK_DOCUMENT_BYTES) return { skipped: 'document-over-size-limit' };
  const originalId = course.fileId;
  const result = kind === 'video'
    ? await watermarkVideo(originalId, course.fileName, uploadedBy)
    : await watermarkPdf(originalId, course.fileName, uploadedBy);
  course.fileId = result.fileId;
  course.fileName = result.fileName;
  course.fileSize = result.fileSize;
  course.contentType = result.contentType;
  course.fileType = result.contentType;
  await course.save();
  await bucket.delete(originalId).catch(err => console.error('[watermark:old-file-cleanup]', err.message));
  return { processed: kind };
}

// One-time backfill for all existing GridFS-backed course assets. Safe to rerun:
// already-watermarked files are detected from their GridFS metadata.
async function migrateExistingCourseWatermarks() {
  console.log('[watermark:migration:start] Checking existing course files');
  const courses = await Course.find({ fileId: { $ne: null } }).sort({ createdAt: 1 });
  const summary = { scanned: courses.length, watermarkedVideos: 0, watermarkedPdfs: 0, alreadyWatermarked: 0, skipped: 0, failed: 0 };
  console.log('[watermark:migration:scan-complete]', JSON.stringify({ scanned: courses.length }));
  for (const course of courses) {
    console.log('[watermark:migration:file:start]', JSON.stringify({ id: String(course._id), name: course.fileName, contentType: course.contentType || course.fileType, size: course.fileSize }));
    try {
      const result = await applyCourseWatermark(course, course.uploadedBy || 'system-migration');
      if (result.processed === 'video') summary.watermarkedVideos++;
      else if (result.processed === 'pdf') summary.watermarkedPdfs++;
      else if (result.skipped === 'already-watermarked') summary.alreadyWatermarked++;
      else summary.skipped++;
      console.log('[watermark:migration:file:done]', JSON.stringify({ id: String(course._id), result }));
    } catch (err) {
      summary.failed++;
      console.error('[watermark:migration:file:failed]', String(course._id), err && err.stack ? err.stack : err);
    }
  }
  console.log('[watermark:migration:complete]', JSON.stringify(summary));
  return summary;
}

const router = express.Router();
router.use(requireAuth, requireApproved);

// Read-only storage audit. This route never deletes or modifies academy data.
router.get('/storage-audit', requireRole('manager'), async (req, res) => {
  try {
    const db = mongoose.connection.db;
    const filesCollection = db.collection('uploads.files');
    const chunksCollection = db.collection('uploads.chunks');
    const [databaseStats, fileStats, chunkStats, courseRefs, submissionRefs, gridFiles, collectionNames] = await Promise.all([
      db.command({ dbStats: 1, scale: 1 }),
      db.command({ collStats: 'uploads.files', scale: 1 }).catch(() => null),
      db.command({ collStats: 'uploads.chunks', scale: 1 }).catch(() => null),
      Course.find({ fileId: { $ne: null } }).select('_id fileId title fileName fileSize contentType').lean(),
      Submission.find({ 'answers.fileId': { $ne: null } }).select('_id studentId examId answers.questionId answers.fileId answers.fileName answers.fileSize').lean(),
      filesCollection.find({}, { projection: { _id: 1, filename: 1, length: 1, contentType: 1, metadata: 1, uploadDate: 1 } }).toArray(),
      db.listCollections({}, { nameOnly: true }).toArray()
    ]);
    const referenced = new Set(courseRefs.map(course => String(course.fileId)));
    const referencedExamFiles = new Set(submissionRefs.flatMap(submission => (submission.answers || []).filter(answer => answer.fileId).map(answer => String(answer.fileId))));
    const courseFiles = gridFiles.filter(file => file.metadata && file.metadata.kind === 'course');
    const examFiles = gridFiles.filter(file => file.metadata && file.metadata.kind === 'exam-answer');
    const orphanCandidates = courseFiles.filter(file => !referenced.has(String(file._id)));
    const orphanExamCandidates = examFiles.filter(file => !referencedExamFiles.has(String(file._id)));
    const largestFiles = [...gridFiles].sort((a, b) => Number(b.length || 0) - Number(a.length || 0)).slice(0, 15).map(file => ({
      id: String(file._id),
      filename: file.filename,
      sizeBytes: Number(file.length || 0),
      contentType: file.contentType || null,
      kind: file.metadata && file.metadata.kind || 'unclassified',
      watermarked: Boolean(file.metadata && file.metadata.watermarked),
      uploadedAt: file.uploadDate || null
    }));
    const collectionStats = await Promise.all(collectionNames.map(async item => {
      try {
        const stats = await db.command({ collStats: item.name, scale: 1 });
        return { name: item.name, count: Number(stats.count || 0), sizeBytes: Number(stats.size || 0), storageSizeBytes: Number(stats.storageSize || 0), indexSizeBytes: Number(stats.totalIndexSize || 0) };
      } catch (_) { return { name: item.name, unavailable: true }; }
    }));
    res.set('Cache-Control', 'no-store');
    res.json({
      auditType: 'read-only',
      generatedAt: new Date().toISOString(),
      database: { name: databaseStats.db, collections: Number(databaseStats.collections || 0), dataSizeBytes: Number(databaseStats.dataSize || 0), storageSizeBytes: Number(databaseStats.storageSize || 0), indexSizeBytes: Number(databaseStats.indexSize || 0), objects: Number(databaseStats.objects || 0) },
      gridfs: {
        filesCount: gridFiles.length,
        totalFileBytes: gridFiles.reduce((sum, file) => sum + Number(file.length || 0), 0),
        filesCollection: fileStats ? { count: Number(fileStats.count || 0), sizeBytes: Number(fileStats.size || 0), storageSizeBytes: Number(fileStats.storageSize || 0) } : null,
        chunksCollection: chunkStats ? { count: Number(chunkStats.count || 0), sizeBytes: Number(chunkStats.size || 0), storageSizeBytes: Number(chunkStats.storageSize || 0) } : null,
        courseFiles: courseFiles.length,
        examAnswerFiles: examFiles.length,
        unclassifiedFiles: gridFiles.length - courseFiles.length - examFiles.length,
        courseFileReferences: courseRefs.length,
        examAnswerFileReferences: submissionRefs.reduce((count, submission) => count + (submission.answers || []).filter(answer => answer.fileId).length, 0),
        orphanExamAnswerFileCandidates: orphanExamCandidates.map(file => ({ id: String(file._id), filename: file.filename, sizeBytes: Number(file.length || 0), uploadedAt: file.uploadDate || null })),
        orphanCourseFileCandidates: orphanCandidates.map(file => ({ id: String(file._id), filename: file.filename, sizeBytes: Number(file.length || 0), uploadedAt: file.uploadDate || null })),
        largestFiles
      },
      collections: collectionStats,
      safety: { deletedAnything: false, modifiedAnything: false, orphanCandidatesRequireManualVerification: true }
    });
  } catch (err) {
    console.error('[storage-audit]', err);
    res.status(500).json({ error: 'Storage audit could not be completed.' });
  }
});

router.use(requireAuth, requireApproved);

router.post('/init', async (req, res) => {
  try {
    const { kind = 'course', title, description, level, instrument, fileName, fileSize, contentType, examId, questionId } = req.body || {};
    const size = Number(fileSize);
    if (!['course', 'exam-answer'].includes(kind)) return res.status(400).json({ error: 'Unsupported upload type' });
    if (kind === 'course' && !['manager', 'trainer'].includes(req.user.role)) return res.status(403).json({ error: 'Only managers and approved trainers can upload course materials' });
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
    if (kind === 'course' && req.user.role === 'trainer' && String(instrument) !== String(req.user.instrument)) return res.status(403).json({ error: 'Trainers can only upload materials for their assigned instrument.' });
    if (kind === 'course' && isVideoFile(fileName, contentType) && size > MAX_WATERMARK_VIDEO_BYTES) return res.status(413).json({ error: 'Videos must be 2 GB or smaller for automatic permanent watermarking. Please compress the video and upload again.' });
    if (kind === 'course' && isPdfFile(fileName, contentType) && size > MAX_WATERMARK_DOCUMENT_BYTES) return res.status(413).json({ error: 'PDF documents must be 250 MB or smaller for automatic permanent watermarking.' });

    if (!isTigrisConfigured()) return res.status(503).json({ error: 'Tigris storage is not configured. Uploads are temporarily unavailable.' });

    const id = crypto.randomUUID();
    const filename = safeName(fileName);
    const contentTypeValue = mime(contentType);
    const metadata = {
      uploadedBy: String(req.user._id), kind,
      ...(examId ? { examId: String(examId), questionId: String(questionId) } : {})
    };
    // All new files enter Tigris. Video/PDF course assets are watermarked from a
    // temporary local copy before the original object is replaced.
    const tigrisUpload = beginTigrisUpload(kind === 'exam-answer' ? 'exam-answers' : 'course-materials', contentTypeValue, metadata);
    const stream = tigrisUpload.stream;
    sessions.set(id, {
      id, stream, fileId: null, fileKey: tigrisUpload.key, originalFileKey: tigrisUpload.key,
      uploadDone: tigrisUpload.done, storage: 'tigris', createdBy: String(req.user._id), kind,
      title, description: description || '', level, instrument,
      examId: examId ? String(examId) : null,
      questionId: questionId ? String(questionId) : null,
      fileName: filename, fileSize: size, contentType: contentTypeValue,
      received: 0, nextPart: 1, chunkInProgress: false, completing: false, createdAt: Date.now()
    });
    res.status(201).json({ uploadId: id, partSizeHint: CHUNK_BYTES, maxParts: MAX_PARTS, storage: 'Tigris' });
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
  if (s.completing) return res.status(409).json({ error: 'This upload is already being completed.' });
  if (s.chunkInProgress) return res.status(409).json({ error: 'The previous chunk is still being saved.' });
  if (!Number.isInteger(part) || part !== s.nextPart || part > MAX_PARTS) return res.status(400).json({ error: 'Chunks must be uploaded in order' });
  res.json({ url: '/uploads/chunk?uploadId=' + encodeURIComponent(uploadId) + '&partNumber=' + part });
});

router.put('/chunk', express.raw({ type: 'application/octet-stream', limit: '9mb' }), async (req, res) => {
  const s = owned(req.query.uploadId, req.user._id);
  const part = Number(req.query.partNumber);
  if (!s) return res.status(404).json({ error: 'Upload session not found' });
  if (s.completing) return res.status(409).json({ error: 'This upload is already being completed.' });
  if (s.chunkInProgress) return res.status(409).json({ error: 'Another chunk is still being saved.' });
  if (!Buffer.isBuffer(req.body) || req.body.length < 1 || req.body.length > CHUNK_BYTES) return res.status(400).json({ error: 'Each chunk must be between 1 byte and 8 MiB.' });
  if (!Number.isInteger(part) || part !== s.nextPart || part > MAX_PARTS) return res.status(409).json({ error: 'Chunk is out of sequence.' });
  if (s.received + req.body.length > s.fileSize) return res.status(413).json({ error: 'Uploaded data exceeds the declared file size.' });
  s.chunkInProgress = true;
  try {
    await new Promise((resolve, reject) => {
      let callbackDone = false;
      let drainDone = true;
      let settled = false;
      const finish = () => {
        if (!settled && callbackDone && drainDone) {
          settled = true;
          s.stream.removeListener('error', onError);
          resolve();
        }
      };
      const onError = err => {
        if (settled) return;
        settled = true;
        s.stream.removeListener('drain', onDrain);
        s.stream.removeListener('error', onError);
        reject(err);
      };
      const onDrain = () => { drainDone = true; finish(); };
      s.stream.once('error', onError);
      const accepted = s.stream.write(req.body, err => {
        if (err) return onError(err);
        callbackDone = true;
        finish();
      });
      if (!accepted) {
        drainDone = false;
        s.stream.once('drain', onDrain);
      }
    });
    s.received += req.body.length;
    s.nextPart += 1;
    res.json({ ok: true, partNumber: part, bytesReceived: s.received });
  } catch (err) {
    console.error('[uploads:chunk]', err);
    sessions.delete(String(s.id));
    await cleanupUploadSession(s, 'chunk-failed');
    res.status(500).json({ error: 'Could not save this file chunk' });
  } finally {
    s.chunkInProgress = false;
  }
});

router.post('/complete', async (req, res) => {
  const { uploadId, parts } = req.body || {};
  const s = owned(uploadId, req.user._id);
  if (!s) return res.status(404).json({ error: 'Upload session not found or expired' });
  if (s.chunkInProgress) return res.status(409).json({ error: 'Wait for the current chunk to finish before completing the upload.' });
  if (s.completing) return res.status(409).json({ error: 'This upload is already being completed.' });
  try {
    if (s.received !== s.fileSize) return res.status(400).json({ error: 'Upload incomplete: received ' + s.received + ' of ' + s.fileSize + ' bytes.' });
    if (!Array.isArray(parts) || parts.length !== s.nextPart - 1 || parts.some((p, i) => !p || Number(p.PartNumber) !== i + 1)) {
      return res.status(400).json({ error: 'Invalid upload manifest' });
    }
    s.completing = true;
    await new Promise((resolve, reject) => {
      s.stream.once('error', reject);
      s.stream.end(resolve);
    });
    if (s.uploadDone) await s.uploadDone;
    sessions.delete(String(uploadId));

    if (s.kind === 'exam-answer') {
      return res.json({ ok: true, fileRef: {
        fileKey: s.fileKey, fileName: s.fileName, fileSize: s.fileSize,
        contentType: s.contentType, questionId: s.questionId
      } });
    }

    const originalUploadedFileId = s.fileId;
    const originalUploadedFileKey = s.fileKey;
    const uploadMime = String(s.contentType || '').toLowerCase();
    const isPdf = isPdfFile(s.fileName, uploadMime);
    const isVideo = isVideoFile(s.fileName, uploadMime);
    if (isVideo) {
      const processed = await watermarkVideo(s.fileId, s.fileName, req.user._id, s.fileKey);
      s.fileId = processed.fileId;
      s.fileKey = processed.fileKey;
      s.fileName = processed.fileName;
      s.fileSize = processed.fileSize;
      s.contentType = processed.contentType;
    } else if (isPdf) {
      const processed = await watermarkPdf(s.fileId, s.fileName, req.user._id, s.fileKey);
      s.fileId = processed.fileId;
      s.fileKey = processed.fileKey;
      s.fileName = processed.fileName;
      s.fileSize = processed.fileSize;
      s.contentType = processed.contentType;
    }

    const course = await Course.create({
      title: s.title, description: s.description, level: s.level, instrument: s.instrument,
      fileId: s.fileId, fileKey: s.fileKey, fileName: s.fileName,
      fileSize: s.fileSize, contentType: s.contentType, fileType: s.contentType,
      uploadedBy: req.user._id,
      trainerId: req.user.role === 'trainer' ? req.user._id : null
    });
    if ((isVideo || isPdf) && originalUploadedFileKey && s.fileKey !== originalUploadedFileKey) {
      await removeTigris(originalUploadedFileKey).catch(err => console.error('[uploads:original-cleanup]', err.message));
    }
    if ((isVideo || isPdf) && originalUploadedFileId) {
      await getGridFSBucket().delete(originalUploadedFileId).catch(err => console.error('[uploads:original-cleanup]', err.message));
    }
    try {
      const students = await User.find({ role: 'student', status: 'approved', level: course.level, instrument: course.instrument }).select('phone');
      const recipients = students.map(x => x.phone).filter(Boolean);
      if (recipients.length) await sendSMS(recipients, templates.newCourseUploaded(course.title, course.instrument, course.level));
    } catch (err) { console.error('[uploads:sms]', err.message); }
    res.json({ ok: true, course });
  } catch (err) {
    console.error('[uploads:complete]', err);
    sessions.delete(String(uploadId));
    await cleanupUploadSession(s, 'completion-failed');
    res.status(500).json({ error: err.message || 'Could not complete upload' });
  }
});

router.post('/abort', async (req, res) => {
  const s = owned(req.body && req.body.uploadId, req.user._id);
  if (s) {
    sessions.delete(String(s.id));
    await cleanupUploadSession(s, 'user-abort');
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
    if (!course.fileId && !course.fileKey) return res.status(404).json({ error: 'The stored file reference is missing' });
    res.json({ legacy: !course.fileKey, storage: course.fileKey ? 'Tigris' : 'GridFS', downloadPath: '/api/courses/' + course._id + '/download', fileName: course.fileName });
  } catch (err) {
    console.error('[courses:download-url]', err);
    res.status(500).json({ error: 'Could not prepare download' });
  }
}

async function verifyExamAnswerFile(fileRef, userId, examId, questionId) {
  if (fileRef && typeof fileRef === 'object' && fileRef.fileKey) {
    try {
      const head = await tigrisHead(fileRef.fileKey);
      const m = head.Metadata || {};
      if (m.kind !== 'exam-answer' || m.uploadedby !== String(userId) || m.examid !== String(examId) || m.questionid !== String(questionId)) return null;
      return { fileKey: fileRef.fileKey, fileName: fileRef.fileName || 'exam-answer', contentType: fileRef.contentType || head.ContentType || 'application/octet-stream', fileSize: Number(head.ContentLength || 0) };
    } catch (_) { return null; }
  }
  const fileId = fileRef && typeof fileRef === 'object' ? fileRef.fileId : fileRef;
  let id;
  try { id = new mongoose.Types.ObjectId(String(fileId)); } catch (_) { return null; }
  const file = await getGridFSBucket().find({ _id: id }).next();
  if (!file || !file.metadata) return null;
  const m = file.metadata;
  if (m.kind !== 'exam-answer' || m.uploadedBy !== String(userId) || m.examId !== String(examId) || m.questionId !== String(questionId)) return null;
  return { fileId: id, fileName: file.filename, contentType: file.contentType || 'application/octet-stream', fileSize: file.length || 0 };
}

async function deleteStoredFile(fileRef) {
  if (!fileRef) return;
  if (typeof fileRef === 'string' && fileRef.includes('/')) return removeTigris(fileRef);
  let id;
  try { id = new mongoose.Types.ObjectId(String(fileRef)); } catch (_) { return; }
  await getGridFSBucket().delete(id);
}

module.exports = { uploadsRouter: router, courseDownloadUrl, deleteStoredFile, verifyExamAnswerFile, migrateExistingCourseWatermarks };
