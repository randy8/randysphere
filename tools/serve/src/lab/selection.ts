import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'yaml';

import { editEntry, replaceFile } from './album-yaml.ts';
import type { Roll } from './library.ts';
import type { StoredAnalysis } from './store.ts';

/**
 * Which photographs are public, decided at /private/lab/#/selection
 * (docs/lab.md). Three separate things: `rating` in photos.yaml is how much
 * the owner likes a photograph, "standout" is the analysis's opinion and
 * stays in the lab, and `published` in photos.yaml is the only one that
 * puts a photograph on the site. Nothing here sets it but the owner.
 */

/** true: on the site. false: looked at, not for now. null: undecided. */
export type Published = boolean | null;

export interface Candidate {
  readonly sourceId: string;
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly avif: Roll['frames'][number]['avif'];
  readonly rating: number | null;
  readonly published: Published;
  /** What the analysis says of it, when it calls it a standout. */
  readonly standout: string | null;
}

export interface SelectionRoll {
  readonly key: string;
  readonly filmStock: string;
  readonly frames: readonly Candidate[];
}

/** Every photograph with a reason to be considered, by roll: liked, a standout, or already decided. */
export function candidates(
  rolls: readonly Roll[],
  analyses: ReadonlyMap<string, StoredAnalysis>,
): SelectionRoll[] {
  return rolls.flatMap((roll) => {
    const analysis = analyses.get(roll.key);
    const standouts = new Map(
      analysis?.frames.flatMap(({ sourceId }, index) => {
        const ai = analysis.result.frames[index];
        return ai?.category === 'standout' ? [[sourceId, ai.assessment] as const] : [];
      }),
    );
    const frames = roll.frames
      .map(({ sourceId, file, width, height, avif, rating, published }) => ({
        sourceId,
        file,
        width,
        height,
        avif,
        rating,
        published,
        standout: standouts.get(sourceId) ?? null,
      }))
      .filter((frame) => frame.rating || frame.standout !== null || frame.published !== null);
    return frames.length > 0 ? [{ key: roll.key, filmStock: roll.filmStock, frames }] : [];
  });
}

export function savePublished(
  albumsDir: string,
  batch: string,
  sourceId: string,
  published: Published,
): Promise<void> {
  const path = join(albumsDir, batch, 'photos.yaml');
  return editEntry(path, 'photos', ['sourceId', sourceId], (entry) => {
    if (published === null) entry.delete('published');
    else entry.set('published', published);
  });
}

/** The front page's photograph: albums/home.yaml, read by the site's archive.ts. */
export async function readHome(albumsDir: string): Promise<string | null> {
  const text = await readFile(join(albumsDir, 'home.yaml'), 'utf8').catch(() => '');
  const photo = (parse(text) as { photo?: unknown } | null)?.photo;
  return typeof photo === 'string' ? photo : null;
}

export function saveHome(albumsDir: string, sourceId: string): Promise<void> {
  return replaceFile(
    join(albumsDir, 'home.yaml'),
    `# The front page's photograph, chosen in the Film Lab's Selection.\nphoto: '${sourceId}'\n`,
  );
}
