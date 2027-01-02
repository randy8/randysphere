import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { TasteStatus } from './cinema/taste.ts';
import { privateBar, PRIVATE_PAGES, renderIndex, SECTIONS, TOOLS, type HubState } from './hub.ts';

const TASTE: TasteStatus = {
  state: 'stale',
  at: Date.UTC(2027, 0, 2, 12),
  mode: 'full',
  total: 1240,
  analyzed: 1237,
  fresh: 2,
  changed: 1,
  removed: 0,
  ratings: 2,
  watchlist: 0,
  feedback: 0,
};
const QUIET: HubState = { lab: null, films: null, notes: 0 };

test('every tool is a link or a command, in a section that exists, under its own name', () => {
  const sections = new Set<string>(SECTIONS.map(([key]) => key));
  for (const tool of TOOLS) {
    assert.ok(sections.has(tool.section), tool.name);
    assert.notEqual(tool.href === undefined, tool.command === undefined, tool.name);
  }
  assert.equal(new Set(TOOLS.map((tool) => tool.name)).size, TOOLS.length);
  for (const [key, title] of SECTIONS) {
    assert.ok(
      TOOLS.some((tool) => tool.section === key),
      `${title} is empty`,
    );
  }
});

// The rail (wide screens) lists every tool; what's before it is the phone's bar.
test('the bar marks one place at most, including for a page under a tool', () => {
  const current = (path: string): string[] =>
    [
      ...(privateBar(path).split('<div class="private-rail">')[0] ?? '').matchAll(
        /aria-current="page">([^<]+)/g,
      ),
    ].map((match) => match[1] ?? '');
  assert.deepEqual(current('/private'), ['Private']);
  assert.deepEqual(current('/private/lab/'), ['Film Lab']);
  assert.deepEqual(current('/private/letterboxd'), ['Films']);
  assert.deepEqual(current('/private/watchlist'), ['Films']);
  for (const page of PRIVATE_PAGES) assert.equal(current(page).length, 1, page);
});

test('the index says what is waiting, and nothing when nothing is', () => {
  assert.doesNotMatch(renderIndex(QUIET), /<strong>|null|undefined/);
  const busy = renderIndex({
    lab: {
      rolls: 30,
      unanalyzed: 1,
      framesOpen: 12,
      standouts: 0,
      uploadsFailed: 0,
      proposal: true,
    },
    films: {
      lastImport: Date.UTC(2027, 0, 2, 12),
      next: 5,
      soon: 2,
      someday: 9,
      unpublished: 3,
      taste: TASTE,
    },
    notes: 1,
  });
  for (const text of ['1 roll not analyzed', '12 frames to decide', '5 next, 2 soon, 9 someday']) {
    assert.match(busy, new RegExp(text));
  }
  assert.match(busy, /Last January 2, 2027/);
  assert.match(busy, /3 reviews to read/);
  assert.match(busy, /1,237 of 1,240 reviews read/);
  assert.match(busy, /3 changes public at the next deploy/);
  assert.doesNotMatch(busy, /failed/);
});
