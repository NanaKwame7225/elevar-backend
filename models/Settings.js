const mongoose = require('mongoose');

// Single-document collection holding the academy's appearance settings so the
// logo and colours can be changed from the manager UI without redeploying.
const settingsSchema = new mongoose.Schema({
  key: { type: String, default: 'appearance', unique: true },

  // Logo stored in GridFS (so it persists and can be swapped anytime)
  logoFileId: { type: mongoose.Schema.Types.ObjectId, default: null },

  // Theme colours (hex). Null => frontend uses its built-in defaults.
  theme: {
    curtain: { type: String, default: null },        // dark background
    curtainDeep: { type: String, default: null },
    accent: { type: String, default: null },          // primary accent (gold/green/blue)
    accentBright: { type: String, default: null },
    metallic: { type: String, default: null },        // logo blue
    ivory: { type: String, default: null }            // light panels
  },

  updatedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Settings', settingsSchema);
