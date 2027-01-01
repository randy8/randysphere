import { cp, lstat, readdir, readFile, rename, rm } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';

import sharp from 'sharp';
import { parseDocument, isMap, isSeq } from 'yaml';

import type { PipelineConfig } from './config.ts';
import { configureSharp } from './encode.ts';
import { PipelineError } from './errors.ts';
import { pathExists, writeFileAtomic } from './files.ts';
import { sha256File } from './hash.ts';
import { ingest } from './ingest.ts';
import { acquireIngestLock } from './lock.ts';
import { SLUG_PATTERN } from './manifest.ts';
import type { Paths } from './paths.ts';
import { SOURCE_ID_LENGTH } from './recipe.ts';
import { SOURCE_EXTENSIONS } from './sources.ts';

/**
 * Adopts one staged roll into originals/ (the Film Lab's upload, docs/lab.md
 * "Uploading a roll"). The only code that adds to originals/, and it only
 * ever adds: a new top-level directory, placed with one rename after every
 * file has been decoded, never over an existing one. Then an ordinary
 * ingest of that batch alone builds the previews and the manifest. If the
 * ingest fails the directory is moved back out, so a failed import never
 * leaves a roll half-published; if this process is killed instead, running
 * it again with the same arguments carries on from where it stopped.
 */

export interface ImportRollOptions {
  readonly paths: Paths;
  readonly config: PipelineConfig;
  /** The staged tree: its contents become originals/<slug>/. */
  readonly staged: string;
  readonly slug: string;
  /** Relative paths the staged tree holds, to recognise a roll this import already placed. */
  readonly expected: readonly string[];
  readonly filmStock: string;
  readonly notes: string;
  readonly concurrency: number;
  readonly emit: (event: Record<string, unknown>) => void;
}

const FORMATS = new Set(['jpeg', 'png', 'tiff', 'webp']);
const EXTENSIONS = new Set<string>(SOURCE_EXTENSIONS);

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new PipelineError(`${relative(root, path)} is a link.`);
      if (stat.isDirectory()) await walk(path);
      else if (stat.isFile()) out.push(relative(root, path));
      else throw new PipelineError(`${relative(root, path)} is not a regular file.`);
    }
  };
  await walk(root);
  return out.sort();
}

async function archiveSourceIds(paths: Paths): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  const names = await readdir(paths.manifests).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    try {
      const manifest = JSON.parse(await readFile(join(paths.manifests, name), 'utf8')) as {
        photos?: { sourceId?: unknown; file?: unknown }[];
      };
      for (const photo of manifest.photos ?? []) {
        if (typeof photo.sourceId === 'string') {
          ids.set(photo.sourceId, `${name.slice(0, -5)}/${String(photo.file)}`);
        }
      }
    } catch {
      // A manifest that doesn't parse is ingest's problem, not this one's.
    }
  }
  return ids;
}

/** Fills film stock and notes into a rolls.yaml the ingest just created, comments intact. */
async function writeRollDetails(albumDir: string, filmStock: string, notes: string): Promise<void> {
  if (filmStock === '' && notes === '') return;
  const path = join(albumDir, 'rolls.yaml');
  const document = parseDocument(await readFile(path, 'utf8'));
  const rolls = document.get('rolls');
  if (!isSeq(rolls)) return;
  for (const item of rolls.items) {
    if (!isMap(item)) continue;
    if (filmStock !== '' && !item.get('filmStock')) item.set('filmStock', filmStock);
    if (notes !== '' && !item.get('notes')) item.set('notes', notes);
  }
  await writeFileAtomic(path, document.toString({ lineWidth: 0, singleQuote: true }));
}

export async function importRoll(options: ImportRollOptions): Promise<{ photos: number }> {
  const { paths, slug, staged, emit } = options;
  if (!SLUG_PATTERN.test(slug)) throw new PipelineError(`"${slug}" is not a usable roll name.`);
  const target = join(paths.originals, slug);

  const release = await acquireIngestLock(paths, {
    onWait: (pid) => {
      emit({ event: 'waiting', pid });
    },
  });
  let placed = false;
  // index.json lists every batch; restored as it was if this import is undone.
  const index = await readFile(paths.indexFile, 'utf8').catch(() => null);
  try {
    const targetExists = await pathExists(target);
    const stagedExists = await pathExists(staged);
    if (targetExists && stagedExists) {
      throw new PipelineError(`originals/${slug} already exists. Choose another name.`);
    }
    if (targetExists) {
      // A previous run placed it and was stopped before finishing: carry on,
      // but only if it really is this import's roll.
      const present = new Set(await listFiles(target));
      if (!options.expected.every((file) => present.has(file))) {
        throw new PipelineError(`originals/${slug} already exists and isn't this upload.`);
      }
      placed = true;
      emit({ event: 'resumed' });
    } else {
      if (!stagedExists)
        throw new PipelineError('The staged files are gone; upload the roll again.');
      const files = await listFiles(staged);
      if (files.length === 0) throw new PipelineError('No photographs to import.');
      configureSharp();
      const known = await archiveSourceIds(paths);
      const seen = new Map<string, string>();
      for (const [index, file] of files.entries()) {
        if (!EXTENSIONS.has(extname(file).toLowerCase())) {
          throw new PipelineError(`${file}: not a format the pipeline reads.`);
        }
        const path = join(staged, file);
        let format: string | undefined;
        try {
          ({ format } = await sharp(path).metadata());
        } catch {
          throw new PipelineError(`${file} could not be read as an image. It may be damaged.`);
        }
        if (format === undefined || !FORMATS.has(format)) {
          throw new PipelineError(
            `${file} is ${format ?? 'not an image'}, which the pipeline doesn't read.`,
          );
        }
        const id = (await sha256File(path)).slice(0, SOURCE_ID_LENGTH);
        const existing = known.get(id);
        if (existing !== undefined)
          throw new PipelineError(`${file} is already in the archive as ${existing}.`);
        const twin = seen.get(id);
        if (twin !== undefined)
          throw new PipelineError(`${file} and ${twin} are the same photograph.`);
        seen.set(id, file);
        emit({ event: 'validated', done: index + 1, total: files.length });
      }
      try {
        await rename(staged, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        // Staging on another filesystem: copy, never over anything, then drop the staged copy.
        await cp(staged, target, {
          recursive: true,
          errorOnExist: true,
          force: false,
          preserveTimestamps: true,
        });
        await rm(staged, { recursive: true, force: true });
      }
      placed = true;
      emit({ event: 'placed' });
    }

    const report = await ingest({
      paths: options.paths,
      config: options.config,
      onlyAlbums: [slug],
      concurrency: options.concurrency,
      lockHeld: true,
      onProgress: (event) => {
        emit({ event: 'encoded', done: event.completed, total: event.total });
      },
    });
    await writeRollDetails(join(paths.albums, slug), options.filmStock, options.notes);
    const photos = report.albums.find((album) => album.slug === slug)?.photos ?? 0;
    emit({ event: 'done', photos });
    return { photos };
  } catch (error) {
    if (placed) {
      // Unpublish: the batch's manifest and album files were created by this
      // import (the name was new), and the originals go back to staging.
      await rm(join(paths.manifests, `${slug}.json`), { force: true });
      await rm(join(paths.albums, slug), { recursive: true, force: true });
      if (index !== null) await writeFileAtomic(paths.indexFile, index);
      if (!(await pathExists(staged))) await rename(target, staged);
      emit({ event: 'rolled_back' });
    }
    throw error;
  } finally {
    await release();
  }
}
