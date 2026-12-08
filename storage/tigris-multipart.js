const {
  CreateMultipartUploadCommand, UploadPartCommand, ListPartsCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand
} = require('@aws-sdk/client-s3');
const { getClient } = require('./tigris');

function bucket() {
  const value = process.env.S3_BUCKET;
  if (!value) throw new Error('Tigris bucket is not configured.');
  return value;
}
async function createMultipart(key, contentType, metadata) {
  const result = await getClient().send(new CreateMultipartUploadCommand({
    Bucket: bucket(), Key: key, ContentType: contentType || 'application/octet-stream', Metadata: metadata || {}
  }));
  if (!result.UploadId) throw new Error('Tigris did not return a multipart upload ID.');
  return result.UploadId;
}
async function uploadPart(key, uploadId, partNumber, body) {
  const result = await getClient().send(new UploadPartCommand({
    Bucket: bucket(), Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body
  }));
  if (!result.ETag) throw new Error('Tigris did not return an ETag for the uploaded part.');
  return { PartNumber: partNumber, ETag: result.ETag, Size: body.length };
}
async function listAllParts(key, uploadId) {
  const parts = [];
  let marker;
  do {
    const result = await getClient().send(new ListPartsCommand({
      Bucket: bucket(), Key: key, UploadId: uploadId, PartNumberMarker: marker
    }));
    parts.push(...(result.Parts || []).map(part => ({
      PartNumber: Number(part.PartNumber), ETag: part.ETag, Size: Number(part.Size || 0)
    })));
    marker = result.IsTruncated ? result.NextPartNumberMarker : undefined;
  } while (marker !== undefined);
  return parts.sort((a, b) => a.PartNumber - b.PartNumber);
}
function validateListedParts(parts, expectedParts) {
  return Array.isArray(parts) && Array.isArray(expectedParts) &&
    parts.length > 0 && parts.length === expectedParts.length &&
    parts.every((part, index) => part.PartNumber === index + 1 &&
      Boolean(part.ETag) && part.ETag === expectedParts[index].ETag &&
      part.Size === Number(expectedParts[index].Size));
}
async function completeMultipart(key, uploadId, expectedParts) {
  const parts = await listAllParts(key, uploadId);
  if (!validateListedParts(parts, expectedParts)) {
    throw new Error('Tigris multipart parts are incomplete or out of sequence.');
  }
  return getClient().send(new CompleteMultipartUploadCommand({
    Bucket: bucket(), Key: key, UploadId: uploadId,
    MultipartUpload: { Parts: parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })) }
  }));
}
async function abortMultipart(key, uploadId) {
  if (!key || !uploadId) return;
  try {
    await getClient().send(new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }));
  } catch (err) {
    if (!['NoSuchUpload', 'NotFound'].includes(err && err.name)) throw err;
  }
}
module.exports = { createMultipart, uploadPart, listAllParts, validateListedParts, completeMultipart, abortMultipart };
