import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { createPrivateSiteServer } from '../server.ts';
import { createSessionToken } from '../session.ts';
import { Lab } from './lab.ts';
import type { AnalysisProvider } from './provider.ts';
import { isJunk, slugify, sniff, type ImportView } from './uploads.ts';
import { fakeImage, makeZip } from './zip-fixture.ts';

const SECRET = 'upload-test-secret';
const cookie = `private_session=${encodeURIComponent(createSessionToken(SECRET))}`;
const MB = 1024 * 1024;

/** Any AI call during an upload is a failure of this feature. */
let aiCalls = 0;
const provider: AnalysisProvider = {
  name: 'forbidden',
  analyze: () => {
    aiCalls += 1;
    return Promise.reject(new Error('no AI calls during uploads'));
  },
  rank: () => {
    aiCalls += 1;
    return Promise.reject(new Error('no AI calls during uploads'));
  },
  suggest: () => {
    aiCalls += 1;
    return Promise.reject(new Error('no AI calls during uploads'));
  },
};

let root = '';
let baseUrl = '';
let lab: Lab;
let close: () => Promise<void> = () => Promise.resolve();
const runs: string[][] = [];
let pipelineFails = false;

function arg(args: readonly string[], name: string): string {
  return args[args.indexOf(name) + 1] ?? '';
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

/** Stands in for tools/pipeline's import-roll: places the tree, writes a manifest. */
async function fakePipeline(
  args: readonly string[],
  emit: (e: Record<string, unknown>) => void,
): Promise<number> {
  runs.push([...args]);
  if (pipelineFails) {
    emit({ event: 'error', message: 'frame 3 could not be decoded' });
    return 1;
  }
  const staged = arg(args, '--staged');
  const slug = arg(args, '--slug');
  const target = join(root, 'originals', slug);
  await rename(staged, target);
  emit({ event: 'placed' });
  const files = await walk(target);
  const photos = [];
  for (const [i, path] of files.entries()) {
    const id = createHash('sha256')
      .update(await readFile(path))
      .digest('hex')
      .slice(0, 16);
    photos.push({
      file: relative(target, path),
      roll: '.',
      sourceId: id,
      width: 10,
      height: 10,
      variants: [],
    });
    emit({ event: 'encoded', done: i + 1, total: files.length });
  }
  await writeFile(
    join(root, 'generated', 'albums', `${slug}.json`),
    JSON.stringify({ schemaVersion: 2, slug, photos }),
  );
  emit({ event: 'done', photos: files.length });
  return 0;
}

async function startLab(worker = true): Promise<void> {
  lab = new Lab({
    root,
    dataDir: join(root, 'private', 'lab'),
    worker,
    provider,
    log: () => {},
    runImport: fakePipeline,
  });
  const server = createPrivateSiteServer({
    distDir: join(root, 'dist'),
    notesPath: join(root, 'notes.yaml'),
    privatePhotosDir: join(root, 'private', 'photos'),
    password: 'pw',
    sessionSecret: SECRET,
    derivativesDir: join(root, 'generated', 'derivatives'),
    generatedAlbumsDir: join(root, 'generated', 'albums'),
    siteOrigin: 'https://example.test',
    statusDir: join(root, 'status'),
    infraServicesPath: join(root, 'services.yaml'),
    whois: () => Promise.resolve(null),
    chats: [],
    lab,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  close = () => new Promise((resolve) => server.close(() => resolve()));
}

async function stopLab(): Promise<void> {
  lab.shutdown();
  await close();
  lab.store.close();
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lab-uploads-'));
  for (const dir of ['generated/albums', 'albums', 'originals/existing', 'lab', 'dist']) {
    await mkdir(join(root, dir), { recursive: true });
  }
  await writeFile(join(root, 'dist', 'index.html'), 'site');
  await writeFile(join(root, 'dist', '404.html'), '404');
  await writeFile(
    join(root, 'lab', 'config.yaml'),
    'uploads:\n  chunkMb: 1\n  minFreeGb: 0\n  maxFiles: 50\n',
  );
  await writeFile(join(root, 'lab', 'instructions.md'), 'Keep the grain.');
  // A roll already in the archive, one of whose frames reappears in uploads.
  const known = fakeImage('tiff', 'already-here');
  const knownId = createHash('sha256').update(known).digest('hex').slice(0, 16);
  await writeFile(
    join(root, 'generated', 'albums', 'existing.json'),
    JSON.stringify({
      schemaVersion: 2,
      slug: 'existing',
      photos: [{ file: '001.tif', sourceId: knownId, width: 1, height: 1 }],
    }),
  );
  await startLab();
});

after(stopLab);

beforeEach(() => {
  runs.length = 0;
  pipelineFails = false;
});

function api(path: string, init: RequestInit = {}, withCookie = true): Promise<Response> {
  return fetch(`${baseUrl}/private/lab/api${path}`, {
    ...init,
    headers: {
      ...(withCookie ? { cookie } : {}),
      ...(init.body && typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json()) as T;
  return body;
}

interface Created {
  import?: ImportView;
  already?: string;
  suggestion?: string;
}

function describeFile(name: string, data: Buffer, lastModified = 1) {
  return { name, size: data.length, lastModified };
}

async function create(
  slug: string,
  files: { name: string; data: Buffer }[],
  extra: Record<string, unknown> = {},
) {
  return api('/uploads', {
    method: 'POST',
    body: JSON.stringify({ slug, files: files.map((f) => describeFile(f.name, f.data)), ...extra }),
  });
}

function put(
  id: string,
  idx: number,
  chunk: number,
  data: Buffer,
  headers: Record<string, string> = {},
) {
  return api(`/uploads/${id}/files/${String(idx)}/chunks/${String(chunk)}`, {
    method: 'PUT',
    body: data,
    headers: {
      'content-type': 'application/octet-stream',
      'x-chunk-sha256': createHash('sha256').update(data).digest('hex'),
      ...headers,
    },
  });
}

/** Uploads every missing piece of every file, then waits for the import. */
async function send(view: ImportView, files: Buffer[]): Promise<ImportView> {
  for (const f of view.files) {
    const data = files[f.idx]!;
    for (let c = 0; c < f.chunks; c += 1) {
      if (f.received.includes(c)) continue;
      const res = await put(
        view.id,
        f.idx,
        c,
        data.subarray(c * f.chunkSize, (c + 1) * f.chunkSize),
      );
      assert.equal(res.status, 200, await res.clone().text());
    }
  }
  await lab.settle();
  return find(view.id);
}

async function find(id: string): Promise<ImportView> {
  const list = await json<{ imports: ImportView[] }>(await api('/uploads'));
  const view = list.imports.find((i) => i.id === id);
  assert.ok(view, `upload ${id} listed`);
  return view;
}

test('helpers: junk, sniffing, names', () => {
  assert.ok(isJunk('__MACOSX/roll/._001.tif'));
  assert.ok(isJunk('roll/.DS_Store'));
  assert.ok(isJunk('roll/._001.tif'));
  assert.ok(isJunk('roll/Thumbs.db'));
  assert.ok(!isJunk('roll/001.tif'));
  assert.equal(sniff(fakeImage('tiff', 'a')), 'tiff');
  assert.equal(sniff(fakeImage('jpeg', 'a')), 'jpeg');
  assert.equal(sniff(Buffer.from('BM....')), null);
  assert.equal(slugify('Roll 12 (Portra 400).zip'), 'roll-12-portra-400');
  assert.equal(slugify('Épreuves.ZIP'), 'epreuves');
});

test('every upload route needs the session', async () => {
  const id = '0123456789abcdef';
  const routes: [string, string][] = [
    ['GET', '/uploads'],
    ['POST', '/uploads'],
    ['PUT', `/uploads/${id}/files/0/chunks/0`],
    ['POST', `/uploads/${id}/cancel`],
    ['POST', `/uploads/${id}/retry`],
    ['POST', `/uploads/${id}/rename`],
    ['POST', `/uploads/${id}/dismiss`],
  ];
  for (const [method, path] of routes) {
    const res = await api(path, { method, ...(method === 'GET' ? {} : { body: '{}' }) }, false);
    assert.ok(
      res.status === 401 || res.status === 303 || res.status === 302,
      `${method} ${path}: ${String(res.status)}`,
    );
  }
});

test('a zipped roll: nested folders kept, wrapper folder and junk dropped, duplicates skipped, no AI', async () => {
  const frames = [fakeImage('tiff', 'f1'), fakeImage('tiff', 'f2'), fakeImage('jpeg', 'f3')];
  const zip = makeZip(
    [
      { name: 'Roll 7/', mode: 0o40755 },
      { name: 'Roll 7/A/001.tif', data: frames[0], deflate: true },
      { name: 'Roll 7/A/002.tif', data: frames[1] },
      { name: 'Roll 7/B/003.jpg', data: frames[2], deflate: true },
      { name: 'Roll 7/B/003-copy.jpg', data: frames[2] },
      { name: 'Roll 7/B/old.tif', data: fakeImage('tiff', 'already-here') },
      { name: 'Roll 7/B/phone.heic', data: Buffer.from('heic') },
      { name: 'Roll 7/notes.txt', data: Buffer.from('hello') },
      { name: 'Roll 7/.DS_Store', data: Buffer.from('x') },
      { name: '__MACOSX/Roll 7/A/._001.tif', data: Buffer.from('x') },
      { name: 'Roll 7/fake.tif', data: Buffer.from('not really a tiff') },
      { name: 'Roll 7/link.tif', data: Buffer.from('/etc/passwd'), mode: 0o120777 },
    ],
    { zip64: true },
  );
  const created = await json<Created>(
    await create('', [{ name: 'Roll 7.zip', data: zip }], {
      filmStock: 'portra400',
      camera: 'Nikon FM2',
      date: '2026-12',
    }),
  );
  assert.equal(created.import?.slug, 'roll-7');
  const done = await send(created.import, [zip]);
  assert.equal(done.state, 'done', done.message);
  assert.equal(done.photos, 3);
  assert.equal(done.report.folder, 'Roll 7');
  assert.deepEqual(done.report.unsupported, ['B/phone.heic']);
  assert.deepEqual(done.report.links, ['link.tif']);
  assert.deepEqual(done.report.notImages, ['fake.tif']);
  assert.deepEqual(
    done.report.duplicates.map((d) => [d.file, d.existing]),
    [
      ['B/003-copy.jpg', 'roll-7/B/003.jpg'],
      ['B/old.tif', 'existing/001.tif'],
    ],
  );
  const placed = (await walk(join(root, 'originals', 'roll-7')))
    .map((p) => relative(join(root, 'originals', 'roll-7'), p))
    .sort();
  assert.deepEqual(placed, ['A/001.tif', 'A/002.tif', 'B/003.jpg']);
  assert.deepEqual(await readFile(join(root, 'originals', 'roll-7', 'A', '001.tif')), frames[0]);
  assert.equal(arg(runs[0]!, '--film-stock'), 'portra400');
  assert.equal(arg(runs[0]!, '--notes'), 'Camera: Nikon FM2. Date: 2026-12');
  assert.equal(
    existsSync(join(root, 'private', 'lab-uploads', done.id)),
    false,
    'upload files removed',
  );
  assert.equal(aiCalls, 0);
});

test('an interrupted upload resumes, sending only the missing pieces', async () => {
  const big = Buffer.alloc(Math.round(2.5 * MB), 7);
  big.set(fakeImage('tiff', 'big'));
  const zip = makeZip([{ name: 'big.tif', data: big }]);
  const first = (await json<Created>(await create('resume', [{ name: 'resume.zip', data: zip }])))
    .import!;
  assert.equal(first.files[0]?.chunks, 3);
  assert.equal((await put(first.id, 0, 1, zip.subarray(MB, 2 * MB))).status, 200);
  // The page was lost; the same file is chosen again.
  const again = (await json<Created>(await create('resume', [{ name: 'resume.zip', data: zip }])))
    .import!;
  assert.equal(again.id, first.id);
  assert.deepEqual(again.files[0]?.received, [1]);
  const done = await send(again, [zip]);
  assert.equal(done.state, 'done', done.message);
  assert.deepEqual(await readFile(join(root, 'originals', 'resume', 'big.tif')), big);
});

test('a damaged or oversized piece is refused and not counted', async () => {
  const image = fakeImage('jpeg', 'piece');
  const view = (await json<Created>(await create('pieces', [{ name: '001.jpg', data: image }])))
    .import!;
  const bad = await put(view.id, 0, 0, image, { 'x-chunk-sha256': 'a'.repeat(64) });
  assert.equal(bad.status, 400);
  const long = await put(view.id, 0, 0, Buffer.concat([image, Buffer.from('extra')]));
  assert.equal(long.status, 400);
  assert.deepEqual((await find(view.id)).files[0]?.received, []);
  const cross = await put(view.id, 0, 0, image, { origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
  const done = await send(await find(view.id), [image]);
  assert.equal(done.state, 'done', done.message);
});

test('loose scans become one roll; a name already used gets an explicit alternative', async () => {
  const taken = await json<Created>(
    await create('existing', [{ name: '1.jpg', data: fakeImage('jpeg', 'n1') }]),
  );
  assert.equal(taken.import, undefined);
  assert.equal(taken.suggestion, 'existing-2');
  const a = fakeImage('jpeg', 'loose-a');
  const b = fakeImage('png', 'loose-b');
  const view = (
    await json<Created>(
      await create('loose', [
        { name: 'a.jpg', data: a },
        { name: 'b.png', data: b },
      ]),
    )
  ).import!;
  const done = await send(view, [a, b]);
  assert.equal(done.state, 'done', done.message);
  assert.equal(done.photos, 2);
  const bmp = await create('bmp', [{ name: 'scan.bmp', data: Buffer.from('BM') }]);
  assert.equal(bmp.status, 400);
});

test('a roll already in the archive is recognized, and nothing is added twice', async () => {
  const frame = fakeImage('tiff', 'already-here');
  const zip = makeZip([{ name: 'again/001.tif', data: frame }]);
  const view = (await json<Created>(await create('again', [{ name: 'again.zip', data: zip }])))
    .import!;
  const done = await send(view, [zip]);
  assert.equal(done.state, 'done');
  assert.match(done.message, /already in the archive/);
  assert.equal(runs.length, 0, 'the pipeline never ran');
  assert.equal(existsSync(join(root, 'originals', 'again')), false);
  // Choosing the same archive again is answered from the record.
  const repeat = await json<Created>(await create('again', [{ name: 'again.zip', data: zip }]));
  assert.equal(repeat.already, 'again');
});

test('a "/" entry for the top folder is skipped; a real absolute path is still refused', async () => {
  const frame = { name: '001.tif', data: fakeImage('tiff', 'root-entry') };
  const zip = makeZip([{ name: '/', mode: 0o40755 }, frame]);
  const view = (await json<Created>(await create('rooted', [{ name: 'rooted.zip', data: zip }])))
    .import!;
  const done = await send(view, [zip]);
  assert.equal(done.state, 'done', done.message);
  assert.equal(done.photos, 1);
  const bad = makeZip([{ name: '/etc/001.tif', data: fakeImage('tiff', 'absolute') }]);
  const refused = (
    await json<Created>(await create('absolute', [{ name: 'absolute.zip', data: bad }]))
  ).import!;
  assert.match((await send(refused, [bad])).message, /outside the roll/);
});

test('malformed and hostile archives fail without writing anything', async () => {
  const cases: [string, Buffer, RegExp][] = [
    ['junk', Buffer.from('PK\u0003\u0004 then nothing sensible at all'), /not a ZIP|cut off/],
    [
      'slip',
      makeZip([{ name: '../../escape.tif', data: fakeImage('tiff', 'e') }]),
      /outside the roll/,
    ],
    [
      'bomb',
      makeZip([{ name: 'b.tif', data: Buffer.alloc(200000, 1), deflate: true, claimSize: 10 }]),
      /zip bomb/,
    ],
    ['crc', makeZip([{ name: 'c.tif', data: fakeImage('tiff', 'c'), claimCrc: 1 }]), /checksum/],
  ];
  for (const [slug, zip, message] of cases) {
    const view = (await json<Created>(await create(slug, [{ name: `${slug}.zip`, data: zip }])))
      .import!;
    const done = await send(view, [zip]);
    assert.equal(done.state, 'failed', slug);
    assert.match(done.message, message, slug);
    assert.equal(existsSync(join(root, 'originals', slug)), false);
  }
  assert.equal(existsSync(join(root, 'escape.tif')), false);
  assert.equal(existsSync(join(root, 'private', 'escape.tif')), false);
  assert.equal(runs.length, 0);
});

test('a failed import can be renamed and retried without uploading again', async () => {
  pipelineFails = true;
  const frame = fakeImage('tiff', 'retry-me');
  const zip = makeZip([{ name: '001.tif', data: frame }]);
  const view = (await json<Created>(await create('flaky', [{ name: 'flaky.zip', data: zip }])))
    .import!;
  const failed = await send(view, [zip]);
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /could not be decoded/);
  pipelineFails = false;
  const renamed = await api(`/uploads/${view.id}/rename`, {
    method: 'POST',
    body: JSON.stringify({ slug: 'steady' }),
  });
  assert.equal(renamed.status, 200);
  assert.equal(
    (await api(`/uploads/${view.id}/retry`, { method: 'POST', body: '{}' })).status,
    200,
  );
  await lab.settle();
  const done = await find(view.id);
  assert.equal(done.state, 'done', done.message);
  assert.ok(existsSync(join(root, 'originals', 'steady', '001.tif')));
});

test('canceling an upload deletes what arrived', async () => {
  const big = Buffer.alloc(Math.round(1.5 * MB), 3);
  const view = (await json<Created>(await create('cancel-me', [{ name: 'c.tif', data: big }])))
    .import!;
  await put(view.id, 0, 0, big.subarray(0, MB));
  assert.ok(existsSync(join(root, 'private', 'lab-uploads', view.id)));
  const res = await json<ImportView>(
    await api(`/uploads/${view.id}/cancel`, { method: 'POST', body: '{}' }),
  );
  assert.equal(res.state, 'cancelled');
  assert.equal(existsSync(join(root, 'private', 'lab-uploads', view.id)), false);
  assert.equal((await put(view.id, 0, 1, big.subarray(MB))).status, 409);
});

test('abandoned uploads are deleted after keepHours', async () => {
  const big = Buffer.alloc(Math.round(1.5 * MB), 4);
  const view = (await json<Created>(await create('abandoned', [{ name: 'a.tif', data: big }])))
    .import!;
  lab.store.db.prepare('UPDATE imports SET updated_at = 0 WHERE id = ?').run(view.id);
  const importer = (lab as unknown as { importer: { cleanup: () => Promise<number> } }).importer;
  assert.equal(await importer.cleanup(), 1);
  assert.equal(existsSync(join(root, 'private', 'lab-uploads', view.id)), false);
});

test('a restart carries on: an interrupted unpack starts over, and only the live server takes uploads', async () => {
  const frame = fakeImage('tiff', 'restart');
  const zip = makeZip([{ name: '001.tif', data: frame }]);
  pipelineFails = true;
  const view = (await json<Created>(await create('restart', [{ name: 'r.zip', data: zip }])))
    .import!;
  assert.equal((await send(view, [zip])).state, 'failed');
  pipelineFails = false;
  // As if the server died half-way through unpacking it.
  lab.store.db.prepare(`UPDATE imports SET state = 'extracting' WHERE id = ?`).run(view.id);
  await stopLab();
  await startLab(false);
  assert.equal(
    (await create('other', [{ name: 'o.jpg', data: fakeImage('jpeg', 'o') }])).status,
    503,
    'the deploy candidate refuses uploads',
  );
  assert.equal((await find(view.id)).state, 'extracting', 'and never touches the queue');
  await stopLab();
  await startLab(true);
  await lab.settle();
  const after = await find(view.id);
  assert.equal(after.state, 'done', after.message);
  assert.deepEqual(await readFile(join(root, 'originals', 'restart', '001.tif')), frame);
  assert.equal(aiCalls, 0);
});
