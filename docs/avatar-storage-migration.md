# Avatar Storage rollout and egress validation

Status: implementation prepared locally. No production database, bucket or object
has been changed. Production migration requires the owner's separate approval.
No Alembic/schema migration is needed: the existing avatar string columns hold
URLs instead of base64 images.

## Behavior

- Authorization joins sessions/users once and excludes avatars/password hashes.
  Password checks still load the hash when needed; expiry, logout, bans and
  mandatory password changes remain enforced on each authenticated request.
- Reaction widgets batch their counts and personal reactions into one request.
- Chat selects each author once and the new client requests a compact author map.
  The old list response remains supported for cached/older clients. Existing
  base64 pictures remain readable before migration.
- Polling uses one non-overlapping timer, pauses in hidden tabs, and backs off
  from 12 to 60 seconds when idle or failing. Reopening refreshes the snapshot so
  deletions appear. Sending uses the returned message without skipping unseen
  messages in the polling cursor. Opening-vote polling uses a small status route.
- Chat/session commits do not flush public caches. Film/week/vote, profile,
  reaction and diary changes invalidate affected cache groups after commit;
  rollback discards pending invalidation. Caches are still process-local.
- Archive vote aggregates are batched. The homepage retrieves six winning films
  instead of 20 weeks of candidates. Public profiles have a 30-second cache;
  global diary sync shares one film lookup.
- Uploads decode and validate the actual image, orient from EXIF, fit inside
  256 x 256 without cropping/upscaling, remove metadata, and encode WebP at quality
  82. Transparency and animation are preserved. Limits: 2,500,000 input URI
  characters, 16 million source pixels/frame, 120 frames, 256,000 output bytes.
  Oversized/invalid images are rejected without replacing the previous picture.
- Objects use user/content-hash paths and one-year cache headers. Old objects are
  retained to keep rollback safe; nothing is automatically deleted. Uploaded
  content is verified through its public URL before database assignment.

## Rollout, before approval

1. Review the diff and run tests on local/staging fixtures. Deploying the query and
   chat changes does not require the data migration: old pictures still render.
2. Install the updated backend requirements, including Pillow. Keep the existing
   frontend/backend deployment together; the service-worker cache is version 44.
3. Review the public-bucket decision. Profile pictures are already exposed by
   public profile/member/chat endpoints. Storage public URLs allow anyone with
   the URL to view a picture. Only these public profile pictures belong here.
4. Approve bucket provisioning and the production data migration separately.
   No commands below were run against production during implementation.

## Provision Storage, only after approval

In the intended Supabase project's dashboard, create a **public** bucket named
`avatars`. Set its file size limit to 256,000 bytes and allow `image/webp`.
Keep anonymous/authenticated client insert, update, delete and list access denied;
the backend's service-role credential handles uploads. This app uses its own
database sessions, not Supabase Auth user IDs, so do not add a generic client
upload policy based on `auth.uid()`.

Set these variables on the backend, never in frontend code or committed files:

```text
SUPABASE_URL=https://YOUR_PROJECT.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<server-only legacy service-role key>
SUPABASE_AVATAR_BUCKET=avatars
AVATAR_STORAGE_REQUIRED=true
```

The legacy service-role key is used as the Storage Authorization bearer. Verify
the project and bucket match `DATABASE_URL`. Do not log or paste these secrets.
With `AVATAR_STORAGE_REQUIRED=true`, missing Storage configuration rejects new
embedded uploads instead of storing base64. Existing pictures remain readable.
Local development defaults to compressed inline WebP when Storage is absent.

Storage references:
[upload](https://supabase.com/docs/reference/javascript/storage-from-upload),
[server access](https://supabase.com/docs/guides/storage/security/access-control),
[public buckets](https://supabase.com/docs/guides/storage/buckets/fundamentals).

## Dry run, only against the approved target

The migration requires an explicitly exported `DATABASE_URL`; it does not select
a database from `.env`. From the repository root with the approved credentials
already set in the shell's environment:

```powershell
.venv/Scripts/python.exe -B backend/migrate_avatars.py
```

This reads the two avatar columns, validates/compresses embedded images, and
prints only user IDs, column names and sizes. It performs **no uploads, updates
or backup writes**. It still reads production if pointed there: run only after
approval. The three reported custom avatars should appear if they are the only
embedded images. Both avatar columns are checked; existing external URLs are
left unchanged. Actual compressed sizes depend on the pictures.

## Apply, only after approving the dry-run results

1. Take the normal database backup. Schedule a short maintenance window and stop
   application workers to avoid concurrent avatar changes and stale caches.
2. Choose a new backup path **outside the repository**, in a private directory.
   It contains the original profile pictures. On Windows, restrict that directory's
   ACL to the operator; POSIX backups are created with mode 0600. Keep it encrypted
   with the database backup. Do not commit or share the file.
3. Run this command only after explicit production approval, replacing the path:

```powershell
.venv/Scripts/python.exe -B backend/migrate_avatars.py --apply --backup C:/private-backups/avatars-before-storage.json
```

The script validates every image before any changes, creates an exclusive and
durable backup before uploads, uploads/verifies all objects, then replaces avatar
fields in one database transaction. Each update checks that the original value
has not changed. A concurrent change aborts the transaction instead of overwriting
a newer picture. A failed upload leaves all database fields unchanged; uploaded
objects may remain harmlessly unused. Investigate failures rather than reusing
or overwriting an existing backup file. A successful rerun finds no embedded
fields, making the migration naturally idempotent.

4. Restart workers, which also clears process-local response caches. Refresh the
   app and verify ivo, tabarra and diogoat's pictures in profiles, chat, reactions,
   watcher strips and leaderboard. Check browser network responses contain URLs,
   not `data:image/...`. Confirm other six users retain their initials/fallbacks.
5. Read-only verification (run only against the approved target):

```sql
SELECT id, username,
       octet_length(avatar_url) AS avatar_bytes,
       octet_length(letterboxd_avatar_url) AS letterboxd_avatar_bytes,
       COALESCE(avatar_url LIKE 'data:image/%', false) AS embedded_avatar,
       COALESCE(letterboxd_avatar_url LIKE 'data:image/%', false) AS embedded_letterboxd_avatar
FROM users ORDER BY id;
```

Keep the backup until the change has been accepted. Compression preserves picture
content and animation, but changes encoding and dimensions; the original bytes
remain in the backup.

## Rollback, only with approval

Stop workers and use the exact backup from the successful apply:

```powershell
.venv/Scripts/python.exe -B backend/migrate_avatars.py --apply --rollback C:/private-backups/avatars-before-storage.json
```

Rollback restores the original avatar strings in one transaction. It checks that
each field still equals the migrated URL and aborts on a newer user upload;
resolve such a conflict manually rather than overwriting the user's change.
Restart workers. Keep the query/batching improvements: they support original
base64 pictures. Storage objects are retained, so old URLs/cached clients remain
valid. A failed/partially uploaded migration with no committed DB changes does
not need this rollback; its original values are already intact.

## Measured comparison

Synthetic fixture: nine users, avatar URI lengths matching the supplied figures
assuming KB = 1024 bytes (1,274,092; 133,161; 29,993), 20 weeks with nine films,
and 50 chat messages by the largest-avatar user. No real pictures or production
data were read. Baseline is committed revision `c49128f`.

Database bytes below count SELECT **result values**, replayed against the local
SQLite fixture. They exclude PostgreSQL protocol/column/TLS overhead and are not
Supabase billing measurements. JSON bytes exclude HTTP headers/compression.

| Case | Baseline SELECTs | New SELECTs | Baseline DB value bytes | New, before migration | New, modeled Storage URLs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Nine reaction widgets | 36 | 3 | 11,467,188 | 20 | 20 |
| 50 chat messages, one author | 1 | 2 | 63,705,571 | 1,274,819 | 859 |
| 20-week archive, cold | 22 | 3 | 12,420 | 12,420 | 12,420 |
| Homepage winner data, cold | 22 | 1 | 12,420 | 456 | 456 |

Chat deliberately uses two small queries so legacy pictures are read once per
author. Its JSON response shrank from **63,710,221** to **1,277,593 bytes** even
before migration; the modeled migrated response is **3,633 bytes**. Homepage
winner JSON shrank from **34,241** to **1,386 bytes**. Batching reaction JSON is
432 bytes versus the old combined results' 423 bytes; its benefit is eliminating
hidden avatar transfers and 33 SELECTs, not shrinking an already tiny JSON body.

A separate deterministic noisy 700 x 700 PNG compression check reduced a
1,963,738-byte data URI to a **28,104-byte WebP object**. This is a synthetic
compression example, not a prediction of the three users' compressed sizes.
Storage image downloads still count toward Storage egress; long-lived browser
and CDN caching reduce repeated downloads.

Reproduce the benchmark in fresh processes (all database URLs are forcibly
replaced with disposable local SQLite URLs before importing the application):

```powershell
.venv/Scripts/python.exe -B backend/benchmark_egress.py --revision c49128f
.venv/Scripts/python.exe -B backend/benchmark_egress.py
.venv/Scripts/python.exe -B backend/benchmark_egress.py --storage
```

## Regression checks

Run the Python suites separately because the existing frontend suite requires a
fresh process/database configuration. No suite accesses the production database.

```powershell
$env:PYTHONPATH='backend'
.venv/Scripts/python.exe -B -m unittest discover -s backend/tests -p test_egress.py
.venv/Scripts/python.exe -B -m unittest discover -s backend/tests -p test_frontend.py
.venv/Scripts/python.exe -B -m unittest discover -s backend/tests -p test_movie_details.py
.venv/Scripts/python.exe -B -m unittest discover -s backend/tests -p test_database_driver.py
node --test backend/tests/egress_frontend.test.cjs
node --check frontend/static/js/pages/app.js
git diff --check
```

Backend regressions cover query budgets, legacy/compact chat contracts, cursors,
auth expiry/password-reset enforcement, cache invalidation/rollback, invalid
images, animation, upload failure, backup exclusivity, dry-run/apply/rollback,
profiles, winners and preview compatibility. Storage HTTP is mocked. Frontend
tests execute the actual shipped request/polling functions with controlled
network/timers: batching, request coalescing/retry, hidden/closed tabs, stale
responses, deletion snapshots, and no skipped messages after local sends.

After the approved rollout, compare Shared Pooler Egress and request counts over
similar traffic windows. Existing `db_response` logs measure API payloads, not
database wire bytes. A process-local cache still allows one cold fill per worker;
external shared caching can be added if production uses multiple workers.
