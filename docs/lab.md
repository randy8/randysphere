# Film Lab

A private tool at **`/private/lab/`** that reads each film roll with a
multimodal model and turns the scans into a prioritised Lightroom editing
queue. It recommends; Lightroom stays the editor; nothing it does touches
an original or a derivative. Why it's shaped this way: `docs/decisions.md`,
2027-01-01.

## Setup

1. Put an Anthropic API key in `.env` (git-ignored, mode 600), beside the
   existing secrets:

   ```sh
   ANTHROPIC_API_KEY=sk-ant-...
   ```

   The server reads `.env` at start, so restart it afterwards:
   `sudo systemctl restart photography-serve` (or the next `pnpm deploy`
   does it). Without a key the lab still opens; an analysis fails with
   "No Anthropic credentials".

2. Open `https://randyliang.net/private/lab/` and log in with the
   `/private` password. Desktop and phone both work.

## Using it

- **Rolls**: every roll in `generated/albums/*.json`, with four
  representative frames (the analysis's standouts first), analysis state,
  review progress, and an estimate or the recorded cost. **Analyse N
  unprocessed rolls** queues every roll with no analysis, after a
  confirmation naming the estimated cost.
- **A roll**: the model's read of the roll (what is the stock's character
  and should be kept, what is a scan problem), a roll-wide **baseline**,
  **sync groups** (frames to select together in Lightroom and sync one
  edit across), then the contact sheet with filters for priority, category
  and status. Re-analyse is here, always with a cost confirmation.
- **A frame**: the image beside the recommendation (side by side from
  64rem up, stacked on a phone). The slider table shows Roll, Group and
  Frame columns (sync the first two, add the third) and a **Total** to
  type for the frame alone. Then tone curve, HSL, crop and straighten,
  possible defects with confidence, and the assessment. Set status (To
  do, Edited, Skipped, Completed), override the category or priority, and
  keep notes (saved as you type). Keys: `←` `→` (or `k` `j`), `t` `e` `s`
  `c` for status, `Esc` for the contact sheet.
- **Queue**: every analysed frame across all rolls, high priority and
  standouts first, open frames by default.

Categories: keep as scanned, batch correction, individual edit, low
priority, standout. Slider values are starting points. Temp and Tint are
Lightroom's relative scale for scanned files (−100…100), not Kelvin.

## Configuration

Both files are committed and read at the start of every analysis, so an
edit needs no restart.

- `lab/config.yaml`: `model` (any Claude model with vision and structured
  outputs), `effort` (low…max), `concurrency`, `maxAttempts`,
  `maxFramesPerRoll`, and `prices` per model for estimates and recorded
  cost. `provider` is `anthropic`, the only one implemented.
- `lab/instructions.md`: the aesthetic brief, appended to the fixed rules
  in `tools/serve/src/lab/claude.ts`, where it takes precedence.

Changing the model, effort, instructions, a roll's `filmStock` or
`notes`, a rotation, or the frames in a roll changes that roll's input
hash: its analysis shows **Stale**, and nothing re-runs until you ask.
Changing the schema or the fixed prompt means bumping `ANALYSIS_VERSION`
in `lab/schema.ts`, which marks every analysis stale.

## Cost

One request per roll: 27–42 JPEGs at 1200px, about 1,300 input tokens
each, so ~50k input tokens a roll, plus the answer and the model's
thinking. The estimate before any call assumes 700 output tokens a frame;
after the first real calls it uses what the model actually averaged. At
Opus 5.5 ($4/$20 per million) and effort high the estimate is about
$0.55–0.85 a roll and about $12 for all 17 rolls. Every call's tokens and
cost are recorded (Rolls shows the total), failed calls included.

## How it works

```
generated/albums/*.json ─┐  frames, derivative keys
albums/<batch>/*.yaml ───┤  film stock, notes, rating
lab/config.yaml, .md ────┤
                         ▼
        tools/serve/src/lab/   (inside photography-serve, :4322)
          library.ts   rolls, numeric frame order, input hash
          runner.ts    queue worker: concurrency, retries, resume
          claude.ts    one streamed request per roll
          schema.ts    output schema + validation, clamping
          store.ts     private/lab/lab.db (SQLite)
          lab.ts       /private/lab/ page + JSON API
                         ▲
generated/derivatives/p/<id>/1200-*.jpg  read and sent as-is
```

- **Queue.** Jobs live in the `jobs` table. A restart or deploy aborts the
  call in flight and leaves its job `running`; the next process puts it
  back in the queue. Only the production process runs the worker (not the
  deploy's `--dist=` candidate, not `pnpm preview`).
- **Retries.** The SDK retries rate limits and 5xx twice within a call.
  Beyond that, a failed attempt (connection, `max_tokens`, invalid JSON,
  an answer that fails validation) is retried with back-off (30 s, 60 s…)
  up to `maxAttempts`. A refused request, a rejected key or an empty
  credit balance fails at once with the reason on the roll's page.
- **Validation.** The API enforces the JSON schema; `validateRollAnalysis`
  also checks that every frame sent came back exactly once, and clamps
  sliders into Lightroom's ranges. A failed answer keeps the previous
  analysis.
- **Storage.** `private/lab/lab.db` (git-ignored): `analyses` (every
  result, newest wins), `jobs`, `calls` (usage and cost), `reviews`
  (keyed by sourceId, so status and notes survive re-analysis, moves and
  re-ingests). Analyses can be rebuilt for money; reviews can't, so the
  database belongs in the backups when those exist.

## Security

- Every path under `/private/lab` is checked for the `/private` session in
  `server.ts` before the lab module sees it: without one, the home page is
  the password gate and everything else (API, scripts) is `401`. Because
  the check is in the process that serves the data, it holds however the
  request arrives: through the tunnel, over the LAN or tailnet to :4322,
  or on loopback. Logins share `/private`'s rate limiter.
- Writes take `application/json` only and refuse `Sec-Fetch-Site:
cross-site`; the cookie is `SameSite=Lax`, `HttpOnly`, `Secure`.
- The API key stays in `.env` and the server process; the browser never
  sees it or talks to the API.
- Images come from the existing `/p/` route, which serves derivatives by
  unguessable content keys, rated or not. That predates the lab, and
  `/exposures/archives/` already lists every photo, so the lab exposes no
  photograph that wasn't already reachable.

**Cloudflare Access (optional second layer).** In Zero Trust → Access →
Applications, add a self-hosted application for `randyliang.net` with
path `private/lab`, and a policy allowing your email. Browsers then pass
Cloudflare's login before the password gate. It's belt and braces, not the
gate itself: requests that don't come through Cloudflare skip it, which
is why the session check above is what actually guards the lab.

## Adding a provider

Implement `AnalysisProvider` (`lab/provider.ts`) in one file, return the
parsed JSON, the model that answered and its usage, throw `ProviderError`
with `retryable` set, and pick it in `Lab`'s constructor from
`config.provider`. The queue, schema, storage and pages don't change.

## Tests

`node --test 'tools/serve/src/lab/*.test.ts'` (part of `pnpm check`): the
auth gate on every route, content-hash skipping, staleness, retries,
validation failures, resume after a restart, reviews, and the candidate
server refusing to analyse, all against a fake provider. The page script
(`lab/static/lab.js`) has no automated tests: check it in a browser.
