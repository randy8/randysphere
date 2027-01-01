// pnpm lab <command> — the Film Lab database's backups, from a terminal
// or photography-lab-backup.timer. See docs/lab.md ("Backups").

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import {
  backupDatabase,
  listBackups,
  restoreBackup,
  verifyBackup,
  type Verified,
} from './backup.ts';
import { loadConfig } from './config.ts';

function repositoryRoot(): string {
  let directory = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(`Could not find the repository root above ${process.cwd()}.`);
}

const ROOT = repositoryRoot();
const DB = join(ROOT, 'private', 'lab', 'lab.db');
const BACKUPS = join(ROOT, 'private', 'lab-backups');

const USAGE = `pnpm lab <command>
  backup            a consistent copy into private/lab-backups/, safe while the server runs;
                    keeps the newest backups.keep (lab/config.yaml) daily copies
  list              the backups, newest first
  verify [<file>]   integrity check and row counts (default: the newest backup)
  restore <file>    replace private/lab/lab.db with a backup; stop the server first`;

function describe(v: Verified): string {
  const counts = Object.entries(v.counts)
    .map(([table, n]) => `${table} ${String(n)}`)
    .join(', ');
  return `${v.file}\n  ${v.ok ? 'ok' : `DAMAGED: ${v.integrity}`} · schema ${String(v.schema)} · ${counts}`;
}

async function serverIsRunning(): Promise<boolean> {
  try {
    await fetch('http://127.0.0.1:4322/healthz', { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const [command, argument] = process.argv.slice(2);
  switch (command) {
    case 'backup': {
      const config = await loadConfig(join(ROOT, 'lab'));
      console.log(describe(backupDatabase(DB, BACKUPS, config.backups.keep)));
      return;
    }
    case 'list':
      for (const file of listBackups(BACKUPS)) console.log(file);
      return;
    case 'verify': {
      const file = argument ? resolve(argument) : listBackups(BACKUPS)[0];
      if (!file) throw new Error('No backups yet.');
      const verified = verifyBackup(file);
      console.log(describe(verified));
      if (!verified.ok) process.exitCode = 1;
      return;
    }
    case 'restore': {
      if (!argument) throw new Error('Which backup? pnpm lab restore <file>');
      if (await serverIsRunning()) {
        throw new Error(
          'The server is running. Stop it first:  sudo systemctl stop photography-serve',
        );
      }
      const aside = restoreBackup(resolve(argument), DB);
      console.log(
        `Restored ${argument}.${aside ? ` The previous database is kept at ${aside}.` : ''}`,
      );
      console.log('Start the server again:  sudo systemctl start photography-serve');
      return;
    }
    default:
      console.log(USAGE);
      if (command !== undefined && command !== 'help') process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
