# Elevar large-file storage setup — Supabase

Elevar uses browser-to-private-object-storage multipart uploads. The API coordinates upload sessions and issues short-lived signed URLs; file bytes do not pass through the Render API.

## File types and size

- Accept arbitrary file extensions and MIME types, including MP3, WAV, MP4, MOV, PDF, ZIP and other formats.
- Supabase Free projects have a maximum file size of 50 MB.
- Supabase Pro and Team support a global file-size limit up to 500 GB per file. A 100 GB file is within that limit.
- The backend enforces a 500 GB ceiling. The project-level global limit and bucket-level limit must also be configured to permit the intended size.
- Supabase storage quota and egress are billed separately from the per-file upload limit. Pro/Team include 100 GB storage; additional storage is charged by usage.

## Supabase project setup

1. Open the existing Supabase project and go to **Storage**.
2. Create a **private** Files bucket named `elevar-academy-files` (or use the existing bucket name and set `S3_BUCKET` accordingly).
3. Under **Storage → Configuration → S3**, enable the S3 protocol and generate an access-key pair. Copy the Access Key ID and Secret Access Key securely; the secret is shown only once.
4. Copy the endpoint and region exactly as shown in the S3 configuration. For best large-file performance, use the direct storage hostname:
   `https://<PROJECT_REF>.storage.supabase.co/storage/v1/s3`
5. On **Storage → Settings**, set the global file size limit to the maximum permitted by the plan (up to 500 GB on Pro/Team). Ensure the bucket has no lower file-size restriction.
6. Configure Storage CORS to allow the deployed frontend origin `https://nanakwame7225.github.io` for browser PUT/GET/HEAD requests and expose the `ETag` response header. The ETag is required to complete multipart uploads.

## Render environment variables

Set these on the Render backend service `elevar-backend`. Merge them with existing variables; do not replace the whole environment:

| Variable | Value |
| --- | --- |
| `S3_ENDPOINT` | Exact S3 endpoint from Supabase Storage → Configuration → S3; prefer the direct `storage.supabase.co` hostname |
| `S3_REGION` | Exact region shown by Supabase |
| `S3_BUCKET` | `elevar-academy-files` or the actual private bucket name |
| `S3_ACCESS_KEY` | Supabase S3 Access Key ID |
| `S3_SECRET_KEY` | Supabase S3 Secret Access Key |
| `MAX_UPLOAD_BYTES` | `536870912000` (500 GB) |

Keep S3 credentials on the server only. Supabase S3 access keys have broad storage permissions and bypass Storage RLS, so protect them as production secrets and never put them in frontend code or GitHub.

## Transfer flow

1. Manager calls `POST /api/uploads/init`.
2. Browser requests short-lived part URLs from `POST /api/uploads/part-url` and uploads file slices directly to private Supabase Storage.
3. Browser retries failed parts and calls `POST /api/uploads/complete` with the ordered part ETags.
4. Backend publishes the course record and notifies approved students in the matching level/instrument.
5. Students and managers request `GET /api/courses/:id/download-url`; the backend returns a short-lived signed download URL.
6. Student exam-answer uploads use the same private storage flow and are checked against student, exam and question ownership before submission.

The upload protocol supports files of arbitrary types. The actual maximum is the lowest of the backend setting, Supabase project global limit, bucket limit and plan/provider limit.

## Go-live verification

- Confirm the project is Pro/Team if files larger than 50 MB are required.
- Confirm the private bucket, S3 protocol, endpoint, region, CORS and upload-size settings.
- Add the five S3 settings and the 500 GB limit to Render, then wait for the deployment to become live.
- Test a small MP3, PDF and MP4 first; then test a large multipart file. Do not treat a 100 GB transfer as verified until a full 100 GB file has been uploaded and downloaded successfully.
- Test role boundaries: managers can upload course material; students can only upload their own exam attachments; students cannot download material assigned to another level/instrument.
- Existing GridFS records remain supported through the legacy download path.

## Provider documentation

- Supabase upload limits: https://supabase.com/docs/guides/storage/uploads/file-limits
- Supabase S3 authentication and endpoint: https://supabase.com/docs/guides/storage/s3/authentication
- Supabase S3 compatibility and multipart uploads: https://supabase.com/docs/guides/storage/s3/compatibility
- Supabase storage usage and pricing: https://supabase.com/docs/guides/platform/manage-your-usage/storage-size
