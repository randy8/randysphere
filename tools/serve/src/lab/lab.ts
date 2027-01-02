import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClaudeProvider } from './claude.ts';
import { costOf, estimateRoll, loadConfig, type Estimate, type LabConfig } from './config.ts';
import { baseHash, inputHash, knownStocks, loadRolls, type Roll } from './library.ts';
import { renderLabPage } from './page.ts';
import {
  buildSuggestion,
  InvalidProposal,
  profileCharLimit,
  summarizeFeedback,
  validateSuggestion,
  type AiView,
  type FeedbackSummary,
} from './profile.ts';
import { ProviderError, type AnalysisProvider } from './provider.ts';
import { AlbumEditError } from './album-yaml.ts';
import { saveRollDetails } from './roll-details.ts';
import { candidates, readHome, saveHome, savePublished } from './selection.ts';
import {
  buildRanking,
  frameRanks,
  InvalidRanking,
  PLACEMENTS,
  RANKING_VERSION,
  validateRanking,
  type FrameRank,
  type Placement,
  type RankingInput,
} from './ranking.ts';
import { privateBar, type HubState } from '../hub.ts';
import { redact, Runner, usd } from './runner.ts';
import {
  ANALYSIS_VERSION,
  CATEGORIES,
  PRIORITIES,
  totalAdjustments,
  type Category,
  type Priority,
  type RollAnalysis,
} from './schema.ts';
import {
  ADVICE_VERDICTS,
  AESTHETIC_VERDICTS,
  LabStore,
  REVIEW_STATUSES,
  startOfDay,
  type AdviceVerdict,
  type AestheticVerdict,
  type ReviewPatch,
  type ReviewStatus,
  type StoredAnalysis,
  type StoredRanking,
} from './store.ts';

import { Importer, UploadError, type RunImport } from './uploads.ts';

/**
 * The Film Lab at /private/lab/ (docs/lab.md): an AI-assisted Lightroom
 * editing queue for the film rolls. server.ts checks the /private session
 * before handing any request here; nothing in this module decides access,
 * so nothing in it can get access wrong.
 */

const STATIC_DIR = fileURLToPath(new URL('./static/', import.meta.url));
const PREFIX = '/private/lab';
const MAX_JSON_BYTES = 64 * 1024;
/** A roll's notes, in characters; also the textarea's limit in lab.js. */
const MAX_NOTES = 1000;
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
  /** Test seam: the clock. */
  readonly now?: () => number;
  /** private/lab-uploads by default: upload pieces and staging, never served. */
  readonly uploadsDir?: string;
  /** Test seam: runs tools/pipeline's import-roll. */
  readonly runImport?: RunImport;
}

type AnalysisState = 'none' | 'current' | 'older_profile' | 'stale';

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** An edit the album files won't take is the page's to explain, not a fault here. */
function refused(error: unknown): never {
  if (error instanceof AlbumEditError) throw new HttpError(409, error.message);
  throw error;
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
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== 'null') {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      // An unparsable Origin is refused below.
    }
    if (host !== req.headers.host) throw new HttpError(403, 'cross-origin');
  }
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
  private readonly provider: AnalysisProvider | null;
  private suggesting = false;
  /** Rankings in flight, by roll. In memory only: a restart never re-sends one. */
  private readonly ranking = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private readonly log: (event: string, fields: Record<string, unknown>) => void;
  private readonly importer: Importer;

  constructor(options: LabOptions) {
    this.options = options;
    this.store = new LabStore(join(options.dataDir, 'lab.db'), {
      backupDir: join(options.dataDir, '..', 'lab-backups'),
      ...(options.now ? { now: options.now } : {}),
    });
    const log =
      options.log ?? ((event, fields) => console.log(JSON.stringify({ event, ...fields })));
    this.log = log;
    this.provider = options.worker ? (options.provider ?? createClaudeProvider()) : null;
    this.runner = this.provider
      ? new Runner({
          store: this.store,
          provider: this.provider,
          loadConfig: () => this.config(),
          loadRolls: () => this.rolls(),
          derivativesDir: join(options.root, 'generated', 'derivatives'),
          dataDir: options.dataDir,
          log,
          ...(options.backoffMs ? { backoffMs: options.backoffMs } : {}),
          ...(options.now ? { now: options.now } : {}),
        })
      : null;
    this.runner?.start();
    this.importer = new Importer({
      store: this.store,
      root: options.root,
      uploadsDir: options.uploadsDir ?? join(options.dataDir, '..', 'lab-uploads'),
      worker: options.worker,
      loadConfig: () => this.config(),
      loadRolls: () => this.rolls(),
      log,
      ...(options.now ? { now: options.now } : {}),
      ...(options.runImport ? { runImport: options.runImport } : {}),
    });
    this.importer.start();
  }

  shutdown(): void {
    this.runner?.stop();
    for (const { controller } of this.ranking.values()) controller.abort();
    this.importer.stop();
  }

  /** For tests: wait until nothing is being analyzed or imported. */
  async settle(): Promise<void> {
    await (this.runner?.settle() ?? Promise.resolve());
    await Promise.all([...this.ranking.values()].map((entry) => entry.done));
    await this.importer.settle();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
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
      if (error instanceof HttpError || error instanceof UploadError) {
        // A refused upload piece: stop reading it, so a client can't keep the socket busy.
        if (!req.readableEnded) res.setHeader('connection', 'close');
        sendJson(res, error.status, { error: error.message });
      } else {
        console.error(error);
        sendJson(res, 500, { error: 'internal error' });
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { pathname } = url;
    const method = req.method ?? 'GET';
    const get = method === 'GET' || method === 'HEAD';
    const api = `${PREFIX}/api`;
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
      res.end(method === 'HEAD' ? undefined : renderLabPage(privateBar(pathname)));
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
    if (get && pathname === `${api}/library`) return sendJson(res, 200, await this.library());
    if (get && pathname === `${api}/queue`) return sendJson(res, 200, await this.queue());
    if (get && pathname === `${api}/selection`) return sendJson(res, 200, await this.selection());
    if (method === 'PUT' && pathname === `${api}/selection/home`) {
      return sendJson(res, 200, await this.chooseHome(await readJson(req)));
    }
    if (
      method === 'PUT' &&
      (match = pathname.match(/^\/private\/lab\/api\/selection\/([0-9a-f]{16})$/))
    ) {
      return sendJson(res, 200, await this.publish(match[1] ?? '', await readJson(req)));
    }
    if (get && (match = pathname.match(/^\/private\/lab\/api\/rolls\/([^/]+)$/))) {
      const detail = await this.rollDetail(decodeURIComponent(match[1] ?? ''));
      if (detail === null) throw new HttpError(404, 'no such roll');
      return sendJson(res, 200, detail);
    }
    if (method === 'PUT' && (match = pathname.match(/^\/private\/lab\/api\/rolls\/([^/]+)$/))) {
      const key = decodeURIComponent(match[1] ?? '');
      return sendJson(res, 200, await this.saveDetails(key, await readJson(req)));
    }
    if (
      method === 'POST' &&
      (match = pathname.match(/^\/private\/lab\/api\/rolls\/([^/]+)\/rank$/))
    ) {
      const key = decodeURIComponent(match[1] ?? '');
      return sendJson(res, 202, await this.rank(key, await readJson(req)));
    }
    if (get && (match = pathname.match(/^\/private\/lab\/api\/analyses\/(\d{1,10})$/))) {
      const earlier = this.earlierAnalysis(Number(match[1]));
      if (earlier === null) throw new HttpError(404, 'no such analysis');
      return sendJson(res, 200, earlier);
    }
    if (
      get &&
      (match = pathname.match(/^\/private\/lab\/api\/reviews\/([0-9a-f]{16})\/history$/))
    ) {
      return sendJson(res, 200, { events: this.store.events({ sourceId: match[1] ?? '' }) });
    }
    if (get && pathname === `${api}/profile`) return sendJson(res, 200, await this.profileView());
    if (method === 'POST' && pathname === `${api}/analyze`) {
      return sendJson(res, 200, await this.analyze(await readJson(req)));
    }
    if (method === 'POST' && pathname === `${api}/cancel`) {
      const body = await readJson(req);
      const rolls = Array.isArray(body['rolls'])
        ? body['rolls'].filter((key): key is string => typeof key === 'string')
        : undefined;
      return sendJson(res, 200, { canceled: this.store.cancelQueued(rolls) });
    }
    if (
      method === 'PUT' &&
      (match = pathname.match(/^\/private\/lab\/api\/reviews\/([0-9a-f]{16})$/))
    ) {
      return sendJson(res, 200, this.review(match[1] ?? '', await readJson(req)));
    }
    if (method === 'POST' && pathname === `${api}/profile`) {
      return sendJson(res, 200, await this.saveProfile(await readJson(req)));
    }
    if (method === 'POST' && pathname === `${api}/profile/rollback`) {
      return sendJson(res, 200, this.rollbackProfile(await readJson(req)));
    }
    if (method === 'POST' && pathname === `${api}/profile/suggest`) {
      return sendJson(res, 200, await this.suggest(await readJson(req)));
    }
    if (
      method === 'POST' &&
      (match = pathname.match(/^\/private\/lab\/api\/profile\/proposals\/(\d{1,10})$/))
    ) {
      return sendJson(res, 200, await this.resolveProposal(Number(match[1]), await readJson(req)));
    }
    if (pathname === `${api}/uploads` || pathname.startsWith(`${api}/uploads/`)) {
      return this.routeUploads(req, res, method, pathname.slice(`${api}/uploads`.length));
    }
    throw new HttpError(404, 'not found');
  }

  /** Roll uploads (uploads.ts); every path here is behind the session like the rest. */
  private async routeUploads(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    rest: string,
  ): Promise<void> {
    const importer = this.importer;
    let match: RegExpMatchArray | null;
    if (method === 'GET' && rest === '') return sendJson(res, 200, await importer.list());
    if (method === 'POST' && rest === '') {
      return sendJson(res, 200, await importer.create(await readJson(req)));
    }
    if (
      method === 'PUT' &&
      (match = rest.match(/^\/([0-9a-f]{16})\/files\/(\d{1,4})\/chunks\/(\d{1,7})$/))
    ) {
      return sendJson(
        res,
        200,
        await importer.putChunk(req, match[1] ?? '', Number(match[2]), Number(match[3])),
      );
    }
    if (
      method === 'POST' &&
      (match = rest.match(/^\/([0-9a-f]{16})\/(rename|retry|cancel|dismiss)$/))
    ) {
      const id = match[1] ?? '';
      const body = await readJson(req);
      switch (match[2]) {
        case 'rename':
          return sendJson(res, 200, await importer.rename(id, body));
        case 'retry':
          return sendJson(res, 200, await importer.retry(id));
        case 'cancel':
          return sendJson(res, 200, await importer.cancel(id));
        default:
          return sendJson(res, 200, importer.dismiss(id));
      }
    }
    throw new HttpError(404, 'not found');
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  private estimate(roll: Roll, config: LabConfig, profile: string): Estimate {
    // Before any real call, ~700 output tokens a frame (answer plus
    // thinking at effort high); afterward, what this model actually used.
    const perFrame = this.store.outputTokensPerFrame(config.model) ?? 700;
    return estimateRoll(
      roll.frames.map((f) => f.jpeg),
      config,
      profile,
      perFrame,
    );
  }

  /**
   * stale: the roll, brief, model, effort or schema changed since; re-run
   * to get a valid analysis. older_profile: only the approved profile
   * changed; the analysis is still valid and is never re-run by itself.
   */
  private analysisState(
    roll: Roll,
    analysis: StoredAnalysis | undefined | null,
    config: LabConfig,
    profile: string,
  ): AnalysisState {
    if (!analysis) return 'none';
    const base = baseHash(roll, config);
    if (analysis.analysisVersion !== ANALYSIS_VERSION || analysis.baseHash !== base) return 'stale';
    return analysis.inputHash === inputHash(base, profile) ? 'current' : 'older_profile';
  }

  private todaySpend(): { measuredUsd: number; provisionalUsd: number } {
    const today = this.store.spending(startOfDay(this.now()));
    return { measuredUsd: today.measuredUsd, provisionalUsd: today.provisionalUsd };
  }

  private profileInfo(): { version: number; note: string; at: number } | null {
    const profile = this.store.profile();
    return profile && { version: profile.version, note: profile.note, at: profile.createdAt };
  }

  /** Each frame's view from its roll's latest analysis: for feedback statistics. */
  private async aiViews(): Promise<Map<string, AiView>> {
    const rolls = new Map((await this.rolls()).map((roll) => [roll.key, roll]));
    const views = new Map<string, AiView>();
    for (const analysis of this.store.latestAnalyses().values()) {
      analysis.frames.forEach((f, index) => {
        const ai = analysis.result.frames[index];
        if (!ai) return;
        views.set(f.sourceId, {
          rollKey: analysis.rollKey,
          filmStock: rolls.get(analysis.rollKey)?.filmStock ?? '',
          category: ai.category,
          priority: ai.priority,
          cause: ai.cause,
        });
      });
    }
    return views;
  }

  // ── Views ───────────────────────────────────────────────────────────────

  private async library(): Promise<unknown> {
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const profile = this.store.profile()?.body ?? '';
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
              state: this.analysisState(roll, analysis, config, profile),
              model: analysis.model,
              at: analysis.createdAt,
              costUsd: analysis.costUsd,
              profileVersion: analysis.profileVersion,
            }
          : { state: 'none' as const },
        job: job && { ...job, status: running.has(roll.key) ? 'running' : job.status },
        review: counts,
        estimate: this.estimate(roll, config, profile),
      };
    });
    const unprocessed = entries.filter(
      (e) =>
        (e.analysis.state === 'none' || e.analysis.state === 'stale') &&
        e.job?.status !== 'queued' &&
        e.job?.status !== 'running',
    );
    return {
      config: {
        model: config.model,
        effort: config.effort,
        concurrency: config.concurrency,
        priced: config.prices[config.model] !== undefined,
        limits: config.limits,
        warnings: config.warnings,
        worker: this.runner !== null,
      },
      profile: this.profileInfo(),
      spending: { all: this.store.spending(), today: this.todaySpend() },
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

  /** An analysis's recommendations mapped from labels to sourceIds, with layer totals. */
  private framesOf(analysis: StoredAnalysis): Map<string, unknown> {
    const result: RollAnalysis = analysis.result;
    const labelToSource = new Map(analysis.frames.map((f) => [f.label, f.sourceId]));
    const groupOf = new Map<string, number>();
    result.groups.forEach((group, index) =>
      group.frames.forEach((label) => {
        const id = labelToSource.get(label);
        if (id && !groupOf.has(id)) groupOf.set(id, index);
      }),
    );
    const similarOf = new Map<string, { best: string | null; others: string[]; why: string }>();
    for (const set of result.similar) {
      const ids = set.frames.map((label) => labelToSource.get(label)).filter(Boolean) as string[];
      for (const id of ids) {
        similarOf.set(id, {
          best: labelToSource.get(set.best) ?? null,
          others: ids.filter((other) => other !== id),
          why: set.why,
        });
      }
    }
    const frames = new Map<string, unknown>();
    analysis.frames.forEach((f, index) => {
      const ai = result.frames[index];
      if (!ai) return;
      const group = groupOf.get(f.sourceId);
      const groupAdjust = group === undefined ? undefined : result.groups[group]?.adjust;
      frames.set(f.sourceId, {
        ...ai,
        group: group ?? null,
        similar: similarOf.get(f.sourceId) ?? null,
        total: totalAdjustments([result.baseline, groupAdjust, ai.adjust]),
      });
    });
    return frames;
  }

  private rankingInput(
    analysis: StoredAnalysis,
    config: LabConfig,
    reviews: ReturnType<LabStore['reviews']>,
  ): RankingInput {
    return buildRanking(
      config,
      analysis,
      reviews,
      this.store.profile()?.body ?? '',
      this.store.outputTokensPerFrame(config.ranking.model, 'ranking'),
    );
  }

  /** One stored ranking's places, by sourceId, with the owner's placements in the sort. */
  private ranksOf(
    ranking: StoredRanking | undefined,
    reviews: ReturnType<LabStore['reviews']>,
  ): Map<string, FrameRank> {
    const analysis = ranking && this.store.analysis(ranking.analysisId);
    if (!ranking || !analysis) return new Map();
    const ids = new Map(analysis.frames.map((f) => [f.label, f.sourceId]));
    const ranks = frameRanks(ranking.result, (label) => {
      const review = reviews.get(ids.get(label) ?? '');
      return { scanned: review?.scannedRank ?? null, potential: review?.potentialRank ?? null };
    });
    return new Map([...ranks].map(([label, rank]) => [ids.get(label) ?? '', rank]));
  }

  private async rollDetail(key: string): Promise<unknown> {
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const roll = rolls.find((candidate) => candidate.key === key);
    if (!roll) return null;
    const profile = this.store.profile()?.body ?? '';
    const history = this.store.analysesOf(key);
    const analysis = history[0] ?? null;
    const reviews = this.store.reviews();
    const aiFrames = analysis ? this.framesOf(analysis) : new Map<string, unknown>();
    const labelToSource = new Map(analysis?.frames.map((f) => [f.label, f.sourceId]) ?? []);
    const job = this.store.job(key);
    const rankings = this.store.rankingsOf(key);
    const ranking = rankings[0];
    const original = rankings.length > 1 ? rankings.at(-1) : undefined;
    const ranks = this.ranksOf(ranking, reviews);
    const originalRanks = this.ranksOf(original, reviews);
    const input = analysis && this.rankingInput(analysis, config, reviews);
    const lastRanking = this.store.lastRankingCall(key);
    const running = this.ranking.has(key);
    return {
      key: roll.key,
      batch: roll.batch,
      roll: roll.roll,
      filmStock: roll.filmStock,
      notes: roll.notes,
      stocks: knownStocks(config, rolls),
      analysis: analysis && {
        id: analysis.id,
        state: this.analysisState(roll, analysis, config, profile),
        model: analysis.model,
        at: analysis.createdAt,
        costUsd: analysis.costUsd,
        profileVersion: analysis.profileVersion,
        summary: analysis.result.summary,
        monochrome: analysis.result.monochrome,
        keep: analysis.result.keep,
        scanIssues: analysis.result.scanIssues,
        baseline: analysis.result.baseline,
        baselineWhy: analysis.result.baselineWhy,
        warnings: analysis.result.warnings,
        groups: analysis.result.groups.map((group) => ({
          ...group,
          frames: group.frames.map((label) => labelToSource.get(label)).filter(Boolean),
        })),
      },
      history: history.map((a) => ({
        id: a.id,
        at: a.createdAt,
        model: a.model,
        version: a.analysisVersion,
        profileVersion: a.profileVersion,
        costUsd: a.costUsd,
      })),
      job: job && { ...job, status: this.runner?.running().includes(key) ? 'running' : job.status },
      estimate: this.estimate(roll, config, profile),
      worker: this.runner !== null,
      ranking: input && {
        // changed: the analysis, the profile, the brief or the feedback on
        // this roll is newer than the ranking, which still stands.
        state: !ranking ? 'none' : ranking.inputHash === input.inputHash ? 'current' : 'changed',
        running,
        error:
          !running && (lastRanking?.state === 'failed' || lastRanking?.state === 'unknown')
            ? lastRanking.error
            : null,
        estimate: input.estimate,
        at: ranking?.createdAt ?? null,
        costUsd: ranking?.costUsd ?? null,
        model: ranking?.model ?? null,
        earlier: Math.max(0, rankings.length - 1),
        originalAt: original?.createdAt ?? null,
        warnings: ranking?.result.warnings ?? [],
      },
      frames: roll.frames.map((frame) => {
        const ai = (aiFrames.get(frame.sourceId) ?? null) as {
          category: Category;
          priority: Priority;
        } | null;
        const review = reviews.get(frame.sourceId) ?? null;
        return {
          sourceId: frame.sourceId,
          file: frame.file,
          width: frame.width,
          height: frame.height,
          published: frame.published === true,
          jpeg: frame.jpeg.key,
          avif: frame.avif,
          ai,
          rank: ranks.get(frame.sourceId) ?? null,
          originalRank: originalRanks.get(frame.sourceId) ?? null,
          review,
          category: review?.category ?? ai?.category ?? null,
          priority: review?.priority ?? ai?.priority ?? null,
          status: review?.status ?? 'todo',
        };
      }),
    };
  }

  /** An earlier analysis of a roll, for "compare with earlier": per-frame recommendations. */
  private earlierAnalysis(id: number): unknown {
    const analysis = this.store.analysis(id);
    if (!analysis) return null;
    return {
      id: analysis.id,
      rollKey: analysis.rollKey,
      at: analysis.createdAt,
      model: analysis.model,
      version: analysis.analysisVersion,
      profileVersion: analysis.profileVersion,
      baseline: analysis.result.baseline,
      frames: Object.fromEntries(this.framesOf(analysis)),
    };
  }

  // ── Selection ───────────────────────────────────────────────────────────

  private get albumsDir(): string {
    return join(this.options.root, 'albums');
  }

  private async selection(): Promise<unknown> {
    return {
      rolls: candidates(await this.rolls(), this.store.latestAnalyses()),
      home: await readHome(this.albumsDir),
    };
  }

  /** The owner's decision on one photograph. Public at the next deploy, like any other edit. */
  private async publish(sourceId: string, body: Record<string, unknown>): Promise<unknown> {
    const published = body['published'];
    if (published !== null && typeof published !== 'boolean') {
      throw new HttpError(400, 'published must be true, false or null');
    }
    const roll = (await this.rolls()).find(({ frames }) =>
      frames.some((frame) => frame.sourceId === sourceId),
    );
    if (!roll) throw new HttpError(404, 'no such photograph');
    await savePublished(this.albumsDir, roll.batch, sourceId, published).catch(refused);
    return { sourceId, published };
  }

  private async chooseHome(body: Record<string, unknown>): Promise<unknown> {
    const { sourceId } = body;
    const frames = (await this.rolls()).flatMap((roll) => roll.frames);
    const chosen = frames.find((frame) => frame.sourceId === sourceId);
    if (!chosen?.published) throw new HttpError(409, 'Only a published photograph can be there.');
    await saveHome(this.albumsDir, chosen.sourceId);
    return { home: chosen.sourceId };
  }

  /** For the hub: what is waiting. Reads what is stored and starts nothing. */
  async hubState(): Promise<HubState['lab']> {
    const rolls = await this.rolls();
    const analyses = this.store.latestAnalyses();
    const reviews = this.store.reviews();
    let framesOpen = 0;
    for (const roll of rolls) {
      const analyzed = new Set(analyses.get(roll.key)?.frames.map((frame) => frame.sourceId));
      for (const { sourceId } of roll.frames) {
        if (analyzed.has(sourceId) && (reviews.get(sourceId)?.status ?? 'todo') === 'todo')
          framesOpen += 1;
      }
    }
    return {
      rolls: rolls.length,
      unanalyzed: rolls.filter((roll) => !analyses.has(roll.key)).length,
      framesOpen,
      standouts: candidates(rolls, analyses)
        .flatMap((roll) => roll.frames)
        .filter((frame) => frame.standout !== null && frame.published === null).length,
      uploadsFailed: (await this.importer.list()).imports.filter((view) => view.state === 'failed')
        .length,
      proposal: this.store.pendingProposal() !== null,
    };
  }

  /** Every analyzed frame across every roll: the editing queue. */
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
          edit: ai.edit,
          hasNotes: (review?.notes ?? '').length > 0,
        });
      }
    }
    return { frames };
  }

  private async profileView(): Promise<unknown> {
    const config = await this.config();
    const active = this.store.profile();
    const eventsThrough = active?.eventsThrough ?? 0;
    const summary = await this.feedbackSummary(eventsThrough);
    const suggestion = buildSuggestion(config, active?.body ?? '', summary);
    return {
      active,
      versions: this.store.profileVersions(),
      proposal: this.store.pendingProposal(),
      summary,
      lastEventId: this.store.lastEventId(),
      limitChars: profileCharLimit(config),
      suggest: {
        model: config.profile.suggestModel,
        estimate: suggestion.estimate,
        worker: this.provider !== null,
      },
    };
  }

  private async feedbackSummary(eventsThrough: number): Promise<FeedbackSummary> {
    const events = this.store.events();
    const lastReason = new Map<string, number>();
    for (const event of events)
      if (event.field === 'reason') lastReason.set(event.sourceId, event.id);
    return summarizeFeedback(
      this.store.reviews(),
      await this.aiViews(),
      events.filter((event) => event.id > eventsThrough),
      eventsThrough,
      lastReason,
    );
  }

  // ── Actions ─────────────────────────────────────────────────────────────

  private async analyze(body: Record<string, unknown>): Promise<unknown> {
    if (this.runner === null) throw new HttpError(409, 'This server does not run analyses.');
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const profile = this.store.profile()?.body ?? '';
    const analyses = this.store.latestAnalyses();
    const force = body['force'] === true;
    let keys: string[];
    if (body['rolls'] === 'unprocessed') {
      // Never analyzed, or stale. An analysis that only used an older
      // profile is still valid: it is re-run only when asked for by name.
      keys = rolls
        .filter((roll) => {
          const state = this.analysisState(roll, analyses.get(roll.key), config, profile);
          return state === 'none' || state === 'stale';
        })
        .map((roll) => roll.key);
    } else if (Array.isArray(body['rolls'])) {
      keys = body['rolls'].filter((key): key is string => typeof key === 'string');
    } else {
      throw new HttpError(400, 'rolls must be a list of roll keys or "unprocessed"');
    }

    // What's already committed today, plus everything already queued.
    const today = this.todaySpend();
    let committed = today.measuredUsd + today.provisionalUsd;
    for (const job of this.store.jobs().values()) {
      if (job.status === 'queued') committed += job.estimateUsd ?? 0;
    }

    const queued: string[] = [];
    const current: string[] = [];
    const skipped: string[] = [];
    const refused: { key: string; reason: string }[] = [];
    for (const key of keys) {
      const roll = rolls.find((candidate) => candidate.key === key);
      if (!roll) {
        skipped.push(key);
        continue;
      }
      const hash = inputHash(baseHash(roll, config), profile);
      // The content-hash check: an analysis of exactly these inputs exists,
      // so no call is made unless the owner insists.
      if (!force && analyses.get(key)?.inputHash === hash) {
        current.push(key);
        continue;
      }
      const estimate = this.estimate(roll, config, profile).usd;
      if (estimate === null) {
        refused.push({ key, reason: `${config.model} has no price in lab/config.yaml.` });
        continue;
      }
      if (estimate > config.limits.perRollUsd) {
        refused.push({
          key,
          reason: `Estimated ${usd(estimate)}, above the per-roll limit of ${usd(config.limits.perRollUsd)}.`,
        });
        continue;
      }
      if (committed + estimate > config.limits.dailyUsd) {
        refused.push({
          key,
          reason: `Would pass today's limit of ${usd(config.limits.dailyUsd)} (${usd(committed)} already spent, in flight or queued).`,
        });
        continue;
      }
      if (this.store.enqueue(key, hash, estimate)) {
        queued.push(key);
        committed += estimate;
      } else skipped.push(key);
    }
    this.runner.kick();
    return { queued, current, skipped, refused };
  }

  /**
   * "Rank this roll": one text-only call from the stored analysis, only
   * when the owner asks and only when something has changed since the last
   * one. Answers at once and finishes in the background (a long request
   * would time out at the tunnel); the page polls. Never retried by itself.
   */
  private async rank(key: string, body: Record<string, unknown>): Promise<unknown> {
    if (this.provider === null) throw new HttpError(409, 'This server does not make API calls.');
    if (body['confirm'] !== true) throw new HttpError(400, 'confirm the estimated cost first');
    const config = await this.config();
    // From here to the map entry nothing awaits, so two presses can't both be sent.
    const analysis = this.store.latestAnalysis(key);
    if (!analysis) throw new HttpError(409, 'Analyze this roll first.');
    if (this.ranking.has(key)) throw new HttpError(409, 'This roll is already being ranked.');
    const input = this.rankingInput(analysis, config, this.store.reviews());
    if (this.store.rankingsOf(key)[0]?.inputHash === input.inputHash) {
      throw new HttpError(409, 'Nothing has changed since this roll was ranked.');
    }
    const { model, effort } = config.ranking;
    const estimate = input.estimate.usd;
    if (estimate === null) throw new HttpError(409, `${model} has no price in lab/config.yaml.`);
    if (estimate > config.limits.perRollUsd) {
      throw new HttpError(
        409,
        `Estimated ${usd(estimate)}, above the per-roll limit of ${usd(config.limits.perRollUsd)}.`,
      );
    }
    const today = this.todaySpend();
    let committed = today.measuredUsd + today.provisionalUsd;
    for (const job of this.store.jobs().values()) {
      if (job.status === 'queued') committed += job.estimateUsd ?? 0;
    }
    if (committed + estimate > config.limits.dailyUsd) {
      throw new HttpError(409, `This would pass today's limit of ${usd(config.limits.dailyUsd)}.`);
    }
    const controller = new AbortController();
    const callId = this.store.startCall({
      kind: 'ranking',
      rollKey: key,
      model,
      frames: analysis.frames.length,
      estimateUsd: estimate,
    });
    const done = this.finishRanking(key, analysis, input, config, effort, callId, controller.signal)
      .catch((error: unknown) => {
        this.log('lab_ranking_unsaved', { roll: key, error: redact(String(error)) });
      })
      .finally(() => this.ranking.delete(key));
    this.ranking.set(key, { controller, done });
    return { ranking: key };
  }

  private async finishRanking(
    key: string,
    analysis: StoredAnalysis,
    input: RankingInput,
    config: LabConfig,
    effort: LabConfig['effort'],
    callId: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { model } = config.ranking;
    const profileVersion = this.store.profile()?.version ?? null;
    const started = this.now();
    this.log('lab_rank', { roll: key, model, frames: analysis.frames.length });
    const cost = (usage: Parameters<typeof costOf>[0], answeredBy: string | null): number | null =>
      costOf(usage, config.prices[answeredBy ?? model] ?? config.prices[model]);
    let response;
    try {
      response = await this.provider!.rank({
        model,
        effort,
        system: input.system,
        prompt: input.prompt,
        signal,
      });
    } catch (error) {
      const failure =
        error instanceof ProviderError
          ? error
          : new ProviderError(String(error), { retryable: false, billing: 'unknown' });
      const message = redact(failure.message);
      this.store.settleCall(callId, {
        state: failure.billing === 'unknown' ? 'unknown' : 'failed',
        model: failure.model ?? model,
        error: message,
        usage: failure.usage,
        costUsd:
          failure.billing === 'none'
            ? 0
            : failure.usage
              ? cost(failure.usage, failure.model)
              : null,
        durationMs: this.now() - started,
      });
      this.log('lab_rank_failed', { roll: key, error: message });
      return;
    }
    const settled = {
      model: response.model,
      usage: response.usage,
      costUsd: cost(response.usage, response.model),
      durationMs: this.now() - started,
    };
    try {
      const result = validateRanking(response.json, analysis.result, input.hasPreferences);
      this.store.transaction(() => {
        this.store.settleCall(callId, { ...settled, state: 'ok', error: null });
        this.store.saveRanking({
          rollKey: key,
          analysisId: analysis.id,
          inputHash: input.inputHash,
          rankingVersion: RANKING_VERSION,
          profileVersion,
          model: response.model,
          result,
          costUsd: settled.costUsd,
        });
      });
      this.log('lab_rank_done', { roll: key, costUsd: settled.costUsd });
    } catch (error) {
      const message = error instanceof InvalidRanking ? error.message : redact(String(error));
      this.store.settleCall(callId, { ...settled, state: 'failed', error: message });
      this.log('lab_rank_failed', { roll: key, error: message });
    }
  }

  /**
   * Film stock and notes, into albums/<batch>/rolls.yaml. The key only ever
   * selects a roll already in memory; the path comes from that roll. A
   * stock outside the known list is refused: the deploy fails on one the
   * site has no printed name for (site/src/photography/film-stocks.ts).
   */
  private async saveDetails(key: string, body: Record<string, unknown>): Promise<unknown> {
    // Like uploads: the deploy's candidate and `pnpm preview` change no files.
    if (!this.options.worker) throw new HttpError(503, 'This server doesn’t save roll details.');
    const [config, rolls] = await Promise.all([this.config(), this.rolls()]);
    const roll = rolls.find((candidate) => candidate.key === key);
    if (!roll) throw new HttpError(404, 'no such roll');
    const { filmStock, notes, was } = body;
    const { filmStock: wasStock, notes: wasNotes } = (was ?? {}) as Record<string, unknown>;
    if (
      typeof filmStock !== 'string' ||
      typeof notes !== 'string' ||
      typeof wasStock !== 'string' ||
      typeof wasNotes !== 'string'
    ) {
      throw new HttpError(400, 'filmStock, notes and was are required');
    }
    if (
      filmStock !== '' &&
      filmStock !== wasStock &&
      !knownStocks(config, rolls).includes(filmStock)
    ) {
      throw new HttpError(400, `“${filmStock.slice(0, 80)}” isn’t a known film stock.`);
    }
    // Untouched notes stay exactly as written; edited ones become one line.
    const line = notes === wasNotes ? notes : notes.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    if (notes !== wasNotes && line.length > MAX_NOTES) {
      throw new HttpError(400, `Notes can be up to ${String(MAX_NOTES)} characters.`);
    }
    await saveRollDetails(
      join(this.albumsDir, roll.batch),
      roll.roll,
      { filmStock: wasStock, notes: wasNotes },
      { filmStock, notes: line },
    ).catch(refused);
    return { filmStock, notes: line };
  }

  private review(sourceId: string, body: Record<string, unknown>): unknown {
    const patch: { -readonly [K in keyof ReviewPatch]: ReviewPatch[K] } = {};
    const choice = <T extends string>(
      field: string,
      options: readonly T[],
      nullable: boolean,
    ): T | null | undefined => {
      const value = body[field];
      if (value === undefined) return undefined;
      if (value === null && nullable) return null;
      if (!options.includes(value as T)) throw new HttpError(400, `bad ${field}`);
      return value as T;
    };
    const text = (field: string, max: number): string | undefined => {
      const value = body[field];
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `bad ${field}`);
      return value;
    };
    const status = choice<ReviewStatus>('status', REVIEW_STATUSES, false);
    if (status) patch.status = status;
    const category = choice<Category>('category', CATEGORIES, true);
    if (category !== undefined) patch.category = category;
    const priority = choice<Priority>('priority', PRIORITIES, true);
    if (priority !== undefined) patch.priority = priority;
    const aesthetic = choice<AestheticVerdict>('aesthetic', AESTHETIC_VERDICTS, true);
    if (aesthetic !== undefined) patch.aesthetic = aesthetic;
    const advice = choice<AdviceVerdict>('advice', ADVICE_VERDICTS, true);
    if (advice !== undefined) patch.advice = advice;
    const scannedRank = choice<Placement>('scannedRank', PLACEMENTS, true);
    if (scannedRank !== undefined) patch.scannedRank = scannedRank;
    const potentialRank = choice<Placement>('potentialRank', PLACEMENTS, true);
    if (potentialRank !== undefined) patch.potentialRank = potentialRank;
    const notes = text('notes', 10_000);
    if (notes !== undefined) patch.notes = notes;
    const reason = text('reason', 2_000);
    if (reason !== undefined) patch.reason = reason;
    if (body['commit'] === true) patch.commit = true;
    const rollKey = typeof body['rollKey'] === 'string' ? body['rollKey'].slice(0, 200) : null;
    return this.store.updateReview(sourceId, patch, rollKey);
  }

  private async saveProfile(body: Record<string, unknown>): Promise<unknown> {
    const config = await this.config();
    const text = body['body'];
    const note = typeof body['note'] === 'string' ? body['note'].trim().slice(0, 300) : '';
    if (typeof text !== 'string') throw new HttpError(400, 'body must be text');
    const limit = profileCharLimit(config);
    if (text.trim().length > limit) {
      throw new HttpError(
        400,
        `The profile is ${String(text.trim().length)} characters; the limit is ${String(limit)} (profile.maxTokens in lab/config.yaml).`,
      );
    }
    if (text.trim() === (this.store.profile()?.body ?? '')) {
      throw new HttpError(409, 'Nothing changed.');
    }
    const seen = Number(body['eventsThrough']);
    const last = this.store.lastEventId();
    // Approving a profile never queues anything: existing analyses become
    // "older profile", still valid, re-run only when asked for.
    return this.store.saveProfile({
      body: text.trim(),
      note,
      source: 'manual',
      eventsThrough: Number.isInteger(seen) && seen >= 0 && seen <= last ? seen : last,
    });
  }

  private rollbackProfile(body: Record<string, unknown>): unknown {
    const version = Number(body['version']);
    const target = Number.isInteger(version) ? this.store.profileVersion(version) : null;
    if (!target) throw new HttpError(404, 'no such version');
    const current = this.store.profile();
    return this.store.saveProfile({
      body: target.body,
      note: `Rolled back to version ${String(target.version)}`,
      source: 'rollback',
      eventsThrough: current?.eventsThrough ?? target.eventsThrough,
    });
  }

  /** "Suggest profile update": one text-only call, only when the owner asks. */
  private async suggest(body: Record<string, unknown>): Promise<unknown> {
    if (this.provider === null) throw new HttpError(409, 'This server does not make API calls.');
    if (body['confirm'] !== true) throw new HttpError(400, 'confirm the estimated cost first');
    if (this.suggesting) throw new HttpError(409, 'A suggestion is already being written.');
    const config = await this.config();
    const active = this.store.profile();
    const eventsThrough = this.store.lastEventId();
    const summary = await this.feedbackSummary(active?.eventsThrough ?? 0);
    const request = buildSuggestion(config, active?.body ?? '', summary);
    const estimate = request.estimate.usd;
    if (estimate === null) {
      throw new HttpError(409, `${config.profile.suggestModel} has no price in lab/config.yaml.`);
    }
    const today = this.todaySpend();
    if (today.measuredUsd + today.provisionalUsd + estimate > config.limits.dailyUsd) {
      throw new HttpError(409, `This would pass today's limit of ${usd(config.limits.dailyUsd)}.`);
    }
    this.suggesting = true;
    const started = this.now();
    const callId = this.store.startCall({
      kind: 'profile',
      rollKey: '',
      model: config.profile.suggestModel,
      frames: 0,
      estimateUsd: estimate,
    });
    try {
      const response = await this.provider.suggest({
        model: config.profile.suggestModel,
        system: request.system,
        prompt: request.prompt,
      });
      const price = config.prices[response.model] ?? config.prices[config.profile.suggestModel];
      const cost = response.usage ? costOf(response.usage, price) : null;
      let proposal;
      try {
        const parsed = validateSuggestion(response.json);
        proposal = this.store.transaction(() => {
          this.store.settleCall(callId, {
            state: 'ok',
            model: response.model,
            error: null,
            usage: response.usage,
            costUsd: cost,
            durationMs: this.now() - started,
          });
          return this.store.saveProposal({
            basedOn: active?.version ?? null,
            body: parsed.profile,
            rationale: JSON.stringify(parsed.changes),
            eventsThrough,
          });
        });
      } catch (error) {
        const message = error instanceof InvalidProposal ? error.message : redact(String(error));
        this.store.settleCall(callId, {
          state: 'failed',
          model: response.model,
          error: message,
          usage: response.usage,
          costUsd: cost,
          durationMs: this.now() - started,
        });
        throw new HttpError(502, message);
      }
      return { proposal, costUsd: cost };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const failure =
        error instanceof ProviderError
          ? error
          : new ProviderError(String(error), { retryable: false, billing: 'unknown' });
      const message = redact(failure.message);
      this.store.settleCall(callId, {
        state: failure.billing === 'unknown' ? 'unknown' : 'failed',
        model: failure.model ?? config.profile.suggestModel,
        error: message,
        usage: failure.usage,
        costUsd: failure.billing === 'none' ? 0 : null,
        durationMs: this.now() - started,
      });
      throw new HttpError(502, message);
    } finally {
      this.suggesting = false;
    }
  }

  private async resolveProposal(id: number, body: Record<string, unknown>): Promise<unknown> {
    const proposal = this.store.proposal(id);
    if (!proposal || proposal.status !== 'pending') throw new HttpError(404, 'no pending proposal');
    if (body['action'] === 'reject') {
      this.store.resolveProposal(id, 'rejected');
      return { rejected: id };
    }
    if (body['action'] !== 'accept') throw new HttpError(400, 'action must be accept or reject');
    const config = await this.config();
    const text = typeof body['body'] === 'string' ? body['body'].trim() : proposal.body;
    const limit = profileCharLimit(config);
    if (text.length > limit) {
      throw new HttpError(
        400,
        `The profile is ${String(text.length)} characters; the limit is ${String(limit)}. Shorten it before accepting.`,
      );
    }
    const note =
      typeof body['note'] === 'string' && body['note'].trim()
        ? body['note'].trim().slice(0, 300)
        : 'Accepted suggestion';
    const saved = this.store.transaction(() => {
      this.store.resolveProposal(id, 'accepted');
      return this.store.saveProfile({
        body: text,
        note,
        source: 'suggestion',
        eventsThrough: proposal.eventsThrough,
      });
    });
    return saved;
  }
}
