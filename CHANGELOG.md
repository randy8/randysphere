# Changelog

A development journal, not a commit log. Entries cover significant
architectural, design, and product milestones only — not refactors,
dependency bumps, formatting, or bug fixes, unless the change materially
altered what the project can do or where it's headed. Entries are appended
chronologically and are never rewritten, except to correct a factual error.

---

## 2026-07-29 — The archive becomes canonical; trips become a tag

The site stopped treating a trip as a structural thing with its own manifest
and route, and started treating it as one tag among many on a photograph.
There is now a single canonical `Archive` — every photograph from every
scanned batch merged into one flat list — and every page (a trip, eventually
a place or a subject) is a _query_ over it: filter by tag, sort by roll and
frame. `/projects/paris-2025/` still works, still shows the same 150
photographs in the same order, but it is now the output of `viewForTag(archive,
"paris-2025")` rather than a page bound to its own manifest file.

This followed directly from the roll/hierarchy work two entries back: once a
trip could hold multiple rolls, the next question was whether a roll — or a
photograph — should ever have been assumed to belong to exactly one trip in
the first place. It shouldn't. A photograph tagged `paris-2025` today might
reasonably also be tagged `street` or `film` tomorrow, and forcing that through
one owning manifest would have meant inventing a second structural concept
("collections") to hold multi-trip or multi-place cases, sitting awkwardly
next to the first. Tags avoid that split: trip, place, and subject are the
same mechanism, a photograph can carry any number of them, and nothing is
duplicated when it appears in two views — both reference the same record.

Two things this deliberately does not do yet: there is no authored metadata
per tag (`tags/<slug>.md` doesn't exist) — a view's title is its tag string
humanized, and its date is derived from EXIF, not written by a photographer.
And there is no per-photo location field. Both were real, closed decisions to
defer, not gaps that were missed: build them the first time a specific tag or
photograph actually needs one, not speculatively for all of them.

Migrating the real archive needed no schema change and no re-encode. Tags are
photographer-authored data living in `photos.yaml`, the same file `alt` and
`caption` already lived in — never the pipeline's manifest. `pnpm ingest` now
seeds a new photo's tags with its batch directory's name, and, once, backfills
that same default onto any existing `photos.yaml` entry that predates tags
entirely (no `tags` key at all). Run against `paris-2025`, that tagged all 150
existing entries `paris-2025` in a single pass with no other change to the
file — same captions, same order, same comments intact.

## 2026-07-29 — Reading View replaces the traditional lightbox

The gallery gained a continuous-scroll "browse mode": clicking a thumbnail no
longer opens a modal dialog with prev/next arrows over a dimmed backdrop.
Instead it switches the album page into a vertical stack of large images
(roughly 70–90% of the viewport tall) that the visitor scrolls through
continuously, with the grid preserved underneath and a single "back to grid"
control to return.

The point of this was less about lightboxes specifically and more about how a
photo essay is actually read: one photograph at a time, in sequence, at a size
that lets it breathe, rather than paged through behind a dimmed backdrop one
click at a time. A modal lightbox was the obvious default and was explicitly
rejected in favor of this reading-first mode.

Browse mode's position lives in the URL (`#photo-<id>`), pushed to history
only on the click that opens it — scrolling or using the keyboard replaces the
hash instead of stacking a history entry per photo. That was a deliberate
choice over pure in-memory JS state: it means the back button closes browse
mode, and a reload or a shared link reopens at the same photograph, which a
state-only toggle could not offer.

This was built as a progressive enhancement on top of the site's existing
JS-free base — every thumbnail is still a real link to its full-size JPEG, so
browse mode degrades cleanly if scripting fails or is off. That constraint
(no unnecessary JavaScript, gallery works with scripting disabled) was kept
rather than relaxed, which matters for whatever reading-experience work comes
next: it sets the expectation that new interaction layers here are additive,
not load-bearing.

---

## 2026-07-29 — The archive becomes hierarchical; rolls become first-class

The pipeline no longer assumes `originals/<album>/` is a flat folder of image
files. It now recursively scans for "rolls" — any directory that directly
contains at least one image, at any depth — so a trip organized as
`originals/paris-2025/0827/`, `0828/`, `0829/`, `0830/` (one folder per
shooting day) is read the same way a flat album always was, with nothing
hardcoded about how deep a roll sits or what its parent folders are named.

This was driven by how the archive actually got used, not a hypothetical: a
real trip is naturally organized as rolls within a trip, not one pile of
files, and the ingest pipeline needed to catch up to that reality rather than
forcing a workaround (renaming files to encode roll information, or splitting
one trip into several fake "albums"). A photo's identity in the manifest
changed from a bare filename to a path relative to the album directory, and
every photo now records which roll it came from.

Rolls also became data the manifest exposes deliberately: a top-level list of
rolls with derived metadata (frame count so far), and a new `rolls.yaml`
alongside `photos.yaml` where a photographer can add roll-level notes (film
stock, etc.) that ingest preserves the same way it already preserved
hand-written captions. The alternative — making each roll its own page/route
— was considered and set aside for now, since the trip is still the story a
visitor is consuming; a roll becoming a real URL later is a presentation
decision layered on data that already exists, not a data migration.

The manifest's schema version moved from 1 to 2 to mark this as an
incompatible shape change — every existing manifest needs a full re-ingest,
which is expected and by design, not a regression.

---

## 2026-07-29 — AI-generated descriptions become an optional ingest stage

`pnpm describe` was added as a separate command, callable independently of
`pnpm ingest`, that asks the Claude API to draft alt text and a short caption
for any photograph that doesn't have one yet. It caches what it generates
against each photo's existing content-derived id, so a repeat run doesn't pay
to re-analyze a photo it already has an answer for, and it never overwrites a
caption a person wrote by hand — only ever filling in what's currently empty.

Hand-writing accessible alt text for every photo in a growing archive doesn't
scale, but the project's foundational property is that `pnpm ingest` runs
fully offline and deterministically, with no network dependency beyond an
opt-in publish step. Folding description generation into ingest by default
would have broken that guarantee outright. Keeping it a separate, optional
stage — behind a small `DescriptionProvider` interface with exactly one method
— means ingest's offline guarantee holds unconditionally, while photographers
who want it still get a real head start on captions instead of a blank field.

The provider interface, rather than a direct call wired into the orchestration
logic, is what makes this extensible: today there's one implementation
(Claude, via the official SDK), but adding a second provider — a different
model, a local one — is implementing that interface once, not touching the
caching, manual-edit-preservation, or resumability logic at all. That logic
was written to survive interruption (a rate limit, a crashed process) without
discarding completed work, and to report a failure on one photo without
stopping the rest of the run — properties that matter more as the archive
this runs against gets larger.

---

## 2026-07-29 — A local metadata editor for batch tagging

`pnpm edit` starts a small local web app for editing the archive's tags, alt
text, and captions — built for speed at the hundreds-of-photos scale, closer
to Lightroom or Photo Mechanic than a form-based CMS. A dense,
keyboard-navigable grid supports click/shift-click/cmd-click
multi-selection; a batch bar shows which tags are on every selected photo
versus only some, and applies an add or remove across the whole selection in
one write; a tag-autocomplete input keeps new tags consistent with what's
already in use instead of accumulating near-duplicate spellings; and a
tag-maintenance view can rename or delete a tag across the entire archive at
once. Every edit writes straight back to the relevant
`albums/<slug>/photos.yaml`, immediately, with no separate "Save" step and no
draft state held only in the browser — the archive stays exactly as
file-backed and git-diffable as it already was.

This exists because hand-editing YAML sequence entries one at a time does
not scale once tagging is the primary way trips, places, and subjects get
organized (see "trips become a tag" above) — the 150-plus photos already in
the archive need real tags beyond the one auto-backfilled trip tag, and that
job needed to be fast enough to actually get done. A hosted or
database-backed tagging tool was rejected outright: the whole point of this
project is that the archive is a set of files, not a service with its own
state to keep in sync. Reusing the Astro site itself as an editing surface
was also rejected — the site is deliberately read-only and static, and
giving it a write path would undermine that boundary for a workflow that's
entirely local and pre-publish anyway.

The editor lives inside `tools/pipeline` rather than as a new top-level
tool, and its frontend is plain, unbundled JavaScript rather than a
framework — both follow directly from constraints this project already
committed to (no build step for the pipeline, no bundler anywhere; see
today's `docs/decisions.md` entry for the specifics). No new dependency was
needed for either half. Left for later: per-roll metadata editing, and
numbered quick-tag hotkey slots in the style of Photo Mechanic's keyboard
shortcuts, once ordinary batch tagging has seen enough real use to know
which tags would benefit from one.

---

## 2026-07-29 — A photo's identity survives a move, not just its path

Moving or renaming a file under `originals/` — into a different roll, or
out of one entirely — used to destroy its caption, alt text, and tags:
`photos.yaml` matched an entry to a photo purely by path, so a moved file
looked exactly like "one file deleted, one unrelated file added." Now a
photo's content (`sourceId`, already computed from its raw bytes for every
photo) is checked first, falling back to path only when content can't
disambiguate; a move is matched and reported as a move, its entry's `file`
updated in place, everything else about it left untouched.

This was a direct prerequisite for reorganizing `originals/paris-2025/` —
the 150 photos there had just been given real tags by hand (via `pnpm
edit`), and flattening the trip's roll subdirectories, as intended, would
have silently wiped all of it under the old behavior. Rather than work
around that (caption/tag everything again after the move) or postpone the
reorganization indefinitely, the underlying assumption — that a
`photos.yaml` entry's identity was its path — got fixed instead, since the
tool to fix it (content hashing) already existed and just wasn't being used
for this.

A same-path re-export is still deliberately a new identity (new
derivatives, new URLs — unchanged from the source-digest decision), and
still keeps its caption, matched by path exactly as before; only genuine
moves are what's newly recognized. Migrating the real archive needed no
schema version bump and cost one silent, one-time backfill: running `pnpm
ingest` with nothing moved gave every one of the 150 existing entries a
`sourceId`, with the rest of the file — captions, tags, comments, order —
untouched. `rolls.yaml`'s identical problem one level up (renaming a roll
directory still loses its film-stock notes) is a known, smaller gap left
for later, not fixed here: a roll has no single hashable identity the way
one photo does.

---

## 2026-08-03 — The site becomes multi-collection, and photography gets a front of house

The homepage stopped being the photography archive. `/` is now a short table
of contents introducing **collections**, and photography — still the flagship,
still the only one with a pipeline behind it — moved to `/photography/`
alongside a second collection, recipes, at `/recipes/`. Everything specific to
photographs moved with it, out of the shared `src/components/`, `src/lib/`, and
`src/scripts/` and into `src/photography/`. What stayed shared is what is
genuinely site-wide: the page shell, the type and color tokens, the author's
name.

This is the archive-model argument from July 29th one level up. That entry
refused to invent a second structural concept next to the first, and collapsed
trip, place, and subject into tags. The same question arrived again from
outside: photographs are not the only thing worth archiving carefully, and the
alternatives were a second site or a homepage that grows a branch per content
type. A registry (`site/src/collections.ts`) makes a collection a piece of
data instead — adding one is an entry there plus its own pages directory,
never an edit to the homepage or to another collection. The homepage's counts
are computed by asking each collection to count its own things, so they can't
drift the way a hand-typed number does.

Recipes deliberately arrived with none of photography's machinery: one
hand-written YAML file per recipe, read straight off disk, no ingest step, no
manifest, no images. That asymmetry is the proof the seam is real. A
collection brings only what its content actually needs, which is the whole
reason adding one is supposed to be cheap.

Photography also gained a front of house it didn't have: a **Selected Work**
sequence, an **Archive** index, an **About** page, and film-stock views at
`/photography/film/<stock>/` built from the roll notes that were already being
recorded and, until now, never shown. Selected Work is the interesting one,
because it is explicitly _not_ a tag — `featured` and `featuredOrder` in
`photos.yaml` let a photographer pick and order a run of photographs by hand,
which is a claim about presentation that a tag has no way to make. The same
distinction gave `album.md` a working `cover:` field. Both sit on top of the
archive's chronological order without disturbing it: a photograph being
featured changes nothing about where it appears in its own tag's view.

What this does not yet fix is the thing that most needs fixing. All 289
photographs across eight batches still carry only their auto-seeded batch-id
tags, and all 289 still have empty alt text. The new pages make that more
visible, not less: Selected Work currently holds four photographs, and the
archive index lists eight views named after directories. Tagging and
describing the real archive remains the next real work.

---

## 2026-08-03 — Every derivative re-encoded, for fidelity and for a portrait bug

`recipeVersion` went to 2 and the entire archive was re-encoded. The
triggering discovery was a genuine bug: a size tier was being applied as a cap
on a derivative's _width_, which for a portrait photograph is its short edge.
A portrait's long edge was therefore never capped by any tier — a "1200"
variant of a portrait scan came out 1200 wide and far taller, at several times
the intended pixel count and file weight. Landscapes were correct throughout,
which is exactly why it went unnoticed. A tier is now a cap on whichever edge
is longer, with the aspect ratio preserved for both orientations.

Fixing it required the version bump rather than benefiting from content
addressing. A derivative's key digests the encode spec — the tier number, the
quality, the kernel — but not _how_ the resize gets computed from them. The
bug changed the output bytes while every field in the spec stayed identical,
so nothing would have re-keyed on its own. `recipeVersion` exists as the
deliberate escape hatch for precisely that case, and this is the first time it
has been used.

Since everything was being re-encoded anyway, the quality settings were
revisited and moved decisively toward fidelity: AVIF 55 → 82, WebP 76 → 90,
JPEG 80 → 90, and two new size tiers at 3200 and 3840. The old values were
picked as a bandwidth trade-off, which is the wrong trade for an archive of
film scans where grain and subtle gradients _are_ the content. The browse view
renders a photograph at full viewport width, and the previous 2400 ceiling was
visibly short on a large or Retina display.

One thing was measured rather than assumed, and the measurement said no: AVIF
effort 6 ran for over three hours on a few hundred photographs without
finishing. Effort buys a few percent of file size at the same quality and does
not affect how a photograph looks, so it stayed at sharp's default of 4. The
config comment had already called effort 9 a bad trade; 6 turned out to be one
as well.

The cost is that every image URL on the site changed and everything had to be
re-published. That is the designed behavior of content-addressed derivatives
rather than a regression — no schema change, no migration, and nothing under
`originals/` touched.

---

## 2026-08-03 — A third collection: films, a five-star viewing log, then posters via TMDB

`/films/` joins photography and recipes, built from Letterboxd's own data
export rather than anything hand-written or pipeline-generated. The whole
collection is one committed CSV — the export's `ratings.csv`, trimmed to
5-star rows — read by a small hand-rolled CSV parser rather than a new
dependency, since Letterboxd titles routinely contain the commas and quotes
that make `split(',')` unsafe. The page groups 773 films by the year they
were rated.

It launched as a dense, text-only index on purpose: Letterboxd's own
`robots.txt` disallows AI crawlers by name across the whole site, and a
direct fetch independently came back 403 — both are the site asking
automated tools not to extract its content, and switching from a direct
fetch to browser automation would have been the same scrape in a different
tool, not a different answer. Posters were always meant to come from TMDB's
API instead, which explicitly permits this kind of personal use — and once a
key was available, `tools/films/fetch-posters.ts` (`pnpm films:posters`)
became a fourth workspace, separate from `tools/pipeline` the way
`pnpm describe` is separate from `pnpm ingest`: it makes real network calls
and writes a committed cache, `films/tmdb.json`, that the site reads at
build time with no network access of its own. All 773 films matched a TMDB
entry; 772 came back with a poster. Two small hand-maintained files back the
automated match up — `films/tmdb-corrections.yaml` overrides TMDB's search
heuristic for the rare title it gets wrong, and `films/poster-overrides.yaml`
gives one specific poster a cropped, focal-point treatment instead of the
default uncropped card. The films page now reads as a real poster grid, with
TMDB's required attribution line rendered only when at least one poster is
actually showing.

The same session pushed the shared design system further than either
existing collection had gone: an oxblood accent reserved entirely for the
moment of interaction, a headline scale that goes up to 6.5rem with a
lighter editorial weight, entrance animation on headers and list rows, and a
chapter-opener "ghost numeral" behind every roll's title in scroll mode —
the view's own photo count, restated as huge, nearly-invisible type. Recipes
needed the opposite adjustment: the shared heading scale swamped a recipe
title, and the instruction list's one-line-per-step layout combined with
generous section gaps turned an 11-step method into a very long, sparse
scroll. The steps are now a compact numeral-gutter grid closer to a
magazine's method list than a photobook's chapter breaks, and notes got a
"chef's note" treatment of their own — an accent rule and a fleuron mark,
set apart from the functional Ingredients/Instructions register on purpose.

---

## 2026-08-04 — Recipes get a serving-size scaler and a real checklist

Two additions to the recipe page, both pure client-side progressive
enhancement over the same server-rendered document — neither touches
`recipes/*.yaml`, the pipeline, or `pnpm ingest`. A ½×/1×/2× button group
rescales every ingredient quantity in place; ingredients and instructions
both became real checkboxes, with a per-section "6/11 · 55%" progress count
and checked state remembered per recipe across visits.

Scaling deliberately stops at the ingredients list. A recipe's instructions
carry their own embedded measurements in prose — a splash of pasta water, a
cook time — that don't scale linearly with servings and would misinform a
cook if rescaled automatically; that text was already styled quieter
(`.measurement`) precisely because it isn't something to shop for, and the
scaler leaves it alone. Every quantity is scaled from its original,
unscaled text cached on first read rather than from whatever the previous
scale factor left on screen, so switching ½× → 2× → ½× repeatedly never
compounds rounding error, and the result is always reformatted to a common
cooking fraction (¼, ⅓, ½...) rather than a raw decimal.

The checklist's progress counter has no honest value on a fresh page load —
nothing is checked yet — so it renders nothing rather than a technically-true
but useless "0/11 · 0%", and only appears once a visitor has actually checked
something. Checked boxes persist in `localStorage`, keyed per recipe and per
section, so leaving the kitchen mid-recipe and coming back doesn't lose your
place; the checkboxes themselves are real `<input type="checkbox">` elements
styled with `:checked ~ span`, so the strikethrough treatment and the boxes
themselves both work with JavaScript disabled, same as every other
interactive surface on this site.

---

## 2026-08-08 — A private, password-gated notebook, and the site's first long-lived server

`/private` is a small personal notebook — short dated entries, a `joy` tag,
an occasional photo — that needed to actually be private, not just
unlinked. Every other page on this site is either static HTML built once by
`pnpm build` or an offline CLI that exits when it's done finished; neither
shape can check a password on every request. `tools/serve` is new
infrastructure to make that possible: a small long-lived Node process
(`pnpm serve`) that serves the existing static `site/dist/` build unchanged
and adds exactly one gated route on top, with a real server-verified,
HMAC-signed session cookie — no client-side password check, no session
database, no framework. The 26 public pages are exactly as static as they
were before; nothing in `site/src/` can reach the private notebook's data
even by accident, because nothing in `site/src/` runs at request time at
all. Full reasoning, including why this became a new workspace instead of
giving Astro a server adapter, is in `docs/decisions.md`.

The notebook launched already populated: nine "Recent Joys" — specific,
ordinary things (a good curry, a treadmill, a fence finally getting built),
deliberately not smoothed into generic gratitude-journal language. Adding
more is meant to be as low-friction as editing a text file, because that's
exactly what it is: append an entry to `private/notes.yaml` and it shows up,
newest first, filterable by All/Joys/Photos, with no code to touch and no
UI to redesign.

---

## 2026-08-18 — Browse becomes the only reading experience, and it reads left to right

Photography's Grid/Scroll toggle is gone. A JavaScript-enabled visitor now
always opens straight into Browse mode — one photograph at a time — on
every page that has one (tag views, film-stock views, Selected Work); there
is nothing to toggle to any more. The grid survives only as the no-JS
fallback (every thumbnail still a real link to its full-size JPEG,
untouched), permanently hidden the moment `is-browsing` is added, which now
happens unconditionally rather than being read off the URL hash.

Browse mode itself changed shape to match: it was a continuous vertical
scroll (every photo in the view stacked, one after another, down the page)
and is now a horizontal, one-photograph-per-screen sequence — each photo,
plus the opening and closing panels, is exactly one viewport wide and tall,
scroll-snapped left to right like pages in a book rather than a scrolling
feed. Every photo, portrait or landscape, is now contained (not cropped)
within that fixed box, replacing the old width-driven landscape / height-
capped portrait split with one rule for both. The photograph is its own
prev/next control: its left half steps back, its right half steps forward,
cursor changing to a plain chevron on hover as the only affordance (no
visible button drawn over the image) — and the arrow keys (Left/Right now
alias the existing Up/Down/j/k) do the same. That in-album navigation is
deliberately circular: forward from the last photo returns to the first,
backward from the first returns to the last, so neither a held-down key nor
a stray click can sweep a visitor out to a different page by accident. See
`docs/decisions.md` for why circular won over the alternative tried first.

The one deliberate way out to what's next is a "chapter closer" panel,
reached only by scrolling (or tabbing) past an album's last photo — the
same numeral/eyebrow/title register as the opening panel, mirrored, naming
and linking to the next tag in the archive's own listed order (the same
alphabetical order `allTags()` already produces for
`/photography/archive/`, reused rather than inventing a second one). A
matching plain-link version sits under the no-JS grid.

Also: dark mode is gone. `--paper`/`--ink`/etc. no longer respond to
`prefers-color-scheme`, and the page's `theme-color` meta tag is a single
value. The site runs on its warm, uncoated-paper palette all the time now,
by request — one considered look instead of two.

---

## 2026-08-18 — Films get a genre filter and a "Random film" button

`films/tmdb.json` now carries each film's TMDB genres alongside the poster,
overview, runtime, and director it already cached — `tools/films/fetch-posters.ts`
asks for them in the same details call it was already making, no new
request. Backfilling all 773 existing entries via `--regenerate` was made
safe by a small change to that flag's own behavior: refreshing a film
that's already matched now re-fetches its known TMDB id directly instead of
re-running the title/year search, since search is a heuristic (see its own
comment) and re-running it for every film risked landing a few of them on a
different match than before for no reason other than adding a field. The
backfill confirmed this — all 773 films kept the exact match they had.

The films page gets two small, quiet additions to the fixed corner panel
that already held the year-jump control (now `.film-controls`, holding all
three): a genre `<select>` that hides non-matching cards (and any year
section left empty by the filter) client-side, and a "Random film" button
that scrolls to — and briefly rings in the site's accent color — a random
pick among whatever the genre filter currently leaves visible, so narrowing
to one genre first and asking for a pick compose naturally. Both are
progressive enhancement over the same static poster wall: without
JavaScript every film stays visible and the controls simply do nothing,
same as the pre-existing year-jump select already worked.

---

## 2026-08-19 — Retuned srcset width tiers for the full-size browse view

`pipeline.config.ts`'s `widths` moved from `[400, 800, 1200, 1600, 2000,
2400, 3200, 3840]` to `[640, 960, 1280, 1920, 2560]`, and the JPEG
fallback's top tier from 3840 to 2560 to match. The photography pipeline's
srcset/sizes machinery, quality settings (AVIF 82, WebP 90, JPEG 90), and
the "never serve the archival original, only ever the largest configured
derivative" boundary were all already exactly this brief — this tuned the
one real gap, a specific tier list requested for the grid (640, 960, 1280, 1920) and the full-size browse view (2560), landing well into Retina
territory for any real desktop viewport without publishing a
near-original-resolution file for every photograph. All 289 photographs
were re-encoded (`pnpm ingest`) and republished locally; the old 400–3840
tier derivatives are simply unreferenced by the new manifests now, not
deleted — `generated/derivatives/`'s cache and the published storage both
follow this project's existing "never delete, only stop referencing"
model, so `pnpm doctor` lists them as safe-to-remove cache rather than
anything being cleaned up automatically.

Also fixed in the same pass: browse.ts's arrow-key handler didn't check
for modifier keys, so Cmd+Left (browser history back on Mac) was being
swallowed as an in-page "previous photo" command on any page with Browse
mode — a visitor could open a film-stock page from a photo's credit line
and then have no keyboard way back out. It now ignores any keydown with
Cmd, Ctrl, or Alt held.

---

## 2026-08-19 — Photography's entry point is Selected Work, not a preview of it

`/photography/` — a small shuffled preview grid of Selected Work photos,
plus a "View Selected Work →" link to the real thing — is gone. It was a
second, smaller version of the exact page one more click led to, not a
distinct destination of its own. The homepage's Photography link and
`PhotographyNav`'s first item now both go straight to
`/photography/selected/`, which already does everything the preview page
was trying to: show the archive's best photographs, freshly shuffled, with
one click. `PhotographyNav` drops from four links to three (Selected Work,
Archive, About) — Selected Work fills the "entry point" role on its own,
so a nav item that only ever pointed at a page just deleted would have had
nothing left to say.

Selected Work also lost its own opening title panel. Every tag or
film-stock view's panel is real information (a trip's name, its date, the
film it was shot on) worth a beat before the photographs start; Selected
Work's had none of that to offer — no date, no shared roll, just "Selected
Work" restated with a numeral and an arrow — a screen a visitor had to
already know to click or scroll past, with nothing on it telling them how.
`Browse.astro` gained an `intro` prop (default `true`, `false` for
Selected Work only) that skips the panel entirely: with no intro, the
stack's first child is simply the first photograph, and arriving there is
the same "no `#photo-<id>` hash" default every other page already has, not
a special case. A visitor now lands on a photograph immediately, in a
fresh shuffle each visit, the moment they click in.

---

## 2026-08-20 — Browse mode's navigation, tuned from actually using it

Three changes to how a visitor moves through a photograph, each landed
after finding the previous behavior didn't hold up in practice. Wheel and
touch-drag scrolling no longer move the stack at all — only a click (the
photograph's own edge zones) or an arrow key does; scroll gestures used to
advance past a threshold, but any threshold reads as unpredictable next to
a deliberate click, and free-scrolling let two photographs sit partially
visible at once mid-drag, which this reading mode is built specifically
not to show. Every jump between photographs is now instant rather than
smooth-scrolled for the same reason — a smooth slide necessarily paints
both photographs at once mid-transition.

The photograph's own prev/next click zones went through two more changes.
First, narrowed from a 50/50 split of the whole photo down to edge-only
strips, so the center — where a visitor is actually looking — stays
neutral. Then, after real testing turned up "I can't click to the right,"
widened again (`clamp(5rem, 35%, 18rem)`, from `clamp(3rem, 20%, 8rem)`):
the zones are sized against the slide's full-width frame, not the
photograph's own rendered bounds, and `object-fit: contain` letterboxes
almost any photo whose aspect ratio doesn't exactly match the viewport — a
zone anchored to the frame's edge but sized too narrow sat entirely past a
letterboxed photo's visible pixels, missing the actual click target it was
meant to cover.

---

## 2026-08-20 — Saved photographs and shareable selections

A visitor can now save individual photographs to revisit later, entirely
client-side: a small `+ Save` / `✓ Saved` control on every photograph in
Browse mode (`saved.ts`, a `localStorage` array of `sourceId`s, same house
style as `recipes/checklist.ts`), a first-use hint shown once and never
again, and a "Saved N" destination that appears — in `PhotographyNav` and
as a second corner mark during Browse, mirroring `browse-home` — only
once something actually is saved.

`/photography/saved/` presents the collection as a contact sheet (a real
CSS Grid, not `.archive-composition`'s multi-column flow, which would have
scrambled reading order relative to click order) rather than opening
straight into Browse mode: the grid is the primary view, and clicking a
photograph opens the existing Browse viewer scoped to just the saved set
— `browse.ts` gained one exported entry point, `openPhoto()`, for exactly
this. Exiting the viewer here returns to the grid in place rather than
navigating home, which for free preserves scroll position: the grid was
never unmounted, only hidden, the same `body.is-browsing` toggle every
other page already uses. Individual photographs can be unsaved from
directly inside the grid (a quiet, hover-revealed × — always visible,
just quieter, on touch) or the collection cleared entirely.

A visitor can also share their saved selection as a link. `share-code.ts`
packs the ordered list of (16-hex-char) photograph ids into a compact,
self-contained, deterministic `?s=` query string — a query param rather
than a hash, since `browse.ts`'s own `#photo-<id>` already owns the hash on
every Browse page and a query string survives its
`history.replaceState(null, '', '#photo-xyz')` calls untouched. Opening
`/photography/share/?s=...` — no account or prior visit needed — shows
exactly that subset, in the sender's own order, gracefully dropping any id
for a photograph since removed from the archive; a recipient can save any
photograph they like into their own, separate Saved collection the same
way as anywhere else on the site.

Also: `/photography/archive/`'s route is untouched and still builds and
serves, but it's no longer linked from `PhotographyNav` or listed in
`sitemap.xml` — every other page's entry point (Selected Work, a tag, a
saved link) is already reachable without it, and it was the one page
mostly serving as an index a visitor never otherwise needed to find.

---

## 2026-08-20 — A shared link's own Open Graph preview

Pasting a `/photography/share/?s=...` link into iMessage, Slack, or
anywhere else that unfurls links used to always show the site-wide default
preview image — link-preview bots fetch a URL and read whatever's in the
raw static HTML without ever running JavaScript, so `share-view.ts`'s
client-side decoding of `?s=` was invisible to them, and every visit to
that one prebuilt page necessarily carried the same baked-in `og:image`.

`tools/serve` — already a real, long-lived Node server in production, not
just a static file host — now intercepts `GET /photography/share/`,
decodes `?s=` server-side (`share-preview.ts`, a small, dependency-free
decode-only copy of `share-code.ts`'s `decodeIds`; see `docs/decisions.md`
for why it's copied rather than imported), and rewrites just the
`og:image`/`og:image:width`/`og:image:height`/description tags in the
already-built static HTML before serving it — pointing at the first
shared photograph's own pre-existing OG crop (every photograph already has
one; no image compositing needed). No `?s=`, or one that resolves to no
real photograph, serves the page byte-for-byte unchanged.

---

## 2026-08-20 — A ruthless self-review, and fixing what didn't need a photograph to fix

Asked to grade the site as an outside reviewer rather than its own
builder. The honest findings, roughly in order of severity: all 325
photographs still carry empty alt text, empty captions, and a tag that's
literally the scanner batch's directory name (`0271`, `llfl02`, …) — the
single worst thing about the site, and squarely content work only the
photographer can actually do (`pnpm describe` can't either — no
`ANTHROPIC_API_KEY` configured). `--muted` (`#7c7364`) measured 4.15:1
against `--paper`, under WCAG AA's 4.5:1 floor at the normal (not large)
text sizes it's used at almost everywhere — captions, eyebrows, every meta
line. And `/photography/saved/`'s and `/photography/share/`'s built HTML
were 868KB and 845KB respectively: both render the entire archive twice
(a grid, a full Browse stack) since a static site can't know client-side
what's saved or shared until JS runs, and `Photo.astro` was emitting the
same full 15-variant srcset (3 formats × 5 widths) for a 30vw grid
thumbnail as for a 100vw hero.

Fixed the two that don't need the photographer's own knowledge. `--muted`
is now `#6f665a` — 4.95:1, same hue, ~10% darker, not a visible departure.
`Photo.astro` gained an optional `maxWidth` prop that drops any variant
wider than it from every format's srcset (never below one, per format) —
applied at `1280` to every grid-only usage site-wide (the no-JS
tag/selected/film-stock grids, the Archive cover grid) and, since Saved
and Share's 325-photo multiplier makes the waste far worse there, `960`
for their grid tiles specifically plus a new `Browse.astro` prop,
`photoMaxWidth`, capping their full-screen stack to `1920` (dropping only
the top tier the 2026-08-19 entry added specifically for the _primary_
full-size reading view, which this isn't). Saved dropped to 693KB, Share
to 662KB — real, measured, ~20% cuts, not a full fix: getting further
would mean a real per-request server render, the same wall the
static-site architecture keeps running into, and wasn't attempted here.

---

## 2026-08-20 — A specific photograph's own Open Graph preview

The per-shared-collection preview above only ever showed the _first_
shared photo. Copying the address bar while looking at any one
photograph anywhere in Browse — a tag, Selected Work, a film stock,
Saved, a share link already open on one photo within it — now previews
_that_ one specifically. `browse.ts`'s `replaceHash` sets `?photo=<id>`
in the query string alongside the `#photo-<id>` hash it always kept
(built from the current URL, only ever setting that one key, so it never
touches another param already there, like the share page's own `?s=`) —
a link-preview bot reads raw HTML with no query string, but it also never
runs the JavaScript that decodes a hash, so the fragment was always going
to be invisible to it regardless.

`tools/serve` now checks for `?photo=` on _any_ HTML page, not just
`/photography/share/`: `share-preview.ts` gained `findPhotoPreview`, a
single-id lookup, and the `og:image` rewrite itself became a proper
regex replace of whatever's currently in the tag — not a match against
one known default string — since a tag/film-stock/Selected-Work page
already passes its own cover photo as `image` to `<Base>` (a real photo,
just not necessarily _this_ one), where `/photography/share/`'s only
ever the site-wide default. `?photo=` takes precedence over `?s=` when a
share link happens to be open on a specific photo, for the same reason:
more specific wins.

---

## 2026-08-24 — `/` goes straight to photography

Visiting the site now lands directly on `/photography/selected/` instead
of stopping first at a table of contents listing every collection. That
table of contents still exists — it moved, unchanged, to `/collections/`,
and the site-wide footer now carries an "All collections" link so recipes,
music, and films stay reachable from the site itself rather than only by
direct URL or a search engine. This is a deliberate reversal of the
2026-08-03 decision that made `/` a collections homepage in the first
place: photography is still the reason this site exists, and a visitor
should see it first. See `docs/decisions.md`, 2026-08-24, for the reasoning
and what was rejected.

Separately, the reading/browse view got a mobile fix: on a phone-width
screen, a landscape photo left a large dead gap of empty paper both above
and below it, with its caption and Save button stranded at the very
bottom edge of the screen. The frame that holds each photo now caps its
height below the 40rem breakpoint, closing that gap to a few pixels
without shrinking portrait photos (already comfortably under the cap) or
the touch tap-zones used to advance between photos. See `docs/decisions.md`
for why a tighter fix (shrinking the frame to hug the photo exactly) was
rejected — it would have shrunk those tap zones along with it.

Also fixed: tapping "next" inside a shared album link, or Saved, could walk
straight out of that curated selection into unrelated photos from the rest
of the archive — confirmed against a real production build, not just dev.
The cause was a module-evaluation-order bug, not a logic bug: both pages
prune the Browse stack down to their own subset via a script that imports
`openPhoto` from `browse.ts`, and per the ES module spec that import forces
`browse.ts`'s own top-level `init()` — which snapshots the stack's photos
once, for the whole page's lifetime — to run _before_ the pruning script's
own body does, no matter which `<script>` tag looks first in the page.
`init()` now runs a microtask later, which is enough for it to always see
the already-pruned stack. See `docs/decisions.md` for the full trace.

The site title in Browse mode's top-left corner is now the trigger for a
small fixed menu listing every collection, opening right underneath it —
not a plain link to `/` any more. Once `/` started redirecting straight to
photography (above), that link had degenerated into "reload the page
you're already on"; the footer's own "All collections" link is no help
either, since browse mode hides the footer along with the rest of its
chrome by design. This is the only visible way to reach the other
collections from photography's own default landing page now. An earlier
pass tried a second, separate "Collections" corner mark instead
(bottom-left, alongside the existing home mark and Saved link) before
landing on folding it into the site title itself.

---

## 2026-08-24 — Pinch-to-zoom in Browse mode

The current photo in Browse mode can now be pinch-zoomed (up to 4×) and
panned around while zoomed, touch-only. A plain tap on a zoomed-in photo
backs it out to fit rather than advancing — there's no next photo to
reveal from inside a zoomed-in crop — and zoom resets automatically the
moment a photo scrolls out of view, however that happens (tapping the
opposite nav zone, an arrow key, Saved's contact-sheet grid), so the next
photo always opens at fit scale regardless of how the last one was left.

Double-tap-to-zoom was considered and rejected: the nav-zone strips a
plain tap already advances through overlap most of the photo (a
letterboxed photo doesn't reach the frame's own edges), so recognizing a
double-tap would mean holding every ordinary single tap back a couple
hundred milliseconds to see if a second one arrives — exactly the kind of
threshold browse.ts's own wheel/touchmove handling already rejected for
this same gesture, for the same reason. Pinch has no such conflict: it
always takes two simultaneous touches, which a single-tap advance never
does, so it costs the existing interaction nothing. See `docs/decisions.md`
for the anchoring math (the point under two pinching fingers stays fixed
as the scale changes) and how the resulting synthetic click gets swallowed
so a pinch or a zoomed tap-to-reset can never also register as "advance."

---

## 2026-08-27 — The collections menu is always visible; `/` redirects without a flash

Browse mode's collections menu, added three days earlier as a click-to-open
dropdown under the site title, is now just always there — a small standing
nameplate (title, a thin rule, the other collections underneath) rather
than a panel a visitor has to notice and click first. Nothing opens or
closes any more, so the JavaScript that owned that state
(`collections-menu.ts`) is gone entirely; the menu is now plain links,
working identically with JavaScript disabled. The frosted-paper card the
dropdown used is gone too — appropriate for something that appears for a
moment on click, wrong for a card that would otherwise sit over every
photograph for an entire visit — in favor of the same borderless,
mix-blend-mode treatment the site's other quiet corner marks already use.

Separately, production's home page (`/`) stopped visibly flashing its own
redirect page before landing on Selected Work. Astro's static build can
only ever turn a configured redirect into a real page that redirects
itself via `<meta http-equiv="refresh">` — there's no server at build time
to do better — and that page's own title and fallback link were briefly
visible before the refresh fired. `tools/serve`, the process that actually
answers production traffic, now intercepts `/` and issues a real HTTP
redirect itself, so that generated page is never read for a normal
request any more.

---

## 2026-08-28 — The collections nav reaches every page, not just photography browse mode

Every page now shows the exact same collections nameplate Browse mode
floats over a photo — title, a thin rule, every collection listed
underneath with the current one inert — not just a lookalike. `Base.astro`'s
masthead, previously just the site title linking to `/`, now renders that
same markup directly, so the two can't drift apart in typography or
spacing the way an early pass at this (a separate horizontal, middot-
separated nav) did. Recipes, films, music, `/collections/` itself, and
photography's own non-browsing pages (the archive grid, About) all pick
this up for free. The footer's old, single "All collections" link is gone
— the masthead does that job everywhere now. The masthead also stays on
screen while a page scrolls (`position: sticky`) rather than scrolling
away with everything else, so it's reachable the same way no matter how
far down any page you are — the same standing presence Browse mode's own
nameplate already has.

Separately, the browse-mode nameplate stopped fading out on every single
photo-to-photo advance. It previously faded during any stack scroll to
avoid a `mix-blend-mode` rendering seam mid-scroll; in practice that read
as flicker on every navigation rather than a subtle fix, so it now stays
visible and fixed throughout. See `docs/decisions.md` for both.

---

## 2026-08-28 — Browse mode's corner marks stop jumping sideways on navigation

Clicking into or out of photography's browse mode used to visibly shift
the collections nameplate sideways on any normal-to-wide desktop window.
The masthead's copy sits inside the page's centered content column;
Browse mode's floating copy was measured from the raw browser window edge
instead — two different coordinate systems for what was supposed to read
as one unmoving mark. Browse mode's three corner marks (the nameplate,
the Saved link, the plain "Saved"/"Back" button Saved and Share use) now
compute the same effective inset the page's content column already uses,
so navigating between a normal page and browse mode no longer moves
anything. See `docs/decisions.md`.

---

## 2026-08-28 — Both collections nameplates go horizontal

The collections nameplate — the masthead on every ordinary page, and the
corner mark Browse mode floats over a photo — no longer stacks the
collections list vertically under the site title. Both now read as a
single horizontal line (wrapping onto a second on a narrow phone): the
site name, then every collection from `collections.ts`, the masthead
pushing them to the far side of the bar with the current collection
inert. Direct user feedback drove both halves of this: the masthead read
as cramped and app-like stacked vertically in a sticky bar spanning the
full page width, and once it went horizontal, a follow-up request asked
Browse mode's corner mark to match — which costs the photograph nothing,
since one line (or two, wrapped) is shorter than the five-line stack it
replaces.

This reverses the shape the 2026-08-27 and preceding 2026-08-28 entries
landed on, without reversing what those entries actually decided: both
nameplates still share one set of base classes, so a typography or
spacing change still happens once, in one place. Only the shape the shared
classes draw moved from vertical to horizontal. See `docs/decisions.md`.

---

## 2026-09-02 — The masthead stays on screen in Browse mode too

Direct user feedback on the navbar work above: Browse mode's floating
"Randy Liang / collections" corner mark is gone, and the ordinary sticky
masthead now stays visible and on top of a photograph instead of being
hidden the moment browse mode starts. There is exactly one nameplate
implementation left, not two kept in sync by shared CSS classes. A
photograph now opens with real margin under the header rather than
butting straight against it. See `docs/decisions.md`.

Separately, the grid — the plain-link fallback that was the only thing a
visitor without JavaScript ever saw, and had otherwise quietly become
dead markup no browser with JS on ever painted — is back as a real,
reachable secondary view. A "Grid" corner mark on every tag/Selected
Work/film-stock page (the same affordance Saved and Share already used
for their own "Saved"/"Back") switches out of Browse and back in at the
same photograph, direct user request after asking what the grid's status
even still was. Reading remains the default a JS-enabled visitor lands
on; nothing about that changed.

Finally, Recipes and Music now center their content column within the
page instead of sitting flush against its left padding — on anything
wider than roughly twice the column's own width, flush-left was leaving a
visibly lopsided page with dead space down the entire right half. Film
and the Archive weren't touched; both already fill the page symmetrically
with a grid. See `docs/decisions.md` for the full reasoning, including why
this makes the masthead and the column below it share a left edge on
every other page but not these two.

---

## 2026-10-06 — Browse mode is gone; photography is a grid with a lightbox now

Photography's reading experience changes shape entirely. Landing on a
tag, Selected Work, or a film stock no longer drops you into a full-bleed,
page-at-a-time book with its own title panel and a "Grid" button to find
your way back — the grid is simply the page now, for every visitor,
JavaScript or not. Clicking a photo opens a standard lightbox on top of
it: close, prev/next, one photo at a time, the same Save button as
before. Closing it (×, Escape, or clicking the dark backdrop) puts you
right back on the grid you were already looking at.

This replaces, rather than adds to, several months of Browse-mode work —
the chapter intro/outro panels, the horizontal scroll-snap stack, the
mix-blend-mode corner marks, the "Grid" toggle button. All of it is gone.
What's kept: deep-linking straight to a photo via its URL (so sharing and
reloading still work exactly as before), pinch-to-zoom, Selected Work's
per-load shuffle, and the Save button with its first-use hint. Saved and
Share — which already rendered their own filtered grid alongside the full
reading view — got simpler as a direct consequence: there's no longer a
separate "mode" for them to build a special exit button for, so that
per-page logic is gone too, not replaced.

The direct ask was pointed: the two-view toggle concept read as "messy,"
and the request was explicitly to simplify toward something standard — a
plain grid that opens a lightbox on click, the way most photo sites
already work. See `docs/decisions.md` for the full reasoning, including
why this is a deliberate reversal of the Browse-mode direction rather than
another layer on top of it.

## 2026-10-24 — Masonry grid, date-added order, rotation, and images served in place

The photography grid stops being rows. A portrait used to set the height
of its whole row and leave a gap under every landscape beside it; now each
photograph drops into whichever column is shortest, at its own proportions,
uncropped. It's an enhancement over the same CSS grid as before — without
JavaScript the old grid still stands — and it moves photographs only
visually, so the lightbox, keyboard order, and Selected Work's filter and
shuffle behave exactly as they did.

Selected Work gains a "Date added" toggle next to Shuffle: the same
photographs, re-sequenced by when each batch entered the repository, oldest
first — a way to see the work develop. The unlinked archives page uses the
same definition, newest first.

Behind the scenes, two practical changes. Sideways lab scans can be turned
in the editor (`[` / `]`); the turn lives in `photos.yaml` and is baked into
the images at the next ingest, never into the originals. And the encoded
images are no longer copied into the site at all — the server and the dev
server read them where ingest writes them — which removes 5.9 GB from every
build and, with it, the window during each deploy when the live site was
half-built.

---

## 2026-10-28 — A private family chat

The site gained its first part that isn't an archive: a conversation at
`/family/` for the owner and his family, chiefly so his mother in mainland
China can write without WeChat. It is deliberately small — one group, an
account per person made by the owner, text and photos — and lives inside the
existing production server rather than beside it: `tools/serve` mounts it,
Node's own SQLite stores it under `private/family/`, and Server-Sent Events
carry it live. No dependency was added; Argon2id, SQLite and the event stream
are all built into Node 24.

Its shape is a phone's messaging app (bubbles, tails, long-press menus, a
home-screen icon) in the site's own voice (Newsreader in the header, the warm
paper white), and it keeps the site's promise of working without JavaScript:
the page is server-rendered, with a form that posts. Reliability was the
design brief — a message is on disk before "Delivered", retries can't
duplicate, a reconnect replays exactly what was missed — because the network
between Shanghai and a Cloudflare POP is the weakest link it has.

## 2026-10-29 — The family chat gets rooms

`/family/` is no longer one conversation but a few: Family, where every
message so far now lives, and Disc, a second room among the same people. A
conversation list sits beside the chat on a wide screen and behind the
header's ‹ on a phone, counting what's unread in each room; switching never
reloads the page. The header itself now reads like iMessage's: the faces,
then the room's name in small type with a ›.

Underneath, a message gains a room and a person's read position becomes
per room, but the machinery is the same one stream, one counter and one
replay rule, so a dropped connection still catches up on everything at
once. Another room is one command (`pnpm family add-room`).

## 2026-10-29 — Disc, a second chat that knows nothing of the first

The rooms from this morning were the wrong shape: Disc's people shouldn't
be in Family's conversation at all. So rooms are gone, and Disc is the same
chat code run a second time, at `/disc/`, with its own database, accounts,
sign-in, notifications and home-screen app. Nothing in it leads to
`/family/`, and a sign-in for one opens nothing in the other.

The chat's code no longer assumes it lives at `/family/`: it takes its
path and name from one small list (`tools/serve/src/family/chats.ts`), and
the server mounts each. Family's 28 messages and everyone's read positions
came through the schema change untouched. The iMessage-style title — the
faces, then the name small with a ›, no line of member names — stayed.

## 2026-10-29 — The chats get read receipts, search, and their own passwords

Both chats now say who has read what. Under your newest message the
iMessage line goes from "Delivered" to "Read by Mom" to "Read", live; a
long-press on any of your messages opens WhatsApp's Info — who read it, and
when. Search (in the ⋯ menu) finds messages in the chat you're signed in to
and opens the conversation at the one you pick, fetching back as far as it
has to. People given a starter password are offered the chance to choose
their own on first sign-in, and anyone can change theirs from the menu.

## 2026-10-29 — The chats learn iMessage's Edit, Undo Send and Tapbacks

A long-press (or right-click) on a message now opens iMessage's Tapback
bar above it — ❤️ 👍 👎 😂 ‼️ ❓ — and its menu: Reply, Edit, Undo Send, Info,
Copy. Edit turns the bubble into a field in place; the message then says
"Edited", and tapping that shows what it said before. Undo Send, within two
minutes, takes the message back for everyone, leaving "You unsent a
message." Swiping a message right replies to it. Every change arrives live
on every open page and is replayed to one that was offline, through the
same rev that already carried messages and deletions.

## 2026-10-29 — Any emoji, Genmoji and stickers

Reactions in the chats now take any emoji, Discord-style: chips with counts
under a message, tap to join or take back, hold to see who — iMessage's six
are still one long-press away, with a face beside them for everything else.
The composer became a rich text box so that iPhone and Mac offer Genmoji and
stickers there; they arrive in the message where they were typed, or large
on their own as stickers. And the read line under your latest message now
stays put and says who has read it: "Read by Harrison · 1 of 2".

## 2026-11-28 — A quiz for the living room

The site gained its first thing to _do_ rather than browse: `/quiz/`, a
television-style quiz with a host at a laptop, contestants' phones as
buzzers and the board on a TV. It's the first real-time surface here.
Where the family chat streams one way over Server-Sent Events, the quiz
holds a WebSocket to every device, and the server alone decides who
buzzed first: synchronously, before anything is written down, with the
record kept afterward so any game can be replayed exactly.

Like the chats it lives inside `tools/serve` and knows nothing of Astro.
Like them, it has no accounts. Every role (host, player, TV, hardware
button) is a credential for one room, and a game you write in the editor
belongs to its edit link. It is deliberately its own game, not a copy of
a broadcast one. The mechanics are the genre's, the look is a theme, the
words are configurable, the sounds are synthesized, and the clues that
ship with it are original. Historical datasets can be imported, but only
from disk, with their source and terms recorded, and they stay unlisted
until chosen.

## 2027-01-01 — The film log opens up, and the pages are reset

Pictures gained two companions: Would Rewatch, for films worth another
evening, and a Watchlist that shows what's up next and what's on the horizon.
Behind them, Letterboxd's export now goes straight into a private page as the
ZIP it downloads as. The full viewing history stays in a private database,
and only the films meant for the public pages are ever written to the
repository.

The whole site was also reset around what each section shows. The name and
navigation are easier to read, photographs start higher and run wider,
Exposures can open on three chosen photographs, films are their posters, and
songs are record sleeves. Saved moved in with the photographs it belongs to.

## 2027-01-02 — A front page, film strips, and choosing what is public

The site opens on a page of its own again: a name, the collections, and one
photograph chosen by hand. Photographs can also be browsed by the film they
were shot on, each roll laid out as a strip of 35mm in the order it was shot.

What is public is now a separate decision from what is liked. Hearts stay
private opinions, the Film Lab's standouts stay suggestions, and a page in
the Film Lab is where a photograph is put on the site or taken off it.
