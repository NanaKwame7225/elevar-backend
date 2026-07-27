# Elevar Music Academy — Deployment Guide

Same pattern as your other apps: Node/Express/MongoDB backend on Railway, static frontend on GitHub Pages.

## 1. Backend → Railway

1. Push the `elevar-backend` folder to a new GitHub repo (e.g. `elevar-backend`).
2. In Railway: New Project → Deploy from GitHub repo → select it.
3. Add these variables in Railway → Variables:
   - `MONGO_URI` — your MongoDB Atlas connection string (create a new cluster/db, e.g. `elevar_music_academy`)
   - `JWT_SECRET` — any long random string
   - `MNOTIFY_API_KEY` — `s6mhqRtYmKUm4Pf3Go6garMmT` (reusing your existing key) — confirm this key is still active and has SMS credit
   - `MNOTIFY_SENDER_ID` — you'll need to register a NEW sender ID for Elevar with Mnotify (e.g. `ElevarMA`, max 11 chars). `NkaySolutions` is tied to SchoolManagement GH — using it here would send SMS "from" the wrong brand.
   - `PORT` — Railway sets this automatically, no action needed
4. Railway will run `npm install` then `npm start` automatically (reads `package.json`).
5. Note the generated URL, e.g. `elevar-backend-production.up.railway.app`.

No manual GridFS/bucket setup needed — it initializes automatically against your MongoDB Atlas database on first connection.

## 2. Frontend → GitHub Pages

1. Open `index.html`, find this line near the top of the `<script>` block:
   ```js
   const API_BASE = 'https://REPLACE-WITH-YOUR-RAILWAY-URL.up.railway.app/api';
   ```
   Replace it with your real Railway URL + `/api`.
2. Push `index.html` to a GitHub repo (e.g. `elevar-music-academy`), enable GitHub Pages on it (Settings → Pages → deploy from branch).
3. Your site will be live at `yourusername.github.io/elevar-music-academy`.

## 3. First login (bootstrap)

- The **first manager account you register** is auto-approved (no one else exists yet to approve them). Every manager or student registered after that needs approval from an existing approved manager.
- Register that first manager account, log in, then use **Approvals** to approve any further managers or students.

## 4. Branding

Colours, fonts, and the logo placeholder (the "E" circle mark in the header) all live in one place — the `:root { ... }` CSS block and the `.brand-mark` element near the top of `index.html`. Send over the real logo/palette and I'll swap them in.

## 5. What's built

- **Manager**: upload course material by level + instrument (any file type, stored in MongoDB GridFS so it survives redeploys), build exams (multiple-choice, auto-graded + file-upload questions, manually graded), approve/reject new accounts and assign level+instrument, grade file submissions.
- **Student**: self-register (pending manager approval), browse/download material for their assigned level+instrument, take exams, view grades (instant for MCQ-only exams, "awaiting grading" until a manager scores file answers).
- **SMS via Mnotify**: sent on registration received, account approved, new course material uploaded (to students in that level/instrument), and exam graded.

## Not yet built (flag if you want these next)
- Password reset flow
- Manager editing/reassigning a student's level or instrument after approval
- Exam due-date enforcement (field exists on the model, not yet enforced on submission)
- File size limit is 100MB per upload — fine for PDFs/audio, adjust in `courses.js`/`exams.js` if you need larger video files
