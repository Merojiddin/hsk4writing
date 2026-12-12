# HSK 4 Writing project map

Last updated: 2026-12-12.

## Architecture and files

Standalone React 19 + TypeScript application built with Vite. `index.html` loads `src/hsk/main.tsx`, which mounts `WorkbookApp`. A Vercel Node function persists a shared workbook in a private Vercel Blob store. Editing is anonymous, with no authentication.

| File | Responsibility |
| --- | --- |
| `index.html`, `src/hsk/main.tsx` | HTML entry, React root, page metadata, and stylesheet import. |
| `src/hsk/WorkbookApp.tsx` | Set navigation, word/picture editing, uploads, imports/backups, save feedback, language selection, preview, and printing. `Sheet` is shared between preview and print. |
| `src/hsk/PracticePanel.tsx`, `src/hsk/practice.css` | Default Solve exercises view, learner inputs and feedback, answer-key editor, and responsive practice styling. |
| `src/hsk/practice.ts` | Deterministic answer comparison, question signatures, and private per-question learner storage. |
| `src/hsk/images.ts` | Image-byte detection, browser decoding and proportional resizing for uploads, imports and previously saved workbooks. |
| `src/hsk/styles.css` | Responsive interface, physical A4 pages, word-length typography, and print rules that hide controls/backgrounds. |
| `src/hsk/provided-content.json` | Supplied transcription: 440 word groups and 215 keywords in original order, with explicit empty arrays for missing parts. |
| `src/hsk/data.ts` | Workbook types, 45-set starter, strict validation, partial merging, image budgets, and revision-aware IndexedDB persistence. |
| `src/hsk/locales/en.ts`, `src/hsk/locales/vi.ts` | English and Vietnamese interface and worksheet messages. |
| `src/hsk/cloud.ts` | Cloud fetch/publish protocol and preservation of unpublished local drafts. |
| `api/workbook.ts`, `server/workbook-cloud.ts` | Same-origin JSON endpoint, signed transfers, workbook validation, conditional publication and retirement of the superseded file. |
| `api/cleanup.ts`, `scripts/verify-hsk-retention.mjs` | Authenticated daily cleanup of obsolete files and mocked Blob lifecycle checks. |
| `public/hsk-favicon.svg` | App icon. |
| `scripts/verify-hsk-workbook.mjs` | Isolated browser and PDF regression checks; writes ignored `artifacts/hsk/`. |
| `scripts/verify-hsk-practice.mjs`, `scripts/verify-hsk-practice-browser.mjs` | Answer schema/checking/storage tests and isolated solving/key-editing/cloud/print browser regression checks. |
| `docs/hsk-worksheet-content.md` | Editable content schema, limits, import semantics, and storage details. |
| `vite.config.ts`, `tsconfig.json`, `package.json` | Standalone build, TypeScript, dependencies, and verification commands. |
| `vercel.json` | Vite deployment and redirects from `/hsk` and `/hsk.html` to `/`. |

## Behavior and data flow

- A workbook has 45 numbered sets; each set contains exactly 10 word-order questions and 5 picture prompts. Each prompt combines an image and a supplied keyword.
- Starter content comes from the supplied transcription: 440 word-order questions and 215 keywords. Set 12 is blank; Set 28 has no picture keywords. Actual picture files were not supplied. Duplicated source uploads for Sets 29 and 45 do not create duplicate sets.
- Text fields update the selected set. Uploaded images must decode successfully. Import validates JSON and images, then replaces only matching numbered sets. Backups embed pictures in portable JSON.
- Version 1 JSON: `{ version: 1, sets: [{ id, words: [{ id, words }], pictures: [{ id, word, image, alt }] }] }`. Set IDs are 1–45. Question IDs must be unique. Word groups allow 100 characters; keywords 12; image descriptions 200.
- Both question types support optional `answers: string[]` (up to 10 variants, 300 characters each). Old version 1 files remain valid. Keys survive validation, IndexedDB, cloud publication, backups, and partial imports; matching imported sets replace their keys along with the prompts. Starter content has no supplied keys.
- Solve exercises opens by default. Answer key edits accepted sentences one per line; keys use the existing local draft / Save to website flow. Checking compares normalized Unicode width, whitespace and common punctuation, with explicit unkeyed/unanswered results. Nonmatching picture sentences are flagged for human review. Results show supplied answers only after checking and become stale when a learner answer, prompt, or key changes.
- Learner attempts use separate per-question localStorage entries, containing an answer and compact question-content signature. They persist across sets/reloads but never enter shared workbook data, JSON backups, or print. Practice stays mounted when switching modes to retain in-memory attempts if storage fails; the failure is shown to the learner.
- PNG/JPEG/WebP/GIF data URLs are supported, at most 4 MiB decoded per image. A workbook allows 90 MiB total image-string characters, keeping its exported backup below the 100 MiB import limit. External image URLs and SVGs are rejected.
- The browser fits oversized pictures within 200 × 200 pixels, one at a time, retaining the full scene and transparency. Images already within the limit keep their original bytes. Oversized animations become stills. The same conversion runs on imported JSON and on existing device or website copies as they open. Reading a clean workbook preserves its publication state.
- The upload picker explicitly accepts `.jpg` and `.jpeg`. Uploads inspect the image signature and decode successfully before insertion, so JPEG files with `image/jpg`, generic, or missing MIME metadata are stored as `image/jpeg`. Corrupt images leave the previous picture untouched.
- Optional `providedContentRevision: 1` marks the supplied content as applied. On first load of an older workbook, `restoreWorkbook` fills blank fields and replaces the untouched original Set 01 sample; authored nonempty fields and pictures are preserved. This migration runs once so subsequent intentional deletions stay deleted. JSON validation and partial merges retain the revision.
- Debounced saves use IndexedDB database `hsk-writing-workbook` v1, store `workbooks`, key `current`. Stored value: `{ revision, workbook }`; exported JSON remains the plain workbook. Legacy bare stored workbooks still load.
- Queued saves compare the previously loaded revision inside an atomic read/write transaction. A stale tab cannot overwrite a newer tab's changes; it retains unsaved edits for backup and must reload before saving again.
- IndexedDB remains the local draft cache. Optional `cloudRevision` (ETag or null) and `cloudDirty` track shared publication; portable backups strip these fields. Startup loads local and website data independently and waits for the website attempt before showing exercises, so fresh/private browsers do not display empty starter pages while materials download. Failed IndexedDB reads never prevent shared content loading and never overwrite the unreadable cache.
- Uploads, content edits, imports, and answer keys automatically publish after 1.5 seconds of inactivity. A synchronous lock serializes uploads; edits during a save queue another complete snapshot with the acknowledged revision. The top-of-page status and picture count reflect server acknowledgements. Failure retains the local draft and offers explicit **Save to website** retry; stale revisions stop rather than overwrite newer remote content. Legacy drafts without a common revision require explicit review/save. **Load website copy** downloads a dirty draft backup before replacement. Learner attempts never publish.
- Focus, visibility, restored-page and online events recheck uncached metadata. Unchanged clean revisions reuse the validated local snapshot; changed clean revisions refresh. A late response cannot replace newer edits. Canonical workbook comparisons prevent unnecessary IndexedDB writes from object key ordering. Confirmed matching remote content clears a stale dirty flag after a lost acknowledgement; final publication retries the same idempotent pathname once for transient failures.
- Private Vercel Blob stores one published workbook, including its pictures and answer keys. Signed direct transfers support JSON up to 100 MiB and expire after 15 minutes. A new upload under `workbooks/` is bound to its base revision. The server validates all 45 sets and picture signatures, swaps `published/current.json` using an ETag condition, then removes the displaced revision-bound file. Stale publications return HTTP 409. Legacy pointers and `snapshots/<uuid>.json` workbooks still load.
- Vercel calls `/api/cleanup` daily, authenticated with the production `CRON_SECRET`. The job checks the published workbook before reclaiming obsolete legacy files, failed retirements and abandoned uploads older than one hour. A missing or unreadable publication preserves recovery files.
- The server uses Sharp to validate and fit images on publication, including uploads from older clients. Daily maintenance checks older published workbooks and installs a resized copy only after checking the current revision. A marker on the publication pointer lets later idle runs skip the workbook download.
- On reload, the browser checks remote metadata and reads IndexedDB concurrently. A matching clean local revision avoids downloading pictures again. Saving an already-published clean workbook verifies the revision without uploading it. A signed download that races retirement can retry once against a newer revision.
- Anonymous editing is intentional: anyone with the website link can read and replace the shared workbook. Browser cross-origin writes are rejected, but there is no access control. The Blob token is server-only and stored in Vercel environments; `.env.local` is ignored. Hobby usage limits apply.
- `Sheet` prints two portrait A4 pages per set, with 10 word questions on the first page and 5 picture prompts on the second. Current-set output has 2 pages; all-set output has 90. Controls and decorative interface backgrounds are hidden when printing.

## Verification

- `npm run build`: TypeScript and production Vite build.
- `npm run lint`: Oxlint.
- `npm run verify:cloud`: draft reconciliation, remote refresh, legacy content preservation, metadata validation and portable backup checks.
- `npm run verify:retention` exercises rapid saves, legacy cleanup, failed publication, concurrent writers and unreadable live data using a mock Blob store.
- `npm run verify:sync`: isolated browser checks for automatic JPG/key publication, 50 exact images across fresh browser contexts, edits during slow uploads, failures/retries, blocked IndexedDB, delayed startup, focus/online refresh, stable read-only caches, and safe draft backups. All cloud endpoints are mocked; published user materials are untouched.
- `npm run dev` serves local editing only. Use `vercel dev` with linked Blob environment variables for full local cloud endpoints.
- `npm run verify:content`: validates supplied-content counts, missing parts, exact representative transcription, and safe one-time migration. Its Vite cache is isolated in `node_modules/.vite-content-verification` so it cannot invalidate a running development server.
- `npm run verify:practice`: checks answer-key validation/compatibility, normalization and grading states, signatures, and private storage failures/isolation.
- `npm run verify:practice-browser`: requires the local server, Chrome and Poppler; exercises solving, accepted variants, key editing, stale feedback, attempts across reloads, English/Vietnamese, mobile layout, key backup/import/cloud transfer, and blank two-page A4 printing. Cloud endpoints are mocked; no published workbook is modified.
- `npm run verify:hsk`: requires a running local server at `http://127.0.0.1:5174`, Google Chrome, and Poppler `pdfinfo`. Covers edits, pictures, reload persistence, backup/partial import, malformed images, languages, print button, exact A4 page counts, long-text page bounds, mobile overflow, and cross-tab conflicts. Playwright is a development dependency; `HSK_PLAYWRIGHT_MODULE` can override its module path and `HSK_BASE_URL` can override the tested server.
- Visual print QA: render PDFs from `artifacts/hsk/` using `pdftoppm`, then inspect the page images.

## Update notes

- 2026-12-12: Limited exercise pictures to 200 pixels on the longest edge in practice, editing, worksheets, local backups and cloud storage. Kept compatibility with full-size pictures in existing version 1 workbooks.
- 2026-12-12: Replaced server-side workbook history with one live copy and added daily cleanup for obsolete files after editing stops. JSON exports still provide portable backups.
- 2026-09-25: Fixed cross-device material visibility with automatic shared saves, server-confirmed picture counts, independent cloud loading in private browsers, and fresh metadata on return to the page. Drafts and workbook backups remain compatible.
- 2026-09-25: Added solving and checking, editable answer keys with accepted variants, and private saved learner attempts. Blank two-page printing and legacy version 1 workbook compatibility are preserved.
- 2026-09-25: Fixed JPG/JPEG selection and upload when file-type metadata is missing or nonstandard; verified normal, alias, generic, and empty MIME types plus corrupt-image rejection.
- 2026-09-24: Published to `https://hsk4writing.vercel.app` and connected Vercel project `hsk4writing` to `Merojiddin/hsk4writing`; pushes to `main` trigger production deployment.
- 2026-09-24: Added supplied text for 44 Part 1 sets and 43 Part 2 keyword sets without correcting or rearranging the transcription. Added an explicit missing-content notice in both languages and a one-time migration preserving existing edits and images.

- 2026-09-24: Extracted only the HSK worksheet into its own project and repository. The application now opens at `/`. Added independent dependencies/configuration and Vercel deployment support; retained compatible workbook storage and JSON backups.

- 2026-09-25: Added anonymous shared website saving with Vercel Blob, explicit save/load controls in both languages, local draft preservation, and atomic stale-write protection.
- Live verification: browser save and fresh-browser load passed; two simultaneous unchanged publications returned 200/409 and preserved the workbook. Full local workbook/PDF regression passed (2/90 A4 pages). Server JSON imports use a Node-compatible import attribute. Snapshot size is checked from received bytes because streamed Blob GET responses may report size zero.
