/**
 * The shape of a roll analysis: the JSON schema sent as the request's
 * structured-output format, and a validator run on every answer anyway.
 * Structured outputs guarantee the shape, but not what the schema can't
 * say (the API ignores numeric ranges), and not that every frame sent
 * came back exactly once. The validator checks both and clamps sliders
 * into Lightroom's ranges.
 *
 * Bump ANALYSIS_VERSION whenever this schema or the prompt (claude.ts)
 * changes meaning: every stored analysis becomes stale, and nothing is
 * re-run until the owner asks.
 */
export const ANALYSIS_VERSION = 1;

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
  'color_cast',
  'banding',
  'newton_rings',
  'clipping',
  'focus',
  'other',
] as const;

export const CONFIDENCES = ['low', 'medium', 'high'] as const;

/**
 * Lightroom Classic's Basic and Presence sliders, in panel order, with the
 * range each takes on a scanned TIFF/JPEG (Temp and Tint are relative
 * there, -100..100, not Kelvin). null means "leave it alone".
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
export type Adjustments = Readonly<Record<SliderName, number | null>>;

export interface HslAdjustment {
  readonly color: (typeof HSL_COLORS)[number];
  readonly hue: number;
  readonly saturation: number;
  readonly luminance: number;
}

export interface Defect {
  readonly kind: (typeof DEFECT_KINDS)[number];
  readonly description: string;
  readonly confidence: (typeof CONFIDENCES)[number];
}

export interface FrameAnalysis {
  /** The frame's label in the request ("F07"), mapped to `sourceId` after validation. */
  readonly frame: string;
  readonly aesthetic: string;
  readonly technical: string;
  readonly category: Category;
  readonly priority: Priority;
  readonly adjustments: Adjustments;
  readonly toneCurve: string | null;
  readonly hsl: readonly HslAdjustment[];
  readonly crop: string | null;
  readonly straighten: number | null;
  readonly defects: readonly Defect[];
  readonly explanation: string;
}

export interface SyncGroup {
  readonly name: string;
  readonly frames: readonly string[];
  readonly adjustments: Adjustments;
  readonly rationale: string;
}

export interface RollAnalysis {
  readonly summary: string;
  readonly filmCharacter: string;
  readonly commonIssues: readonly string[];
  readonly baseline: Adjustments;
  readonly baselineRationale: string;
  readonly syncGroups: readonly SyncGroup[];
  readonly frames: readonly FrameAnalysis[];
}

const NULLABLE_NUMBER = { anyOf: [{ type: 'number' }, { type: 'null' }] } as const;
const NULLABLE_STRING = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;

const ADJUSTMENTS_SCHEMA = {
  type: 'object',
  description:
    'Lightroom Basic/Presence slider starting points. null = leave the slider at 0. ' +
    'Temp and Tint are relative (-100..100) on scans; Exposure is in stops (-5..5); ' +
    'every other slider -100..100.',
  properties: Object.fromEntries(SLIDERS.map(([name]) => [name, NULLABLE_NUMBER])),
  required: SLIDERS.map(([name]) => name),
  additionalProperties: false,
} as const;

export const ROLL_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'The roll as a whole: subjects, light, consistency of the scans. 2–4 sentences.',
    },
    filmCharacter: {
      type: 'string',
      description:
        "What is the stock's intended rendering (colour, contrast, grain) and should be kept.",
    },
    commonIssues: {
      type: 'array',
      items: { type: 'string' },
      description: 'Problems shared by many frames: scan casts, exposure drift. May be empty.',
    },
    baseline: ADJUSTMENTS_SCHEMA,
    baselineRationale: { type: 'string' },
    syncGroups: {
      type: 'array',
      description:
        'Frames that share a scene or problem and should get the same edit, synced in Lightroom.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          frames: { type: 'array', items: { type: 'string' } },
          adjustments: ADJUSTMENTS_SCHEMA,
          rationale: { type: 'string' },
        },
        required: ['name', 'frames', 'adjustments', 'rationale'],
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
          aesthetic: { type: 'string' },
          technical: { type: 'string' },
          category: { type: 'string', enum: CATEGORIES },
          priority: { type: 'string', enum: PRIORITIES },
          adjustments: {
            ...ADJUSTMENTS_SCHEMA,
            description:
              'This frame on top of the roll baseline (and its sync group, if any): only the ' +
              'extra moves it needs. All null when the baseline is enough.',
          },
          toneCurve: NULLABLE_STRING,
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
          crop: NULLABLE_STRING,
          straighten: NULLABLE_NUMBER,
          defects: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: DEFECT_KINDS },
                description: { type: 'string' },
                confidence: { type: 'string', enum: CONFIDENCES },
              },
              required: ['kind', 'description', 'confidence'],
              additionalProperties: false,
            },
          },
          explanation: { type: 'string' },
        },
        required: [
          'frame',
          'aesthetic',
          'technical',
          'category',
          'priority',
          'adjustments',
          'toneCurve',
          'hsl',
          'crop',
          'straighten',
          'defects',
          'explanation',
        ],
        additionalProperties: false,
      },
    },
  },
  required: [
    'summary',
    'filmCharacter',
    'commonIssues',
    'baseline',
    'baselineRationale',
    'syncGroups',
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

function text(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, 'a string');
  return value.trim();
}

function nullableText(value: unknown, path: string): string | null {
  if (value === null) return null;
  const result = text(value, path);
  return result.length === 0 ? null : result;
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'an array');
  return value;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], path: string): T {
  if (!options.includes(value as T)) fail(path, options.join(' | '));
  return value as T;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Rounds to what a Lightroom slider shows: hundredths of a stop, whole numbers elsewhere. */
function slider(value: unknown, min: number, max: number, path: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a number or null');
  const rounded = max === 5 ? Math.round(value * 100) / 100 : Math.round(value);
  const result = clamp(rounded, min, max);
  return result === 0 ? null : result;
}

function adjustments(value: unknown, path: string): Adjustments {
  const raw = record(value, path);
  return Object.fromEntries(
    SLIDERS.map(([name, min, max]) => [name, slider(raw[name], min, max, `${path}.${name}`)]),
  ) as Adjustments;
}

/**
 * Checks one answer against the labels sent, in order. Throws
 * InvalidAnalysis naming the first problem; a model answer that fails here
 * is retried like any other failed call.
 */
export function validateRollAnalysis(value: unknown, labels: readonly string[]): RollAnalysis {
  const root = record(value, 'analysis');
  const sent = new Set(labels);
  const seen = new Set<string>();
  const frames = list(root['frames'], 'frames').map((entry, index): FrameAnalysis => {
    const path = `frames[${String(index)}]`;
    const raw = record(entry, path);
    const frame = text(raw['frame'], `${path}.frame`);
    if (!sent.has(frame)) fail(`${path}.frame`, `one of the labels sent, not "${frame}"`);
    if (seen.has(frame)) fail(`${path}.frame`, `a label not already answered ("${frame}")`);
    seen.add(frame);
    const straighten = raw['straighten'];
    return {
      frame,
      aesthetic: text(raw['aesthetic'], `${path}.aesthetic`),
      technical: text(raw['technical'], `${path}.technical`),
      category: oneOf(raw['category'], CATEGORIES, `${path}.category`),
      priority: oneOf(raw['priority'], PRIORITIES, `${path}.priority`),
      adjustments: adjustments(raw['adjustments'], `${path}.adjustments`),
      toneCurve: nullableText(raw['toneCurve'], `${path}.toneCurve`),
      hsl: list(raw['hsl'], `${path}.hsl`).map((item, i) => {
        const hslPath = `${path}.hsl[${String(i)}]`;
        const h = record(item, hslPath);
        return {
          color: oneOf(h['color'], HSL_COLORS, `${hslPath}.color`),
          hue: slider(h['hue'], -100, 100, `${hslPath}.hue`) ?? 0,
          saturation: slider(h['saturation'], -100, 100, `${hslPath}.saturation`) ?? 0,
          luminance: slider(h['luminance'], -100, 100, `${hslPath}.luminance`) ?? 0,
        };
      }),
      crop: nullableText(raw['crop'], `${path}.crop`),
      straighten:
        straighten === null
          ? null
          : typeof straighten === 'number' && Number.isFinite(straighten)
            ? Math.round(clamp(straighten, -45, 45) * 10) / 10 || null
            : fail(`${path}.straighten`, 'a number or null'),
      defects: list(raw['defects'], `${path}.defects`).map((item, i) => {
        const defectPath = `${path}.defects[${String(i)}]`;
        const d = record(item, defectPath);
        return {
          kind: oneOf(d['kind'], DEFECT_KINDS, `${defectPath}.kind`),
          description: text(d['description'], `${defectPath}.description`),
          confidence: oneOf(d['confidence'], CONFIDENCES, `${defectPath}.confidence`),
        };
      }),
      explanation: text(raw['explanation'], `${path}.explanation`),
    };
  });
  const missing = labels.filter((label) => !seen.has(label));
  if (missing.length > 0)
    fail('frames', `an answer for every frame; missing ${missing.join(', ')}`);

  return {
    summary: text(root['summary'], 'summary'),
    filmCharacter: text(root['filmCharacter'], 'filmCharacter'),
    commonIssues: list(root['commonIssues'], 'commonIssues').map((item, i) =>
      text(item, `commonIssues[${String(i)}]`),
    ),
    baseline: adjustments(root['baseline'], 'baseline'),
    baselineRationale: text(root['baselineRationale'], 'baselineRationale'),
    syncGroups: list(root['syncGroups'], 'syncGroups').map((item, i) => {
      const path = `syncGroups[${String(i)}]`;
      const group = record(item, path);
      return {
        name: text(group['name'], `${path}.name`),
        // A label that wasn't sent is dropped rather than failing the roll.
        frames: list(group['frames'], `${path}.frames`)
          .map((label, j) => text(label, `${path}.frames[${String(j)}]`))
          .filter((label) => sent.has(label)),
        adjustments: adjustments(group['adjustments'], `${path}.adjustments`),
        rationale: text(group['rationale'], `${path}.rationale`),
      };
    }),
    // In the order sent, whatever order they came back in.
    frames: labels.map((label) => frames.find((frame) => frame.frame === label)!),
  };
}

/** "F01".."F42": short labels the model can repeat back without mangling a hash. */
export function frameLabel(index: number): string {
  return `F${String(index + 1).padStart(2, '0')}`;
}
