const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const express = require('express');
const {
  S3Client, DeleteObjectCommand
} = require('@aws-sdk/client-s3');

process.env.JWT_CURRENT_SECRET = 'elevar-e2e-test-secret';
process.env.JWT_SECRET = 'elevar-e2e-test-secret';
process.env.S3_ENDPOINT = process.env.S3_ENDPOINT || 'http://127.0.0.1:9000';
process.env.S3_BUCKET = process.env.S3_BUCKET || 'elevar-storage-test';
process.env.S3_ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID || 'minioadmin';
process.env.S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY || 'minioadmin';
process.env.S3_REGION = process.env.S3_REGION || 'us-east-1';
process.env.S3_FORCE_PATH_STYLE = 'true';

const User = require('../models/User');
const Course = require('../models/Course');
const Exam = require('../models/Exam');
const Submission = require('../models/Submission');
const UploadSession = require('../models/UploadSession');
const { uploadsRouter } = require('../routes/uploads');
const coursesRouter = require('../routes/courses');
const examsRouter = require('../routes/exams');

test('Tigris-compatible S3 application flow: course upload/preview/download and exam answer submit/download', {
  skip: !process.env.MONGO_URI || !process.env.S3_ENDPOINT
}, async () => {
  const s3 = new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY }
  });
  await mongoose.connect(process.env.MONGO_URI);
  try {
    // Tigris buckets are provisioned in the dashboard; test credentials may be
    // scoped to an existing bucket and intentionally cannot call CreateBucket.
    // The workflow targets the existing academy bucket and deletes only objects
    // created by this test (randomized keys recorded in objectKeys).

    const app = express();
    app.use(express.json());
    app.use('/uploads', uploadsRouter);
    app.use('/api/courses', coursesRouter);
    app.use('/api/exams', examsRouter);
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const createdUsers = [];
    const createdCourses = [];
    const createdExams = [];
    const createdSubmissions = [];
    const createdSessions = [];
    const objectKeys = [];
    const payload = Buffer.alloc(6 * 1024 * 1024, 0x45);

    async function makeUser(overrides = {}) {
      const user = await User.create({
        name: 'Elevar E2E User',
        email: 'e2e-' + new mongoose.Types.ObjectId() + '@example.test',
        phone: '0000000000', password: 'test-password',
        role: 'student', status: 'approved', level: 'Beginner', instrument: 'Piano',
        ...overrides
      });
      createdUsers.push(user._id);
      return user;
    }
    function token(user) {
      return jwt.sign({ id: String(user._id) }, process.env.JWT_CURRENT_SECRET, { expiresIn: '10m' });
    }
    async function api(path, user, body) {
      const headers = {};
      if (user) headers.authorization = 'Bearer ' + token(user);
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const data = await response.json().catch(() => ({}));
      return { response, status: response.status, data };
    }
    async function uploadFile(user, meta, fileName, contentType = 'application/octet-stream') {
      const init = await api('/uploads/init', user, {
        ...meta, fileName, fileSize: payload.length, contentType
      });
      assert.equal(init.status, 201, JSON.stringify(init.data));
      const uploadId = init.data.uploadId;
      const partUrl = await api('/uploads/part-url', user, { uploadId, partNumber: 1 });
      assert.equal(partUrl.status, 200, JSON.stringify(partUrl.data));
      const chunk = await fetch(base + partUrl.data.url, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + token(user), 'content-type': 'application/octet-stream' },
        body: payload
      });
      assert.equal(chunk.status, 200, await chunk.text());
      const completed = await api('/uploads/complete', user, { uploadId, parts: [{ PartNumber: 1, ETag: 'client-placeholder' }] });
      assert.equal(completed.status, 200, JSON.stringify(completed.data));
      if (completed.data.course && completed.data.course.fileKey) objectKeys.push(completed.data.course.fileKey);
      if (completed.data.fileRef && completed.data.fileRef.fileKey) objectKeys.push(completed.data.fileRef.fileKey);
      return completed.data;
    }

    try {
      const manager = await makeUser({ role: 'manager' });
      const student = await makeUser();
      const otherStudent = await makeUser();

      // Course material: authenticated manager upload, student preview, and granted download.
      const courseResult = await uploadFile(manager, {
        kind: 'course', title: 'E2E Course Lesson', description: 'Tigris integration',
        level: 'Beginner', instrument: 'Piano'
      }, 'lesson.png', 'image/png');
      const course = courseResult.course;
      assert.ok(course && course.fileKey);
      createdCourses.push(course._id);

      const previewUrl = await api('/api/courses/' + course._id + '/view-url', student);
      assert.equal(previewUrl.status, 200, JSON.stringify(previewUrl.data));
      const preview = await fetch(base + previewUrl.data.url);
      assert.equal(preview.status, 200);
      assert.deepEqual(Buffer.from(await preview.arrayBuffer()), payload);

      const deniedDownload = await api('/api/courses/' + course._id + '/download-url', student);
      assert.equal(deniedDownload.status, 403);
      await Course.updateOne({ _id: course._id }, { $addToSet: { downloadAccess: student._id } });
      const grantedDownload = await fetch(base + '/api/courses/' + course._id + '/download', {
        headers: { authorization: 'Bearer ' + token(student) }
      });
      assert.equal(grantedDownload.status, 200);
      assert.deepEqual(Buffer.from(await grantedDownload.arrayBuffer()), payload);

      // Exam answer: upload, verify ownership metadata, submit, and download the saved answer.
      const exam = await Exam.create({
        title: 'E2E File Exam', level: 'Beginner', instrument: 'Piano',
        questions: [{ type: 'file', question: 'Upload your performance', points: 5 }],
        createdBy: manager._id
      });
      createdExams.push(exam._id);
      const questionId = String(exam.questions[0]._id);
      const answerResult = await uploadFile(student, {
        kind: 'exam-answer', examId: String(exam._id), questionId
      }, 'performance.bin');
      assert.ok(answerResult.fileRef && answerResult.fileRef.fileKey);

      const submitted = await api('/api/exams/' + exam._id + '/submit', student, {
        answers: [], fileAnswers: [answerResult.fileRef]
      });
      assert.equal(submitted.status, 201, JSON.stringify(submitted.data));
      createdSubmissions.push(submitted.data._id);
      const savedAnswer = submitted.data.answers.find(answer => String(answer.questionId) === questionId);
      assert.equal(savedAnswer.fileKey, answerResult.fileRef.fileKey);

      const answerDownload = await fetch(base + '/api/exams/submissions/' + submitted.data._id + '/file/' + questionId, {
        headers: { authorization: 'Bearer ' + token(student) }
      });
      assert.equal(answerDownload.status, 200);
      assert.deepEqual(Buffer.from(await answerDownload.arrayBuffer()), payload);

      const otherStudentDownload = await fetch(base + '/api/exams/submissions/' + submitted.data._id + '/file/' + questionId, {
        headers: { authorization: 'Bearer ' + token(otherStudent) }
      });
      assert.equal(otherStudentDownload.status, 403);
    } finally {
      const sessions = await UploadSession.find({ ownerId: { $in: createdUsers } }).lean();
      const { abortMultipart } = require('../storage/tigris-multipart');
      for (const session of sessions) await abortMultipart(session.fileKey, session.storageUploadId).catch(() => {});
      await Promise.all([
        Submission.deleteMany({ _id: { $in: createdSubmissions } }),
        Exam.deleteMany({ _id: { $in: createdExams } }),
        Course.deleteMany({ _id: { $in: createdCourses } }),
        UploadSession.deleteMany({ ownerId: { $in: createdUsers } }),
        User.deleteMany({ _id: { $in: createdUsers } }),
        ...objectKeys.map(key => s3.send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key })).catch(() => {}))
      ]);
      await new Promise(resolve => server.close(resolve));
    }
  } finally {
    await mongoose.disconnect();
    s3.destroy();
  }
});
