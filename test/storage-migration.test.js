const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const { parseArgs, targetKey, safeMetadata, hashObject, isNotFoundError } = require('../scripts/migrate-gridfs-to-tigris');

test('migration defaults to read-only dry-run', () => {
  assert.deepEqual(parseArgs([]), { execute: false, manifest: null, maxFiles: 10000, maxBytes: 100 * 1024 ** 3, maxFilesProvided: false, maxBytesProvided: false });
});
test('execute mode must be explicitly requested and limits are configurable', () => {
  assert.throws(() => parseArgs(['--execute']), /requires explicit --max-files and --max-bytes/);
  assert.equal(parseArgs(['--execute', '--max-files=25', '--max-bytes=4096']).execute, true);
  assert.equal(parseArgs(['--max-files=25', '--max-bytes=4096']).maxFiles, 25);
  assert.equal(parseArgs(['--max-files=25', '--max-bytes=4096']).maxBytes, 4096);
  assert.throws(() => parseArgs(['--max-files=0']), /positive safe integer/);
});
test('manifest path is parsed and unknown options are rejected', () => {
  assert.equal(parseArgs(['--manifest=/tmp/report.json']).manifest, '/tmp/report.json');
  assert.throws(() => parseArgs(['--delete-source']), /Unknown argument/);
});
test('legacy object keys are stable and namespaced', () => {
  assert.equal(targetKey('abc123'), 'legacy-gridfs/abc123');
});
test('metadata preserves source identity and checksum without unsafe values', () => {
  const meta = safeMetadata({ _id: 'abc', filename: 'lesson.pdf', contentType: 'application/pdf', metadata: { kind: 'course', uploadedBy: 'u1' } }, 'deadbeef');
  assert.equal(meta.sourcegridfsid, 'abc');
  assert.equal(meta.sha256, 'deadbeef');
  assert.equal(meta.kind, 'course');
  assert.equal(meta.uploadedby, 'u1');
  assert.match(meta.sourcefilename, /^[\x20-\x7E]+$/);
});
test('downloaded target hashing reports bytes and SHA-256', async () => {
  const data = Buffer.from('Elevar Music Academy');
  const result = await hashObject(Readable.from([data.subarray(0, 5), data.subarray(5)]));
  assert.equal(result.bytes, data.length);
  assert.equal(result.sha256, crypto.createHash('sha256').update(data).digest('hex'));
});

test('missing target detection accepts AWS 404 shapes without masking other errors', () => {
  assert.equal(isNotFoundError({ name: 'NotFound' }), true);
  assert.equal(isNotFoundError({ Code: 'NoSuchKey' }), true);
  assert.equal(isNotFoundError({ code: '404' }), true);
  assert.equal(isNotFoundError({ $metadata: { httpStatusCode: '404' } }), true);
  assert.equal(isNotFoundError({ name: 'S3ServiceException', $metadata: { httpStatusCode: 404 } }), true);
  assert.equal(isNotFoundError({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }), false);
  assert.equal(isNotFoundError(new Error('network unavailable')), false);
});
