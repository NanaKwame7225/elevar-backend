const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  phone: { type: String, required: true }, // primary account phone
  managerSmsNumbers: { type: [{ type: String, trim: true }], default: undefined }, // manager-controlled enquiry alert recipients
  password: { type: String, required: true },
  role: { type: String, enum: ['student', 'manager', 'trainer'], default: 'student' },

  // Approval workflow: students (and manager-created accounts) start pending
  // until an approved manager assigns level + instrument.
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },

  level: { type: String, enum: ['Beginner', 'Intermediate', 'Advanced', null], default: null },
  instrument: { type: String, default: null }, // e.g. Piano, Guitar, Violin, Voice, Drums

  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approvedAt: { type: Date, default: null },

  trainerInviteTokenHash: { type: String, default: null },
  trainerInviteExpiresAt: { type: Date, default: null },
  trainerBio: { type: String, default: '' },
  passwordResetCodeHash: { type: String, default: null },
  passwordResetExpiresAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('User', userSchema);