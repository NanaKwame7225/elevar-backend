const { S3Client, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { randomUUID } = require('crypto');

let client;
function isConfigured() {
  return Boolean(process.env.S3_ENDPOINT && process.env.S3_BUCKET && process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY);
}
function getClient() {
  if (!isConfigured()) throw new Error('Tigris storage is not configured. Set the S3_* environment variables.');
  if (!client) client = new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'auto',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY }
  });
  return client;
}
function newObjectKey(prefix = 'academy') {
  return prefix + '/' + new Date().toISOString().slice(0, 10) + '/' + randomUUID();
}
async function uploadStream(key, body, contentType, metadata = {}) {
  const upload = new Upload({
    client: getClient(),
    params: { Bucket: process.env.S3_BUCKET, Key: key, Body: body, ContentType: contentType || 'application/octet-stream', Metadata: metadata },
    queueSize: 2,
    partSize: 8 * 1024 * 1024,
    leavePartsOnError: false
  });
  await upload.done();
  return key;
}
async function uploadFile(key, body, contentType, metadata = {}) {
  return uploadStream(key, body, contentType, metadata);
}
async function getObject(key, range) {
  const params = { Bucket: process.env.S3_BUCKET, Key: key };
  if (range) params.Range = range;
  return getClient().send(new GetObjectCommand(params));
}
async function headObject(key) {
  return getClient().send(new HeadObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
}
async function deleteObject(key) {
  if (!key || !isConfigured()) return;
  await getClient().send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }));
}
module.exports = { isConfigured, getClient, newObjectKey, uploadStream, uploadFile, getObject, headObject, deleteObject };
