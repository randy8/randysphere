import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Usage } from './config.ts';
import {
  CATEGORIES,
  PRIORITIES,
  readStoredResult,
  type Category,
  type Priority,
  type RollAnalysis,
} from './schema.ts';
import { PLACEMENTS, type Placement, type RollRanking } from './ranking.ts';

/**
 * private/lab/lab.db: analyses, the job queue, every API call's usage and
 * cost, the owner's review state and its history, and the aesthetic
 * profile's versions. Node's built-in driver, the same conventions as
 * quiz/db.ts: WAL, numbered append-only migrations in user_version.
 *
 * What can be regenerated and what can't: analyses and jobs can be re-run
 * (at a price); reviews, review_events and profile_versions are the
 * owner's own judgment and can't. Nothing here deletes or rewrites them:
 * analyses are append-only, events are append-only, a profile edit or
 * rollback is a new version. An existing database is backed up before any
 * migration runs (openDatabase).
 *
 * Reviews are keyed by sourceId (the SHA-256 of the original scan), not
 * by roll or analysis, so a frame's review survives a re-analysis, a move
 * between rolls, or a re-ingest, exactly as photos.yaml entries do.
 */

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE analyses (
    id               INTEGER PRIMARY KEY,
    roll_key         TEXT NOT NULL,
    input_hash       TEXT NOT NULL,
    analysis_version INTEGER NOT NULL,
    model            TEXT NOT NULL,
    -- Frame labels mapped to sourceIds, in the order sent.
    frames_json      TEXT NOT NULL,
    result_json      TEXT NOT NULL,
    cost_usd         REAL,
    created_at       INTEGER NOT NULL
  );
  CREATE INDEX analyses_by_roll ON analyses (roll_key, id);

  -- One row per roll ever queued; the latest state of its most recent job.
  CREATE TABLE jobs (
    roll_key    TEXT PRIMARY KEY,
    status      TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    input_hash  TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    error       TEXT,
    not_before  INTEGER NOT NULL DEFAULT 0,
    queued_at   INTEGER NOT NULL,
    started_at  INTEGER,
    finished_at INTEGER
  );

  -- Every API call, successful or not, with what it was billed.
  CREATE TABLE calls (
    id                 INTEGER PRIMARY KEY,
    roll_key           TEXT NOT NULL,
    model              TEXT NOT NULL,
    ok                 INTEGER NOT NULL,
    error              TEXT,
    frames             INTEGER NOT NULL,
    input_tokens       INTEGER NOT NULL,
    output_tokens      INTEGER NOT NULL,
    cache_read_tokens  INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL,
    cost_usd           REAL,
    duration_ms        INTEGER NOT NULL,
    at                 INTEGER NOT NULL
  );

  CREATE TABLE reviews (
    source_id  TEXT PRIMARY KEY,
    status     TEXT NOT NULL DEFAULT 'todo'
               CHECK (status IN ('todo', 'edited', 'skipped', 'completed')),
    category   TEXT,
    priority   TEXT,
    notes      TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );
  `,
  // 2: feedback history, the aesthetic profile, spending safeguards.
  `
  -- Which profile an analysis used, and its hash without the profile, so
  -- "stale" (the roll, brief, model or schema changed) and "older
  -- profile" (only the profile changed) can be told apart.
  ALTER TABLE analyses ADD COLUMN base_hash TEXT;
  ALTER TABLE analyses ADD COLUMN profile_version INTEGER;

  ALTER TABLE jobs ADD COLUMN estimate_usd REAL;

  -- A call is recorded as 'pending' before it is sent, at its estimate,
  -- so concurrent calls count against the limits; then settled to 'ok' or
  -- 'failed' with what was billed, or 'unknown' when a process stopped
  -- mid-call (counted at its estimate, conservatively).
  ALTER TABLE calls ADD COLUMN kind TEXT NOT NULL DEFAULT 'roll';
  ALTER TABLE calls ADD COLUMN state TEXT NOT NULL DEFAULT 'ok';
  ALTER TABLE calls ADD COLUMN estimate_usd REAL;
  UPDATE calls SET state = CASE WHEN ok = 1 THEN 'ok' ELSE 'failed' END;

  -- Explicit feedback, current state. null = not given (never "negative").
  ALTER TABLE reviews ADD COLUMN aesthetic TEXT;   -- agree | disagree: the AI's judgment of the picture
  ALTER TABLE reviews ADD COLUMN advice TEXT;      -- useful | not_useful: its editing advice
  ALTER TABLE reviews ADD COLUMN reason TEXT NOT NULL DEFAULT '';
  -- The notes and reason as last written to review_events, so autosaves
  -- don't each become an event.
  ALTER TABLE reviews ADD COLUMN notes_logged TEXT NOT NULL DEFAULT '';
  ALTER TABLE reviews ADD COLUMN reason_logged TEXT NOT NULL DEFAULT '';
  UPDATE reviews SET notes_logged = notes;

  -- Append-only: every meaningful change to a review, with the analysis
  -- and profile that were current when it was made.
  CREATE TABLE review_events (
    id               INTEGER PRIMARY KEY,
    source_id        TEXT NOT NULL,
    roll_key         TEXT,
    field            TEXT NOT NULL,
    old_value        TEXT,
    new_value        TEXT,
    analysis_id      INTEGER,
    analysis_version INTEGER,
    profile_version  INTEGER,
    at               INTEGER NOT NULL
  );
  CREATE INDEX review_events_by_source ON review_events (source_id, id);

  -- Append-only: the approved profile is the highest version. A rollback
  -- is a new version with an old body. events_through is the last
  -- review_events id the owner had seen summarized when approving it.
  CREATE TABLE profile_versions (
    version        INTEGER PRIMARY KEY,
    body           TEXT NOT NULL,
    note           TEXT NOT NULL DEFAULT '',
    source         TEXT NOT NULL CHECK (source IN ('manual', 'suggestion', 'rollback')),
    based_on       INTEGER,
    events_through INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL
  );

  -- "Suggest profile update" answers: proposals, never applied by themselves.
  CREATE TABLE profile_proposals (
    id             INTEGER PRIMARY KEY,
    based_on       INTEGER,
    body           TEXT NOT NULL,
    rationale      TEXT NOT NULL,
    events_through INTEGER NOT NULL,
    status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'accepted', 'rejected')),
    created_at     INTEGER NOT NULL
  );
  `,
  // 3: roll uploads (uploads.ts). An import is one roll: its files arrive
  // in numbered pieces, each recorded only once it is on disk, so an
  // interrupted upload resumes by sending only what's missing.
  `
  CREATE TABLE imports (
    id          TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    slug        TEXT NOT NULL,
    film_stock  TEXT NOT NULL DEFAULT '',
    notes       TEXT NOT NULL DEFAULT '',
    state       TEXT NOT NULL CHECK (state IN ('uploading', 'queued', 'extracting', 'importing',
                  'done', 'failed', 'cancelled', 'expired')),
    stage       TEXT NOT NULL DEFAULT '',
    done        INTEGER NOT NULL DEFAULT 0,
    total       INTEGER NOT NULL DEFAULT 0,
    message     TEXT NOT NULL DEFAULT '',
    report_json TEXT NOT NULL DEFAULT '{}',
    photos      INTEGER NOT NULL DEFAULT 0,
    dismissed   INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX imports_active ON imports (fingerprint)
    WHERE state IN ('uploading', 'queued', 'extracting', 'importing', 'failed');
  CREATE TABLE import_files (
    import_id  TEXT NOT NULL REFERENCES imports (id),
    idx        INTEGER NOT NULL,
    name       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    chunk_size INTEGER NOT NULL,
    chunks     INTEGER NOT NULL,
    PRIMARY KEY (import_id, idx)
  );
  CREATE TABLE import_chunks (
    import_id TEXT NOT NULL,
    file_idx  INTEGER NOT NULL,
    chunk     INTEGER NOT NULL,
    PRIMARY KEY (import_id, file_idx, chunk)
  );
  `,
  // 4: rankings (ranking.ts). Append-only, like analyses: the first ranking
  // and every revision are kept. The owner's own placements live with their
  // reviews, never in a ranking.
  `
  CREATE TABLE rankings (
    id              INTEGER PRIMARY KEY,
    roll_key        TEXT NOT NULL,
    analysis_id     INTEGER NOT NULL REFERENCES analyses (id),
    input_hash      TEXT NOT NULL,
    ranking_version INTEGER NOT NULL,
    profile_version INTEGER,
    model           TEXT NOT NULL,
    result_json     TEXT NOT NULL,
    cost_usd        REAL,
    created_at      INTEGER NOT NULL
  );
  CREATE INDEX rankings_by_roll ON rankings (roll_key, id);
  ALTER TABLE reviews ADD COLUMN scanned_rank TEXT;   -- top | upper | middle | lower
  ALTER TABLE reviews ADD COLUMN potential_rank TEXT;
  `,
];

/**
 * Opens (creating) a database and brings it up to date. An existing
 * database behind the current schema is copied to `backupDir` first
 * (VACUUM INTO: a consistent snapshot), so a migration can never be the
 * thing that loses the owner's reviews.
 */
export function openDatabase(path: string, backupDir?: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (row.user_version > 0 && row.user_version < MIGRATIONS.length && backupDir) {
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(backupDir, `pre-migration-v${String(row.user_version)}-${stamp}.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  }
  for (let version = row.user_version; version < MIGRATIONS.length; version += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version] ?? '');
      db.exec(`PRAGMA user_version = ${String(version + 1)}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return db;
}

export const SCHEMA_VERSION = MIGRATIONS.length;

export const REVIEW_STATUSES = ['todo', 'edited', 'skipped', 'completed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const AESTHETIC_VERDICTS = ['agree', 'disagree'] as const;
export type AestheticVerdict = (typeof AESTHETIC_VERDICTS)[number];
export const ADVICE_VERDICTS = ['useful', 'not_useful'] as const;
export type AdviceVerdict = (typeof ADVICE_VERDICTS)[number];
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type CallState = 'pending' | 'ok' | 'failed' | 'unknown';

export interface StoredAnalysis {
  readonly id: number;
  readonly rollKey: string;
  readonly inputHash: string;
  /** null on analyses from before profiles existed: always stale. */
  readonly baseHash: string | null;
  readonly profileVersion: number | null;
  readonly analysisVersion: number;
  readonly model: string;
  /** label → sourceId, in the order sent. */
  readonly frames: readonly { readonly label: string; readonly sourceId: string }[];
  readonly result: RollAnalysis;
  readonly costUsd: number | null;
  readonly createdAt: number;
}

export interface StoredRanking {
  readonly id: number;
  readonly rollKey: string;
  /** The analysis it read; its labels are that analysis's. */
  readonly analysisId: number;
  readonly inputHash: string;
  readonly rankingVersion: number;
  readonly profileVersion: number | null;
  readonly model: string;
  readonly result: RollRanking;
  readonly costUsd: number | null;
  readonly createdAt: number;
}

export interface Job {
  readonly rollKey: string;
  readonly status: JobStatus;
  readonly inputHash: string;
  readonly attempts: number;
  readonly error: string | null;
  readonly notBefore: number;
  readonly estimateUsd: number | null;
  readonly queuedAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export interface Review {
  readonly sourceId: string;
  readonly status: ReviewStatus;
  readonly category: Category | null;
  readonly priority: Priority | null;
  readonly notes: string;
  readonly aesthetic: AestheticVerdict | null;
  readonly advice: AdviceVerdict | null;
  readonly reason: string;
  /** Where the owner places the frame in its roll; null = no opinion given. */
  readonly scannedRank: Placement | null;
  readonly potentialRank: Placement | null;
  readonly updatedAt: number;
}

export interface ReviewPatch {
  readonly status?: ReviewStatus;
  readonly category?: Category | null;
  readonly priority?: Priority | null;
  readonly notes?: string;
  readonly aesthetic?: AestheticVerdict | null;
  readonly advice?: AdviceVerdict | null;
  readonly reason?: string;
  readonly scannedRank?: Placement | null;
  readonly potentialRank?: Placement | null;
  /**
   * Whether notes and reason are final (the field lost focus, or the owner
   * moved on) and so belong in the history. Autosaves while typing aren't.
   */
  readonly commit?: boolean;
}

export interface ReviewEvent {
  readonly id: number;
  readonly sourceId: string;
  readonly rollKey: string | null;
  readonly field: string;
  readonly oldValue: string | null;
  readonly newValue: string | null;
  readonly analysisId: number | null;
  readonly analysisVersion: number | null;
  readonly profileVersion: number | null;
  readonly at: number;
}

export interface ProfileVersion {
  readonly version: number;
  readonly body: string;
  readonly note: string;
  readonly source: 'manual' | 'suggestion' | 'rollback';
  readonly basedOn: number | null;
  readonly eventsThrough: number;
  readonly createdAt: number;
}

export interface ProfileProposal {
  readonly id: number;
  readonly basedOn: number | null;
  readonly body: string;
  readonly rationale: string;
  readonly eventsThrough: number;
  readonly status: 'pending' | 'accepted' | 'rejected';
  readonly createdAt: number;
}

export interface CallStart {
  readonly kind: 'roll' | 'profile' | 'ranking';
  readonly rollKey: string;
  readonly model: string;
  readonly frames: number;
  readonly estimateUsd: number | null;
}

export interface CallOutcome {
  readonly state: 'ok' | 'failed' | 'unknown';
  readonly model: string;
  readonly error: string | null;
  readonly usage: Usage | null;
  readonly costUsd: number | null;
  readonly durationMs: number;
}

export interface Spending {
  /** Settled calls: what the API reported it billed, priced from config.yaml. */
  readonly measuredUsd: number;
  /** Calls in flight or whose outcome is unknown, counted at their estimates. */
  readonly provisionalUsd: number;
  readonly calls: number;
  readonly failedCalls: number;
  readonly unknownCalls: number;
  readonly unpricedCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

interface AnalysisRow {
  id: number;
  roll_key: string;
  input_hash: string;
  base_hash: string | null;
  profile_version: number | null;
  analysis_version: number;
  model: string;
  frames_json: string;
  result_json: string;
  cost_usd: number | null;
  created_at: number;
}

interface RankingRow {
  id: number;
  roll_key: string;
  analysis_id: number;
  input_hash: string;
  ranking_version: number;
  profile_version: number | null;
  model: string;
  result_json: string;
  cost_usd: number | null;
  created_at: number;
}

interface JobRow {
  roll_key: string;
  status: JobStatus;
  input_hash: string;
  attempts: number;
  error: string | null;
  not_before: number;
  estimate_usd: number | null;
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface ReviewRow {
  source_id: string;
  status: ReviewStatus;
  category: string | null;
  priority: string | null;
  notes: string;
  aesthetic: string | null;
  advice: string | null;
  reason: string;
  notes_logged: string;
  reason_logged: string;
  scanned_rank: string | null;
  potential_rank: string | null;
  updated_at: number;
}

function toJob(row: JobRow): Job {
  return {
    rollKey: row.roll_key,
    status: row.status,
    inputHash: row.input_hash,
    attempts: row.attempts,
    error: row.error,
    notBefore: row.not_before,
    estimateUsd: row.estimate_usd,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toAnalysis(row: AnalysisRow): StoredAnalysis {
  return {
    id: row.id,
    rollKey: row.roll_key,
    inputHash: row.input_hash,
    baseHash: row.base_hash,
    profileVersion: row.profile_version,
    analysisVersion: row.analysis_version,
    model: row.model,
    frames: JSON.parse(row.frames_json) as StoredAnalysis['frames'],
    result: readStoredResult(row.analysis_version, JSON.parse(row.result_json)),
    costUsd: row.cost_usd,
    createdAt: row.created_at,
  };
}

function oneOrNull<T extends string>(value: string | null, options: readonly T[]): T | null {
  return options.includes(value as T) ? (value as T) : null;
}

function toReview(row: ReviewRow): Review {
  return {
    sourceId: row.source_id,
    status: row.status,
    category: oneOrNull(row.category, CATEGORIES),
    priority: oneOrNull(row.priority, PRIORITIES),
    notes: row.notes,
    aesthetic: oneOrNull(row.aesthetic, AESTHETIC_VERDICTS),
    advice: oneOrNull(row.advice, ADVICE_VERDICTS),
    reason: row.reason,
    scannedRank: oneOrNull(row.scanned_rank, PLACEMENTS),
    potentialRank: oneOrNull(row.potential_rank, PLACEMENTS),
    updatedAt: row.updated_at,
  };
}

/** Local midnight before `now`: the daily limit's day is the server's day. */
export function startOfDay(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export class LabStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;
  private depth = 0;

  constructor(path: string, options: { now?: () => number; backupDir?: string } = {}) {
    this.db = openDatabase(path, options.backupDir);
    this.now = options.now ?? Date.now;
  }

  close(): void {
    this.db.close();
  }

  /** Runs `fn` in one transaction: all of it is written, or none. */
  transaction<T>(fn: () => T): T {
    // Re-entrant: an inner call joins the outer transaction.
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth += 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  // ── Analyses (append-only) ──────────────────────────────────────────────

  /** The newest analysis of every roll that has one. */
  latestAnalyses(): Map<string, StoredAnalysis> {
    const rows = this.db
      .prepare(
        `SELECT a.* FROM analyses a
         JOIN (SELECT roll_key, MAX(id) AS id FROM analyses GROUP BY roll_key) latest
           ON latest.id = a.id`,
      )
      .all() as unknown as AnalysisRow[];
    return new Map(rows.map((row) => [row.roll_key, toAnalysis(row)]));
  }

  latestAnalysis(rollKey: string): StoredAnalysis | null {
    const row = this.db
      .prepare('SELECT * FROM analyses WHERE roll_key = ? ORDER BY id DESC LIMIT 1')
      .get(rollKey) as AnalysisRow | undefined;
    return row ? toAnalysis(row) : null;
  }

  /** Every analysis of a roll, newest first: its recommendation history. */
  analysesOf(rollKey: string): StoredAnalysis[] {
    const rows = this.db
      .prepare('SELECT * FROM analyses WHERE roll_key = ? ORDER BY id DESC')
      .all(rollKey) as unknown as AnalysisRow[];
    return rows.map(toAnalysis);
  }

  analysis(id: number): StoredAnalysis | null {
    const row = this.db.prepare('SELECT * FROM analyses WHERE id = ?').get(id) as
      AnalysisRow | undefined;
    return row ? toAnalysis(row) : null;
  }

  /** The newest analysis that covered this frame, whatever roll it was in then. */
  latestAnalysisOfFrame(sourceId: string): { id: number; version: number } | null {
    const row = this.db
      .prepare(
        `SELECT id, analysis_version FROM analyses WHERE frames_json LIKE ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(`%"sourceId":"${sourceId.replace(/[%_"\\]/g, '')}"%`) as
      { id: number; analysis_version: number } | undefined;
    return row ? { id: row.id, version: row.analysis_version } : null;
  }

  saveAnalysis(analysis: Omit<StoredAnalysis, 'id' | 'createdAt'>): number {
    const result = this.db
      .prepare(
        `INSERT INTO analyses (roll_key, input_hash, base_hash, profile_version, analysis_version,
                               model, frames_json, result_json, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        analysis.rollKey,
        analysis.inputHash,
        analysis.baseHash,
        analysis.profileVersion,
        analysis.analysisVersion,
        analysis.model,
        JSON.stringify(analysis.frames),
        JSON.stringify(analysis.result),
        analysis.costUsd,
        this.now(),
      );
    return Number(result.lastInsertRowid);
  }

  // ── Rankings (append-only) ──────────────────────────────────────────────

  /** Every ranking of a roll, newest first; the last is the original. */
  rankingsOf(rollKey: string): StoredRanking[] {
    const rows = this.db
      .prepare('SELECT * FROM rankings WHERE roll_key = ? ORDER BY id DESC')
      .all(rollKey) as unknown as RankingRow[];
    return rows.map((row) => ({
      id: row.id,
      rollKey: row.roll_key,
      analysisId: row.analysis_id,
      inputHash: row.input_hash,
      rankingVersion: row.ranking_version,
      profileVersion: row.profile_version,
      model: row.model,
      result: JSON.parse(row.result_json) as RollRanking,
      costUsd: row.cost_usd,
      createdAt: row.created_at,
    }));
  }

  saveRanking(ranking: Omit<StoredRanking, 'id' | 'createdAt'>): number {
    return Number(
      this.db
        .prepare(
          `INSERT INTO rankings (roll_key, analysis_id, input_hash, ranking_version,
                                 profile_version, model, result_json, cost_usd, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ranking.rollKey,
          ranking.analysisId,
          ranking.inputHash,
          ranking.rankingVersion,
          ranking.profileVersion,
          ranking.model,
          JSON.stringify(ranking.result),
          ranking.costUsd,
          this.now(),
        ).lastInsertRowid,
    );
  }

  /** The roll's most recent ranking call: how the page knows one failed, even after a restart. */
  lastRankingCall(rollKey: string): { state: CallState; error: string | null } | null {
    const row = this.db
      .prepare(
        `SELECT state, error FROM calls WHERE kind = 'ranking' AND roll_key = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(rollKey) as { state: CallState; error: string | null } | undefined;
    return row ?? null;
  }

  // ── Jobs ────────────────────────────────────────────────────────────────

  jobs(): Map<string, Job> {
    const rows = this.db.prepare('SELECT * FROM jobs').all() as unknown as JobRow[];
    return new Map(rows.map((row) => [row.roll_key, toJob(row)]));
  }

  job(rollKey: string): Job | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE roll_key = ?').get(rollKey) as
      JobRow | undefined;
    return row ? toJob(row) : null;
  }

  /**
   * Queues a roll afresh (attempts reset). A roll already queued or
   * running is left alone: one job per roll, so the same input is never
   * sent twice at once.
   */
  enqueue(rollKey: string, inputHash: string, estimateUsd: number | null): boolean {
    const changes = this.db
      .prepare(
        `INSERT INTO jobs (roll_key, status, input_hash, attempts, error, not_before, estimate_usd, queued_at)
         VALUES (?, 'queued', ?, 0, NULL, 0, ?, ?)
         ON CONFLICT (roll_key) DO UPDATE SET status = 'queued', input_hash = excluded.input_hash,
           attempts = 0, error = NULL, not_before = 0, estimate_usd = excluded.estimate_usd,
           queued_at = excluded.queued_at, started_at = NULL, finished_at = NULL
         WHERE jobs.status NOT IN ('queued', 'running')`,
      )
      .run(rollKey, inputHash, estimateUsd, this.now()).changes;
    return Number(changes) === 1;
  }

  /** Queued jobs whose back-off has passed, oldest first. */
  dueJobs(): Job[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs WHERE status = 'queued' AND not_before <= ?
         ORDER BY queued_at, roll_key`,
      )
      .all(this.now()) as unknown as JobRow[];
    return rows.map(toJob);
  }

  /** Marks a queued job running, atomically; false if something else got there first. */
  claim(rollKey: string): Job | null {
    const changes = this.db
      .prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ?
         WHERE roll_key = ? AND status = 'queued'`,
      )
      .run(this.now(), rollKey).changes;
    return Number(changes) === 1 ? this.job(rollKey) : null;
  }

  /** The soonest back-off still pending, for the runner's timer. */
  nextWakeAt(): number | null {
    const row = this.db
      .prepare(`SELECT MIN(not_before) AS at FROM jobs WHERE status = 'queued'`)
      .get() as { at: number | null };
    return row.at;
  }

  finishJob(rollKey: string, status: 'done' | 'failed', error: string | null = null): void {
    this.db
      .prepare('UPDATE jobs SET status = ?, error = ?, finished_at = ? WHERE roll_key = ?')
      .run(status, error, this.now(), rollKey);
  }

  retryLater(rollKey: string, error: string, delayMs: number): void {
    this.db
      .prepare(`UPDATE jobs SET status = 'queued', error = ?, not_before = ? WHERE roll_key = ?`)
      .run(error, this.now() + delayMs, rollKey);
  }

  /** Cancels queued jobs (all, or the keys given); running ones finish. Returns how many. */
  cancelQueued(rollKeys?: readonly string[]): number {
    if (rollKeys === undefined) {
      return Number(
        this.db
          .prepare(`UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE status = 'queued'`)
          .run(this.now()).changes,
      );
    }
    let count = 0;
    const statement = this.db.prepare(
      `UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE status = 'queued' AND roll_key = ?`,
    );
    for (const key of rollKeys) count += Number(statement.run(this.now(), key).changes);
    return count;
  }

  /**
   * A job left 'running' by a process that stopped (restart, deploy,
   * crash) goes back to the queue. The attempt it used still counts.
   */
  requeueInterrupted(): number {
    return Number(
      this.db.prepare(`UPDATE jobs SET status = 'queued' WHERE status = 'running'`).run().changes,
    );
  }

  // ── Calls and cost ──────────────────────────────────────────────────────

  /** Records a call about to be sent, at its estimate; returns its id for settleCall. */
  startCall(call: CallStart): number {
    const result = this.db
      .prepare(
        `INSERT INTO calls (kind, roll_key, model, ok, state, error, frames, input_tokens,
                            output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
                            estimate_usd, duration_ms, at)
         VALUES (?, ?, ?, 0, 'pending', NULL, ?, 0, 0, 0, 0, NULL, ?, 0, ?)`,
      )
      .run(call.kind, call.rollKey, call.model, call.frames, call.estimateUsd, this.now());
    return Number(result.lastInsertRowid);
  }

  settleCall(id: number, outcome: CallOutcome): void {
    const usage = outcome.usage;
    this.db
      .prepare(
        `UPDATE calls SET state = ?, ok = ?, model = ?, error = ?, input_tokens = ?,
           output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, cost_usd = ?,
           duration_ms = ?
         WHERE id = ?`,
      )
      .run(
        outcome.state,
        outcome.state === 'ok' ? 1 : 0,
        outcome.model,
        outcome.error,
        usage?.inputTokens ?? 0,
        usage?.outputTokens ?? 0,
        usage?.cacheReadTokens ?? 0,
        usage?.cacheWriteTokens ?? 0,
        outcome.costUsd,
        outcome.durationMs,
        id,
      );
  }

  /** Calls a stopped process left 'pending': billed or not, nobody knows. */
  markPendingUnknown(): number {
    return Number(
      this.db
        .prepare(
          `UPDATE calls SET state = 'unknown',
             error = 'The server stopped during this call; it may have been billed.'
           WHERE state = 'pending'`,
        )
        .run().changes,
    );
  }

  /**
   * What has been spent since `since` (all time when omitted). Settled
   * calls at their measured cost; pending and unknown ones at their
   * estimate, and a call with neither counts as unpriced.
   */
  spending(since = 0): Spending {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS calls,
                COALESCE(SUM(state = 'failed'), 0) AS failed,
                COALESCE(SUM(state = 'unknown'), 0) AS unknown,
                COALESCE(SUM(CASE WHEN state IN ('ok', 'failed') THEN cost_usd END), 0) AS measured,
                COALESCE(SUM(CASE WHEN state IN ('pending', 'unknown') THEN estimate_usd END), 0) AS provisional,
                COALESCE(SUM(CASE WHEN state IN ('ok', 'failed') THEN cost_usd IS NULL
                                  ELSE estimate_usd IS NULL END), 0) AS unpriced,
                COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens), 0) AS input,
                COALESCE(SUM(output_tokens), 0) AS output
         FROM calls WHERE at >= ?`,
      )
      .get(since) as Record<string, number>;
    return {
      measuredUsd: row['measured'] ?? 0,
      provisionalUsd: row['provisional'] ?? 0,
      calls: row['calls'] ?? 0,
      failedCalls: row['failed'] ?? 0,
      unknownCalls: row['unknown'] ?? 0,
      unpricedCalls: row['unpriced'] ?? 0,
      inputTokens: row['input'] ?? 0,
      outputTokens: row['output'] ?? 0,
    };
  }

  /** Output tokens per frame across successful calls to `model`, for estimates; null before any. */
  outputTokensPerFrame(model: string, kind: 'roll' | 'ranking' = 'roll'): number | null {
    const row = this.db
      .prepare(
        `SELECT SUM(output_tokens) AS output, SUM(frames) AS frames FROM calls
         WHERE state = 'ok' AND kind = ? AND model = ?`,
      )
      .get(kind, model) as { output: number | null; frames: number | null };
    return row.output && row.frames ? row.output / row.frames : null;
  }

  // ── Reviews and their history ───────────────────────────────────────────

  reviews(): Map<string, Review> {
    const rows = this.db.prepare('SELECT * FROM reviews').all() as unknown as ReviewRow[];
    return new Map(rows.map((row) => [row.source_id, toReview(row)]));
  }

  review(sourceId: string): Review | null {
    const row = this.db.prepare('SELECT * FROM reviews WHERE source_id = ?').get(sourceId) as
      ReviewRow | undefined;
    return row ? toReview(row) : null;
  }

  /**
   * Merges the fields given into the frame's review (creating it) and, in
   * the same transaction, appends one review_events row per field whose
   * value actually changed. `null` clears an override or a verdict. Notes
   * and reason join the history only when `commit` is set and they differ
   * from what the history last recorded.
   */
  updateReview(sourceId: string, patch: ReviewPatch, rollKey: string | null = null): Review {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM reviews WHERE source_id = ?').get(sourceId) as
        ReviewRow | undefined;
      const current = row ? toReview(row) : null;
      const pick = <K extends keyof Review>(key: K, fallback: Review[K]): Review[K] =>
        (patch as Partial<Review>)[key] !== undefined
          ? ((patch as Partial<Review>)[key] as Review[K])
          : (current?.[key] ?? fallback);
      const next: Review = {
        sourceId,
        status: pick('status', 'todo'),
        category: pick('category', null),
        priority: pick('priority', null),
        notes: pick('notes', ''),
        aesthetic: pick('aesthetic', null),
        advice: pick('advice', null),
        reason: pick('reason', ''),
        scannedRank: pick('scannedRank', null),
        potentialRank: pick('potentialRank', null),
        updatedAt: this.now(),
      };

      const changes: [string, string | null, string | null][] = [];
      for (const field of [
        'status',
        'category',
        'priority',
        'aesthetic',
        'advice',
        'scannedRank',
        'potentialRank',
      ] as const) {
        const before = current?.[field] ?? (field === 'status' ? 'todo' : null);
        if (next[field] !== before) changes.push([field, before, next[field]]);
      }
      let notesLogged = row?.notes_logged ?? '';
      let reasonLogged = row?.reason_logged ?? '';
      if (patch.commit) {
        if (next.notes !== notesLogged) {
          changes.push(['notes', notesLogged, next.notes]);
          notesLogged = next.notes;
        }
        if (next.reason !== reasonLogged) {
          changes.push(['reason', reasonLogged, next.reason]);
          reasonLogged = next.reason;
        }
      }

      this.db
        .prepare(
          `INSERT INTO reviews (source_id, status, category, priority, notes, aesthetic, advice,
                                reason, notes_logged, reason_logged, scanned_rank,
                                potential_rank, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (source_id) DO UPDATE SET status = excluded.status,
             category = excluded.category, priority = excluded.priority, notes = excluded.notes,
             aesthetic = excluded.aesthetic, advice = excluded.advice, reason = excluded.reason,
             notes_logged = excluded.notes_logged, reason_logged = excluded.reason_logged,
             scanned_rank = excluded.scanned_rank, potential_rank = excluded.potential_rank,
             updated_at = excluded.updated_at`,
        )
        .run(
          sourceId,
          next.status,
          next.category,
          next.priority,
          next.notes,
          next.aesthetic,
          next.advice,
          next.reason,
          notesLogged,
          reasonLogged,
          next.scannedRank,
          next.potentialRank,
          next.updatedAt,
        );

      if (changes.length > 0) {
        const analysis = this.latestAnalysisOfFrame(sourceId);
        const profile = this.profile()?.version ?? null;
        const insert = this.db.prepare(
          `INSERT INTO review_events (source_id, roll_key, field, old_value, new_value,
                                      analysis_id, analysis_version, profile_version, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const [field, before, after] of changes) {
          insert.run(
            sourceId,
            rollKey,
            field,
            before,
            after,
            analysis?.id ?? null,
            analysis?.version ?? null,
            profile,
            next.updatedAt,
          );
        }
      }
      return next;
    });
  }

  /** History, oldest first: all of it, one frame's, or everything after an event id. */
  events(filter: { sourceId?: string; afterId?: number } = {}): ReviewEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM review_events WHERE id > ? AND (? IS NULL OR source_id = ?) ORDER BY id`,
      )
      .all(filter.afterId ?? 0, filter.sourceId ?? null, filter.sourceId ?? null) as {
      id: number;
      source_id: string;
      roll_key: string | null;
      field: string;
      old_value: string | null;
      new_value: string | null;
      analysis_id: number | null;
      analysis_version: number | null;
      profile_version: number | null;
      at: number;
    }[];
    return rows.map((row) => ({
      id: row.id,
      sourceId: row.source_id,
      rollKey: row.roll_key,
      field: row.field,
      oldValue: row.old_value,
      newValue: row.new_value,
      analysisId: row.analysis_id,
      analysisVersion: row.analysis_version,
      profileVersion: row.profile_version,
      at: row.at,
    }));
  }

  lastEventId(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM review_events').get() as {
      id: number;
    };
    return row.id;
  }

  // ── The aesthetic profile (append-only versions) ────────────────────────

  /** The approved profile: the newest version, or null before the first. */
  profile(): ProfileVersion | null {
    const row = this.db
      .prepare('SELECT * FROM profile_versions ORDER BY version DESC LIMIT 1')
      .get() as ProfileRow | undefined;
    return row ? toProfile(row) : null;
  }

  profileVersions(): ProfileVersion[] {
    const rows = this.db
      .prepare('SELECT * FROM profile_versions ORDER BY version DESC')
      .all() as unknown as ProfileRow[];
    return rows.map(toProfile);
  }

  profileVersion(version: number): ProfileVersion | null {
    const row = this.db.prepare('SELECT * FROM profile_versions WHERE version = ?').get(version) as
      ProfileRow | undefined;
    return row ? toProfile(row) : null;
  }

  /** Approves a new version. Never touches analyses or jobs: nothing is re-run. */
  saveProfile(entry: {
    body: string;
    note: string;
    source: ProfileVersion['source'];
    eventsThrough: number;
  }): ProfileVersion {
    return this.transaction(() => {
      const current = this.profile();
      const version = (current?.version ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO profile_versions (version, body, note, source, based_on, events_through, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          version,
          entry.body,
          entry.note,
          entry.source,
          current?.version ?? null,
          entry.eventsThrough,
          this.now(),
        );
      return this.profileVersion(version)!;
    });
  }

  saveProposal(entry: {
    basedOn: number | null;
    body: string;
    rationale: string;
    eventsThrough: number;
  }): ProfileProposal {
    const result = this.db
      .prepare(
        `INSERT INTO profile_proposals (based_on, body, rationale, events_through, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(entry.basedOn, entry.body, entry.rationale, entry.eventsThrough, this.now());
    return this.proposal(Number(result.lastInsertRowid))!;
  }

  proposal(id: number): ProfileProposal | null {
    const row = this.db.prepare('SELECT * FROM profile_proposals WHERE id = ?').get(id) as
      ProposalRow | undefined;
    return row ? toProposal(row) : null;
  }

  pendingProposal(): ProfileProposal | null {
    const row = this.db
      .prepare(`SELECT * FROM profile_proposals WHERE status = 'pending' ORDER BY id DESC LIMIT 1`)
      .get() as ProposalRow | undefined;
    return row ? toProposal(row) : null;
  }

  resolveProposal(id: number, status: 'accepted' | 'rejected'): void {
    this.db
      .prepare(`UPDATE profile_proposals SET status = ? WHERE id = ? AND status = 'pending'`)
      .run(status, id);
  }

  /** Row counts of every table, for backups' verification. */
  counts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      counts[table] = row.n;
    }
    return counts;
  }
}

export const TABLES = [
  'analyses',
  'rankings',
  'jobs',
  'calls',
  'reviews',
  'review_events',
  'profile_versions',
  'profile_proposals',
  'imports',
] as const;

interface ProfileRow {
  version: number;
  body: string;
  note: string;
  source: ProfileVersion['source'];
  based_on: number | null;
  events_through: number;
  created_at: number;
}

function toProfile(row: ProfileRow): ProfileVersion {
  return {
    version: row.version,
    body: row.body,
    note: row.note,
    source: row.source,
    basedOn: row.based_on,
    eventsThrough: row.events_through,
    createdAt: row.created_at,
  };
}

interface ProposalRow {
  id: number;
  based_on: number | null;
  body: string;
  rationale: string;
  events_through: number;
  status: ProfileProposal['status'];
  created_at: number;
}

function toProposal(row: ProposalRow): ProfileProposal {
  return {
    id: row.id,
    basedOn: row.based_on,
    body: row.body,
    rationale: row.rationale,
    eventsThrough: row.events_through,
    status: row.status,
    createdAt: row.created_at,
  };
}
