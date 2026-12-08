const express = require('express');
const jwt = require('jsonwebtoken');
const Course = require('../models/Course');
const User = require('../models/User');
const { requireAuth, requireRole, requireApproved } = require('../middleware/auth');
const { getGridFSBucket } = require('../gridfs');

const router = express.Router();
const { courseDownloadUrl, deleteStoredFile } = require('./uploads');

// All new course files use /api/uploads multipart direct-to-object-storage.
router.post('/', requireAuth, requireRole('manager'), (req, res) => {
  res.status(410).json({ error: 'Use the multipart upload flow at /api/uploads/init for course files.' });
});

// --- List courses. Manager sees all (optionally filtered); student sees only their level+instrument ---
router.get('/', requireAuth, requireApproved, async (req, res) => {
  try {
    const filter = {};
    if (req.user.role === 'student') {
      filter.level = req.user.level;
      filter.instrument = req.user.instrument;
    } else if (req.user.role === 'trainer') {
      filter.instrument = req.user.instrument;
      filter.uploadedBy = req.user._id;
    } else {
      if (req.query.level) filter.level = req.query.level;
      if (req.query.instrument) filter.instrument = req.query.instrument;
    }
    const courses = await Course.find(filter).populate('uploadedBy', 'name email role').sort({ createdAt: -1 });
    // Never expose storage identifiers or internal upload keys to student clients.
    if (req.user.role === 'student') {
      return res.json(courses.map(course => ({
        _id: course._id,
        title: course.title,
        description: course.description,
        level: course.level,
        instrument: course.instrument,
        fileName: course.fileName,
        fileType: course.fileType,
        contentType: course.contentType,
        fileSize: course.fileSize,
        downloadAllowed: Array.isArray(course.downloadAccess) && course.downloadAccess.some(id => String(id) === String(req.user._id)),
        createdAt: course.createdAt
      })));
    }
    res.json(courses);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Student view links are short-lived and scoped to one approved student's assigned course.
router.get('/:id/view-url', requireAuth, requireApproved, async (req, res) => {
  try {
    if (req.user.role !== 'student') return res.status(403).json({ error: 'Student viewing links are only issued to students.' });
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    if (course.level !== req.user.level || course.instrument !== req.user.instrument) {
      return res.status(403).json({ error: 'This material is not assigned to your level/instrument' });
    }
    if (!course.fileId && !course.fileKey) return res.status(415).json({ error: 'This older external file cannot be securely previewed yet. Please ask the manager to re-upload it.' });
    const token = jwt.sign({ purpose: 'course-view', courseId: String(course._id), userId: String(req.user._id) }, require('../middleware/auth').JWT_SECRET, { expiresIn: '1h' });
    res.json({ url: '/api/courses/' + course._id + '/view?token=' + encodeURIComponent(token), fileName: course.fileName, contentType: course.contentType || course.fileType || 'application/octet-stream' });
  } catch (err) {
    console.error('[courses:view-url]', err);
    res.status(500).json({ error: 'Could not prepare lesson preview' });
  }
});

// Authenticated, short-lived inline stream. Supports HTTP byte ranges for video seeking.
router.get('/:id/view', async (req, res) => {
  try {
    const claims = jwt.verify(String(req.query.token || ''), require('../middleware/auth').JWT_SECRET);
    if (claims.purpose !== 'course-view' || !claims.userId || claims.courseId !== String(req.params.id)) return res.status(403).json({ error: 'Invalid lesson viewing permission' });
    // Re-check the account and assignment on every stream/range request. A copied
    // viewing URL stops working if the student is suspended or the assignment changes.
    const student = await User.findById(claims.userId).select('role status level instrument');
    if (!student || student.role !== 'student' || student.status !== 'approved') {
      return res.status(403).json({ error: 'Student account is not authorized to view this lesson' });
    }
    const course = await Course.findById(req.params.id);
    if (!course || (!course.fileId && !course.fileKey)) return res.status(404).json({ error: 'Lesson file not found' });
    if (String(course._id) !== claims.courseId) return res.status(403).json({ error: 'Lesson permission mismatch' });
    if (course.level !== student.level || course.instrument !== student.instrument) {
      return res.status(403).json({ error: 'This lesson is no longer assigned to this student' });
    }
    const file = course.fileKey
      ? await require('../storage/tigris').headObject(course.fileKey)
      : await getGridFSBucket().find({ _id: course.fileId }).next();
    if (!file) return res.status(404).json({ error: 'Stored lesson file not found' });
    const size = Number(course.fileKey ? file.ContentLength || 0 : file.length || 0);
    const type = course.contentType || course.fileType || (course.fileKey ? file.ContentType : file.contentType) || 'application/octet-stream';
    const safePreview = type === 'application/pdf' || type.startsWith('video/') || type.startsWith('audio/') || ['image/png','image/jpeg','image/gif','image/webp'].includes(type);
    if (!safePreview) return res.status(415).json({ error: 'This file format is not supported for secure in-browser viewing. Ask the manager to upload a PDF or supported media format.' });
    const safeName = String(course.fileName || 'lesson').split('/').join('_').split(String.fromCharCode(92)).join('_').split(String.fromCharCode(13)).join('_').split(String.fromCharCode(10)).join('_').split('"').join('_');
    res.set({ 'Content-Type': type, 'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(safeName), 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    let start = 0, end = Math.max(0, size - 1), status = 200;
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || !size) { res.set('Content-Range', 'bytes */' + size); return res.status(416).end(); }
      if (!match[1] && !match[2]) { res.set('Content-Range', 'bytes */' + size); return res.status(416).end(); }
      if (!match[1]) { const suffix = Number(match[2]); start = Math.max(0, size - suffix); }
      else start = Number(match[1]);
      if (match[1] && match[2]) end = Math.min(Number(match[2]), size - 1);
      if (start >= size || end < start) { res.set('Content-Range', 'bytes */' + size); return res.status(416).end(); }
      status = 206;
      res.set({ 'Content-Range': 'bytes ' + start + '-' + end + '/' + size, 'Content-Length': String(end - start + 1) });
    } else {
      res.set('Content-Length', String(size));
    }
    res.status(status);
    const stream = course.fileKey
      ? (await require('../storage/tigris').getObject(course.fileKey, range ? 'bytes=' + start + '-' + end : undefined)).Body
      : getGridFSBucket().openDownloadStream(course.fileId, { start, end: end + 1 });
    stream.on('error', err => { console.error('[courses:view]', err); if (!res.headersSent) res.status(404).end(); else res.destroy(err); });
    stream.pipe(res);
  } catch (err) {
    if (err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError') return res.status(403).json({ error: 'Lesson viewing link expired. Reopen the lesson.' });
    console.error('[courses:view]', err);
    res.status(500).json({ error: 'Could not stream lesson' });
  }
});

// Managers can grant or revoke downloads for an individual approved student.
router.post('/:id/download-access/:studentId', requireAuth, requireApproved, requireRole('manager'), async (req, res) => {
  try {
    const [course, student] = await Promise.all([
      Course.findById(req.params.id),
      User.findById(req.params.studentId).select('role status level instrument name')
    ]);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    if (!student || student.role !== 'student' || student.status !== 'approved') return res.status(404).json({ error: 'Approved student not found' });
    if (course.level !== student.level || course.instrument !== student.instrument) return res.status(400).json({ error: 'Student must be assigned to this course level and instrument before download access can be granted.' });
    if (!course.fileId && !course.fileKey) return res.status(400).json({ error: 'This material is not available for secure download.' });
    if (!Array.isArray(course.downloadAccess)) course.downloadAccess = [];
    if (!course.downloadAccess.some(id => String(id) === String(student._id))) course.downloadAccess.push(student._id);
    await course.save();
    res.json({ message: 'Download access granted.', studentId: String(student._id), granted: true });
  } catch (err) {
    console.error('[courses:grant-download]', err);
    res.status(500).json({ error: 'Could not grant download access.' });
  }
});

router.delete('/:id/download-access/:studentId', requireAuth, requireApproved, requireRole('manager'), async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    course.downloadAccess = (course.downloadAccess || []).filter(id => String(id) !== String(req.params.studentId));
    await course.save();
    res.json({ message: 'Download access revoked.', studentId: req.params.studentId, granted: false });
  } catch (err) {
    console.error('[courses:revoke-download]', err);
    res.status(500).json({ error: 'Could not revoke download access.' });
  }
});

// A student can download only when a manager has explicitly granted access to this exact course.
router.get('/:id/download-url', requireAuth, requireApproved, async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    if (req.user.role !== 'manager') {
      const assigned = course.level === req.user.level && course.instrument === req.user.instrument;
      const granted = (course.downloadAccess || []).some(id => String(id) === String(req.user._id));
      if (req.user.role !== 'student' || !assigned || !granted) return res.status(403).json({ error: 'A manager has not granted download access to this material.' });
    }
    return courseDownloadUrl(req, res);
  } catch (err) {
    res.status(500).json({ error: 'Could not prepare download.' });
  }
});

// --- Download a course file (student must match level+instrument; manager can always) ---
router.get('/:id/download', requireAuth, requireApproved, async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });

    if (req.user.role !== 'manager') {
      const assigned = course.level === req.user.level && course.instrument === req.user.instrument;
      const granted = (course.downloadAccess || []).some(id => String(id) === String(req.user._id));
      if (req.user.role !== 'student' || !assigned || !granted) return res.status(403).json({ error: 'A manager has not granted download access to this material.' });
    }

    if (!course.fileId && !course.fileKey) return res.status(404).json({ error: 'This file is not available in academy storage.' });
    const safeName = String(course.fileName || 'course-material').replace(/[\\/\\r\\n"]/g, '_');
    res.set('Content-Type', course.contentType || course.fileType || 'application/octet-stream');
    res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(safeName));
    const stream = course.fileKey
      ? (await require('../storage/tigris').getObject(course.fileKey)).Body
      : getGridFSBucket().openDownloadStream(course.fileId);
    stream.on('error', err => {
      console.error('[courses:download]', err);
      if (!res.headersSent) res.status(404).json({ error: 'Stored file could not be found.' });
      else res.destroy(err);
    });
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Manager deletes course content ---
router.delete('/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    if (course.fileKey) await deleteStoredFile(course.fileKey).catch(err => { throw err; });
    if (course.fileId) {
      const bucket = getGridFSBucket();
      await bucket.delete(course.fileId).catch(() => {});
    }
    await course.deleteOne();
    res.json({ message: 'Course deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
