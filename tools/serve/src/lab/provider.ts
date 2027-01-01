import type { Effort, LabConfig, Usage } from './config.ts';
import type { Roll } from './library.ts';

/**
 * What the lab needs from whichever API answers. Three methods: one roll's
 * analysis (images), its ranking and a profile suggestion (both text only). Everything
 * else (which rolls, hashing, retries, limits, storage, cost) is the same
 * whatever answers.
 */
export interface AnalysisRequest {
  readonly roll: Roll;
  readonly config: LabConfig;
  /** The approved aesthetic profile's text ('' before the first version). */
  readonly profile: string;
  /** Frame labels in the order sent ("F01".."Fnn"), parallel to roll.frames. */
  readonly labels: readonly string[];
  /** Absolute paths of each frame's JPEG, parallel to roll.frames. */
  readonly imagePaths: readonly string[];
  readonly signal: AbortSignal;
}

export interface SuggestRequest {
  readonly model: string;
  readonly system: string;
  readonly prompt: string;
  readonly signal?: AbortSignal;
}

export interface RankRequest {
  readonly model: string;
  readonly effort: Effort;
  readonly system: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
}

export interface ProviderResponse {
  /** The answer as parsed JSON, not yet validated. */
  readonly json: unknown;
  /** The model that actually answered, which a fallback can change. */
  readonly model: string;
  readonly usage: Usage;
}

/**
 * Whether a failed call was billed: 'known' (usage reported), 'none' (the
 * API refused it before doing any work: auth, bad request, rate limit,
 * overload) or 'unknown' (cut off mid-way; counted at its estimate).
 */
export type Billing = 'known' | 'none' | 'unknown';

/** A failed call, carrying whatever usage it was billed for. */
export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly billing: Billing;
  readonly usage: Usage | null;
  readonly model: string | null;
  constructor(
    message: string,
    options: {
      retryable: boolean;
      billing?: Billing;
      usage?: Usage | null;
      model?: string | null;
      cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
    this.usage = options.usage ?? null;
    this.billing = options.billing ?? (this.usage ? 'known' : 'unknown');
    this.model = options.model ?? null;
  }
}

export interface AnalysisProvider {
  readonly name: string;
  analyze(request: AnalysisRequest): Promise<ProviderResponse>;
  rank(request: RankRequest): Promise<ProviderResponse>;
  suggest(request: SuggestRequest): Promise<ProviderResponse>;
}
