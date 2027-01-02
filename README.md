# randyliang.net

A personal archive on the web: photographs, recipes, songs and films. It is
closer to a photobook than a portfolio, with no feeds and nothing to like.
The public pages are static HTML and work with JavaScript off. One small Node
server on a home machine serves them, along with the few things that need a
server.

## What's here

| Page                       | What it is                                       | Where it comes from                    |
| -------------------------- | ------------------------------------------------ | -------------------------------------- |
| [`/exposures/`][exposures] | Film photographs, by tag and film stock          | `originals/` → `generated/`, `albums/` |
| [`/dishes/`][dishes]       | Vegetarian recipes, many with a vegan version    | `recipes/*.yaml`                       |
| [`/tunes/`][tunes]         | Songs, played from YouTube                       | `music/tracks.yaml`                    |
| [`/pictures/`][pictures]   | Favorite films, ones to rewatch, and a watchlist | A private Letterboxd import → `films/` |
| [`/concourse/`][concourse] | Side projects, such as the quiz at `/trivia/`    | `site/src/concourse.ts`                |

Behind a sign-in, and never part of the static build:

- **`/private`**: the owner's tools. The Film Lab (upload a roll, get editing
  suggestions), the Letterboxd import, the watchlist, and notes.
- **`/family/`** and **`/disc/`**: two private chats, each with its own accounts.

`/system` is a public, unlisted health page. `/infra` answers only the owner's
own devices on Tailscale.

[exposures]: https://randyliang.net/exposures/
[dishes]: https://randyliang.net/dishes/
[tunes]: https://randyliang.net/tunes/
[pictures]: https://randyliang.net/pictures/
[concourse]: https://randyliang.net/concourse/

## How it fits together

```
site/             Astro. Turns the content below into HTML, and nothing else
tools/
  pipeline/       Photographs → web images and manifests, plus the local editor
  serve/          The production server: the site, images, /private, chats, quiz
  films/          Posters and film details from TMDB
  recipes/        Drafts a recipe from an Instagram Reel, for review
  qa/             Checks, browser tests and measurements
originals/        Master photographs. Git-ignored, never changed or uploaded
generated/        Manifests (committed) and encoded images (git-ignored)
albums/           Alt text, captions, tags, ratings and film stocks
recipes/  music/  Hand-written content
films/            The public films only, written by `pnpm films:publish`
lab/              The Film Lab's settings and instructions
deploy/           Deploy scripts and systemd units
private/          Databases and notes. Git-ignored, and read only by tools/serve
```

The pipeline and the site meet only at the JSON manifests in
`generated/albums/`. The site never opens a photograph, and the pipeline knows
nothing about Astro. [`docs/architecture.md`](docs/architecture.md) has the
diagrams.

## Running it

You need the Node version in `.node-version` and pnpm, which Corepack provides.

```sh
corepack enable
pnpm install
pnpm dev                 # http://localhost:4321/
```

> **On a fresh clone, don't run `pnpm ingest`, `pnpm sync` or `pnpm deploy`
> until `originals/` is filled.** A committed batch whose originals are
> missing is treated as removed: its manifest and its whole `albums/<batch>/`
> folder, captions and tags included, are deleted without asking. `--album`
> doesn't limit this. `git restore albums generated` brings them back.

Without `originals/`, every page still builds and only the photographs are
missing.

Nothing needs a key to build or browse. `.env.example` lists the optional ones:
TMDB for film details, Anthropic for the recipe importer, alt text and the
Film Lab, and the password for `pnpm serve`.

## Adding things

**Photographs.** Put a folder of JPEG, PNG, TIFF or WebP files in
`originals/<batch>/`, with a subfolder per roll if you like, or upload a roll
at `/private/lab/`. Then:

```sh
pnpm ingest              # encodes only what's new
pnpm run edit            # http://127.0.0.1:4500: hearts, publishing, tags, alt text, rotation
```

A photograph is public once you publish it, in the editor or in the Film Lab's
Selection (`/private/lab/#/selection`), which also chooses the front page's.
Hearts are only how much you like one.

**Recipes and songs.** Add a file to `recipes/`, or an entry to
`music/tracks.yaml`. `pnpm recipes:import` drafts a recipe from a Reel.

**Films.** Upload Letterboxd's export ZIP at `/private/letterboxd` and sort the
watchlist at `/private/watchlist`. See [`docs/cinema.md`](docs/cinema.md).

Then `pnpm deploy`. It runs the checks, builds the new site beside the live
one, tests it in a browser, and switches over. If the live site then fails its
checks, it puts the old one back.

## Commands

```sh
pnpm dev                 # the site while you work, :4321
pnpm build               # the static site, into site/dist/
pnpm preview             # that build on the production server, :4323
pnpm ingest              # encode new photographs, rewrite manifests (offline)
pnpm sync                # ingest, then publish films and fetch their details
pnpm run edit            # the photo editor
pnpm doctor              # report drift, change nothing

pnpm check               # format, lint, types, unit tests, in parallel
pnpm verify              # check, plus a trial build. Also the pre-push hook
pnpm test:browser        # browser tests for what changed; --all for everything

pnpm deploy              # ship what's in the working tree
pnpm rollback            # swap back to the previous release
pnpm status              # services, health, disk, recent errors
pnpm measure             # speed measurements of the live site, for /system

pnpm films:publish       # write the public films from the private import
pnpm films:imports       # list Letterboxd imports; films:undo <id> reverses one
pnpm films:posters       # details for films not looked up yet
pnpm recipes:import      # a Reel to a recipe draft, on 127.0.0.1:4510
pnpm describe            # draft missing alt text with Claude
pnpm family              # accounts and backups for the family chat; pnpm disc for Disc
pnpm quiz                # the quiz library and records
pnpm lab                 # Film Lab backups and maintenance
```

`edit` is also one of pnpm's own commands, so write `pnpm run edit`.

To turn on the pre-push check in a clone:
`git config core.hooksPath .githooks`.

## Docs

| File                                           | What it covers                                         |
| ---------------------------------------------- | ------------------------------------------------------ |
| [`CLAUDE.md`](CLAUDE.md)                       | The working rules and map, including what not to break |
| [`docs/architecture.md`](docs/architecture.md) | How requests and content flow, in two diagrams         |
| [`docs/deployment.md`](docs/deployment.md)     | Shipping, rolling back, recovering the machine         |
| [`docs/testing.md`](docs/testing.md)           | What is checked, and when                              |
| [`docs/cinema.md`](docs/cinema.md)             | Letterboxd to the film pages                           |
| [`docs/lab.md`](docs/lab.md)                   | The Film Lab                                           |
| [`docs/family.md`](docs/family.md)             | The chats                                              |
| [`docs/quiz.md`](docs/quiz.md)                 | The quiz                                               |
| [`docs/dependencies.md`](docs/dependencies.md) | Why each dependency is here                            |
| [`docs/decisions.md`](docs/decisions.md)       | Why things are the way they are, dated                 |
| [`CHANGELOG.md`](CHANGELOG.md)                 | Milestones                                             |

## Privacy

- Originals are never committed, changed or uploaded by any command here.
- Location can't leak from a photograph: camera details are copied from a short
  allowed list, and GPS isn't on it.
- Viewing history, private notes and chats stay in `private/`, which Git ignores.
- The Film Lab sends small copies of a roll to Claude only when the owner asks.

## License

The source code is MIT licensed; see [`LICENSE`](LICENSE). The photographs are
not. Everything under `originals/`, `albums/` and `generated/` belongs to
whoever made it. If you build on this, bring your own pictures, and change
`site/src/config.ts`, the `site` address in `site/astro.config.mjs`, and the
content folders.
