const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { writeChunk, endUploadStream, isValidPartsManifest } = require('../storage/upload-session');

test('upload part manifest must be contiguous and well formed', () => {
  assert.equal(isValidPartsManifest([], 0), true);
  assert.equal(isValidPartsManifest([{ PartNumber: 1 }, { PartNumber: 2 }], 2), true);
  assert.equal(isValidPartsManifest([{ PartNumber: 2 }, { PartNumber: 1 }], 2), false);
  assert.equal(isValidPartsManifest([null], 1), false);
  assert.equal(isValidPartsManifest([], 1), false);
  assert.equal(isValidPartsManifest('not-an-array', 0), false);
});

test('writeChunk waits for writable backpressure to clear', async () => {
  const stream = new PassThrough({ highWaterMark: 16 });
  let received = 0;
  stream.on('data', chunk => { received += chunk.length; });
  const payload = Buffer.alloc(1024 * 1024, 7);
  await writeChunk(stream, payload);
  assert.equal(received, payload.length);
  stream.destroy();
});

test('writeChunk rejects when the storage stream has failed', async () => {
  const stream = new PassThrough();
  stream.destroy(new Error('simulated storage failure'));
  await assert.rejects(writeChunk(stream, Buffer.from('x')), /simulated storage failure|write after destroy/);
});

test('endUploadStream resolves after writable finish', async () => {
  const stream = new PassThrough();
  stream.resume();
  await writeChunk(stream, Buffer.from('test'));
  await endUploadStream(stream);
  assert.equal(stream.writableFinished, true);
});
