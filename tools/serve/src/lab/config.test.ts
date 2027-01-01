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
  assert.deepEqual(config.prices['claude-sonnet-5-5'], {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
  });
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
      cacheWriteTokens: 1_000_000,
    },
    { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  );
  assert.equal(usd?.toFixed(2), (4 + 2 + 0.2 + 5).toFixed(2));
  assert.equal(
    costOf({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, undefined),
    null,
  );
});

test('imageTokens counts 28px patches and scales past 2576px or 4784 tokens', () => {
  assert.equal(imageTokens(1200, 800), 43 * 29);
  assert.equal(imageTokens(1200, 796), 43 * 29);
  assert.ok(imageTokens(8000, 6000) <= 4784);
  assert.ok(imageTokens(2576, 1700) <= 4784);
});

test('limits, profile and backups have defaults and reject bad values', () => {
  const defaults = parseConfig('model: claude-opus-5-5\n', 'brief');
  assert.equal(defaults.limits.perRollUsd, 2);
  assert.equal(defaults.limits.dailyUsd, 15);
  assert.equal(defaults.profile.suggestModel, 'claude-sonnet-5-5');
  assert.equal(defaults.backups.keep, 30);
  assert.equal(defaults.prices['claude-opus-5-5']?.cacheRead, 0.2);
  const custom = parseConfig(
    'limits: { perRollUsd: 1.5, dailyUsd: -3 }\nprofile: { maxTokens: 400 }\nbackups: { keep: 7 }\n',
    'brief',
  );
  assert.equal(custom.limits.perRollUsd, 1.5);
  assert.equal(custom.limits.dailyUsd, 15);
  assert.ok(custom.warnings.some((w) => w.includes('limits.dailyUsd')));
  assert.equal(custom.profile.maxTokens, 400);
  assert.equal(custom.backups.keep, 7);
});
