/**
 * The shape of a roll analysis: the JSON schema sent as the request's
 * structured-output format, and a validator run on every answer anyway.
 *
 * On Claude 5.5 models structured outputs are not strictly enforced (enum
 * capitalisation can drift, and the API doesn't apply numeric ranges), and
 * schemas with many union types hit complexity limits. So the schema has
 * no unions at all: "none" is an empty string, an empty list, or 0. Slider
 * moves are lists of {slider, value} holding only what changes, which is
 * both shorter to generate and a nudge towards leaving sliders alone.
 *
 * The validator checks every frame came back exactly once, matches enums
 * case-insensitively, clamps sliders to Lightroom Classic's ranges for
 * rendered files, keeps each frame in at most one sync group, strips
 * colour moves from a monochrome roll, and flags frame moves that repeat
 * the baseline (a likely double correction).
 *
 * Bump ANALYSIS_VERSION whenever this schema or the prompt (claude.ts)
 * changes meaning: every stored analysis becomes stale, and nothing is
 * re-run until the owner asks. Stored analyses of older versions are
 * never rewritten; `readStoredResult` reads each version it knows.
 */
export const ANALYSIS_VERSION = 2;

export const CATEGORIES = [
  'keep_as_scanned',
  'batch_correction',
  'individual_edit',
  'low_priority',
  'standout',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const PRIORITIES = ['high', 'medium', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

/** What a frame's recommended edit addresses. */
export const CAUSES = ['none', 'scan', 'exposure', 'composition', 'mixed'] as const;
export type Cause = (typeof CAUSES)[number];

export const HSL_COLORS = [
  'red',
  'orange',
  'yellow',
  'green',
  'aqua',
  'blue',
  'purple',
  'magenta',
] as const;

export const DEFECT_KINDS = [
  'dust',
  'hair',
  'scratch',
  'light_leak',
  'banding',
  'newton_rings',
  'clipping',
  'focus',
  'other',
] as const;

export const CONFIDENCES = ['low', 'medium', 'high'] as const;

/**
 * Lightroom Classic's Basic and Presence sliders, in panel order, with the
 * range each has on a rendered TIFF/JPEG: Temp and Tint are relative
 * (−100…+100), not Kelvin; Exposure is ±5 stops.
 */
export const SLIDERS = [
  ['temp', -100, 100],
  ['tint', -100, 100],
  ['exposure', -5, 5],
  ['contrast', -100, 100],
  ['highlights', -100, 100],
  ['shadows', -100, 100],
  ['whites', -100, 100],
  ['blacks', -100, 100],
  ['texture', -100, 100],
  ['clarity', -100, 100],
  ['dehaze', -100, 100],
  ['vibrance', -100, 100],
  ['saturation', -100, 100],
] as const;
export type SliderName = (typeof SLIDERS)[number][0];
const SLIDER_NAMES = SLIDERS.map(([name]) => name) as readonly SliderName[];
/** Colour moves: stripped from a monochrome roll. */
const COLOUR_SLIDERS: readonly SliderName[] = ['temp', 'tint', 'vibrance', 'saturation'];

/** Only the sliders that move; everything absent stays at 0. */
export type Adjustments = Readonly<Partial<Record<SliderName, number>>>;

export interface HslAdjustment {
  readonly color: (typeof HSL_COLORS)[number];
  readonly hue: number;
  readonly saturation: number;
  readonly luminance: number;
}

export interface Defect {
  readonly kind: (typeof DEFECT_KINDS)[number];
  readonly where: string;
  readonly confidence: (typeof CONFIDENCES)[number];
}

export interface FrameAnalysis {
  /** The frame's label in the request ("F07"), mapped to `sourceId` on storage. */
  readonly frame: string;
  readonly category: Category;
  readonly priority: Priority;
  readonly cause: Cause;
  /** Why this frame does or doesn't deserve attention, specifically. */
  readonly assessment: string;
  /** What to change and why, or why to leave it. */
  readonly edit: string;
  /** This frame's own moves, on top of the baseline and its group. */
  readonly adjust: Adjustments;
  readonly curve: string;
  readonly hsl: readonly HslAdjustment[];
  readonly crop: string;
  /** Degrees, positive clockwise; 0 = leave it. */
  readonly straighten: number;
  readonly defects: readonly Defect[];
}

export interface SyncGroup {
  readonly name: string;
  readonly frames: readonly string[];
  readonly adjust: Adjustments;
  readonly why: string;
}

export interface SimilarSet {
  readonly frames: readonly string[];
  readonly best: string;
  readonly why: string;
}

export interface RollAnalysis {
  readonly summary: string;
  readonly monochrome: boolean;
  /** The stock's intended rendering: what to preserve. */
  readonly keep: string;
  /** Artefacts of the scan to correct; may be empty. */
  readonly scanIssues: readonly string[];
  readonly baseline: Adjustments;
  readonly baselineWhy: string;
  readonly groups: readonly SyncGroup[];
  readonly similar: readonly SimilarSet[];
  readonly frames: readonly FrameAnalysis[];
  /** Added by the validator, never by the model: things to double-check. */
  readonly warnings: readonly string[];
}

const ADJUST_SCHEMA = {
  type: 'array',
  description:
    'Only the sliders that should move, each once. Omit every slider that stays at 0. ' +
    'Exposure in stops (±5, usually within ±1); Temp and Tint relative (−100…100); others −100…100.',
  items: {
    type: 'object',
    properties: {
      slider: { type: 'string', enum: SLIDER_NAMES },
      value: { type: 'number' },
    },
    required: ['slider', 'value'],
    additionalProperties: false,
  },
} as const;

const LABELS = { type: 'array', items: { type: 'string' } } as const;

export const ROLL_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'The roll in 1–2 sentences.' },
    monochrome: { type: 'boolean', description: 'True for black-and-white film.' },
    keep: {
      type: 'string',
      description: "The stock's intended rendering that must be preserved. One sentence.",
    },
    scanIssues: {
      type: 'array',
      items: { type: 'string' },
      description: 'Artefacts of the scan shared by several frames. Often empty.',
    },
    baseline: ADJUST_SCHEMA,
    baselineWhy: { type: 'string', description: 'One sentence, or "" when the baseline is empty.' },
    groups: {
      type: 'array',
      description:
        'Frames needing the same extra move on top of the baseline. A frame is in at most one group.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          frames: LABELS,
          adjust: ADJUST_SCHEMA,
          why: { type: 'string' },
        },
        required: ['name', 'frames', 'adjust', 'why'],
        additionalProperties: false,
      },
    },
    similar: {
      type: 'array',
      description: 'Near-duplicate frames of one moment, with the strongest one named.',
      items: {
        type: 'object',
        properties: { frames: LABELS, best: { type: 'string' }, why: { type: 'string' } },
        required: ['frames', 'best', 'why'],
        additionalProperties: false,
      },
    },
    frames: {
      type: 'array',
      description: 'Exactly one entry per frame sent, in the order sent.',
      items: {
        type: 'object',
        properties: {
          frame: { type: 'string', description: 'The label given, e.g. "F07".' },
          category: { type: 'string', enum: CATEGORIES },
          priority: { type: 'string', enum: PRIORITIES },
          cause: { type: 'string', enum: CAUSES },
          assessment: { type: 'string' },
          edit: { type: 'string' },
          adjust: {
            ...ADJUST_SCHEMA,
            description:
              'Only what this frame needs beyond the baseline and its group. Never repeat a ' +
              'baseline or group move here. Usually empty.',
          },
          curve: { type: 'string', description: '"" unless a tone curve is clearly justified.' },
          hsl: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                color: { type: 'string', enum: HSL_COLORS },
                hue: { type: 'number' },
                saturation: { type: 'number' },
                luminance: { type: 'number' },
              },
              required: ['color', 'hue', 'saturation', 'luminance'],
              additionalProperties: false,
            },
          },
          crop: { type: 'string', description: '"" unless a crop clearly improves the picture.' },
          straighten: { type: 'number', description: 'Degrees; 0 unless the tilt is accidental.' },
          defects: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: DEFECT_KINDS },
                where: { type: 'string' },
                confidence: { type: 'string', enum: CONFIDENCES },
              },
              required: ['kind', 'where', 'confidence'],
              additionalProperties: false,
            },
          },
        },
        required: [
          'frame',
          'category',
          'priority',
          'cause',
          'assessment',
          'edit',
          'adjust',
          'curve',
          'hsl',
          'crop',
          'straighten',
          'defects',
        ],
        additionalProperties: false,
      },
    },
  },
  required: [
    'summary',
    'monochrome',
    'keep',
    'scanIssues',
    'baseline',
    'baselineWhy',
    'groups',
    'similar',
    'frames',
  ],
  additionalProperties: false,
} as const;

export class InvalidAnalysis extends Error {}

function fail(path: string, expected: string): never {
  throw new InvalidAnalysis(`${path}: expected ${expected}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'an object');
  return value as Record<string, unknown>;
}

/** A string, trimmed and capped: model text is rendered, and a runaway one shouldn't be. */
function text(value: unknown, path: string, max = 600): string {
  if (typeof value !== 'string') fail(path, 'a string');
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'an array');
  return value;
}

/** Enum match ignoring case and surrounding space (5.5 models can drift on case). */
function oneOf<T extends string>(value: unknown, options: readonly T[], path: string): T {
  const normalised =
    typeof value === 'string'
      ? value
          .trim()
          .toLowerCase()
          .replace(/[\s-]+/g, '_')
      : value;
  if (!options.includes(normalised as T)) fail(path, options.join(' | '));
  return normalised as T;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function number(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a number');
  return value;
}

/** Rounds to what a Lightroom slider shows: hundredths of a stop, whole numbers elsewhere. */
function sliderValue(name: SliderName, value: number): number {
  const [, min, max] = SLIDERS.find(([n]) => n === name)!;
  const rounded = name === 'exposure' ? Math.round(value * 100) / 100 : Math.round(value);
  return clamp(rounded, min, max);
}

function adjustments(value: unknown, path: string, monochrome: boolean): Adjustments {
  const result: Partial<Record<SliderName, number>> = {};
  list(value, path).forEach((entry, i) => {
    const item = record(entry, `${path}[${String(i)}]`);
    const slider = oneOf(item['slider'], SLIDER_NAMES, `${path}[${String(i)}].slider`);
    const moved = sliderValue(slider, number(item['value'], `${path}[${String(i)}].value`));
    if (moved === 0 || result[slider] !== undefined) return; // first mention wins
    if (monochrome && COLOUR_SLIDERS.includes(slider)) return;
    result[slider] = moved;
  });
  return result;
}

/**
 * Checks one answer against the labels sent, in order. Throws
 * InvalidAnalysis naming the first problem; a model answer that fails here
 * is retried like any other failed call.
 */
export function validateRollAnalysis(value: unknown, labels: readonly string[]): RollAnalysis {
  const root = record(value, 'analysis');
  const sent = new Set(labels);
  const monochrome = root['monochrome'] === true;
  const warnings: string[] = [];

  const seen = new Set<string>();
  const frames = list(root['frames'], 'frames').map((entry, index): FrameAnalysis => {
    const path = `frames[${String(index)}]`;
    const raw = record(entry, path);
    const frame = text(raw['frame'], `${path}.frame`).toUpperCase();
    if (!sent.has(frame)) fail(`${path}.frame`, `one of the labels sent, not "${frame}"`);
    if (seen.has(frame)) fail(`${path}.frame`, `a label not already answered ("${frame}")`);
    seen.add(frame);
    const straighten =
      Math.round(clamp(number(raw['straighten'], `${path}.straighten`), -45, 45) * 10) / 10;
    return {
      frame,
      category: oneOf(raw['category'], CATEGORIES, `${path}.category`),
      priority: oneOf(raw['priority'], PRIORITIES, `${path}.priority`),
      cause: oneOf(raw['cause'], CAUSES, `${path}.cause`),
      assessment: text(raw['assessment'], `${path}.assessment`),
      edit: text(raw['edit'], `${path}.edit`),
      adjust: adjustments(raw['adjust'], `${path}.adjust`, monochrome),
      curve: text(raw['curve'], `${path}.curve`),
      hsl: monochrome
        ? []
        : list(raw['hsl'], `${path}.hsl`)
            .map((item, i) => {
              const hslPath = `${path}.hsl[${String(i)}]`;
              const h = record(item, hslPath);
              return {
                color: oneOf(h['color'], HSL_COLORS, `${hslPath}.color`),
                hue: Math.round(clamp(number(h['hue'], `${hslPath}.hue`), -100, 100)),
                saturation: Math.round(
                  clamp(number(h['saturation'], `${hslPath}.saturation`), -100, 100),
                ),
                luminance: Math.round(
                  clamp(number(h['luminance'], `${hslPath}.luminance`), -100, 100),
                ),
              };
            })
            .filter((h) => h.hue !== 0 || h.saturation !== 0 || h.luminance !== 0),
      crop: text(raw['crop'], `${path}.crop`),
      straighten: straighten === 0 ? 0 : straighten,
      defects: list(raw['defects'], `${path}.defects`).map((item, i) => {
        const defectPath = `${path}.defects[${String(i)}]`;
        const d = record(item, defectPath);
        return {
          kind: oneOf(d['kind'], DEFECT_KINDS, `${defectPath}.kind`),
          where: text(d['where'], `${defectPath}.where`, 200),
          confidence: oneOf(d['confidence'], CONFIDENCES, `${defectPath}.confidence`),
        };
      }),
    };
  });
  const missing = labels.filter((label) => !seen.has(label));
  if (missing.length > 0)
    fail('frames', `an answer for every frame; missing ${missing.join(', ')}`);

  const baseline = adjustments(root['baseline'], 'baseline', monochrome);

  // A frame is in at most one group: the first that names it. Later
  // mentions are dropped, so a Total can never add two group moves.
  const grouped = new Set<string>();
  const groups = list(root['groups'], 'groups')
    .map((item, i): SyncGroup => {
      const path = `groups[${String(i)}]`;
      const group = record(item, path);
      const members = list(group['frames'], `${path}.frames`)
        .map((label, j) => text(label, `${path}.frames[${String(j)}]`).toUpperCase())
        .filter((label) => sent.has(label) && !grouped.has(label));
      members.forEach((label) => grouped.add(label));
      return {
        name: text(group['name'], `${path}.name`, 80),
        frames: [...new Set(members)],
        adjust: adjustments(group['adjust'], `${path}.adjust`, monochrome),
        why: text(group['why'], `${path}.why`),
      };
    })
    .filter((group) => group.frames.length > 0);

  const similar = list(root['similar'], 'similar')
    .map((item, i): SimilarSet => {
      const path = `similar[${String(i)}]`;
      const set = record(item, path);
      const members = [
        ...new Set(
          list(set['frames'], `${path}.frames`)
            .map((label, j) => text(label, `${path}.frames[${String(j)}]`).toUpperCase())
            .filter((label) => sent.has(label)),
        ),
      ];
      const best = text(set['best'], `${path}.best`).toUpperCase();
      return {
        frames: members,
        best: members.includes(best) ? best : (members[0] ?? ''),
        why: text(set['why'], `${path}.why`),
      };
    })
    .filter((set) => set.frames.length >= 2);

  // Double-correction check: a frame move equal to a move its baseline or
  // group already makes is most likely the same correction written twice.
  const groupOf = new Map<string, SyncGroup>();
  groups.forEach((group) => group.frames.forEach((label) => groupOf.set(label, group)));
  for (const frame of frames) {
    for (const [slider, value] of Object.entries(frame.adjust) as [SliderName, number][]) {
      const inherited = [baseline[slider], groupOf.get(frame.frame)?.adjust[slider]];
      if (inherited.includes(value)) {
        warnings.push(
          `${frame.frame} repeats an inherited ${slider} move (${String(value)}); its Total may double it.`,
        );
      }
    }
  }

  return {
    summary: text(root['summary'], 'summary'),
    monochrome,
    keep: text(root['keep'], 'keep'),
    scanIssues: list(root['scanIssues'], 'scanIssues').map((item, i) =>
      text(item, `scanIssues[${String(i)}]`, 300),
    ),
    baseline,
    baselineWhy: text(root['baselineWhy'], 'baselineWhy'),
    groups,
    similar,
    // In the order sent, whatever order they came back in.
    frames: labels.map((label) => frames.find((frame) => frame.frame === label)!),
    warnings,
  };
}

/**
 * A stored result, whatever version wrote it, in the current shape. Old
 * analyses are kept as they were (they're history) and read through this.
 */
export function readStoredResult(version: number, value: unknown): RollAnalysis {
  if (version >= 2) return value as RollAnalysis;
  // Version 1: nullable slider records, three prose fields per frame.
  type Moves = Record<string, number | null> | undefined;
  interface V1 {
    summary?: string;
    filmCharacter?: string;
    commonIssues?: string[];
    baseline?: Moves;
    baselineRationale?: string;
    syncGroups?: { name: string; frames: string[]; adjustments?: Moves; rationale: string }[];
    frames?: {
      frame: string;
      category: Category;
      priority: Priority;
      aesthetic?: string;
      technical?: string;
      explanation?: string;
      adjustments?: Moves;
      toneCurve?: string | null;
      hsl?: HslAdjustment[];
      crop?: string | null;
      straighten?: number | null;
      defects?: { kind: Defect['kind']; description: string; confidence: Defect['confidence'] }[];
    }[];
  }
  const v1 = value as V1;
  const moves = (record: Moves): Adjustments =>
    Object.fromEntries(
      Object.entries(record ?? {}).filter(([, v]) => typeof v === 'number' && v !== 0),
    );
  return {
    summary: v1.summary ?? '',
    monochrome: false,
    keep: v1.filmCharacter ?? '',
    scanIssues: v1.commonIssues ?? [],
    baseline: moves(v1.baseline),
    baselineWhy: v1.baselineRationale ?? '',
    groups: (v1.syncGroups ?? []).map((g) => ({
      name: g.name,
      frames: g.frames,
      adjust: moves(g.adjustments),
      why: g.rationale,
    })),
    similar: [],
    frames: (v1.frames ?? []).map((f) => ({
      frame: f.frame,
      category: f.category,
      priority: f.priority,
      cause: 'none',
      assessment: [f.aesthetic, f.technical].filter(Boolean).join(' '),
      edit: f.explanation ?? '',
      adjust: moves(f.adjustments),
      curve: f.toneCurve ?? '',
      hsl: f.hsl ?? [],
      crop: f.crop ?? '',
      straighten: f.straighten ?? 0,
      defects: (f.defects ?? []).map((d) => ({
        kind: d.kind,
        where: d.description,
        confidence: d.confidence,
      })),
    })),
    warnings: [],
  };
}

/** baseline + group + frame, per slider, clamped: what to type for the frame alone. */
export function totalAdjustments(parts: readonly (Adjustments | undefined)[]): Adjustments {
  const total: Partial<Record<SliderName, number>> = {};
  for (const name of SLIDER_NAMES) {
    let sum = 0;
    let moved = false;
    for (const part of parts) {
      const v = part?.[name];
      if (v !== undefined) {
        sum += v;
        moved = true;
      }
    }
    if (moved) {
      const value = sliderValue(name, sum);
      if (value !== 0) total[name] = value;
    }
  }
  return total;
}

/** "F01".."F42": short labels the model can repeat back without mangling a hash. */
export function frameLabel(index: number): string {
  return `F${String(index + 1).padStart(2, '0')}`;
}
