import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';

import { makeZip, type FixtureEntry } from '../lab/zip-fixture.ts';
import { createPrivateSiteServer } from '../server.ts';
import { createSessionToken } from '../session.ts';
import { Cinema } from './cinema.ts';
import { exportedAt } from './export.ts';
import type { Preview, Publication } from './library.ts';
import { publish } from './publish.ts';
import { CinemaStore } from './store.ts';
import { chooseMatch, Tmdb, type Fetch } from './tmdb.ts';

/**
 * Invented films in the real export's layout: CRLF lines, one link per
 * film in every file, and a link per viewing in the diary.
 */
interface Film {
  readonly name: string;
  readonly year?: number | '';
  readonly id: string;
  readonly stars?: string;
  readonly heart?: boolean;
  readonly unwatched?: boolean;
  readonly listed?: string;
  readonly seen?: readonly string[];
  readonly rated?: string;
}
const great = (name: string, id: string, rated = '2024-05-01'): Film => ({
  name,
  id,
  rated,
  stars: '5',
  heart: true,
});
const wanted = (name: string, id: string, listed = '2025-01-01'): Film => ({
  name,
  id,
  listed,
  unwatched: true,
});
const quote = (text: string): string =>
  /[",]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
const link = (id: string): string => `https://boxd.it/${id}`;

function csvFiles(films: readonly Film[]): Record<string, string> {
  const base = (film: Film, date: string, uri = link(film.id)): string =>
    `${date},${quote(film.name)},${String(film.year ?? 2000)},${uri}`;
  const file = (header: string, lines: string[]): string => [header, ...lines, ''].join('\r\n');
  const plain = 'Date,Name,Year,Letterboxd URI';
  const added = '2024-01-01';
  return {
    'watched.csv': file(
      plain,
      films.filter((f) => !f.unwatched).map((f) => base(f, added)),
    ),
    'ratings.csv': file(
      `${plain},Rating`,
      films.filter((f) => f.stars).map((f) => `${base(f, f.rated ?? added)},${f.stars ?? ''}`),
    ),
    'likes/films.csv': file(
      plain,
      films.filter((f) => f.heart).map((f) => base(f, added)),
    ),
    'watchlist.csv': file(
      plain,
      films.filter((f) => f.listed).map((f) => base(f, f.listed ?? '')),
    ),
    'diary.csv': file(
      `${plain},Rating,Rewatch,Tags,Watched Date`,
      films.flatMap((f) =>
        (f.seen ?? []).map(
          (day, i) =>
            `${base(f, day, link(`d${f.id}${String(i)}`))},${f.stars ?? ''},${i > 0 ? 'Yes' : ''},,${day}`,
        ),
      ),
    ),
  };
}
const zipOf = (files: Record<string, string>, extra: readonly FixtureEntry[] = []): Buffer =>
  makeZip([
    ...Object.entries(files).map(([name, text]) => ({
      name,
      data: Buffer.from(text),
      deflate: true,
    })),
    { name: 'deleted/diary.csv', data: Buffer.from('not read') },
    ...extra,
  ]);
const exportOf = (...films: Film[]): Buffer => zipOf(csvFiles(films));

const SECRET = 'cinema-test-secret';
const cookie = `private_session=${encodeURIComponent(createSessionToken(SECRET))}`;
const closers: (() => void)[] = [];
after(() => {
  for (const close of closers) close();
});

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}
interface Previewed {
  readonly id: number;
  readonly same: boolean;
  readonly preview: Preview;
}

/** A server on an empty database, with `onPictures` public before any import. */
async function start(
  onPictures: readonly Film[] = [],
  options: { readonly writable?: boolean; readonly tmdbFetch?: Fetch } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'cinema-'));
  const pictures = onPictures.map((f) => ({
    title: f.name,
    year: 2000,
    uri: link(f.id),
    date: f.rated ?? '2024-01-01',
  }));
  const original = JSON.stringify({ pictures, rewatch: [], next: [], soon: [] });
  writeFileSync(join(root, 'published.json'), original);
  writeFileSync(join(root, 'tmdb.json'), '{}\n');
  const cinema = new Cinema({
    dataDir: join(root, 'data'),
    backupDir: join(root, 'backups'),
    filmsDir: root,
    distDir: join(root, 'dist'),
    writable: options.writable ?? true,
    tmdbToken: options.tmdbFetch ? 'key' : undefined,
    ...(options.tmdbFetch ? { tmdbFetch: options.tmdbFetch } : {}),
  });
  const server = createPrivateSiteServer({
    distDir: root,
    notesPath: join(root, 'notes.yaml'),
    privatePhotosDir: root,
    password: 'x',
    sessionSecret: SECRET,
    derivativesDir: root,
    generatedAlbumsDir: root,
    siteOrigin: 'https://example.test',
    statusDir: root,
    infraServicesPath: join(root, 'services.yaml'),
    whois: () => Promise.resolve(null),
    chats: [],
    cinema,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.close();
    server.closeAllConnections();
    cinema.shutdown();
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const call = async (
    action: string,
    body: Buffer | object,
    headers: Record<string, string> = {},
  ): Promise<Reply> => {
    const zip = Buffer.isBuffer(body);
    const response = await fetch(`${url}/private/cinema/api/${action}`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': zip ? 'application/octet-stream' : 'application/json',
        ...headers,
      },
      body: zip ? new Uint8Array(body) : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const preview = async (zip: Buffer, filename = 'x.zip'): Promise<Previewed> => {
    const reply = await call('preview', zip, { 'x-filename': filename });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body as unknown as Previewed;
  };
  const load = async (...films: Film[]): Promise<Preview> => {
    const previewed = await preview(exportOf(...films));
    const applied = await call('apply', { id: previewed.id, confirmed: true });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    return previewed.preview;
  };
  const published = (): Publication => {
    publish(cinema.store, root);
    return JSON.parse(readFileSync(join(root, 'published.json'), 'utf8')) as Publication;
  };
  const get = (path: string, headers: Record<string, string> = { cookie }): Promise<Response> =>
    fetch(`${url}${path}`, { headers });
  const titles = (films: readonly { title: string }[]): string[] => films.map((f) => f.title);
  return { root, cinema, url, call, preview, load, published, get, titles, original };
}

const EVERY_KIND: readonly Film[] = [
  great('Later', 'g2', '2025-02-02'),
  great('Earlier, "Quoted"', 'g1', '2023-02-02'),
  { name: 'Liked', id: 'good', heart: true, seen: ['2022-03-03', '2021-01-01'] },
  { name: 'Liked undated', id: 'good2', heart: true },
  { name: 'Secretly disliked', id: 'bad', seen: ['2020-01-01'] },
  { name: 'No heart', id: 'odd5', stars: '5' },
  { name: 'Three and a half', id: 'odd3', stars: '3.5', heart: true },
  wanted('Someday film', 'w1'),
];

test('each kind of film goes where it belongs, and only there', async () => {
  const site = await start();
  const preview = await site.load(...EVERY_KIND);
  assert.deepEqual(preview.counts, { watched: 7, great: 2, good: 2, watchlist: 1 });
  assert.equal(preview.unexpected.length, 2);
  const publication = site.published();
  // The export's own order, as before; the page sorts by date.
  assert.deepEqual(site.titles(publication.pictures), ['Later', 'Earlier, "Quoted"']);
  assert.deepEqual(
    publication.rewatch.map((f) => [f.title, f.date]),
    [
      ['Liked', '2021-01-01'],
      ['Liked undated', undefined],
    ],
  );
  const everything = readFileSync(join(site.root, 'published.json'), 'utf8');
  assert.doesNotMatch(everything, /disliked|No heart|Three and a half|Someday film/);
});

test('the films already on Pictures survive the first import; removals need a yes', async () => {
  const [a, b, c] = [great('A', 'a'), great('B', 'b'), great('C', 'c')];
  const site = await start([a, b, c]);
  // B has lost its heart (it stays, flagged); C has lost its stars (it would leave).
  const zip = exportOf(a, { ...b, heart: false }, { ...c, stars: '' });
  const { id, preview } = await site.preview(zip);
  assert.deepEqual(preview.leavingPictures, ['C (2000): to Would Rewatch']);
  assert.deepEqual(preview.leavingPublic, []);
  assert.deepEqual(preview.unexpected, ['B (2000): 5 stars, no heart. Stays on Pictures.']);
  assert.equal(preview.confirm.length, 2);

  const refused = await site.call('apply', { id });
  assert.equal(refused.status, 409);
  assert.equal(site.cinema.store.current(), null);
  assert.equal(readFileSync(join(site.root, 'published.json'), 'utf8'), site.original);

  assert.equal((await site.call('apply', { id, confirmed: true })).status, 200);
  assert.deepEqual(site.titles(site.published().pictures), ['A', 'B']);
  // The owner may still take B off.
  assert.equal((await site.call('keep', { uri: link('b'), keep: false })).status, 200);
  assert.deepEqual(site.titles(site.published().pictures), ['A']);
  // Nobody can put a film on Pictures that isn't five stars.
  assert.equal((await site.call('keep', { uri: link('c'), keep: true })).status, 409);
});

test('a routine import needs no extra yes, and says what is new', async () => {
  const site = await start();
  const a = great('A', 'a');
  await site.load(a, { name: 'B', id: 'b', heart: true }, wanted('W', 'w'), wanted('X', 'x'));
  const { preview } = await site.preview(
    exportOf(a, great('B', 'b'), { name: 'W', id: 'w', heart: true }, wanted('Y', 'y')),
  );
  assert.deepEqual(preview.confirm, []);
  assert.deepEqual(preview.newlyWatched, ['W (2000)']);
  assert.deepEqual(preview.newlyLiked, ['W (2000)']);
  assert.deepEqual(preview.goodToGreat, ['B (2000)']);
  assert.deepEqual(preview.ratingsChanged, ['B (2000): no stars to 5 stars']);
  assert.deepEqual(preview.watchlistAdded, ['Y (2000)']);
  assert.deepEqual([...preview.watchlistRemoved].sort(), ['W (2000): watched', 'X (2000)']);
});

test('the same export twice does nothing; an older one and an emptied watchlist ask first', async () => {
  const site = await start();
  const films = [great('A', 'a'), wanted('W', 'w')];
  const name = (day: string): string => `letterboxd-me-2027-01-${day}-10-00-utc.zip`;
  const first = await site.preview(exportOf(...films), name('05'));
  await site.call('apply', { id: first.id });
  assert.equal((await site.preview(exportOf(...films))).same, true);
  // The same films zipped differently are still the same films.
  assert.equal((await site.preview(zipOf(csvFiles(films), [{ name: 'x.txt' }]))).same, true);
  const older = await site.preview(exportOf(...films, great('B', 'b')), name('04'));
  assert.match(older.preview.confirm.join(), /older/);
  const empty = await site.preview(exportOf(great('A', 'a')), name('06'));
  assert.match(empty.preview.confirm.join(), /watchlist in this export is empty/);
  assert.equal(exportedAt(name('05')), '2027-01-05T10:00:00Z');
  assert.equal(exportedAt('renamed.zip'), null);
});

test('a broken, partial or hostile file is refused and nothing changes', async () => {
  const site = await start();
  const films = [great('A', 'a'), wanted('W', 'w')];
  await site.load(...films);
  const files = csvFiles(films);
  const without = (name: string): Record<string, string> =>
    Object.fromEntries(Object.entries(files).filter(([key]) => key !== name));
  const broken: [string, Buffer, RegExp][] = [
    ['not a zip', Buffer.from('Date,Name,Year'), /Choose the ZIP/],
    ['cut off', exportOf(...films).subarray(0, 400), /cut off|not a ZIP/],
    ['some other zip', makeZip([{ name: 'a.txt' }]), /isn’t a Letterboxd export/],
    ...Object.keys(files).map((name): [string, Buffer, RegExp] => [
      `no ${name}`,
      zipOf(without(name)),
      /missing|isn’t a Letterboxd/,
    ]),
    [
      'a column gone',
      zipOf({ ...files, 'likes/films.csv': 'Date,Content\r\n' }),
      /no Name, Year, Letterboxd URI column/,
    ],
    [
      'half a row',
      zipOf({ ...files, 'watched.csv': `${files['watched.csv'] ?? ''}2024-01-01,Half` }),
      /Row 3 of watched\.csv/,
    ],
    [
      'an open quote',
      zipOf({ ...files, 'watched.csv': `${files['watched.csv'] ?? ''}2024-01-01,"Half` }),
      /cut off/,
    ],
    ['seven stars', exportOf({ ...great('A', 'a'), stars: '7' }), /half to five/],
    ['no ratings', exportOf({ name: 'A', id: 'a', heart: true }), /no ratings in it/],
    ['no hearts', exportOf({ name: 'A', id: 'a', stars: '5' }), /no hearts in it/],
    ['nothing watched', exportOf(wanted('W', 'w')), /no watched films/],
    ['a path outside', zipOf(files, [{ name: '../../evil.csv' }]), /Refused/],
    ['a file twice', zipOf(files, [{ name: 'watched.csv' }]), /twice/],
    ['a huge file', zipOf({ ...files, 'diary.csv': 'x'.repeat(11 * 1024 * 1024) }), /too big/],
  ];
  const before = JSON.stringify(site.cinema.store.snapshot());
  for (const [what, zip, message] of broken) {
    const reply = await site.call('preview', zip);
    assert.ok(reply.status === 422 || reply.status === 413, `${what}: ${String(reply.status)}`);
    assert.match(String(reply.body['error']), message, what);
  }
  const tooLong = await site.call('preview', Buffer.alloc(26 * 1024 * 1024)).catch(() => null);
  assert.ok(tooLong === null || tooLong.status === 413);
  assert.equal(JSON.stringify(site.cinema.store.snapshot()), before);
});

test('an import that fails part way leaves everything as it was', async (t: TestContext) => {
  const site = await start([great('A', 'a')]);
  await site.load(great('A', 'a'), wanted('W', 'w'));
  await site.call('priority', { uri: link('w'), priority: 'next' });
  const { id } = await site.preview(exportOf(great('A', 'a'), wanted('W', 'w'), wanted('V', 'v')));
  const before = [site.cinema.store.current()?.id, [...site.cinema.store.locals()]];
  const store = site.cinema.store as unknown as { run: (...args: unknown[]) => number };
  const run = store.run.bind(store);
  t.mock.method(store, 'run', (sql: string, ...rest: unknown[]) => {
    if (sql.startsWith('UPDATE state SET import_id')) throw new Error('disk full');
    return run(sql, ...rest);
  });
  assert.throws(() => {
    site.cinema.store.apply(id, true, { pictures: [], rewatch: [], next: [], soon: [] });
  }, /disk full/);
  t.mock.restoreAll();
  assert.deepEqual([site.cinema.store.current()?.id, [...site.cinema.store.locals()]], before);
  // And the same preview can still be applied.
  assert.equal((await site.call('apply', { id })).status, 200);
});

test('only the newest preview can be applied, and only to what it was compared with', async () => {
  const site = await start();
  const one = await site.preview(exportOf(great('A', 'a')));
  const two = await site.preview(exportOf(great('A', 'a'), great('B', 'b')));
  assert.equal((await site.call('apply', { id: one.id })).status, 409);
  const both = await Promise.all([
    site.call('apply', { id: two.id }),
    site.call('apply', { id: two.id }),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const three = await site.preview(exportOf(great('A', 'a')));
  await site.call('discard', { id: three.id });
  assert.equal((await site.call('apply', { id: three.id, confirmed: true })).status, 409);
});

test('undoing goes back one import at a time, to what was public before the first', async () => {
  const site = await start([great('Original', 'o')]);
  await site.load(great('Original', 'o'), great('B', 'b'), wanted('W', 'w'));
  await site.call('priority', { uri: link('w'), priority: 'soon' });
  const first = site.cinema.store.current()?.id;
  await site.load(great('Original', 'o'), great('B', 'b'), great('C', 'c'));
  const second = site.cinema.store.current()?.id;
  assert.equal((await site.call('undo', { id: first })).status, 409);
  assert.equal((await site.call('undo', { id: second })).status, 200);
  const back = site.published();
  assert.deepEqual(site.titles(back.pictures), ['Original', 'B']);
  assert.deepEqual(site.titles(back.soon), ['W']);
  assert.equal((await site.call('undo', { id: first })).status, 200);
  assert.deepEqual(site.published(), JSON.parse(site.original));
  assert.ok(readdirSync(join(site.root, 'backups')).length >= 3);
});

test('watched films leave the queue however they were rated, and come back with their priority', async () => {
  const site = await start();
  const a = great('A', 'a');
  await site.load(a, wanted('W', 'w'), wanted('V', 'v'));
  for (const id of ['w', 'v']) {
    await site.call('priority', { uri: link(id), priority: 'next' });
  }
  await site.call('intention', { uri: link('w'), text: 'For the score.', public: true });
  // Watched and disliked, and still on the watchlist: in the data, not in the queue.
  const preview = await site.load(
    a,
    { name: 'W', id: 'w', listed: '2025-01-01' },
    wanted('V', 'v'),
  );
  assert.deepEqual(preview.watchedAndListed, ['W (2000)']);
  assert.deepEqual(site.titles(site.published().next), ['V']);
  assert.doesNotMatch(readFileSync(join(site.root, 'published.json'), 'utf8'), /"W"|score/);
  assert.equal(
    site.cinema.store.snapshot()?.films.find((f) => f.uri === link('w'))?.watchlistedOn,
    '2025-01-01',
  );
  assert.equal(site.cinema.store.locals().get(link('w'))?.priority, 'next');
  await site.load(a, wanted('W', 'w', '2026-01-01'), wanted('V', 'v'));
  const { next } = site.published();
  // At the end: it doesn't push ahead of what stayed.
  assert.deepEqual(site.titles(next), ['V', 'W']);
  assert.equal(next[1]?.intention, 'For the score.');
});

test('Next holds five, in the owner’s order; a sixth needs one named to leave', async () => {
  const site = await start();
  const ids = ['1', '2', '3', '4', '5', '6'];
  await site.load(great('A', 'a'), ...ids.map((id) => wanted(`F${id}`, id)));
  for (const id of ids.slice(0, 5)) {
    assert.equal((await site.call('priority', { uri: link(id), priority: 'next' })).status, 200);
  }
  const refused = await site.call('priority', { uri: link('6'), priority: 'next' });
  assert.equal(refused.status, 409);
  assert.equal((refused.body['full'] as unknown[]).length, 5);
  assert.equal(site.cinema.store.locals().get(link('6')), undefined);

  await site.call('move', { uri: link('5'), by: 'up' });
  await site.call('move', { uri: link('1'), by: 'up' });
  const swapped = await site.call('priority', {
    uri: link('6'),
    priority: 'next',
    replace: link('2'),
  });
  const order = ['1', '3', '5', '4', '6'];
  assert.deepEqual(swapped.body['next'], order.map(link));
  assert.equal(site.cinema.store.locals().get(link('2'))?.priority, 'soon');
  // The order outlasts an import.
  await site.load(
    great('A', 'a'),
    great('B', 'b'),
    ...[...ids].reverse().map((id) => wanted(`F${id}`, id)),
  );
  assert.deepEqual(
    site.titles(site.published().next),
    order.map((id) => `F${id}`),
  );
});

test('Soon is newest first, then by title; Someday is private everywhere public', async () => {
  const site = await start();
  await site.load(
    great('A', 'a'),
    wanted('Beta', 's1', '2025-01-01'),
    wanted('Alpha', 's2', '2025-01-01'),
    wanted('Newest', 's3', '2025-06-01'),
    wanted('Hidden', 's4', '2026-01-01'),
  );
  for (const id of ['s1', 's2', 's3']) {
    await site.call('priority', { uri: link(id), priority: 'soon' });
  }
  await site.call('intention', { uri: link('s3'), text: 'Not for Soon', public: true });
  await site.call('intention', { uri: link('s4'), text: 'Mine alone', public: false });
  site.cinema.store.saveMetadata(
    site.cinema.store.snapshot()!.films.find((f) => f.title === 'Hidden')!,
    { status: 'none', manual: false, uncertain: false, details: null },
  );
  assert.deepEqual(site.titles(site.published().soon), ['Newest', 'Alpha', 'Beta']);
  for (const file of ['published.json', 'tmdb.json']) {
    const text = readFileSync(join(site.root, file), 'utf8');
    assert.doesNotMatch(text, /Hidden|Mine alone|Not for Soon|2025-06-01/, file);
  }
});

test('a note is one plain line, private unless said otherwise', async () => {
  const site = await start();
  await site.load(great('A', 'a'), wanted('W', 'w'));
  const uri = link('w');
  await site.call('priority', { uri, priority: 'next' });
  await site.call('intention', { uri, text: ' <b>Two</b>\n lines ', public: false });
  assert.equal(site.published().next[0]?.intention, undefined);
  await site.call('intention', { uri, text: ' <b>Two</b>\n lines ', public: true });
  assert.equal(site.published().next[0]?.intention, '<b>Two</b> lines');
  assert.equal(
    (await site.call('intention', { uri, text: 'x'.repeat(201), public: true })).status,
    400,
  );
  await site.call('intention', { uri, text: '', public: true });
  assert.equal(site.cinema.store.locals().get(uri)?.intentionPublic, false);
});

test('the same title and year on two films: viewings are not guessed, details not shared', async () => {
  const site = await start();
  const preview = await site.load(
    great('Twin', 't1'),
    { ...great('Twin', 't2'), seen: ['2022-02-02'] },
    { name: 'Odd', id: 'noyear', year: '', heart: true },
    great('Remade', 'r1'),
    { ...great('Remade', 'r2'), year: 1950 },
  );
  assert.deepEqual(preview.unresolved, [
    'Twin (2000): two films share this name',
    'Odd: no year',
    'Twin (2000): a diary entry that matches no single watched film',
  ]);
  const films = site.cinema.store.snapshot()?.films ?? [];
  films
    .filter((f) => f.title === 'Twin')
    .forEach((film, index) => {
      site.cinema.store.saveMetadata(film, {
        status: 'ok',
        manual: false,
        uncertain: false,
        details: { ...DETAILS, tmdbId: index + 1 },
      });
    });
  site.published();
  const cache = JSON.parse(readFileSync(join(site.root, 'tmdb.json'), 'utf8')) as Record<
    string,
    { tmdbId: number }
  >;
  assert.equal(cache[`Twin (2000) ${link('t1')}`]?.tmdbId, 1);
  assert.equal(cache[`Twin (2000) ${link('t2')}`]?.tmdbId, 2);
});

const DETAILS = {
  tmdbId: 7,
  title: 'X',
  originalTitle: 'X',
  releaseYear: 2000,
  directors: ['One', 'Two'],
  runtimeMinutes: 90,
  countries: ['Taiwan'],
  originalLanguage: 'zh',
  genres: ['Drama'],
  posterPath: '/p.jpg',
  overview: 'A film.',
};

test('TMDB is asked once per film, never about a disliked one, and its failures cost nothing', async () => {
  const asked: string[] = [];
  let down = true;
  const tmdbFetch: Fetch = (url) => {
    const title = url.searchParams.get('query');
    if (title !== null) asked.push(title);
    if (down) return Promise.resolve(new Response('', { status: 401 }));
    return Promise.resolve(
      Response.json(
        title === null
          ? { id: 7, title: 'X', runtime: 0, credits: { crew: [] } }
          : { results: title === 'Unknown' ? [] : [{ id: 7, title, release_date: '2000-01-01' }] },
      ),
    );
  };
  const site = await start([], { tmdbFetch });
  const films = [
    great('A', 'a'),
    wanted('W', 'w'),
    wanted('Unknown', 'u'),
    { name: 'Disliked', id: 'bad' },
  ];
  await site.load(...films);
  await site.cinema.settled();
  assert.deepEqual(asked.sort(), ['A', 'Unknown', 'W']);
  // The import stands, and the films wait for another try.
  assert.equal(site.titles(site.published().pictures).length, 1);
  down = false;
  await site.call('lookup', {});
  await site.cinema.settled();
  asked.length = 0;
  await site.call('lookup', {});
  await site.load(...films, wanted('New', 'n'));
  await site.cinema.settled();
  assert.deepEqual(asked, ['New']);
  const metadata = site.cinema.store.metadata();
  assert.equal(metadata.get(link('u'))?.status, 'none');
  // Zero minutes is TMDB for "unknown".
  assert.equal(metadata.get(link('w'))?.details?.runtimeMinutes, null);
  // The owner's own match replaces it.
  await site.call('match', { uri: link('u'), tmdbId: 7 });
  assert.equal(site.cinema.store.metadata().get(link('u'))?.manual, true);
});

test('a rate limit is waited out, then given up on', async () => {
  let calls = 0;
  const waits: number[] = [];
  const tmdb = new Tmdb(
    'key',
    () => {
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? new Response('', { status: 429, headers: { 'retry-after': '2' } })
          : Response.json({ id: 7, title: 'X' }),
      );
    },
    (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  );
  assert.equal((await tmdb.byId(7))?.tmdbId, 7);
  assert.deepEqual(waits, [2000]);
});

test('matching prefers the right title, marks a translation, and refuses a stranger', () => {
  const film = { title: 'Yi Yi', year: 2000 };
  const result = (id: number, title: string, year: string, original_title = title) => ({
    id,
    title,
    original_title,
    release_date: `${year}-01-01`,
  });
  assert.deepEqual(chooseMatch(film, [result(1, 'Yi Yi Yi', '2000'), result(2, 'yi-yi', '2000')]), {
    id: 2,
    uncertain: false,
  });
  assert.deepEqual(chooseMatch(film, [result(3, 'Yi Yi', '2001')]), { id: 3, uncertain: false });
  assert.deepEqual(chooseMatch(film, [result(4, 'A One and a Two', '2000')]), {
    id: 4,
    uncertain: true,
  });
  assert.equal(chooseMatch(film, [result(5, 'Something Else', '1985')]), null);
});

test('every page and change needs the session and this site; a read-only server changes nothing', async () => {
  const site = await start();
  await site.load(great('A', 'a'), wanted('Hidden film', 'w'));
  for (const page of ['/private/watchlist', '/private/letterboxd']) {
    const gate = await (await site.get(page, {})).text();
    assert.match(gate, /<input type="password"/);
    assert.match(gate, new RegExp(`name="next" value="${page}"`));
    assert.match(await (await site.get(page)).text(), /<div id="page">/);
  }
  for (const path of ['api/watchlist', 'api/letterboxd', 'static/watchlist.js', 'api/none']) {
    const response = await site.get(`/private/cinema/${path}`, {});
    assert.equal(response.status, 401, path);
    assert.doesNotMatch(await response.text(), /Hidden/);
  }
  const state = await site.get('/private/cinema/api/watchlist');
  assert.equal(state.headers.get('cache-control'), 'private, no-store');
  assert.match(await state.text(), /Hidden film/);
  const body = { uri: link('w'), priority: 'next' };
  for (const [headers, status] of [
    [{ cookie: '' }, 401],
    [{ origin: 'https://evil.example' }, 403],
    [{ 'sec-fetch-site': 'cross-site' }, 403],
    [{ 'content-type': 'text/plain' }, 403],
  ] as const) {
    assert.equal((await site.call('priority', body, headers)).status, status);
  }
  assert.equal((await site.call('priority', { ...body, priority: 'urgent' })).status, 400);
  assert.equal((await site.call('priority', { ...body, uri: '__proto__' })).status, 404);
  assert.equal((await site.get('/private/cinema/static/..%2fstore.ts')).status, 404);
  assert.equal(site.cinema.store.locals().get(link('w')), undefined);

  const candidate = await start([], { writable: false });
  assert.equal((await candidate.call('preview', exportOf(great('A', 'a')))).status, 503);
});

test('unpublished changes are listed until a release carries them', async () => {
  const site = await start([great('A', 'a')]);
  await site.load(great('A', 'a'), wanted('W', 'w'), wanted('V', 'v'));
  await site.call('priority', { uri: link('v'), priority: 'next' });
  const reply = await site.call('priority', { uri: link('w'), priority: 'next' });
  assert.deepEqual(reply.body['unpublished'], [
    'V (2000): new on Up next',
    'W (2000): new on Up next',
  ]);
  site.published();
  const moved = await site.call('move', { uri: link('w'), by: 'up' });
  assert.deepEqual(moved.body['unpublished'], ['Up next: a new order']);
});

test('the database reopens as it was left', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'cinema-')), 'cinema.db');
  new CinemaStore(path).close();
  const store = new CinemaStore(path);
  assert.equal(store.snapshot(), null);
  assert.equal(store.publication(), null);
  store.close();
});
