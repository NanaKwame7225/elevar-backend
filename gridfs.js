const mongoose = require('mongoose');
const { GridFSBucket } = require('mongodb');

let gfsBucket = null;

function initGridFS() {
  const db = mongoose.connection.db;
  gfsBucket = new GridFSBucket(db, { bucketName: 'uploads' });
  return gfsBucket;
}

function getGridFSBucket() {
  if (!gfsBucket) throw new Error('GridFS not initialized yet');
  return gfsBucket;
}

module.exports = { initGridFS, getGridFSBucket };
