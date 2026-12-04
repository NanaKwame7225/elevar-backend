# Elevar large-file storage setup

The academy portal now uses browser-to-object-storage multipart uploads. The application API never receives or buffers the file bytes, so Railway/Render request-body limits and Node memory are not used for course media.

## Supported files and size

- Any file extension and MIME type, including MP3, WAV, MP4, MOV, PDF, ZIP and other archives.
- The application default maximum is 50,000,000,000,000 bytes (50 TB), aligned to the AWS S3 multipart object ceiling. A 100 GB file is comfortably within this limit.
- The actual ceiling is the lower of `MAX_UPLOAD_BYTES` and the configured storage provider's own limit. For Cloudflare R2 and other S3-compatible providers, check their object-size limits.

## Required backend environment variables

Set these on the deployed backend service (the frontend currently calls the Render API URL):

| Variable | Purpose |
| --- | --- |
| `S3_ENDPOINT` | S3-compatible endpoint; leave blank for AWS S3 |
| `S3_REGION` | AWS region, or `auto` for Cloudflare R2 |
| `S3_BUCKET` | Private bucket name |
| `S3_ACCESS_KEY` | Storage access key ID |
| `S3_SECRET_KEY` | Storage secret access key |
| `MAX_UPLOAD_BYTES` | Optional byte ceiling; default is 50 TB |

Do not commit real credentials to GitHub. Give the backend identity only the bucket permissions it needs: multipart create/upload/list/complete/abort, object read, and object delete.

## Bucket CORS

Replace the origin below with the exact deployed academy frontend origin:

```json
[
  {
    "AllowedOrigins": ["https://YOUR-ACADEMY-FRONTEND.example"],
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

Existing GridFS course records remain downloadable and deletable through the legacy endpoint. New uploads use object storage.

## Go-live verification

- Set the five storage variables on the deployed backend and redeploy.
- Configure bucket CORS and incomplete-multipart cleanup.
- Sign in as a manager and upload a small MP3, a PDF, an MP4, then a 100 GB test file.
- Confirm the upload progress reaches 100%, the course appears in the library, and matching students receive the course notification.
- Sign in as a matching student and download each item; verify a student from a different level/instrument receives a 403.
- Confirm manager deletion removes both the course record and stored object.

A GitHub commit alone does not provision a bucket or set deployment secrets; those provider-side steps are required before large uploads can work in production.
