import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CinemaError,
  exportedAt,
  filmName,
  MAX_UPLOAD_BYTES,
  readExport,
  type LetterboxdFilm,
} from './export.ts';
import {
  classify,
  describeUnexpected,
  EMPTY_PUBLICATION,
  isMissingHeart,
  isQueued,
  NO_LOCAL,
  previewImport,
  queue,
  unpublishedChanges,
  type Publication,
} from './library.ts';
import { LETTERBOXD_PAGE, renderCinemaPage, WATCHLIST_PAGE } from './page.ts';
import { PUBLISHED, readPublicCache, readPublication } from './publish.ts';
import { CinemaStore } from './store.ts';
import { Tmdb, type Fetch } from './tmdb.ts';

/**
 * The private side of Pictures: /private/letterboxd (the export, its
 * preview, undo, films to check) and /private/watchlist (priorities, the
 * order of Next, notes, Pick for me). docs/cinema.md.
 *
 * server.ts has checked the /private session before any request reaches
 * `handle`. Only the production process changes anything or asks TMDB.
 */
export interface CinemaConfig {
  readonly dataDir: string;
  readonly backupDir: string | null;
  /** films/: read for what is public now, never written here (publish.ts writes it). */
  readonly filmsDir: string;
  /** The release being served, whose films-published.json says what visitors see. */
  readonly distDir: string;
  readonly writable: boolean;
  readonly tmdbToken?: string | undefined;
  readonly tmdbFetch?: Fetch;
}

const STATIC_DIR = fileURLToPath(new URL('./static/', import.meta.url));
const STATIC: Readonly<Record<string, string>> = {
  'cinema.css': 'text/css; charset=utf-8',
  'watchlist.js': 'text/javascript; charset=utf-8',
  'letterboxd.js': 'text/javascript; charset=utf-8',
};
const PREFIX = '/private/cinema/';
const NO_STORE = { 'cache-control': 'private, no-store' };

async function readBody(req: IncomingMessage, limit: number, tooBig: string): Promise<Buffer> {
  // A browser always states a file's size, so too big is refused before reading it.
  if (Number(req.headers['content-length'] ?? 0) > limit) throw new CinemaError(413, tooBig);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new CinemaError(413, tooBig);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Another site can't send a change: a form can't produce either content
 * type, a script would need a preflight this server never answers, and
 * the browser names the origin.
 */
function requireOwnPage(req: IncomingMessage, contentType: string): void {
  const { origin, host } = req.headers;
  if (
    req.headers['content-type'] !== contentType ||
    req.headers['sec-fetch-site'] === 'cross-site' ||
    (origin !== undefined && URL.parse(origin)?.host !== host)
  ) {
    throw new CinemaError(403, 'Send it from the private page.');
  }
}

export class Cinema {
  readonly store: CinemaStore;
  private readonly config: CinemaConfig;
  private readonly tmdb: Tmdb | null;
  private looking: Promise<void> | null = null;
  private stopped = false;

  constructor(config: CinemaConfig) {
    this.config = config;
    this.store = new CinemaStore(join(config.dataDir, 'cinema.db'), config.backupDir);
    this.tmdb = config.tmdbToken ? new Tmdb(config.tmdbToken, config.tmdbFetch) : null;
  }

  shutdown(): void {
    this.stopped = true;
    this.store.close();
  }

  /** One line for the hub. */
  summary(): string {
    const snapshot = this.store.snapshot();
    if (!snapshot) return 'No export uploaded yet.';
    const { next, soon, someday } = queue(snapshot, this.store.locals());
    const changes = unpublishedChanges(this.live(), this.publication()).length;
    return (
      `${String(next.length + soon.length + someday.length)} films to watch. ` +
      (changes === 0
        ? 'Everything is published.'
        : `${String(changes)} change${changes === 1 ? '' : 's'} not published yet.`)
    );
  }

  /** What visitors see now: the release's own copy, written by the deploy. */
  private live(): Publication {
    return (
      readPublication(join(this.config.distDir, `films-${PUBLISHED}`)) ??
      readPublication(join(this.config.filmsDir, PUBLISHED)) ??
      EMPTY_PUBLICATION
    );
  }

  /** What the public pages are set to show at the next deploy. */
  private publication(): Publication {
    return (
      this.store.publication() ??
      readPublication(join(this.config.filmsDir, PUBLISHED)) ??
      EMPTY_PUBLICATION
    );
  }

  private unpublished(): string[] {
    return unpublishedChanges(this.live(), this.publication());
  }

  private needing(): LetterboxdFilm[] {
    const cache = readPublicCache(this.config.filmsDir);
    return this.store.needingMetadata(new Set(Object.keys(cache).filter((key) => cache[key])));
  }

  /** Starts asking TMDB about films it hasn't been asked about; the import never waits for it. */
  startLookup(): void {
    if (!this.tmdb || this.looking || !this.config.writable || this.stopped) return;
    const films = this.needing();
    if (films.length === 0) return;
    this.looking = this.tmdb
      .lookupAll(
        films,
        (film, found) => this.store.saveMetadata(film, found),
        () => this.stopped,
      )
      .catch((error: unknown) => console.error('films: the TMDB lookup stopped', error))
      .finally(() => {
        this.looking = null;
      });
  }

  /** For tests: the lookup under way, if any. */
  async settled(): Promise<void> {
    await this.looking;
  }

  // ── What the pages show ─────────────────────────────────────────────────

  private watchlistState(): unknown {
    const snapshot = this.store.snapshot();
    const locals = this.store.locals();
    const metadata = this.store.metadata();
    const { next, soon, someday } = queue(snapshot, locals);
    return {
      next: next.map((film) => film.uri),
      films: [...next, ...soon, ...someday].map((film) => {
        const local = locals.get(film.uri) ?? NO_LOCAL;
        const details = metadata.get(film.uri)?.details ?? null;
        return {
          uri: film.uri,
          title: film.title,
          year: film.year,
          priority: local.priority,
          intention: local.intention,
          intentionPublic: local.intentionPublic,
          poster: details?.posterPath ?? null,
          directors: details?.directors ?? [],
          runtime: details?.runtimeMinutes ?? null,
          overview: details?.overview ?? '',
        };
      }),
      unpublished: this.unpublished(),
      waiting: this.needing().length,
      looking: this.looking !== null,
    };
  }

  private letterboxdState(): unknown {
    const films = this.store.snapshot()?.films ?? [];
    const locals = this.store.locals();
    const metadata = this.store.metadata();
    const wanted = films.filter((film) => isQueued(film) || classify(film) === 'good');
    const withStatus = (test: (status: string, uncertain: boolean) => boolean) =>
      wanted.flatMap((film) => {
        const found = metadata.get(film.uri);
        if (!found || !test(found.status, found.uncertain)) return [];
        const details = found.details;
        return {
          uri: film.uri,
          name: filmName(film),
          match: details && filmName({ title: details.title, year: details.releaseYear }),
          tmdbId: details?.tmdbId ?? null,
        };
      });
    return {
      current: this.store.current(),
      history: this.store.history(),
      unexpected: films
        .filter((film) => classify(film) === 'unexpected')
        .map((film) => ({
          uri: film.uri,
          text: describeUnexpected(film),
          missingHeart: isMissingHeart(film),
          keep: (locals.get(film.uri) ?? NO_LOCAL).keep === true,
        })),
      watchedAndListed: films
        .filter((film) => film.watched && film.watchlistedOn !== null)
        .map(filmName),
      noMatch: withStatus((status) => status === 'none'),
      uncertain: withStatus((status, uncertain) => status === 'ok' && uncertain),
      waiting: this.needing().length,
      looking: this.looking !== null,
      canLookUp: this.tmdb !== null,
      unpublished: this.unpublished(),
    };
  }

  // ── Changes ─────────────────────────────────────────────────────────────

  private async preview(req: IncomingMessage): Promise<unknown> {
    const zip = await readBody(
      req,
      MAX_UPLOAD_BYTES,
      'That file is too big to be a Letterboxd export.',
    );
    if (zip.length < 4 || zip.readUInt32LE(0) !== 0x04034b50) {
      throw new CinemaError(422, 'Choose the ZIP from Letterboxd, as it downloaded.');
    }
    const { sha256, snapshot } = await readExport(zip);
    // Nothing below waits, so the preview and what it was compared with belong together.
    const current = this.store.current();
    const before = this.store.snapshot();
    if (
      current &&
      (current.sha256 === sha256 || JSON.stringify(before) === JSON.stringify(snapshot))
    )
      return { same: true };
    for (const [what, has] of [
      ['ratings', (film: LetterboxdFilm) => film.rating !== null],
      ['hearts', (film: LetterboxdFilm) => film.liked],
    ] as const) {
      const had = before ? before.films.some(has) : this.publication().pictures.length > 0;
      if (had && !snapshot.films.some(has)) {
        throw new CinemaError(422, `That export has no ${what} in it at all, so it was refused.`);
      }
    }
    let filename = '';
    try {
      filename = decodeURIComponent(String(req.headers['x-filename'] ?? '')).slice(0, 200);
    } catch {
      // A name only says when the export was made; without one its dates do.
    }
    const made = exportedAt(filename);
    const older =
      current !== null &&
      (made !== null && current.exportedAt !== null
        ? made < current.exportedAt
        : snapshot.latest < current.latest);
    const preview = previewImport({
      before,
      after: snapshot,
      published: this.publication(),
      locals: this.store.locals(),
      older,
    });
    const id = this.store.hold({
      sha256,
      filename,
      exportedAt: made,
      snapshot,
      confirm: preview.confirm.length > 0,
    });
    return { same: false, id, filename, latest: snapshot.latest, preview };
  }

  private async change(action: string, req: IncomingMessage): Promise<unknown> {
    if (action === 'preview') {
      requireOwnPage(req, 'application/octet-stream');
      return this.preview(req);
    }
    requireOwnPage(req, 'application/json');
    let body: Record<string, unknown>;
    try {
      const text = (await readBody(req, 8192, 'Too much data.')).toString('utf8');
      body = JSON.parse(text) as Record<string, unknown>;
      if (typeof body !== 'object' || body === null) throw new SyntaxError();
    } catch (error) {
      if (error instanceof CinemaError) throw error;
      throw new CinemaError(400, 'Expected JSON.');
    }
    const { store } = this;
    switch (action) {
      case 'apply':
        store.apply(Number(body['id']), body['confirmed'] === true, this.publication());
        console.log(JSON.stringify({ event: 'letterboxd_import', id: body['id'] }));
        this.startLookup();
        return this.letterboxdState();
      case 'discard':
        store.discard(Number(body['id']));
        return this.letterboxdState();
      case 'undo':
        store.undo(Number(body['id']));
        console.log(JSON.stringify({ event: 'letterboxd_undo', id: body['id'] }));
        return this.letterboxdState();
      case 'keep':
        store.setKeep(body['uri'], body['keep']);
        return this.letterboxdState();
      case 'lookup':
        if (!this.tmdb) throw new CinemaError(503, 'There is no TMDB key on this server.');
        this.startLookup();
        return this.letterboxdState();
      case 'match':
        await this.match(body['uri'], body['tmdbId']);
        return this.letterboxdState();
      case 'priority':
        store.setPriority(body['uri'], body['priority'], body['replace']);
        return this.queueReply();
      case 'move':
        store.move(body['uri'], body['by']);
        return this.queueReply();
      case 'intention':
        store.setIntention(body['uri'], body['text'], body['public']);
        return this.queueReply();
      default:
        throw new CinemaError(404, 'Not found.');
    }
  }

  private queueReply(): unknown {
    const { next } = queue(this.store.snapshot(), this.store.locals());
    return { next: next.map((film) => film.uri), unpublished: this.unpublished() };
  }

  /** The owner's own match for a film TMDB's search got wrong, or none at all (an empty id). */
  private async match(uri: unknown, tmdbId: unknown): Promise<void> {
    const film = this.store.snapshot()?.films.find((entry) => entry.uri === uri);
    if (!film) throw new CinemaError(404, 'That film isn’t in the export any more.');
    const id = Number(tmdbId);
    if (!Number.isInteger(id) || id <= 0) throw new CinemaError(400, 'A TMDB id is a number.');
    if (!this.tmdb) throw new CinemaError(503, 'There is no TMDB key on this server.');
    let details;
    try {
      details = await this.tmdb.byId(id);
    } catch {
      throw new CinemaError(502, 'TMDB isn’t answering. Try again later.');
    }
    if (!details) throw new CinemaError(404, `TMDB has no film numbered ${String(id)}.`);
    this.store.saveMetadata(film, { status: 'ok', manual: true, uncertain: false, details });
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      // Refused before the body was read: don't keep the connection for the rest of it.
      if (!req.readableEnded && req.method === 'POST') res.setHeader('connection', 'close');
      res.writeHead(status, { ...NO_STORE, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const { pathname } = url;
    try {
      const get = req.method === 'GET' || req.method === 'HEAD';
      if (get && (pathname === WATCHLIST_PAGE || pathname === LETTERBOXD_PAGE)) {
        res.writeHead(200, { ...NO_STORE, 'content-type': 'text/html; charset=utf-8' });
        res.end(renderCinemaPage(pathname));
        return;
      }
      const file = pathname.startsWith(`${PREFIX}static/`)
        ? pathname.slice(`${PREFIX}static/`.length)
        : '';
      const type = Object.hasOwn(STATIC, file) ? STATIC[file] : undefined;
      if (get && type) {
        res.writeHead(200, { ...NO_STORE, 'content-type': type });
        res.end(await readFile(join(STATIC_DIR, file)));
        return;
      }
      const action = pathname.startsWith(`${PREFIX}api/`)
        ? pathname.slice(`${PREFIX}api/`.length)
        : '';
      if (get && action === 'watchlist') return reply(200, this.watchlistState());
      if (get && action === 'letterboxd') return reply(200, this.letterboxdState());
      if (req.method !== 'POST' || action === '') throw new CinemaError(404, 'Not found.');
      if (!this.config.writable) throw new CinemaError(503, 'This server can’t make changes.');
      reply(200, await this.change(action, req));
    } catch (error) {
      if (!(error instanceof CinemaError)) throw error;
      reply(error.status, { error: error.message, ...error.detail });
    }
  }
}
