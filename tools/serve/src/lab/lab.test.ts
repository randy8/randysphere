import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { createPrivateSiteServer } from '../server.ts';
import { createSessionToken } from '../session.ts';
import { Lab } from './lab.ts';
import { ProviderError, type AnalysisProvider, type AnalysisRequest } from './provider.ts';
import { SLIDERS } from './schema.ts';

const SECRET = 'lab-test-secret';
const PASSWORD = 'darkroom';
const none = Object.fromEntries(SLIDERS.map(([name]) => [name, null]));
const IDS = ['a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2', 'c3c3c3c3c3c3c3c3'];

/** A provider scripted per call: each entry answers one request, in order. */
class FakeProvider implements AnalysisProvider {
  readonly name = 'fake';
  readonly requests: AnalysisRequest[] = [];
  script: ('ok' | 'retryable' | 'fatal' | 'invalid')[] = [];

  analyse(request: AnalysisRequest) {
    this.requests.push(request);
    const step = this.script.shift() ?? 'ok';
    const usage = {
      inputTokens: 5000,
      outputTokens: 2000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    if (step === 'retryable') {
      return Promise.reject(new ProviderError('Rate-limited by the API.', { retryable: true }));
    }
    if (step === 'fatal') {
      return Promise.reject(
        new ProviderError('Claude declined.', {
          retryable: false,
          usage,
          model: 'claude-opus-5-5',
        }),
      );
    }
    const labels = step === 'invalid' ? request.labels.slice(1) : request.labels;
    return Promise.resolve({
      model: request.config.model,
      usage,
      json: {
        summary: 'Three frames.',
        filmCharacter: 'Portra.',
        commonIssues: [],
        baseline: { ...none, tint: 5 },
        baselineRationale: 'Green scan cast.',
        syncGroups: [
          {
            name: 'Pair',
            frames: ['F01', 'F02'],
            adjustments: { ...none, exposure: 0.3 },
            rationale: 'Same light.',
          },
        ],
        frames: labels.map((frame, i) => ({
          frame,
          aesthetic: 'Good.',
          technical: 'Fine.',
          category: i === 2 ? 'standout' : 'batch_correction',
          priority: i === 2 ? 'high' : 'low',
          adjustments: none,
          toneCurve: null,
          hsl: [],
          crop: null,
          straighten: null,
          defects: [],
          explanation: 'Sync the baseline.',
        })),
      },
    });
  }
}

interface Job {
  status: string;
  error: string | null;
}
interface Library {
  rolls: {
    key: string;
    filmStock: string;
    analysis: { state: string };
    estimate: { usd: number };
  }[];
  unprocessed: { rolls: string[] };
  spending: { calls: number; costUsd: number; failedCalls: number };
}
interface RollDetail {
  analysis: { state: string; syncGroups: { frames: string[] }[] };
  job: Job;
  frames: {
    category: string;
    priority: string;
    group: number | null;
    rating: number | null;
    review: { notes: string } | null;
  }[];
}
interface ReviewBody {
  status: string;
  priority: string | null;
  notes: string;
}
interface Enqueued {
  queued: string[];
  current: string[];
}

let root: string;
let baseUrl: string;
let lab: Lab;
const provider = new FakeProvider();
let close: () => Promise<void>;
const cookie = `private_session=${encodeURIComponent(createSessionToken(SECRET))}`;

async function writeRollsYaml(filmStock: string): Promise<void> {
  await writeFile(
    join(root, 'albums', 'b1', 'rolls.yaml'),
    `rolls:\n  - id: .\n    filmStock: '${filmStock}'\n    notes: ''\n`,
  );
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'lab-'));
  await mkdir(join(root, 'generated', 'albums'), { recursive: true });
  await mkdir(join(root, 'albums', 'b1'), { recursive: true });
  await mkdir(join(root, 'lab'), { recursive: true });
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'dist', 'index.html'), '<h1>site</h1>');
  await writeFile(join(root, 'dist', '404.html'), '<h1>404</h1>');
  const photos = [];
  for (const [index, id] of IDS.entries()) {
    const key = `p/${id}/1200-0000000${String(index)}.jpg`;
    await mkdir(join(root, 'generated', 'derivatives', 'p', id), { recursive: true });
    await writeFile(join(root, 'generated', 'derivatives', key), 'jpeg bytes');
    photos.push({
      file: `00${String(index)}.tif`,
      roll: '.',
      sourceId: id,
      width: 3000,
      height: 2000,
      variants: [
        { format: 'avif', width: 320, height: 213, key: `p/${id}/320-aaaaaaaa.avif`, bytes: 1 },
        { format: 'jpeg', width: 1200, height: 800, key, bytes: 1 },
      ],
    });
  }
  await writeFile(
    join(root, 'generated', 'albums', 'b1.json'),
    JSON.stringify({ schemaVersion: 2, slug: 'b1', rolls: [{ id: '.', photoCount: 3 }], photos }),
  );
  await writeRollsYaml('portra400');
  await writeFile(
    join(root, 'albums', 'b1', 'photos.yaml'),
    `photos:\n  - file: 000.tif\n    sourceId: ${IDS[0]!}\n    rating: 2\n`,
  );
  await writeFile(
    join(root, 'lab', 'config.yaml'),
    'model: claude-opus-5-5\nmaxAttempts: 2\nprices:\n  claude-opus-5-5: { input: 4, output: 20 }\n',
  );
  await writeFile(join(root, 'lab', 'instructions.md'), 'Keep the grain.');

  lab = new Lab({
    root,
    dataDir: join(root, 'private', 'lab'),
    worker: true,
    provider,
    log: () => {},
    backoffMs: () => 0,
  });
  const server = createPrivateSiteServer({
    distDir: join(root, 'dist'),
    notesPath: join(root, 'notes.yaml'),
    privatePhotosDir: join(root, 'private', 'photos'),
    password: PASSWORD,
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
});

after(async () => {
  lab.shutdown();
  await close();
  lab.store.close();
});

function api(path: string, init: RequestInit = {}, withCookie = true): Promise<Response> {
  return fetch(`${baseUrl}/private/lab${path}`, {
    ...init,
    headers: {
      ...(withCookie ? { cookie } : {}),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
    redirect: 'manual',
  });
}

async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await api(path, init);
  assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
  return (await res.json()) as T;
}

async function analyse(body: unknown): Promise<Enqueued> {
  const result = await json<Enqueued>('/api/analyze', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  await lab.settle();
  return result;
}

test('without a session, the lab shows the login gate and every other path is 401', async () => {
  const home = await api('/', {}, false);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /name="next" value="\/private\/lab\/"/);
  assert.doesNotMatch(html, /Film Lab/);
  for (const [path, init] of [
    ['/api/library', {}],
    ['/api/queue', {}],
    ['/api/rolls/b1%2F.', {}],
    ['/static/lab.js', {}],
    ['/api/analyze', { method: 'POST', body: '{"rolls":"unprocessed"}' }],
    ['/api/reviews/a1a1a1a1a1a1a1a1', { method: 'PUT', body: '{"status":"completed"}' }],
  ] as const) {
    const res = await api(path, init, false);
    assert.equal(res.status, 401, path);
  }
  const forged = await api(
    '/api/library',
    { headers: { cookie: 'private_session=9999999999.deadbeef' } },
    false,
  );
  assert.equal(forged.status, 401);
  assert.equal(provider.requests.length, 0);
});

test('logging in from the lab gate returns to the lab; any other next goes to /private', async () => {
  const login = (next: string) =>
    fetch(`${baseUrl}/private/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: PASSWORD, next }).toString(),
      redirect: 'manual',
    });
  assert.equal((await login('/private/lab/')).headers.get('location'), '/private/lab/');
  assert.equal((await login('https://evil.example/')).headers.get('location'), '/private');
});

test('the library lists the roll with an estimate before anything runs', async () => {
  const library = await json<Library>('/api/library');
  assert.equal(library.rolls.length, 1);
  const roll = library.rolls[0]!;
  assert.equal(roll.key, 'b1/.');
  assert.equal(roll.filmStock, 'portra400');
  assert.equal(roll.analysis.state, 'none');
  assert.ok(roll.estimate.usd > 0);
  assert.deepEqual(library.unprocessed.rolls, ['b1/.']);
});

test('analysing sends every frame once, stores the result, and records the cost', async () => {
  const result = await analyse({ rolls: 'unprocessed' });
  assert.deepEqual(result.queued, ['b1/.']);
  assert.equal(provider.requests.length, 1);
  const request = provider.requests[0]!;
  assert.deepEqual(request.labels, ['F01', 'F02', 'F03']);
  assert.ok(request.imagePaths.every((path) => path.endsWith('.jpg')));
  assert.equal(request.config.instructions, 'Keep the grain.');

  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.analysis.state, 'current');
  assert.deepEqual(roll.analysis.syncGroups[0]!.frames, [IDS[0], IDS[1]]);
  assert.equal(roll.frames[2]!.category, 'standout');
  assert.equal(roll.frames[0]!.group, 0);
  assert.equal(roll.frames[0]!.rating, 2);

  const library = await json<Library>('/api/library');
  assert.equal(library.spending.calls, 1);
  assert.equal(library.spending.costUsd.toFixed(3), ((5000 * 4 + 2000 * 20) / 1e6).toFixed(3));
});

test('an unchanged roll is not sent again unless forced', async () => {
  const result = await analyse({ rolls: ['b1/.'] });
  assert.deepEqual(result.current, ['b1/.']);
  assert.equal(provider.requests.length, 1);
});

test('changing the film stock marks the analysis stale without re-running it', async () => {
  await writeRollsYaml('ektar100');
  const library = await json<Library>('/api/library');
  assert.equal(library.rolls[0]!.analysis.state, 'stale');
  assert.deepEqual(library.unprocessed.rolls, []);
  assert.equal(provider.requests.length, 1);
});

test('a retryable failure is retried and the failed call is logged', async () => {
  provider.script = ['retryable', 'ok'];
  await analyse({ rolls: ['b1/.'] });
  assert.equal(provider.requests.length, 3);
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.job.status, 'done');
  assert.equal(roll.analysis.state, 'current');
});

test('an answer that fails validation is retried, then the job fails with the reason', async () => {
  provider.script = ['invalid', 'invalid'];
  await analyse({ rolls: ['b1/.'], force: true });
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.job.status, 'failed');
  assert.match(roll.job.error ?? '', /missing F01/);
  // The last good analysis is still there.
  assert.equal(roll.analysis.state, 'current');
  const library = await json<Library>('/api/library');
  assert.ok(library.spending.failedCalls >= 2);
});

test('a non-retryable failure fails at once', async () => {
  const before = provider.requests.length;
  provider.script = ['fatal'];
  await analyse({ rolls: ['b1/.'], force: true });
  assert.equal(provider.requests.length, before + 1);
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.job.status, 'failed');
  assert.match(roll.job.error ?? '', /declined/);
});

test('a job left running by a stopped process resumes in the next one', async () => {
  lab.store.enqueue('b1/.', 'x');
  lab.store.claimNext(); // as if a process died mid-analysis
  assert.equal(lab.store.job('b1/.')?.status, 'running');
  const before = provider.requests.length;
  const next = new Lab({
    root,
    dataDir: join(root, 'private', 'lab'),
    worker: true,
    provider,
    log: () => {},
    backoffMs: () => 0,
  });
  await next.settle();
  next.shutdown();
  next.store.close();
  assert.equal(provider.requests.length, before + 1);
  assert.equal(lab.store.job('b1/.')?.status, 'done');
});

test('reviews persist, override the AI call, and reject bad values', async () => {
  const review = await json<ReviewBody>(`/api/reviews/${IDS[2]!}`, {
    method: 'PUT',
    body: JSON.stringify({ status: 'edited', priority: 'low', notes: 'Warmed it up.' }),
  });
  assert.equal(review.status, 'edited');
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.frames[2]!.priority, 'low');
  assert.equal(roll.frames[2]!.category, 'standout');
  assert.equal(roll.frames[2]!.review?.notes, 'Warmed it up.');

  const cleared = await json<ReviewBody>(`/api/reviews/${IDS[2]!}`, {
    method: 'PUT',
    body: JSON.stringify({ priority: null }),
  });
  assert.equal(cleared.priority, null);
  assert.equal(cleared.notes, 'Warmed it up.');

  const bad = await api(`/api/reviews/${IDS[2]!}`, {
    method: 'PUT',
    body: JSON.stringify({ status: 'lost' }),
  });
  assert.equal(bad.status, 400);
  const queue = await json<{ frames: unknown[] }>('/api/queue');
  assert.equal(queue.frames.length, 3);
});

test('writes must be JSON and not cross-site', async () => {
  const form = await api('/api/analyze', {
    method: 'POST',
    body: 'rolls=unprocessed',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(form.status, 415);
  const cross = await api('/api/cancel', {
    method: 'POST',
    body: '{}',
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(cross.status, 403);
});

test('a server without a worker (deploy candidate, preview) refuses to analyse', async () => {
  const candidate = new Lab({
    root,
    dataDir: join(root, 'private', 'lab'),
    worker: false,
    provider,
    log: () => {},
  });
  const server = createServer((req, res) => {
    void candidate.handle(req, res, new URL(req.url ?? '/', 'http://localhost'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const before = provider.requests.length;
  const res = await fetch(`http://127.0.0.1:${String(port)}/private/lab/api/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rolls: ['b1/.'], force: true }),
  });
  assert.equal(res.status, 409);
  const library = (await (
    await fetch(`http://127.0.0.1:${String(port)}/private/lab/api/library`)
  ).json()) as {
    config: { worker: boolean };
  };
  assert.equal(library.config.worker, false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  candidate.store.close();
  assert.equal(provider.requests.length, before);
});
