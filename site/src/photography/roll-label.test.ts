import assert from 'node:assert/strict';
import { test } from 'node:test';

import { rollFields } from './roll-label.ts';

test('rollFields reads the labeled fields of a roll’s notes', () => {
  assert.deepEqual(rollFields('Camera: Nikon F5. Location: San Francisco. Date: December 2026'), {
    camera: 'Nikon F5',
    location: 'San Francisco',
    date: 'December 2026',
  });
});

test('rollFields never returns free text', () => {
  assert.deepEqual(rollFields('My least favorite so far.'), {});
  assert.deepEqual(
    rollFields('GOAT, of course. Location: Paris. Need to try the 800d.').camera,
    undefined,
  );
});
