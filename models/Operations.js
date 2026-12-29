const mongoose = require('mongoose');

const lessonSessionSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 120 },
  instrument: { type: String, required: true, trim: true, maxlength: 80 },
  level: { type: String, enum: ['Beginner', 'Intermediate', 'Advanced'], default: 'Beginner' },
  trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  studentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  startAt: { type: Date, required: true },
  endAt: { type: Date, required: true },
  location: { type: String, trim: true, maxlength: 160, default: '' },
  notes: { type: String, trim: true, maxlength: 1000, default: '' },
  status: { type: String, enum: ['scheduled', 'completed', 'cancelled'], default: 'scheduled' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true });

const attendanceSchema = new mongoose.Schema({
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'LessonSession', required: true },
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  status: { type: String, enum: ['present', 'late', 'absent', 'excused'], required: true },
  notes: { type: String, trim: true, maxlength: 500, default: '' },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true });
attendanceSchema.index({ sessionId: 1, studentId: 1 }, { unique: true });

const feeRecordSchema = new mongoose.Schema({
  studentId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  description: { type: String, required: true, trim: true, maxlength: 160 },
  amountDue: { type: Number, required: true, min: 0 },
  amountPaid: { type: Number, default: 0, min: 0 },
  currency: { type: String, default: 'GHS', enum: ['GHS'] },
  dueDate: { type: Date, default: null },
  paymentMethod: { type: String, enum: ['cash', 'mobile_money', 'bank_transfer', 'card', 'other', ''], default: '' },
  paymentReference: { type: String, trim: true, maxlength: 160, default: '' },
  notes: { type: String, trim: true, maxlength: 500, default: '' },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true });
feeRecordSchema.virtual('balance').get(function(){ return Math.max(0, Number(this.amountDue || 0) - Number(this.amountPaid || 0)); });
feeRecordSchema.set('toJSON', { virtuals: true });
feeRecordSchema.set('toObject', { virtuals: true });

module.exports = {
  LessonSession: mongoose.model('LessonSession', lessonSessionSchema),
  Attendance: mongoose.model('Attendance', attendanceSchema),
  FeeRecord: mongoose.model('FeeRecord', feeRecordSchema)
};
