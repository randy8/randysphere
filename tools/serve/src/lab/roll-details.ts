import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isMap, isSeq, parseDocument } from 'yaml';

/**
 * Edits one roll's film stock and notes in albums/<batch>/rolls.yaml, from
 * the roll's page in the lab. Comments, order and every other entry stay
 * as they are; a file that can't be rewritten without reformatting it is
 * refused, the same promise `pnpm ingest` makes (tools/pipeline's
 * album-files.ts, which this package deliberately doesn't import).
 */

export interface RollDetails {
  readonly filmStock: string;
  readonly notes: string;
}

/** The roll can't be saved as asked; the message is shown on the page. */
export class RollDetailsError extends Error {}

const FORMAT = { lineWidth: 0, singleQuote: true } as const;

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// One save at a time in this process, so two can't interleave a read and a write.
let last: Promise<unknown> = Promise.resolve();

export function saveRollDetails(
  albumDir: string,
  rollId: string,
  /** What the page was showing: if the file says otherwise, nothing is written. */
  was: RollDetails,
  next: RollDetails,
): Promise<void> {
  const save = last.then(() => write(albumDir, rollId, was, next));
  last = save.catch(() => undefined);
  return save;
}

async function write(
  albumDir: string,
  rollId: string,
  was: RollDetails,
  next: RollDetails,
): Promise<void> {
  const path = join(albumDir, 'rolls.yaml');
  const original = await readFile(path, 'utf8').catch(() => null);
  if (original === null) throw new RollDetailsError('This roll has no rolls.yaml yet.');
  const document = parseDocument(original);
  if (document.errors.length > 0 || document.toString(FORMAT) !== original) {
    throw new RollDetailsError(
      'rolls.yaml can’t be changed here without reformatting it. Edit it by hand.',
    );
  }
  const rolls = document.get('rolls');
  const entry = isSeq(rolls)
    ? rolls.items.find((item) => isMap(item) && item.get('id') === rollId)
    : undefined;
  if (!isMap(entry)) throw new RollDetailsError('This roll isn’t listed in its rolls.yaml.');
  if (text(entry.get('filmStock')) !== was.filmStock || text(entry.get('notes')) !== was.notes) {
    throw new RollDetailsError(
      'These details changed somewhere else since you opened them. Cancel to see the current ones.',
    );
  }
  if (next.filmStock !== was.filmStock) entry.set('filmStock', next.filmStock);
  if (next.notes !== was.notes) entry.set('notes', next.notes);
  const updated = document.toString(FORMAT);
  if (updated === original) return;
  // Written beside it and renamed over it: never a half-written file.
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    await writeFile(temporary, updated);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
