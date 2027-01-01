import assert from 'node:assert/strict';
import { test } from 'node:test';

import { frameLabel, InvalidAnalysis, SLIDERS, validateRollAnalysis } from './schema.ts';

const none = Object.fromEntries(SLIDERS.map(([name]) => [name, null]));

function frame(label: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    frame: label,
    aesthetic: 'Quiet street.',
    technical: 'Slightly green.',
    category: 'batch_correction',
    priority: 'medium',
    adjustments: none,
    toneCurve: null,
    hsl: [],
    crop: null,
    straighten: null,
    defects: [],
    explanation: 'Covered by the baseline.',
    ...overrides,
  };
}

function answer(
  frames: unknown[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    summary: 'A roll of Paris streets.',
    filmCharacter: 'Portra warmth.',
    commonIssues: ['Green cast'],
    baseline: { ...none, tint: 8 },
    baselineRationale: 'Neutralise the scan cast.',
    syncGroups: [
      { name: 'Night', frames: ['F02', 'F99'], adjustments: none, rationale: 'Same light.' },
    ],
    frames,
    ...overrides,
  };
}

test('frameLabel pads to two digits', () => {
  assert.equal(frameLabel(0), 'F01');
  assert.equal(frameLabel(41), 'F42');
});

test('returns frames in the order sent, whatever order they came back in', () => {
  const result = validateRollAnalysis(answer([frame('F02'), frame('F01')]), ['F01', 'F02']);
  assert.deepEqual(
    result.frames.map((f) => f.frame),
    ['F01', 'F02'],
  );
});

test('clamps sliders to Lightroom ranges, rounds them, and treats 0 as untouched', () => {
  const result = validateRollAnalysis(
    answer([
      frame('F01', {
        adjustments: { ...none, exposure: 7.456, contrast: -140.4, shadows: 0, whites: 12.6 },
        straighten: 0.04,
        hsl: [{ color: 'green', hue: 250, saturation: -12.2, luminance: 0 }],
      }),
    ]),
    ['F01'],
  );
  const f = result.frames[0]!;
  assert.equal(f.adjustments.exposure, 5);
  assert.equal(f.adjustments.contrast, -100);
  assert.equal(f.adjustments.shadows, null);
  assert.equal(f.adjustments.whites, 13);
  assert.equal(f.straighten, null);
  assert.deepEqual(f.hsl, [{ color: 'green', hue: 100, saturation: -12, luminance: 0 }]);
  assert.equal(result.baseline.tint, 8);
});

test('drops sync-group labels that were never sent', () => {
  const result = validateRollAnalysis(answer([frame('F01'), frame('F02')]), ['F01', 'F02']);
  assert.deepEqual(result.syncGroups[0]?.frames, ['F02']);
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
