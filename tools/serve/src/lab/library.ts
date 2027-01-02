import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'yaml';

import { digest, type LabConfig } from './config.ts';
import { ANALYSIS_VERSION } from './schema.ts';

/**
 * The rolls, read from what the pipeline already wrote: the committed
 * manifests (generated/albums/*.json) for frames and derivative keys, and
 * the hand-edited albums/<batch>/rolls.yaml and photos.yaml for film stock,
 * notes, rating and publishing. Nothing is copied or cached: a new `pnpm ingest` shows
 * up on the next page load. tools/serve doesn't import tools/pipeline, so
 * this reads the manifest shape itself, tolerantly, like share-preview.ts.
 */

export interface Frame {
  /** The original's content hash (manifest `sourceId`): identity across moves and re-ingests. */
  readonly sourceId: string;
  /** Path relative to its batch, e.g. `0827/001.tif`: what Lightroom shows. */
  readonly file: string;
  readonly width: number;
  readonly height: number;
  /** The 1200px JPEG sent to the model (p/<id>/1200-<digest>.jpg). */
  readonly jpeg: { readonly key: string; readonly width: number; readonly height: number };
  /** AVIF variants for the lab's own pages, smallest first. */
  readonly avif: readonly { readonly key: string; readonly width: number }[];
  /** The owner's hearts, 1–3 (photos.yaml `rating`), else null. */
  readonly rating: number | null;
  /** On the site, or decided against for now (photos.yaml `published`); null if undecided. */
  readonly published: boolean | null;
}

export interface Roll {
  /** `<batch>/<roll>` — the roll id is `.` for a batch with no subfolders. */
  readonly key: string;
  readonly batch: string;
  readonly roll: string;
  readonly filmStock: string;
  readonly notes: string;
  /** File names in numeric order, which is shooting order for every lab's naming. */
  readonly frames: readonly Frame[];
}

interface RawVariant {
  format?: unknown;
  width?: unknown;
  height?: unknown;
  key?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

type Choices = ReadonlyMap<string, Pick<Frame, 'rating' | 'published'>>;

function readFrame(raw: unknown, choices: Choices): Frame | null {
  const photo = asRecord(raw);
  const { sourceId, file, width, height } = photo;
  if (
    typeof sourceId !== 'string' ||
    !/^[0-9a-f]{16}$/.test(sourceId) ||
    typeof file !== 'string' ||
    typeof width !== 'number' ||
    typeof height !== 'number'
  ) {
    return null;
  }
  const variants = (Array.isArray(photo['variants']) ? photo['variants'] : []) as RawVariant[];
  const usable = variants.filter(
    (v): v is { format: string; width: number; height: number; key: string } =>
      typeof v.format === 'string' &&
      typeof v.width === 'number' &&
      typeof v.height === 'number' &&
      typeof v.key === 'string' &&
      v.key.startsWith('p/'),
  );
  // The smallest JPEG at least 1000px wide: the pipeline's 1200px fallback.
  const jpeg = usable
    .filter((v) => v.format === 'jpeg')
    .sort((a, b) => a.width - b.width)
    .find((v) => v.width >= 1000 || v.height >= 1000);
  if (jpeg === undefined) return null;
  const avif = usable
    .filter((v) => v.format === 'avif')
    .sort((a, b) => a.width - b.width)
    .map((v) => ({ key: v.key, width: v.width }));
  return {
    sourceId,
    file,
    width,
    height,
    jpeg: { key: jpeg.key, width: jpeg.width, height: jpeg.height },
    avif,
    rating: null,
    published: null,
    ...choices.get(sourceId),
  };
}

async function readYaml(path: string): Promise<Record<string, unknown>> {
  try {
    return asRecord(parse(await readFile(path, 'utf8')));
  } catch {
    return {};
  }
}

async function readChoices(albumsDir: string, batch: string): Promise<Choices> {
  const doc = await readYaml(join(albumsDir, batch, 'photos.yaml'));
  const choices = new Map<string, Pick<Frame, 'rating' | 'published'>>();
  for (const entry of Array.isArray(doc['photos']) ? doc['photos'] : []) {
    const { sourceId, rating, published } = asRecord(entry);
    if (typeof sourceId !== 'string') continue;
    choices.set(sourceId, {
      rating: rating === 1 || rating === 2 || rating === 3 ? rating : null,
      published: typeof published === 'boolean' ? published : null,
    });
  }
  return choices;
}

async function readRollNotes(
  albumsDir: string,
  batch: string,
): Promise<Map<string, { filmStock: string; notes: string }>> {
  const doc = await readYaml(join(albumsDir, batch, 'rolls.yaml'));
  const rolls = new Map<string, { filmStock: string; notes: string }>();
  for (const entry of Array.isArray(doc['rolls']) ? doc['rolls'] : []) {
    const { id, filmStock, notes } = asRecord(entry);
    if (typeof id !== 'string') continue;
    rolls.set(id, {
      filmStock: typeof filmStock === 'string' ? filmStock : '',
      notes: typeof notes === 'string' ? notes : '',
    });
  }
  return rolls;
}

export interface LibraryPaths {
  /** generated/albums */
  readonly manifestsDir: string;
  /** albums/ (hand-edited) */
  readonly albumsDir: string;
}

/** Every roll in every manifest, newest batch name last (directory order, sorted). */
export async function loadRolls(paths: LibraryPaths): Promise<Roll[]> {
  let names: string[];
  try {
    names = (await readdir(paths.manifestsDir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const rolls: Roll[] = [];
  for (const name of names) {
    const batch = name.slice(0, -'.json'.length);
    let manifest: Record<string, unknown>;
    try {
      manifest = asRecord(JSON.parse(await readFile(join(paths.manifestsDir, name), 'utf8')));
    } catch {
      continue;
    }
    const [choices, notes] = await Promise.all([
      readChoices(paths.albumsDir, batch),
      readRollNotes(paths.albumsDir, batch),
    ]);
    const byRoll = new Map<string, Frame[]>();
    for (const raw of Array.isArray(manifest['photos']) ? manifest['photos'] : []) {
      const rollId = asRecord(raw)['roll'];
      const frame = readFrame(raw, choices);
      if (frame === null || typeof rollId !== 'string') continue;
      const list = byRoll.get(rollId) ?? [];
      list.push(frame);
      byRoll.set(rollId, list);
    }
    // Numeric file order (…261, …262, …2610), not the manifest's lexical
    // order (…261, …2610, …262): the model reads frames as a sequence, and
    // sync groups follow scenes shot one after another.
    const natural = new Intl.Collator(undefined, { numeric: true });
    for (const frames of byRoll.values()) frames.sort((a, b) => natural.compare(a.file, b.file));
    for (const [roll, frames] of byRoll) {
      const note = notes.get(roll);
      rolls.push({
        key: `${batch}/${roll}`,
        batch,
        roll,
        filmStock: note?.filmStock ?? '',
        notes: note?.notes ?? '',
        frames,
      });
    }
  }
  return rolls;
}

/** The stocks a roll can be given: lab/config.yaml's, and any already on a roll. Sorted slugs. */
export function knownStocks(config: LabConfig, rolls: readonly Roll[]): string[] {
  return [
    ...new Set([
      ...config.uploads.filmStocks,
      ...rolls.map((roll) => roll.filmStock).filter((stock) => stock !== ''),
    ]),
  ].sort();
}

/**
 * Everything an analysis depends on except the aesthetic profile. Same
 * hash, same answer expected, so no call is made; a different one marks
 * the stored analysis stale. The JPEG key carries the derivative's encode
 * digest, so re-rotating a frame changes it; a frame added to or removed
 * from the roll changes the list.
 */
export function baseHash(roll: Roll, config: LabConfig): string {
  return digest({
    v: ANALYSIS_VERSION,
    model: config.model,
    effort: config.effort,
    instructions: config.instructions,
    filmStock: roll.filmStock,
    notes: roll.notes,
    frames: roll.frames.map((frame) => [frame.sourceId, frame.jpeg.key]),
  });
}

/**
 * The base hash plus the approved profile's text. An analysis whose base
 * still matches but whose profile is older is "older profile", not stale:
 * it is never re-run unless the owner asks.
 */
export function inputHash(base: string, profile: string): string {
  return digest({ base, profile });
}
