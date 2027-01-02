require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { initGridFS } = require('./gridfs');

const authRoutes = require('./routes/auth');
const academyCourseRoutes = require('./routes/academy-courses');
const courseRoutes = require('./routes/courses');
const examRoutes = require('./routes/exams');
const settingsRoutes = require('./routes/settings');
const { uploadsRouter, migrateExistingCourseWatermarks } = require('./routes/uploads');
const smsRoutes = require('./routes/sms');
const enquiryRoutes = require('./routes/enquiries');
const operationsRoutes = require('./routes/operations');
const siteContentRoutes = require('./routes/site-content');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const allowedOrigins = new Set(['https://nanakwame7225.github.io', 'https://elevar-music-academy.onrender.com', ...(process.env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean)]);
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.add('http://localhost:5500');
  allowedOrigins.add('http://127.0.0.1:5500');
}
app.use(cors({ origin(origin, callback) {
  if (!origin || allowedOrigins.has(origin)) return callback(null, true);
  return callback(null, false);
} }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use(express.json({ limit: '10mb' }));

app.use('/api', (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    res.set('Retry-After', '2');
    res.set('Cache-Control', 'no-store');
    return res.status(503).json({
      error: 'The academy system is starting. Please wait a moment and try again.',
      code: 'DATABASE_STARTING',
      retryable: true
    });
  }
  next();
});


app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'Elevar Music Academy API' });
});
app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({ status: mongoose.connection.readyState === 1 ? 'ok' : 'starting', database: mongoose.connection.readyState === 1 ? 'connected' : 'connecting' });
});

app.use('/api/auth', authRoutes);
app.use('/api/academy-courses', academyCourseRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/exams', examRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/uploads', uploadsRouter);
app.use('/api/sms', smsRoutes);
app.use('/api/enquiries', enquiryRoutes);
app.use('/api/operations', operationsRoutes);
app.use('/api/site-content', siteContentRoutes);

const PORT = process.env.PORT || 8080;
const MONGO_URI = process.env.MONGO_URI;

if (!MONGO_URI) {
  console.error('MONGO_URI is not set. Add it in Render environment variables.');
  process.exit(1);
}

app.listen(PORT, () => console.log(`Elevar Music Academy API listening on port ${PORT}; database readiness is reported separately`));

mongoose.connect(MONGO_URI)
  .then(() => {
    console.log('MongoDB connected');
    initGridFS();
    // Existing-file watermark backfill is intentionally opt-in.
    // Render restarts/redeploys can interrupt long video conversions; starting
    // the full scan on every boot repeatedly reprocesses the same files.
    // Enable RUN_WATERMARK_MIGRATION=true only after database storage capacity
    // is sufficient and a controlled backfill window has been arranged.
    if (String(process.env.RUN_WATERMARK_MIGRATION || '').toLowerCase() === 'true') {
      console.log('[watermark:migration:scheduled] Opt-in lesson-file backfill queued');
      setImmediate(async () => {
        try {
          const summary = await migrateExistingCourseWatermarks();
          console.log('[watermark:migration:server-result]', JSON.stringify(summary));
        } catch (err) {
          console.error('[watermark:migration:fatal]', err && err.stack ? err.stack : err);
        }
      });
    } else {
      console.log('[watermark:migration:disabled] Existing-file backfill is paused; new uploads remain watermarked.');
    }
  })
  .catch(err => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });
