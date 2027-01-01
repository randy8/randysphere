import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  frameLabel,
  InvalidAnalysis,
  readStoredResult,
  ROLL_ANALYSIS_SCHEMA,
  totalAdjustments,
  validateRollAnalysis,
} from './schema.ts';

function frame(label: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    frame: label,
    category: 'batch_correction',
    priority: 'medium',
    cause: 'scan',
    assessment: 'Quiet street at dusk.',
    edit: 'Covered by the baseline.',
    adjust: [],
    curve: '',
    hsl: [],
    crop: '',
    straighten: 0,
    defects: [],
    ...overrides,
  };
}

function answer(
  frames: unknown[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    summary: 'A roll of Paris streets.',
    monochrome: false,
    keep: 'Portra warmth.',
    scanIssues: ['Green cast'],
    baseline: [{ slider: 'tint', value: 8 }],
    baselineWhy: 'Neutralise the scan cast.',
    groups: [
      {
        name: 'Night',
        frames: ['F02', 'F99'],
        adjust: [{ slider: 'exposure', value: 0.3 }],
        why: 'Same light.',
      },
    ],
    similar: [],
    frames,
    ...overrides,
  };
}

test('frameLabel pads to two digits', () => {
  assert.equal(frameLabel(0), 'F01');
  assert.equal(frameLabel(41), 'F42');
});

test('the schema has no union types (5.5 models cap them) and no numeric bounds', () => {
  const text = JSON.stringify(ROLL_ANALYSIS_SCHEMA);
  assert.doesNotMatch(text, /anyOf|oneOf|"null"|minimum|maximum/);
});

test('returns frames in the order sent, whatever order they came back in', () => {
  const result = validateRollAnalysis(answer([frame('F02'), frame('F01')]), ['F01', 'F02']);
  assert.deepEqual(
    result.frames.map((f) => f.frame),
    ['F01', 'F02'],
  );
});

test('clamps sliders to Lightroom ranges for rendered files, rounds, and drops zeros', () => {
  const result = validateRollAnalysis(
    answer([
      frame('F01', {
        adjust: [
          { slider: 'exposure', value: 7.456 },
          { slider: 'contrast', value: -140.4 },
          { slider: 'shadows', value: 0 },
          { slider: 'whites', value: 12.6 },
          { slider: 'whites', value: 40 },
        ],
        straighten: 0.04,
        hsl: [
          { color: 'green', hue: 250, saturation: -12.2, luminance: 0 },
          { color: 'blue', hue: 0, saturation: 0, luminance: 0 },
        ],
      }),
    ]),
    ['F01'],
  );
  const f = result.frames[0]!;
  assert.deepEqual(f.adjust, { exposure: 5, contrast: -100, whites: 13 });
  assert.equal(f.straighten, 0);
  assert.deepEqual(f.hsl, [{ color: 'green', hue: 100, saturation: -12, luminance: 0 }]);
  assert.deepEqual(result.baseline, { tint: 8 });
});

test('matches enums case-insensitively (5.5 models can drift)', () => {
  const result = validateRollAnalysis(
    answer([frame('f01', { category: 'Keep As Scanned', priority: 'HIGH' })]),
    ['F01'],
  );
  assert.equal(result.frames[0]!.category, 'keep_as_scanned');
  assert.equal(result.frames[0]!.priority, 'high');
});

test('a frame is in at most one sync group, and unknown labels are dropped', () => {
  const result = validateRollAnalysis(
    answer([frame('F01'), frame('F02')], {
      groups: [
        { name: 'A', frames: ['F02', 'F99'], adjust: [], why: '' },
        { name: 'B', frames: ['F02', 'F01'], adjust: [], why: '' },
      ],
    }),
    ['F01', 'F02'],
  );
  assert.deepEqual(
    result.groups.map((g) => g.frames),
    [['F02'], ['F01']],
  );
});

test('black-and-white rolls lose colour moves', () => {
  const result = validateRollAnalysis(
    answer(
      [
        frame('F01', {
          adjust: [
            { slider: 'temp', value: 10 },
            { slider: 'contrast', value: 15 },
          ],
          hsl: [{ color: 'red', hue: 5, saturation: 5, luminance: 5 }],
        }),
      ],
      { monochrome: true, baseline: [{ slider: 'saturation', value: -20 }], groups: [] },
    ),
    ['F01'],
  );
  assert.deepEqual(result.frames[0]!.adjust, { contrast: 15 });
  assert.deepEqual(result.frames[0]!.hsl, []);
  assert.deepEqual(result.baseline, {});
});

test('a frame repeating an inherited move is flagged as a likely double correction', () => {
  const result = validateRollAnalysis(
    answer([frame('F01'), frame('F02', { adjust: [{ slider: 'exposure', value: 0.3 }] })]),
    ['F01', 'F02'],
  );
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0]!, /F02 repeats an inherited exposure/);
});

test('similar sets keep only sent labels, and a best outside the set falls back', () => {
  const result = validateRollAnalysis(
    answer([frame('F01'), frame('F02'), frame('F03')], {
      similar: [
        { frames: ['F01', 'F02', 'F09'], best: 'F09', why: 'Same moment.' },
        { frames: ['F03'], best: 'F03', why: '' },
      ],
    }),
    ['F01', 'F02', 'F03'],
  );
  assert.deepEqual(result.similar, [{ frames: ['F01', 'F02'], best: 'F01', why: 'Same moment.' }]);
});

test('totals add the layers once each and clamp', () => {
  assert.deepEqual(
    totalAdjustments([
      { exposure: 0.3, tint: 8 },
      { exposure: 0.2 },
      { exposure: -0.5, contrast: 10 },
    ]),
    { tint: 8, contrast: 10 },
  );
  assert.deepEqual(totalAdjustments([{ exposure: 4 }, { exposure: 3 }, undefined]), {
    exposure: 5,
  });
});

test('rejects an answer missing a frame', () => {
  assert.throws(
    () => validateRollAnalysis(answer([frame('F01')]), ['F01', 'F02']),
    (error: unknown) => error instanceof InvalidAnalysis && /missing F02/.test(error.message),
  );
});

test('rejects unknown and repeated labels', () => {
  assert.throws(() => validateRollAnalysis(answer([frame('F03')]), ['F01']), InvalidAnalysis);
  assert.throws(
    () => validateRollAnalysis(answer([frame('F01'), frame('F01')]), ['F01']),
    InvalidAnalysis,
  );
});

test('rejects a category outside the enum', () => {
  assert.throws(
    () => validateRollAnalysis(answer([frame('F01', { category: 'masterpiece' })]), ['F01']),
    /category/,
  );
});

test('version-1 analyses are read into the current shape, not rewritten', () => {
  const v1 = {
    summary: 'Old.',
    filmCharacter: 'Warm.',
    commonIssues: ['Cast'],
    baseline: { tint: 5, exposure: null },
    baselineRationale: 'Cast.',
    syncGroups: [{ name: 'G', frames: ['F01'], adjustments: { exposure: 0.2 }, rationale: 'r' }],
    frames: [
      {
        frame: 'F01',
        aesthetic: 'Nice.',
        technical: 'Fine.',
        category: 'standout',
        priority: 'high',
        adjustments: { contrast: 10, clarity: null },
        toneCurve: null,
        hsl: [],
        crop: null,
        straighten: null,
        defects: [{ kind: 'dust', description: 'sky', confidence: 'low' }],
        explanation: 'Lift it.',
      },
    ],
  };
  const read = readStoredResult(1, v1);
  assert.deepEqual(read.baseline, { tint: 5 });
  assert.deepEqual(read.groups[0]?.adjust, { exposure: 0.2 });
  assert.equal(read.frames[0]?.assessment, 'Nice. Fine.');
  assert.deepEqual(read.frames[0]?.adjust, { contrast: 10 });
  assert.equal(read.frames[0]?.defects[0]?.where, 'sky');
});
