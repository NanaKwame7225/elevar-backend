const express = require('express');
const multer = require('multer');
const Settings = require('../models/Settings');
const { requireAuth, requireRole } = require('../middleware/auth');
const { getGridFSBucket } = require('../gridfs');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }); // 5MB logo cap

async function getOrCreate() {
  let s = await Settings.findOne({ key: 'appearance' });
  if (!s) s = await Settings.create({ key: 'appearance' });
  return s;
}

// Public: anyone (even logged out) can read theme + whether a custom logo exists,
// so the login/hero page is branded correctly before sign-in.
router.get('/appearance', async (req, res) => {
  try {
    const s = await getOrCreate();
    res.json({
      theme: s.theme || {},
      hasLogo: !!s.logoFileId,
      updatedAt: s.updatedAt
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public: serve the current logo image (falls back to 404 so frontend uses bundled default)
router.get('/logo', async (req, res) => {
  try {
    const s = await getOrCreate();
    if (!s.logoFileId) return res.status(404).json({ error: 'No custom logo set' });
    const bucket = getGridFSBucket();
    bucket.openDownloadStream(s.logoFileId)
      .on('error', () => res.status(404).end())
      .pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: update theme colours
router.post('/appearance', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const s = await getOrCreate();
    const { theme } = req.body;
    if (theme && typeof theme === 'object') {
      s.theme = { ...s.theme.toObject?.() ?? s.theme, ...theme };
    }
    s.updatedAt = new Date();
    await s.save();
    res.json({ message: 'Appearance updated', theme: s.theme });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: upload/replace the logo
router.post('/logo', requireAuth, requireRole('manager'), upload.single('logo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No logo file provided' });
    const s = await getOrCreate();
    const bucket = getGridFSBucket();

    // delete old logo if present
    if (s.logoFileId) { await bucket.delete(s.logoFileId).catch(() => {}); }

    const uploadStream = bucket.openUploadStream(req.file.originalname, { contentType: req.file.mimetype });
    uploadStream.end(req.file.buffer);
    uploadStream.on('finish', async () => {
      s.logoFileId = uploadStream.id;
      s.updatedAt = new Date();
      await s.save();
      res.json({ message: 'Logo updated' });
    });
    uploadStream.on('error', (err) => res.status(500).json({ error: err.message }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
