/**
 * The Letterboxd import and the private watchlist, in a real browser, on
 * their own server with a throwaway database and invented films: never the
 * harness's server and never private/cinema.
 */

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import type { Page } from 'playwright-core';

import { Cinema } from '../../../serve/src/cinema/cinema.ts';
import { readExport } from '../../../serve/src/cinema/export.ts';
import { EMPTY_PUBLICATION } from '../../../serve/src/cinema/library.ts';
import { apply } from '../../../serve/src/cinema/taste-cli.ts';
import { makeZip } from '../../../serve/src/lab/zip-fixture.ts';
import { createPrivateSiteServer } from '../../../serve/src/server.ts';
import { createSessionToken } from '../../../serve/src/session.ts';
import { browserTest, PHONE } from './harness.ts';

const SECRET = 'cinema-browser-secret';
const servers: Server[] = [];
const cinemas: Cinema[] = [];

/** A server of its own for each test, and a page signed in to it. */
async function open(page: Page): Promise<{ origin: string; cinema: Cinema }> {
  const dir = mkdtempSync(join(tmpdir(), 'cinema-browser-'));
  // The upload page's typeface, which a release carries.
  cpSync(join(import.meta.dirname, '../../../../site/public/fonts'), join(dir, 'fonts'), {
    recursive: true,
  });
  const cinema = new Cinema({
    dataDir: join(dir, 'data'),
    backupDir: join(dir, 'backups'),
    filmsDir: dir,
    distDir: dir,
    writable: true,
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
    cinema,
  });
  servers.push(server);
  cinemas.push(cinema);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  await page.context().addCookies([
    {
      name: 'private_session',
      value: encodeURIComponent(createSessionToken(SECRET)),
      url: origin,
    },
  ]);
  return { origin, cinema };
}

const WANTED = ['Alder', 'Birch', 'Cedar', 'Damson', 'Elm', 'Fir'];
function exportZip(extra: Record<string, string[]> = {}): Buffer {
  const head = 'Date,Name,Year,Letterboxd URI';
  const row = (name: string) => `2025-01-01,${name},2001,https://boxd.it/${name}`;
  const files: Record<string, string[]> = {
    'watched.csv': [head, row('Great'), row('Good'), row('Plain')],
    'ratings.csv': [`${head},Rating`, `${row('Great')},5`],
    'likes/films.csv': [head, row('Great'), row('Good')],
    'watchlist.csv': [head, ...WANTED.map(row)],
    'diary.csv': [`${head},Rating,Rewatch,Tags,Watched Date`],
    ...extra,
  };
  return makeZip(
    Object.entries(files).map(([name, lines]) => ({
      name,
      data: Buffer.from([...lines, ''].join('\r\n')),
      deflate: true,
    })),
  );
}

after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const cinema of cinemas) cinema.store.close();
});

browserTest(
  'phone: choosing the export imports it, then it is sorted: five at most are Next, and the order is yours',
  async ({ page }) => {
    const { origin, cinema } = await open(page);
    await page.goto(`${origin}/private/letterboxd`);
    await page
      .locator('[data-export]')
      .setInputFiles({ name: 'letterboxd.zip', mimeType: 'application/zip', buffer: exportZip() });
    await page.locator('[data-result]', { hasText: 'Imported. 1 great, 1 good' }).waitFor();
    assert.ok(cinema.store.current());
    await page.locator('[data-history]', { hasText: 'in use' }).waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
      false,
      'upload page scrolls sideways',
    );

    await page.goto(`${origin}/private/watchlist`);
    const film = (name: string) => page.locator(`[data-uri="https://boxd.it/${name}"]`);
    for (const name of WANTED.slice(0, 5)) {
      await film(name).locator('[data-level="next"]').click();
    }
    const order = () => page.locator('[data-next] .name').allTextContents();
    await page.waitForFunction(() => document.querySelectorAll('[data-next] li').length === 5);
    // A sixth asks which one leaves, and Soon takes it.
    await film('Fir').locator('[data-level="next"]').click();
    await page.locator('[data-full] button', { hasText: 'Alder' }).click();
    await page.waitForFunction(() =>
      document.querySelector('[data-next]')?.textContent?.includes('Fir'),
    );
    assert.equal((await order()).length, 5);
    assert.equal(
      await film('Alder').locator('[data-level="soon"]').getAttribute('aria-pressed'),
      'true',
    );
    const first = (await order())[0];
    await page.getByRole('button', { name: /^Move Birch .*down$/ }).click();
    await page.waitForFunction(
      (was) => document.querySelector('[data-next] .name')?.textContent !== was,
      first,
    );
    await page.reload();
    await page.locator('[data-next] .name').first().waitFor();
    assert.match((await order())[1] ?? '', /Birch/, 'the order was not kept');

    await page.getByRole('searchbox').fill('fir');
    assert.equal(await page.locator('[data-uri]:visible').count(), 1);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
      false,
      'page scrolls sideways',
    );
  },
  // A sixth Next film is refused, which is what opens the question.
  { ...PHONE, allowErrors: ['status of 409'] },
);

browserTest(
  'a file that is not an export is refused in words, and nothing changes',
  async ({ page }) => {
    const { origin, cinema } = await open(page);
    await page.goto(`${origin}/private/letterboxd`);
    await page
      .locator('[data-export]')
      .setInputFiles({ name: 'notes.zip', mimeType: 'application/zip', buffer: Buffer.from('no') });
    await page.locator('[data-error]').waitFor({ state: 'visible' });
    assert.ok(((await page.locator('[data-error]').textContent()) ?? '').length > 10);
    assert.equal(cinema.store.current(), null);
  },
  { allowErrors: ['status of 4'] },
);

browserTest(
  'the analysis reads on a phone, and answers and columns are kept',
  async ({ page }) => {
    const { origin, cinema } = await open(page);
    await page.goto(`${origin}/private/watchlist/taste`);
    await page.getByText('There are no reviews to read yet').waitFor();
    const text = 'Quiet <img src=x onerror=alert(1)> and sure.';
    const { snapshot } = await readExport(
      exportZip({
        'reviews.csv': [
          'Date,Name,Year,Letterboxd URI,Rating,Rewatch,Review,Tags,Watched Date',
          `2025-01-01,Great,2001,https://boxd.it/r1,5,,${text.replace('<', '&lt;')},,2025-01-01`,
        ],
      }),
    );
    const held = { sha256: 'a', filename: 'a.zip', exportedAt: null, snapshot };
    cinema.store.apply(cinema.store.hold(held), EMPTY_PUBLICATION);
    const evidence = { films: ['Great (2001)'], quotes: [{ film: 'Great (2001)', text }] };
    const pick = (title: string, score: number) => ({
      ...evidence,
      title,
      year: 2001,
      tmdbId: null,
      score,
      confidence: 'high',
      risk: 'reliable',
      categories: [title === 'Alder' ? 'affinity' : 'risk'],
      why: 'It is quiet.',
      reservations: 'It is long.',
    });
    const priority = (title: string, column: string) => ({
      title,
      year: 2001,
      column,
      why: 'Short.',
    });
    await apply(
      cinema.store,
      {
        reviews: { 'https://boxd.it/r1': '2sF' },
        summary: ['You like quiet.'],
        findings: [
          {
            ...evidence,
            section: 'values',
            title: 'Quiet',
            text: 'Often.',
            counter: 'Not always.',
            confidence: 'moderate',
            basis: 'said',
          },
        ],
        evaluation: { text: ['Not measured.'] },
        recommendations: [pick('Alder', 90), pick('Birch', 80)],
        priorities: [priority('Alder', 'next'), priority('Birch', 'soon')],
      },
      'full',
      null,
    );
    const fits = async () =>
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
        false,
        'page scrolls sideways',
      );

    await page.reload();
    await page.getByText('Some support, you say so yourself').click();
    await page.getByRole('button', { name: 'Great (2001)' }).first().click();
    await page.locator('dialog .review', { hasText: text }).waitFor();
    assert.equal(await page.locator('#page img').count(), 0, 'a review was read as HTML');
    await page.getByRole('button', { name: 'Close' }).click();
    await fits();

    await page.goto(`${origin}/private/watchlist/recommendations`);
    await page.locator('.filters summary').click();
    await page.getByLabel('Show').selectOption('risk');
    assert.equal(await page.locator('.pick:visible').count(), 1);
    await page.getByLabel('Show').selectOption('');
    const alder = page.locator('[data-film="Alder (2001)"]');
    await alder.locator('summary').click();
    await alder.getByRole('button', { name: 'Interested', exact: true }).click();
    await alder.locator('[data-mark="interested"][aria-pressed="true"]').waitFor();
    await alder.getByRole('textbox').fill('Soon.');
    await alder.getByRole('button', { name: 'Save note' }).click();
    await alder.getByRole('button', { name: 'Saved' }).waitFor();
    await fits();
    await page.goto(`${origin}/private/watchlist/history`);
    await page.getByText('not watched yet · Interested').waitFor();
    await page.getByText('Soon.', { exact: true }).waitFor();

    await page.goto(`${origin}/private/watchlist/priorities`);
    await page.getByRole('button', { name: 'Put all 2 in place' }).click();
    await page.locator('[data-placed]').waitFor();
    assert.equal(cinema.store.locals().get('https://boxd.it/Alder')?.priority, 'next');
    await fits();
  },
  PHONE,
);
