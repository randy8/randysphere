import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  filmId,
  filmsByYearRated,
  formatRuntime,
  loadWatchlist,
  loadFilms,
  type Film,
} from './films.ts';

test('loadFilms reads the real committed export and every entry has a title, a year, and a Letterboxd link', () => {
  const films = loadFilms();
  assert.ok(films.length > 0, 'expected at least one film in films/published.json');
  for (const film of films) {
    assert.ok(film.title.length > 0);
    assert.ok(film.year > 0);
    assert.ok(film.letterboxdUrl.startsWith('https://'));
  }
});

test('loadFilms merges films/tmdb.json onto matching rows by title and year', () => {
  const films = loadFilms();
  const withPoster = films.filter((film) => film.posterPath !== null);
  // Not asserting an exact count — tmdb.json is refreshed independently by
  // `pnpm films:posters` and will drift as new films are rated — only that
  // the merge is actually wired up end to end.
  assert.ok(
    withPoster.length > 0,
    'expected at least one film to have a poster from films/tmdb.json',
  );
  for (const film of withPoster) {
    assert.ok(film.posterPath?.startsWith('/'));
  }
});

test('loadFilms sorts newest-rated first', () => {
  const films = loadFilms();
  for (let i = 1; i < films.length; i += 1) {
    assert.ok((films[i - 1]?.ratedOn ?? '') >= (films[i]?.ratedOn ?? ''));
  }
});

test('loadFilms merges films/tmdb.json runtime and director onto matching rows', () => {
  const films = loadFilms();
  const withCredits = films.filter((film) => film.director !== null);
  assert.ok(
    withCredits.length > 0,
    'expected at least one film to have a director from films/tmdb.json',
  );
  for (const film of withCredits) {
    // TMDB itself sometimes has no runtime for an obscure or region-specific
    // match — it comes back as 0, not omitted, so 0 is a legitimate "TMDB
    // doesn't know" value here, not a bug in the merge.
    assert.ok(film.runtimeMinutes === null || film.runtimeMinutes >= 0);
  }
});

test('loadFilms applies films/poster-overrides.yaml to the matching film only', () => {
  const films = loadFilms();
  const bodyHeat = films.find((film) => film.title === 'Body Heat' && film.year === 1981);
  assert.deepEqual(bodyHeat?.posterFocal, { x: 48, y: 42, zoom: 1.05 });
  const withoutOverride = films.find((film) => film.title !== 'Body Heat');
  assert.equal(withoutOverride?.posterFocal, null);
});

function film(overrides: Partial<Film>): Film {
  return {
    title: 'Untitled',
    year: 2000,
    ratedOn: '2024-01-01',
    letterboxdUrl: 'https://boxd.it/x',
    posterPath: null,
    overview: null,
    runtimeMinutes: null,
    director: null,
    genres: [],
    posterFocal: null,
    intention: null,
    ...overrides,
  };
}

test('filmsByYearRated groups by the year rated, newest year first', () => {
  const groups = filmsByYearRated([
    film({ title: 'A', ratedOn: '2023-05-01' }),
    film({ title: 'B', ratedOn: '2025-01-01' }),
    film({ title: 'C', ratedOn: '2023-11-01' }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.year),
    ['2025', '2023'],
  );
  assert.deepEqual(
    groups.find((g) => g.year === '2023')?.films.map((f) => f.title),
    ['A', 'C'],
  );
});

test('formatRuntime shows hours and minutes', () => {
  assert.equal(formatRuntime(142), '2h 22m');
});

test('formatRuntime under an hour omits the hours part entirely', () => {
  assert.equal(formatRuntime(45), '45m');
});

test('filmsByYearRated preserves each film exactly once', () => {
  const groups = filmsByYearRated([
    film({ ratedOn: '2024-01-01' }),
    film({ ratedOn: '2024-06-01' }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.films.length, 2);
});

test('filmId is the short code at the end of the Letterboxd link', () => {
  const [film] = loadFilms();
  assert.ok(film);
  assert.equal(filmId({ ...film, letterboxdUrl: 'https://boxd.it/gXGc' }), 'gXGc');
  assert.equal(filmId({ ...film, letterboxdUrl: 'https://boxd.it/gXGc/' }), 'gXGc');
});

test('filmId is unique and non-empty across the real collection', () => {
  const ids = loadFilms().map(filmId);
  assert.ok(ids.every((id) => /^[A-Za-z0-9]+$/.test(id)));
  assert.equal(new Set(ids).size, ids.length);
});

test('filmsByYearRated puts films with no date last', () => {
  const groups = filmsByYearRated([
    film({ title: 'Undated', ratedOn: '' }),
    film({ title: 'Dated', ratedOn: '2021-01-01' }),
  ]);
  assert.deepEqual(
    groups.map((g) => g.year),
    ['2021', 'Undated'],
  );
});

test('the published watchlist never has more than five films up next, and no dates', () => {
  const { next, soon } = loadWatchlist();
  assert.ok(next.length <= 5);
  for (const entry of [...next, ...soon]) assert.equal(entry.ratedOn, '');
  for (const entry of soon) assert.equal(entry.intention, null);
});
