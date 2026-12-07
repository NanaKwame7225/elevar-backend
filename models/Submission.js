const mongoose = require('mongoose');

const answerSchema = new mongoose.Schema({
  questionId: { type: mongoose.Schema.Types.ObjectId, required: true },
  type: { type: String, enum: ['mcq', 'file'], required: true },

  // MCQ answer
  selectedIndex: { type: Number, default: null },
  isCorrect: { type: Boolean, default: null },
  pointsAwarded: { type: Number, default: 0 },

  // File answer (Tigris-first; GridFS retained for legacy records)
  fileId: { type: mongoose.Schema.Types.ObjectId, default: null },
  fileKey: { type: String, default: null },
  contentType: { type: String, default: 'application/octet-stream' },
  fileSize: { type: Number, default: 0 },
  fileName: { type: String, default: null },
  manualScore: { type: Number, default: null }, // set by manager when grading file answers
  feedback: { type: String, default: '' }
}, { _id: false });

const submissionSchema = new mongoose.Schema({
  examId: { type: mongoose.Schema.Types.ObjectId, ref: 'Exam', required: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

  answers: { type: [answerSchema], default: [] },

  totalPoints: { type: Number, default: 0 },      // sum of all question points possible
  scoredPoints: { type: Number, default: 0 },      // sum of pointsAwarded + manualScore
  percentage: { type: Number, default: null },

  // 'awaiting_grading' if exam has any file questions until manager grades them
  status: { type: String, enum: ['awaiting_grading', 'graded'], default: 'awaiting_grading' },

  gradedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  gradedAt: { type: Date, default: null },

  submittedAt: { type: Date, default: Date.now }
});

submissionSchema.index({ examId: 1, studentId: 1 }, { unique: true });

module.exports = mongoose.model('Submission', submissionSchema);
