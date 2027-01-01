import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import sharp from 'sharp';

import { loadConfig } from './config.ts';
import { importRoll } from './import-roll.ts';
import { acquireIngestLock } from './lock.ts';
import { resolvePaths, repositoryRoot } from './paths.ts';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'import-roll-'));
  const paths = { ...resolvePaths(root), configFile: resolvePaths(repositoryRoot()).configFile };
  await mkdir(paths.originals, { recursive: true });
  const config = await loadConfig(paths.configFile);
  const staged = join(root, 'staging', 'tree');
  await mkdir(join(staged, 'A'), { recursive: true });
  const image = (r: number) =>
    sharp({ create: { width: 64, height: 48, channels: 3, background: { r, g: 90, b: 60 } } });
  await image(200)
    .tiff()
    .toFile(join(staged, 'A', '001.tif'));
  await image(120)
    .jpeg()
    .toFile(join(staged, 'A', '002.jpg'));
  const events: Record<string, unknown>[] = [];
  const options = {
    paths,
    config,
    staged,
    slug: 'new-roll',
    expected: ['A/001.tif', 'A/002.jpg'],
    filmStock: 'portra400',
    notes: 'Camera: FM2',
    concurrency: 2,
    emit: (e: Record<string, unknown>) => events.push(e),
  };
  return { root, paths, staged, options, events };
}

test('places a staged roll in originals, ingests it, and records its film stock', async () => {
  const { paths, staged, options, events } = await setup();
  const before = await readFile(join(staged, 'A', '001.tif'));
  const result = await importRoll(options);
  assert.equal(result.photos, 2);
  assert.equal(existsSync(staged), false);
  assert.deepEqual(
    await readFile(join(paths.originals, 'new-roll', 'A', '001.tif')),
    before,
    'untouched bytes',
  );
  const manifest = JSON.parse(await readFile(join(paths.manifests, 'new-roll.json'), 'utf8')) as {
    photos: { file: string }[];
  };
  assert.deepEqual(manifest.photos.map((p) => p.file).sort(), ['A/001.tif', 'A/002.jpg']);
  assert.match(
    await readFile(join(paths.albums, 'new-roll', 'rolls.yaml'), 'utf8'),
    /filmStock: 'portra400'/,
  );
  assert.ok(events.some((e) => e['event'] === 'placed'));
  assert.equal(existsSync(join(paths.generated, 'ingest.lock')), false, 'lock released');
});

test('refuses a file that is not an image, and leaves originals untouched', async () => {
  const { paths, staged, options } = await setup();
  await writeFile(join(staged, 'A', '003.tif'), 'not a tiff');
  await assert.rejects(importRoll({ ...options, expected: [] }), /could not be read as an image/);
  assert.equal(existsSync(join(paths.originals, 'new-roll')), false);
  assert.ok(existsSync(join(staged, 'A', '001.tif')), 'staging kept for a retry');
});

test('never places a roll over an existing one, nor adds a photograph already in the archive', async () => {
  const first = await setup();
  await mkdir(join(first.paths.originals, 'new-roll'));
  await assert.rejects(importRoll(first.options), /already exists/);

  const second = await setup();
  await importRoll(second.options);
  // The same frames staged again under another name.
  await mkdir(join(second.staged, 'A'), { recursive: true });
  const placed = join(second.paths.originals, 'new-roll', 'A', '001.tif');
  await writeFile(join(second.staged, 'A', '001.tif'), await readFile(placed));
  await assert.rejects(
    importRoll({ ...second.options, slug: 'again' }),
    /already in the archive as new-roll/,
  );
  assert.equal(existsSync(join(second.paths.originals, 'again')), false);
});

test('carries on after being stopped between placing and ingesting', async () => {
  const { paths, staged, options } = await setup();
  const { rename } = await import('node:fs/promises');
  await rename(staged, join(paths.originals, 'new-roll'));
  const result = await importRoll(options);
  assert.equal(result.photos, 2);
  assert.ok((await readdir(paths.manifests)).includes('new-roll.json'));
});

test('one process never takes the ingest lock twice', async () => {
  const { paths, options, events } = await setup();
  const release = await acquireIngestLock(paths);
  // Held by this process: a second holder in the same process is a programming error.
  await assert.rejects(importRoll(options), /already holds/);
  await release();
  assert.ok(!events.some((e) => e['event'] === 'placed'));
});
