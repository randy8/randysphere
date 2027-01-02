import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { isMap, isSeq, parseDocument, type YAMLMap } from 'yaml';

/**
 * Edits one entry of a hand-edited list in albums/<batch>/ (rolls.yaml,
 * photos.yaml) from the lab. Comments, order and every other entry stay as
 * they are; a file that can't be rewritten without reformatting it is
 * refused, the same promise `pnpm ingest` makes (tools/pipeline's
 * album-files.ts, which this package deliberately doesn't import).
 */

/** It can't be saved as asked; the message is shown on the page. */
export class AlbumEditError extends Error {}

const FORMAT = { lineWidth: 0, singleQuote: true } as const;

// One save at a time in this process, so two can't interleave a read and a write.
let last: Promise<unknown> = Promise.resolve();

export function editEntry(
  path: string,
  list: string,
  match: readonly [key: string, value: string],
  /** Changes the entry in place, or throws AlbumEditError to leave the file alone. */
  edit: (entry: YAMLMap) => void,
): Promise<void> {
  const save = last.then(() => write(path, list, match, edit));
  last = save.catch(() => undefined);
  return save;
}

async function write(
  path: string,
  list: string,
  [key, value]: readonly [string, string],
  edit: (entry: YAMLMap) => void,
): Promise<void> {
  const file = basename(path);
  const original = await readFile(path, 'utf8').catch(() => null);
  if (original === null) throw new AlbumEditError(`This roll has no ${file} yet.`);
  const document = parseDocument(original);
  if (document.errors.length > 0 || document.toString(FORMAT) !== original) {
    throw new AlbumEditError(
      `${file} can’t be changed here without reformatting it. Edit it by hand.`,
    );
  }
  const entries = document.get(list);
  const entry = isSeq(entries)
    ? entries.items.find((item) => isMap(item) && item.get(key) === value)
    : undefined;
  if (!isMap(entry)) throw new AlbumEditError(`This isn’t listed in its ${file}.`);
  edit(entry);
  const updated = document.toString(FORMAT);
  if (updated !== original) await replaceFile(path, updated);
}

/** Written beside it and renamed over it: never a half-written file. */
export async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    await writeFile(temporary, text);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
