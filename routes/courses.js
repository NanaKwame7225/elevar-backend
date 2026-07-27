const express = require('express');
const multer = require('multer');
const Course = require('../models/Course');
const { requireAuth, requireRole, requireApproved } = require('../middleware/auth');
const { getGridFSBucket } = require('../gridfs');
const { sendSMS, templates } = require('../utils/sms');
const User = require('../models/User');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } }); // 100MB cap

// --- Manager uploads course content for a specific level + instrument ---
router.post('/', requireAuth, requireRole('manager'), upload.single('file'), async (req, res) => {
  try {
    const { title, description, level, instrument } = req.body;
    if (!title || !level || !instrument || !req.file) {
      return res.status(400).json({ error: 'Title, level, instrument, and a file are required' });
    }

    const bucket = getGridFSBucket();
    const uploadStream = bucket.openUploadStream(req.file.originalname, {
      contentType: req.file.mimetype
    });
    uploadStream.end(req.file.buffer);

    uploadStream.on('finish', async () => {
      const course = await Course.create({
        title, description: description || '', level, instrument,
        fileId: uploadStream.id,
        fileName: req.file.originalname,
        fileType: req.file.mimetype,
        fileSize: req.file.size,
        uploadedBy: req.user._id
      });

      // Notify approved students in that level + instrument
      const students = await User.find({ role: 'student', status: 'approved', level, instrument });
      if (students.length) {
        sendSMS(students.map(s => s.phone), templates.newCourseUploaded(title, instrument, level)).catch(() => {});
      }

      res.status(201).json(course);
    });

    uploadStream.on('error', (err) => res.status(500).json({ error: err.message }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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

// --- Download a course file (student must match level+instrument; manager can always) ---
router.get('/:id/download', requireAuth, requireApproved, async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });

    if (req.user.role === 'student' &&
        (course.level !== req.user.level || course.instrument !== req.user.instrument)) {
      return res.status(403).json({ error: 'This content is not assigned to your level/instrument' });
    }

    const bucket = getGridFSBucket();
    res.set('Content-Type', course.fileType || 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${course.fileName}"`);
    bucket.openDownloadStream(course.fileId).pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Manager deletes course content ---
router.delete('/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const course = await Course.findById(req.params.id);
    if (!course) return res.status(404).json({ error: 'Course not found' });
    const bucket = getGridFSBucket();
    await bucket.delete(course.fileId).catch(() => {});
    await course.deleteOne();
    res.json({ message: 'Course deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
