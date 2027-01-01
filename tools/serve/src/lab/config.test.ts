import assert from 'node:assert/strict';
import { test } from 'node:test';

import { costOf, DEFAULT_CONFIG, imageTokens, parseConfig } from './config.ts';

test('a missing config file gives the defaults and says so', () => {
  const config = parseConfig(null, 'Keep the grain.');
  assert.equal(config.model, DEFAULT_CONFIG.model);
  assert.equal(config.effort, 'high');
  assert.match(config.warnings.join(' '), /missing/);
  assert.equal(config.instructions, 'Keep the grain.');
});

test('reads every setting and falls back, with a warning, on a bad one', () => {
  const config = parseConfig(
    [
      'model: claude-sonnet-5-5',
      'effort: extreme',
      'concurrency: 2',
      'maxAttempts: 0',
      'prices:',
      '  claude-sonnet-5-5: { input: 2, output: 10 }',
    ].join('\n'),
    'x',
  );
  assert.equal(config.model, 'claude-sonnet-5-5');
  assert.equal(config.effort, 'high');
  assert.equal(config.concurrency, 2);
  assert.equal(config.maxAttempts, 3);
  assert.deepEqual(config.prices['claude-sonnet-5-5'], { input: 2, output: 10 });
  assert.match(config.warnings.join(' '), /effort/);
  assert.match(config.warnings.join(' '), /maxAttempts/);
});

test('warns when the chosen model has no price', () => {
  const config = parseConfig('model: claude-haiku-5-5\nprices: {}', 'x');
  assert.match(config.warnings.join(' '), /No price for claude-haiku-5-5/);
});

test('costOf prices input, output and cache tokens', () => {
  const usd = costOf(
    {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    },
    { input: 4, output: 20 },
  );
  assert.equal(usd?.toFixed(2), (4 + 2 + 0.4).toFixed(2));
  assert.equal(
    costOf({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, undefined),
    null,
  );
});

test('imageTokens follows width × height / 750, scaling past 1568px', () => {
  assert.equal(imageTokens(1200, 796), Math.ceil((1200 * 796) / 750));
  assert.equal(imageTokens(3136, 2090), imageTokens(1568, 1045));
});
