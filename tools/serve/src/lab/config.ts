import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'yaml';

/**
 * lab/config.yaml and lab/instructions.md, read fresh at the start of each
 * analysis (and each library view), so editing either needs no restart.
 * Everything has a default: a missing or half-written file still gives a
 * working lab, with the problem shown on the page rather than a crash.
 */

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export interface Price {
  /** USD per million input tokens. */
  readonly input: number;
  /** USD per million output tokens. */
  readonly output: number;
}

export interface LabConfig {
  readonly provider: 'anthropic';
  readonly model: string;
  readonly effort: Effort;
  readonly concurrency: number;
  readonly maxAttempts: number;
  readonly maxFramesPerRoll: number;
  readonly prices: Readonly<Record<string, Price>>;
  /** The owner's aesthetic brief, appended to the fixed system prompt. */
  readonly instructions: string;
  /** Problems found reading the files, shown in the lab; never fatal. */
  readonly warnings: readonly string[];
}

export const DEFAULT_CONFIG: LabConfig = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  effort: 'high',
  concurrency: 1,
  maxAttempts: 3,
  maxFramesPerRoll: 60,
  prices: { 'claude-opus-5-5': { input: 4, output: 20 } },
  instructions: '',
  warnings: [],
};

function wholeNumber(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : null;
}

function readPrices(value: unknown, warnings: string[]): Record<string, Price> {
  const prices: Record<string, Price> = {};
  if (typeof value !== 'object' || value === null) return prices;
  for (const [model, entry] of Object.entries(value as Record<string, unknown>)) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const input = record['input'];
    const output = record['output'];
    if (typeof input === 'number' && typeof output === 'number' && input >= 0 && output >= 0) {
      prices[model] = { input, output };
    } else {
      warnings.push(`prices.${model} needs numeric input and output; ignored.`);
    }
  }
  return prices;
}

/** Parses config.yaml's text; exported for tests. */
export function parseConfig(yamlText: string | null, instructions: string): LabConfig {
  const warnings: string[] = [];
  let raw: Record<string, unknown> = {};
  if (yamlText !== null) {
    try {
      const parsed: unknown = parse(yamlText);
      if (typeof parsed === 'object' && parsed !== null) raw = parsed as Record<string, unknown>;
    } catch (error) {
      warnings.push(`lab/config.yaml could not be read (${String(error)}); using defaults.`);
    }
  } else {
    warnings.push('lab/config.yaml is missing; using defaults.');
  }

  const pick = <T>(key: string, value: T | null, fallback: T): T => {
    if (raw[key] === undefined) return fallback;
    if (value === null) {
      warnings.push(`${key} in lab/config.yaml is not valid; using ${String(fallback)}.`);
      return fallback;
    }
    return value;
  };

  if (raw['provider'] !== undefined && raw['provider'] !== 'anthropic') {
    warnings.push(
      `provider ${JSON.stringify(raw['provider'])} is not implemented; using anthropic.`,
    );
  }
  const model = pick(
    'model',
    typeof raw['model'] === 'string' && /^[a-z0-9][a-z0-9.@_-]{1,80}$/.test(raw['model'])
      ? raw['model']
      : null,
    DEFAULT_CONFIG.model,
  );
  const effort = pick(
    'effort',
    EFFORTS.includes(raw['effort'] as Effort) ? (raw['effort'] as Effort) : null,
    DEFAULT_CONFIG.effort,
  );
  const prices =
    raw['prices'] === undefined ? DEFAULT_CONFIG.prices : readPrices(raw['prices'], warnings);
  if (prices[model] === undefined) {
    warnings.push(`No price for ${model} in lab/config.yaml: costs will show as unknown.`);
  }
  if (instructions.trim().length === 0) {
    warnings.push(
      'lab/instructions.md is missing or empty: analysis uses the built-in rules only.',
    );
  }
  return {
    provider: 'anthropic',
    model,
    effort,
    concurrency: pick('concurrency', wholeNumber(raw['concurrency'], 1, 8), 1),
    maxAttempts: pick('maxAttempts', wholeNumber(raw['maxAttempts'], 1, 10), 3),
    maxFramesPerRoll: pick('maxFramesPerRoll', wholeNumber(raw['maxFramesPerRoll'], 1, 200), 60),
    prices,
    instructions: instructions.trim(),
    warnings,
  };
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** `configDir` is the repository's lab/ directory. */
export async function loadConfig(configDir: string): Promise<LabConfig> {
  const [yamlText, instructions] = await Promise.all([
    readOptional(join(configDir, 'config.yaml')),
    readOptional(join(configDir, 'instructions.md')),
  ]);
  return parseConfig(yamlText, instructions ?? '');
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

/** USD for one call, or null when the model has no price in config.yaml. */
export function costOf(usage: Usage, price: Price | undefined): number | null {
  if (price === undefined) return null;
  const perToken = (perMillion: number): number => perMillion / 1_000_000;
  return (
    usage.inputTokens * perToken(price.input) +
    usage.cacheWriteTokens * perToken(price.input) * 1.25 +
    usage.cacheReadTokens * perToken(price.input) * 0.1 +
    usage.outputTokens * perToken(price.output)
  );
}

/**
 * Roughly what one image costs in input tokens: Claude's documented
 * width × height / 750, after it scales anything past 1568px on the long
 * edge down. The 1200px JPEGs the lab sends are never scaled.
 */
export function imageTokens(width: number, height: number): number {
  const scale = Math.min(1, 1568 / Math.max(width, height));
  return Math.ceil((width * scale * (height * scale)) / 750);
}

/** A short stable digest, for input hashes. */
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}
