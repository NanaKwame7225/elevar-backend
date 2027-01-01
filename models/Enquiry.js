const mongoose = require('mongoose');

const enquirySchema = new mongoose.Schema({
  name: { type: String, trim: true, maxlength: 100, default: 'Unknown caller' },
  phone: { type: String, trim: true, maxlength: 30, default: '' },
  email: { type: String, trim: true, lowercase: true, maxlength: 160, default: '' },
  topic: { type: String, trim: true, maxlength: 120, default: 'General enquiry' },
  message: { type: String, trim: true, maxlength: 2000, required: true },
  channel: { type: String, enum: ['web', 'sms', 'call'], default: 'web' },
  status: { type: String, enum: ['new', 'in_progress', 'answered', 'closed'], default: 'new' },
  response: { type: String, trim: true, maxlength: 2000, default: '' },
  responseSentAt: { type: Date, default: null },
  autoReply: { type: Boolean, default: false },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  providerMessageId: { type: String, default: '' },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true });

const templateSchema = new mongoose.Schema({
  label: { type: String, trim: true, maxlength: 80 },
  keywords: [{ type: String, trim: true, lowercase: true, maxlength: 40 }],
  response: { type: String, trim: true, maxlength: 1000 },
  active: { type: Boolean, default: true }
}, { _id: true });

const enquiryConfigSchema = new mongoose.Schema({
  key: { type: String, default: 'agent', unique: true },
  agentName: { type: String, default: 'Elevar Assistant' },
  autoReplyEnabled: { type: Boolean, default: false },
  templates: { type: [templateSchema], default: [] },
  fallbackResponse: { type: String, default: 'Thank you for contacting Elevar Music Academy. Our team has received your message and will get back to you shortly.' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  updatedAt: { type: Date, default: Date.now }
});

module.exports = {
  Enquiry: mongoose.model('Enquiry', enquirySchema),
  EnquiryConfig: mongoose.model('EnquiryConfig', enquiryConfigSchema)
};
