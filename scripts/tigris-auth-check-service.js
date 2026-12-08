const http = require('http');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, ListPartsCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand } = require('@aws-sdk/client-s3');
const { randomUUID } = require('crypto');

let result = { status: 'starting' };

async function runTest() {
  const required = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const missing = required.filter((key) => !process.env[key]);
  if (missing.length) {
    result = { status: 'failed', reason: 'Missing environment variables', missing };
    console.error('TIGRIS_TEST_FAILED: Missing environment variables:', missing.join(', '));
    return;
  }

  const client = new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION || 'auto',
    forcePathStyle: false,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
    }
  });
  const bucket = process.env.S3_BUCKET;
  const key = `diagnostics/tigris-auth-check/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.txt`;
  const multipartKey = 'diagnostics/tigris-multipart-check/' + new Date().toISOString().slice(0, 10) + '/' + randomUUID() + '.bin';
  let multipartId = null;
  let multipartCompleted = false;
  const expected = Buffer.from(`Elevar Tigris authentication check ${new Date().toISOString()}\n`);
  let uploaded = false;
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: expected, ContentType: 'text/plain',
      Metadata: { purpose: 'temporary-authentication-check' }
    }));
    uploaded = true;
    console.log('TIGRIS_PUT_OK');
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    console.log('TIGRIS_HEAD_OK');
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const chunks = [];
    for await (const chunk of response.Body) chunks.push(Buffer.from(chunk));
    if (!Buffer.concat(chunks).equals(expected)) throw new Error('Read-back content did not match uploaded test content.');
    console.log('TIGRIS_GET_VERIFY_OK');

    const multipartBody = Buffer.alloc(6 * 1024 * 1024, 0x45);
    const created = await client.send(new CreateMultipartUploadCommand({
      Bucket: bucket, Key: multipartKey, ContentType: 'application/octet-stream',
      Metadata: { purpose: 'temporary-multipart-authentication-check' }
    }));
    multipartId = created.UploadId;
    if (!multipartId) throw new Error('Tigris did not return a multipart upload ID.');
    console.log('TIGRIS_MULTIPART_CREATE_OK');

    const part = await client.send(new UploadPartCommand({
      Bucket: bucket, Key: multipartKey, UploadId: multipartId, PartNumber: 1, Body: multipartBody
    }));
    if (!part.ETag) throw new Error('Tigris did not return a multipart part ETag.');
    console.log('TIGRIS_MULTIPART_UPLOAD_PART_OK');

    const listed = await client.send(new ListPartsCommand({ Bucket: bucket, Key: multipartKey, UploadId: multipartId }));
    const listedPart = (listed.Parts || []).find(item => Number(item.PartNumber) === 1);
    if (!listedPart || listedPart.ETag !== part.ETag || Number(listedPart.Size) !== multipartBody.length) {
      throw new Error('Tigris multipart part listing did not match the uploaded part.');
    }
    console.log('TIGRIS_MULTIPART_LIST_PARTS_OK');

    await client.send(new CompleteMultipartUploadCommand({
      Bucket: bucket, Key: multipartKey, UploadId: multipartId,
      MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] }
    }));
    multipartCompleted = true;
    console.log('TIGRIS_MULTIPART_COMPLETE_OK');

    const multipartHead = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: multipartKey }));
    if (Number(multipartHead.ContentLength) !== multipartBody.length) throw new Error('Completed multipart object size mismatch.');
    const multipartGet = await client.send(new GetObjectCommand({ Bucket: bucket, Key: multipartKey }));
    const multipartChunks = [];
    for await (const chunk of multipartGet.Body) multipartChunks.push(Buffer.from(chunk));
    if (!Buffer.concat(multipartChunks).equals(multipartBody)) throw new Error('Completed multipart object read-back mismatch.');
    console.log('TIGRIS_MULTIPART_GET_VERIFY_OK');

    result = { status: 'passed', checks: ['put', 'head', 'get-content-match', 'multipart-create', 'multipart-upload-part', 'multipart-list-parts', 'multipart-complete', 'multipart-head', 'multipart-get-content-match', 'delete'], testedAt: new Date().toISOString() };
  } catch (error) {
    result = { status: 'failed', errorType: error.name || 'Error', message: error.message || 'Unknown error', testedAt: new Date().toISOString() };
    console.error('TIGRIS_TEST_FAILED:', error.name || 'Error', error.message || 'Unknown error');
  } finally {
    if (multipartId && !multipartCompleted) {
      try { await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: multipartKey, UploadId: multipartId })); }
      catch (error) { console.error('TIGRIS_MULTIPART_ABORT_CLEANUP_FAILED:', error.name || 'Error', error.message || 'Unknown error'); }
    }
    if (multipartCompleted) {
      try { await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: multipartKey })); console.log('TIGRIS_MULTIPART_OBJECT_DELETE_OK'); }
      catch (error) { result = { status: 'failed', errorType: error.name || 'CleanupError', message: 'Multipart test object cleanup failed: ' + (error.message || 'Unknown error') }; }
    }
    if (uploaded) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        console.log('TIGRIS_TEST_OBJECT_DELETE_OK');
      } catch (error) {
        result = { status: 'failed', errorType: error.name || 'CleanupError', message: 'Temporary test object cleanup failed: ' + (error.message || 'Unknown error') };
        console.error('TIGRIS_TEST_CLEANUP_FAILED:', error.name || 'Error', error.message || 'Unknown error');
      }
    }
    client.destroy();
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ service: 'tigris-auth-check', status: 'ok' }));
    return;
  }
  if (req.url === '/result') {
    res.writeHead(result.status === 'passed' ? 200 : result.status === 'failed' ? 503 : 202, {
      'content-type': 'application/json', 'cache-control': 'no-store'
    });
    res.end(JSON.stringify(result));
    return;
  }
  res.writeHead(404); res.end('Not found');
});
server.listen(Number(process.env.PORT || 10000), '0.0.0.0', async () => {
  console.log('TIGRIS_DIAGNOSTIC_SERVICE_READY');
  await runTest();
});
