import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { parse } from 'yaml';

/**
 * The films the public pages show, read at build time from two committed
 * files: `films/published.json`, which films are on which page, and
 * `films/tmdb.json`, their posters and details. Both are written by
 * `pnpm films:publish` (tools/serve/src/cinema/publish.ts) from the
 * private database, and hold public films only: this package never reads
 * `private/`. A third, hand-maintained file, `films/poster-overrides.yaml`,
 * corrects a single poster's crop (see PosterFocal below).
 */
export interface PosterFocal {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface Film {
  readonly title: string;
  readonly year: number;
  /** The day it was rated (Pictures) or first watched (Would Rewatch); '' if neither is known. */
  readonly ratedOn: string;
  readonly letterboxdUrl: string;
  readonly posterPath: string | null;
  readonly overview: string | null;
  readonly runtimeMinutes: number | null;
  readonly director: string | null;
  readonly genres: readonly string[];
  readonly posterFocal: PosterFocal | null;
  /** The owner's own words on why it's up next, where they chose to show them. */
  readonly intention: string | null;
}

function repositoryRoot(): string {
  let directory = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(
    `Could not find the repository root above ${process.cwd()} (looking for pnpm-workspace.yaml). ` +
      'Run the site from inside the repository.',
  );
}

const ROOT = repositoryRoot();
const PUBLISHED_FILE = join(ROOT, 'films', 'published.json');
const TMDB_FILE = join(ROOT, 'films', 'tmdb.json');
const OVERRIDES_FILE = join(ROOT, 'films', 'poster-overrides.yaml');

interface TmdbCacheEntry {
  readonly posterPath: string | null;
  readonly overview: string;
  readonly runtimeMinutes: number | null;
  readonly director: string | null;
  readonly genres?: readonly string[];
}

/** Same key format `tools/films/fetch-posters.ts`'s `posterKey` writes. */
function tmdbKey(title: string, year: number): string {
  return `${title} (${String(year)})`;
}

function readTmdbCache(): Record<string, TmdbCacheEntry | null> {
  if (!existsSync(TMDB_FILE)) return {};
  return JSON.parse(readFileSync(TMDB_FILE, 'utf8')) as Record<string, TmdbCacheEntry | null>;
}

interface PosterOverridesFile {
  readonly overrides?: Record<
    string,
    { readonly focalX?: number; readonly focalY?: number; readonly zoom?: number }
  >;
}

function readPosterOverrides(): Record<string, PosterFocal> {
  if (!existsSync(OVERRIDES_FILE)) return {};
  const data = (parse(readFileSync(OVERRIDES_FILE, 'utf8')) ?? {}) as PosterOverridesFile;
  const result: Record<string, PosterFocal> = {};
  for (const [key, value] of Object.entries(data.overrides ?? {})) {
    result[key] = { x: value.focalX ?? 50, y: value.focalY ?? 50, zoom: value.zoom ?? 1 };
  }
  return result;
}

interface PublishedFilm {
  readonly title: string;
  readonly year: number | null;
  readonly uri: string;
  readonly date?: string;
  readonly intention?: string;
}
type PublishedList = 'pictures' | 'rewatch' | 'next' | 'soon';

/** One list as published, in its own order, with what TMDB says about each film. */
function readFilms(list: PublishedList): Film[] {
  const published = JSON.parse(readFileSync(PUBLISHED_FILE, 'utf8')) as Record<
    PublishedList,
    readonly PublishedFilm[]
  >;
  const tmdb = readTmdbCache();
  const overrides = readPosterOverrides();
  return published[list].map((film): Film => {
    const key = film.year === null ? film.title : tmdbKey(film.title, film.year);
    // Two films of one title and year are kept under their links instead.
    const entry = tmdb[`${key} ${film.uri}`] ?? tmdb[key];
    return {
      title: film.title,
      year: film.year ?? 0,
      ratedOn: film.date ?? '',
      letterboxdUrl: film.uri,
      posterPath: entry?.posterPath ?? null,
      overview: entry?.overview ? entry.overview : null,
      runtimeMinutes: entry?.runtimeMinutes ? entry.runtimeMinutes : null,
      director: entry?.director ?? null,
      genres: entry?.genres ?? [],
      posterFocal: overrides[key] ?? null,
      intention: film.intention ?? null,
    };
  });
}

const newestFirst = (films: Film[]): Film[] =>
  films.sort((a, b) => b.ratedOn.localeCompare(a.ratedOn));

/** Pictures: the favorites, newest-rated first. */
export const loadFilms = (): Film[] => newestFirst(readFilms('pictures'));

/** Would Rewatch: films liked and worth another evening, newest first viewing first. */
export const loadRewatch = (): Film[] => newestFirst(readFilms('rewatch'));

export interface Watchlist {
  /** Up to five, in the owner's order. */
  readonly next: readonly Film[];
  /** Newest added first. */
  readonly soon: readonly Film[];
}
/** The watchlist as far as it's public. */
export const loadWatchlist = (): Watchlist => ({
  next: readFilms('next'),
  soon: readFilms('soon'),
});

/** The film pages that have something on them, for the links between them and the sitemap. */
export function filmPages(): { readonly href: string; readonly title: string }[] {
  const { next, soon } = loadWatchlist();
  return [
    { href: '/pictures/', title: 'Pictures', films: loadFilms().length },
    { href: '/pictures/rewatch/', title: 'Would Rewatch', films: loadRewatch().length },
    { href: '/pictures/watchlist/', title: 'Watchlist', films: next.length + soon.length },
  ].flatMap(({ href, title, films }) => (films > 0 ? [{ href, title }] : []));
}

/** `142` -> `"2h 22m"`; under an hour just reads as `"45m"`. */
export function formatRuntime(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours === 0) return `${String(remainder)}m`;
  return `${String(hours)}h ${String(remainder)}m`;
}

/**
 * A film's stable id on the page: the short code at the end of its
 * Letterboxd link (`https://boxd.it/gXGc` -> `gXGc`), which Letterboxd
 * never reassigns: each card's `id` (`film-<id>`), a stable anchor that
 * follows its film through Shuffle and the genre filter.
 */
export function filmId(film: Film): string {
  return film.letterboxdUrl.replace(/\/+$/, '').split('/').pop() ?? '';
}

export const UNDATED = 'Undated';

export interface FilmYearGroup {
  readonly year: string;
  readonly films: readonly Film[];
}

/** Films grouped by the year of their date, newest first; any without one come last, as 'Undated'. */
export function filmsByYearRated(films: readonly Film[]): FilmYearGroup[] {
  const groups = new Map<string, Film[]>();
  for (const film of films) {
    const year = film.ratedOn.slice(0, 4) || UNDATED;
    const existing = groups.get(year);
    if (existing) existing.push(film);
    else groups.set(year, [film]);
  }
  return Array.from(groups.entries())
    .sort(([a], [b]) => Number(a === UNDATED) - Number(b === UNDATED) || b.localeCompare(a))
    .map(([year, yearFilms]) => ({ year, films: yearFilms }));
}

/** Every distinct TMDB genre in use, alphabetical — films with none yet (not backfilled, or TMDB had none) are simply absent from every genre's count. */
export function allGenres(films: readonly Film[]): string[] {
  return [...new Set(films.flatMap((film) => film.genres))].sort();
}
