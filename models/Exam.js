const mongoose = require('mongoose');

const questionSchema = new mongoose.Schema({
  type: { type: String, enum: ['mcq', 'file'], required: true },
  question: { type: String, required: true },
  points: { type: Number, default: 1 },

  // MCQ-only fields
  options: { type: [String], default: undefined },
  correctIndex: { type: Number, default: undefined }, // never sent to students

  // File-question-only fields (e.g. "record yourself playing this piece and upload it")
  instructions: { type: String, default: '' }
}, { _id: true });

const examSchema = new mongoose.Schema({
  title: { type: String, required: true },
  description: { type: String, default: '' },
  level: { type: String, enum: ['Beginner', 'Intermediate', 'Advanced'], required: true },
  instrument: { type: String, required: true },

  questions: { type: [questionSchema], required: true },

  durationMinutes: { type: Number, default: 60 },
  dueDate: { type: Date, default: null },

  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Exam', examSchema);
