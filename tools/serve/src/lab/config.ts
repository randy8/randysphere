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
  /** USD per million cache-read tokens (default 0.1 × input). */
  readonly cacheRead: number;
  /** USD per million 5-minute cache-write tokens (default 1.25 × input). */
  readonly cacheWrite: number;
}

export interface LabConfig {
  readonly provider: 'anthropic';
  readonly model: string;
  readonly effort: Effort;
  readonly concurrency: number;
  readonly maxAttempts: number;
  readonly maxFramesPerRoll: number;
  readonly prices: Readonly<Record<string, Price>>;
  readonly limits: {
    /** No roll is sent whose estimate is above this. */
    readonly perRollUsd: number;
    /** Nothing is sent that would take today's spend above this. */
    readonly dailyUsd: number;
  };
  readonly profile: {
    /** The model for "Suggest profile update" (one text-only call). */
    readonly suggestModel: string;
    /** Upper limit on the approved profile, in tokens (~4 characters each). */
    readonly maxTokens: number;
  };
  readonly ranking: {
    /** The model for "Rank this roll" (one text-only call); `model` unless set. */
    readonly model: string;
    readonly effort: Effort;
  };
  readonly backups: { readonly keep: number };
  /** Roll uploads (uploads.ts). Sizes in bytes once read; the file says GB and MB. */
  readonly uploads: {
    /** The most one upload (every file in it together) may be. */
    readonly maxUploadBytes: number;
    /** The most an upload's archives may unpack to. */
    readonly maxExtractedBytes: number;
    /** The most entries one upload may hold. */
    readonly maxFiles: number;
    /** Refuse anything that would leave less than this free on the disk. */
    readonly minFreeBytes: number;
    /** The size of each uploaded piece: under Cloudflare's 100 MB request limit. */
    readonly chunkBytes: number;
    /** Unfinished or failed uploads are deleted after this long untouched. */
    readonly keepHours: number;
    /** Photographs the preview encoder works on at once. */
    readonly encodeConcurrency: number;
    /** Film stock slugs offered in the upload form, besides those already on a roll. */
    readonly filmStocks: readonly string[];
  };
  /** The owner's aesthetic brief, appended to the fixed system prompt. */
  readonly instructions: string;
  /** Problems found reading the files, shown in the lab; never fatal. */
  readonly warnings: readonly string[];
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

function price(input: number, output: number, cacheReadMultiplier = 0.1): Price {
  return { input, output, cacheRead: input * cacheReadMultiplier, cacheWrite: input * 1.25 };
}

export const DEFAULT_CONFIG: LabConfig = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  effort: 'high',
  concurrency: 1,
  maxAttempts: 3,
  maxFramesPerRoll: 60,
  prices: {
    'claude-opus-5-5': price(4, 20, 0.05),
    'claude-sonnet-5-5': price(2, 10, 0.05),
  },
  limits: { perRollUsd: 2, dailyUsd: 15 },
  profile: { suggestModel: 'claude-sonnet-5-5', maxTokens: 600 },
  ranking: { model: 'claude-opus-5-5', effort: 'medium' },
  backups: { keep: 30 },
  uploads: {
    maxUploadBytes: 30 * GB,
    maxExtractedBytes: 60 * GB,
    maxFiles: 2000,
    minFreeBytes: 20 * GB,
    chunkBytes: 8 * MB,
    keepHours: 72,
    encodeConcurrency: 8,
    filmStocks: [],
  },
  instructions: '',
  warnings: [],
};

function wholeNumber(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
    ? value
    : null;
}

function amount(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.@_-]{1,80}$/;

function readPrices(value: unknown, warnings: string[]): Record<string, Price> {
  const prices: Record<string, Price> = {};
  if (typeof value !== 'object' || value === null) return prices;
  for (const [model, entry] of Object.entries(value as Record<string, unknown>)) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const input = amount(record['input'], 0, 1000);
    const output = amount(record['output'], 0, 1000);
    if (input === null || output === null) {
      warnings.push(`prices.${model} needs numeric input and output; ignored.`);
      continue;
    }
    prices[model] = {
      input,
      output,
      cacheRead: amount(record['cacheRead'], 0, 1000) ?? input * 0.1,
      cacheWrite: amount(record['cacheWrite'], 0, 1000) ?? input * 1.25,
    };
  }
  return prices;
}

function section(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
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

  const pick = <T>(label: string, present: boolean, value: T | null, fallback: T): T => {
    if (!present) return fallback;
    if (value === null) {
      warnings.push(`${label} in lab/config.yaml is not valid; using ${String(fallback)}.`);
      return fallback;
    }
    return value;
  };
  const top = <T>(key: string, value: T | null, fallback: T): T =>
    pick(key, raw[key] !== undefined, value, fallback);

  if (raw['provider'] !== undefined && raw['provider'] !== 'anthropic') {
    warnings.push(
      `provider ${JSON.stringify(raw['provider'])} is not implemented; using anthropic.`,
    );
  }
  const model = top(
    'model',
    typeof raw['model'] === 'string' && MODEL_ID.test(raw['model']) ? raw['model'] : null,
    DEFAULT_CONFIG.model,
  );
  const effort = top(
    'effort',
    EFFORTS.includes(raw['effort'] as Effort) ? (raw['effort'] as Effort) : null,
    DEFAULT_CONFIG.effort,
  );
  const prices =
    raw['prices'] === undefined ? DEFAULT_CONFIG.prices : readPrices(raw['prices'], warnings);

  const limits = section(raw, 'limits');
  const profile = section(raw, 'profile');
  const ranking = section(raw, 'ranking');
  const backups = section(raw, 'backups');
  const uploads = section(raw, 'uploads');
  const up = (key: string, min: number, max: number, scale: number, fallback: number): number => {
    const value = amount(uploads[key], min, max);
    return pick(
      `uploads.${key}`,
      uploads[key] !== undefined,
      value === null ? null : Math.round(value * scale),
      fallback,
    );
  };
  const suggestModel = pick(
    'profile.suggestModel',
    profile['suggestModel'] !== undefined,
    typeof profile['suggestModel'] === 'string' && MODEL_ID.test(profile['suggestModel'])
      ? profile['suggestModel']
      : null,
    DEFAULT_CONFIG.profile.suggestModel,
  );

  const rankingModel = pick(
    'ranking.model',
    ranking['model'] !== undefined,
    typeof ranking['model'] === 'string' && MODEL_ID.test(ranking['model'])
      ? ranking['model']
      : null,
    model,
  );

  for (const m of new Set([model, suggestModel, rankingModel])) {
    if (prices[m] === undefined) {
      warnings.push(
        `No price for ${m} in lab/config.yaml: its cost can't be estimated, so the spending limits refuse it.`,
      );
    }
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
    concurrency: top('concurrency', wholeNumber(raw['concurrency'], 1, 8), 1),
    maxAttempts: top('maxAttempts', wholeNumber(raw['maxAttempts'], 1, 10), 3),
    maxFramesPerRoll: top('maxFramesPerRoll', wholeNumber(raw['maxFramesPerRoll'], 1, 200), 60),
    prices,
    limits: {
      perRollUsd: pick(
        'limits.perRollUsd',
        limits['perRollUsd'] !== undefined,
        amount(limits['perRollUsd'], 0, 1000),
        DEFAULT_CONFIG.limits.perRollUsd,
      ),
      dailyUsd: pick(
        'limits.dailyUsd',
        limits['dailyUsd'] !== undefined,
        amount(limits['dailyUsd'], 0, 10000),
        DEFAULT_CONFIG.limits.dailyUsd,
      ),
    },
    profile: {
      suggestModel,
      maxTokens: pick(
        'profile.maxTokens',
        profile['maxTokens'] !== undefined,
        wholeNumber(profile['maxTokens'], 50, 4000),
        DEFAULT_CONFIG.profile.maxTokens,
      ),
    },
    ranking: {
      model: rankingModel,
      effort: pick(
        'ranking.effort',
        ranking['effort'] !== undefined,
        EFFORTS.includes(ranking['effort'] as Effort) ? (ranking['effort'] as Effort) : null,
        DEFAULT_CONFIG.ranking.effort,
      ),
    },
    backups: {
      keep: pick(
        'backups.keep',
        backups['keep'] !== undefined,
        wholeNumber(backups['keep'], 1, 1000),
        DEFAULT_CONFIG.backups.keep,
      ),
    },
    uploads: {
      maxUploadBytes: up('maxUploadGb', 0.01, 1000, GB, DEFAULT_CONFIG.uploads.maxUploadBytes),
      maxExtractedBytes: up(
        'maxExtractedGb',
        0.01,
        2000,
        GB,
        DEFAULT_CONFIG.uploads.maxExtractedBytes,
      ),
      maxFiles: up('maxFiles', 1, 100000, 1, DEFAULT_CONFIG.uploads.maxFiles),
      minFreeBytes: up('minFreeGb', 0, 10000, GB, DEFAULT_CONFIG.uploads.minFreeBytes),
      chunkBytes: up('chunkMb', 1, 90, MB, DEFAULT_CONFIG.uploads.chunkBytes),
      keepHours: up('keepHours', 1, 24 * 90, 1, DEFAULT_CONFIG.uploads.keepHours),
      encodeConcurrency: up(
        'encodeConcurrency',
        1,
        32,
        1,
        DEFAULT_CONFIG.uploads.encodeConcurrency,
      ),
      filmStocks: Array.isArray(uploads['filmStocks'])
        ? uploads['filmStocks'].filter(
            (s): s is string => typeof s === 'string' && /^[a-z0-9]{1,40}$/.test(s),
          )
        : DEFAULT_CONFIG.uploads.filmStocks,
    },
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
  return (
    (usage.inputTokens * price.input +
      usage.cacheWriteTokens * price.cacheWrite +
      usage.cacheReadTokens * price.cacheRead +
      usage.outputTokens * price.output) /
    1_000_000
  );
}

/**
 * Input tokens for one image, per Anthropic's vision documentation
 * (checked 2027-01-01): one token per 28×28 patch, ⌈w/28⌉ × ⌈h/28⌉, with
 * images past a 2,576px long edge or 4,784 tokens scaled down first (the
 * high-resolution tier of Claude 4.7 and later). A 1200×800 JPEG is 1,247.
 */
export function imageTokens(width: number, height: number): number {
  let scale = Math.min(1, 2576 / Math.max(width, height));
  const tokens = (s: number): number => Math.ceil((width * s) / 28) * Math.ceil((height * s) / 28);
  while (tokens(scale) > 4784) scale *= 0.98;
  return tokens(scale);
}

/** Rough text tokens: ~4 characters each for English prose. */
export function textTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface Estimate {
  readonly tokensIn: number;
  readonly tokensOut: number;
  /** null when the model has no price: the limits then refuse the call. */
  readonly usd: number | null;
}

export function estimateCost(
  tokensIn: number,
  tokensOut: number,
  price: Price | undefined,
): Estimate {
  return {
    tokensIn,
    tokensOut,
    usd: price ? (tokensIn * price.input + tokensOut * price.output) / 1_000_000 : null,
  };
}

/**
 * What one roll's request is expected to cost: its images, the fixed rules,
 * the brief and profile, and an answer of `outPerFrame` tokens a frame
 * (700 before any real call, the measured average afterward, thinking
 * included). Priced as uncached input: an estimate never counts on a hit.
 */
export function estimateRoll(
  frames: readonly { readonly width: number; readonly height: number }[],
  config: LabConfig,
  profileText: string,
  outPerFrame: number,
): Estimate {
  const tokensIn =
    1800 +
    textTokens(config.instructions) +
    textTokens(profileText) +
    frames.reduce((sum, f) => sum + imageTokens(f.width, f.height) + 12, 0);
  const tokensOut = Math.ceil(800 + outPerFrame * frames.length);
  return estimateCost(tokensIn, tokensOut, config.prices[config.model]);
}

/** A short stable digest, for input hashes. */
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}
