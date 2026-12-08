const mongoose = require('mongoose');

const uploadSessionSchema = new mongoose.Schema({
  _id: { type: String },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  status: { type: String, enum: ['active', 'completing', 'completed'], default: 'active', index: true },
  storageUploadId: { type: String, required: true },
  fileKey: { type: String, required: true },
  sourceFileKey: { type: String, required: true },
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', default: null },
  watermarked: { type: Boolean, default: false },
  kind: { type: String, enum: ['course', 'exam-answer'], required: true },
  title: String,
  description: { type: String, default: '' },
  level: String,
  instrument: String,
  examId: String,
  questionId: String,
  fileName: { type: String, required: true },
  fileSize: { type: Number, required: true },
  contentType: { type: String, default: 'application/octet-stream' },
  received: { type: Number, default: 0 },
  nextPart: { type: Number, default: 1 },
  parts: { type: [new mongoose.Schema({ PartNumber: Number, ETag: String, Size: Number }, { _id: false })], default: [] },
  chunkLockUntil: { type: Date, default: null },
  lastActivityAt: { type: Date, default: Date.now, index: true }
}, { timestamps: true, versionKey: false });

// Sessions are cleaned by the application so their remote multipart uploads can be aborted first.
module.exports = mongoose.models.UploadSession || mongoose.model('UploadSession', uploadSessionSchema);
