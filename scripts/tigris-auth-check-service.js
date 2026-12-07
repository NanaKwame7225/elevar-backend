const http = require('http');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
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
    result = { status: 'passed', checks: ['put', 'head', 'get-content-match', 'delete'], testedAt: new Date().toISOString() };
  } catch (error) {
    result = { status: 'failed', errorType: error.name || 'Error', message: error.message || 'Unknown error', testedAt: new Date().toISOString() };
    console.error('TIGRIS_TEST_FAILED:', error.name || 'Error', error.message || 'Unknown error');
  } finally {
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
