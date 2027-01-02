const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { requireAuth, requireRole, JWT_SECRET } = require('../middleware/auth');
const { sendSMS, templates } = require('../utils/sms');
const { createRateLimiter } = require('../middleware/rateLimit');

const limitRegistration = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 10, keyGenerator: req => 'registration:' + String(req.body?.email || '').trim().toLowerCase().slice(0, 254), message: 'Too many registration attempts for this email. Please wait before trying again.' });
const limitLogin = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 12, message: 'Too many sign-in attempts. Please wait 15 minutes and try again.' });
const limitForgotPassword = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 3, message: 'Too many password reset requests. Please try again later.' });
const limitResetPassword = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 12, message: 'Too many reset-code attempts. Please request a new code later.' });

const router = express.Router();

// The academy owner confirmed these enquiry-alert destinations for this manager.
const CONFIRMED_MANAGER_EMAIL = 'lincolnasomani@gmail.com';
const CONFIRMED_MANAGER_NUMBERS = ['0256389149', '0557023768'];
async function notifyManagersOfStudentSignup(student) {
  const managers = await User.find({ role: 'manager' }).select('phone managerSmsNumbers').lean();
  const recipients = [...new Set(managers.flatMap(manager =>
    Array.isArray(manager.managerSmsNumbers) && manager.managerSmsNumbers.length
      ? manager.managerSmsNumbers
      : [manager.phone]
  ).map(number => String(number || '').trim()).filter(Boolean))];
  if (!recipients.length) {
    console.warn('[registration:sms] No manager phone numbers are configured.');
    return false;
  }
  const message = [
    'Elevar Music Academy: NEW STUDENT SIGN-UP',
    'Name: ' + student.name,
    'Phone: ' + student.phone,
    'Email: ' + student.email,
    'Course: ' + (student.instrument || 'Not selected'),
    'Level: ' + (student.level || 'Not selected'),
    'Status: Pending manager approval.'
  ].join(' ');
  const result = await sendSMS(recipients, message);
  return !!(result && !result.error && !result.skipped);
}

async function seedConfirmedManagerNumbers(user) {
  if (user && user.role === 'manager' && String(user.email || '').toLowerCase() === CONFIRMED_MANAGER_EMAIL) {
    const existing = Array.isArray(user.managerSmsNumbers) ? user.managerSmsNumbers : [];
    user.managerSmsNumbers = [...new Set([...existing, ...CONFIRMED_MANAGER_NUMBERS])];
    await user.save();
  }
}

// Anyone can register as a student. A 'manager' role can also be requested,
// but per academy policy every new account (student or manager) starts
// 'pending' until an existing approved manager approves it.
router.post('/register', limitRegistration, async (req, res) => {
  try {
    const { name, password, instrument, level } = req.body;
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    if (!String(name || '').trim() || !email || !phone || !password) {
      return res.status(400).json({ error: 'Name, email, phone, and password are required' });
    }

    const existing = await User.findOne({ email });
    if (existing) return res.status(409).json({ error: 'An account with this email already exists' });

    const hashed = await bcrypt.hash(password, 10);
    const requestedRole = 'student';

    const user = await User.create({
      name: String(name).trim(),
      email,
      phone,
      password: hashed,
      role: requestedRole,
      // Student's requested instrument/level — the manager confirms/adjusts these
      // at approval. Stored up front so the manager sees the student's own choice.
      level: requestedRole === 'student' ? (level || null) : null,
      instrument: requestedRole === 'student' ? (instrument || null) : null,
      status: 'pending'
    });

    sendSMS(phone, templates.registrationReceived(name)).catch(() => {});
    notifyManagersOfStudentSignup(user).catch(err => console.error('[registration:sms:manager-failed]', err && err.message ? err.message : err));

    res.status(201).json({
      message: requestedRole === 'manager'
        ? 'Manager access request received. An existing approved manager must approve it before access is granted.'
        : 'Registration received. An academy manager will review and approve your account.',
      status: user.status
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// One-time, owner-authorized bootstrap for the academy's first manager.
// The high-entropy secret is stored only in Render environment variables.
// Once a manager exists, this endpoint is permanently closed by the DB lock.
router.post('/bootstrap-manager', limitRegistration, async (req, res) => {
  let lockAcquired = false;
  const configured = String(process.env.MANAGER_BOOTSTRAP_TOKEN || '');
  const supplied = String(req.body.bootstrapCode || '');
  try {
    if (!configured || supplied.length !== configured.length ||
        !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(configured))) {
      return res.status(403).json({ error: 'The one-time setup code is invalid.' });
    }

    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    const password = String(req.body.password || '');
    if (!name || !email || !phone || password.length < 8) {
      return res.status(400).json({ error: 'Enter your name, email, phone number and a password of at least 8 characters.' });
    }
    if (await User.exists({ role: 'manager' })) {
      return res.status(409).json({ error: 'A manager account already exists. Use Forgot password on the login screen or ask the existing manager to add your account.' });
    }

    const locks = User.db.collection('manager_bootstrap_locks');
    try {
      await locks.insertOne({ _id: 'first-manager', createdAt: new Date() });
      lockAcquired = true;
    } catch (lockError) {
      if (lockError && lockError.code === 11000) {
        return res.status(409).json({ error: 'First-manager setup has already been used. Please sign in or use Forgot password.' });
      }
      throw lockError;
    }

    let user = await User.findOne({ email });
    const hashed = await bcrypt.hash(password, 12);
    if (user) {
      if (user.role === 'manager') {
        return res.status(409).json({ error: 'A manager account already exists. Use Forgot password.' });
      }
      if (user.role !== 'student') {
        return res.status(409).json({ error: 'This email belongs to a non-student account. Contact the academy owner.' });
      }
      user.name = name;
      user.phone = phone;
      user.password = hashed;
      user.role = 'manager';
      user.status = 'approved';
      user.approvedAt = new Date();
      await user.save();
    } else {
      user = await User.create({
        name, email, phone, password: hashed,
        role: 'manager', status: 'approved', approvedAt: new Date()
      });
    }

    const token = jwt.sign({ id: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({
      token,
      user: { id: user._id, name: user.name, email: user.email, role: user.role }
    });
  } catch (err) {
    if (lockAcquired) {
      try { await User.db.collection('manager_bootstrap_locks').deleteOne({ _id: 'first-manager' }); } catch (_) {}
    }
    console.error('[manager:bootstrap]', err && err.message ? err.message : err);
    res.status(500).json({ error: 'First-manager setup could not be completed. Please try again.' });
  }
});


/* Manager-created trainer profiles and one-time activation links. */
router.post('/trainers', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const phone = String(req.body.phone || '').trim();
    const instrument = String(req.body.instrument || '').trim();
    const bio = String(req.body.bio || '').trim().slice(0, 1200);
    if (!name || !email || !phone || !instrument) return res.status(400).json({ error: 'Name, email, phone and instrument are required.' });
    if (await User.findOne({ email })) return res.status(409).json({ error: 'An account with this email already exists.' });
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const temporaryPassword = crypto.randomBytes(24).toString('base64url');
    const trainer = await User.create({
      name, email, phone, instrument, role: 'trainer', status: 'pending', trainerBio: bio,
      password: await bcrypt.hash(temporaryPassword, 12),
      trainerInviteTokenHash: tokenHash, trainerInviteExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    });
    const base = String(process.env.FRONTEND_URL || 'https://nanakwame7225.github.io/elevar-music-academy').replace(/\/$/, '');
    const inviteUrl = base + '/trainer.html?token=' + rawToken;
    sendSMS(phone, 'Elevar Music Academy: Your trainer profile for ' + instrument + ' is ready. Activate it using this private link (valid 7 days): ' + inviteUrl).catch(err => console.error('[trainers:invite-sms]', err.message));
    res.status(201).json({ message: 'Trainer profile created. Share this one-time activation link privately.', trainer: { id: trainer._id, name, email, phone, instrument, status: trainer.status }, inviteUrl, expiresAt: trainer.trainerInviteExpiresAt });
  } catch (err) { console.error('[trainers:create]', err); res.status(500).json({ error: 'Could not create trainer profile.' }); }
});

router.get('/trainers', requireAuth, requireRole('manager'), async (req, res) => {
  const trainers = await User.find({ role: 'trainer' }).select('-password -trainerInviteTokenHash').sort({ createdAt: -1 });
  res.json(trainers);
});

// Manager views a trainer's lesson uploads without exposing storage identifiers.
router.get('/trainers/:userId/files', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const trainer = await User.findOne({ _id: req.params.userId, role: 'trainer' }).select('_id');
    if (!trainer) return res.status(404).json({ error: 'Trainer not found.' });
    const Course = require('../models/Course');
    const files = await Course.find({
      $or: [{ trainerId: trainer._id }, { uploadedBy: trainer._id }]
    }).select('title description level instrument fileName fileSize contentType fileType createdAt').sort({ createdAt: -1 });
    res.json(files);
  } catch (err) {
    console.error('[trainers:files]', err);
    res.status(500).json({ error: 'Could not load this trainer\'s uploaded files.' });
  }
});

// Removing a trainer account must never remove their course records or GridFS assets.
router.delete('/trainers/:userId', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const trainer = await User.findOne({ _id: req.params.userId, role: 'trainer' });
    if (!trainer) return res.status(404).json({ error: 'Trainer not found.' });
    const name = trainer.name;
    await trainer.deleteOne();
    res.json({ message: name + ' has been removed. Their uploaded files and lesson records have been retained.' });
  } catch (err) {
    console.error('[trainers:delete]', err);
    res.status(500).json({ error: 'Could not delete trainer profile.' });
  }
});

router.post('/trainer-activate', limitRegistration, async (req, res) => {
  try {
    const token = String(req.body.token || '');
    const password = String(req.body.password || '');
    if (password.length < 8) return res.status(400).json({ error: 'Choose a password of at least 8 characters.' });
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const trainer = await User.findOne({ role: 'trainer', trainerInviteTokenHash: hash, trainerInviteExpiresAt: { $gt: new Date() } });
    if (!trainer) return res.status(400).json({ error: 'This activation link is invalid or expired. Ask the manager for a new link.' });
    trainer.password = await bcrypt.hash(password, 12);
    trainer.status = 'approved';
    trainer.trainerInviteTokenHash = null;
    trainer.trainerInviteExpiresAt = null;
    trainer.approvedAt = new Date();
    await trainer.save();
    res.json({ message: 'Trainer profile activated. You can now sign in.' });
  } catch (err) { res.status(500).json({ error: 'Could not activate trainer profile.' }); }
});

router.post('/trainers/:userId/resend-invite', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const trainer = await User.findOne({ _id: req.params.userId, role: 'trainer' });
    if (!trainer) return res.status(404).json({ error: 'Trainer not found.' });
    const rawToken = crypto.randomBytes(32).toString('hex');
    trainer.trainerInviteTokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    trainer.trainerInviteExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    trainer.status = 'pending';
    await trainer.save();
    const base = String(process.env.FRONTEND_URL || 'https://nanakwame7225.github.io/elevar-music-academy').replace(/\/$/, '');
    const inviteUrl = base + '/trainer.html?token=' + rawToken;
    sendSMS(trainer.phone, 'Elevar Music Academy: Your trainer activation link has been renewed. Activate within 7 days: ' + inviteUrl).catch(err => console.error('[trainers:resend-sms]', err.message));
    res.json({ inviteUrl, expiresAt: trainer.trainerInviteExpiresAt });
  } catch (err) { res.status(500).json({ error: 'Could not issue a new activation link.' }); }
});

router.post('/login', limitLogin, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const user = await User.findOne({ email });
    if (!user) return res.status(401).json({ error: 'Invalid email or password' });

    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.status(401).json({ error: 'Invalid email or password' });

    if (user.status === 'pending') {
      return res.status(403).json({ error: 'Your account is still pending manager approval' });
    }
    if (user.status === 'rejected') {
      return res.status(403).json({ error: 'Your account request was not approved. Contact the academy.' });
    }

    await seedConfirmedManagerNumbers(user);
    const token = jwt.sign({ id: user._id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    res.json({
      token,
      user: {
        id: user._id, name: user.name, email: user.email, role: user.role,
        level: user.level, instrument: user.instrument
      }
    });  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


router.post('/forgot-password', limitForgotPassword, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = email ? await User.findOne({ email }) : null;
    if (user && user.phone) {
      const crypto = require('crypto');
      const code = String(crypto.randomInt(100000, 1000000));
      user.passwordResetCodeHash = crypto.createHash('sha256').update(code).digest('hex');
      user.passwordResetExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
      await user.save();
      await sendSMS(user.phone, `Elevar Music Academy password reset code: ${code}. It expires in 10 minutes. If you did not request this, ignore this message.`);
    }
    res.json({ message: 'If an account matches that email, a reset code has been sent to its registered phone number.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not start password recovery. Please try again.' });
  }
});

router.post('/reset-password', limitResetPassword, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (!email || !/^\d{6}$/.test(code) || newPassword.length < 8) {
      return res.status(400).json({ error: 'Enter your email, the 6-digit code, and a password of at least 8 characters.' });
    }
    const crypto = require('crypto');
    const hash = crypto.createHash('sha256').update(code).digest('hex');
    const user = await User.findOne({ email, passwordResetCodeHash: hash, passwordResetExpiresAt: { $gt: new Date() } });
    if (!user) return res.status(400).json({ error: 'Invalid or expired reset code. Request a new code.' });
    user.password = await bcrypt.hash(newPassword, 12);
    user.passwordResetCodeHash = null;
    user.passwordResetExpiresAt = null;
    await user.save();
    res.json({ message: 'Password reset successfully. You can now log in.' });
  } catch (err) {
    res.status(500).json({ error: 'Could not reset password. Please try again.' });
  }
});

router.get('/me', requireAuth, async (req, res) => {
  const u = req.user;
  await seedConfirmedManagerNumbers(u);
  res.json({
    id: u._id, name: u.name, email: u.email, phone: u.phone, role: u.role,
    status: u.status, level: u.level, instrument: u.instrument,
    managerSmsNumbers: u.role === 'manager' ? (u.managerSmsNumbers || []) : undefined
  });
});

// Managers control only their own enquiry-alert destinations.
router.get('/manager/sms-numbers', requireAuth, requireRole('manager'), (req, res) => {
  res.json({ numbers: req.user.managerSmsNumbers || [] });
});
router.post('/manager/sms-numbers', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const number = String(req.body.number || '').trim();
    if (!/^[+0-9()\\s.-]{7,30}$/.test(number)) return res.status(400).json({ error: 'Enter a valid phone number.' });
    const numbers = req.user.managerSmsNumbers || [];
    if (!numbers.includes(number)) numbers.push(number);
    req.user.managerSmsNumbers = [...new Set(numbers)];
    await req.user.save();
    res.status(201).json({ numbers: req.user.managerSmsNumbers, message: 'SMS alert number added.' });
  } catch (err) { res.status(500).json({ error: 'Could not add SMS alert number.' }); }
});
router.delete('/manager/sms-numbers', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const number = String(req.body.number || '').trim();
    if (!number) return res.status(400).json({ error: 'Choose a number to remove.' });
    req.user.managerSmsNumbers = (req.user.managerSmsNumbers || []).filter(n => n !== number);
    await req.user.save();
    res.json({ numbers: req.user.managerSmsNumbers, message: 'SMS alert number removed.' });
  } catch (err) { res.status(500).json({ error: 'Could not remove SMS alert number.' }); }
});

// --- Manager: list pending / all users, approve + assign level & instrument ---

router.get('/pending', requireAuth, requireRole('manager'), async (req, res) => {
  const pending = await User.find({ status: 'pending' }).select('-password').sort({ createdAt: 1 });
  res.json(pending);
});

router.get('/students', requireAuth, requireRole('manager'), async (req, res) => {
  const students = await User.find({ role: 'student' }).select('-password').sort({ createdAt: -1 });
  res.json(students);
});


// Approve all eligible pending accounts in one manager action.
// Student requests missing their selected level or instrument remain pending
// so a manager can review and approve those individually.
router.post('/approve-all', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const pending = await User.find({ status: 'pending' }).sort({ createdAt: 1 });
    const approved = [];
    const skipped = [];

    for (const target of pending) {
      if (target.role === 'student' && (!target.level || !target.instrument)) {
        skipped.push({ id: String(target._id), name: target.name, reason: 'Student is missing a level or instrument selection' });
        continue;
      }

      target.status = 'approved';
      target.approvedBy = req.user._id;
      target.approvedAt = new Date();
      await target.save();
      approved.push({ id: String(target._id), name: target.name, role: target.role });

      if (target.role === 'student') {
        sendSMS(target.phone, templates.accountApproved(target.name, target.level, target.instrument)).catch(() => {});
      }
    }

    res.json({
      message: `${approved.length} account(s) approved${skipped.length ? `; ${skipped.length} account(s) need individual review` : ''}.`,
      approvedCount: approved.length,
      skippedCount: skipped.length,
      approved,
      skipped
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not approve all pending accounts. Please refresh and try again.' });
  }
});

router.post('/approve/:userId', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const { level, instrument, role } = req.body;
    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'User not found' });

    if (target.role === 'student' && (!level || !instrument)) {
      return res.status(400).json({ error: 'Level and instrument are required to approve a student' });
    }

    target.status = 'approved';
    if (target.role === 'student') {
      target.level = level;
      target.instrument = instrument;
    }
    if (role) target.role = role; // manager can promote a pending account to 'manager' if needed
    target.approvedBy = req.user._id;
    target.approvedAt = new Date();
    await target.save();

    if (target.role === 'student') {
      sendSMS(target.phone, templates.accountApproved(target.name, target.level, target.instrument)).catch(() => {});
    }

    res.json({ message: 'User approved', user: target });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/reject/:userId', requireAuth, requireRole('manager'), async (req, res) => {
  const target = await User.findById(req.params.userId);
  if (!target) return res.status(404).json({ error: 'User not found' });
  target.status = 'rejected';
  await target.save();
  res.json({ message: 'User rejected' });
});

// --- Any logged-in user changes their OWN password (needs current password) ---
router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }
    const match = await bcrypt.compare(currentPassword, req.user.password);
    if (!match) return res.status(401).json({ error: 'Current password is incorrect' });

    req.user.password = await bcrypt.hash(newPassword, 10);
    await req.user.save();
    res.json({ message: 'Password changed successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Manager resets a student's password (for locked-out students) ---
// Managers choose the new password and may optionally send it to the student's registered phone.
router.post('/reset-password/:userId', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const newPassword = String(req.body.newPassword || '');
    const notifyBySms = req.body.notifyBySms === true;
    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters.' });
    }
    const target = await User.findById(req.params.userId);
    if (!target || target.role !== 'student') {
      return res.status(404).json({ error: 'Student account not found.' });
    }

    target.password = await bcrypt.hash(newPassword, 12);
    target.passwordResetCodeHash = null;
    target.passwordResetExpiresAt = null;
    await target.save();

    let smsSent = false;
    let smsMessage = 'Password reset successfully. Share the new password securely with the student.';
    if (notifyBySms) {
      try {
        const smsResult = await sendSMS(
          target.phone,
          'Elevar Music Academy: Your password has been reset by the academy manager. Your new password is: ' + newPassword + '. Please sign in and change it immediately.'
        );
        smsSent = !!(smsResult && !smsResult.skipped && !smsResult.error);
        smsMessage = smsSent
          ? 'Password reset successfully and SMS sent to ' + target.name + "'s registered phone."
          : 'Password reset successfully, but SMS delivery could not be confirmed. Share the password securely with the student.';
      } catch (smsError) {
        console.error('[student-password-reset:sms]', smsError && smsError.message ? smsError.message : smsError);
        smsMessage = 'Password reset successfully, but SMS could not be sent. Share the password securely with the student.';
      }
    }

    res.json({ message: smsMessage, smsSent, student: { id: target._id, name: target.name, phone: target.phone } });
  } catch (err) {
    console.error('[student-password-reset]', err);
    res.status(500).json({ error: 'Could not reset the student password.' });
  }
});

// --- Manager edits a student's details (name, phone, level, instrument) ---
router.put('/student/:userId', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const name = req.body.name === undefined ? undefined : String(req.body.name).trim();
    const phone = req.body.phone === undefined ? undefined : String(req.body.phone).trim();
    const { level, instrument } = req.body;
    if (phone !== undefined && !phone) return res.status(400).json({ error: 'Phone number cannot be blank.' });
    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role !== 'student') return res.status(400).json({ error: 'Can only edit student accounts' });

    if (name) target.name = name;
    if (phone) target.phone = phone;
    if (level) target.level = level;
    if (instrument) target.instrument = instrument;
    await target.save();
    res.json({ message: 'Student updated', user: { id: target._id, name: target.name, phone: target.phone, level: target.level, instrument: target.instrument } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Manager deletes a student and their exam submissions ---
router.delete('/student/:userId', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const target = await User.findById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (target.role !== 'student') return res.status(400).json({ error: 'Can only delete student accounts' });

    // clean up their submissions too
    const Submission = require('../models/Submission');
    const submissions = await Submission.find({ studentId: target._id }).select('answers');
    const { deleteStoredFile } = require('./uploads');
    const fileIds = submissions.flatMap(sub => (sub.answers || []).map(answer => answer.fileId).filter(Boolean));
    // Delete stored answer files first. If storage cleanup fails, retain the
    // student and submission records so the manager can retry safely.
    for (const fileId of fileIds) await deleteStoredFile(fileId);
    await Submission.deleteMany({ studentId: target._id });
    await target.deleteOne();
    res.json({ message: `${target.name} has been removed` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;