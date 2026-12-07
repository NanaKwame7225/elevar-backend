const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { randomUUID } = require('crypto');

const required = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.error('TIGRIS_TEST_FAILED: Missing environment variables:', missing.join(', '));
  process.exit(2);
}

const client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || 'auto',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
  }
});

const bucket = process.env.S3_BUCKET;
const key = `diagnostics/tigris-auth-check/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.txt`;
const expected = Buffer.from(`Elevar Tigris authentication check ${new Date().toISOString()}\n`);
let uploaded = false;

async function bodyToBuffer(body) {
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

(async () => {
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: expected,
      ContentType: 'text/plain',
      Metadata: { purpose: 'temporary-authentication-check' }
    }));
    uploaded = true;
    console.log('TIGRIS_PUT_OK');

    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    console.log('TIGRIS_HEAD_OK');

    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const actual = await bodyToBuffer(response.Body);
    if (!actual.equals(expected)) throw new Error('Read-back content did not match uploaded test content.');
    console.log('TIGRIS_GET_VERIFY_OK');
  } catch (error) {
    console.error('TIGRIS_TEST_FAILED:', error.name || 'Error', error.message || 'Unknown error');
    process.exitCode = 1;
  } finally {
    if (uploaded) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        console.log('TIGRIS_TEST_OBJECT_DELETE_OK');
      } catch (error) {
        console.error('TIGRIS_TEST_CLEANUP_FAILED:', error.name || 'Error', error.message || 'Unknown error');
        process.exitCode = 1;
      }
    }
    client.destroy();
  }
})();
