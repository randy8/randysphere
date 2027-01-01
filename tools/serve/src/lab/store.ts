import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Usage } from './config.ts';
import {
  CATEGORIES,
  PRIORITIES,
  type Category,
  type Priority,
  type RollAnalysis,
} from './schema.ts';

/**
 * private/lab/lab.db: analyses, the job queue, every API call's usage and
 * cost, and the owner's review state. Node's built-in driver, the same
 * conventions as quiz/db.ts: WAL, numbered append-only migrations in
 * user_version.
 *
 * Reviews are keyed by sourceId, not by roll or analysis, so a frame's
 * status and notes survive a re-analysis, a move between rolls, or a
 * re-ingest, exactly as photos.yaml entries do.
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
];

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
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

export const REVIEW_STATUSES = ['todo', 'edited', 'skipped', 'completed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface StoredAnalysis {
  readonly id: number;
  readonly rollKey: string;
  readonly inputHash: string;
  readonly analysisVersion: number;
  readonly model: string;
  /** label → sourceId, in the order sent. */
  readonly frames: readonly { readonly label: string; readonly sourceId: string }[];
  readonly result: RollAnalysis;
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
  readonly updatedAt: number;
}

export interface CallRecord {
  readonly rollKey: string;
  readonly model: string;
  readonly ok: boolean;
  readonly error: string | null;
  readonly frames: number;
  readonly usage: Usage;
  readonly costUsd: number | null;
  readonly durationMs: number;
}

interface AnalysisRow {
  id: number;
  roll_key: string;
  input_hash: string;
  analysis_version: number;
  model: string;
  frames_json: string;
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
  queued_at: number;
  started_at: number | null;
  finished_at: number | null;
}

function toJob(row: JobRow): Job {
  return {
    rollKey: row.roll_key,
    status: row.status,
    inputHash: row.input_hash,
    attempts: row.attempts,
    error: row.error,
    notBefore: row.not_before,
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
    analysisVersion: row.analysis_version,
    model: row.model,
    frames: JSON.parse(row.frames_json) as StoredAnalysis['frames'],
    result: JSON.parse(row.result_json) as RollAnalysis,
    costUsd: row.cost_usd,
    createdAt: row.created_at,
  };
}

export class LabStore {
  readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.db = openDatabase(path);
    this.now = now;
  }

  close(): void {
    this.db.close();
  }

  // ── Analyses ────────────────────────────────────────────────────────────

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

  saveAnalysis(analysis: Omit<StoredAnalysis, 'id' | 'createdAt'>): void {
    this.db
      .prepare(
        `INSERT INTO analyses (roll_key, input_hash, analysis_version, model, frames_json,
                               result_json, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        analysis.rollKey,
        analysis.inputHash,
        analysis.analysisVersion,
        analysis.model,
        JSON.stringify(analysis.frames),
        JSON.stringify(analysis.result),
        analysis.costUsd,
        this.now(),
      );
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

  /** Queues a roll afresh (attempts reset); a roll already queued or running is left alone. */
  enqueue(rollKey: string, inputHash: string): boolean {
    const existing = this.job(rollKey);
    if (existing && (existing.status === 'queued' || existing.status === 'running')) return false;
    this.db
      .prepare(
        `INSERT INTO jobs (roll_key, status, input_hash, attempts, error, not_before, queued_at)
         VALUES (?, 'queued', ?, 0, NULL, 0, ?)
         ON CONFLICT (roll_key) DO UPDATE SET status = 'queued', input_hash = excluded.input_hash,
           attempts = 0, error = NULL, not_before = 0, queued_at = excluded.queued_at,
           started_at = NULL, finished_at = NULL`,
      )
      .run(rollKey, inputHash, this.now());
    return true;
  }

  /** The oldest queued job whose back-off has passed, marked running; null if none. */
  claimNext(): Job | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs WHERE status = 'queued' AND not_before <= ?
         ORDER BY queued_at, roll_key LIMIT 1`,
      )
      .get(this.now()) as JobRow | undefined;
    if (!row) return null;
    this.db
      .prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ?
         WHERE roll_key = ? AND status = 'queued'`,
      )
      .run(this.now(), row.roll_key);
    return this.job(row.roll_key);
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

  recordCall(call: CallRecord): void {
    this.db
      .prepare(
        `INSERT INTO calls (roll_key, model, ok, error, frames, input_tokens, output_tokens,
                            cache_read_tokens, cache_write_tokens, cost_usd, duration_ms, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        call.rollKey,
        call.model,
        call.ok ? 1 : 0,
        call.error,
        call.frames,
        call.usage.inputTokens,
        call.usage.outputTokens,
        call.usage.cacheReadTokens,
        call.usage.cacheWriteTokens,
        call.costUsd,
        call.durationMs,
        this.now(),
      );
  }

  spending(): {
    calls: number;
    failedCalls: number;
    costUsd: number;
    unpricedCalls: number;
    inputTokens: number;
    outputTokens: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(ok = 0), 0) AS failed,
                COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(cost_usd IS NULL), 0) AS unpriced,
                COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens), 0) AS input,
                COALESCE(SUM(output_tokens), 0) AS output
         FROM calls`,
      )
      .get() as {
      calls: number;
      failed: number;
      cost: number;
      unpriced: number;
      input: number;
      output: number;
    };
    return {
      calls: row.calls,
      failedCalls: row.failed,
      costUsd: row.cost,
      unpricedCalls: row.unpriced,
      inputTokens: row.input,
      outputTokens: row.output,
    };
  }

  /** Output tokens per frame across successful calls to `model`, for estimates; null before any. */
  outputTokensPerFrame(model: string): number | null {
    const row = this.db
      .prepare(
        `SELECT SUM(output_tokens) AS output, SUM(frames) AS frames FROM calls
         WHERE ok = 1 AND model = ?`,
      )
      .get(model) as { output: number | null; frames: number | null };
    return row.output && row.frames ? row.output / row.frames : null;
  }

  // ── Reviews ─────────────────────────────────────────────────────────────

  reviews(): Map<string, Review> {
    const rows = this.db.prepare('SELECT * FROM reviews').all() as unknown as {
      source_id: string;
      status: ReviewStatus;
      category: string | null;
      priority: string | null;
      notes: string;
      updated_at: number;
    }[];
    return new Map(
      rows.map((row) => [
        row.source_id,
        {
          sourceId: row.source_id,
          status: row.status,
          category: CATEGORIES.includes(row.category as Category)
            ? (row.category as Category)
            : null,
          priority: PRIORITIES.includes(row.priority as Priority)
            ? (row.priority as Priority)
            : null,
          notes: row.notes,
          updatedAt: row.updated_at,
        },
      ]),
    );
  }

  /** Merges the fields given into the frame's review (creating it). `null` clears an override. */
  updateReview(
    sourceId: string,
    patch: {
      status?: ReviewStatus;
      category?: Category | null;
      priority?: Priority | null;
      notes?: string;
    },
  ): Review {
    const current = this.reviews().get(sourceId);
    const next: Review = {
      sourceId,
      status: patch.status ?? current?.status ?? 'todo',
      category: patch.category !== undefined ? patch.category : (current?.category ?? null),
      priority: patch.priority !== undefined ? patch.priority : (current?.priority ?? null),
      notes: patch.notes ?? current?.notes ?? '',
      updatedAt: this.now(),
    };
    this.db
      .prepare(
        `INSERT INTO reviews (source_id, status, category, priority, notes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (source_id) DO UPDATE SET status = excluded.status, category = excluded.category,
           priority = excluded.priority, notes = excluded.notes, updated_at = excluded.updated_at`,
      )
      .run(next.sourceId, next.status, next.category, next.priority, next.notes, next.updatedAt);
    return next;
  }
}
