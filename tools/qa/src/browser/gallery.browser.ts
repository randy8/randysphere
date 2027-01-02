/**
 * The photo grid: geometry at every column count, layout stability, a
 * failed photograph, the tag and film pages, and the main-thread budget
 * that the 2026-10-26 layout loop broke (2.9 s of a throttled phone's main
 * thread, from 251 forced style passes).
 */

import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { gridGeometry, waitForFirstScreen, waitForStill } from './checks.ts';
import { BASE, browserTest, publicPhotos } from './harness.ts';

for (const [width, height, columns] of [
  [390, 844, 2],
  [820, 1180, 3],
  [1440, 900, 4],
  [2560, 1440, 4],
] as const) {
  browserTest(
    `${String(width)}×${String(height)}: ${String(columns)} columns, nothing distorted, overlapping or overflowing`,
    async ({ page }) => {
      await page.goto(`${BASE}/exposures/`);
      await waitForFirstScreen(page);
      const grid = await gridGeometry(page);
      assert.equal(grid.columns, columns);
      assert.deepEqual(grid.distorted, []);
      assert.deepEqual(grid.overlapping, []);
      assert.deepEqual(grid.outside, []);
      assert.equal(grid.pageOverflowsX, false);
    },
    { viewport: { width, height }, seed: 7 },
  );
}

browserTest(
  'loading the page shifts its layout by less than 0.05',
  async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { __cls: number };
      w.__cls = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & {
          value: number;
          hadRecentInput: boolean;
        })[]) {
          if (!entry.hadRecentInput) w.__cls += entry.value;
        }
      }).observe({ type: 'layout-shift', buffered: true });
    });
    await page.goto(`${BASE}/exposures/`);
    await waitForFirstScreen(page);
    await page.evaluate(() => document.fonts.ready);
    const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
    assert.ok(cls < 0.05, `CLS ${cls.toFixed(3)}`);
  },
  { seed: 8 },
);

browserTest(
  'the grid script stays within budget on a 4×-throttled phone',
  async ({ page, context }, t) => {
    if ((process.env['QA_BROWSER'] ?? 'chromium') !== 'chromium')
      return t.skip('CPU throttling needs Chromium');
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const call = 'placeGrid(document.currentScript.previousElementSibling, true);';
    await page.route(`${BASE}/exposures/`, async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      assert.ok(body.includes(call), 'the inline grid call has changed shape; update this test');
      await route.fulfill({
        response,
        body: body.replace(
          call,
          `performance.mark('grid-start');${call}performance.mark('grid-end');`,
        ),
      });
    });
    await page.goto(`${BASE}/exposures/`);
    const ms = await page.evaluate(
      () => performance.measure('grid', 'grid-start', 'grid-end').duration,
    );
    // ~0.95 s on the development machine at 4× (2026-10-26); the broken
    // version took 2.9 s. The margin absorbs machine noise, not a regression.
    assert.ok(ms < 1800, `the grid script held the main thread for ${ms.toFixed(0)} ms`);
  },
  { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, seed: 9 },
);

browserTest(
  'a photograph that fails to load keeps its place; the grid around it is untouched',
  async ({ page }) => {
    await page.goto(`${BASE}/exposures/`);
    const id = await page
      .locator('[data-grid] > [data-photo-id]')
      .first()
      .getAttribute('data-photo-id');
    await page.route(`**/p/${id ?? ''}/**`, (route) => route.abort());
    await page.reload();
    await page.waitForFunction(
      () => {
        const eager = Array.from(
          document.querySelectorAll<HTMLImageElement>('[data-grid] img'),
        ).filter((img) => img.loading === 'eager');
        return eager.length > 0 && eager.every((img) => img.complete);
      },
      null,
      { timeout: 45_000 },
    );
    await waitForStill(page);
    const grid = await gridGeometry(page);
    assert.deepEqual(grid.overlapping, []);
    assert.deepEqual(grid.distorted, []);
  },
  { seed: 10, allowErrors: ['Failed to load resource'] },
);

// Every tag is one roll today, and a roll is a strip; this is the other grid.
browserTest('the full archive is the same grid', async ({ page }) => {
  await page.goto(`${BASE}/exposures/archives/`);
  await waitForFirstScreen(page);
  const grid = await gridGeometry(page);
  assert.ok(grid.tiles > 0, 'empty');
  assert.deepEqual(grid.overlapping, []);
  assert.deepEqual(grid.distorted, []);
});

browserTest(
  'a film-stock page is strips: whole photographs, each roll in frame order',
  async ({ page }) => {
    const film = (await publicPhotos())
      .map((photo) => (photo as unknown as { filmStock: string | null }).filmStock)
      .find((stock) => stock !== null);
    assert.ok(film, 'no photograph has a film stock');
    await page.goto(`${BASE}/exposures/film/${film}/`);
    const strips = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.film-strip'), (strip) =>
        Array.from(strip.querySelectorAll('.film-frame'), (frame) => {
          const image = frame.querySelector('img');
          const box = image?.getBoundingClientRect();
          const natural =
            Number(image?.getAttribute('width')) / Number(image?.getAttribute('height'));
          return {
            number: Number.parseInt(frame.querySelector('.film-number')?.textContent ?? '', 10),
            distorted: !box || Math.abs(box.width / box.height / natural - 1) > 0.01,
          };
        }),
      ),
    );
    assert.ok(strips.length > 0 && strips.every((frames) => frames.length > 0), 'empty');
    for (const frames of strips) {
      assert.ok(
        frames.every((frame) => !frame.distorted),
        'a photograph is distorted',
      );
      const numbers = frames.map((frame) => frame.number);
      assert.deepEqual(
        numbers,
        [...numbers].sort((a, b) => a - b),
      );
    }
  },
);

browserTest(
  'every film-stock option shows exactly that stock’s photographs, under its printed name',
  async ({ page }) => {
    await page.goto(`${BASE}/exposures/`);
    await waitForFirstScreen(page);
    const options = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll<HTMLOptionElement>('[data-film-filter] option'),
        (o) => ({ value: o.value, text: o.text }),
      ),
    );
    assert.equal(options[0]?.text, 'All film stocks');
    const stocks = options.slice(1);
    assert.ok(stocks.length > 0, 'no film stocks offered');
    const inData = await page.evaluate(() =>
      [
        ...new Set(
          Array.from(
            document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]'),
            (f) => f.dataset['filmStock'] ?? '',
          ),
        ),
      ]
        .filter((s) => s !== '')
        .sort(),
    );
    assert.deepEqual(
      stocks.map((o) => o.value).sort(),
      inData,
      'the options are not the stocks the photographs carry',
    );
    for (const { value, text } of stocks) {
      assert.notEqual(text.toLowerCase(), value.toLowerCase(), `${value}: shown as its identifier`);
      await page.selectOption('[data-film-filter]', value);
      const shown = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]'))
          .filter((f) => !f.hidden && f.getBoundingClientRect().height > 0)
          .map((f) => f.dataset['filmStock']),
      );
      const expected = await page.evaluate(
        (v) => document.querySelectorAll(`[data-grid] > [data-film-stock="${v}"]`).length,
        value,
      );
      assert.ok(shown.length > 0, `${text}: nothing shown`);
      assert.ok(
        shown.every((stock) => stock === value),
        `${text}: shows other stocks`,
      );
      assert.equal(shown.length, expected, `${text}: missing some of its photographs`);
    }
    await page.selectOption('[data-film-filter]', '');
  },
);

for (const width of [360, 375, 390, 430]) {
  browserTest(
    `${String(width)}px phone: two columns, the toolbar on one row under the title, nothing orphaned`,
    async ({ page }) => {
      await page.goto(`${BASE}/exposures/`);
      await waitForFirstScreen(page);
      const g = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('.selected-toolbar');
        const tops = Array.from(bar?.children ?? [], (el) => el.getBoundingClientRect())
          // A control's own <script> has no box.
          .filter((box) => box.height > 0)
          .map((box) => Math.round(box.top));
        const nav = Array.from(document.querySelectorAll('.nameplate-list li'), (li) =>
          Math.round(li.getBoundingClientRect().top),
        );
        const title = document.querySelector('h1')?.getBoundingClientRect();
        return {
          rows: new Set(tops).size,
          navRows: new Set(nav).size,
          alignedLeft: Math.abs((bar?.getBoundingClientRect().left ?? 0) - (title?.left ?? -1)) < 1,
          gridTop: document.querySelector('[data-grid]')?.getBoundingClientRect().top ?? 0,
        };
      });
      const grid = await gridGeometry(page);
      assert.equal(grid.columns, 2);
      assert.equal(g.rows, 1, 'the toolbar wrapped');
      assert.equal(g.navRows, 1, 'the navigation wrapped');
      assert.ok(g.alignedLeft, 'the toolbar is not aligned to the title');
      assert.ok(g.gridTop < 260, `photographs start ${String(Math.round(g.gridTop))}px down`);
    },
    {
      viewport: { width, height: 800 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      seed: 11,
    },
  );
}

browserTest(
  'a refresh deals a new arrangement; coming back finds the one you left',
  async ({ page }) => {
    const order = (p: typeof page) =>
      p.evaluate(() =>
        Array.from(
          document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]'),
          (f) => f.dataset['photoId'],
        ).join(','),
      );
    await page.goto(`${BASE}/exposures/`);
    const first = await order(page);
    await page.reload();
    const refreshed = await order(page);
    assert.notEqual(refreshed, first, 'a refresh showed the same arrangement');
    await page.goto(`${BASE}/`);
    await page.goto(`${BASE}/exposures/`);
    assert.equal(await order(page), refreshed, 'following a link back reshuffled the page');
    await page.goto(`${BASE}/`);
    await page.goBack();
    assert.equal(await order(page), refreshed, 'Back reshuffled the page');
  },
);

browserTest('a refresh starts at the top; Back returns to where you were', async ({ page }) => {
  await page.goto(`${BASE}/exposures/`);
  await page.evaluate(() => window.scrollTo(0, 2500));
  await page.waitForFunction(() => window.scrollY >= 2400);
  await page.reload();
  await page.waitForLoadState('load');
  assert.equal(
    await page.evaluate(() => Math.round(window.scrollY)),
    0,
    'a refresh kept the old scroll position',
  );
  await page.evaluate(() => window.scrollTo(0, 1800));
  await page.waitForFunction(() => window.scrollY >= 1700);
  await page.goto(`${BASE}/`);
  await page.goBack();
  await page.waitForFunction(() => window.scrollY > 1000, null, { timeout: 5000 });
});

browserTest('the first screen is never held back: no fade, no stagger', async ({ page }) => {
  await page.goto(`${BASE}/exposures/`, { waitUntil: 'domcontentloaded' });
  const held = await page.evaluate(
    () =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]')).filter(
        (tile) =>
          tile.getBoundingClientRect().top < window.innerHeight &&
          (getComputedStyle(tile).opacity !== '1' || tile.getAnimations().length > 0),
      ).length,
  );
  assert.equal(held, 0);
});

browserTest(
  'every picture on screen ends up fully visible, on every kind of page',
  async ({ page }) => {
    for (const path of ['/', '/exposures/', '/exposures/film/', '/pictures/', '/tunes/']) {
      await page.goto(`${BASE}${path}`);
      await page.waitForFunction(
        () => {
          const seen = Array.from(document.querySelectorAll<HTMLImageElement>('main img')).filter(
            (img) => {
              const box = img.getBoundingClientRect();
              return box.width > 0 && box.top < window.innerHeight && box.left < window.innerWidth;
            },
          );
          const main = seen.filter(
            (img) => img.closest('.home-view > :not(:first-child)') === null,
          );
          return (
            main.length > 0 &&
            main.every((img) => img.complete && getComputedStyle(img).opacity === '1')
          );
        },
        null,
        { timeout: 15_000 },
      );
    }
  },
);

/** The first grid photograph that starts below the fold, and whether it is still waiting to enter. */
const belowFold = (page: Page) =>
  page.evaluate(() => {
    const tile = Array.from(
      document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]'),
    ).find((t) => t.getBoundingClientRect().top > window.innerHeight * 1.5);
    return tile
      ? {
          id: tile.dataset['photoId'] ?? '',
          opacity: getComputedStyle(tile).opacity,
          waiting: tile.classList.contains('is-waiting'),
        }
      : null;
  });

browserTest(
  'photographs enter once, as they come into view — not all at load, never again on the way back',
  async ({ page }) => {
    await page.goto(`${BASE}/exposures/`);
    await waitForFirstScreen(page);
    const before = await belowFold(page);
    assert.ok(before, 'nothing below the fold');
    assert.equal(before.waiting, true, 'a photograph far below the fold entered at load');
    await page.evaluate(
      (id) =>
        document.querySelector(`[data-photo-id="${id}"]`)?.scrollIntoView({ block: 'center' }),
      before.id,
    );
    await page.waitForFunction(
      (id) => !document.querySelector(`[data-photo-id="${id}"]`)?.classList.contains('is-waiting'),
      before.id,
    );
    await waitForStill(page);
    assert.equal(
      await page.evaluate(
        (id) => getComputedStyle(document.querySelector(`[data-photo-id="${id}"]`)!).opacity,
        before.id,
      ),
      '1',
    );
    // Away and back: nothing replays.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.evaluate(
      (id) =>
        document.querySelector(`[data-photo-id="${id}"]`)?.scrollIntoView({ block: 'center' }),
      before.id,
    );
    const replaying = await page.evaluate(
      (id) => document.querySelector(`[data-photo-id="${id}"]`)!.getAnimations().length,
      before.id,
    );
    assert.equal(replaying, 0, 'scrolling back replayed the entrance');
  },
  { seed: 13 },
);

browserTest(
  'no entrance on Back: the page is as it was left',
  async ({ page }) => {
    await page.goto(`${BASE}/exposures/`);
    await waitForFirstScreen(page);
    await page.goto(`${BASE}/`);
    await page.goBack();
    const hidden = await page.evaluate(
      () =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]')).filter(
          (t) => getComputedStyle(t).opacity !== '1',
        ).length,
    );
    assert.equal(hidden, 0);
  },
  { seed: 14 },
);

browserTest(
  'reduced motion: every photograph simply there',
  async ({ page }) => {
    await page.goto(`${BASE}/exposures/`);
    const hidden = await page.evaluate(
      () =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-grid] > [data-photo-id]')).filter(
          (t) => getComputedStyle(t).opacity !== '1',
        ).length,
    );
    assert.equal(hidden, 0);
  },
  { reducedMotion: 'reduce', seed: 15 },
);
