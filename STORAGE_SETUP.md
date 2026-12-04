# Elevar large-file storage setup

The academy portal now uses browser-to-object-storage multipart uploads. The application API never receives or buffers the file bytes, so Railway/Render request-body limits and Node memory are not used for course media.

## Supported files and size

- Any file extension and MIME type, including MP3, WAV, MP4, MOV, PDF, ZIP and other archives.
- The application default maximum is 5,492,189,429,760 bytes (4.995 TiB), aligned to Cloudflare R2's documented multipart object ceiling. A 100 GB file is comfortably within this limit.
- The backend caps uploads at Cloudflare R2's documented multipart maximum (4.995 TiB). Keep this value at or below the storage provider's limit.

## Required backend environment variables

Set these on the deployed Render backend service `elevar-backend` (the frontend currently calls the Render API URL):

| Variable | Purpose |
| --- | --- |
| `S3_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `S3_REGION` | AWS region, or `auto` for Cloudflare R2 |
| `S3_BUCKET` | Private bucket name |
| `S3_ACCESS_KEY` | Storage access key ID |
| `S3_SECRET_KEY` | Storage secret access key |
| `MAX_UPLOAD_BYTES` | Optional byte ceiling; default is 4.995 TiB |

Do not commit real credentials to GitHub. Give the backend identity only the bucket permissions it needs: multipart create/upload/list/complete/abort, object read, and object delete.

## R2 bucket CORS

Replace the origin below with the exact deployed academy frontend origin:

```json
[
  {
    "AllowedOrigins": ["https://YOUR-ACTUAL-ACADEMY-FRONTEND-ORIGIN"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

The exposed `ETag` header is required by the browser to complete multipart uploads.

Add a storage lifecycle rule to abort incomplete multipart uploads after 7 days. This prevents abandoned partial chunks from accumulating storage charges.

## Transfer flow

1. Manager calls `POST /api/uploads/init`.
2. Browser requests short-lived part URLs from `POST /api/uploads/part-url` and uploads file slices directly to the bucket.
3. Browser retries failed parts and calls `POST /api/uploads/complete` with the ordered part ETags.
4. Backend publishes the course record and notifies approved students in the matching level/instrument.
5. Students and managers request `GET /api/courses/:id/download-url`; the browser downloads directly from private object storage using a short-lived signed URL.

Existing GridFS course records remain downloadable and deletable through the legacy endpoint. New course materials and student exam-answer attachments use R2 multipart storage.

## Go-live verification

- Set the five storage variables on the deployed backend and redeploy.
- Configure bucket CORS and incomplete-multipart cleanup.
- Sign in as a manager and upload a small MP3, a PDF, an MP4, then a 100 GB test file.
- Confirm the upload progress reaches 100%, the course appears in the library, and matching students receive the course notification.
- Sign in as a matching student and download each item; verify a student from a different level/instrument receives a 403.
- Confirm manager deletion removes both the course record and stored object.

A GitHub commit alone does not provision a bucket or set deployment secrets; those provider-side steps are required before large uploads can work in production.


## Cloudflare R2 provisioning

1. In Cloudflare Dashboard, open **R2 Object Storage** and create a private bucket named (for example) `elevar-academy-files`.
2. In R2 → Manage R2 API Tokens, create an S3 API token scoped only to this bucket with Object Read & Write permissions. Copy the Access Key ID and Secret Access Key once.
3. Copy the Cloudflare Account ID from the R2 overview. The endpoint is `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
4. Set `S3_ENDPOINT`, `S3_REGION=auto`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` and `MAX_UPLOAD_BYTES=5492189429760` on the Render service `elevar-backend`.
5. Save and redeploy. Never place R2 credentials in the frontend or commit them to GitHub.

R2's documented multipart limits: 5 MiB minimum part size (except final part), 5 GiB maximum part size, 10,000 parts, and a maximum multipart object upload of 4.995 TiB. A 100 GB file is supported. The frontend chooses equal-size chunks large enough to stay below 10,000 parts; all non-final chunks are at least 64 MiB.

