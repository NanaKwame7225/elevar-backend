const { PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
const { createWriteStream } = require('fs');
const { newObjectKey, uploadStream, getObject, headObject, deleteObject } = require('./tigris');

// Tigris-first file storage helpers. GridFS remains a legacy read/delete fallback.
function beginTigrisUpload(prefix, contentType, metadata = {}) {
  const key = newObjectKey(prefix);
  const input = new PassThrough();
  const done = uploadStream(key, input, contentType, metadata);
  // Mark the promise handled immediately; callers still await the original promise
  // during /complete and receive the original rejection if storage fails early.
  done.catch(() => {});
  return { key, stream: input, done };
}

async function downloadTigrisToFile(key, destination) {
  const object = await getObject(key);
  await pipeline(object.Body, createWriteStream(destination));
  return object;
}

async function streamTigris(key, range) {
  const [head, object] = await Promise.all([headObject(key), getObject(key, range)]);
  return { head, body: object.Body };
}

async function removeTigris(key) {
  if (key) await deleteObject(key);
}

module.exports = { beginTigrisUpload, downloadTigrisToFile, streamTigris, removeTigris };
