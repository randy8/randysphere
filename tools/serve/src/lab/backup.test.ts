import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { backupDatabase, listBackups, restoreBackup, verifyBackup } from './backup.ts';
import { LabStore, SCHEMA_VERSION } from './store.ts';

const ID = 'a1a1a1a1a1a1a1a1';

test('a backup taken while the store is open is consistent, verified and pruned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-backup-'));
  const dbPath = join(dir, 'lab', 'lab.db');
  const backups = join(dir, 'lab-backups');
  const store = new LabStore(dbPath);
  store.updateReview(ID, { status: 'edited', notes: 'Warmer.', commit: true });
  store.saveProfile({ body: '- Likes grain.', note: '', source: 'manual', eventsThrough: 0 });

  for (let second = 0; second < 4; second += 1) {
    backupDatabase(dbPath, backups, 3, new Date(2027, 0, 1, 3, 30, second));
  }
  store.updateReview(ID, { status: 'completed' }); // the live database keeps changing
  const files = readdirSync(backups).sort();
  assert.deepEqual(files, [
    'lab-20270101-033001.db',
    'lab-20270101-033002.db',
    'lab-20270101-033003.db',
  ]);

  const verified = verifyBackup(join(backups, files[2]!));
  assert.equal(verified.ok, true);
  assert.equal(verified.schema, SCHEMA_VERSION);
  assert.equal(verified.counts['reviews'], 1);
  assert.equal(verified.counts['review_events'], 2);
  assert.equal(verified.counts['profile_versions'], 1);
  store.close();

  // Restore: the current database is set aside, the backup's state returns.
  const aside = restoreBackup(listBackups(backups)[0]!, dbPath, new Date(2027, 0, 2));
  assert.ok(existsSync(aside));
  const restored = new LabStore(dbPath);
  assert.equal(restored.review(ID)?.status, 'edited');
  assert.equal(restored.profile()?.body, '- Likes grain.');
  restored.close();
  const setAside = new LabStore(aside);
  assert.equal(setAside.review(ID)?.status, 'completed');
  setAside.close();
});

test('a damaged backup is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-backup-'));
  const bad = join(dir, 'bad.db');
  writeFileSync(bad, 'SQLite format 3\0garbage');
  assert.throws(() => restoreBackup(bad, join(dir, 'lab.db')));
});

test('migrating an existing database backs it up first and keeps every review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-migrate-'));
  const dbPath = join(dir, 'lab.db');
  // A version-1 database, as the first Film Lab release left it.
  const v1 = new DatabaseSync(dbPath);
  v1.exec(`
    CREATE TABLE analyses (id INTEGER PRIMARY KEY, roll_key TEXT NOT NULL, input_hash TEXT NOT NULL,
      analysis_version INTEGER NOT NULL, model TEXT NOT NULL, frames_json TEXT NOT NULL,
      result_json TEXT NOT NULL, cost_usd REAL, created_at INTEGER NOT NULL);
    CREATE TABLE jobs (roll_key TEXT PRIMARY KEY, status TEXT NOT NULL, input_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, error TEXT, not_before INTEGER NOT NULL DEFAULT 0,
      queued_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
    CREATE TABLE calls (id INTEGER PRIMARY KEY, roll_key TEXT NOT NULL, model TEXT NOT NULL,
      ok INTEGER NOT NULL, error TEXT, frames INTEGER NOT NULL, input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL, cost_usd REAL, duration_ms INTEGER NOT NULL,
      at INTEGER NOT NULL);
    CREATE TABLE reviews (source_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'todo',
      category TEXT, priority TEXT, notes TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    INSERT INTO reviews VALUES ('${ID}', 'edited', 'standout', NULL, 'Keep the blue.', 1);
    INSERT INTO calls VALUES (1, 'b1/.', 'claude-opus-5-5', 0, 'x', 3, 10, 10, 0, 0, 0.01, 5, 1);
    PRAGMA user_version = 1;
  `);
  v1.close();

  const store = new LabStore(dbPath, { backupDir: join(dir, 'backups') });
  const review = store.review(ID);
  assert.equal(review?.notes, 'Keep the blue.');
  assert.equal(review?.category, 'standout');
  assert.equal(review?.aesthetic, null);
  assert.equal(store.spending().failedCalls, 1);
  // Notes already there are the history's starting point, not a change.
  store.updateReview(ID, { notes: 'Keep the blue.', commit: true });
  assert.equal(store.events().length, 0);
  store.close();

  const [backup] = readdirSync(join(dir, 'backups'));
  assert.match(backup ?? '', /^pre-migration-v1-/);
  assert.equal(verifyBackup(join(dir, 'backups', backup!)).schema, 1);
});
