import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { costOf, estimateRoll, type LabConfig } from './config.ts';
import { baseHash, inputHash, type Roll } from './library.ts';
import { ProviderError, type AnalysisProvider } from './provider.ts';
import { ANALYSIS_VERSION, frameLabel, InvalidAnalysis, validateRollAnalysis } from './schema.ts';
import { startOfDay, type LabStore } from './store.ts';

/**
 * The analysis queue's worker, inside the server process. State lives in
 * the jobs table, not in memory: a restart or deploy mid-analysis leaves
 * the job 'running', and the next process puts it back in the queue
 * (requeueInterrupted) and carries on. Only the production process runs a
 * worker (cli.ts); the deploy's candidate server and `pnpm preview` never
 * do, so no roll is ever sent twice at once.
 *
 * Money: before each dispatch the roll's estimate is checked against
 * limits.perRollUsd, and today's spend (measured calls, plus calls in
 * flight or of unknown outcome at their estimates) plus this estimate
 * against limits.dailyUsd. A job that doesn't fit fails with the reason
 * and is never retried by itself: the owner re-queues it. Only transient
 * API errors are retried, with exponential back-off.
 */

export interface RunnerDeps {
  readonly store: LabStore;
  readonly provider: AnalysisProvider;
  readonly loadConfig: () => Promise<LabConfig>;
  readonly loadRolls: () => Promise<Roll[]>;
  /** generated/derivatives — where each frame's JPEG is read from. */
  readonly derivativesDir: string;
  /** private/lab — where an answer that couldn't be saved is kept. */
  readonly dataDir: string;
  readonly log: (event: string, fields: Record<string, unknown>) => void;
  /** Back-off before retry n (1-based); injectable for tests. */
  readonly backoffMs?: (attempt: number) => number;
  readonly now?: () => number;
}

const defaultBackoff = (attempt: number): number =>
  Math.min(10 * 60_000, 30_000 * 2 ** (attempt - 1));

/** API keys never reach the page, the database or the log, whatever an error says. */
export function redact(message: string): string {
  return message.replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…').slice(0, 500);
}

export function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

export class Runner {
  private readonly deps: RunnerDeps;
  private readonly active = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private pumping = false;
  private again = false;
  /** Resolves when the in-flight pump pass finishes; for tests. */
  private idle: Promise<void> = Promise.resolve();

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  start(): void {
    const unknown = this.deps.store.markPendingUnknown();
    if (unknown > 0) this.deps.log('lab_unknown_calls', { calls: unknown });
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
    if (this.stopped) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    this.idle = this.pump().finally(() => {
      this.pumping = false;
      if (this.again) {
        this.again = false;
        this.kick();
      }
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
    const { store } = this.deps;
    const config = await this.deps.loadConfig();
    const due = store.dueJobs();
    if (due.length > 0 && this.active.size < config.concurrency) {
      const rolls = new Map((await this.deps.loadRolls()).map((roll) => [roll.key, roll]));
      const profile = store.profile();
      for (const job of due) {
        if (this.stopped || this.active.size >= config.concurrency) break;
        const roll = rolls.get(job.rollKey);
        const refusal = roll ? this.refusal(roll, config, profile?.body ?? '') : null;
        if (roll === undefined || refusal !== null) {
          if (store.claim(job.rollKey)) {
            store.finishJob(
              job.rollKey,
              'failed',
              refusal ?? 'This roll is no longer in the manifests.',
            );
            this.deps.log('lab_refused', { roll: job.rollKey, reason: refusal });
          }
          continue;
        }
        const claimed = store.claim(job.rollKey);
        if (claimed === null) continue;
        const controller = new AbortController();
        this.active.set(job.rollKey, controller);
        void this.analyse(roll, claimed.attempts, config, controller.signal).finally(() => {
          this.active.delete(job.rollKey);
          this.kick();
        });
      }
    }
    this.scheduleWake();
  }

  /** Why a roll mustn't be sent now, or null. Checked at every dispatch, retries included. */
  private refusal(roll: Roll, config: LabConfig, profile: string): string | null {
    if (roll.frames.length > config.maxFramesPerRoll) {
      return `${String(roll.frames.length)} frames is more than maxFramesPerRoll (${String(config.maxFramesPerRoll)}).`;
    }
    const perFrame = this.deps.store.outputTokensPerFrame(config.model) ?? 700;
    const estimate = estimateRoll(
      roll.frames.map((f) => f.jpeg),
      config,
      profile,
      perFrame,
    ).usd;
    if (estimate === null) {
      return `Not sent: ${config.model} has no price in lab/config.yaml, so its cost can't be checked against the limits.`;
    }
    if (estimate > config.limits.perRollUsd) {
      return `Not sent: estimated ${usd(estimate)}, above the per-roll limit of ${usd(config.limits.perRollUsd)} (limits.perRollUsd in lab/config.yaml).`;
    }
    const today = this.deps.store.spending(startOfDay(this.now()));
    const committed = today.measuredUsd + today.provisionalUsd;
    if (committed + estimate > config.limits.dailyUsd) {
      return `Not sent: ${usd(committed)} spent or in flight today plus this roll's ${usd(estimate)} would pass the daily limit of ${usd(config.limits.dailyUsd)}. Queue it again tomorrow, or raise limits.dailyUsd.`;
    }
    return null;
  }

  private scheduleWake(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const at = this.deps.store.nextWakeAt();
    if (at === null || this.stopped) return;
    this.timer = setTimeout(() => this.kick(), Math.max(1000, at - this.now()));
    this.timer.unref();
  }

  private async analyse(
    roll: Roll,
    attempt: number,
    config: LabConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const { store, log } = this.deps;
    const rollKey = roll.key;
    const profile = store.profile();
    const base = baseHash(roll, config);
    const hash = inputHash(base, profile?.body ?? '');
    const labels = roll.frames.map((_, index) => frameLabel(index));
    const perFrame = store.outputTokensPerFrame(config.model) ?? 700;
    const estimate = estimateRoll(
      roll.frames.map((f) => f.jpeg),
      config,
      profile?.body ?? '',
      perFrame,
    ).usd;
    const started = this.now();
    const callId = store.startCall({
      kind: 'roll',
      rollKey,
      model: config.model,
      frames: labels.length,
      estimateUsd: estimate,
    });
    log('lab_analyse', { roll: rollKey, attempt, frames: labels.length, model: config.model });

    const retryOrFail = (message: string, retryable: boolean): void => {
      if (signal.aborted) return; // shutting down: left 'running', resumed on the next start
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
        profile: profile?.body ?? '',
        labels,
        imagePaths: roll.frames.map((frame) => join(this.deps.derivativesDir, frame.jpeg.key)),
        signal,
      });
    } catch (error) {
      const failure =
        error instanceof ProviderError
          ? error
          : new ProviderError(String(error), { retryable: true, billing: 'unknown', cause: error });
      const message = redact(failure.message);
      const model = failure.model ?? config.model;
      store.settleCall(callId, {
        // Billed as reported when the API said; nothing when it refused
        // before processing; otherwise unknown, counted at the estimate.
        state: failure.billing === 'unknown' ? 'unknown' : 'failed',
        model,
        error: message,
        usage: failure.usage,
        costUsd:
          failure.billing === 'none'
            ? 0
            : failure.usage
              ? costOf(failure.usage, config.prices[model] ?? config.prices[config.model])
              : null,
        durationMs: this.now() - started,
      });
      retryOrFail(message, failure.retryable);
      return;
    }

    const cost = costOf(
      response.usage,
      config.prices[response.model] ?? config.prices[config.model],
    );
    const settled = {
      model: response.model,
      usage: response.usage,
      costUsd: cost,
      durationMs: this.now() - started,
    };
    let result;
    try {
      result = validateRollAnalysis(response.json, labels);
    } catch (error) {
      if (!(error instanceof InvalidAnalysis)) throw error;
      const message = `The answer didn't match the schema: ${error.message}`;
      store.settleCall(callId, { ...settled, state: 'failed', error: message });
      retryOrFail(message, true);
      return;
    }

    // A paid answer in hand: the call, the analysis and the job are saved
    // together. If that fails (disk full, say), the job is not retried,
    // because the API already did its work: the answer goes to a file.
    try {
      store.transaction(() => {
        store.settleCall(callId, { ...settled, state: 'ok', error: null });
        store.saveAnalysis({
          rollKey,
          inputHash: hash,
          baseHash: base,
          profileVersion: profile?.version ?? null,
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
      });
    } catch (error) {
      let kept = '';
      try {
        const dir = join(this.deps.dataDir, 'unsaved');
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `${rollKey.replace(/[^\w.-]+/g, '_')}-${String(started)}.json`);
        writeFileSync(file, JSON.stringify({ rollKey, hash, base, labels, response }, null, 2));
        kept = ` The answer was kept in ${file}.`;
      } catch {
        // Nothing more can be done; the log line below is the record.
      }
      const message = `The answer arrived but couldn't be saved (${redact(String(error))}). Not retried, to avoid paying twice.${kept}`;
      try {
        store.settleCall(callId, { ...settled, state: 'ok', error: message });
        store.finishJob(rollKey, 'failed', message);
      } catch {
        // The database is unwritable; the job stays 'running' and resumes on restart.
      }
      log('lab_unsaved', { roll: rollKey, error: message });
      return;
    }
    log('lab_done', {
      roll: rollKey,
      model: response.model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      costUsd: cost,
      ms: this.now() - started,
    });
  }
}
