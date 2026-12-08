const express = require('express');
const Exam = require('../models/Exam');
const Submission = require('../models/Submission');
const User = require('../models/User');
const { requireAuth, requireRole, requireApproved } = require('../middleware/auth');
const { sendSMS, templates } = require('../utils/sms');

const router = express.Router();
const { verifyExamAnswerFile } = require('./uploads');

// --- Manager creates an exam (mix of mcq / file questions) ---
router.post('/', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const { title, description, level, instrument, questions, durationMinutes, dueDate } = req.body;
    if (!title || !level || !instrument || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: 'Title, level, instrument, and at least one question are required' });
    }
    for (const q of questions) {
      if (q.type === 'mcq' && (!q.options || q.options.length < 2 || q.correctIndex === undefined)) {
        return res.status(400).json({ error: 'Each MCQ question needs 2+ options and a correctIndex' });
      }
    }

    const exam = await Exam.create({
      title, description: description || '', level, instrument, questions,
      durationMinutes: durationMinutes || 60,
      dueDate: dueDate || null,
      createdBy: req.user._id
    });

    res.status(201).json(exam);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- List exams: student sees own level+instrument; manager sees all (optionally filtered) ---
router.get('/', requireAuth, requireApproved, async (req, res) => {
  try {
    const filter = {};
    if (req.user.role === 'student') {
      filter.level = req.user.level;
      filter.instrument = req.user.instrument;
    } else {
      if (req.query.level) filter.level = req.query.level;
      if (req.query.instrument) filter.instrument = req.query.instrument;
    }
    const exams = await Exam.find(filter).sort({ createdAt: -1 });

    // Strip correct answers before sending to students
    const sanitized = exams.map(e => {
      const obj = e.toObject();
      if (req.user.role === 'student') {
        obj.questions = obj.questions.map(q => {
          const { correctIndex, ...rest } = q;
          return rest;
        });
      }
      return obj;
    });
    res.json(sanitized);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Student submits answers (mixed mcq + file). Auto-grades mcq immediately. ---
router.post('/:id/submit', requireAuth, requireRole('student'), requireApproved, async (req, res) => {
  try {
    const exam = await Exam.findById(req.params.id);
    if (!exam || exam.level !== req.user.level || exam.instrument !== req.user.instrument) return res.status(404).json({ error: 'Exam not found for your assigned level and instrument' });

    const existing = await Submission.findOne({ examId: exam._id, studentId: req.user._id });
    if (existing) return res.status(409).json({ error: 'You have already submitted this exam' });

    // answers field is a JSON string: [{questionId, selectedIndex}] for mcq questions
    const mcqAnswers = Array.isArray(req.body.answers) ? req.body.answers : [];
    const fileAnswers = Array.isArray(req.body.fileAnswers) ? req.body.fileAnswers : [];

    let totalPoints = 0;
    let scoredPoints = 0;
    let hasFileQuestion = false;
    const answerDocs = [];

    for (const q of exam.questions) {
      totalPoints += q.points || 1;

      if (q.type === 'mcq') {
        const found = mcqAnswers.find(a => a.questionId === String(q._id));
        const selectedIndex = found ? found.selectedIndex : null;
        const isCorrect = selectedIndex !== null && selectedIndex === q.correctIndex;
        const pointsAwarded = isCorrect ? (q.points || 1) : 0;
        scoredPoints += pointsAwarded;

        answerDocs.push({
          questionId: q._id, type: 'mcq', selectedIndex, isCorrect, pointsAwarded
        });
      } else {
        // file question: find matching uploaded file by fieldname === questionId
        hasFileQuestion = true;
        const file = fileAnswers.find(f => String(f.questionId) === String(q._id));
        let verified = null;
        if (file && (file.fileKey || file.fileId)) {
          verified = await verifyExamAnswerFile(file, req.user._id, exam._id, q._id);
          if (!verified) return res.status(400).json({ error: 'An uploaded exam file is invalid or does not belong to you' });
        }
        answerDocs.push({
          questionId: q._id, type: 'file',
          fileId: verified ? verified.fileId || null : null,
          fileKey: verified ? verified.fileKey || null : null,
          fileName: verified ? file.fileName : null,
          contentType: verified ? verified.contentType : 'application/octet-stream',
          fileSize: verified ? verified.fileSize : 0,
          manualScore: null
        });
      }
    }

    const submission = await Submission.create({
      examId: exam._id,
      studentId: req.user._id,
      answers: answerDocs,
      totalPoints,
      scoredPoints,
      percentage: hasFileQuestion ? null : Math.round((scoredPoints / totalPoints) * 100),
      status: hasFileQuestion ? 'awaiting_grading' : 'graded',
      gradedAt: hasFileQuestion ? null : new Date()
    });

    if (!hasFileQuestion) {
      sendSMS(req.user.phone, templates.examGraded(req.user.name, exam.title, submission.percentage)).catch(() => {});
    }

    res.status(201).json(submission);
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'You have already submitted this exam' });
    res.status(500).json({ error: err.message });
  }
});

// --- Manager grades the file-type answers of a submission, finalizing the score ---
router.post('/submissions/:submissionId/grade', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const { scores, feedback } = req.body; // scores: { [questionId]: manualScore }
    const submission = await Submission.findById(req.params.submissionId).populate('studentId').populate('examId');
    if (!submission) return res.status(404).json({ error: 'Submission not found' });

    let scoredPoints = 0;
    for (const ans of submission.answers) {
      if (ans.type === 'mcq') {
        scoredPoints += ans.pointsAwarded;
      } else {
        const qid = String(ans.questionId);
        if (scores && scores[qid] !== undefined) {
          ans.manualScore = Number(scores[qid]);
          if (feedback && feedback[qid]) ans.feedback = feedback[qid];
        }
        scoredPoints += ans.manualScore || 0;
      }
    }

    submission.scoredPoints = scoredPoints;
    submission.percentage = Math.round((scoredPoints / submission.totalPoints) * 100);
    submission.status = 'graded';
    submission.gradedBy = req.user._id;
    submission.gradedAt = new Date();
    await submission.save();

    const student = submission.studentId;
    const exam = submission.examId;
    sendSMS(student.phone, templates.examGraded(student.name, exam.title, submission.percentage)).catch(() => {});

    res.json(submission);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Manager: list submissions awaiting grading (optionally per exam) ---
router.get('/submissions/pending', requireAuth, requireRole('manager'), async (req, res) => {
  const filter = { status: 'awaiting_grading' };
  if (req.query.examId) filter.examId = req.query.examId;
  const subs = await Submission.find(filter).populate('studentId', 'name email').populate('examId', 'title level instrument');
  res.json(subs);
});

// --- Student: view own grades ---
router.get('/my-grades', requireAuth, requireRole('student'), async (req, res) => {
  const subs = await Submission.find({ studentId: req.user._id }).populate('examId', 'title level instrument');
  res.json(subs);
});

// --- Download a submitted file answer (manager grading, or the student's own) ---
router.get('/submissions/:submissionId/file/:questionId', requireAuth, requireApproved, async (req, res) => {
  try {
    const submission = await Submission.findById(req.params.submissionId);
    if (!submission) return res.status(404).json({ error: 'Submission not found' });
    if (!['manager', 'student'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    if (req.user.role === 'student' && String(submission.studentId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    const ans = submission.answers.find(a => String(a.questionId) === req.params.questionId);
    if (!ans || (!ans.fileId && !ans.fileKey)) return res.status(404).json({ error: 'File not found' });
    const safeName = String(ans.fileName || 'exam-answer').replaceAll('/', '_').replaceAll(String.fromCharCode(92), '_').replaceAll(String.fromCharCode(10), '_').replaceAll(String.fromCharCode(13), '_').replaceAll('"', '_');
    res.set('Content-Type', ans.contentType || 'application/octet-stream');
    res.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(safeName));
    const stream = ans.fileKey
      ? (await require('../storage/tigris').getObject(ans.fileKey)).Body
      : require('../gridfs').getGridFSBucket().openDownloadStream(ans.fileId);
    stream.on('error', err => {
      console.error('[exams:answer-download]', err);
      if (!res.headersSent) res.status(404).json({ error: 'Stored exam answer could not be found.' });
      else res.destroy(err);
    });
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
