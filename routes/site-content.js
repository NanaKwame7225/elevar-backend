const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const SiteContent = require('../models/SiteContent');
const { requireAuth, requireRole } = require('../middleware/auth');
const { getGridFSBucket } = require('../gridfs');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const allowed = ['image/jpeg','image/png','image/webp','image/gif','application/pdf'];
    if (!allowed.includes(file.mimetype)) return cb(new Error('Only JPG, PNG, WEBP, GIF images and PDF documents are supported.'));
    cb(null, true);
  }
});
const safe = item => ({
  id: item._id, title: item.title, body: item.body, category: item.category,
  ctaLabel: item.ctaLabel, ctaUrl: item.ctaUrl, fileName: item.fileName,
  fileMime: item.fileMime, published: item.published, sortOrder: item.sortOrder,
  createdAt: item.createdAt, mediaUrl: item.fileId ? '/api/site-content/media/' + item._id : ''
});
function cleanText(value, max) { return String(value || '').trim().slice(0, max); }
function validUrl(value) {
  if (!value) return '';
  try { const u = new URL(value); return ['https:','http:','mailto:','tel:'].includes(u.protocol) ? u.toString() : ''; }
  catch (_) { return ''; }
}

// Public website: only published items are visible.
router.get('/', async (req,res) => {
  try {
    const items = await SiteContent.find({ published: true }).sort({ sortOrder: 1, createdAt: -1 }).limit(40);
    res.set('Cache-Control','no-store').json(items.map(safe));
  } catch(err) { res.status(500).json({error:'Could not load academy updates.'}); }
});

// Public media endpoint for published content only.
router.get('/media/:id', async (req,res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).end();
    const item = await SiteContent.findOne({_id:req.params.id,published:true});
    if (!item || !item.fileId) return res.status(404).end();
    res.set('Cache-Control','public, max-age=300');
    res.set('Content-Type', item.fileMime || 'application/octet-stream');
    res.set('X-Content-Type-Options','nosniff');
    getGridFSBucket().openDownloadStream(item.fileId).on('error',()=>res.status(404).end()).pipe(res);
  } catch(err) { res.status(404).end(); }
});

// Manager-only content library.
router.get('/manage', requireAuth, requireRole('manager'), async (req,res) => {
  try { const items=await SiteContent.find().sort({sortOrder:1,createdAt:-1}); res.json(items.map(safe)); }
  catch(err){res.status(500).json({error:'Could not load website content.'});}
});

router.post('/', requireAuth, requireRole('manager'), upload.single('file'), async (req,res) => {
  let uploadedId=null;
  try {
    const title=cleanText(req.body.title,140);
    if(!title) return res.status(400).json({error:'A title is required.'});
    const body=cleanText(req.body.body,5000);
    const category=cleanText(req.body.category,50)||'News';
    const ctaLabel=cleanText(req.body.ctaLabel,60);
    const ctaUrl=validUrl(cleanText(req.body.ctaUrl,500));
    if(req.body.ctaUrl && !ctaUrl) return res.status(400).json({error:'Use a valid http, https, mailto or tel link.'});
    let fileData={};
    if(req.file){
      const bucket=getGridFSBucket();
      const stream=bucket.openUploadStream(req.file.originalname.replace(/[\\/]/g,'_'),{contentType:req.file.mimetype});
      uploadedId=stream.id;
      await new Promise((resolve,reject)=>{stream.once('finish',resolve);stream.once('error',reject);stream.end(req.file.buffer);});
      fileData={fileId:uploadedId,fileName:req.file.originalname.slice(0,180),fileMime:req.file.mimetype};
    }
    const item=await SiteContent.create({...fileData,title,body,category,ctaLabel,ctaUrl,published:req.body.published!=='false',sortOrder:Number(req.body.sortOrder)||0});
    res.status(201).json({message:'Landing page content published.',item:safe(item)});
  } catch(err){
    if(uploadedId) await getGridFSBucket().delete(uploadedId).catch(()=>{});
    res.status(400).json({error:err.message||'Could not publish content.'});
  }
});

router.put('/:id', requireAuth, requireRole('manager'), async (req,res) => {
  try {
    if(!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({error:'Content not found.'});
    const item=await SiteContent.findById(req.params.id);
    if(!item) return res.status(404).json({error:'Content not found.'});
    if(req.body.title!==undefined){const title=cleanText(req.body.title,140);if(!title)return res.status(400).json({error:'A title is required.'});item.title=title;}
    if(req.body.body!==undefined)item.body=cleanText(req.body.body,5000);
    if(req.body.category!==undefined)item.category=cleanText(req.body.category,50)||'News';
    if(req.body.ctaLabel!==undefined)item.ctaLabel=cleanText(req.body.ctaLabel,60);
    if(req.body.ctaUrl!==undefined){const url=validUrl(cleanText(req.body.ctaUrl,500));if(req.body.ctaUrl&&!url)return res.status(400).json({error:'Invalid link URL.'});item.ctaUrl=url;}
    if(req.body.published!==undefined)item.published=!!req.body.published;
    if(req.body.sortOrder!==undefined)item.sortOrder=Number(req.body.sortOrder)||0;
    item.updatedAt=new Date();await item.save();
    res.json({message:'Landing page content updated.',item:safe(item)});
  }catch(err){res.status(400).json({error:err.message||'Could not update content.'});}
});

router.delete('/:id', requireAuth, requireRole('manager'), async (req,res) => {
  try {
    if(!mongoose.isValidObjectId(req.params.id))return res.status(404).json({error:'Content not found.'});
    const item=await SiteContent.findByIdAndDelete(req.params.id);
    if(!item)return res.status(404).json({error:'Content not found.'});
    if(item.fileId)await getGridFSBucket().delete(item.fileId).catch(()=>{});
    res.json({message:'Content removed from the landing page.'});
  }catch(err){res.status(500).json({error:'Could not delete content.'});}
});

module.exports=router;
