import type { LabConfig, Usage } from './config.ts';
import type { Roll } from './library.ts';

/**
 * What the queue needs from whichever API analyses a roll. One method:
 * everything else (which rolls, hashing, retries, storage, cost) is the
 * same whatever answers. A second provider is one more file implementing
 * this, and a case in createProvider (lab.ts).
 */
export interface AnalysisRequest {
  readonly roll: Roll;
  readonly config: LabConfig;
  /** Frame labels in the order sent ("F01".."Fnn"), parallel to roll.frames. */
  readonly labels: readonly string[];
  /** Absolute paths of each frame's JPEG, parallel to roll.frames. */
  readonly imagePaths: readonly string[];
  readonly signal: AbortSignal;
}

export interface AnalysisResponse {
  /** The answer as parsed JSON, not yet validated (schema.ts does that). */
  readonly json: unknown;
  /** The model that actually answered, which a fallback can change. */
  readonly model: string;
  readonly usage: Usage;
}

/** A failed call, carrying whatever usage it was billed for. */
export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly usage: Usage | null;
  readonly model: string | null;
  constructor(
    message: string,
    options: { retryable: boolean; usage?: Usage | null; model?: string | null; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
    this.usage = options.usage ?? null;
    this.model = options.model ?? null;
  }
}

export interface AnalysisProvider {
  readonly name: string;
  analyse(request: AnalysisRequest): Promise<AnalysisResponse>;
}
