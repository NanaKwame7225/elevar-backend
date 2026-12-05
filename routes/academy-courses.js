const express = require('express');
const mongoose = require('mongoose');
const { requireAuth, requireRole, requireApproved } = require('../middleware/auth');
const router = express.Router();

const schema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', maxlength: 3000 },
  status: { type: String, enum: ['upcoming','open','active','closed'], default: 'upcoming' },
  startDate: { type: Date, default: null },
  duration: { type: String, default: '', maxlength: 80 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, default: Date.now }
});
schema.index({ title: 1 }, { unique: true });
const AcademyCourse = mongoose.models.AcademyCourse || mongoose.model('AcademyCourse', schema);

// Public enrollment list: the student registration form can load manager-created courses before sign-in.
router.get('/enrollment-options', async (req,res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const courses = await AcademyCourse.find({ status: { $in: ['upcoming','open','active'] } })
      .select('title status startDate duration')
      .sort({ title: 1 });
    res.json(courses);
  } catch(err) {
    res.status(500).json({ error: 'Could not load enrollment courses.' });
  }
});

router.get('/', requireAuth, requireApproved, async (req,res) => {
  try {
    // Approved students may read the public-facing course announcements; only managers seed or edit the catalogue.
    if (req.user.role === 'manager') {
      await AcademyCourse.updateOne({ title: 'Sound Engineering' }, { $setOnInsert: { title: 'Sound Engineering', description: 'An upcoming programme covering audio recording, mixing, live sound, studio workflows and sound production fundamentals.', status: 'upcoming', duration: '', startDate: null, createdBy: req.user._id } }, { upsert: true });
    }
    res.json(await AcademyCourse.find().sort({ createdAt: -1 }));
  }
  catch(err) { res.status(500).json({error:'Could not load academy courses.'}); }
});
router.post('/', requireAuth, requireApproved, requireRole('manager'), async (req,res) => {
  try {
    const title=String(req.body.title||'').trim();
    const status=String(req.body.status||'upcoming');
    if(!title) return res.status(400).json({error:'Course name is required.'});
    if(!['upcoming','open','active','closed'].includes(status)) return res.status(400).json({error:'Invalid course status.'});
    const course=await AcademyCourse.create({
      title, status, description:String(req.body.description||'').trim(),
      duration:String(req.body.duration||'').trim(),
      startDate:req.body.startDate ? new Date(req.body.startDate) : null,
      createdBy:req.user._id
    });
    res.status(201).json(course);
  } catch(err) {
    if(err.code===11000) return res.status(409).json({error:'A course with this name already exists.'});
    res.status(500).json({error:'Could not add academy course.'});
  }
});
router.delete('/:id', requireAuth, requireApproved, requireRole('manager'), async (req,res) => {
  try {
    if(!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({error:'Invalid course identifier.'});
    const deleted=await AcademyCourse.findByIdAndDelete(req.params.id);
    if(!deleted) return res.status(404).json({error:'Course not found.'});
    res.json({message:'Course removed from catalogue.'});
  } catch(err) { res.status(500).json({error:'Could not remove academy course.'}); }
});
module.exports=router;
