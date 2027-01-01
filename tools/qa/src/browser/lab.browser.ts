/**
 * The Film Lab's ranked contact sheet and frame review, in a real browser,
 * on a server of its own with an invented roll and a scripted answer:
 * never private/lab, and never a paid call.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import type { Page } from 'playwright-core';

import { Lab } from '../../../serve/src/lab/lab.ts';
import type { AnalysisProvider, RankRequest } from '../../../serve/src/lab/provider.ts';
import { createPrivateSiteServer } from '../../../serve/src/server.ts';
import { createSessionToken } from '../../../serve/src/session.ts';
import { browserTest, PHONE } from './harness.ts';

const SECRET = 'lab-browser-secret';
const COUNT = 12;
const label = (i: number): string => `F${String(i + 1).padStart(2, '0')}`;
const id = (i: number): string => String(i + 1).padStart(16, 'a');
const servers: Server[] = [];
const labs: Lab[] = [];

/** F12 is the best, F01 the weakest; editing would bring F03 level with F11. */
async function open(page: Page): Promise<{ origin: string; asked: RankRequest[]; lab: Lab }> {
  const dir = mkdtempSync(join(tmpdir(), 'lab-'));
  for (const sub of ['generated/albums', 'albums/b1', 'lab']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  writeFileSync(join(dir, 'lab', 'config.yaml'), 'concurrency: 1\n');
  writeFileSync(join(dir, 'lab', 'instructions.md'), 'Keep the grain.\n');
  const photos = Array.from({ length: COUNT }, (_, i) => ({
    file: `${String(i + 1).padStart(3, '0')}.tif`,
    roll: '.',
    sourceId: id(i),
    width: 3000,
    height: 2000,
    variants: [
      { format: 'avif', width: 320, height: 213, key: `p/${id(i)}/320-a.avif`, bytes: 1 },
      { format: 'jpeg', width: 1200, height: 800, key: `p/${id(i)}/1200-a.jpg`, bytes: 1 },
    ],
  }));
  writeFileSync(
    join(dir, 'generated', 'albums', 'b1.json'),
    JSON.stringify({
      schemaVersion: 2,
      slug: 'b1',
      rolls: [{ id: '.', photoCount: COUNT }],
      photos,
    }),
  );
  const asked: RankRequest[] = [];
  const provider: AnalysisProvider = {
    name: 'scripted',
    analyze: () => Promise.reject(new Error('not in this test')),
    suggest: () => Promise.reject(new Error('not in this test')),
    rank: (request) => {
      asked.push(request);
      return Promise.resolve({
        model: request.model,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        json: {
          groups: photos.map((_, i) => ({ frames: [label(COUNT - 1 - i)], why: 'A clear place.' })),
          lifts: [
            {
              frame: 'F03',
              level: 'F11',
              holding: 'A green cast.',
              edit: 'Tint up.',
              why: 'The wall glows.',
              inherent: 'The timing.',
            },
          ],
          taste: [],
        },
      });
    },
  };
  const lab = new Lab({
    root: dir,
    dataDir: join(dir, 'private', 'lab'),
    worker: true,
    provider,
    log: () => {},
  });
  lab.store.saveAnalysis({
    rollKey: 'b1/.',
    inputHash: 'x',
    baseHash: 'x',
    profileVersion: null,
    analysisVersion: 2,
    model: 'scripted',
    frames: photos.map((p, i) => ({ label: label(i), sourceId: p.sourceId })),
    costUsd: 0,
    result: {
      summary: 'An invented roll.',
      monochrome: false,
      keep: 'Warmth.',
      scanIssues: [],
      baseline: {},
      baselineWhy: '',
      groups: [],
      similar: [],
      warnings: [],
      frames: photos.map((_, i) => ({
        frame: label(i),
        category: i === 2 ? ('individual_edit' as const) : ('keep_as_scanned' as const),
        priority: 'low' as const,
        cause: i === 2 ? ('scan' as const) : ('none' as const),
        assessment: 'A wall.',
        edit: 'Keep.',
        adjust: i === 2 ? { tint: 8 } : {},
        curve: '',
        hsl: [],
        crop: '',
        straighten: 0,
        defects: [],
      })),
    },
  });
  const server = createPrivateSiteServer({
    distDir: dir,
    notesPath: join(dir, 'notes.yaml'),
    privatePhotosDir: dir,
    password: 'x',
    sessionSecret: SECRET,
    derivativesDir: dir,
    generatedAlbumsDir: dir,
    siteOrigin: 'https://example.test',
    statusDir: dir,
    infraServicesPath: join(dir, 'services.json'),
    whois: () => Promise.resolve(null),
    chats: [],
    lab,
  });
  servers.push(server);
  labs.push(lab);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  await page.context().addCookies([
    {
      name: 'private_session',
      value: encodeURIComponent(createSessionToken(SECRET)),
      url: origin,
    },
  ]);
  // Neither the site's font nor the invented roll's images exist here.
  await page.route('**/fonts/**', (route) =>
    route.fulfill({ contentType: 'font/woff2', body: '' }),
  );
  await page.route('**/p/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>',
    }),
  );
  return { origin, asked, lab };
}

after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const lab of labs) {
    lab.shutdown();
    lab.store.close();
  }
});

browserTest(
  'a roll is ranked once, sorted from the keyboard, and paged in that order',
  async ({ page }) => {
    const { origin, asked, lab } = await open(page);
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto(`${origin}/private/lab/#/roll/b1%2F.`);
    const files = () => page.locator('.lab-sheet .lab-file').allTextContents();
    await page.getByRole('button', { name: /^Rank this roll/ }).click();
    await page.locator('[data-filter="order"]').waitFor({ timeout: 15_000 });
    assert.equal(asked.length, 1);
    assert.equal((await files())[0], '001.tif', 'frame order is the default');

    const pressed = async (key: string, first: string) => {
      await page.keyboard.press(key);
      await page.waitForFunction(
        (name) => document.querySelector('.lab-sheet .lab-file')?.textContent === name,
        first,
      );
    };
    await pressed('2', '012.tif');
    await pressed('4', '003.tif');
    assert.equal(await page.locator('.lab-sheet-break').count(), 1);
    await pressed('3', '012.tif');
    assert.deepEqual((await files()).slice(0, 3).sort(), ['003.tif', '011.tif', '012.tif']);

    // A frame: its places, why an edit would lift it, and arrows in the sheet's order.
    await page.locator(`[data-frame="${id(2)}"] a`).click();
    await page.getByText('As scanned: 10/12 · Potential: Top 3').waitFor();
    await page.getByText('Editing won’t change: The timing.').waitFor();
    await page.keyboard.press(']');
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLSelectElement>('[data-override="scannedRank"]')?.value ===
        'lower',
    );
    assert.equal(lab.store.review(id(2))?.scannedRank, 'lower');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Rank again/ }).waitFor();
    assert.equal(asked.length, 1, 'sorting, paging and feedback never call the API');
  },
);

browserTest(
  'phone: the ranked sheet and a frame fit the screen',
  async ({ page }) => {
    const { origin } = await open(page);
    page.on('dialog', (dialog) => void dialog.accept());
    await page.goto(`${origin}/private/lab/#/roll/b1%2F.`);
    await page.getByRole('button', { name: /^Rank this roll/ }).click();
    await page.locator('[data-filter="order"]').selectOption('opportunity');
    await page.locator('.lab-sheet-break').waitFor();
    const fits = () =>
      page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.ok(await fits(), 'the contact sheet scrolls sideways');
    await page.locator('.lab-sheet a').first().click();
    await page.getByText('What editing could change').waitFor();
    assert.ok(await fits(), 'the frame scrolls sideways');
  },
  PHONE,
);
