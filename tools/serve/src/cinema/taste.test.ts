import assert from 'node:assert/strict';
import { test } from 'node:test';

import { plainReview, readReviews, type LetterboxdFilm, type Snapshot } from './export.ts';
import { apply, status, work } from './taste-cli.ts';
import { EMPTY_PUBLICATION } from './library.ts';
import { CinemaStore } from './store.ts';
import { join, MARK, remembered, toggle, type TasteFile } from './taste.ts';
import { Tmdb } from './tmdb.ts';

// Invented films and reviews only.
const film = (title: string, more: Partial<LetterboxdFilm> = {}): LetterboxdFilm => ({
  uri: `https://boxd.it/${title}`,
  title,
  year: 2000,
  watched: true,
  rating: 5,
  ratedOn: '2024-01-01',
  liked: true,
  watchlistedOn: null,
  viewings: [],
  ...more,
});
const queued = (title: string): LetterboxdFilm =>
  film(title, {
    watched: false,
    rating: null,
    ratedOn: null,
    liked: false,
    watchlistedOn: '2025-01-01',
  });
const csv = (rows: readonly (readonly [id: string, name: string, text: string])[]): string =>
  [
    'Date,Name,Year,Letterboxd URI,Rating,Rewatch,Review,Tags,Watched Date',
    ...rows.map(
      ([id, name, text]) => `2024-02-01,${name},2000,https://boxd.it/${id},,,"${text}",,`,
    ),
  ].join('\r\n');
const snapshot = (
  films: readonly LetterboxdFilm[],
  reviews: readonly (readonly [string, string, string])[],
): Snapshot => ({
  films,
  unmatchedViewings: [],
  latest: '2025-01-01',
  reviews: readReviews(csv(reviews)),
});
const FILMS = [
  film('Oak'),
  film('Ash', { rating: null, liked: false }),
  queued('Elm'),
  queued('Fir'),
];
const SAID = [
  ['r1', 'Oak', 'The long <b>silence</b> is the whole film &amp; it holds.'],
  ['r2', 'Ash', 'Too tidy by half.'],
] as const;
const uri = (id: string): string => `https://boxd.it/${id}`;
const GOOD = {
  reviews: { [uri('r1')]: '3sF', [uri('r2')]: '2jK' },
  summary: ['Patience.'],
  findings: [
    {
      section: 'values',
      title: 'Silence',
      text: 'Held shots.',
      films: ['Oak (2000)'],
      quotes: [{ film: 'Oak (2000)', text: 'The long silence is the whole film & it holds.' }],
      counter: '',
      confidence: 'tentative',
      basis: 'said',
    },
  ],
  evaluation: { text: ['Not measured.'] },
  recommendations: [
    {
      title: 'Elm',
      year: 2000,
      tmdbId: null,
      score: 90,
      confidence: 'high',
      risk: 'reliable',
      categories: ['affinity'],
      why: 'It is quiet.',
      films: ['Oak (2000)'],
      quotes: [],
      reservations: 'It is long.',
    },
  ],
  priorities: [{ title: 'Elm', year: 2000, column: 'next', why: 'Quiet.' }],
} satisfies TasteFile;
const rec = GOOD.recommendations[0]!;

function load(store: CinemaStore, sha256: string, read: Snapshot): void {
  const held = { sha256, filename: 'x.zip', exportedAt: null, snapshot: read };
  store.apply(store.hold(held), EMPTY_PUBLICATION);
}
function open(films = FILMS, reviews: readonly (readonly [string, string, string])[] = SAID) {
  let clock = 1000;
  const store = new CinemaStore(':memory:', null, () => (clock += 1));
  load(store, 'a', snapshot(films, reviews));
  return store;
}

test('a review is plain text, on one line', () => {
  assert.equal(
    plainReview('a<br />b <i>c</i>&#39;s &amp;lt; <script>x</script>'),
    "a b c's &lt; x",
  );
  assert.equal(readReviews(csv([['x', 'Oak', '<br>']])).length, 0);
  for (const mark of ['0l', '3sFUA']) assert.match(mark, MARK);
  for (const mark of ['4s', '2z', '2sf', '']) assert.doesNotMatch(mark, MARK);
});

test('an analysis is saved whole, and says when it has fallen behind', async () => {
  const store = open();
  assert.match(status(store), /^none/);
  assert.match(await apply(store, GOOD, 'full', null, true), /Nothing was saved/);
  assert.equal(store.latestTaste(), null);
  assert.match(await apply(store, GOOD, 'full', null), /Saved as analysis 1: 2 of 2 reviews/);
  assert.match(status(store), /^current/);
  assert.equal((work(store, false)['reviews'] as unknown[]).length, 0);
  assert.equal((work(store, true)['reviews'] as unknown[]).length, 2);

  // Oak's review reworded, Ash's gone, Elm watched with a review of its own.
  const next = snapshot(
    [film('Oak'), FILMS[1]!, film('Elm'), queued('Fir')],
    [
      ['r1', 'Oak', 'I was wrong about this.'],
      ['r3', 'Elm', 'Quiet, yes.'],
    ],
  );
  load(store, 'b', next);
  assert.match(status(store), /^stale/);
  assert.match(status(store), /1 new, 1 changed, 1 removed/);
  assert.match(status(store), /1 films rated or watched, 1 watchlist/);
  await assert.rejects(apply(store, {}, 'incremental', null), /2 not read/);
  const reviews = { [uri('r1')]: '1s', [uri('r3')]: '2sF' };
  const said = await apply(store, { reviews }, 'incremental', null);
  assert.match(said, /dropped: Silence: a quotation no longer there/);
  assert.match(said, /dropped: Elm \(2000\): seen or not wanted/);
  assert.match(status(store), /^current/);
  const latest = store.latestTaste()!;
  assert.deepEqual(latest.document.recommendations, []);
  assert.deepEqual(latest.document.priorities, []);
  assert.deepEqual([...store.reviewMarks().keys()].sort(), [uri('r1'), uri('r3')]);
  // What was recommended, and what came of it, is still known.
  const past = remembered(store.tasteRuns(), store.snapshot(), store.feedback());
  assert.deepEqual(
    past.map((entry) => [entry.film, entry.outcome?.kind]),
    [['Elm (2000)', 'great']],
  );
});

test('what the reviews don’t support is refused, all of it at once', () => {
  const attempt = (
    change: Partial<Record<keyof TasteFile | 'extra', unknown>>,
    feedback = new Map(),
  ) =>
    join({
      file: { ...GOOD, ...change },
      mode: 'full',
      snapshot: snapshot(FILMS, SAID),
      previous: null,
      marks: new Map(),
      feedback,
    });
  assert.equal(attempt({}).marks.size, 2);
  const refused: [Parameters<typeof attempt>[0], RegExp][] = [
    [{ reviews: { [uri('r1')]: '3sF' } }, /1 not read/],
    [{ reviews: { ...GOOD.reviews, [uri('zz')]: '1s' } }, /isn’t in this export/],
    [
      {
        findings: [
          { ...GOOD.findings[0], quotes: [{ film: 'Oak (2000)', text: 'Silence rules' }] },
        ],
      },
      /isn’t in a review/,
    ],
    [
      { findings: [{ ...GOOD.findings[0], quotes: [{ film: 'Ash (2000)', text: 'silence' }] }] },
      /isn’t in a review of Ash/,
    ],
    [{ findings: [{ ...GOOD.findings[0], films: ['Elm (2000)'] }] }, /isn’t a watched film/],
    [{ recommendations: [{ ...rec, title: 'Oak' }] }, /already watched/],
    [{ recommendations: [{ ...rec, title: 'oak!', year: 2001 }] }, /already watched/],
    [{ recommendations: [{ ...rec, title: 'Yew' }] }, /needs its TMDB number/],
    [{ recommendations: [rec, { ...rec, title: 'Fir', score: 95 }] }, /in order/],
    [{ recommendations: [rec, rec] }, /twice/],
    [{ recommendations: [{ ...rec, reservations: '' }] }, /reservations/],
    [
      { priorities: [{ title: 'Yew', year: 2000, column: 'next', why: 'x' }] },
      /not on the watchlist/,
    ],
    [{ extra: 1 }, /not something/],
  ];
  for (const [change, why] of refused) assert.throws(() => attempt(change), why);
  assert.throws(
    () => attempt({}, new Map([['Elm (2000)', { marks: ['seen'], note: '', at: 1 }]])),
    /already seen/,
  );
});

test('a shorter run leaves the rest, and doesn’t hide unread reviews', async () => {
  const store = open();
  await assert.rejects(apply(store, { priorities: [] }, 'watchlist', null), /has to be full/);
  await apply(store, GOOD, 'full', null);
  load(store, 'b', snapshot([...FILMS, film('Bay')], [...SAID, ['r4', 'Bay', 'Good.']]));
  await assert.rejects(apply(store, { summary: [] }, 'watchlist', null), /not something/);
  await apply(
    store,
    { priorities: [{ title: 'Fir', year: 2000, column: 'soon', why: 'x' }] },
    'watchlist',
    null,
  );
  const { document } = store.latestTaste()!;
  assert.equal(document.findings.length, 1);
  assert.equal(document.priorities[0]?.title, 'Fir');
  assert.match(status(store), /^stale/);
  assert.match(status(store), /1 new/);
  assert.match(status(store), /1 films rated/);
});

test('a film off the watchlist is checked against TMDB by number', async () => {
  const store = open();
  const yew = { ...GOOD, recommendations: [{ ...rec, title: 'Yew', tmdbId: 7 }] };
  await assert.rejects(apply(store, yew, 'full', null), /TMDB_READ_ACCESS_TOKEN/);
  const answering = (title: string) =>
    new Tmdb('key', () =>
      Promise.resolve(
        Response.json({
          id: 7,
          title,
          original_title: title,
          release_date: '2000-01-01',
          runtime: 90,
          genres: [],
          production_countries: [],
          credits: { crew: [{ job: 'Director', name: 'A. Person' }] },
        }),
      ),
    );
  await assert.rejects(apply(store, yew, 'full', answering('Something Else')), /is Something Else/);
  assert.equal(store.latestTaste(), null);
  await apply(store, yew, 'full', answering('Yew'));
  assert.deepEqual(store.latestTaste()?.document.recommendations[0]?.details?.directors, [
    'A. Person',
  ]);
});

test('only films still in Someday are arranged, and Next stays at five', () => {
  const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const store = open(names.map(queued), []);
  store.setPriority(uri('A'), 'soon');
  for (const name of ['B', 'C', 'D', 'E']) store.setPriority(uri(name), 'next');
  const moved = store.arrange(
    ['A', 'F', 'G', 'missing'].map((name) => ({ uri: uri(name), column: 'next' as const })),
  );
  assert.equal(moved, 2);
  const at = (name: string) => store.locals().get(uri(name))?.priority;
  assert.deepEqual(['A', 'B', 'F', 'G'].map(at), ['soon', 'next', 'next', 'soon']);
});

test('reviews can be added to an import that lacks them, once, and only its own', () => {
  const { reviews, ...bare } = snapshot(FILMS, SAID);
  const store = new CinemaStore(':memory:', null);
  load(store, 'a', bare);
  assert.throws(() => work(store, true), /no reviews/);
  assert.equal(store.addReviews('b', reviews!), false);
  assert.equal(store.addReviews('a', reviews!), true);
  assert.equal(store.snapshot()?.reviews?.length, 2);
  assert.equal(store.addReviews('a', []), false);
});

test('answers can be taken back, and opposites replace each other', () => {
  assert.deepEqual(toggle(['interested'], 'not-interested', true), ['not-interested']);
  assert.deepEqual(toggle(['seen', 'poor'], 'poor', false), ['seen']);
  assert.deepEqual(toggle(['because'], 'excellent', true), ['because', 'excellent']);
  assert.throws(() => toggle([], 'great', true));
});
