require('dotenv').config();
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const { initGridFS } = require('./gridfs');

const authRoutes = require('./routes/auth');
const courseRoutes = require('./routes/courses');
const examRoutes = require('./routes/exams');
const settingsRoutes = require('./routes/settings');
const { uploadsRouter } = require('./routes/uploads');
const smsRoutes = require('./routes/sms');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'Elevar Music Academy API' });
});

app.use('/api/auth', authRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/exams', examRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/uploads', uploadsRouter);
app.use('/api/sms', smsRoutes);

const PORT = process.env.PORT || 8080;
const MONGO_URI = process.env.MONGO_URI;

if (!MONGO_URI) {
  console.error('MONGO_URI is not set. Add it in Render environment variables.');
  process.exit(1);
}

mongoose.connect(MONGO_URI)
  .then(() => {
    console.log('MongoDB connected');
    initGridFS();
    app.listen(PORT, () => console.log(`Elevar Music Academy API running on port ${PORT}`));
  })
  .catch(err => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });
