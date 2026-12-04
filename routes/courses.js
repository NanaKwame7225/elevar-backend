const express = require('express');
const Course = require('../models/Course');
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
    } else {
      if (req.query.level) filter.level = req.query.level;
      if (req.query.instrument) filter.instrument = req.query.instrument;
    }
    const courses = await Course.find(filter).sort({ createdAt: -1 });
    res.json(courses);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Large object-storage download. Signed URL allows browser streaming and range requests.
router.get('/:id/download-url', requireAuth, requireApproved, courseDownloadUrl);

// --- Download a course file (student must match level+instrument; manager can always) ---
router.get('/:id/download', requireAuth, requireApproved, async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });

    if (req.user.role === 'student' &&
        (course.level !== req.user.level || course.instrument !== req.user.instrument)) {
      return res.status(403).json({ error: 'This content is not assigned to your level/instrument' });
    }

    if (!course.fileId) return res.status(404).json({ error: 'This file is not available in academy storage.' });
    const bucket = getGridFSBucket();
    const safeName = String(course.fileName || 'course-material').replace(/[\\/\\r\\n"]/g, '_');
    res.set('Content-Type', course.contentType || course.fileType || 'application/octet-stream');
    res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(safeName));
    const stream = bucket.openDownloadStream(course.fileId);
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
