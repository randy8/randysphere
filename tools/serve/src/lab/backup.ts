import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { LabStore, TABLES } from './store.ts';

/**
 * Backups of private/lab/lab.db into private/lab-backups/. The reviews,
 * feedback history and profile versions in it are the owner's own work
 * and can't be regenerated, so they are copied daily (photography-lab-
 * backup.timer) and before every schema migration.
 *
 * VACUUM INTO writes a consistent snapshot from inside SQLite, safe while
 * the server is writing (a plain file copy of a WAL database is not).
 */

const DAILY = /^lab-\d{8}-\d{6}\.db$/;

function stamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export interface Verified {
  readonly file: string;
  readonly ok: boolean;
  readonly integrity: string;
  readonly schema: number;
  readonly counts: Record<string, number>;
}

/** Opens a backup read-only and checks it: integrity, schema version, row counts. */
export function verifyBackup(file: string): Verified {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string })
      .integrity_check;
    const schema = (db.prepare('PRAGMA user_version').get() as { user_version: number })
      .user_version;
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      try {
        counts[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      } catch {
        // A backup from an older schema lacks the newer tables.
      }
    }
    return { file, ok: integrity === 'ok', integrity, schema, counts };
  } finally {
    db.close();
  }
}

/**
 * Takes a backup and keeps the newest `keep` daily ones. Pre-migration
 * backups are never pruned. Throws if the new file doesn't verify.
 */
export function backupDatabase(
  dbPath: string,
  backupDir: string,
  keep: number,
  now = new Date(),
): Verified {
  mkdirSync(backupDir, { recursive: true });
  const file = join(backupDir, `lab-${stamp(now)}.db`);
  if (existsSync(file)) throw new Error(`${file} already exists.`);
  if (!existsSync(dbPath)) throw new Error(`${dbPath} doesn't exist: nothing to back up.`);
  // A plain connection: opening a LabStore here could run a migration.
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  const verified = verifyBackup(file);
  if (!verified.ok)
    throw new Error(`The new backup ${file} failed its check: ${verified.integrity}`);
  const daily = readdirSync(backupDir)
    .filter((name) => DAILY.test(name))
    .sort();
  for (const old of daily.slice(0, Math.max(0, daily.length - keep))) {
    rmSync(join(backupDir, old));
  }
  return verified;
}

export function listBackups(backupDir: string): string[] {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir)
    .filter((name) => name.endsWith('.db'))
    .sort()
    .reverse()
    .map((name) => join(backupDir, name));
}

/**
 * Replaces lab.db with a verified backup. The server must be stopped.
 * Nothing is deleted: the current database is renamed aside first.
 * Opening the restored copy runs any migrations it is behind on.
 */
export function restoreBackup(file: string, dbPath: string, now = new Date()): string {
  const verified = verifyBackup(file);
  if (!verified.ok) throw new Error(`The backup is damaged: ${verified.integrity}`);
  let aside = '';
  if (existsSync(dbPath)) {
    // Fold the WAL in first, so the set-aside copy is one complete file.
    const current = new DatabaseSync(dbPath);
    current.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    current.close();
    aside = `${dbPath.replace(/\.db$/, '')}.replaced-${stamp(now)}.db`;
    renameSync(dbPath, aside);
    for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
  }
  copyFileSync(file, dbPath);
  new LabStore(dbPath).close();
  return aside;
}
