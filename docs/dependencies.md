# Dependencies

Every dependency in this repository is listed here with the reason it exists,
what it would cost to remove, and how much of it we actually use. Nothing gets
added without an entry. If you cannot write the justification, that is the
answer.

Dependencies are ranged with `^` and pinned by `pnpm-lock.yaml`. The lockfile is
what makes builds reproducible; the ranges are what make `pnpm update` a
five-minute job instead of a project.

---

## Workspace root

These are development tools. None of them ship anything to a browser or run in
production.

### `typescript` — `^6.0.3`

The language. Also the only type checker: `tsc --noEmit` validates, and Node
executes the source directly.

**Deliberately not TypeScript 7.** The Go-native compiler went stable on
8 July 2026 and is roughly ten times faster, but it shipped without a stable
programmatic API, which is what Astro's editor and `astro check` tooling is
built on. Running 7 for the pipeline and 6 for the site would be two compilers,
two configurations, and two sets of behaviour in one repository, in exchange
for saving a few seconds on a type check that already takes under a second.
Revisit when TypeScript 7.1 ships its new programmatic API and Astro's language
tools adopt it — expected around October 2026.

**Removal cost:** total. Everything is written in it.

### `eslint` — `^10.8.0` and `@eslint/js` — `^10.0.1`

Catches a narrow set of things neither the type checker nor the formatter can:
unhandled promise rejections, unreachable code, and — importantly here — the
`tools/` import boundary that keeps the pipeline independent of Astro.

v10 removed the legacy `eslintrc` system entirely, so `eslint.config.js` is the
only configuration format and there is no compatibility layer to reason about.

We use a small fraction of it. No stylistic rules (Prettier owns formatting),
no plugin ecosystem beyond TypeScript support.

**Removal cost:** low but real. We would lose `no-floating-promises` and the
architectural boundary check, both of which protect things that matter.

### `typescript-eslint` — `^8.65.0`

The parser and rules that let ESLint understand TypeScript. Installed as the
single meta-package rather than `@typescript-eslint/parser` plus
`@typescript-eslint/eslint-plugin` separately: same code, one entry to keep in
sync instead of two that must match exactly.

Type-aware linting (`recommendedTypeChecked`) is enabled because the pipeline is
async I/O from top to bottom and `no-floating-promises` alone justifies the
setup cost.

**Removal cost:** we would keep ESLint for JavaScript and lose the type-aware
rules, which are most of the value.

### `prettier` — `^3.6.0`

Formatting, so that formatting is never discussed again. No plugins.

**Removal cost:** none functionally. It buys reviewer attention.

---

## `tools/qa`

One dependency, development only. Nothing here ships to visitors.

### `playwright-core` — `1.62.1` (dev)

Drives a real Chromium (later Firefox and WebKit) for the browser tests and
measurements: the bugs fixed on 2026-10-26 — Exhibition holding two
photographs on the wall, the lightbox showing a stale photograph, a 2.9 s
layout loop — were all invisible to `node:test` alone. The library, not
`@playwright/test`: tests stay on `node:test`, the repository's one test
runner. Pinned exactly, because each release expects one specific browser
build (this one, Chromium revision 1234, already in `~/.cache/ms-playwright`);
`playwright-core` downloads no browser at install time.

### `lighthouse` — `12.6.0` (dev)

Google's Lighthouse, run by `pnpm measure` (tools/qa/src/measure.ts) weekly
against production for /system's performance section: performance,
accessibility, best-practices and SEO scores, LCP, CLS, TBT and transfer
size, median of three runs, mobile and desktop presets. It drives the
Chromium `playwright-core` already brings (CHROME_PATH), so it downloads no
browser. Pinned exactly: a new Lighthouse version scores differently, so an
upgrade must bump measure.ts's VERSION and show as a break in the trends,
never as a change in the site. Development only; never imported by the
site or the server.

## `tools/pipeline`

Five runtime dependencies. Each one does something that would be irresponsible
to write by hand.

### `@anthropic-ai/sdk` — `^0.70.0`

Calls the Claude API from `pnpm describe`, the optional command that drafts
alt text and captions for photographs missing one. Used only by that command:
`pnpm ingest` never imports it and has no network dependency of its own.

Chosen over hand-rolling the HTTP call (the way `storage/r2.ts` hand-rolls S3
signing with `aws4fetch`) because that pattern is for a signing scheme with no
official client, not a reason to avoid an official SDK when one exists.
Anthropic publishes and maintains this one; there is no equivalent argument
for reimplementing it.

**Removal cost:** `pnpm describe` stops working. Nothing else changes — the
provider it wraps is one implementation of `describe/provider.ts`'s
`DescriptionProvider` interface, and `pnpm ingest` was never able to reach it.

### `sharp` — `^0.35.3`

Decoding, resizing, and encoding. It wraps libvips, which is the reason a
collection of a few thousand photographs encodes in minutes rather than hours,
and it ships prebuilt binaries with AVIF support so no contributor needs a
compiler.

The alternative is not "write it ourselves"; it is ImageMagick over a
subprocess, which is slower, harder to error-handle, and an external system
dependency.

**Removal cost:** total. There is no second image encoder in this project.

**Held at 0.35.3 (2026-10-25).** `pnpm audit` reports two high advisories
fixed in 0.35.4/0.35.5, both in libvips' SVG (librsvg) and HEIF (libheif)
decoders. The pipeline only ever decodes TIFF, JPEG, PNG and WebP that the
photographer scanned, so neither is reachable. Upgrading sharp can change
libvips' encoder output, which would re-key and re-encode every derivative
(the encode spec includes the encoder), so it should be its own deliberate
step: bump, `pnpm ingest`, compare a sample of derivatives by eye.

### `yaml` — `^2.8.0`

Reading and writing `albums/<slug>/photos.yaml`.

Chosen over `js-yaml` for one specific reason: its document API preserves
comments and formatting through a parse-and-serialise cycle. That file contains
the photographer's own writing, and a parser that round-trips it as plain data
would silently strip their comments the first time ingest added a photograph.

**Removal cost:** we would have to stop maintaining the entries in that file
and require it to be written entirely by hand.

### `exif-reader` — `^2.0.2`

Parsing the EXIF block sharp hands back. EXIF is a TIFF container with
endianness, IFD offsets, and vendor extensions; hand-parsing it would be a
genuine source of bugs for no benefit.

Its surface here is one function in `exif.ts`. The allow-list that decides what
may reach a published page is in `camera-metadata.ts` and imports nothing, so
the security-relevant behaviour is tested without it.

**Removal cost:** camera metadata disappears from the manifest. Nothing else
changes; it is a caption, not a photograph.

### `aws4fetch` — `^1.0.20`

Signing S3 requests to R2. AWS SigV4 is fiddly enough that hand-rolling it is a
bad idea, and this is a small, zero-dependency signer built on the platform's
own `fetch` and Web Crypto.

Chosen over `@aws-sdk/client-s3`, which pulls in dozens of transitive packages
to do the same three HTTP requests. We use PUT and ListObjectsV2 and nothing
else, and the list response is read by `storage/s3-list.ts` rather than an XML
parser — safe only because every key we write matches a pattern containing no
character XML escapes.

**Removal cost:** publishing to R2 stops. `--local` still works.

### `@types/node` — `^24.3.0`

Type definitions for the standard library. Development only.

---

## `tools/recipes`

The Reel importer (`pnpm recipes:import`). Two runtime dependencies, both
already in the repository for the same jobs elsewhere.

### `@anthropic-ai/sdk` — `^1.0.0`

Drafts a recipe from a Reel's caption or screenshots, one request per
import. Same reasoning as the pipeline's entry above. A different major
from the pipeline's `^0.70.0`, on purpose: the importer needs
`output_config` structured outputs, which 0.70 predates, and moving
`pnpm describe` to 1.x (a breaking major that also changes the API version
it sends) is its own change, not a side effect of this one. 1.0.0 was the
newest release at least two weeks old when added (2026-11-07). Two copies
of one SDK is the cost; the lockfile keeps both exact.

**Removal cost:** drafting stops; the importer's write-it-by-hand path,
duplicate check and save still work.

### `yaml` — `^2.8.0`

Reads `recipes/*.yaml` for duplicate detection and writes the new file. Its
document API sets each scalar's quote style, which is what makes a saved
recipe match Prettier's formatting byte for byte (a test holds this).

**Removal cost:** hand-writing YAML serialisation for one file shape.

### `yt-dlp` — not a dependency

An optional external program, run if it's on PATH, never installed or
required by this repository. It reads a Reel's caption and creator
(metadata only, `--skip-download`). Instagram offers no sanctioned way to
do that: logged-out pages carry no caption, and Meta's oEmbed terms forbid
extracting or persisting what it returns. yt-dlp is scraping, maintained by
others, and fails whenever Instagram blocks it; every failure falls back to
pasting the caption or adding screenshots.

## `tools/serve`

### `ws` — `^8.22.0` and `@types/ws` — `^8.18.2` (dev)

The WebSocket server for the quiz (`tools/serve/src/quiz/`): contestants'
buzzers, the host console and the TV display, each on one persistent
connection to `/trivia/ws`. Node 24 ships a WebSocket _client_ but no server,
and the buzzer needs one. Server-Sent Events, which the chats use, are one
way: a buzz would be a separate HTTP request with its own connection setup
behind Cloudflare. `ws` has no dependencies of its own, is the de facto Node
implementation (it's what undici's client was tested against), and is used
here in `noServer` mode on the existing HTTP server, so it adds no port.
Compression is off (`perMessageDeflate: false`) because it costs latency for
tiny frames.

The alternative was writing RFC 6455 framing by hand (about 200 lines: the
handshake, masking, fragmentation, close and ping frames). That's a protocol
with security-relevant edge cases (masking, length fields, UTF-8
validation) and a buzzer's fairness rests on it. Rejected for the same
reason the pipeline doesn't hand-roll image decoding (docs/decisions.md,
2026-11-28).

**Removal cost:** the quiz's real-time path is rewritten. Its engine,
catalog and pages don't import it; only `quiz.ts` (the server) and the
tests and `pnpm quiz bench`/`bridge` (the client).

### `@anthropic-ai/sdk` — `^1.0.0`

The Film Lab's analysis calls (`tools/serve/src/lab/claude.ts`, docs/lab.md):
one streamed request per roll with every frame's 1200px JPEG and a
JSON-schema output format. Same major as `tools/recipes`, which already put
1.0.0 in the lockfile, so this adds no new package, only a second importer.
Streaming, typed API errors, retries and the refusal-fallback beta are what
the SDK brings over `fetch`; the Anthropic guidance is to use the SDK
rather than raw HTTP in a TypeScript project. Loaded by the production
server, but the client is created on first use, so a server without
`ANTHROPIC_API_KEY` starts normally.

**Removal cost:** the lab's one provider file is rewritten against raw
HTTP; the queue, storage, schema and pages don't import it.

### QR codes — not a dependency

The join QR code is drawn by `quiz/qr.ts`, about 300 lines, byte mode,
versions 1–10. It was checked module for module against Python's `qrcode`
package in all 144 version × level × mask cases, and six of those are
fixtures in `qr.test.ts`. The npm `qrcode` package brings `yargs`,
`pngjs` and more for one SVG of a short URL.

---

## Rejected

Things that would be reasonable to add and were considered. Recorded so the
same argument does not have to be had twice.

### `eslint-config-prettier`

Turns off ESLint rules that conflict with Prettier. Unnecessary: modern ESLint
and typescript-eslint ship no formatting rules enabled by default, and we
enable none. It would be a dependency guarding against a conflict that cannot
occur in this configuration.

### `tsx`, `ts-node`, `tsup`, `esbuild`

TypeScript execution and bundling for the pipeline. Node 24 runs `.ts` files
natively via type stripping, which covers everything we need. See
[`decisions.md`](decisions.md).

### `globals`

Supplies global variable names to ESLint's `no-undef`. Not needed: `no-undef`
is disabled for TypeScript files (the type checker does that job better), and
the only JavaScript file in the repository is `eslint.config.js`, which uses no
Node globals.

### `husky`, `lefthook`, `simple-git-hooks`

Git hooks that run the linter before a commit. Rejected because hooks are
installed per-clone, are silently skipped with `--no-verify`, and slow down
every commit to catch what CI catches reliably. CI is the enforcement point.

### `turbo`, `nx`

Monorepo task orchestration. Two packages and a handful of scripts do not need
a task graph. `pnpm --filter` is sufficient and requires no explanation.

### `oxlint`, `biome`

Rust-based linters and formatters, considerably faster than ESLint and
Prettier. Rejected because linting a repository this size takes about a second
either way, and because ESLint's rule coverage and stability over a decade
matter more here than its speed today.

### `vitest`, `jest`

Test runners. Node's built-in `node:test` covers what the pipeline needs.
Revisit only if we need something it genuinely lacks.

### `zod`

Schema validation for the config, the manifest, and `photos.yaml`. Rejected
because the error messages are the entire point here, and a schema library
produces "Expected number, received string at photos.3.variants.7.width" where
a hand-written check produces the setting name, the range, what was actually
there, and the command that fixes it. The validators are about 150 lines and
they are the part of the pipeline a user is most likely to meet.

### `p-limit`, `p-map`

Bounded concurrency. `concurrency.ts` is twelve lines, has no configuration,
and is directly tested. This is the one place the original brief's "prefer
mature libraries over custom implementations" was not followed, deliberately.

### `dotenv`

Loading `.env`. Node has `process.loadEnvFile()`.

### `commander`, `yargs`

Argument parsing. Node has `node:util`'s `parseArgs`, and this CLI has three
commands and four flags.

### `fast-xml-parser`

Reading S3 list responses. Not needed: the response has three element names we
care about, and the key alphabet is constrained by KEY_PATTERN such that
nothing can arrive XML-escaped. `storage/s3-list.test.ts` covers the cases,
including foreign keys, which are ignored rather than trusted.
