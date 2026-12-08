const mongoose = require('mongoose');

const courseSchema = new mongoose.Schema({
  title: { type: String, required: true },
  description: { type: String, default: '' },
  level: { type: String, enum: ['Beginner', 'Intermediate', 'Advanced'], required: true },
  instrument: { type: String, required: true }, // Piano, Guitar, Violin, Voice, Drums, Music Theory, etc

  // File stored in GridFS (persists across Railway restarts, unlike local disk)
  fileId: { type: mongoose.Schema.Types.ObjectId, default: null },
  fileKey: { type: String, default: null },
  uploadSessionId: { type: String, default: null, unique: true, sparse: true },
  contentType: { type: String, default: 'application/octet-stream' },
  fileName: { type: String, required: true },
  fileType: { type: String, default: '' },
  fileSize: { type: Number, default: 0 },

  // Students explicitly authorized by a manager to download this material.
  downloadAccess: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdAt: { type: Date, default: Date.now }
});

courseSchema.index({ level: 1, instrument: 1 });

module.exports = mongoose.model('Course', courseSchema);
