const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const { GridFSBucket } = require('mongodb');
const User = require('../models/User');
const Course = require('../models/Course');

test('GridFS migration dry-run reports cursor scan count and preserves source references', {
  skip: !process.env.MONGO_URI
}, async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const bucket = new GridFSBucket(mongoose.connection.db, { bucketName: 'uploads' });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elevar-gridfs-dry-run-'));
  const manifestPath = path.join(tempDir, 'manifest.json');
  let user;
  let course;
  let fileId;
  const payload = Buffer.from('Elevar migration dry-run fixture');
  try {
    user = await User.create({
      name: 'Migration Fixture',
      email: 'migration-' + new mongoose.Types.ObjectId() + '@example.test',
      phone: '0000000000', password: 'not-a-real-password',
      role: 'manager', status: 'approved', level: 'Beginner', instrument: 'Piano'
    });
    const upload = bucket.openUploadStream('migration-fixture.pdf', {
      contentType: 'application/pdf'
    });
    fileId = upload.id;
    await new Promise((resolve, reject) => {
      upload.once('error', reject);
      upload.once('finish', resolve);
      upload.end(payload);
    });
    course = await Course.create({
      title: 'Migration fixture course', description: 'dry-run only',
      level: 'Beginner', instrument: 'Piano', fileId,
      fileName: 'migration-fixture.pdf', fileSize: payload.length,
      contentType: 'application/pdf', fileType: 'application/pdf',
      uploadedBy: user._id
    });

    const stdout = execFileSync(process.execPath, [
      path.join(__dirname, '..', 'scripts', 'migrate-gridfs-to-tigris.js'),
      '--manifest=' + manifestPath
    ], {
      encoding: 'utf8',
      env: process.env,
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024
    });
    const report = JSON.parse(stdout);
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.totals.scanned, 1);
    assert.equal(report.totals.sourceBytes, payload.length);
    assert.equal(report.totals.copied, 0);
    assert.equal(report.totals.failed, 0);
    assert.equal(report.records.length, 1);
    assert.equal(report.records[0].status, 'dry-run-hashed');
    assert.equal(report.records[0].referenceCount, 1);
    assert.equal(report.records[0].references[0].recordId, String(course._id));
    assert.equal(report.safety.sourceGridFSDeleted, false);
    assert.equal(report.safety.databaseReferencesChanged, false);

    const savedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(savedManifest.totals.scanned, 1);
    const retainedFile = await bucket.find({ _id: fileId }).next();
    assert.ok(retainedFile, 'original GridFS file must remain intact');
    const retainedCourse = await Course.findById(course._id).lean();
    assert.equal(String(retainedCourse.fileId), String(fileId));
  } finally {
    if (course) await Course.deleteOne({ _id: course._id });
    if (fileId) await bucket.delete(fileId).catch(() => {});
    if (user) await User.deleteOne({ _id: user._id });
    await mongoose.disconnect();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
