# CLAUDE.md

Operating guide for Claude Code sessions here. Rules and a map, not history:
`docs/decisions.md` (append-only, dated) records _why_ each call was made,
`docs/dependencies.md` why each dependency exists, `docs/deployment.md` how
randyliang.net stays up, `docs/architecture.md` the whole in two diagrams
and why it's shaped that way, and `CHANGELOG.md` the milestones. Grep
`docs/decisions.md` for a topic before re-litigating it.

## What this is

A personal, long-term archive at randyliang.net — closer to a photobook or a
museum archive than a portfolio. No engagement mechanics, no feeds, no chrome
that doesn't help someone browse. `/` is the front page.

Four **collections** (`site/src/collections.ts`, listed on the front page),
each bringing only the machinery its own content needs — the asymmetry is the
design; don't hoist one collection's shape onto another, and don't add a
shared `src/lib/`:

| Collection  | Route         | Content                                                                     | Code                    |
| ----------- | ------------- | --------------------------------------------------------------------------- | ----------------------- |
| Photography | `/exposures/` | `originals/` → pipeline → `generated/albums/*.json`                         | `site/src/photography/` |
| Recipes     | `/dishes/`    | `recipes/*.yaml`, hand-written, read off disk                               | `site/src/recipes/`     |
| Music       | `/tunes/`     | `music/tracks.yaml`, hand-written                                           | `site/src/music/`       |
| Films       | `/pictures/`  | `films/published.json` + `films/tmdb.json`, written by `pnpm films:publish` | `site/src/films/`       |

Not a collection: the **family chat** at `/family/` (`tools/serve/src/family/`,
`docs/family.md`) — accounts, SQLite in `private/family/`, live over SSE,
served by `tools/serve` alone; the Astro build knows nothing of it. The same
code runs **Disc** at `/disc/` (`private/disc/`, `pnpm disc`), a separate
chat with its own accounts that never links to Family (`family/chats.ts`).
Also not a collection: the **quiz** at `/trivia/` (`tools/serve/src/quiz/`,
`docs/quiz.md`) — an original TV-style quiz: host console, phones as
buzzers over WebSocket (`/trivia/ws`, the `ws` package), a TV display, an
editor, SQLite in `private/quiz/`. Server-authoritative engine in
`quiz/engine/` (no I/O); never recreate a specific show's name, look,
music or episodes there (docs/decisions.md, 2026-11-28).
Side projects like the quiz are listed at **Concourse**, **`/concourse/`** (`site/src/concourse.ts`,
hand-written; last in the masthead, after the collections): apps and ideas
too small to be collections. Adding one is an entry there, nothing else.

Adding a collection: one entry in `collections.ts`, its own `src/pages/<slug>/`,
and (if needed) its own `src/<slug>/`. `Base.astro` stays collection-agnostic,
with one deliberate exception: Concourse, appended after the collections.

**`/private`** is the owner's hub. Every private tool is one entry in `TOOLS`
(`tools/serve/src/hub.ts`), which makes the hub, the bar on every private
page and the sign-in's allowlist. New owner tools go there, behind the same
session (`docs/private.md`).

**Films come in privately** (`tools/serve/src/cinema/`, `docs/cinema.md`):
`/private/letterboxd` takes Letterboxd's export ZIP as downloaded, imports
it in one step and keeps it in SQLite in `private/cinema/`; `/private/watchlist` sorts
the watchlist (Next, at most five; Soon; Someday) and holds private notes.
Under it, the taste profile and recommendations: written by Claude Code with
the `films-taste` skill, never by the server, which calls no model.
`pnpm films:publish` writes only the public films to `films/published.json`.
Great (heart and five stars) is Pictures, Good (heart alone) is Would
Rewatch. Bad films and Someday never leave the database: not in the repo, a
page, a count or a log. Nothing is public until the next deploy.

Also not a collection: the **Film Lab** at `/private/lab/` (`tools/serve/src/lab/`,
`docs/lab.md`): one Claude request per roll reads every frame's 1200px JPEG
and returns Lightroom recommendations, sync groups and a priority queue.
Behind the `/private` session (checked in `server.ts`), SQLite in
`private/lab/`, settings in `lab/config.yaml` and `lab/instructions.md`.
Only the production process analyzes; nothing runs a paid call unless the
owner queues it from the page. **Rank this roll** (`lab/ranking.ts`) is a
second, text-only call over a stored analysis: the AI's ranks, its note on
preferences and the owner's own placements are stored apart. **Upload** takes a roll (a ZIP or the scans)
from a phone into `originals/<roll>/` and ingests it (`lab/uploads.ts`,
`lab/zip.ts`, then `import-roll` in tools/pipeline), with no AI call. A
roll's page edits its film stock and notes in `rolls.yaml`
(`lab/roll-details.ts`).

## Photography: architecture

```
originals/<batch>/[<roll>/]*.tif|jpg|png|webp   git-ignored, immutable, never uploaded
   │  pnpm ingest   (offline, deterministic)
   ▼
generated/albums/<batch>.json    committed manifest — the pipeline↔site contract
generated/derivatives/p/<hash>/  git-ignored, rebuildable encoded images
albums/<batch>/photos.yaml       hand-edited: alt, caption, tags, rating,
                                 published, featuredOrder, rotate
albums/home.yaml                 the front page's photograph
albums/<batch>/rolls.yaml        hand-edited: filmStock, notes
albums/<batch>/album.md          only `cover:` is read
   │
   ▼
site/ (Astro, static)   reads manifests + albums/, builds HTML only
tools/serve/            production server: site/release/ (written only by `pnpm deploy`) + /p/ straight from
                        generated/derivatives/ + password-gated /private
```

- **`/p/` images are never copied into the site.** `tools/serve` serves them
  from `generated/derivatives/`; `astro dev` does the same through a small
  middleware in `site/astro.config.mjs`, and `pnpm preview` runs tools/serve
  itself on the build (`astro preview` drops Vite plugins, so it can't serve
  `/p/` — don't measure photo pages with it). So `pnpm build` never touches
  gigabytes of images. (`pnpm run publish` uploads to R2 instead, if
  `imageBaseUrl` in `site/src/photography/config.ts` is ever pointed there.)
- **Archive model.** The site merges every manifest into one flat `Archive`
  (`site/src/photography/archive.ts`); every page is a query over it. A
  _batch_ (top-level `originals/` dir) is pipeline provenance only, with no
  public meaning. A _trip is a tag_ — `/exposures/<tag>/` is `viewForTag`,
  identical code for trips, places, subjects. Never reintroduce a structural
  "trip"/"album" type that owns photographs.
- **Liking, assessing and publishing are three things.** `rating: 1|2|3` in
  photos.yaml (the editor's hearts) is how much the owner likes a photo. The
  Film Lab's "standout" is the AI's opinion and stays in `private/lab/`. Only
  `published: true` in photos.yaml puts a photo on the site; `false` is
  "looked at, not for now", absent is undecided. Only the owner sets it, in
  the Film Lab's **Selection** (`lab/selection.ts`) or the editor. Never
  derive it from a heart or a standout. `loadArchive()` returns only
  published photos: every page, count, link preview and the sitemap see that
  subset. `loadFullArchive()` is for `/exposures/archives/` and the old roll
  addresses (`[roll].astro`).
- **The rating weights every shuffle**: 1.5×/2×/3× against unrated 1×
  (`weightOf` in archive.ts → `data-w` on each tile → Efraimidis–Spirakis in
  `grid-layout.js`, `shuffle-grid.ts`, `exhibition-model.ts`). Favored,
  never guaranteed; the rating itself is never rendered.
- Non-tag queries: film stock (`rolls.yaml` → `/exposures/film/<stock>/`),
  Selected Work (`published`/`featuredOrder` → `selectedWork()`, the
  `/exposures/` front page), and cover (`album.md`).
- **Every photo page opens in a random order** on each visit and on every
  refresh; coming back to it (Back, or a link) finds the arrangement it
  left, cached (`grid-layout.js`) — tag,
  Archives, Saved, Share (`shuffle-on-load.ts`) and Selected Work
  (`selected-view.ts`, plus its Shuffle button). The server renders
  archival/editorial order, which is what a no-JS visitor gets.
- **Order**: photographs given a `featuredOrder` in the editor lead
  `/exposures/`, in that order, through Shuffle; every one is the same size.
- **Front page**: `/` is a name, the collections and one photograph, named
  by `albums/home.yaml` (chosen in Selection; published photos only), else
  the first of Selected Work.
- **Presentation order never disturbs archival order.** `(roll, frame)` is
  chronological; `featuredOrder` and shuffle are read on top.
- **Rolls**: any directory directly containing images, at any depth. A
  photo's manifest `file` is relative to its batch (`0827/001.tif`). A roll has
  no page: it is a 35mm strip, in frame order, on its stock's page
  (`/exposures/film/<stock>/#<batch>`, `FilmStrip.astro`). Its title is its
  place and date if labeled in its notes, else its number (`roll-label.ts`),
  never the lab's folder name. Old `/exposures/<batch>/` links go there.
- **Identity**: `sourceId` = SHA-256 of the original's bytes. A `photos.yaml`
  entry follows its content across a move (matched by `sourceId`, then path).
  Matching is per batch — splitting a batch loses its history.
- **Rotation**: `rotate: 90|180|270` (clockwise) in `photos.yaml`, set from
  the editor. Baked into derivatives at ingest; part of each derivative's
  encode spec (only when non-zero), so only rotated photos re-encode.
- **Gallery**: every photo grid — tag and Selected Work pages, and Saved/
  Share's contact sheets — is one `.grid`, a plain CSS grid with no JS; `grid-layout.js` (inlined before first paint by `GridLayout.astro`) then
  places each figure in the shortest column (positions only, never DOM
  order — the lightbox, tab order, and Selected Work's filter/shuffle depend
  on DOM order). Column count lives in `--grid-columns` in `base.css`.
- **Saved & Share**: Saved is a list of ids in localStorage (`saved.ts`);
  `syncSavedUI` keeps every save control on the page in step (grid marks
  from `grid-save.ts`, the lightbox's Save / `S`, the Saved link's count, `SavedLink.astro`). The Saved
  page (`saved-view.ts`) has browse / select / confirm-clear modes; sharing
  encodes the chosen ids into `/exposures/share/?p=` (`share-code.ts`) and
  shows the link in a panel — it never modifies Saved. The link _is_ the
  data: no server state, permanent. `?p=` carries each id's 4-byte prefix
  (~5 chars per photo; a test fails the build if two photos ever share one);
  older `?s=` links carry full ids and still work. Ids since taken
  off the site are skipped and counted on the recipient's page.
- **Exhibition**, shown to visitors as **Gallery** (`/exposures/gallery/`;
  the old `/exposures/exhibition/` redirects; `exhibition.ts`,
  `exhibition-model.ts`): full-screen playback. The URL is the whole
  state — source (`?tag=`, `?film=`, a share code, or Selected Work) and
  settings — same model as Share. Two layers, decode-before-fade. Requires
  JavaScript; every link to it is revealed by script.
- **Lightbox** (`Lightbox.astro`, `lightbox.ts`, `zoom.ts`): progressive
  enhancement over each tile's plain `<a>` to the full-size JPEG. State in
  the URL (`#photo-<sourceId>`).

## Commands

```sh
pnpm dev                 # Astro dev server, :4321 (images served from generated/derivatives)
pnpm build / preview     # preview: the production server on the build, :4323
pnpm sync                # pnpm ingest + films:publish + films:posters: encode new/changed photos,
                         # rewrite manifests, fetch TMDB details for new films
                         # (~1s when nothing changed: originals' hashes are cached
                         # by size+mtime in generated/source-hashes.json)
pnpm run edit            # local editor, 127.0.0.1:4500: tags, alt, captions,
                         # Selected Work, city tags, rotation ([ / ]); paste a
                         # live-site photo link into the filter to jump to it.
                         # Bare `pnpm edit` is
                         # pnpm's own reserved command — always `pnpm run edit`.
pnpm doctor              # report drift, change nothing
pnpm family <command>    # family chat accounts and backups (docs/family.md):
                         # list, add, passwd, revoke, backup, restore
pnpm quiz <command>      # quiz library and records (docs/quiz.md): import, episodes,
                         # list-on/off, export, results, rooms, bench, bridge
pnpm describe            # optional: draft alt text via Claude (ANTHROPIC_API_KEY)
pnpm recipes:import      # local page, 127.0.0.1:4510: Instagram Reel → reviewed draft →
                         # recipes/<slug>.yaml (ANTHROPIC_API_KEY; yt-dlp optional) —
                         # tools/recipes/, no auth, same loopback rule as the editor
pnpm films:publish       # private/cinema → films/published.json (public films only);
                         # films:imports lists imports, films:undo <id> reverses one
pnpm films:taste         # status | work | apply | reviews: the film analysis, run by the
                         # films-taste skill (docs/cinema.md)
pnpm films:posters       # TMDB details for films not looked up yet (TMDB_READ_ACCESS_TOKEN;
                         # skipped with a warning if unset): --only, --regenerate
pnpm serve               # production server (needs PRIVATE_SITE_PASSWORD,
                         # PRIVATE_SESSION_SECRET in .env)
pnpm measure             # Lighthouse + throttled-phone lab measurements of production
                         # into status/perf.json for /system (~10 min; weekly timer)
pnpm deploy              # verify, sync, build beside the live site, prove it on :4398,
                         # switch; restarts photography-serve only if its code changed
pnpm rollback            # swap back to the previous release (no restart)
pnpm status              # services, health, releases, disk, recent errors
pnpm check               # format, lint, types, unit tests — parallel and cached, ~10 s warm
pnpm test:browser        # browser tests for what changed (smoke always); --all, --smoke,
                         # named areas, --base=<url> — docs/testing.md
pnpm verify              # pnpm check + the trial build —
                         # also the pre-push hook (.githooks/, core.hooksPath)
```

## Invariants — do not break

1. `pnpm ingest` is offline and deterministic. No network, no API key, ever.
2. Hand-written descriptions are never overwritten without an explicit force.
3. `tools/pipeline` never imports Astro, Vite, or Tailwind (ESLint-enforced),
   and has no build step (Node's native TS type-stripping).
4. The site never touches a photograph's bytes — it builds URLs from manifest
   data (`site/src/photography/image.ts`).
5. No symlinks between derivatives and anything the build reads.
6. Nothing modifies or deletes anything in `originals/`. It is git-ignored and
   never committed. The one writer is the Film Lab's roll import
   (`tools/pipeline/src/import-roll.ts`), which only adds a new top-level
   roll with a single rename, never over an existing one (docs/lab.md,
   "Uploading a roll").
7. The site works with JavaScript disabled.
8. Manifest schema changes bump `SCHEMA_VERSION` (`tools/pipeline/src/manifest.ts`,
   currently 2) with no migration — old manifests are rejected, re-ingest.
9. `pnpm run edit` and `pnpm recipes:import` bind `127.0.0.1` only — they
   write with no authentication.
10. Nothing under `site/src/` reads `private/`. Only `tools/serve` does, and
    only after `verifySessionToken` (`/private`) or a chat session
    (`/family/`, `/disc/`, `FamilyStore.resolveSession`) — every chat route,
    photo and stream resolves the session first, against that chat's own
    database. The quiz reads only `private/quiz/`: its listed library and
    practice clues for anyone, a room only through that room's role token,
    a written game only through its edit key (quiz/quiz.ts). The Film Lab
    reads only `private/lab/`, and only after `verifySessionToken`. The
    film pages read and write only `private/cinema/`, after the same check.
11. No new dependency without a `docs/dependencies.md` entry.
12. `/infra` (tools/serve/src/infra.ts) is served only to the owner's own
    tailnet devices: the connection must arrive on this machine's Tailscale
    address from a Tailscale address that tailscaled's `whois` vouches for.
    Never decide it from a header. Everyone else gets the ordinary 404.
    `/system` is public.

## Sharp edges

- `pnpm ingest` **deletes** a batch's manifest and `albums/<batch>/` (captions,
  tags) when `originals/<batch>/` is missing — including on a fresh clone,
  and regardless of `--album`. Never run it with `originals/` unmounted.
- Ingest scans a batch when it reaches it: a batch still being copied in
  (e.g. via filebrowser) can be ingested half-finished. Wait for the copy.
- `filebrowser/` (untracked, compose file) has write access to `originals/`;
  it binds the Tailscale address only. Its `database/` is git-ignored.
- `/system` (unlisted, noindex) is the read-only health page, rendered by
  `tools/serve/src/system.ts` from `status/` (git-ignored): deploy records
  (deploy.sh), watchdog checks (watchdog.sh), `pnpm measure` runs. Viewing it
  runs nothing; only allowlisted fields are shown.
- `/exposures/archive/` (tag index) and `/exposures/archives/` (every photo,
  newest batch first) are both deliberately unlinked.
- `pnpm describe`'s Claude provider has only been tested against a fake.

## Working here

- Before calling a change done: `pnpm check`, then `pnpm test:browser` (it
  picks areas by risk; see `docs/testing.md`), and the deploy gate runs both
  again. For anything touching `originals/` handling, a real `pnpm ingest` too.
  Every pipeline module has colocated `node:test` coverage (`*.test.ts`), no
  other test framework. The editor frontend (`tools/pipeline/src/editor/static/`)
  has no automated tests — check it in a browser.
- `CHANGELOG.md` is milestone-only (architectural/product shifts, 2–5
  paragraphs). `docs/decisions.md` gets a dated entry for any non-obvious call,
  including rejected alternatives. Neither is rewritten after the fact.
- Boring and explicit beats clever; duplication between collections is
  cheaper than a wrong abstraction.

## Current state (2027-01-01)

- 25 batches, ~880 photographs, 289 of them hearted and 54 published (a
  provisional selection). Nearly all have empty alt text and only an
  auto-seeded batch-name tag — retagging (`pnpm run edit`) and alt text are
  the top priorities. The four Paris batches `0827`–`0830` want one shared
  trip tag; confirm what other batches are before tagging them.
- Several new lab scans (`llfl03`–`llfl05`) arrive sideways — rotate them in
  the editor, then `pnpm sync`.
- Only some rolls have `filmStock` noted in `rolls.yaml`.
- Selected Work is a small, provisional set; it needs a real pass.
- No `tags/<slug>.md`, no per-photo `location` field until a
  specific photo or tag needs one.
