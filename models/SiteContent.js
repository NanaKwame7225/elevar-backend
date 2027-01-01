const mongoose = require('mongoose');
const siteContentSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 140 },
  body: { type: String, default: '', maxlength: 5000 },
  category: { type: String, default: 'News', trim: true, maxlength: 50 },
  ctaLabel: { type: String, default: '', trim: true, maxlength: 60 },
  ctaUrl: { type: String, default: '', trim: true, maxlength: 500 },
  fileId: { type: mongoose.Schema.Types.ObjectId, default: null },
  fileName: { type: String, default: '' },
  fileMime: { type: String, default: '' },
  published: { type: Boolean, default: true },
  sortOrder: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
module.exports = mongoose.model('SiteContent', siteContentSchema);
