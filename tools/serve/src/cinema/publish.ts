import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { filmName } from './export.ts';
import {
  EMPTY_PUBLICATION,
  serializePublication,
  type Publication,
  type PublishedFilm,
} from './library.ts';
import type { CinemaStore } from './store.ts';

/**
 * The one way out of private/cinema: films/published.json (which films
 * each public page shows) and films/tmdb.json (details for exactly those
 * films). Both are committed to a public repository, so a film in neither
 * list must not be named in either file. Run by `pnpm sync`, so by every
 * deploy; the site's build reads these two files and never the database.
 */
export const PUBLISHED = 'published.json';
const TMDB = 'tmdb.json';

interface PublicDetails {
  readonly tmdbId: number;
  readonly posterPath: string | null;
  readonly overview: string;
  readonly runtimeMinutes: number | null;
  readonly director: string | null;
  readonly genres: readonly string[];
}
type PublicCache = Record<string, PublicDetails | null>;

export function readPublication(path: string): Publication | null {
  if (!existsSync(path)) return null;
  return {
    ...EMPTY_PUBLICATION,
    ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<Publication>),
  };
}

export function readPublicCache(filmsDir: string): PublicCache {
  const path = join(filmsDir, TMDB);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as PublicCache) : {};
}

/** Beside it, then renamed over it: a build never reads half a file. Leaves an unchanged file alone. */
function replaceIfChanged(path: string, text: string): boolean {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return false;
  const temporary = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
  return true;
}

const everyFilm = (publication: Publication): PublishedFilm[] => [
  ...publication.pictures,
  ...publication.rewatch,
  ...publication.next,
  ...publication.soon,
];

/** Writes the public files from the database. Returns what it did, for the log. */
export function publish(store: CinemaStore, filmsDir: string): string {
  const publication = store.publication();
  if (publication === null)
    return 'films: nothing imported yet, films/published.json left as it is.';
  const films = everyFilm(publication);
  const metadata = store.metadata();
  const old = readPublicCache(filmsDir);
  const names = new Map<string, number>();
  for (const film of films) names.set(filmName(film), (names.get(filmName(film)) ?? 0) + 1);

  const cache: PublicCache = {};
  for (const film of films) {
    const name = filmName(film);
    // Two films of one title and year are told apart by their links.
    const key = (names.get(name) ?? 0) > 1 ? `${name} ${film.uri}` : name;
    const found = metadata.get(film.uri);
    const details = found?.details;
    const fresh: PublicDetails | undefined = details
      ? {
          tmdbId: details.tmdbId,
          posterPath: details.posterPath,
          overview: details.overview,
          runtimeMinutes: details.runtimeMinutes,
          director: details.directors[0] ?? null,
          genres: details.genres,
        }
      : undefined;
    // What the site already shows stays, unless the owner picked a match by hand.
    const entry = found?.manual ? fresh : (old[key] ?? fresh);
    if (entry) cache[key] = entry;
    else if (key in old || found?.status === 'none') cache[key] = null;
  }
  const sorted = Object.fromEntries(Object.entries(cache).sort(([a], [b]) => a.localeCompare(b)));
  const changed = [
    replaceIfChanged(join(filmsDir, TMDB), `${JSON.stringify(sorted, null, 2)}\n`),
    replaceIfChanged(join(filmsDir, PUBLISHED), serializePublication(publication)),
  ].some(Boolean);
  const { pictures, rewatch, next, soon } = publication;
  return (
    `films: ${changed ? 'published' : 'no change to'} ${String(pictures.length)} on Pictures, ` +
    `${String(rewatch.length)} to rewatch, ${String(next.length)} up next, ${String(soon.length)} on the horizon.`
  );
}
