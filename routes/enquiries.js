const express = require('express');
const crypto = require('crypto');
const { Enquiry, EnquiryConfig } = require('../models/Enquiry');
const { requireAuth, requireRole } = require('../middleware/auth');
const { sendSMS } = require('../utils/sms');
const nodemailer = require('nodemailer');
const User = require('../models/User');

async function notifyAcademyByEmail(enquiry) {
  const { SMTP_HOST, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    console.warn('[enquiries:email] SMTP is not configured; enquiry stored but email notification was not sent.');
    return false;
  }
  const port = Number(process.env.SMTP_PORT || 587);
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST, port, secure: String(process.env.SMTP_SECURE || 'false') === 'true',
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000
  });
  await transporter.sendMail({
    from: process.env.ENQUIRY_NOTIFY_FROM || SMTP_USER,
    to: 'Lincolnasomani@gmail.com',
    replyTo: enquiry.email || undefined,
    subject: 'New Elevar Music Academy enquiry: ' + enquiry.topic,
    text: [
      'A new enquiry has been submitted through the Elevar Music Academy website.',
      '', 'Name: ' + enquiry.name, 'Phone: ' + enquiry.phone,
      'Email: ' + (enquiry.email || 'Not provided'), 'Course / topic: ' + enquiry.topic,
      '', 'Message:', enquiry.message, '', 'Enquiry reference: ' + enquiry._id
    ].join('\\n')
  });
  return true;
}
async function notifyManagersBySms(enquiry) {
  // Seed the owner-confirmed destinations on the matching manager record, if it exists.
  await User.updateOne(
    { email: 'lincolnasomani@gmail.com', role: 'manager' },
    { $addToSet: { managerSmsNumbers: { $each: ['0256389149', '0557023768'] } } }
  );
  const managers = await User.find({ role: 'manager' }).select('phone managerSmsNumbers').lean();
  const recipients = [...new Set(managers.flatMap(m =>
    Array.isArray(m.managerSmsNumbers)
      ? m.managerSmsNumbers
      : [m.phone]
  ).map(n => String(n || '').trim()).filter(Boolean))];
  if (!recipients.length) {
    console.warn('[enquiries:sms] No manager phone numbers are configured on manager accounts.');
    return false;
  }
  const message = [
    'Elevar Music Academy: NEW ENQUIRY',
    'From: ' + enquiry.name + ' (' + enquiry.phone + ')',
    'Course: ' + enquiry.topic,
    'Open Manager Portal > Enquiry Desk.',
    'Ref: ' + String(enquiry._id)
  ].join(' ');
  const result = await sendSMS(recipients, message);
  return !!(result && !result.error && !result.skipped);
}

const { createRateLimiter } = require('../middleware/rateLimit');
const limitPublicEnquiry = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 8, message: 'Too many enquiries. Please call the academy or try again later.' });
const limitInboundSms = createRateLimiter({ windowMs: 60 * 1000, max: 30, message: 'Too many inbound messages.' });
const router = express.Router();

const DEFAULT_TEMPLATES = [
  { label: 'Lessons', keywords: ['lesson', 'classes', 'class', 'learn', 'instrument'], response: 'Thank you for your interest in Elevar Music Academy. Please tell us which instrument you would like to learn and your preferred days. Our team will guide you through available lesson options.' },
  { label: 'Registration', keywords: ['register', 'registration', 'enrol', 'enroll', 'admission', 'join'], response: 'Thank you for considering Elevar Music Academy. You can begin registration through our website student portal. Our team can also guide you through the process.' },
  { label: 'Fees', keywords: ['fee', 'fees', 'price', 'cost', 'payment', 'pay'], response: 'Thank you for asking about fees. Please let us know the instrument and lesson format you are interested in. An academy team member will confirm the current fees before you make any payment.' },
  { label: 'Schedule', keywords: ['schedule', 'timetable', 'time', 'when', 'days'], response: 'Thank you for your enquiry. Please share your preferred days and times. Our academy team will confirm the current lesson timetable.' }
];

async function getConfig() {
  let config = await EnquiryConfig.findOne({ key: 'agent' });
  if (!config) config = await EnquiryConfig.create({ key: 'agent', templates: DEFAULT_TEMPLATES });
  return config;
}
function matchTemplate(message, config) {
  const text = String(message || '').toLowerCase();
  return (config.templates || []).find(t => t.active && (t.keywords || []).some(k => k && text.includes(k.toLowerCase())));
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}

// Public landing-page enquiry form. Do not expose internal student records here.
router.post('/', limitPublicEnquiry, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 100);
    const phone = String(req.body.phone || '').trim().slice(0, 30);
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 160);
    const topic = String(req.body.topic || 'General enquiry').trim().slice(0, 120);
    const message = String(req.body.message || '').trim().slice(0, 2000);
    if (!name || !phone || !message) return res.status(400).json({ error: 'Name, phone number and enquiry are required.' });
    if (!/^[+0-9()\s.-]{7,30}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number.' });
    const enquiry = await Enquiry.create({ name, phone, email, topic, message, channel: 'web' });
    let emailSent = false;
    try { emailSent = await notifyAcademyByEmail(enquiry); }
    catch (mailErr) { console.error('[enquiries:email:failed]', mailErr && mailErr.message ? mailErr.message : mailErr); }
    let managerSmsSent = false;
    try { managerSmsSent = await notifyManagersBySms(enquiry); }
    catch (smsErr) { console.error('[enquiries:sms:manager-failed]', smsErr && smsErr.message ? smsErr.message : smsErr); }
    res.status(201).json({
      message: 'Thank you. Your enquiry has been received.',
      reference: String(enquiry._id),
      emailNotificationSent: emailSent,
      managerSmsNotificationSent: managerSmsSent
    });
  } catch (err) {
    console.error('[enquiries:create]', err);
    res.status(500).json({ error: 'Could not save your enquiry. Please call the academy.' });
  }
});

// Provider-neutral inbound SMS webhook. Configure the SMS provider to POST
// { from, message, messageId } and set ENQUIRY_WEBHOOK_SECRET in Render.
router.post('/webhooks/sms', limitInboundSms, async (req, res) => {
  try {
    const secret = process.env.ENQUIRY_WEBHOOK_SECRET;
    if (!secret || !safeEqual(req.headers['x-elevar-webhook-secret'], secret)) return res.status(401).json({ error: 'Webhook authentication failed.' });
    const phone = String(req.body.from || req.body.phone || '').trim().slice(0, 30);
    const message = String(req.body.message || req.body.text || '').trim().slice(0, 2000);
    if (!phone || !message) return res.status(400).json({ error: 'Sender and message are required.' });
    const config = await getConfig();
    const template = matchTemplate(message, config);
    const reply = template ? template.response : config.fallbackResponse;
    const enquiry = await Enquiry.create({ name: 'SMS enquiry', phone, topic: template ? template.label : 'SMS enquiry', message, channel: 'sms', status: 'new', providerMessageId: String(req.body.messageId || '').slice(0, 160) });
    try { await notifyManagersBySms(enquiry); }
    catch (notifyErr) { console.error('[enquiries:sms:manager-failed]', notifyErr && notifyErr.message ? notifyErr.message : notifyErr); }
    let sent = false;
    if (config.autoReplyEnabled && template) {
      const result = await sendSMS(phone, reply);
      sent = !!(result && !result.error && !result.skipped);
      if (sent) await Enquiry.updateOne({ _id: enquiry._id }, { $set: { response: reply, responseSentAt: new Date(), autoReply: true, status: 'answered' } });
    }
    res.json({ received: true, enquiryId: String(enquiry._id), autoReplySent: sent });
  } catch (err) {
    console.error('[enquiries:sms-webhook]', err);
    res.status(500).json({ error: 'Could not process inbound message.' });
  }
});

// Manager-only inbox and editable assistant response rules.
router.get('/', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const filter = {};
    if (['new', 'in_progress', 'answered', 'closed'].includes(req.query.status)) filter.status = req.query.status;
    const items = await Enquiry.find(filter).sort({ createdAt: -1 }).limit(250).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: 'Could not load enquiries.' }); }
});
router.get('/settings', requireAuth, requireRole('manager'), async (req, res) => {
  try { res.json(await getConfig()); }
  catch (err) { res.status(500).json({ error: 'Could not load assistant settings.' }); }
});
router.put('/settings', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const templates = Array.isArray(req.body.templates) ? req.body.templates.slice(0, 30).map(t => ({
      label: String(t.label || 'Response').trim().slice(0, 80),
      keywords: Array.isArray(t.keywords) ? t.keywords.slice(0, 20).map(k => String(k).trim().toLowerCase().slice(0, 40)).filter(Boolean) : [],
      response: String(t.response || '').trim().slice(0, 1000),
      active: t.active !== false
    })).filter(t => t.keywords.length && t.response) : [];
    const config = await EnquiryConfig.findOneAndUpdate({ key: 'agent' }, {
      $set: { agentName: String(req.body.agentName || 'Elevar Assistant').slice(0, 80), autoReplyEnabled: req.body.autoReplyEnabled === true, templates, fallbackResponse: String(req.body.fallbackResponse || '').trim().slice(0, 1000), updatedBy: req.user._id, updatedAt: new Date() },
      $setOnInsert: { key: 'agent' }
    }, { new: true, upsert: true, runValidators: true });
    res.json(config);
  } catch (err) { res.status(400).json({ error: 'Could not save assistant settings.' }); }
});
// Managers may permanently remove an enquiry after reviewing it in the Enquiry Desk.
router.delete('/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const enquiry = await Enquiry.findByIdAndDelete(req.params.id);
    if (!enquiry) return res.status(404).json({ error: 'Enquiry not found.' });
    res.json({ message: 'Enquiry deleted.', id: String(enquiry._id) });
  } catch (err) {
    console.error('[enquiries:delete]', err);
    res.status(500).json({ error: 'Could not delete enquiry.' });
  }
});

router.patch('/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const enquiry = await Enquiry.findById(req.params.id);
    if (!enquiry) return res.status(404).json({ error: 'Enquiry not found.' });
    if (req.body.status && ['new', 'in_progress', 'answered', 'closed'].includes(req.body.status)) enquiry.status = req.body.status;
    if (typeof req.body.response === 'string') enquiry.response = req.body.response.trim().slice(0, 2000);
    if (req.body.sendSms === true) {
      if (!enquiry.phone || !enquiry.response) return res.status(400).json({ error: 'A phone number and response are required.' });
      const result = await sendSMS(enquiry.phone, enquiry.response);
      if (!result || result.error || result.skipped) return res.status(502).json({ error: 'SMS could not be submitted. Check the Mnotify configuration.' });
      enquiry.responseSentAt = new Date();
      enquiry.status = 'answered';
    }
    enquiry.assignedTo = req.user._id;
    await enquiry.save();
    res.json(enquiry);
  } catch (err) {    console.error('[enquiries:update]', err);
    res.status(500).json({ error: 'Could not update enquiry.' });
  }
});
module.exports = router;