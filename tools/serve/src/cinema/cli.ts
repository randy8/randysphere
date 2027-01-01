import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { publish } from './publish.ts';
import { CinemaStore } from './store.ts';

/**
 * pnpm films:publish        films/published.json and tmdb.json from the private database
 *                           (part of `pnpm sync`, so of every deploy)
 * pnpm films:imports        the Letterboxd imports, newest first
 * pnpm films:undo <id>      back to the import before it (also a button on /private/letterboxd)
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const database = join(ROOT, 'private', 'cinema', 'cinema.db');
const [command, argument] = process.argv.slice(2);

if (!existsSync(database)) {
  // A fresh clone, or before the first import: the committed files stand.
  console.log('films: no Letterboxd import on this machine, films/published.json left as it is.');
} else {
  const store = new CinemaStore(database, join(ROOT, 'private', 'cinema-backups'));
  try {
    if (command === 'publish') console.log(publish(store, join(ROOT, 'films')));
    else if (command === 'undo') {
      store.undo(Number(argument));
      console.log('Undone. Public pages follow on the next deploy.');
    } else {
      const current = store.current()?.id;
      for (const row of store.history()) {
        const when = row.appliedAt === null ? '' : new Date(row.appliedAt).toISOString();
        console.log(
          `${String(row.id)}  ${when}  ${row.id === current ? 'in use' : row.status}  ${row.filename}`,
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}
