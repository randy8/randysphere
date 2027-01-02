import { join } from 'node:path';

import { AlbumEditError, editEntry } from './album-yaml.ts';

/** One roll's film stock and notes, saved from its page in the lab. */
export interface RollDetails {
  readonly filmStock: string;
  readonly notes: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function saveRollDetails(
  albumDir: string,
  rollId: string,
  /** What the page was showing: if the file says otherwise, nothing is written. */
  was: RollDetails,
  next: RollDetails,
): Promise<void> {
  return editEntry(join(albumDir, 'rolls.yaml'), 'rolls', ['id', rollId], (entry) => {
    if (text(entry.get('filmStock')) !== was.filmStock || text(entry.get('notes')) !== was.notes) {
      throw new AlbumEditError(
        'These details changed somewhere else since you opened them. Cancel to see the current ones.',
      );
    }
    if (next.filmStock !== was.filmStock) entry.set('filmStock', next.filmStock);
    if (next.notes !== was.notes) entry.set('notes', next.notes);
  });
}
