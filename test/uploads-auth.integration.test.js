const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.JWT_CURRENT_SECRET = 'elevar-integration-test-secret';
process.env.S3_ENDPOINT = 'https://example.invalid';
process.env.S3_BUCKET = 'elevar-test-bucket';
process.env.S3_ACCESS_KEY_ID = 'test-access';
process.env.S3_SECRET_ACCESS_KEY = 'test-secret';

const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const express = require('express');
const User = require('../models/User');
const Exam = require('../models/Exam');
const Course = require('../models/Course');
const Submission = require('../models/Submission');
const UploadSession = require('../models/UploadSession');
const { uploadsRouter } = require('../routes/uploads');
const coursesRouter = require('../routes/courses');
const examsRouter = require('../routes/exams');

test('authenticated upload API integration checks', { skip: !process.env.MONGO_URI }, async t => {
  await mongoose.connect(process.env.MONGO_URI);
  const app = express();
  app.use(express.json());
  app.use('/uploads', uploadsRouter);
  app.use('/api/courses', coursesRouter);
  app.use('/api/exams', examsRouter);
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const createdUsers = [];
  const createdExams = [];
  const createdCourses = [];
  const createdSubmissions = [];
  const createdUploadSessions = [];
  const createdGridFsIds = [];

  async function makeUser(overrides = {}) {
    const user = await User.create({
      name: 'Integration User',
      email: 'integration-' + new mongoose.Types.ObjectId() + '@example.test',
      phone: '0000000000', password: 'not-a-real-password',
      role: 'student', status: 'approved', level: 'Beginner', instrument: 'Piano',
      ...overrides
    });
    createdUsers.push(user._id);
    return user;
  }
  function token(user) {
    return jwt.sign({ id: String(user._id) }, process.env.JWT_CURRENT_SECRET, { expiresIn: '5m' });
  }
  async function request(path, user) {
    const headers = {};
    if (user) headers.authorization = 'Bearer ' + token(user);
    const response = await fetch(base + path, { headers });
    return { status: response.status, body: await response.json() };
  }
  async function post(path, body, user) {
    const headers = { 'content-type': 'application/json' };
    if (user) headers.authorization = 'Bearer ' + token(user);
    const response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body || {}) });
    return { status: response.status, body: await response.json() };
  }

  try {
    await t.test('rejects unauthenticated upload initialization', async () => {
      const result = await post('/uploads/init', { fileName: 'x.pdf', fileSize: 10 });
      assert.equal(result.status, 401);
    });

    await t.test('rejects pending accounts before upload processing', async () => {
      const pending = await makeUser({ status: 'pending' });
      const result = await post('/uploads/init', { fileName: 'x.pdf', fileSize: 10 }, pending);
      assert.equal(result.status, 403);
    });

    await t.test('prevents students from creating course uploads', async () => {
      const student = await makeUser();
      const result = await post('/uploads/init', {
        kind: 'course', title: 'Unauthorized', level: 'Beginner',
        instrument: 'Piano', fileName: 'lesson.pdf', fileSize: 100
      }, student);
      assert.equal(result.status, 403);
    });

    await t.test('restricts trainers to their assigned instrument', async () => {
      const trainer = await makeUser({ role: 'trainer', instrument: 'Guitar' });
      const result = await post('/uploads/init', {
        kind: 'course', title: 'Wrong instrument', level: 'Beginner',
        instrument: 'Piano', fileName: 'lesson.pdf', fileSize: 100
      }, trainer);
      assert.equal(result.status, 403);
    });

    await t.test('rejects an exam outside the student assigned level and instrument', async () => {
      const manager = await makeUser({ role: 'manager' });
      const student = await makeUser();
      const exam = await Exam.create({
        title: 'Wrong assignment', level: 'Advanced', instrument: 'Violin',
        questions: [{ type: 'file', question: 'Upload performance' }],
        createdBy: manager._id
      });
      createdExams.push(exam._id);
      const result = await post('/uploads/init', {
        kind: 'exam-answer', examId: String(exam._id),
        questionId: String(exam.questions[0]._id), fileName: 'answer.mp3', fileSize: 100
      }, student);
      assert.equal(result.status, 404);
    });

    await t.test('rejects non-file questions as exam upload targets', async () => {
      const manager = await makeUser({ role: 'manager' });
      const student = await makeUser();
      const exam = await Exam.create({
        title: 'MCQ exam', level: 'Beginner', instrument: 'Piano',
        questions: [{ type: 'mcq', question: 'Choose a note', options: ['A', 'B'] }],
        createdBy: manager._id
      });
      createdExams.push(exam._id);
      const result = await post('/uploads/init', {
        kind: 'exam-answer', examId: String(exam._id),
        questionId: String(exam.questions[0]._id), fileName: 'answer.mp3', fileSize: 100
      }, student);
      assert.equal(result.status, 400);
    });


    await t.test('issues preview URLs only to students assigned to the course', async () => {
      const manager = await makeUser({ role: 'manager' });
      const student = await makeUser();
      const course = await Course.create({
        title: 'Preview integration', description: '', level: 'Beginner', instrument: 'Piano',
        fileKey: 'course-materials/integration-preview', fileName: 'lesson.pdf',
        fileSize: 20, contentType: 'application/pdf', fileType: 'application/pdf',
        uploadedBy: manager._id
      });
      createdCourses.push(course._id);
      const allowed = await request('/api/courses/' + course._id + '/view-url', student);
      assert.equal(allowed.status, 200);
      assert.match(allowed.body.url, /view\?token=/);

      const otherStudent = await makeUser({ instrument: 'Guitar' });
      const denied = await request('/api/courses/' + course._id + '/view-url', otherStudent);
      assert.equal(denied.status, 403);
    });

    await t.test('prevents a student from downloading another student exam submission', async () => {
      const manager = await makeUser({ role: 'manager' });
      const owner = await makeUser();
      const otherStudent = await makeUser();
      const exam = await Exam.create({
        title: 'Submission access', level: 'Beginner', instrument: 'Piano',
        questions: [{ type: 'file', question: 'Upload performance' }],
        createdBy: manager._id
      });
      createdExams.push(exam._id);
      const submission = await Submission.create({
        examId: exam._id, studentId: owner._id,
        answers: [{ questionId: exam.questions[0]._id, type: 'file', fileKey: 'exam-answers/integration-private', fileName: 'answer.mp3' }],
        totalPoints: 1, scoredPoints: 0, status: 'awaiting_grading'
      });
      createdSubmissions.push(submission._id);
      const denied = await request('/api/exams/submissions/' + submission._id + '/file/' + exam.questions[0]._id, otherStudent);
      assert.equal(denied.status, 403);
    });

    await t.test('completed course uploads return the same course on a retry', async () => {
      const manager = await makeUser({ role: 'manager' });
      const uploadSessionId = 'course-retry-' + new mongoose.Types.ObjectId();
      const course = await Course.create({
        uploadSessionId, title: 'Retry-safe course', description: '', level: 'Beginner', instrument: 'Piano',
        fileKey: 'course-materials/retry-safe', fileName: 'lesson.pdf',
        fileSize: 20, contentType: 'application/pdf', fileType: 'application/pdf',
        uploadedBy: manager._id
      });
      createdCourses.push(course._id);
      await UploadSession.create({
        _id: uploadSessionId, ownerId: manager._id, status: 'completed',
        storageUploadId: 'completed-multipart-id', fileKey: course.fileKey,
        sourceFileKey: course.fileKey, courseId: course._id, kind: 'course',
        title: course.title, level: course.level, instrument: course.instrument,
        fileName: course.fileName, fileSize: course.fileSize, contentType: course.contentType,
        received: course.fileSize, nextPart: 2, parts: [{ PartNumber: 1, ETag: '"course-etag"', Size: course.fileSize }],
        lastActivityAt: new Date()
      });
      createdUploadSessions.push(uploadSessionId);
      const status = await request('/uploads/status/' + uploadSessionId, manager);
      assert.equal(status.status, 200);
      assert.equal(status.body.status, 'completed');
      const retried = await post('/uploads/complete', { uploadId: uploadSessionId, parts: [] }, manager);
      assert.equal(retried.status, 200);
      assert.equal(String(retried.body.course._id), String(course._id));
    });

    await t.test('upload progress is durable across a database reconnect', async () => {
      const owner = await makeUser();
      const sessionId = 'restart-' + new mongoose.Types.ObjectId();
      await UploadSession.create({
        _id: sessionId, ownerId: owner._id, storageUploadId: 'multipart-test-id',
        fileKey: 'course-materials/restart-test', sourceFileKey: 'course-materials/restart-test',
        kind: 'course', title: 'Restart persistence', level: 'Beginner', instrument: 'Piano',
        fileName: 'lesson.bin', fileSize: 12, contentType: 'application/octet-stream',
        received: 12, nextPart: 2, parts: [{ PartNumber: 1, ETag: '"persisted-etag"', Size: 12 }],
        lastActivityAt: new Date()
      });
      await mongoose.disconnect();
      await mongoose.connect(process.env.MONGO_URI);
      const restored = await UploadSession.findById(sessionId);
      assert.ok(restored);
      assert.equal(restored.received, 12);
      assert.equal(restored.nextPart, 2);
      assert.equal(restored.parts[0].ETag, '"persisted-etag"');
      const status = await request('/uploads/status/' + sessionId, owner);
      assert.equal(status.status, 200);
      assert.equal(status.body.bytesReceived, 12);
      assert.equal(status.body.nextPart, 2);
      await UploadSession.deleteOne({ _id: sessionId });
    });

    await t.test('storage audit returns bounded samples without materializing the GridFS inventory', async () => {
      const manager = await makeUser({ role: 'manager' });
      const before = await request('/uploads/storage-audit', manager);
      assert.equal(before.status, 200);
      const files = Array.from({ length: 103 }, (_, index) => ({
        _id: new mongoose.Types.ObjectId(),
        filename: 'audit-fixture-' + index + '.bin',
        length: index + 1,
        contentType: 'application/octet-stream',
        uploadDate: new Date(),
        metadata: { kind: 'course' }
      }));
      createdGridFsIds.push(...files.map(file => file._id));
      await mongoose.connection.db.collection('uploads.files').insertMany(files);
      const after = await request('/uploads/storage-audit', manager);
      assert.equal(after.status, 200);
      assert.equal(after.body.auditType, 'read-only');
      assert.equal(after.body.safety.deletedAnything, false);
      assert.equal(after.body.safety.modifiedAnything, false);
      assert.equal(after.body.gridfs.orphanCourseFileCandidateCount - before.body.gridfs.orphanCourseFileCandidateCount, 103);
      assert.ok(after.body.gridfs.orphanCourseFileCandidates.length <= 100);
      assert.equal(after.body.gridfs.orphanCandidateSamplesTruncated, true);
      assert.ok(after.body.gridfs.largestFiles.length <= 15);
      assert.equal(after.body.gridfs.filesCount - before.body.gridfs.filesCount, 103);
    });

    await t.test('validates declared file size before starting remote storage', async () => {
      const manager = await makeUser({ role: 'manager' });
      const result = await post('/uploads/init', {
        kind: 'course', title: 'Invalid size', level: 'Beginner',
        instrument: 'Piano', fileName: 'lesson.pdf', fileSize: 0
      }, manager);
      assert.equal(result.status, 400);
    });
  } finally {
    await Promise.all([
      User.deleteMany({ _id: { $in: createdUsers } }),
      Exam.deleteMany({ _id: { $in: createdExams } }),
      Course.deleteMany({ _id: { $in: createdCourses } }),
      Submission.deleteMany({ _id: { $in: createdSubmissions } }),
      UploadSession.deleteMany({ _id: { $in: createdUploadSessions } }),
      mongoose.connection.db.collection('uploads.files').deleteMany({ _id: { $in: createdGridFsIds } })
    ]);
    await new Promise(resolve => server.close(resolve));
    await mongoose.disconnect();
  }
});
