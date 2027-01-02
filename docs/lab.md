# Film Lab

A private tool at **`/private/lab/`** that reads each film roll with a
multimodal model and turns the scans into a prioritized Lightroom Classic
editing queue. It recommends; Lightroom stays the editor; nothing it does
touches an original or a derivative. Why it's shaped this way:
`docs/decisions.md`, 2027-01-01 (both entries).

## Setup

1. Put an Anthropic API key in `.env` (git-ignored, mode 600), beside the
   existing secrets:

   ```sh
   ANTHROPIC_API_KEY=sk-ant-...
   ```

   The server reads `.env` at start, so restart it afterward:
   `sudo systemctl restart photography-serve` (or the next `pnpm deploy`
   does it). Without a key the lab still opens; an analysis fails with
   "No Anthropic credentials", at no cost.

2. Open `https://randyliang.net/private/lab/` and log in with the
   `/private` password. Desktop and phone both work.

3. Install the backup timer once (`sudo bash deploy/install-units.sh`; see
   Backups below).

## Using it

- **Rolls**: every roll in `generated/albums/*.json`, with representative
  frames (the analysis's standouts first), analysis state, review
  progress, and the estimate (est.) or the measured cost (spent). The
  header shows measured spend in all, today's spend against the daily
  limit, and the active profile version. **Analyze N unanalyzed or stale
  rolls** queues them after a confirmation naming the estimated cost; an
  analysis that only used an older profile is not included.
- **A roll**: the model's read of the roll (the stock's rendering to keep,
  scan issues to correct), the roll-wide **baseline**, **sync groups**,
  any "check before syncing" warnings (a frame move that repeats an
  inherited one), then the contact sheet with filters for priority,
  category and status. Returning from a frame scrolls the sheet back to
  it. **Next unreviewed** jumps to the most urgent frame still to do.
  **Edit film stock and notes** changes the roll's entry in
  `albums/<batch>/rolls.yaml` (see Roll details below).
- **A frame**: the image beside the recommendation (side by side from
  64rem up, stacked on a phone). **AI recommendation** above the rule:
  category, priority, what the edit addresses (scan, exposure,
  composition), the edit and the assessment, similar frames and which is
  strongest, the slider table (Roll, Group, Frame and Total), tone curve,
  HSL, crop, possible defects, and **Compare with an earlier analysis**
  when there is one. **Your review** below it: status, optional feedback,
  category and priority overrides, notes, and the frame's review history.
  Once the roll is ranked, a line gives the frame's places, such as `As
scanned: 12/35 · Potential: Top 5`, and why an edit would lift it, if one
  would (see Ranking a roll).
- **Queue**: every analyzed frame across all rolls, high priority and
  standouts first, open frames by default.
- **Selection**: which photographs are public, and the front page's.
  Standouts you haven't decided on, each roll's beside what it already has
  on the site, at the same size; also what's on the site, what you've
  hearted but not published, and what you've set aside. **Publish** and
  **Not for now** write `published: true` or `false` to the photo's entry in
  `albums/<batch>/photos.yaml`; **Decide later** removes it. **Use on front
  page** writes `albums/home.yaml`. Hearts are never changed, a standout
  never publishes itself, and nothing is public until the next deploy
  (`lab/selection.ts`).
- **Profile**: the aesthetic profile, its versions, the feedback summary
  and the optional suggestion (below).

Keys on a frame: `←` `→` (or `k` `j`) previous and next within the
current filter, `n` next unreviewed, `t` `e` `s` `c` status, `a` `d`
agree or disagree with the judgment, `u` `x` advice useful or not, `+`
`−` promote or demote, `]` `[` place the frame higher or lower, `Esc` the
contact sheet. On a ranked roll's contact sheet, `1` to `4` pick the order. Pressing a feedback key
again clears it.

### Reading the slider table

The scans are rendered files, not RAW. Every value assumes the scan as
delivered, with no edits. Temp and Tint are Lightroom Classic's relative
scale for TIFF/JPEG (−100…100), not Kelvin; Exposure is in stops.

The three layers add up, each counted once: **Roll** (the baseline,
sync it across the roll), **Group** (sync across the group, on top),
**Frame** (this frame only, on top of both). **Total** is the sum, for
typing into one frame on its own; don't apply Total on top of a synced
baseline. A frame belongs to at most one group (the validator keeps the
first group that names it), so a Total never adds two group moves. Blank
means leave the slider alone, which is the default.

## Feedback and the aesthetic profile

Reviewing never calls the API. Everything on a frame is saved to
`reviews` (the current state) and, for each real change, one row in the
append-only `review_events`, in the same transaction. Each event records
the field, old and new value, when, the analysis (id and version) that
was current for the frame, and the active profile version. Notes and the
reason field autosave while you type but join the history only when the
field loses focus or you move on, so keystrokes aren't events.

Feedback is optional and split by kind:

- **Judgment** agree or disagree: the AI's aesthetic call on the picture.
- **Edit advice** useful or not: its technical recommendations.
- **Promote / Demote**, and the category override.
- **Why** (optional text): the reason, when you disagree.

Nothing is inferred from silence. A skipped or unreviewed frame counts as
nothing; "Edited" doesn't mean every recommendation was followed.

The **profile** (the Profile page) is a short, versioned note of learned
preferences, kept separate from the brief in `lab/instructions.md`. It is
edited by hand, for free. The page shows a feedback summary computed
locally (agreement by AI category and stock, advice usefulness by cause
and stock, category changes, promotions, your reasons, and how many
changes since the current version). Saving makes a new version; every
version is kept and any can be made current again (a rollback is itself a
new version). Its length is capped at `profile.maxTokens`.

Each analysis records the profile version it used, and the profile's text
is part of its input hash. After a profile change, analyses show **Older
profile**: still valid, never re-run by themselves, and not counted as
unprocessed. **Stale** means something else changed (the roll, brief,
model, effort or schema) and the analysis no longer describes the inputs.

**Suggest an update** is optional: one text-only request to
`profile.suggestModel` (Sonnet 5.5 by default) with the current profile,
the brief, the summary counts and up to 30 written reasons, newest since
the last version first. No photographs, no analyses. It only proposes:
the page shows the changes with their evidence and a diff, and you
accept (optionally after editing), or reject. It is told not to treat a
single decision as a preference and not to invent any.

## Ranking a roll

**Rank this roll**, above the contact sheet, compares a roll's frames in
one text-only request. It reads the stored analysis (assessments, similar
frames, groups, recommended moves), the brief, the profile and your
explicit feedback. No photographs are sent, so it works on any roll already
analyzed, without analyzing it again. Private notes are never sent.

- **As scanned** is the photograph on its merits, such as `12/35`. Frames
  too close to call are tied, as in `12–15/35`.
- **Potential** is where it could stand after the recommended edits, as a
  band (`Top 5`), because it is an estimate.
- **Editing opportunity** lists the frames an edit would clearly raise, by
  at least a tenth of the roll, with what holds each back, which moves
  help, and what editing can't change. It is often short, and can be empty.

The contact sheet sorts by any of the three or by frame, and the arrows on
a frame follow that order. Sorting happens in the browser.

The model answers with tie groups, best first, plus the frames an edit
would lift and the better frame each would then equal. Ranks are counted
in `ranking.ts`. The potential order is the as-scanned order with those
lifts applied, and a lift is dropped if the analysis recommends no edit for
the frame. So a strong frame that needs nothing keeps its place in both.

**Your own view stays separate.** The AI's places never change with your
feedback. Where your stated preferences point another way, the AI says so
beside the frame, and the sort moves it by a tenth of the roll. You can
place a frame yourself (Top, Upper, Middle or Lower, as scanned or once
edited): that is saved with your review and its history, and it decides
where the frame sorts.

Nothing is ranked by itself. **Rank again** appears when the analysis, the
brief, the profile or your feedback on that roll has changed; otherwise the
server refuses a second call. Every ranking is kept, and a frame shows its
original places beside the latest. A failed ranking is never retried by
itself, and one cut off by a restart is marked as unknown, not sent again.

## Uploading a roll

**Upload** in the lab's header takes a roll straight from a phone or a
desktop into `originals/`, with no SSH, filebrowser or Git involved.

On an iPhone: in Files, touch and hold the roll's folder, then choose
**Compress**. In Safari, open the lab, tap **Upload**, then **Choose a ZIP
or scans**, and pick the ZIP. You can also pick the scans themselves;
loose scans picked together become one roll. On a desktop, drop files on
the box instead. The roll name comes from the file name (`Roll 12.zip`
becomes `roll-12`). Film stock, camera, location and date are optional:
film stock goes to the roll's `rolls.yaml` `filmStock`, and the rest goes
to its `notes` (which analysis reads as context).

What happens:

1. **Uploading.** The file goes up in 8 MB pieces, three at a time (well
   under Cloudflare's 100 MB request limit). Each piece carries its
   SHA-256 and is recorded only once it's on disk and matches. A dropped
   connection retries the same piece with growing pauses. Keep the page
   open until this step finishes; the screen is kept awake where Safari
   allows it. **If Safari closes or reloads the page**, open the lab
   again and choose the same file: the upload is found by its name, size
   and date, and only the missing pieces are sent. The server restarting
   doesn't lose pieces either.
2. **Received.** From here the server works on its own, and the page can
   be closed. It **unpacks** into `private/lab-uploads/<id>/staging/`:
   it reads the ZIP's own index (ZIP64 included), drops `__MACOSX`,
   `.DS_Store`, `._*` and other hidden files, and never extracts links.
   A folder zipped whole loses its wrapper folder, so `Roll 12/A/001.tif`
   becomes `roll-12/A/001.tif`; folders inside it become rolls, as
   always. It keeps only TIFF, JPEG, PNG and WebP files that really are
   images (checked by their first bytes, not their names), and skips any
   photograph already in the archive (matched by the same SHA-256 ingest
   uses) or repeated within the upload.
3. **Checking and previews.** The server runs
   `tools/pipeline/src/cli.ts import-roll` as
   a low-priority child process, with no secrets in its environment. It
   decodes every scan with sharp, then moves the whole staged folder to
   `originals/<roll>/` in one rename (never over an existing folder), and
   runs an ordinary ingest of that batch alone. The ingest makes the
   previews and `generated/albums/<roll>.json`, and `albums/<roll>/` gets
   the film stock. If the ingest fails, the folder is moved back out and
   the new manifest and album files are deleted, so a failed import never
   leaves a half-published roll. If the server is stopped mid-import, it
   carries on after the restart.
4. **Done.** The page links to the new roll. Nothing is analyzed until
   you press Analyze.

Originals are written byte for byte as uploaded (metadata included), mode
0640, and never recompressed or renamed. The upload's pieces are deleted
once the roll is in. A failed import keeps them so **Retry** (optionally
under a new name) doesn't need a second upload. Uploads left unfinished,
failed or canceled are deleted after `uploads.keepHours` (72 by default).
Choosing a ZIP that was already imported says so and uploads nothing. A
name already taken (in `originals/`, in the manifests, or by another
upload) is refused, with a free alternative suggested.

**Formats.** The pipeline reads TIFF, JPEG, PNG and WebP. HEIC, BMP and
raw files inside a ZIP are listed as skipped, not imported, because the
prebuilt sharp can't decode HEIC (`tools/pipeline/src/sources.ts`) or BMP.
Export those to TIFF or JPEG first.

**New rolls and the site.** An imported roll is unpublished, so it appears on
no public page except `/exposures/archives/` (unlinked, every photograph),
and only after the next `pnpm deploy`. Its previews are reachable at
`/p/` by their unguessable keys straight away, like every other
derivative. The new `generated/albums/<roll>.json` and `albums/<roll>/`
are ordinary uncommitted files; commit them when convenient, as after any
ingest. A deploy doesn't need them committed.

**One ingest at a time.** `pnpm ingest`, `pnpm sync`, `pnpm deploy`'s
sync and an import all take `generated/ingest.lock`. A second one waits
for the first (up to an hour), so a deploy started during an import
simply runs after it. A lock left by a process that died is taken over.

## Roll details

**Edit film stock and notes**, on a roll's page, writes to that roll's entry
in `albums/<batch>/rolls.yaml` and nothing else: comments, order and other
rolls stay as they are.

- **Film stock** is a list: the stocks already on a roll, plus
  `uploads.filmStocks` in `lab/config.yaml`. A new stock needs its printed
  name in `site/src/photography/film-stocks.ts` first (a deploy fails
  without it), then its slug in `filmStocks`.
- **Notes** are one line of up to 1,000 characters. The site doesn't show
  them, but the file is committed, and the GitHub repository is public.
- If the file changed since you opened the form (edited by hand, or from
  another tab), the save is refused rather than overwriting it.
- Analysis reads both, so changing either marks an existing analysis
  **Stale**. Nothing re-runs by itself.
- The site shows the new film stock after the next `pnpm deploy`. The change
  is an ordinary uncommitted file; commit it when convenient.

Only the production process saves; the deploy's candidate and `pnpm preview`
answer 503.

## Configuration

Both files are committed and read at the start of every analysis, so an
edit needs no restart.

- `lab/config.yaml`: `model`, `effort` (low…max; Opus 5.5 defaults to
  medium on the API, so it is always sent), `concurrency`, `maxAttempts`,
  `maxFramesPerRoll`, `limits` (`perRollUsd`, `dailyUsd`), `profile`
  (`suggestModel`, `maxTokens`), `ranking` (`effort`, and `model`, the same
  as the analysis unless set), `backups.keep`, `uploads` (`maxUploadGb`
  30, `maxExtractedGb` 60, `maxFiles` 2000, `minFreeGb` 20, `chunkMb` 8,
  `keepHours` 72, `encodeConcurrency` 8, `filmStocks`: extra stocks the
  upload form offers), and `prices` per model.
- `lab/instructions.md`: the aesthetic brief, appended to the fixed rules
  in `tools/serve/src/lab/claude.ts`, where it takes precedence on taste.

Changing the schema or the fixed prompt means bumping `ANALYSIS_VERSION`
in `lab/schema.ts` (now 2), which marks every analysis stale. Old
analyses are never rewritten; `readStoredResult` reads each version.

## Cost

What each workflow calls:

| Workflow                             | API calls                               | Typical cost |
| ------------------------------------ | --------------------------------------- | ------------ |
| Browsing, reviewing, feedback, notes | none                                    | $0           |
| Editing or rolling back the profile  | none                                    | $0           |
| Analyze one roll (27–42 frames)      | one request (plus retries if transient) | ~$0.55–0.85  |
| Analyze all 17 rolls (598 frames)    | 17 requests                             | ~$12         |
| Re-analyze an unchanged roll         | none, unless forced                     | $0           |
| Rank a roll, or rank it again        | one text-only request                   | ~$0.15–0.20  |
| Suggest a profile update             | one text-only request (Sonnet 5.5)      | ~$0.04       |

Per roll: each 1200px JPEG is ⌈w/28⌉×⌈h/28⌉ ≈ 1,250 input tokens
(Anthropic's vision docs, checked 2027-01-01), so ~45k for the images,
plus ~3k for the rules, brief and profile. The answer and the model's
thinking are billed as output; the estimate assumes 700 output tokens a
frame until real calls exist, then uses the measured average. At Opus 5.5
($4 / $20 per million) output is about two-thirds of the cost. These are
estimates until the first paid test.

Choices behind those numbers:

- **One request per roll**, no per-frame calls and no separate calls for
  summaries or defects: the one answer covers all of it, and totals, queue
  order, filters and statistics are computed locally. Ranking is its own
  text-only request, so it can be skipped, and repeated without paying for
  the images again.
- **1200px JPEGs**, the pipeline's existing derivative, sent as-is. The
  next size up (2560px) costs about 3.8× the input tokens per image. 1200
  was kept: there's no evidence yet that it loses anything that matters
  for these recommendations, and defects are reported with low
  confidence precisely because of the preview size.
- **Compact answer**: slider moves listed only when they move, one
  sentence each for assessment and edit, no repeated roll advice.
- **Prompt caching** only on the system prompt (identical across rolls;
  a bulk run reads it at 0.05×). Images differ per roll and aren't
  cached: a 1.25× write premium on every first call would only pay off on
  a retry within five minutes.
- **Not used**: the Message Batches API (half price, but results within
  hours and a polling loop; a decision for later), smaller models for
  analysis, embeddings.

**Safeguards.** Each roll is estimated before it is queued and again
before it is sent, retries included. It is refused if the estimate is
above `limits.perRollUsd`, or if today's spend (measured calls, plus
calls in flight or of unknown outcome at their estimates, plus the queue)
would pass `limits.dailyUsd`; a refused roll is not retried by itself. A
model without a price can't be estimated, so it is refused. Costs on the
page say **est.** or **spent**: spent is the usage the API reported,
priced from `prices`. A call whose outcome isn't known (the server
stopped mid-call, a dropped connection) is counted at its estimate. The
SDK's own retries are turned off; the runner retries only transient
errors (rate limit, overload, connection, an answer that fails
validation), with back-off (30 s, 60 s…). Bad credentials, an unknown
model, a bad request, a refusal or a truncated answer fail at once. If a
paid answer arrives but can't be saved, it is written to
`private/lab/unsaved/` and the job fails without a retry.

## Backups

Reviews, feedback history and profile versions are the owner's own work;
analyses can be regenerated for money. So:

- **Daily**: `photography-lab-backup.timer` (03:30) runs `pnpm lab backup`:
  SQLite's `VACUUM INTO` writes a consistent snapshot to
  `private/lab-backups/lab-YYYYMMDD-HHMMSS.db` while the server runs,
  verifies it (integrity check, row counts), and keeps the newest
  `backups.keep` (30). The service has no network access.
- **Before every migration**: an existing database is copied to
  `private/lab-backups/pre-migration-v<N>-<time>.db` first; these are
  never pruned.
- `private/lab-backups/` is git-ignored, and nothing serves it (the
  server only serves `site/release/`, `/p/` derivatives and routes).

```sh
pnpm lab backup            # take one now
pnpm lab list              # newest first
pnpm lab verify [<file>]   # integrity and row counts (default: newest)
sudo systemctl stop photography-serve
pnpm lab restore <file>    # sets the current lab.db aside, restores, migrates
sudo systemctl start photography-serve
```

Restore refuses while the server answers on :4322, refuses a damaged
backup, and renames the current database to `lab.replaced-<time>.db`
rather than deleting it.

**Off the machine.** Everything above lives on the same NVMe as the
server. Copy `private/lab-backups/` elsewhere on a schedule, e.g.
`rsync -a private/lab-backups/ nas:/backups/film-lab/` from a user timer
once the NAS exists, or any encrypted remote (`rclone copy`). The
database holds notes and preferences, no credentials and no images.

## How it works

```
generated/albums/*.json ─┐  frames, derivative keys
albums/<batch>/*.yaml ───┤  film stock, notes, rating, published
lab/config.yaml, .md ────┤
                         ▼
        tools/serve/src/lab/   (inside photography-serve, :4322)
          library.ts   rolls, numeric frame order, input hashes
          runner.ts    queue worker: limits, retries, resume
          claude.ts    one streamed request per roll; the suggestion call
          schema.ts    output schema, validation, totals
          ranking.ts   the ranking request, its checks, places and sort keys
          profile.ts   feedback summary, suggestion prompt
          store.ts     private/lab/lab.db (SQLite), migrations
          backup.ts    VACUUM INTO, verify, restore (cli.ts: pnpm lab)
          roll-details.ts  film stock and notes, into rolls.yaml
          lab.ts       /private/lab/ page + JSON API
                         ▲
generated/derivatives/p/<id>/1200-*.jpg  read and sent as-is
```

- **Queue.** One job per roll (`jobs` table); a roll already queued or
  running can't be queued again, and a job is claimed atomically, so the
  same input is never sent twice at once. A restart or deploy aborts the
  call in flight and leaves its job `running`; the next process marks
  that call unknown and puts the job back in the queue. Only the
  production process runs the worker (not the deploy's `--dist=`
  candidate, not `pnpm preview`).
- **Validation.** Structured outputs aren't strictly enforced on Claude
  5.5 models, so `validateRollAnalysis` checks every answer: each frame
  exactly once, enums matched case-insensitively, sliders clamped to
  Lightroom Classic's ranges and rounded as the sliders show them, a
  frame in at most one sync group, color moves stripped from a
  monochrome roll, text capped. The schema has no union types (5.5 models
  limit them). A failed answer keeps the previous analysis. The page
  escapes every model string it renders.
- **Storage.** `private/lab/lab.db` (git-ignored, schema version 4):
  `analyses` and `rankings` (append-only, every result with its profile
  version),
  `jobs`, `calls` (pending, ok, failed or unknown, with usage, cost and
  estimate), `reviews` (current state, keyed by sourceId, the original's
  hash), `review_events` (append-only), `profile_versions` (append-only),
  `profile_proposals`.

## Security

- Every path under `/private/lab` is checked for the `/private` session in
  `server.ts` before the lab module sees it: without one, the home page is
  the password gate and everything else (API, scripts) is `401`. Because
  the check is in the process that serves the data, it holds however the
  request arrives: through the tunnel, over the LAN or tailnet to :4322,
  or on loopback. Logins share `/private`'s rate limiter. The session is
  an HMAC-signed expiry in a `HttpOnly`, `Secure`, `SameSite=Lax` cookie
  scoped to `/private`.
- Writes take `application/json` only, refuse `Sec-Fetch-Site:
cross-site`, and refuse an `Origin` that isn't this host. The static
  route serves two named files only; every other path parameter is a
  fixed pattern (16 hex digits, a number) or a key looked up in memory,
  never a file path.
- The API key stays in `.env` and the server process; the browser never
  sees it or talks to the API. Error messages are stripped of anything
  shaped like a key before they are stored, logged or shown.
- Roll notes, film stock, the brief, the profile and feedback reasons are
  quoted into prompts as data, with tag characters removed; the prompt
  says they can't change the answer's format.
- Uploads: every upload route is under `/private/lab/api/`, so behind the
  same session check. Upload pieces must be `application/octet-stream`
  (which a cross-site form can't send without a preflight) and pass the
  same Origin checks as JSON writes. Pieces and staging live in
  `private/lab-uploads/` (mode 0700, git-ignored, served by no route);
  file names come only from the ZIP's index and must be plain relative
  paths (no `..`, no absolute or drive paths, no control characters),
  and each write is also checked to land inside staging. Files are
  created exclusively (never over an existing file), mode 0640, never
  executable; links are never extracted; encrypted entries and unknown
  compression are refused. Each entry's size is enforced while it
  inflates and its CRC checked, so a zip bomb stops at its stated size,
  and the total, the file count and free disk space are checked before
  unpacking. Only the production process takes uploads; the deploy's
  candidate answers 503.
- Images come from the existing `/p/` route, which serves derivatives by
  unguessable content keys, published or not. That predates the lab, and
  `/exposures/archives/` already lists every photo, so the lab exposes no
  photograph that wasn't already reachable.

**Cloudflare Access (optional second layer).** In Zero Trust → Access →
Applications, add a self-hosted application for `randyliang.net` with
path `private/lab`, and a policy allowing your email. Browsers then pass
Cloudflare's login before the password gate. It's belt and braces, not the
gate itself: requests that don't come through Cloudflare skip it, which
is why the session check above is what actually guards the lab.

## Tests

`node --test 'tools/serve/src/lab/*.test.ts'` (part of `pnpm check`),
against a fake provider: the auth gate on every route, the database never
served, content-hash skipping, duplicate and concurrent jobs, staleness
versus older profile, historical analyses kept, retries, permanent
errors, unknown billing, a paid answer that can't be saved, per-roll and
daily limits (at queueing and at dispatch), review events (one per real
change, none for autosaves or unchanged values), the feedback summary,
profile versions, rollback, the suggestion (text only, proposal only),
zero API calls for reviewing and profile editing, backups, restore and
migration. Uploads (`uploads.test.ts`, `zip.test.ts`,
`tools/pipeline/src/import-roll.test.ts`): ZIP64, nested folders, junk and
links dropped, duplicates with the archive and within an upload, resume
after a drop, a damaged or oversized piece refused, ZIP Slip, a zip
bomb, a bad CRC, a truncated archive, a taken name, a failed import
rolled back and retried, cancel, expiry, restart mid-unpack, and the
deploy candidate refusing. None make an AI call. The page script (`lab/static/lab.js`) has no automated tests:
check it in a browser. Real analysis quality is untested until a paid
run.
