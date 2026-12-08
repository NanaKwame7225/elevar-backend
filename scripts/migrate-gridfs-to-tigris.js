#!/usr/bin/env node
// Safe GridFS -> Tigris copier. Dry-run by default.
// --execute copies and verifies objects, but NEVER updates MongoDB references
// and NEVER deletes source GridFS data.
require('dotenv').config();
const mongoose = require('mongoose');
const { GridFSBucket } = require('mongodb');
const crypto = require('crypto');
const fs = require('fs');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { uploadStream, getObject, headObject, isConfigured } = require('../storage/tigris');
const Course = require('../models/Course');
const Submission = require('../models/Submission');

function parseArgs(argv) {
  const args = { execute: false, manifest: null, maxFiles: 10000, maxBytes: 100 * 1024 ** 3, maxFilesProvided: false, maxBytesProvided: false };
  for (const arg of argv) {
    if (arg === '--execute') args.execute = true;
    else if (arg.startsWith('--manifest=')) args.manifest = arg.slice('--manifest='.length);
    else if (arg.startsWith('--max-files=')) { args.maxFiles = Number(arg.slice('--max-files='.length)); args.maxFilesProvided = true; }
    else if (arg.startsWith('--max-bytes=')) { args.maxBytes = Number(arg.slice('--max-bytes='.length)); args.maxBytesProvided = true; }
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error('Unknown argument: ' + arg);
  }
  if (!Number.isSafeInteger(args.maxFiles) || args.maxFiles < 1) throw new Error('--max-files must be a positive safe integer.');
  if (!Number.isSafeInteger(args.maxBytes) || args.maxBytes < 1) throw new Error('--max-bytes must be a positive safe integer.');
  if (args.execute && (!args.maxFilesProvided || !args.maxBytesProvided)) throw new Error('--execute requires explicit --max-files and --max-bytes safety limits.');
  return args;
}
function targetKey(id) { return 'legacy-gridfs/' + String(id); }
function isNotFoundError(err) {
  const values = [err && err.name, err && err.Code, err && err.code, err && err.statusCode, err && err.$metadata && err.$metadata.httpStatusCode];
  return values.some(value => {
    const normalized = String(value || '').toLowerCase();
    return normalized === '404' || normalized === 'notfound' || normalized === 'nosuchkey';
  });
}
function sha256Transform(state) {
  return new Transform({
    transform(chunk, enc, callback) {
      state.hash.update(chunk);
      state.bytes += chunk.length;
      callback(null, chunk);
    }
  });
}
async function hashGridFile(bucket, id) {
  const state = { hash: crypto.createHash('sha256'), bytes: 0 };
  const sink = new Writable({ write(_chunk, _enc, cb) { cb(); } });
  await pipeline(bucket.openDownloadStream(id), sha256Transform(state), sink);
  return { sha256: state.hash.digest('hex'), bytes: state.bytes };
}
async function hashObject(body) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of body) { hash.update(chunk); bytes += chunk.length; }
  return { sha256: hash.digest('hex'), bytes };
}
function safeMetadata(file, checksum) {
  const source = file.metadata || {};
  const metadata = {
    migration: 'gridfs-v1',
    sourcegridfsid: String(file._id),
    sha256: checksum,
    sourcefilename: String(file.filename || 'unnamed').slice(0, 200).replace(/[^\x20-\x7E]/g, '_'),
    sourcecontenttype: String(file.contentType || 'application/octet-stream').slice(0, 160).replace(/[^\x20-\x7E]/g, '')
  };
  if (source.kind) metadata.kind = String(source.kind).slice(0, 80);
  if (source.uploadedBy) metadata.uploadedby = String(source.uploadedBy).slice(0, 120);
  if (source.examId) metadata.examid = String(source.examId).slice(0, 120);
  if (source.questionId) metadata.questionid = String(source.questionId).slice(0, 120);
  return metadata;
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/migrate-gridfs-to-tigris.js [--execute] [--manifest=/path/file.json] [--max-files=10000] [--max-bytes=107374182400]');
    console.log('Default is read-only dry-run. --execute copies and verifies; source GridFS and DB references remain untouched. --execute requires explicit --max-files and --max-bytes limits, checked before processing.');
    return;
  }
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required.');
  if (args.execute && !isConfigured()) throw new Error('All Tigris S3_* environment variables are required for --execute.');
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const db = mongoose.connection.db;
    const bucket = new GridFSBucket(db, { bucketName: 'uploads' });
    const filesCollection = db.collection('uploads.files');
    const [fileCount, byteAggregate] = await Promise.all([
      filesCollection.countDocuments({}),
      filesCollection.aggregate([{ $group: { _id: null, totalBytes: { $sum: '$length' } } }]).toArray()
    ]);
    const totalSourceBytes = Number(byteAggregate[0] && byteAggregate[0].totalBytes || 0);
    if (fileCount > args.maxFiles || totalSourceBytes > args.maxBytes) {
      throw new Error('Migration preflight limit exceeded before any copy: ' + fileCount + ' files / ' + totalSourceBytes + ' bytes; configured limits are ' + args.maxFiles + ' files / ' + args.maxBytes + ' bytes.');
    }
    const filesCursor = filesCollection.find({}).sort({ uploadDate: 1 });
    const referenceMap = new Map();
    let courseReferenceCount = 0;
    let examAnswerReferenceCount = 0;
    const courseCursor = Course.find({ fileId: { $ne: null } }).select('_id fileId title fileName').lean().cursor();
    for await (const course of courseCursor) {
      courseReferenceCount++;
      const id = String(course.fileId);
      if (!referenceMap.has(id)) referenceMap.set(id, []);
      referenceMap.get(id).push({ type: 'course', recordId: String(course._id), title: course.title || null, fileName: course.fileName || null });
    }
    const submissionCursor = Submission.find({ 'answers.fileId': { $ne: null } }).select('_id examId studentId answers.questionId answers.fileId answers.fileName').lean().cursor();
    for await (const submission of submissionCursor) for (const answer of (submission.answers || [])) {
      if (!answer.fileId) continue;
      examAnswerReferenceCount++;
      const id = String(answer.fileId);
      if (!referenceMap.has(id)) referenceMap.set(id, []);
      referenceMap.get(id).push({ type: 'exam-answer', submissionId: String(submission._id), examId: String(submission.examId), studentId: String(submission.studentId), questionId: String(answer.questionId), fileName: answer.fileName || null });
    }
    const report = {
      limits: { maxFiles: args.maxFiles, maxBytes: args.maxBytes, preflightFiles: fileCount, preflightBytes: totalSourceBytes },
      mode: args.execute ? 'copy-and-verify' : 'dry-run',
      generatedAt: new Date().toISOString(),
      source: 'MongoDB GridFS bucket uploads',
      targetBucket: args.execute ? process.env.S3_BUCKET : '(not contacted in dry-run)',
      totals: { scanned: 0, sourceBytes: 0, copied: 0, alreadyVerified: 0, failed: 0, courseReferences: courseReferenceCount, examAnswerReferences: examAnswerReferenceCount, unreferencedGridFsFiles: 0 },
      referenceMap: Object.fromEntries([...referenceMap.entries()].map(([id, refs]) => [id, { targetKey: targetKey(id), references: refs }])),
      records: [],
      safety: { sourceGridFSDeleted: false, databaseReferencesChanged: false, productionCutoverPerformed: false }
    };
    for await (const file of filesCursor) {
      report.totals.scanned++;
      const id = String(file._id);
      const key = targetKey(id);
      const refs = referenceMap.get(id) || [];
      const row = { gridfsId: id, filename: file.filename, bytes: Number(file.length || 0), key, referenceCount: refs.length, references: refs, status: 'pending' };
      if (!refs.length) report.totals.unreferencedGridFsFiles++;
      try {
        const sourceHash = await hashGridFile(bucket, file._id);
        if (sourceHash.bytes !== Number(file.length || 0)) throw new Error('GridFS source byte count does not match its file record; refusing to migrate this object.');
        row.bytes = sourceHash.bytes;
        row.sha256 = sourceHash.sha256;
        report.totals.sourceBytes += sourceHash.bytes;
        if (!args.execute) {
          row.status = 'dry-run-hashed';
          report.records.push(row);
          continue;
        }
        let existing = null;
        try { existing = await headObject(key); } catch (err) {
          if (!isNotFoundError(err)) throw err;
        }
        if (existing) {
          const meta = existing.Metadata || {};
          if (Number(existing.ContentLength) !== sourceHash.bytes || meta.sha256 !== sourceHash.sha256) {
            throw new Error('Target key already exists but checksum/size does not match; refusing to overwrite.');
          }
          // Metadata and HEAD size are not sufficient proof: verify the bytes already
          // stored at the deterministic key before treating this object as migrated.
          const existingObject = await getObject(key);
          const existingHash = await hashObject(existingObject.Body);
          if (existingHash.bytes !== sourceHash.bytes || existingHash.sha256 !== sourceHash.sha256) {
            throw new Error('Existing target object failed downloaded checksum verification; refusing to overwrite.');
          }
          row.status = 'already-verified';
          report.totals.alreadyVerified++;
          report.records.push(row);
          continue;
        }
        await uploadStream(key, bucket.openDownloadStream(file._id), file.contentType || 'application/octet-stream', safeMetadata(file, sourceHash.sha256));
        const targetHead = await headObject(key);
        if (Number(targetHead.ContentLength) !== sourceHash.bytes) throw new Error('Uploaded object size verification failed.');
        const target = await getObject(key);
        const targetHash = await hashObject(target.Body);
        if (targetHash.bytes !== sourceHash.bytes || targetHash.sha256 !== sourceHash.sha256) {
          throw new Error('Downloaded target checksum verification failed.');
        }
        row.status = 'copied-and-verified';
        report.totals.copied++;
      } catch (err) {
        row.status = 'failed';
        row.error = String(err && err.message || err);
        report.totals.failed++;
      }
      report.records.push(row);
    }
    if (args.manifest) fs.writeFileSync(args.manifest, JSON.stringify(report, null, 2), { flag: 'wx' });
    console.log(JSON.stringify(report, null, 2));
    if (report.totals.failed) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}
if (require.main === module) main().catch(err => { console.error('[gridfs-tigris-migration]', err.message); process.exitCode = 1; });
module.exports = { parseArgs, targetKey, safeMetadata, hashObject, isNotFoundError };
