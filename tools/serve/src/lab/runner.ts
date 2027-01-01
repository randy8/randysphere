import { join } from 'node:path';

import { costOf, type LabConfig } from './config.ts';
import { inputHash, type Roll } from './library.ts';
import { ProviderError, type AnalysisProvider } from './provider.ts';
import { ANALYSIS_VERSION, frameLabel, InvalidAnalysis, validateRollAnalysis } from './schema.ts';
import type { LabStore } from './store.ts';

/**
 * The analysis queue's worker, inside the server process. State lives in
 * the jobs table, not in memory: a restart or deploy mid-analysis leaves
 * the job 'running', and the next process puts it back in the queue
 * (requeueInterrupted) and carries on. Only the production process runs a
 * worker (cli.ts); the deploy's candidate server and `pnpm preview` never
 * do, so no roll is ever sent twice at once.
 */

export interface RunnerDeps {
  readonly store: LabStore;
  readonly provider: AnalysisProvider;
  readonly loadConfig: () => Promise<LabConfig>;
  readonly loadRolls: () => Promise<Roll[]>;
  /** generated/derivatives — where each frame's JPEG is read from. */
  readonly derivativesDir: string;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
  /** Back-off before retry n (1-based); injectable for tests. */
  readonly backoffMs?: (attempt: number) => number;
}

const defaultBackoff = (attempt: number): number =>
  Math.min(10 * 60_000, 30_000 * 2 ** (attempt - 1));

export class Runner {
  private readonly deps: RunnerDeps;
  private readonly active = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private pumping = false;
  /** Resolves when the in-flight pump pass finishes; for tests. */
  private idle: Promise<void> = Promise.resolve();

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  start(): void {
    const resumed = this.deps.store.requeueInterrupted();
    if (resumed > 0) this.deps.log('lab_resumed', { jobs: resumed });
    this.kick();
  }

  /** Rolls being analysed right now. */
  running(): string[] {
    return [...this.active.keys()];
  }

  /** Looks for work now (after an enqueue, a finish, or a back-off expiring). */
  kick(): void {
    if (this.stopped || this.pumping) return;
    this.pumping = true;
    this.idle = this.pump().finally(() => {
      this.pumping = false;
    });
  }

  /** Waits for every analysis in flight; for tests and shutdown. */
  async settle(): Promise<void> {
    for (;;) {
      await this.idle;
      if (this.active.size === 0 && !this.pumping) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Stops taking work and aborts what's in flight; those jobs resume on the next start. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const controller of this.active.values()) controller.abort();
  }

  private async pump(): Promise<void> {
    const config = await this.deps.loadConfig();
    while (!this.stopped && this.active.size < config.concurrency) {
      const job = this.deps.store.claimNext();
      if (job === null) break;
      const controller = new AbortController();
      this.active.set(job.rollKey, controller);
      void this.analyse(job.rollKey, job.attempts, config, controller.signal).finally(() => {
        this.active.delete(job.rollKey);
        this.kick();
      });
    }
    this.scheduleWake();
  }

  private scheduleWake(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const at = this.deps.store.nextWakeAt();
    if (at === null || this.stopped) return;
    this.timer = setTimeout(() => this.kick(), Math.max(1000, at - Date.now()));
    this.timer.unref();
  }

  private async analyse(
    rollKey: string,
    attempt: number,
    config: LabConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const { store, log } = this.deps;
    const roll = (await this.deps.loadRolls()).find((candidate) => candidate.key === rollKey);
    if (roll === undefined) {
      store.finishJob(rollKey, 'failed', 'This roll is no longer in the manifests.');
      return;
    }
    if (roll.frames.length > config.maxFramesPerRoll) {
      store.finishJob(
        rollKey,
        'failed',
        `${String(roll.frames.length)} frames is more than maxFramesPerRoll (${String(config.maxFramesPerRoll)}).`,
      );
      return;
    }
    const hash = inputHash(roll, config);
    const labels = roll.frames.map((_, index) => frameLabel(index));
    const started = Date.now();
    log('lab_analyse', { roll: rollKey, attempt, frames: labels.length, model: config.model });

    const fail = (
      error: ProviderError | InvalidAnalysis,
      usage = null as ProviderError['usage'],
      model?: string | null,
    ): void => {
      const message = error.message;
      if (usage !== null) {
        store.recordCall({
          rollKey,
          model: model ?? config.model,
          ok: false,
          error: message,
          frames: labels.length,
          usage,
          costUsd: costOf(usage, config.prices[model ?? config.model]),
          durationMs: Date.now() - started,
        });
      }
      const retryable = error instanceof InvalidAnalysis || error.retryable;
      if (signal.aborted) {
        // Shutting down: leave it 'running' so the next start requeues it.
        return;
      }
      if (retryable && attempt < config.maxAttempts) {
        const delay = (this.deps.backoffMs ?? defaultBackoff)(attempt);
        store.retryLater(
          rollKey,
          `${message} Retrying (attempt ${String(attempt + 1)} of ${String(config.maxAttempts)}).`,
          delay,
        );
        log('lab_retry', { roll: rollKey, attempt, error: message, delayMs: delay });
      } else {
        store.finishJob(rollKey, 'failed', message);
        log('lab_failed', { roll: rollKey, attempt, error: message });
      }
    };

    let response;
    try {
      response = await this.deps.provider.analyse({
        roll,
        config,
        labels,
        imagePaths: roll.frames.map((frame) => join(this.deps.derivativesDir, frame.jpeg.key)),
        signal,
      });
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : new ProviderError(String(error), { retryable: true, cause: error });
      fail(providerError, providerError.usage, providerError.model);
      return;
    }

    const cost = costOf(
      response.usage,
      config.prices[response.model] ?? config.prices[config.model],
    );
    let result;
    try {
      result = validateRollAnalysis(response.json, labels);
    } catch (error) {
      if (!(error instanceof InvalidAnalysis)) throw error;
      fail(
        new InvalidAnalysis(`The answer didn't match the schema: ${error.message}`),
        response.usage,
        response.model,
      );
      return;
    }
    store.recordCall({
      rollKey,
      model: response.model,
      ok: true,
      error: null,
      frames: labels.length,
      usage: response.usage,
      costUsd: cost,
      durationMs: Date.now() - started,
    });
    store.saveAnalysis({
      rollKey,
      inputHash: hash,
      analysisVersion: ANALYSIS_VERSION,
      model: response.model,
      frames: labels.map((label, index) => ({
        label,
        sourceId: roll.frames[index]?.sourceId ?? '',
      })),
      result,
      costUsd: cost,
    });
    store.finishJob(rollKey, 'done');
    log('lab_done', {
      roll: rollKey,
      model: response.model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      costUsd: cost,
      ms: Date.now() - started,
    });
  }
}
