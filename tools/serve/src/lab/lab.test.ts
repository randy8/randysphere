import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { createPrivateSiteServer } from '../server.ts';
import { createSessionToken } from '../session.ts';
import { Lab } from './lab.ts';
import {
  ProviderError,
  type AnalysisProvider,
  type AnalysisRequest,
  type RankRequest,
  type SuggestRequest,
} from './provider.ts';

const SECRET = 'lab-test-secret';
const PASSWORD = 'darkroom';
const IDS = ['a1a1a1a1a1a1a1a1', 'b2b2b2b2b2b2b2b2', 'c3c3c3c3c3c3c3c3'];
const usage = { inputTokens: 5000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** A provider scripted per call: each entry answers one request, in order. */
class FakeProvider implements AnalysisProvider {
  readonly name = 'fake';
  readonly requests: AnalysisRequest[] = [];
  readonly suggestions: SuggestRequest[] = [];
  script: ('ok' | 'retryable' | 'fatal' | 'invalid' | 'auth' | 'dropped')[] = [];
  /** Resolves the next analysis only when released; for concurrency tests. */
  gate: Promise<void> | null = null;

  async analyze(request: AnalysisRequest) {
    this.requests.push(request);
    if (this.gate) await this.gate;
    const step = this.script.shift() ?? 'ok';
    if (step === 'retryable') {
      throw new ProviderError('Rate-limited by the API.', { retryable: true, billing: 'none' });
    }
    if (step === 'auth') {
      throw new ProviderError('The Anthropic API key was refused.', {
        retryable: false,
        billing: 'none',
      });
    }
    if (step === 'dropped') {
      throw new ProviderError('The connection dropped.', { retryable: false, billing: 'unknown' });
    }
    if (step === 'fatal') {
      throw new ProviderError('Claude declined.', {
        retryable: false,
        usage,
        model: 'claude-opus-5-5',
      });
    }
    const labels = step === 'invalid' ? request.labels.slice(1) : request.labels;
    return {
      model: request.config.model,
      usage,
      json: {
        summary: 'Three frames.',
        monochrome: false,
        keep: 'Portra warmth.',
        scanIssues: [],
        baseline: [{ slider: 'tint', value: 5 }],
        baselineWhy: 'Green scan cast.',
        groups: [
          {
            name: 'Pair',
            frames: ['F01', 'F02'],
            adjust: [{ slider: 'exposure', value: 0.3 }],
            why: 'Same light.',
          },
        ],
        similar: [{ frames: ['F01', 'F02'], best: 'F02', why: 'Same moment.' }],
        frames: labels.map((frame, i) => ({
          frame,
          category: i === 2 ? 'standout' : 'batch_correction',
          priority: i === 2 ? 'high' : 'low',
          cause: 'scan',
          assessment: 'Good.',
          edit: 'Sync the baseline.',
          adjust: i === 1 ? [{ slider: 'contrast', value: 10 }] : [],
          curve: '',
          hsl: [],
          crop: '',
          straighten: 0,
          defects: [],
        })),
      },
    };
  }

  readonly rankings: RankRequest[] = [];
  rankStep: 'ok' | 'fatal' | 'invalid' = 'ok';
  rankGate: Promise<void> | null = null;
  async rank(request: RankRequest) {
    this.rankings.push(request);
    if (this.rankGate) await this.rankGate;
    if (this.rankStep === 'fatal') {
      throw new ProviderError('The API refused sk-ant-secret-key.', {
        retryable: true,
        billing: 'none',
      });
    }
    return {
      model: request.model,
      usage: { inputTokens: 4000, outputTokens: 3000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      json: {
        groups:
          this.rankStep === 'invalid'
            ? []
            : [
                { frames: ['F03'], why: 'A moment.' },
                { frames: ['F02'], why: 'Clear.' },
                { frames: ['F01'], why: 'Flat light.' },
              ],
        lifts: [
          {
            frame: 'F01',
            level: 'F03',
            holding: 'A green cast.',
            edit: 'Tint and exposure.',
            why: 'The wall glows.',
            inherent: '',
          },
        ],
        taste: [],
      },
    };
  }

  suggest(request: SuggestRequest) {
    this.suggestions.push(request);
    return Promise.resolve({
      model: request.model,
      usage: { inputTokens: 1500, outputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0 },
      json: {
        profile: '## Color\n- Keeps Portra warm; rejects neutralizing.',
        changes: [{ change: 'Added color preference', evidence: 'Two written reasons.' }],
      },
    });
  }
}

interface Job {
  status: string;
  error: string | null;
}
interface Spending {
  calls: number;
  measuredUsd: number;
  provisionalUsd: number;
  failedCalls: number;
  unknownCalls: number;
}
interface Library {
  rolls: {
    key: string;
    filmStock: string;
    analysis: { state: string };
    estimate: { usd: number; tokensIn: number };
  }[];
  unprocessed: { rolls: string[] };
  spending: { all: Spending; today: { measuredUsd: number; provisionalUsd: number } };
  profile: { version: number } | null;
}
interface RollDetail {
  analysis: {
    id: number;
    state: string;
    groups: { frames: string[] }[];
    baseline: Record<string, number>;
  };
  history: { id: number }[];
  job: Job;
  frames: {
    category: string;
    priority: string;
    published: boolean;
    ai: {
      group: number | null;
      total: Record<string, number>;
      similar: { best: string | null } | null;
    } | null;
    review: { notes: string } | null;
  }[];
}
interface ReviewBody {
  status: string;
  priority: string | null;
  notes: string;
  aesthetic: string | null;
  advice: string | null;
  reason: string;
}
interface Event {
  field: string;
  oldValue: string | null;
  newValue: string | null;
  analysisId: number | null;
  analysisVersion: number | null;
  profileVersion: number | null;
}
interface Enqueued {
  queued: string[];
  current: string[];
  skipped: string[];
  refused: { key: string; reason: string }[];
}
interface ProfileView {
  active: { version: number; body: string; source: string } | null;
  versions: { version: number }[];
  proposal: { id: number; body: string } | null;
  summary: {
    aesthetic: { agree: number; disagree: number };
    advice: { useful: number; notUseful: number };
    priority: { promoted: number; demoted: number };
    reasons: { text: string }[];
    since: { events: number };
  };
  lastEventId: number;
  limitChars: number;
  suggest: { estimate: { usd: number } };
}

let root: string;
let baseUrl: string;
let lab: Lab;
const provider = new FakeProvider();
let close: () => Promise<void>;
const cookie = `private_session=${encodeURIComponent(createSessionToken(SECRET))}`;

async function writeConfig(extra = ''): Promise<void> {
  await writeFile(
    join(root, 'lab', 'config.yaml'),
    'model: claude-opus-5-5\nmaxAttempts: 2\nprices:\n  claude-opus-5-5: { input: 4, output: 20 }\n' +
      '  claude-sonnet-5-5: { input: 2, output: 10 }\n' +
      extra,
  );
}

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
  await writeConfig();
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

function send<T>(method: string, path: string, body: unknown): Promise<T> {
  return json<T>(path, { method, body: JSON.stringify(body) });
}

async function analyze(body: unknown): Promise<Enqueued> {
  const result = await send<Enqueued>('POST', '/api/analyze', body);
  await lab.settle();
  return result;
}

const calls = (): number =>
  provider.requests.length + provider.suggestions.length + provider.rankings.length;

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
    ['/api/analyses/1', {}],
    ['/api/profile', {}],
    ['/api/reviews/a1a1a1a1a1a1a1a1/history', {}],
    ['/static/lab.js', {}],
    ['/api/selection', {}],
    ['/api/selection/a1a1a1a1a1a1a1a1', { method: 'PUT', body: '{"published":true}' }],
    ['/api/rolls/b1%2F.', { method: 'PUT', body: '{"filmStock":"","notes":""}' }],
    ['/api/analyze', { method: 'POST', body: '{"rolls":"unprocessed"}' }],
    ['/api/rolls/b1%2F./rank', { method: 'POST', body: '{"confirm":true}' }],
    ['/api/reviews/a1a1a1a1a1a1a1a1', { method: 'PUT', body: '{"status":"completed"}' }],
    ['/api/profile', { method: 'POST', body: '{"body":"x"}' }],
    ['/api/profile/rollback', { method: 'POST', body: '{"version":1}' }],
    ['/api/profile/suggest', { method: 'POST', body: '{"confirm":true}' }],
    ['/api/profile/proposals/1', { method: 'POST', body: '{"action":"accept"}' }],
    ['/static/../../../private/lab/lab.db', {}],
  ] as const) {
    const res = await api(path, init, false);
    assert.ok([401, 404].includes(res.status), `${path}: ${String(res.status)}`);
    assert.notEqual(res.status, 200, path);
  }
  const forged = await api(
    '/api/library',
    { headers: { cookie: 'private_session=9999999999.deadbeef' } },
    false,
  );
  assert.equal(forged.status, 401);
  assert.equal(calls(), 0);
});

test('the database and backups are never served, with or without a session', async () => {
  for (const path of [
    '/private/lab/lab.db',
    '/private/lab/backups/',
    '/private/lab/static/lab.db',
    '/lab/config.yaml',
    '/private/lab/static/..%2Flab.ts',
  ]) {
    const res = await fetch(`${baseUrl}${path}`, { headers: { cookie }, redirect: 'manual' });
    assert.notEqual(res.status, 200, path);
  }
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
  assert.ok(roll.estimate.usd > 0 && roll.estimate.usd < 1);
  // Priced on the 1200px JPEGs sent, not the 3000px originals.
  assert.equal(roll.estimate.tokensIn, 1800 + 4 + 3 * (43 * 29 + 12));
  assert.deepEqual(library.unprocessed.rolls, ['b1/.']);
  assert.equal(library.profile, null);
});

test('analyzing sends every frame once, stores the result, and records the cost', async () => {
  const result = await analyze({ rolls: 'unprocessed' });
  assert.deepEqual(result.queued, ['b1/.']);
  assert.equal(provider.requests.length, 1);
  const request = provider.requests[0]!;
  assert.deepEqual(request.labels, ['F01', 'F02', 'F03']);
  assert.ok(request.imagePaths.every((path) => path.endsWith('.jpg')));
  assert.equal(request.config.instructions, 'Keep the grain.');
  assert.equal(request.profile, '');

  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.analysis.state, 'current');
  assert.deepEqual(roll.analysis.groups[0]!.frames, [IDS[0], IDS[1]]);
  assert.equal(roll.frames[2]!.category, 'standout');
  assert.equal(roll.frames[0]!.ai?.group, 0);
  assert.equal(roll.frames[0]!.published, false);
  // Totals are baseline + group + frame, each once.
  assert.deepEqual(roll.frames[1]!.ai?.total, { tint: 5, exposure: 0.3, contrast: 10 });
  assert.deepEqual(roll.frames[2]!.ai?.total, { tint: 5 });
  assert.equal(roll.frames[0]!.ai?.similar?.best, IDS[1]);

  const library = await json<Library>('/api/library');
  assert.equal(library.spending.all.calls, 1);
  assert.equal(
    library.spending.all.measuredUsd.toFixed(3),
    ((5000 * 4 + 2000 * 20) / 1e6).toFixed(3),
  );
  assert.equal(library.spending.all.provisionalUsd, 0);
});

test('an unchanged roll is not sent again unless forced', async () => {
  const result = await analyze({ rolls: ['b1/.'] });
  assert.deepEqual(result.current, ['b1/.']);
  assert.equal(provider.requests.length, 1);
});

test('the same roll is never queued twice or sent twice at once', async () => {
  let release!: () => void;
  provider.gate = new Promise((resolve) => (release = resolve));
  const before = provider.requests.length;
  const [a, b] = await Promise.all([
    send<Enqueued>('POST', '/api/analyze', { rolls: ['b1/.', 'b1/.'], force: true }),
    send<Enqueued>('POST', '/api/analyze', { rolls: ['b1/.'], force: true }),
  ]);
  assert.equal(a.queued.length + b.queued.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  const again = await send<Enqueued>('POST', '/api/analyze', { rolls: ['b1/.'], force: true });
  assert.deepEqual(again.skipped, ['b1/.']);
  provider.gate = null;
  release();
  await lab.settle();
  assert.equal(provider.requests.length, before + 1);
});

test('re-analysis keeps every earlier analysis, readable for comparison', async () => {
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.history.length, 2);
  const earlier = await json<{ id: number; frames: Record<string, unknown> }>(
    `/api/analyses/${String(roll.history[1]!.id)}`,
  );
  assert.deepEqual(Object.keys(earlier.frames).sort(), [...IDS].sort());
  assert.equal(lab.store.analysesOf('b1/.').length, 2);
});

test('changing the film stock marks the analysis stale without re-running it', async () => {
  await writeRollsYaml('ektar100');
  const library = await json<Library>('/api/library');
  assert.equal(library.rolls[0]!.analysis.state, 'stale');
  assert.deepEqual(library.unprocessed.rolls, ['b1/.']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(provider.requests.length, 2);
});

test('a retryable failure is retried and the unbilled failure costs nothing', async () => {
  provider.script = ['retryable', 'ok'];
  const before = lab.store.spending();
  await analyze({ rolls: ['b1/.'] });
  assert.equal(provider.requests.length, 4);
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.job.status, 'done');
  assert.equal(roll.analysis.state, 'current');
  const after = lab.store.spending();
  assert.equal(after.failedCalls, before.failedCalls + 1);
  assert.equal(
    (after.measuredUsd - before.measuredUsd).toFixed(3),
    ((5000 * 4 + 2000 * 20) / 1e6).toFixed(3),
  );
});

test('an answer that fails validation is retried, then the job fails with the reason', async () => {
  provider.script = ['invalid', 'invalid'];
  await analyze({ rolls: ['b1/.'], force: true });
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.job.status, 'failed');
  assert.match(roll.job.error ?? '', /missing F01/);
  // The last good analysis is still there.
  assert.equal(roll.analysis.state, 'current');
});

test('permanent errors (credentials, refusals) fail at once and are not retried', async () => {
  for (const step of ['auth', 'fatal'] as const) {
    const before = provider.requests.length;
    provider.script = [step];
    await analyze({ rolls: ['b1/.'], force: true });
    assert.equal(provider.requests.length, before + 1, step);
    const roll = await json<RollDetail>('/api/rolls/b1%2F.');
    assert.equal(roll.job.status, 'failed');
  }
});

test('a call with an unknown billing outcome counts at its estimate', async () => {
  provider.script = ['dropped'];
  await analyze({ rolls: ['b1/.'], force: true });
  const spending = lab.store.spending();
  assert.equal(spending.unknownCalls, 1);
  assert.ok(spending.provisionalUsd > 0);
});

test('a call left pending by a stopped process becomes unknown; its job resumes', async () => {
  lab.store.enqueue('b1/.', 'x', 0.1);
  lab.store.claim('b1/.'); // as if a process died mid-analysis
  lab.store.startCall({
    kind: 'roll',
    rollKey: 'b1/.',
    model: 'claude-opus-5-5',
    frames: 3,
    estimateUsd: 0.1,
  });
  const before = provider.requests.length;
  const unknownBefore = lab.store.spending().unknownCalls;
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
  assert.equal(lab.store.spending().unknownCalls, unknownBefore + 1);
});

test('a paid answer that cannot be saved is kept in a file and not retried', async () => {
  const original = lab.store.saveAnalysis.bind(lab.store);
  lab.store.saveAnalysis = () => {
    throw new Error('disk full');
  };
  const before = provider.requests.length;
  try {
    await analyze({ rolls: ['b1/.'], force: true });
  } finally {
    lab.store.saveAnalysis = original;
  }
  assert.equal(provider.requests.length, before + 1);
  const job = lab.store.job('b1/.');
  assert.equal(job?.status, 'failed');
  assert.match(job?.error ?? '', /Not retried/);
  assert.equal(readdirSync(join(root, 'private', 'lab', 'unsaved')).length, 1);
});

test('spending limits refuse rolls before anything is sent', async () => {
  const before = provider.requests.length;
  await writeConfig('limits: { perRollUsd: 0.01 }\n');
  const perRoll = await analyze({ rolls: ['b1/.'], force: true });
  assert.deepEqual(perRoll.queued, []);
  assert.match(perRoll.refused[0]!.reason, /per-roll limit/);

  await writeConfig('limits: { dailyUsd: 0.2 }\n');
  const daily = await analyze({ rolls: ['b1/.'], force: true });
  assert.deepEqual(daily.queued, []);
  assert.match(daily.refused[0]!.reason, /today's limit/);

  // A job queued under a generous limit is still checked when dispatched.
  lab.store.enqueue('b1/.', 'y', 0.1);
  await analyze({ rolls: [] }); // kicks the runner
  assert.equal(provider.requests.length, before);
  assert.equal(lab.store.job('b1/.')?.status, 'failed');
  assert.match(lab.store.job('b1/.')?.error ?? '', /daily limit/);
  await writeConfig();
});

test('reviews persist, override the AI call, and reject bad values', async () => {
  const review = await send<ReviewBody>('PUT', `/api/reviews/${IDS[2]!}`, {
    status: 'edited',
    priority: 'low',
    notes: 'Warmed it up.',
  });
  assert.equal(review.status, 'edited');
  const roll = await json<RollDetail>('/api/rolls/b1%2F.');
  assert.equal(roll.frames[2]!.priority, 'low');
  assert.equal(roll.frames[2]!.category, 'standout');
  assert.equal(roll.frames[2]!.review?.notes, 'Warmed it up.');

  const cleared = await send<ReviewBody>('PUT', `/api/reviews/${IDS[2]!}`, { priority: null });
  assert.equal(cleared.priority, null);
  assert.equal(cleared.notes, 'Warmed it up.');

  for (const body of [{ status: 'lost' }, { aesthetic: 'meh' }, { advice: 'sure' }]) {
    const bad = await api(`/api/reviews/${IDS[2]!}`, { method: 'PUT', body: JSON.stringify(body) });
    assert.equal(bad.status, 400);
  }
  const queue = await json<{ frames: unknown[] }>('/api/queue');
  assert.equal(queue.frames.length, 3);
});

test('review history: one event per real change, linked to the analysis; autosaves are not events', async () => {
  const id = IDS[0]!;
  const history = async (): Promise<Event[]> =>
    (await json<{ events: Event[] }>(`/api/reviews/${id}/history`)).events;
  const before = calls();
  await send('PUT', `/api/reviews/${id}`, { aesthetic: 'disagree', advice: 'not_useful' });
  await send('PUT', `/api/reviews/${id}`, { aesthetic: 'disagree' }); // unchanged
  await send('PUT', `/api/reviews/${id}`, { reason: 'Too' });
  await send('PUT', `/api/reviews/${id}`, { reason: 'Too neutral' });
  await send('PUT', `/api/reviews/${id}`, {
    reason: 'Too neutral; the cast is the point',
    commit: true,
  });
  await send('PUT', `/api/reviews/${id}`, {
    reason: 'Too neutral; the cast is the point',
    commit: true,
  });
  await send('PUT', `/api/reviews/${id}`, { status: 'skipped', priority: 'high' });
  const events = await history();
  assert.deepEqual(
    events.map((e) => e.field),
    ['aesthetic', 'advice', 'reason', 'status', 'priority'],
  );
  assert.deepEqual(
    events.map((e) => [e.oldValue, e.newValue]),
    [
      [null, 'disagree'],
      [null, 'not_useful'],
      ['', 'Too neutral; the cast is the point'],
      ['todo', 'skipped'],
      [null, 'high'],
    ],
  );
  const latest = lab.store.latestAnalysis('b1/.')!;
  assert.ok(events.every((e) => e.analysisId === latest.id && e.analysisVersion === 2));
  assert.equal(calls(), before, 'reviewing makes no API calls');
});

test('feedback summary counts only explicit feedback; skipped is not negative', async () => {
  await send('PUT', `/api/reviews/${IDS[1]!}`, { status: 'skipped' });
  const view = await json<ProfileView>('/api/profile');
  assert.deepEqual(view.summary.aesthetic, {
    agree: 0,
    disagree: 1,
    byCategory: { batch_correction: { disagree: 1 } },
    byStock: { ektar100: { disagree: 1 } },
  } as unknown as ProfileView['summary']['aesthetic']);
  assert.equal(view.summary.advice.notUseful, 1);
  assert.equal(view.summary.advice.useful, 0);
  assert.equal(view.summary.priority.promoted, 1);
  assert.equal(view.summary.reasons[0]?.text, 'Too neutral; the cast is the point');
  assert.ok(view.summary.since.events > 0);
});

test('a profile edit is a new version, queues nothing, and marks analyses "older profile"', async () => {
  const before = calls();
  const jobsBefore = JSON.stringify([...lab.store.jobs().values()]);
  const view = await json<ProfileView>('/api/profile');
  const v1 = await send<{ version: number }>('POST', '/api/profile', {
    body: '## Color\n- Keep casts the stock gives.',
    note: 'First pass',
    eventsThrough: view.lastEventId,
  });
  assert.equal(v1.version, 1);
  const library = await json<Library>('/api/library');
  assert.equal(library.profile?.version, 1);
  assert.equal(library.rolls[0]!.analysis.state, 'older_profile');
  assert.deepEqual(library.unprocessed.rolls, [], 'an older profile is not "unprocessed"');
  assert.equal(JSON.stringify([...lab.store.jobs().values()]), jobsBefore);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls(), before, 'editing the profile makes no API calls');

  const same = await api('/api/profile', {
    method: 'POST',
    body: JSON.stringify({ body: '## Color\n- Keep casts the stock gives.' }),
  });
  assert.equal(same.status, 409);
  const long = await api('/api/profile', {
    method: 'POST',
    body: JSON.stringify({ body: 'x'.repeat(view.limitChars + 1) }),
  });
  assert.equal(long.status, 400);
});

test('an analysis records the profile it used, and the next request sends it', async () => {
  await analyze({ rolls: ['b1/.'] });
  const last = provider.requests.at(-1)!;
  assert.match(last.profile, /Keep casts/);
  assert.equal(lab.store.latestAnalysis('b1/.')?.profileVersion, 1);
  const library = await json<Library>('/api/library');
  assert.equal(library.rolls[0]!.analysis.state, 'current');
});

test('rollback is a new version with the old text; every version is kept', async () => {
  await send('POST', '/api/profile', { body: '## Color\n- Prefers neutral.' });
  const rolled = await send<{ version: number; body: string }>('POST', '/api/profile/rollback', {
    version: 1,
  });
  assert.equal(rolled.version, 3);
  assert.match(rolled.body, /Keep casts/);
  const view = await json<ProfileView>('/api/profile');
  assert.deepEqual(
    view.versions.map((v) => v.version),
    [3, 2, 1],
  );
  assert.equal(view.active?.source, 'rollback');
  // Same text as v1, so the v1 analysis is current again.
  const library = await json<Library>('/api/library');
  assert.equal(library.rolls[0]!.analysis.state, 'current');
});

test('suggest: needs confirmation, sends one text-only request, and only proposes', async () => {
  const refused = await api('/api/profile/suggest', { method: 'POST', body: '{}' });
  assert.equal(refused.status, 400);
  assert.equal(provider.suggestions.length, 0);

  const analysesBefore = provider.requests.length;
  const { proposal } = await send<{ proposal: { id: number; body: string } }>(
    'POST',
    '/api/profile/suggest',
    { confirm: true },
  );
  assert.equal(provider.suggestions.length, 1);
  assert.equal(provider.requests.length, analysesBefore);
  const request = provider.suggestions[0]!;
  assert.equal(request.model, 'claude-sonnet-5-5');
  assert.match(request.prompt, /Keep casts/);
  assert.match(request.prompt, /the cast is the point/);
  assert.doesNotMatch(request.prompt, /base64|\.jpg/);
  // Not applied until accepted.
  assert.equal((await json<ProfileView>('/api/profile')).active?.version, 3);

  const accepted = await send<{ version: number; source: string; body: string }>(
    'POST',
    `/api/profile/proposals/${String(proposal.id)}`,
    { action: 'accept', body: `${proposal.body}\n- Edited by hand.` },
  );
  assert.equal(accepted.version, 4);
  assert.equal(accepted.source, 'suggestion');
  assert.match(accepted.body, /Edited by hand/);
  const spent = lab.store.spending();
  assert.ok(spent.calls > 0);
  const again = await api(`/api/profile/proposals/${String(proposal.id)}`, {
    method: 'POST',
    body: '{"action":"reject"}',
  });
  assert.equal(again.status, 404);
});

interface RankedRoll {
  ranking: {
    state: string;
    running: boolean;
    error: string | null;
    estimate: { usd: number };
    earlier: number;
  };
  frames: {
    rank: { scanned: string; sort: { gain: number }; lift: { holding: string } | null } | null;
    originalRank: { scanned: string } | null;
    review: { scannedRank: string | null; notes: string } | null;
  }[];
}
const rankRoll = (body = '{"confirm":true}'): Promise<Response> =>
  api('/api/rolls/b1%2F./rank', { method: 'POST', body });

test('ranking: one text-only call when asked, none on views, sorting or feedback', async () => {
  const url = '/api/rolls/b1%2F.';
  const before = await json<RankedRoll>(url);
  assert.equal(before.ranking.state, 'none');
  assert.equal(before.frames[0]!.rank, null);
  assert.ok(before.ranking.estimate.usd > 0);
  assert.equal(provider.rankings.length, 0);
  assert.equal((await rankRoll('{}')).status, 400);

  // Two presses at once: one call, answered before the ranking is done.
  let release = (): void => {};
  provider.rankGate = new Promise((resolve) => (release = resolve));
  const pressed = await Promise.all([rankRoll(), rankRoll()]);
  assert.deepEqual(pressed.map((res) => res.status).sort(), [202, 409]);
  const during = await json<RankedRoll>(url);
  assert.equal(during.ranking.running, true);
  assert.ok(lab.store.spending().provisionalUsd > 0, 'in flight, counted against the limits');
  release();
  await lab.settle();
  provider.rankGate = null;
  assert.equal(provider.rankings.length, 1);
  assert.doesNotMatch(provider.rankings[0]!.prompt, /base64|\.jpg/);

  const roll = await json<RankedRoll>(url);
  assert.equal(roll.ranking.state, 'current');
  assert.deepEqual(
    roll.frames.map((f) => f.rank?.scanned),
    ['3/3', '2/3', '1/3'],
  );
  assert.equal(roll.frames[0]!.rank!.lift!.holding, 'A green cast.');
  assert.equal(roll.frames[2]!.rank!.lift, null);

  // Nothing has changed: no second call, however often it's asked for.
  assert.equal((await rankRoll()).status, 409);
  assert.equal(provider.rankings.length, 1);
});

test('ranking: your placement is stored apart, and a revision keeps the original', async () => {
  const url = '/api/rolls/b1%2F.';
  const notes = (await json<RankedRoll>(url)).frames.map((f) => f.review?.notes ?? '');
  await send('PUT', `/api/reviews/${IDS[0]!}`, { scannedRank: 'top', rollKey: 'b1/.' });
  const bad = await api(`/api/reviews/${IDS[0]!}`, { method: 'PUT', body: '{"scannedRank":1}' });
  assert.equal(bad.status, 400);
  assert.equal(provider.rankings.length, 1, 'feedback never calls the API');
  const placed = await json<RankedRoll>(url);
  assert.equal(placed.ranking.state, 'changed');
  assert.equal(placed.frames[0]!.rank!.scanned, '3/3', 'the AI’s place is untouched');
  assert.equal(placed.frames[0]!.review!.scannedRank, 'top');
  assert.equal(lab.store.events({ sourceId: IDS[0]! }).at(-1)?.field, 'scannedRank');

  assert.equal((await rankRoll()).status, 202);
  await lab.settle();
  assert.match(provider.rankings[1]!.prompt, /F01: .*places it among the best as scanned/);
  const again = await json<RankedRoll>(url);
  assert.equal(again.ranking.state, 'current');
  assert.equal(again.ranking.earlier, 1);
  assert.equal(again.frames[0]!.originalRank!.scanned, '3/3');
  assert.equal(again.frames[0]!.review!.scannedRank, 'top');
  assert.deepEqual(
    again.frames.map((f) => f.review?.notes ?? ''),
    notes,
  );
});

test('ranking: a failure is shown, keeps the last ranking, and is not retried', async () => {
  const url = '/api/rolls/b1%2F.';
  await send('PUT', `/api/reviews/${IDS[0]!}`, { scannedRank: null, rollKey: 'b1/.' });
  await send('PUT', `/api/reviews/${IDS[1]!}`, { potentialRank: 'lower', rollKey: 'b1/.' });
  for (const step of ['fatal', 'invalid'] as const) {
    provider.rankStep = step;
    const sent = provider.rankings.length;
    assert.equal((await rankRoll()).status, 202);
    await lab.settle();
    assert.equal(provider.rankings.length, sent + 1, step);
    const roll = await json<RankedRoll>(url);
    assert.ok(roll.ranking.error, step);
    assert.doesNotMatch(roll.ranking.error, /secret-key/);
    assert.equal(roll.ranking.state, 'changed');
    assert.equal(roll.frames[2]!.rank!.scanned, '1/3');
  }
  provider.rankStep = 'ok';
});

test('ranking: the daily limit refuses it before anything is sent', async () => {
  await writeConfig('limits:\n  dailyUsd: 0.001\n');
  const sent = provider.rankings.length;
  const refused = await rankRoll();
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /today's limit/);
  assert.equal(provider.rankings.length, sent);
  await writeConfig();
});

test('writes must be JSON and same-origin', async () => {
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
  const origin = await api('/api/cancel', {
    method: 'POST',
    body: '{}',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(origin.status, 403);
});

test('a server without a worker (deploy candidate, preview) refuses to spend', async () => {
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
  const before = calls();
  for (const [path, body] of [
    ['analyze', { rolls: ['b1/.'], force: true }],
    ['profile/suggest', { confirm: true }],
    ['rolls/b1%2F./rank', { confirm: true }],
  ] as const) {
    const res = await fetch(`http://127.0.0.1:${String(port)}/private/lab/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 409, path);
  }
  const details = await fetch(`http://127.0.0.1:${String(port)}/private/lab/api/rolls/b1%2F.`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: '{"filmStock":"","notes":"","was":{"filmStock":"","notes":""}}',
  });
  assert.equal(details.status, 503);
  const library = (await (
    await fetch(`http://127.0.0.1:${String(port)}/private/lab/api/library`)
  ).json()) as {
    config: { worker: boolean };
  };
  assert.equal(library.config.worker, false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  candidate.store.close();
  assert.equal(calls(), before);
});

test('selection: only the owner’s own choice publishes, in place, and hearts never move', async () => {
  interface Selection {
    rolls: { frames: { sourceId: string; rating: number | null; published: boolean | null }[] }[];
    home: string | null;
  }
  const path = join(root, 'albums', 'b1', 'photos.yaml');
  const id = IDS[0]!;
  const put = (body: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(body) });
  const now = (): Promise<Selection> => json<Selection>('/api/selection');
  const frame = async () =>
    (await now()).rolls.flatMap((roll) => roll.frames).find((f) => f.sourceId === id);

  // A heart makes it a candidate, and nothing more.
  assert.equal((await frame())?.rating, 2);
  assert.equal((await frame())?.published, null);
  assert.equal((await api('/api/selection/home', put({ sourceId: id }))).status, 409);

  const before = await readFile(path, 'utf8');
  await send('PUT', `/api/selection/${id}`, { published: true });
  assert.equal(await readFile(path, 'utf8'), `${before}    published: true\n`);
  await send('PUT', '/api/selection/home', { sourceId: id });
  assert.equal((await now()).home, id);

  await send('PUT', `/api/selection/${id}`, { published: false });
  assert.equal(await readFile(path, 'utf8'), `${before}    published: false\n`);
  assert.equal((await frame())?.rating, 2);
  await send('PUT', `/api/selection/${id}`, { published: null });
  assert.equal(await readFile(path, 'utf8'), before);

  assert.equal((await api(`/api/selection/${id}`, put({ published: 'yes' }))).status, 400);
  assert.equal(
    (await api('/api/selection/ffffffffffffffff', put({ published: true }))).status,
    404,
  );
  await rm(join(root, 'albums', 'home.yaml'));
});

test('roll details: saved into rolls.yaml in place, known stocks only, never over a newer edit', async () => {
  const path = join(root, 'albums', 'b1', 'rolls.yaml');
  const before = await readFile(path, 'utf8');
  const source =
    "# Mine: keep this.\nrolls:\n  - id: other\n    filmStock: ektar100\n    notes: ''\n" +
    "  - id: .\n    filmStock: 'portra400' # the good one\n    notes: 'Camera: F5.'\n";
  await writeFile(path, source);
  const put = (body: unknown, key = 'b1%2F.') =>
    api(`/api/rolls/${key}`, { method: 'PUT', body: JSON.stringify(body) });
  const was = { filmStock: 'portra400', notes: 'Camera: F5.' };
  const callsBefore = calls();

  // Refused: an unknown stock, notes too long, a missing field, no such roll, a path for a key.
  assert.equal((await put({ ...was, filmStock: 'Portra 400', was })).status, 400);
  assert.equal((await put({ ...was, notes: 'x'.repeat(1001), was })).status, 400);
  assert.equal((await put({ filmStock: '', was })).status, 400);
  assert.equal((await put({ ...was, notes: 'x' })).status, 400);
  assert.equal((await put({ ...was, was }, 'nope%2F.')).status, 404);
  assert.equal((await put({ ...was, was }, '..%2F..%2Fetc')).status, 404);
  assert.equal(await readFile(path, 'utf8'), source);

  // Saving what's already there changes nothing.
  assert.equal((await put({ ...was, was })).status, 200);
  assert.equal(await readFile(path, 'utf8'), source);

  // Clearing the stock and editing the notes: one line, quoted, the rest untouched.
  const notes = "Alice's F5:\n  # overcast";
  assert.equal((await put({ filmStock: '', notes, was })).status, 200);
  assert.equal(
    await readFile(path, 'utf8'),
    source
      .replace("'portra400' # the good one", "'' # the good one")
      .replace("'Camera: F5.'", "'Alice''s F5: # overcast'"),
  );
  const detail = await json<{ filmStock: string; notes: string }>('/api/rolls/b1%2F.');
  assert.equal(detail.filmStock, '');
  assert.equal(detail.notes, "Alice's F5: # overcast");

  // A page still showing the old details can't overwrite the new ones.
  const saved = await readFile(path, 'utf8');
  const stale = await put({ ...was, notes: 'from an old tab', was });
  assert.equal(stale.status, 409);
  assert.match(((await stale.json()) as { error: string }).error, /changed somewhere else/);
  assert.equal(await readFile(path, 'utf8'), saved);

  // A file this would reformat is left for a hand edit.
  const odd = 'rolls:\n    -   id: .\n        filmStock:   portra400\n';
  await writeFile(path, odd);
  const refused = await put({
    filmStock: '',
    notes: '',
    was: { filmStock: 'portra400', notes: '' },
  });
  assert.equal(refused.status, 409);
  assert.equal(await readFile(path, 'utf8'), odd);

  assert.equal(calls(), callsBefore);
  await writeFile(path, before);
});
