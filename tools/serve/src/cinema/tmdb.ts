import { filmName, type LetterboxdFilm } from './export.ts';
import type { Details, Metadata } from './store.ts';

/**
 * Film details from TMDB, for the private pages: one search and one
 * details call for a film never seen before, nothing for one already
 * matched. tools/films/fetch-posters.ts does the same for the public
 * cache; a few shared lines are copied rather than imported, as between
 * every package here.
 */
const API = 'https://api.themoviedb.org/3';
const ATTEMPTS = 3;
const CONCURRENCY = 4;

export type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

interface SearchResult {
  readonly id: number;
  readonly title?: string;
  readonly original_title?: string;
  readonly release_date?: string;
}
interface MovieDetails {
  readonly id: number;
  readonly title: string;
  readonly original_title?: string;
  readonly release_date?: string;
  readonly runtime?: number | null;
  readonly poster_path?: string | null;
  readonly overview?: string;
  readonly original_language?: string;
  readonly production_countries?: readonly { readonly name: string }[];
  readonly genres?: readonly { readonly name: string }[];
  readonly credits?: { readonly crew: readonly { readonly job: string; readonly name: string }[] };
}

const plain = (title: string | undefined): string =>
  (title ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * The search result that is this film: its own title (or original title)
 * in its own year, or the year either side (festival and release years
 * differ). Anything else is no match, and is left alone: an honest gap
 * beats the wrong poster.
 */
export function chooseMatch(
  film: { readonly title: string; readonly year: number | null },
  results: readonly SearchResult[],
): number | null {
  const { year } = film;
  if (year === null) return null;
  const titled = results.filter((result) =>
    [result.title, result.original_title].some((title) => plain(title) === plain(film.title)),
  );
  const off = (result: SearchResult): number =>
    Math.abs(Number(result.release_date?.slice(0, 4) || 0) - year);
  const match =
    titled.find((result) => off(result) === 0) ?? titled.find((result) => off(result) <= 1);
  return match?.id ?? null;
}

export class Tmdb {
  private readonly token: string;
  private readonly fetch: Fetch;
  private readonly pause: (ms: number) => Promise<void>;
  constructor(
    token: string,
    fetchFn: Fetch = fetch,
    pause: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.token = token;
    this.fetch = fetchFn;
    this.pause = pause;
  }

  private async get<T>(path: string, query: Record<string, string>): Promise<T | null> {
    const url = new URL(`${API}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    for (let attempt = 1; ; attempt += 1) {
      let wait = 1000 * attempt;
      let problem: string;
      try {
        const response = await this.fetch(url, {
          headers: { Authorization: `Bearer ${this.token}`, accept: 'application/json' },
          signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) return (await response.json()) as T;
        if (response.status === 404) return null;
        problem = `TMDB answered ${String(response.status)}`;
        // Only "slow down" and its own faults are worth asking again about.
        if (response.status !== 429 && response.status < 500) throw new RangeError(problem);
        const after = Number(response.headers.get('retry-after') ?? '');
        if (after > 0) wait = Math.min(after, 30) * 1000;
      } catch (error) {
        if (error instanceof RangeError) throw new Error(error.message, { cause: error });
        problem = error instanceof Error ? error.message : String(error);
      }
      if (attempt >= ATTEMPTS) throw new Error(problem);
      await this.pause(wait);
    }
  }

  async byId(id: number): Promise<Details | null> {
    const movie = await this.get<MovieDetails>(`/movie/${String(id)}`, {
      append_to_response: 'credits',
    });
    if (!movie) return null;
    return {
      tmdbId: movie.id,
      title: movie.title,
      originalTitle: movie.original_title ?? movie.title,
      releaseYear: Number(movie.release_date?.slice(0, 4)) || null,
      directors: (movie.credits?.crew ?? [])
        .filter((member) => member.job === 'Director')
        .map((member) => member.name),
      // TMDB says 0 when it doesn't know.
      runtimeMinutes: movie.runtime || null,
      countries: (movie.production_countries ?? []).map((country) => country.name),
      originalLanguage: movie.original_language ?? null,
      genres: (movie.genres ?? []).map((genre) => genre.name),
      posterPath: movie.poster_path ?? null,
      overview: movie.overview ?? '',
    };
  }

  /** Never throws: a film TMDB couldn't answer for comes back `failed`, to be tried again. */
  async lookup(film: LetterboxdFilm): Promise<Metadata> {
    try {
      let match: number | null = null;
      // The year filter misses a film TMDB dates a year off, so without it second.
      for (const year of film.year === null ? [null] : [film.year, null]) {
        const found = await this.get<{ readonly results?: readonly SearchResult[] }>(
          '/search/movie',
          { query: film.title, ...(year === null ? {} : { year: String(year) }) },
        );
        match = chooseMatch(film, found?.results ?? []);
        if (match !== null) break;
      }
      const details = match === null ? null : await this.byId(match);
      return { status: details ? 'ok' : 'none', details };
    } catch {
      return { status: 'failed', details: null };
    }
  }

  /** Looks up each film, a few at a time, handing over each answer as it comes. */
  async lookupAll(
    films: readonly LetterboxdFilm[],
    save: (film: LetterboxdFilm, found: Metadata) => void,
    stopped: () => boolean,
  ): Promise<void> {
    const waiting = [...films];
    let failures = 0;
    const worker = async (): Promise<void> => {
      for (let film = waiting.shift(); film && !stopped(); film = waiting.shift()) {
        const found = await this.lookup(film);
        if (stopped()) return;
        save(film, found);
        failures = found.status === 'failed' ? failures + 1 : 0;
        // TMDB is down or the key is wrong: stop asking, try again another time.
        if (failures >= 8) {
          waiting.length = 0;
          console.error(`films: TMDB isn’t answering (last asked for ${filmName(film)}).`);
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }
}
