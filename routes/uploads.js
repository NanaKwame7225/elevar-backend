/**
 * Authenticated chunked uploads backed by Tigris object storage.
 * GridFS remains available only for legacy course and exam-answer files.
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
const { removeTigris } = require('../storage/file-store');
const { uploadFile: uploadTigrisFile, newObjectKey: newTigrisObjectKey, isConfigured: isTigrisConfigured } = require('../storage/tigris');
const { headObject: tigrisHead } = require('../storage/tigris');
const { isValidPartsManifest } = require('../storage/upload-session');
const UploadSession = require('../models/UploadSession');
const { createMultipart, uploadPart, completeMultipart, abortMultipart } = require('../storage/tigris-multipart');

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 50 * 1024 ** 3);
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_UPLOAD_BYTES / CHUNK_BYTES);
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const COMPLETED_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CHUNK_LOCK_MS = 10 * 60 * 1000;
const MIN_MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const sessionSweepTimer = setInterval(async () => {
  try {
    const now = new Date();
    const activeCutoff = new Date(now.getTime() - SESSION_TTL_MS);
    const completedCutoff = new Date(now.getTime() - COMPLETED_SESSION_TTL_MS);
    const expired = await UploadSession.find({ $and: [
      { $or: [
        { status: 'active', lastActivityAt: { $lt: activeCutoff } },
        { status: 'completed', lastActivityAt: { $lt: completedCutoff } }
      ] },
      { $or: [{ chunkLockUntil: null }, { chunkLockUntil: { $lte: now } }] }
    ] }).limit(100);
    for (const session of expired) await cleanupUploadSession(session, 'expired');
  } catch (err) {
    console.error('[uploads:expiry-sweep]', err.message);
  }
}, 10 * 60 * 1000);
if (typeof sessionSweepTimer.unref === 'function') sessionSweepTimer.unref();

function safeName(v) { const slash = String.fromCharCode(92); return String(v || 'download').replaceAll('/', '_').replaceAll(slash, '_').replaceAll(String.fromCharCode(10), '_').replaceAll(String.fromCharCode(13), '_').replaceAll('"', '_').slice(0, 240); }
async function cleanupUploadSession(session, reason = 'cleanup') {
  if (!session) return;
  if (session.status === 'completed' && session.kind === 'exam-answer' && session.fileKey) {
    const referenced = await Submission.exists({ 'answers.fileKey': session.fileKey }).catch(() => true);
    if (!referenced) await removeTigris(session.fileKey).catch(err => console.error('[uploads:expired-answer-cleanup]', err.message));
  }
  if (session.storageUploadId && session.fileKey) {
    await abortMultipart(session.fileKey, session.storageUploadId).catch(err => {
      console.error('[uploads:multipart-cleanup]', reason, session.fileKey, err.message);
    });
  }
  await UploadSession.deleteOne({ _id: session._id }).catch(err => {
    console.error('[uploads:session-cleanup]', reason, err.message);
  });
}
async function findOwnedSession(id, userId) {
  if (!id) return null;
  const session = await UploadSession.findOne({ _id: String(id), ownerId: userId });
  if (!session) return null;
  const ttl = session.status === 'completed' ? COMPLETED_SESSION_TTL_MS : SESSION_TTL_MS;
  if (Date.now() - new Date(session.lastActivityAt || session.createdAt).getTime() > ttl) {
    await cleanupUploadSession(session, 'expired');
    return null;
  }
  return session;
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

// Read-only storage audit. All file/reference scans are cursor- or aggregation-based;
// only bounded samples (largest 15, orphan samples 100) are materialized in app memory.
router.get('/storage-audit', requireRole('manager'), async (req, res) => {
  try {
    const db = mongoose.connection.db;
    const filesCollection = db.collection('uploads.files');
    const chunksCollection = db.collection('uploads.chunks');

    const courseOrphanPipeline = [
      { $match: { 'metadata.kind': 'course' } },
      { $lookup: { from: 'courses', localField: '_id', foreignField: 'fileId', as: '_courseRefs' } },
      { $match: { '_courseRefs.0': { $exists: false } } }
    ];
    const examOrphanPipeline = [
      { $match: { 'metadata.kind': 'exam-answer' } },
      { $lookup: { from: 'submissions', localField: '_id', foreignField: 'answers.fileId', as: '_submissionRefs' } },
      { $match: { '_submissionRefs.0': { $exists: false } } }
    ];
    const countOrphans = async pipeline => {
      const rows = await filesCollection.aggregate([...pipeline, { $count: 'count' }], { allowDiskUse: true }).toArray();
      return Number(rows[0] && rows[0].count || 0);
    };
    const sampleOrphans = async pipeline => filesCollection.aggregate([
      ...pipeline,
      { $sort: { uploadDate: -1, _id: 1 } },
      { $limit: 100 },
      { $project: { _id: 1, filename: 1, length: 1, uploadDate: 1 } }
    ], { allowDiskUse: true }).toArray();

    const [
      databaseStats, fileStats, chunkStats, gridFilesCount, totalBytesRows,
      courseFileCount, examFileCount, courseRefCount, examRefCountRows,
      unclassifiedCount, largestFiles, orphanCourseCount, orphanExamCount,
      orphanCourseSamples, orphanExamSamples, collectionNames
    ] = await Promise.all([
      db.command({ dbStats: 1, scale: 1 }),
      db.command({ collStats: 'uploads.files', scale: 1 }).catch(() => null),
      db.command({ collStats: 'uploads.chunks', scale: 1 }).catch(() => null),
      filesCollection.countDocuments({}),
      filesCollection.aggregate([{ $group: { _id: null, total: { $sum: '$length' } } }], { allowDiskUse: true }).toArray(),
      filesCollection.countDocuments({ 'metadata.kind': 'course' }),
      filesCollection.countDocuments({ 'metadata.kind': 'exam-answer' }),
      Course.countDocuments({ fileId: { $ne: null } }),
      Submission.aggregate([
        { $unwind: '$answers' },
        { $match: { 'answers.fileId': { $ne: null } } },
        { $count: 'count' }
      ]),
      filesCollection.countDocuments({ $nor: [{ 'metadata.kind': 'course' }, { 'metadata.kind': 'exam-answer' }] }),
      filesCollection.find({}, { projection: { _id: 1, filename: 1, length: 1, contentType: 1, metadata: 1, uploadDate: 1 } })
        .sort({ length: -1, _id: 1 }).limit(15).toArray(),
      countOrphans(courseOrphanPipeline),
      countOrphans(examOrphanPipeline),
      sampleOrphans(courseOrphanPipeline),
      sampleOrphans(examOrphanPipeline),
      db.listCollections({}, { nameOnly: true }).toArray()
    ]);

    const collectionStats = [];
    for (const item of collectionNames) {
      try {
        const stats = await db.command({ collStats: item.name, scale: 1 });
        collectionStats.push({
          name: item.name, count: Number(stats.count || 0),
          sizeBytes: Number(stats.size || 0), storageSizeBytes: Number(stats.storageSize || 0),
          indexSizeBytes: Number(stats.totalIndexSize || 0)
        });
      } catch (_) {
        collectionStats.push({ name: item.name, unavailable: true });
      }
    }

    const mapOrphan = file => ({
      id: String(file._id), filename: file.filename,
      sizeBytes: Number(file.length || 0), uploadedAt: file.uploadDate || null
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      auditType: 'read-only',
      generatedAt: new Date().toISOString(),
      database: {
        name: databaseStats.db, collections: Number(databaseStats.collections || 0),
        dataSizeBytes: Number(databaseStats.dataSize || 0),
        storageSizeBytes: Number(databaseStats.storageSize || 0),
        indexSizeBytes: Number(databaseStats.indexSize || 0),
        objects: Number(databaseStats.objects || 0)
      },
      gridfs: {
        filesCount: gridFilesCount,
        totalFileBytes: Number(totalBytesRows[0] && totalBytesRows[0].total || 0),
        filesCollection: fileStats ? {
          count: Number(fileStats.count || 0), sizeBytes: Number(fileStats.size || 0),
          storageSizeBytes: Number(fileStats.storageSize || 0)
        } : null,
        chunksCollection: chunkStats ? {
          count: Number(chunkStats.count || 0), sizeBytes: Number(chunkStats.size || 0),
          storageSizeBytes: Number(chunkStats.storageSize || 0)
        } : null,
        courseFiles: courseFileCount,
        examAnswerFiles: examFileCount,
        unclassifiedFiles: unclassifiedCount,
        courseFileReferences: courseRefCount,
        examAnswerFileReferences: Number(examRefCountRows[0] && examRefCountRows[0].count || 0),
        orphanExamAnswerFileCandidateCount: orphanExamCount,
        orphanCourseFileCandidateCount: orphanCourseCount,
        orphanCandidateSamplesTruncated: orphanCourseCount > orphanCourseSamples.length || orphanExamCount > orphanExamSamples.length,
        orphanExamAnswerFileCandidates: orphanExamSamples.map(mapOrphan),
        orphanCourseFileCandidates: orphanCourseSamples.map(mapOrphan),
        largestFiles: largestFiles.map(file => ({
          id: String(file._id), filename: file.filename,
          sizeBytes: Number(file.length || 0), contentType: file.contentType || null,
          kind: file.metadata && file.metadata.kind || 'unclassified',
          watermarked: Boolean(file.metadata && file.metadata.watermarked),
          uploadedAt: file.uploadDate || null
        }))
      },
      collections: collectionStats,
      safety: {
        deletedAnything: false, modifiedAnything: false,
        orphanCandidatesRequireManualVerification: true,
        orphanCandidateSampleLimit: 100, largestFilesLimit: 15
      }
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
    const fileKey = newTigrisObjectKey(kind === 'exam-answer' ? 'exam-answers' : 'course-materials');
    const metadata = {
      uploadedBy: String(req.user._id), kind,
      ...(examId ? { examId: String(examId), questionId: String(questionId) } : {})
    };
    const storageUploadId = await createMultipart(fileKey, contentTypeValue, metadata);
    try {
      await UploadSession.create({
        _id: id, ownerId: req.user._id, storageUploadId, fileKey, sourceFileKey: fileKey, watermarked: false, kind,
        title, description: description || '', level, instrument,
        examId: examId ? String(examId) : null, questionId: questionId ? String(questionId) : null,
        fileName: filename, fileSize: size, contentType: contentTypeValue,
        received: 0, nextPart: 1, parts: [], lastActivityAt: new Date()
      });
    } catch (err) {
      await abortMultipart(fileKey, storageUploadId).catch(() => {});
      throw err;
    }
    res.status(201).json({ uploadId: id, partSizeHint: CHUNK_BYTES, maxParts: MAX_PARTS, storage: 'Tigris', resumable: true });
  } catch (err) {
    console.error('[uploads:init]', err);
    res.status(500).json({ error: err.message || 'Could not start upload' });
  }
});

router.get('/status/:uploadId', async (req, res) => {
  try {
    const s = await findOwnedSession(req.params.uploadId, req.user._id);
    if (!s) return res.status(404).json({ error: 'Upload session not found or expired' });
    res.set('Cache-Control', 'no-store');
    res.json({
      uploadId: s._id, status: s.status, nextPart: s.nextPart,
      bytesReceived: s.received, fileSize: s.fileSize,
      partSizeHint: CHUNK_BYTES, completed: s.status === 'completed'
    });
  } catch (err) {
    console.error('[uploads:status]', err);
    res.status(500).json({ error: 'Could not retrieve upload status' });
  }
});

router.post('/part-url', async (req, res) => {
  try {
    const { uploadId, partNumber } = req.body || {};
    const s = await findOwnedSession(uploadId, req.user._id);
    const part = Number(partNumber);
    if (!s) return res.status(404).json({ error: 'Upload session not found' });
    if (s.status !== 'active') return res.status(409).json({ error: 'This upload is already being completed.' });
    if (s.chunkLockUntil && new Date(s.chunkLockUntil).getTime() > Date.now()) return res.status(409).json({ error: 'The previous chunk is still being saved.' });
    if (!Number.isInteger(part) || part !== s.nextPart || part > MAX_PARTS) return res.status(400).json({ error: 'Chunks must be uploaded in order' });
    res.json({ url: '/uploads/chunk?uploadId=' + encodeURIComponent(uploadId) + '&partNumber=' + part });
  } catch (err) {
    console.error('[uploads:part-url]', err);
    res.status(500).json({ error: 'Could not prepare upload part' });
  }
});

router.put('/chunk', express.raw({ type: 'application/octet-stream', limit: '9mb' }), async (req, res) => {
  let session;
  let lockAcquired = false;
  try {
    const id = String(req.query.uploadId || '');
    const part = Number(req.query.partNumber);
    session = await findOwnedSession(id, req.user._id);
    if (!session) return res.status(404).json({ error: 'Upload session not found or expired' });
    if (session.status !== 'active') return res.status(409).json({ error: 'This upload is already being completed.' });
    if (!Buffer.isBuffer(req.body) || req.body.length < 1 || req.body.length > CHUNK_BYTES) return res.status(400).json({ error: 'Each chunk must be between 1 byte and 8 MiB.' });
    if (!Number.isInteger(part) || part !== session.nextPart || part > MAX_PARTS) return res.status(409).json({ error: 'Chunk is out of sequence.' });
    if (session.received + req.body.length < session.fileSize && req.body.length < MIN_MULTIPART_PART_BYTES) return res.status(400).json({ error: 'Non-final multipart chunks must be at least 5 MiB.' });
    if (session.received + req.body.length > session.fileSize) return res.status(413).json({ error: 'Uploaded data exceeds the declared file size.' });

    const now = new Date();
    const locked = await UploadSession.findOneAndUpdate({
      _id: id, ownerId: req.user._id, status: 'active', nextPart: part,
      $or: [{ chunkLockUntil: null }, { chunkLockUntil: { $lte: now } }]
    }, { $set: { chunkLockUntil: new Date(Date.now() + CHUNK_LOCK_MS) } }, { new: true });
    if (!locked) return res.status(409).json({ error: 'Another chunk is being saved or the upload state has changed. Retry this part.' });
    lockAcquired = true;

    const savedPart = await uploadPart(locked.fileKey, locked.storageUploadId, part, req.body);
    const updated = await UploadSession.findOneAndUpdate({
      _id: id, ownerId: req.user._id, status: 'active', nextPart: part
    }, {
      $push: { parts: savedPart },
      $inc: { received: req.body.length, nextPart: 1 },
      $set: { chunkLockUntil: null, lastActivityAt: new Date() }
    }, { new: true });
    if (!updated) throw new Error('Upload session changed before the uploaded part could be recorded.');
    res.json({ ok: true, partNumber: part, bytesReceived: updated.received });
  } catch (err) {
    console.error('[uploads:chunk]', err);
    if (lockAcquired && session) await UploadSession.updateOne({ _id: session._id }, { $set: { chunkLockUntil: null } }).catch(() => {});
    res.status(500).json({ error: 'Could not save this file chunk. Retry the same part number.' });
  }
});

router.post('/complete', async (req, res) => {
  const { uploadId, parts } = req.body || {};
  let s;
  try {
    s = await findOwnedSession(uploadId, req.user._id);
    if (!s) return res.status(404).json({ error: 'Upload session not found or expired' });
    if (s.status === 'completed' && s.kind === 'course') {
      const course = s.courseId ? await Course.findById(s.courseId) : await Course.findOne({ uploadSessionId: String(s._id) });
      if (!course) return res.status(404).json({ error: 'Completed course upload record is no longer available.' });
      return res.json({ ok: true, course });
    }
    if (s.status === 'completed' && s.kind === 'exam-answer') {
      return res.json({ ok: true, fileRef: {
        fileKey: s.fileKey, fileName: s.fileName, fileSize: s.fileSize,
        contentType: s.contentType, questionId: s.questionId
      } });
    }
    if (s.status === 'active') {
      if (s.chunkLockUntil && new Date(s.chunkLockUntil).getTime() > Date.now()) return res.status(409).json({ error: 'Wait for the current chunk to finish before completing the upload.' });
      if (s.received !== s.fileSize) return res.status(400).json({ error: 'Upload incomplete: received ' + s.received + ' of ' + s.fileSize + ' bytes.' });
      if (!isValidPartsManifest(parts, s.nextPart - 1)) return res.status(400).json({ error: 'Invalid upload manifest' });
      const claimed = await UploadSession.findOneAndUpdate({
        _id: s._id, ownerId: req.user._id, status: 'active',
        $or: [{ chunkLockUntil: null }, { chunkLockUntil: { $lte: new Date() } }]
      }, { $set: { status: 'completing', chunkLockUntil: null } }, { new: true });
      if (!claimed) return res.status(409).json({ error: 'Upload state changed. Please retry completion.' });
      s = claimed;
    }
    // If the process restarted after S3 completed but before the database record
    // was finalized, HEAD allows safe recovery without requiring the old process.
    let objectExists = false;
    try {
      const head = await tigrisHead(s.fileKey);
      objectExists = Number(head.ContentLength) === Number(s.fileSize);
      if (!objectExists) throw new Error('Completed Tigris object has an unexpected size.');
    } catch (headError) {
      if (headError && (headError.name === 'NotFound' || headError.name === 'NoSuchKey' || headError.$metadata && headError.$metadata.httpStatusCode === 404)) {
        objectExists = false;
      } else if (headError && headError.message === 'Completed Tigris object has an unexpected size.') {
        throw headError;
      } else {
        throw headError;
      }
    }
    if (!objectExists) await completeMultipart(s.fileKey, s.storageUploadId, s.parts);

    if (s.kind === 'exam-answer') {
      s.status = 'completed';
      s.lastActivityAt = new Date();
      await s.save();
      return res.json({ ok: true, fileRef: {
        fileKey: s.fileKey, fileName: s.fileName, fileSize: s.fileSize,
        contentType: s.contentType, questionId: s.questionId
      } });
    }

    const existingCourse = await Course.findOne({ uploadSessionId: String(s._id) });
    if (existingCourse) {
      const originalKey = s.sourceFileKey || s.fileKey;
      if (originalKey && originalKey !== existingCourse.fileKey) await removeTigris(originalKey).catch(err => console.error('[uploads:original-cleanup-retry]', err.message));
      s.status = 'completed'; s.courseId = existingCourse._id; s.lastActivityAt = new Date();
      await s.save();
      return res.json({ ok: true, course: existingCourse });
    }
    const originalUploadedFileKey = s.sourceFileKey || s.fileKey;
    const uploadMime = String(s.contentType || '').toLowerCase();
    const isPdf = isPdfFile(s.fileName, uploadMime);
    const isVideo = isVideoFile(s.fileName, uploadMime);
    if (!s.watermarked && isVideo) {
      const processed = await watermarkVideo(null, s.fileName, req.user._id, s.fileKey);
      s.fileKey = processed.fileKey; s.fileName = processed.fileName;
      s.fileSize = processed.fileSize; s.contentType = processed.contentType; s.watermarked = true;
      await s.save();
    } else if (!s.watermarked && isPdf) {
      const processed = await watermarkPdf(null, s.fileName, req.user._id, s.fileKey);
      s.fileKey = processed.fileKey; s.fileName = processed.fileName;
      s.fileSize = processed.fileSize; s.contentType = processed.contentType; s.watermarked = true;
      await s.save();
    }

    const course = await Course.findOneAndUpdate({ uploadSessionId: String(s._id) }, { $setOnInsert: {
      uploadSessionId: String(s._id), title: s.title, description: s.description, level: s.level, instrument: s.instrument,
      fileId: null, fileKey: s.fileKey, fileName: s.fileName,
      fileSize: s.fileSize, contentType: s.contentType, fileType: s.contentType,
      uploadedBy: req.user._id, trainerId: req.user.role === 'trainer' ? req.user._id : null
    } }, { new: true, upsert: true, setDefaultsOnInsert: true });
    if (s.fileKey !== originalUploadedFileKey) await removeTigris(originalUploadedFileKey).catch(err => console.error('[uploads:original-cleanup]', err.message));
    s.status = 'completed'; s.courseId = course._id; s.lastActivityAt = new Date();
    await s.save();
    try {
      const students = await User.find({ role: 'student', status: 'approved', level: course.level, instrument: course.instrument }).select('phone');
      const recipients = students.map(x => x.phone).filter(Boolean);
      if (recipients.length) await sendSMS(recipients, templates.newCourseUploaded(course.title, course.instrument, course.level));
    } catch (err) { console.error('[uploads:sms]', err.message); }
    res.json({ ok: true, course });
  } catch (err) {
    console.error('[uploads:complete]', err);
    res.status(500).json({ error: err.message || 'Could not complete upload. The session is retained so completion can be retried.' });
  }
});

router.post('/abort', async (req, res) => {
  try {
    const s = await findOwnedSession(req.body && req.body.uploadId, req.user._id);
    if (s && s.status !== 'active') return res.status(409).json({ error: 'This upload is already being completed or has completed.' });
    if (s && s.chunkLockUntil && new Date(s.chunkLockUntil).getTime() > Date.now()) return res.status(409).json({ error: 'Wait for the current chunk to finish before aborting the upload.' });
    if (s) await cleanupUploadSession(s, 'user-abort');
    res.json({ ok: true });
  } catch (err) {
    console.error('[uploads:abort]', err);
    res.status(500).json({ error: 'Could not abort upload' });
  }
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
      const rawMetadata = head.Metadata || {};
      const m = Object.fromEntries(Object.entries(rawMetadata).map(([key, value]) => [String(key).toLowerCase(), value]));
      if (m.kind !== 'exam-answer' || m.uploadedby !== String(userId) || m.examid !== String(examId) || m.questionid !== String(questionId)) return null;
      return { fileKey: fileRef.fileKey, fileName: safeName(fileRef.fileName || 'exam-answer'), contentType: mime(head.ContentType || 'application/octet-stream'), fileSize: Number(head.ContentLength || 0) };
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
