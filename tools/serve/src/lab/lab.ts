import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClaudeProvider } from './claude.ts';
import { imageTokens, loadConfig, type LabConfig } from './config.ts';
import { inputHash, loadRolls, type Roll } from './library.ts';
import { renderLabPage } from './page.ts';
import type { AnalysisProvider } from './provider.ts';
import { Runner } from './runner.ts';
import { CATEGORIES, PRIORITIES, type Category, type Priority } from './schema.ts';
import { LabStore, REVIEW_STATUSES, type ReviewStatus, type StoredAnalysis } from './store.ts';

/**
 * The Film Lab at /private/lab/ (docs/lab.md): an AI-assisted Lightroom
 * editing queue for the film rolls. server.ts checks the /private session
 * before handing any request here; nothing in this module decides access,
 * so nothing in it can get access wrong.
 */

const STATIC_DIR = fileURLToPath(new URL('./static/', import.meta.url));
const PREFIX = '/private/lab';
const MAX_JSON_BYTES = 64 * 1024;
const NO_STORE = { 'cache-control': 'private, no-store' };

export interface LabOptions {
  /** The repository root: lab/, generated/, albums/ are found under it. */
  readonly root: string;
  /** private/lab (or a throwaway directory for --preview). */
  readonly dataDir: string;
  /** Whether this process analyses queued rolls (only production does). */
  readonly worker: boolean;
  readonly provider?: AnalysisProvider;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
  /** Test seam: back-off before each retry. */
  readonly backoffMs?: (attempt: number) => number;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...NO_STORE });
  res.end(JSON.stringify(body));
}

/**
 * Writes take JSON only, and never from another site: a cross-site form
 * can't send application/json without a CORS preflight this server never
 * answers, and Sec-Fetch-Site names a cross-site fetch outright. The
 * session cookie is SameSite=Lax besides.
 */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'JSON only');
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'cross-site');
  let body = '';
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > MAX_JSON_BYTES) throw new HttpError(413, 'too large');
  }
  try {
    const value: unknown = JSON.parse(body || '{}');
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Falls through.
  }
  throw new HttpError(400, 'expected a JSON object');
}

export class Lab {
  readonly store: LabStore;
  private readonly options: LabOptions;
  private readonly runner: Runner | null;

  constructor(options: LabOptions) {
    this.options = options;
    this.store = new LabStore(join(options.dataDir, 'lab.db'));
    const log =
      options.log ?? ((event, fields) => console.log(JSON.stringify({ event, ...fields })));
    this.runner = options.worker
      ? new Runner({
          store: this.store,
          provider: options.provider ?? createClaudeProvider(),
          loadConfig: () => this.config(),
          loadRolls: () => this.rolls(),
          derivativesDir: join(options.root, 'generated', 'derivatives'),
          log,
          ...(options.backoffMs ? { backoffMs: options.backoffMs } : {}),
        })
      : null;
    this.runner?.start();
  }

  shutdown(): void {
    this.runner?.stop();
  }

  /** For tests: wait until nothing is being analysed. */
  settle(): Promise<void> {
    return this.runner?.settle() ?? Promise.resolve();
  }

  private config(): Promise<LabConfig> {
    return loadConfig(join(this.options.root, 'lab'));
  }

  private rolls(): Promise<Roll[]> {
    return loadRolls({
      manifestsDir: join(this.options.root, 'generated', 'albums'),
      albumsDir: join(this.options.root, 'albums'),
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      await this.route(req, res, url);
    } catch (error) {
      if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
      else {
        console.error(error);
        sendJson(res, 500, { error: 'internal error' });
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { pathname } = url;
    const method = req.method ?? 'GET';
    const get = method === 'GET' || method === 'HEAD';
    let match: RegExpMatchArray | null;

    if (pathname === PREFIX) {
      res.writeHead(301, { location: `${PREFIX}/` });
      res.end();
      return;
    }
    if (get && pathname === `${PREFIX}/`) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-robots-tag': 'noindex, nofollow',
        ...NO_STORE,
      });
      res.end(method === 'HEAD' ? undefined : renderLabPage());
      return;
    }
    if (get && (match = pathname.match(/^\/private\/lab\/static\/(lab\.(?:css|js))$/))) {
      const file = match[1] ?? '';
      const body = await readFile(join(STATIC_DIR, file));
      res.writeHead(200, {
        'content-type':
          extname(file) === '.css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        'cache-control': 'private, no-cache',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }
    if (get && pathname === `${PREFIX}/api/library`)
      return sendJson(res, 200, await this.library());
    if (get && pathname === `${PREFIX}/api/queue`) return sendJson(res, 200, await this.queue());
    if (get && (match = pathname.match(/^\/private\/lab\/api\/rolls\/([^/]+)$/))) {
      const key = decodeURIComponent(match[1] ?? '');
      const detail = await this.rollDetail(key);
      if (detail === null) throw new HttpError(404, 'no such roll');
      return sendJson(res, 200, detail);
    }
    if (method === 'POST' && pathname === `${PREFIX}/api/analyze`) {
      return sendJson(res, 200, await this.analyze(await readJson(req)));
    }
    if (method === 'POST' && pathname === `${PREFIX}/api/cancel`) {
      const body = await readJson(req);
      const rolls = Array.isArray(body['rolls'])
        ? body['rolls'].filter((key): key is string => typeof key === 'string')
        : undefined;
      return sendJson(res, 200, { cancelled: this.store.cancelQueued(rolls) });
    }
    if (
      method === 'PUT' &&
      (match = pathname.match(/^\/private\/lab\/api\/reviews\/([0-9a-f]{16})$/))
    ) {
      return sendJson(res, 200, this.review(match[1] ?? '', await readJson(req)));
    }
    throw new HttpError(404, 'not found');
  }

  // ── Views ───────────────────────────────────────────────────────────────

  private estimate(
    roll: Roll,
    config: LabConfig,
  ): { tokensIn: number; tokensOut: number; usd: number | null } {
    const price = config.prices[config.model];
    // System prompt, instructions and per-frame labels: measured at ~2–4k.
    const tokensIn =
      2500 +
      Math.ceil(config.instructions.length / 4) +
      roll.frames.reduce((sum, f) => sum + imageTokens(f.jpeg.width, f.jpeg.height) + 20, 0);
    // Before any real call, ~700 output tokens a frame (answer plus
    // thinking at effort high); afterwards, what this model actually used.
    const perFrame = this.store.outputTokensPerFrame(config.model) ?? 700;
    const tokensOut = Math.ceil(1500 + perFrame * roll.frames.length);
    const usd = price ? (tokensIn * price.input + tokensOut * price.output) / 1_000_000 : null;
    return { tokensIn, tokensOut, usd };
  }

  private analysisState(
    roll: Roll,
    analysis: StoredAnalysis | undefined,
    config: LabConfig,
  ): 'none' | 'current' | 'stale' {
    if (!analysis) return 'none';
    return analysis.inputHash === inputHash(roll, config) ? 'current' : 'stale';
  }

  private async library(): Promise<unknown> {
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const analyses = this.store.latestAnalyses();
    const jobs = this.store.jobs();
    const reviews = this.store.reviews();
    const running = new Set(this.runner?.running() ?? []);
    const entries = rolls.map((roll) => {
      const analysis = analyses.get(roll.key);
      const job = jobs.get(roll.key) ?? null;
      const counts = { todo: 0, edited: 0, skipped: 0, completed: 0 };
      for (const frame of roll.frames) counts[reviews.get(frame.sourceId)?.status ?? 'todo'] += 1;
      // Representative frames: the analysis's standouts first, then evenly spaced.
      const standouts = new Set(
        analysis?.result.frames
          .map((f, i) => (f.category === 'standout' ? analysis.frames[i]?.sourceId : undefined))
          .filter((id): id is string => id !== undefined) ?? [],
      );
      const spaced = [0.15, 0.4, 0.65, 0.9].map(
        (t) => roll.frames[Math.floor(t * (roll.frames.length - 1))],
      );
      const covers = [...roll.frames.filter((f) => standouts.has(f.sourceId)), ...spaced]
        .filter((f, i, all) => f !== undefined && all.indexOf(f) === i)
        .slice(0, 4)
        .map((f) => f!.avif[0]?.key ?? f!.jpeg.key);
      return {
        key: roll.key,
        batch: roll.batch,
        roll: roll.roll,
        filmStock: roll.filmStock,
        frameCount: roll.frames.length,
        covers,
        analysis: analysis
          ? {
              state: this.analysisState(roll, analysis, config),
              model: analysis.model,
              at: analysis.createdAt,
              costUsd: analysis.costUsd,
            }
          : { state: 'none' as const },
        job: job && { ...job, status: running.has(roll.key) ? 'running' : job.status },
        review: counts,
        estimate: this.estimate(roll, config),
      };
    });
    const unprocessed = entries.filter(
      (e) =>
        e.analysis.state === 'none' && e.job?.status !== 'queued' && e.job?.status !== 'running',
    );
    return {
      config: {
        model: config.model,
        effort: config.effort,
        concurrency: config.concurrency,
        priced: config.prices[config.model] !== undefined,
        warnings: config.warnings,
        worker: this.runner !== null,
      },
      spending: this.store.spending(),
      unprocessed: {
        rolls: unprocessed.map((e) => e.key),
        frames: unprocessed.reduce((sum, e) => sum + e.frameCount, 0),
        usd: unprocessed.some((e) => e.estimate.usd === null)
          ? null
          : unprocessed.reduce((sum, e) => sum + (e.estimate.usd ?? 0), 0),
      },
      rolls: entries,
    };
  }

  private async rollDetail(key: string): Promise<unknown> {
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const roll = rolls.find((candidate) => candidate.key === key);
    if (!roll) return null;
    const analysis = this.store.latestAnalysis(key);
    const reviews = this.store.reviews();
    const bySource = new Map<string, number>();
    analysis?.frames.forEach((f, index) => bySource.set(f.sourceId, index));
    const labelToSource = new Map(analysis?.frames.map((f) => [f.label, f.sourceId]) ?? []);
    const groupOf = new Map<string, number>();
    analysis?.result.syncGroups.forEach((group, index) =>
      group.frames.forEach((label) => {
        const id = labelToSource.get(label);
        if (id && !groupOf.has(id)) groupOf.set(id, index);
      }),
    );
    const job = this.store.job(key);
    return {
      key: roll.key,
      batch: roll.batch,
      roll: roll.roll,
      filmStock: roll.filmStock,
      notes: roll.notes,
      analysis: analysis && {
        state: this.analysisState(roll, analysis, config),
        model: analysis.model,
        at: analysis.createdAt,
        costUsd: analysis.costUsd,
        summary: analysis.result.summary,
        filmCharacter: analysis.result.filmCharacter,
        commonIssues: analysis.result.commonIssues,
        baseline: analysis.result.baseline,
        baselineRationale: analysis.result.baselineRationale,
        syncGroups: analysis.result.syncGroups.map((group) => ({
          ...group,
          frames: group.frames.map((label) => labelToSource.get(label)).filter(Boolean),
        })),
      },
      job: job && { ...job, status: this.runner?.running().includes(key) ? 'running' : job.status },
      estimate: this.estimate(roll, config),
      worker: this.runner !== null,
      frames: roll.frames.map((frame) => {
        const index = bySource.get(frame.sourceId);
        const ai = index === undefined ? null : (analysis?.result.frames[index] ?? null);
        const review = reviews.get(frame.sourceId) ?? null;
        return {
          sourceId: frame.sourceId,
          file: frame.file,
          width: frame.width,
          height: frame.height,
          rating: frame.rating,
          jpeg: frame.jpeg.key,
          avif: frame.avif,
          ai,
          group: groupOf.get(frame.sourceId) ?? null,
          review,
          category: review?.category ?? ai?.category ?? null,
          priority: review?.priority ?? ai?.priority ?? null,
          status: review?.status ?? 'todo',
        };
      }),
    };
  }

  /** Every analysed frame across every roll: the editing queue. */
  private async queue(): Promise<unknown> {
    const rolls = await this.rolls();
    const analyses = this.store.latestAnalyses();
    const reviews = this.store.reviews();
    const frames = [];
    for (const roll of rolls) {
      const analysis = analyses.get(roll.key);
      if (!analysis) continue;
      const bySource = new Map(analysis.frames.map((f, index) => [f.sourceId, index]));
      for (const frame of roll.frames) {
        const index = bySource.get(frame.sourceId);
        const ai = index === undefined ? null : analysis.result.frames[index];
        if (!ai) continue;
        const review = reviews.get(frame.sourceId);
        frames.push({
          rollKey: roll.key,
          sourceId: frame.sourceId,
          file: frame.file,
          thumb: frame.avif[1]?.key ?? frame.avif[0]?.key ?? frame.jpeg.key,
          category: review?.category ?? ai.category,
          priority: review?.priority ?? ai.priority,
          status: review?.status ?? 'todo',
          explanation: ai.explanation,
          hasNotes: (review?.notes ?? '').length > 0,
        });
      }
    }
    return { frames };
  }

  // ── Actions ─────────────────────────────────────────────────────────────

  private async analyze(body: Record<string, unknown>): Promise<unknown> {
    if (this.runner === null) throw new HttpError(409, 'This server does not run analyses.');
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const analyses = this.store.latestAnalyses();
    const force = body['force'] === true;
    let keys: string[];
    if (body['rolls'] === 'unprocessed') {
      keys = rolls.filter((roll) => !analyses.has(roll.key)).map((roll) => roll.key);
    } else if (Array.isArray(body['rolls'])) {
      keys = body['rolls'].filter((key): key is string => typeof key === 'string');
    } else {
      throw new HttpError(400, 'rolls must be a list of roll keys or "unprocessed"');
    }
    const queued: string[] = [];
    const current: string[] = [];
    const skipped: string[] = [];
    for (const key of keys) {
      const roll = rolls.find((candidate) => candidate.key === key);
      if (!roll) {
        skipped.push(key);
        continue;
      }
      const hash = inputHash(roll, config);
      // The content-hash check: an analysis of exactly these inputs exists,
      // so no call is made unless the owner insists.
      if (!force && analyses.get(key)?.inputHash === hash) {
        current.push(key);
        continue;
      }
      if (this.store.enqueue(key, hash)) queued.push(key);
      else skipped.push(key);
    }
    this.runner.kick();
    return { queued, current, skipped };
  }

  private review(sourceId: string, body: Record<string, unknown>): unknown {
    const patch: {
      status?: ReviewStatus;
      category?: Category | null;
      priority?: Priority | null;
      notes?: string;
    } = {};
    if (body['status'] !== undefined) {
      if (!REVIEW_STATUSES.includes(body['status'] as ReviewStatus))
        throw new HttpError(400, 'bad status');
      patch.status = body['status'] as ReviewStatus;
    }
    if (body['category'] !== undefined) {
      if (body['category'] !== null && !CATEGORIES.includes(body['category'] as Category)) {
        throw new HttpError(400, 'bad category');
      }
      patch.category = body['category'] as Category | null;
    }
    if (body['priority'] !== undefined) {
      if (body['priority'] !== null && !PRIORITIES.includes(body['priority'] as Priority)) {
        throw new HttpError(400, 'bad priority');
      }
      patch.priority = body['priority'] as Priority | null;
    }
    if (body['notes'] !== undefined) {
      if (typeof body['notes'] !== 'string' || body['notes'].length > 10_000)
        throw new HttpError(400, 'bad notes');
      patch.notes = body['notes'];
    }
    return this.store.updateReview(sourceId, patch);
  }
}
