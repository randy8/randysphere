import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CinemaError, filmName, type LetterboxdFilm, type Snapshot } from './export.ts';
import type { Basis, Feedback, FeedbackMark, TasteDocument, TasteRun } from './taste.ts';
import {
  classify,
  isQueued,
  NEXT_LIMIT,
  NO_LOCAL,
  PRIORITIES,
  publicationOf,
  queue,
  type Local,
  type Priority,
  type Publication,
} from './library.ts';

/**
 * private/cinema/cinema.db, the same conventions as lab/store.ts (Node's
 * built-in driver, WAL, numbered append-only migrations).
 *
 * Two kinds of data that never mix. Letterboxd's: each import keeps its
 * whole export as one immutable snapshot, and `state.import_id` says which
 * is in use, so applying or undoing an import is one changed number. The
 * owner's (`local`, and TMDB matches in `metadata`): keyed by a film's
 * Letterboxd link, never touched by an import except to renumber Next.
 */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE imports (
    -- Never reused: an old preview's button must not apply a newer file.
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256      TEXT NOT NULL,
    filename    TEXT NOT NULL,
    exported_at TEXT,
    latest      TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'undone')),
    -- The import in use when this one was read: what its preview compared
    -- with, and what undoing it goes back to.
    based_on    INTEGER REFERENCES imports (id),
    -- Unused since imports stopped asking first (2027-01-02); always 0.
    confirm     INTEGER NOT NULL,
    -- NULL once it's too old to go back to.
    snapshot    TEXT,
    created_at  INTEGER NOT NULL,
    applied_at  INTEGER
  );
  CREATE TABLE state (
    id        INTEGER PRIMARY KEY CHECK (id = 1),
    import_id INTEGER REFERENCES imports (id),
    -- The public films as they were before the first import, for undoing it.
    baseline  TEXT
  );
  INSERT INTO state (id) VALUES (1);
  CREATE TABLE local (
    uri              TEXT PRIMARY KEY,
    -- For reading the table by eye; the link is the identity.
    name             TEXT NOT NULL,
    priority         TEXT NOT NULL CHECK (priority IN ('next', 'soon', 'someday')),
    position         INTEGER,
    intention        TEXT NOT NULL,
    intention_public INTEGER NOT NULL,
    -- Unused since the rating alone decides what is on Pictures (2027-01-02).
    keep             INTEGER,
    updated_at       INTEGER NOT NULL
  );
  CREATE TABLE metadata (
    uri        TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    -- ok, none (TMDB has no such film), failed (TMDB didn't answer: tried again).
    status     TEXT NOT NULL CHECK (status IN ('ok', 'none', 'failed')),
    tmdb_id    INTEGER,
    -- This and uncertain are unused since only exact matches count (2027-01-02).
    manual     INTEGER NOT NULL DEFAULT 0,
    uncertain  INTEGER NOT NULL DEFAULT 0,
    data       TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  // Only an exact title is a match now; the near ones saved before are not.
  `
  UPDATE metadata SET status = 'none', tmdb_id = NULL, data = NULL, uncertain = 0
   WHERE uncertain = 1 AND manual = 0;
  `,
  // What Claude Code made of the reviews (taste.ts). Never written by an import.
  `
  CREATE TABLE taste_runs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    mode       TEXT NOT NULL,
    method     TEXT NOT NULL,
    import_id  INTEGER,
    -- The ratings, hearts and watchlist it was made from, to tell what changed since.
    basis      TEXT NOT NULL,
    -- The whole profile, recommendations and priorities, kept for good.
    document   TEXT NOT NULL
  );
  CREATE TABLE taste_reviews (
    uri    TEXT PRIMARY KEY,
    hash   TEXT NOT NULL,
    mark   TEXT NOT NULL,
    run_id INTEGER NOT NULL
  );
  -- Each change is a new row; the newest for a film is how things stand.
  CREATE TABLE taste_feedback (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    film  TEXT NOT NULL,
    marks TEXT NOT NULL,
    note  TEXT NOT NULL,
    at    INTEGER NOT NULL
  );
  `,
];

/** Applied snapshots kept to go back to, the one in use included. */
const KEEP_SNAPSHOTS = 6;
const KEEP_BACKUPS = 20;
export const MAX_INTENTION = 200;

export interface Details {
  readonly tmdbId: number;
  readonly title: string;
  readonly originalTitle: string;
  readonly releaseYear: number | null;
  readonly directors: readonly string[];
  readonly runtimeMinutes: number | null;
  readonly countries: readonly string[];
  readonly originalLanguage: string | null;
  readonly genres: readonly string[];
  readonly posterPath: string | null;
  readonly overview: string;
}

export interface Metadata {
  readonly status: 'ok' | 'none' | 'failed';
  readonly details: Details | null;
}

export interface ImportRow {
  readonly id: number;
  readonly sha256: string;
  readonly filename: string;
  readonly exportedAt: string | null;
  readonly latest: string;
  readonly status: 'pending' | 'applied' | 'undone';
  readonly basedOn: number | null;
  readonly appliedAt: number | null;
}

type SqlRow = Record<string, string | number | null>;

export class CinemaStore {
  private readonly db: DatabaseSync;
  private readonly backupDir: string | null;
  private readonly now: () => number;
  /** The snapshot in use, parsed once per import. */
  private cached: {
    readonly id: number;
    readonly version: number;
    readonly snapshot: Snapshot;
  } | null = null;

  constructor(path: string, backupDir: string | null = null, now: () => number = Date.now) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.backupDir = backupDir;
    this.now = now;
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.transaction(() => {
      const version = Number(this.one('PRAGMA user_version')?.['user_version'] ?? 0);
      for (const migration of MIGRATIONS.slice(version)) this.db.exec(migration);
      if (version < MIGRATIONS.length) {
        this.db.exec(`PRAGMA user_version = ${String(MIGRATIONS.length)}`);
      }
    });
  }

  close(): void {
    this.db.close();
  }

  private one(sql: string, ...values: (string | number | null)[]): SqlRow | undefined {
    return this.db.prepare(sql).get(...values) as SqlRow | undefined;
  }
  private all(sql: string, ...values: (string | number | null)[]): SqlRow[] {
    return this.db.prepare(sql).all(...values) as SqlRow[];
  }
  private run(sql: string, ...values: (string | number | null)[]): number {
    return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** A consistent copy of the database (VACUUM INTO), before anything that replaces a lot at once. */
  backup(): string | null {
    if (this.backupDir === null) return null;
    mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const file = join(this.backupDir, `cinema-${stamp}.db`);
    this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const old = readdirSync(this.backupDir)
      .filter((name) => /^cinema-.*\.db$/.test(name))
      .sort()
      .slice(0, -KEEP_BACKUPS);
    for (const name of old) rmSync(join(this.backupDir, name));
    return file;
  }

  // ── Imports ─────────────────────────────────────────────────────────────

  private importRow(row: SqlRow | undefined): ImportRow | null {
    if (!row) return null;
    return {
      id: Number(row['id']),
      sha256: String(row['sha256']),
      filename: String(row['filename']),
      exportedAt: row['exported_at'] === null ? null : String(row['exported_at']),
      latest: String(row['latest']),
      status: String(row['status']) as ImportRow['status'],
      basedOn: row['based_on'] === null ? null : Number(row['based_on']),
      appliedAt: row['applied_at'] === null ? null : Number(row['applied_at']),
    };
  }

  current(): ImportRow | null {
    return this.importRow(this.one('SELECT i.* FROM imports i JOIN state s ON s.import_id = i.id'));
  }

  snapshot(): Snapshot | null {
    const id = this.one('SELECT import_id FROM state')?.['import_id'];
    if (typeof id !== 'number') return null;
    // Moves when another process wrote to the database (films:taste reviews).
    const version = Number(this.one('PRAGMA data_version')?.['data_version'] ?? 0);
    if (this.cached?.id !== id || this.cached.version !== version) {
      this.cached = { id, version, snapshot: this.readSnapshot(id) };
    }
    return this.cached.snapshot;
  }

  private readSnapshot(id: number): Snapshot {
    const text = this.one('SELECT snapshot FROM imports WHERE id = ?', id)?.['snapshot'];
    if (typeof text !== 'string') {
      throw new CinemaError(409, 'That import is too old to go back to.');
    }
    return JSON.parse(text) as Snapshot;
  }

  /** Writes down an export that was read, for `apply` to put in use. One at a time. */
  hold(held: {
    readonly sha256: string;
    readonly filename: string;
    readonly exportedAt: string | null;
    readonly snapshot: Snapshot;
  }): number {
    return this.transaction(() => {
      this.run("DELETE FROM imports WHERE status = 'pending'");
      return this.run(
        `INSERT INTO imports
           (sha256, filename, exported_at, latest, status, based_on, confirm, snapshot, created_at)
         VALUES (?, ?, ?, ?, 'pending', (SELECT import_id FROM state), 0, ?, ?)`,
        held.sha256,
        held.filename,
        held.exportedAt,
        held.snapshot.latest,
        JSON.stringify(held.snapshot),
        this.now(),
      );
    });
  }

  /**
   * Puts a held import in use: all of it, in one transaction, or none.
   * `published` is what the public pages are set to show just before.
   */
  apply(id: number, published: Publication): void {
    this.backup();
    this.transaction(() => {
      const held = this.importRow(
        this.one("SELECT * FROM imports WHERE id = ? AND status = 'pending'", id),
      );
      const state = this.one('SELECT import_id, baseline FROM state');
      if (!held || held.basedOn !== (state?.['import_id'] ?? null)) {
        throw new CinemaError(409, 'Another import got there first. Choose the ZIP again.');
      }
      const before = this.snapshot();
      const after = this.readSnapshot(id);
      const locals = this.locals();
      // A film back on the watchlist gets its old priority back, but joins
      // the end of Next: it never pushes out one the owner put there since.
      const wasQueued = new Set((before?.films ?? []).filter(isQueued).map((film) => film.uri));
      const next = queue(after, locals).next;
      const ordered = [
        ...next.filter((film) => wasQueued.has(film.uri)),
        ...next.filter((film) => !wasQueued.has(film.uri)),
      ];
      ordered.forEach((film, index) => {
        this.saveLocal(film, { position: index + 1 });
      });
      if (before === null && (state?.['baseline'] ?? null) === null) {
        this.run('UPDATE state SET baseline = ?', JSON.stringify(published));
      }
      this.run(
        "UPDATE imports SET status = 'applied', applied_at = ? WHERE id = ?",
        this.now(),
        id,
      );
      this.run('UPDATE state SET import_id = ?', id);
      this.run(
        `UPDATE imports SET snapshot = NULL WHERE id NOT IN
           (SELECT id FROM imports WHERE status = 'applied' ORDER BY applied_at DESC, id DESC LIMIT ?)`,
        KEEP_SNAPSHOTS,
      );
    });
  }

  /** Back to the import before the one in use. Priorities and notes stay as they are. */
  undo(id: number): void {
    this.backup();
    this.transaction(() => {
      const current = this.current();
      if (current?.id !== id) {
        throw new CinemaError(409, 'That isn’t the import in use any more. Reload the page.');
      }
      if (current.basedOn !== null) this.readSnapshot(current.basedOn);
      this.run('UPDATE state SET import_id = ?', current.basedOn);
      this.run("UPDATE imports SET status = 'undone' WHERE id = ?", id);
    });
  }

  history(limit = 10): ImportRow[] {
    return this.all(
      "SELECT * FROM imports WHERE status != 'pending' ORDER BY applied_at DESC, id DESC LIMIT ?",
      limit,
    ).flatMap((row) => this.importRow(row) ?? []);
  }

  // ── The owner's own data ────────────────────────────────────────────────

  locals(): Map<string, Local> {
    return new Map(
      this.all('SELECT * FROM local').map((row) => [
        String(row['uri']),
        {
          priority: String(row['priority']) as Priority,
          position: row['position'] === null ? null : Number(row['position']),
          intention: String(row['intention']),
          intentionPublic: row['intention_public'] === 1,
        },
      ]),
    );
  }

  private saveLocal(film: LetterboxdFilm, change: Partial<Local>): void {
    const next = { ...NO_LOCAL, ...this.locals().get(film.uri), ...change };
    this.run(
      `INSERT OR REPLACE INTO local
         (uri, name, priority, position, intention, intention_public, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      film.uri,
      filmName(film),
      next.priority,
      next.position,
      next.intention,
      next.intentionPublic ? 1 : 0,
      this.now(),
    );
  }

  private queued(uri: unknown): LetterboxdFilm {
    const film = this.snapshot()?.films.find((entry) => entry.uri === uri);
    if (!film || !isQueued(film)) {
      throw new CinemaError(404, 'That film isn’t on the watchlist any more. Reload the page.');
    }
    return film;
  }

  private renumber(films: readonly LetterboxdFilm[]): void {
    films.forEach((film, index) => {
      this.saveLocal(film, { position: index + 1 });
    });
  }

  /**
   * Next holds five. A sixth is refused with the five in it, and goes in
   * only with `replace`, the one the owner chose to move to Soon.
   */
  setPriority(uri: unknown, priority: unknown, replace: unknown = null): void {
    this.transaction(() => {
      const level = PRIORITIES.find((p) => p === priority);
      if (level === undefined) throw new CinemaError(400, 'Choose next, soon or someday.');
      const film = this.queued(uri);
      const others = queue(this.snapshot(), this.locals()).next.filter((f) => f.uri !== film.uri);
      if (level !== 'next') {
        this.saveLocal(film, { priority: level });
        return;
      }
      if (this.locals().get(film.uri)?.priority === 'next') return;
      const leaving = others.find((f) => f.uri === replace);
      if (leaving) this.saveLocal(leaving, { priority: 'soon' });
      const staying = others.filter((f) => f !== leaving);
      if (staying.length >= NEXT_LIMIT) {
        throw new CinemaError(409, `Next already has ${String(NEXT_LIMIT)} films.`, {
          full: staying.map((f) => ({ uri: f.uri, name: filmName(f) })),
        });
      }
      this.saveLocal(film, { priority: 'next' });
      this.renumber([...staying, film]);
    });
  }

  move(uri: unknown, by: unknown): void {
    this.transaction(() => {
      const next = [...queue(this.snapshot(), this.locals()).next];
      const from = next.findIndex((film) => film.uri === uri);
      const to = from + (by === 'up' ? -1 : by === 'down' ? 1 : Number.NaN);
      const [film, other] = [next[from], next[to]];
      if (!film) throw new CinemaError(404, 'That film isn’t in Next any more. Reload the page.');
      if (Number.isNaN(to)) throw new CinemaError(400, 'Move it up or down.');
      if (!other) return;
      [next[from], next[to]] = [other, film];
      this.renumber(next);
    });
  }

  setIntention(uri: unknown, text: unknown, isPublic: unknown): void {
    if (typeof text !== 'string' || typeof isPublic !== 'boolean') {
      throw new CinemaError(400, 'Expected the note and whether it is public.');
    }
    // One plain line: no line breaks, no control characters.
    const intention = text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    if (intention.length > MAX_INTENTION) {
      throw new CinemaError(400, `Keep it under ${String(MAX_INTENTION)} characters.`);
    }
    this.transaction(() => {
      this.saveLocal(this.queued(uri), {
        intention,
        // Clearing a note clears its permission too: the next one starts private.
        intentionPublic: isPublic && intention !== '',
      });
    });
  }

  /**
   * Puts suggested films where they were suggested, all at once. Only films
   * still in Someday move: one the owner has placed stays. What doesn't fit
   * in Next goes to Soon. Returns how many moved.
   */
  arrange(
    suggested: readonly { readonly uri: string; readonly column: 'next' | 'soon' }[],
  ): number {
    return this.transaction(() => {
      const { next, someday } = queue(this.snapshot(), this.locals());
      const waiting = new Map(someday.map((film) => [film.uri, film]));
      const nextNow = [...next];
      let moved = 0;
      for (const { uri, column } of suggested) {
        const film = waiting.get(uri);
        if (!film) continue;
        const fits = column === 'next' && nextNow.length < NEXT_LIMIT;
        this.saveLocal(film, { priority: fits ? 'next' : 'soon' });
        if (fits) nextNow.push(film);
        moved += 1;
      }
      this.renumber(nextNow);
      return moved;
    });
  }

  // ── Taste ───────────────────────────────────────────────────────────────

  /** Adds the reviews to an import made before they were read. Changes nothing else. */
  addReviews(sha256: string, reviews: NonNullable<Snapshot['reviews']>): boolean {
    return this.transaction(() => {
      const current = this.current();
      const snapshot = this.snapshot();
      if (current?.sha256 !== sha256 || !snapshot || snapshot.reviews) return false;
      this.run(
        'UPDATE imports SET snapshot = ? WHERE id = ?',
        JSON.stringify({ ...snapshot, reviews }),
        current.id,
      );
      this.cached = null;
      return true;
    });
  }

  private tasteRun(row: SqlRow): TasteRun {
    return {
      id: Number(row['id']),
      createdAt: Number(row['created_at']),
      mode: String(row['mode']) as TasteRun['mode'],
      method: String(row['method']),
      basis: JSON.parse(String(row['basis'])) as Basis,
      document: JSON.parse(String(row['document'])) as TasteDocument,
    };
  }

  /** Oldest first; the last is in use. */
  tasteRuns(): TasteRun[] {
    return this.all('SELECT * FROM taste_runs ORDER BY id').map((row) => this.tasteRun(row));
  }

  latestTaste(): TasteRun | null {
    const row = this.one('SELECT * FROM taste_runs ORDER BY id DESC LIMIT 1');
    return row ? this.tasteRun(row) : null;
  }

  /** What each review was read as, by its link. */
  reviewMarks(): Map<string, { readonly hash: string; readonly mark: string }> {
    return new Map(
      this.all('SELECT * FROM taste_reviews').map((row) => [
        String(row['uri']),
        { hash: String(row['hash']), mark: String(row['mark']) },
      ]),
    );
  }

  /** One analysis, all of it or none. `expected` is the run it was worked out from. */
  saveTaste(
    run: Omit<TasteRun, 'id' | 'createdAt'>,
    marks: ReadonlyMap<string, { readonly hash: string; readonly mark: string }>,
    expected: number | null,
  ): number {
    this.backup();
    return this.transaction(() => {
      if ((this.latestTaste()?.id ?? null) !== expected) {
        throw new CinemaError(409, 'Another analysis was saved meanwhile. Nothing was changed.');
      }
      const id = this.run(
        `INSERT INTO taste_runs (created_at, mode, method, import_id, basis, document)
         VALUES (?, ?, ?, (SELECT import_id FROM state), ?, ?)`,
        this.now(),
        run.mode,
        run.method,
        JSON.stringify(run.basis),
        JSON.stringify(run.document),
      );
      const before = this.reviewMarks();
      for (const uri of before.keys()) {
        if (!marks.has(uri)) this.run('DELETE FROM taste_reviews WHERE uri = ?', uri);
      }
      for (const [uri, { hash, mark }] of marks) {
        const was = before.get(uri);
        if (was?.hash === hash && was.mark === mark) continue;
        this.run('INSERT OR REPLACE INTO taste_reviews VALUES (?, ?, ?, ?)', uri, hash, mark, id);
      }
      return id;
    });
  }

  feedback(): Map<string, Feedback> {
    return new Map(
      this.all('SELECT * FROM taste_feedback ORDER BY id').map((row) => [
        String(row['film']),
        {
          marks: JSON.parse(String(row['marks'])) as FeedbackMark[],
          note: String(row['note']),
          at: Number(row['at']),
        },
      ]),
    );
  }

  saveFeedback(film: string, marks: readonly FeedbackMark[], note: string): void {
    this.run(
      'INSERT INTO taste_feedback (film, marks, note, at) VALUES (?, ?, ?, ?)',
      film,
      JSON.stringify(marks),
      note,
      this.now(),
    );
  }

  // ── Publication ─────────────────────────────────────────────────────────

  /** What the public pages should show, or null if nothing was ever imported. */
  publication(): Publication | null {
    const snapshot = this.snapshot();
    if (snapshot) return publicationOf(snapshot, this.locals());
    const baseline = this.one('SELECT baseline FROM state')?.['baseline'];
    return typeof baseline === 'string' ? (JSON.parse(baseline) as Publication) : null;
  }

  // ── TMDB ────────────────────────────────────────────────────────────────

  metadata(): Map<string, Metadata> {
    return new Map(
      this.all('SELECT * FROM metadata').map((row) => [
        String(row['uri']),
        {
          status: String(row['status']) as Metadata['status'],
          details: typeof row['data'] === 'string' ? (JSON.parse(row['data']) as Details) : null,
        },
      ]),
    );
  }

  saveMetadata(film: LetterboxdFilm, found: Metadata): void {
    this.run(
      `INSERT OR REPLACE INTO metadata
         (uri, name, status, tmdb_id, data, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      film.uri,
      filmName(film),
      found.status,
      found.details?.tmdbId ?? null,
      found.details === null ? null : JSON.stringify(found.details),
      this.now(),
    );
  }

  /**
   * Films a page needs details for: the watchlist, Great and Good. A film
   * with neither heart nor stars is never looked up. Nor is one with an
   * answer already, here or in the site's own cache (`known`).
   */
  needingMetadata(known: ReadonlySet<string>): LetterboxdFilm[] {
    const metadata = this.metadata();
    return (this.snapshot()?.films ?? []).filter((film) => {
      const kind = classify(film);
      const wanted = isQueued(film) || kind === 'great' || kind === 'good';
      const status = metadata.get(film.uri)?.status;
      return wanted && status !== 'ok' && status !== 'none' && !known.has(filmName(film));
    });
  }
}
