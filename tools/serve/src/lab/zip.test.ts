import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { extractEntry, readCentralDirectory, safeRelativePath, within, ZipError } from './zip.ts';
import { makeZip } from './zip-fixture.ts';

async function archive(buffer: Buffer): Promise<{ path: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'lab-zip-'));
  const path = join(dir, 'a.zip');
  await writeFile(path, buffer);
  return { path, dir };
}

const BIG = Buffer.from('frame '.repeat(5000));

test('reads stored and deflated entries and extracts them byte for byte', async () => {
  const { path, dir } = await archive(
    makeZip([
      { name: 'roll/', mode: 0o40755 },
      { name: 'roll/001.tif', data: BIG, deflate: true },
      { name: 'roll/002.jpg', data: Buffer.from('plain') },
    ]),
  );
  const entries = await readCentralDirectory(path, 100);
  assert.deepEqual(
    entries.map((e) => [e.name, e.directory, e.size]),
    [
      ['roll/', true, 0],
      ['roll/001.tif', false, BIG.length],
      ['roll/002.jpg', false, 5],
    ],
  );
  const target = join(dir, 'out', '001.tif');
  assert.equal(await extractEntry(path, entries[1]!, target), BIG.length);
  assert.deepEqual(await readFile(target), BIG);
});

test('reads ZIP64 archives', async () => {
  const { path, dir } = await archive(
    makeZip(
      [
        { name: 'a.tif', data: BIG, deflate: true },
        { name: 'b.tif', data: BIG },
      ],
      { zip64: true },
    ),
  );
  const entries = await readCentralDirectory(path, 100);
  assert.equal(entries.length, 2);
  assert.equal(entries[1]?.size, BIG.length);
  await extractEntry(path, entries[1], join(dir, 'b.tif'));
  assert.deepEqual(await readFile(join(dir, 'b.tif')), BIG);
});

test('refuses an entry that inflates past its stated size (zip bomb)', async () => {
  const { path, dir } = await archive(
    makeZip([{ name: 'bomb.tif', data: BIG, deflate: true, claimSize: 100 }]),
  );
  const [entry] = await readCentralDirectory(path, 10);
  await assert.rejects(extractEntry(path, entry!, join(dir, 'bomb.tif')), ZipError);
});

test('refuses an entry whose checksum is wrong', async () => {
  const { path, dir } = await archive(
    makeZip([{ name: 'x.tif', data: BIG, deflate: true, claimCrc: 1234 }]),
  );
  const [entry] = await readCentralDirectory(path, 10);
  await assert.rejects(extractEntry(path, entry!, join(dir, 'x.tif')), /checksum/);
});

test('refuses encrypted entries and unknown compression', async () => {
  const { path, dir } = await archive(
    makeZip([
      { name: 'secret.tif', data: BIG, encrypted: true },
      { name: 'bzip.tif', data: BIG, method: 12 },
    ]),
  );
  const [secret, bzip] = await readCentralDirectory(path, 10);
  assert.equal(secret?.encrypted, true);
  await assert.rejects(extractEntry(path, secret, join(dir, '1')), /encrypted/);
  await assert.rejects(extractEntry(path, bzip!, join(dir, '2')), /compression/);
});

test('never overwrites: extracting onto an existing file fails', async () => {
  const { path, dir } = await archive(makeZip([{ name: 'a.tif', data: BIG }]));
  const [entry] = await readCentralDirectory(path, 10);
  await writeFile(join(dir, 'a.tif'), 'mine');
  await assert.rejects(extractEntry(path, entry!, join(dir, 'a.tif')), { code: 'EEXIST' });
  assert.equal(await readFile(join(dir, 'a.tif'), 'utf8'), 'mine');
});

test('marks links so they are never extracted', async () => {
  const { path } = await archive(
    makeZip([{ name: 'link', data: Buffer.from('/etc/passwd'), mode: 0o120777 }]),
  );
  const [entry] = await readCentralDirectory(path, 10);
  assert.equal(entry?.symlink, true);
});

test('refuses what is not a ZIP, a truncated one, and too many entries', async () => {
  const junk = await archive(Buffer.from('this is not an archive at all, just text'));
  await assert.rejects(readCentralDirectory(junk.path, 10), ZipError);
  const whole = makeZip([{ name: 'a.tif', data: BIG }]);
  const cut = await archive(whole.subarray(0, whole.length - 30));
  await assert.rejects(readCentralDirectory(cut.path, 10), ZipError);
  const many = await archive(makeZip([{ name: 'a' }, { name: 'b' }, { name: 'c' }]));
  await assert.rejects(readCentralDirectory(many.path, 2), /limit/);
});

test('safeRelativePath keeps nested names and refuses every escape', () => {
  assert.equal(safeRelativePath('roll/sub/001.tif'), 'roll/sub/001.tif');
  assert.equal(safeRelativePath('roll\\001.tif'), 'roll/001.tif');
  assert.equal(safeRelativePath('./roll//001.tif'), null);
  for (const bad of [
    '../x',
    'a/../../x',
    '/etc/passwd',
    'C:/x',
    'C:x',
    'a\u0000b',
    '',
    '/',
    '..',
  ]) {
    assert.equal(safeRelativePath(bad), null, bad);
  }
  assert.throws(() => within('/s/tree', '../x'), ZipError);
  assert.equal(within('/s/tree', 'a/b'), '/s/tree/a/b');
});
