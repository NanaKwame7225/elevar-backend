# Elevar file uploads

Elevar uses the MongoDB database already configured through `MONGO_URI`. Course materials, student exam attachments and the academy logo are stored in the MongoDB GridFS bucket named `uploads`.

No Supabase, Cloudflare R2, AWS S3, object-storage bucket, S3 credentials or third-party storage account is required.

## Supported file types

The course library and exam-answer uploader accept arbitrary file extensions and MIME types. Common examples include PDF, DOC/DOCX, PPT/PPTX, XLS/XLSX, MP3, WAV, M4A, MP4, MOV, images, ZIP archives and other binary files. The original filename and reported content type are retained.

## Upload flow

1. The authenticated manager or student requests an upload session.
2. The browser divides the file into sequential 8 MiB chunks.
3. Each chunk is sent to the authenticated Elevar API.
4. The API streams the chunks into GridFS; it does not buffer the complete file in application memory.
5. On completion, course metadata or the student's exam-answer reference is saved.
6. Downloads are streamed from GridFS to the user's browser.

Manager course uploads are restricted to managers. Exam-answer uploads are restricted to the student taking the matching exam question. Students can only download course materials assigned to their level and instrument. Managers can review student file answers.

## Configuration and capacity

Required backend configuration:

- `MONGO_URI`: the existing MongoDB connection string.
- `JWT_SECRET`: the existing authentication signing secret.
- `MAX_UPLOAD_BYTES`: optional per-file application limit; defaults to 50 GiB.

The effective maximum is the lowest of the application limit, available MongoDB storage/quota, database connection and throughput limits, and hosting constraints. This is not unlimited storage. Check the MongoDB plan and remaining storage before attempting very large files.

## Operational notes

- Keep the browser tab open until an upload finishes.
- Uploads are sent sequentially in 8 MiB chunks to preserve order and limit memory use.
- If the API process restarts during an active upload, that in-progress upload must be started again. Completed GridFS files persist in MongoDB.
- GridFS stores files as chunks and supports streaming downloads; the application does not restrict uploads by extension.
- Configure regular MongoDB backups and monitor storage usage.
