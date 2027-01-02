import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  extractEntry,
  readCentralDirectory,
  safeRelativePath,
  ZipError,
  type ZipEntry,
} from '../lab/zip.ts';

/**
 * Letterboxd's account export, read into one list of films. The ZIP goes
 * in exactly as it downloads; six files in it are used and the rest
 * (lists, comments, profile) are never opened. Formats checked
 * against a real export, 2027-01-01 (docs/cinema.md).
 *
 * A film's identity is its Letterboxd link (https://boxd.it/…), the same
 * in every file but one: a diary row's link is that viewing's own, so a
 * viewing finds its film by title and year among the films watched.
 */

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_CSV_BYTES = 10 * 1024 * 1024;
const MAX_ENTRIES = 5000;

export class CinemaError extends Error {
  readonly status: number;
  /** Sent along with the message, for the page to act on. */
  readonly detail: Readonly<Record<string, unknown>>;
  constructor(status: number, message: string, detail: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export interface Viewing {
  readonly watchedOn: string;
  readonly rewatch: boolean;
  /** The diary entry's own link. */
  readonly uri: string;
}

export interface LetterboxdFilm {
  readonly uri: string;
  readonly title: string;
  /** null for a film Letterboxd has no year for. */
  readonly year: number | null;
  readonly watched: boolean;
  /** Half to five stars; null is no rating, which is not zero. */
  readonly rating: number | null;
  readonly ratedOn: string | null;
  readonly liked: boolean;
  /** The day it was added, or null if it isn't on the watchlist. */
  readonly watchlistedOn: string | null;
  /** Oldest first. */
  readonly viewings: readonly Viewing[];
}

/** One review as written, without its markup: shown as text, never as HTML. */
export interface Review {
  /** The review's own link, or the diary entry's: one per review. */
  readonly uri: string;
  /** filmName(). */
  readonly film: string;
  readonly watchedOn: string;
  readonly rewatch: boolean;
  readonly text: string;
  /** Changes when the words do. */
  readonly hash: string;
}

export interface Snapshot {
  /** Ratings in the export's own order, then everything else. */
  readonly films: readonly LetterboxdFilm[];
  /** Diary rows that match no watched film, or more than one: kept out rather than guessed. */
  readonly unmatchedViewings: readonly string[];
  /** Missing from an import made before reviews were read (2027-01-02). */
  readonly reviews?: readonly Review[];
  /** The newest date anywhere in it, YYYY-MM-DD. */
  readonly latest: string;
}

const FILES = {
  watched: 'watched.csv',
  ratings: 'ratings.csv',
  likes: 'likes/films.csv',
  watchlist: 'watchlist.csv',
  diary: 'diary.csv',
} as const;
type FileKey = keyof typeof FILES;
const FILE_KEYS = Object.keys(FILES) as FileKey[];

/** Someone who never wrote a review still has an export. */
const REVIEWS = 'reviews.csv';

/** RFC 4180, as site/src/films reads nothing else: quoted fields, doubled quotes. */
function parseCsv(text: string, file: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const endRow = (): void => {
    row.push(field);
    field = '';
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? '';
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') endRow();
    else if (char !== '\r') field += char;
  }
  if (quoted) throw new CinemaError(422, `${file} is cut off. Download the export again.`);
  endRow();
  return rows;
}

interface Row {
  readonly date: string;
  readonly title: string;
  readonly year: number | null;
  readonly uri: string;
  readonly cell: (column: string) => string;
}

/** Every row of one file, or a refusal naming the row: never a file half-read. */
function readRows(text: string, file: string, extra: readonly string[] = []): Row[] {
  const [header, ...rows] = parseCsv(text.replace(/^\uFEFF/, ''), file);
  const columns = ['Date', 'Name', 'Year', 'Letterboxd URI', ...extra];
  const missing = columns.filter((column) => header?.includes(column) !== true);
  if (!header || missing.length > 0) {
    throw new CinemaError(
      422,
      `${file} isn’t in Letterboxd’s format: it has no ${missing.join(', ')} column.`,
    );
  }
  return rows.map((cells, index) => {
    const cell = (column: string): string => cells[header.indexOf(column)] ?? '';
    const [date, title, year, uri] = [
      cell('Date'),
      cell('Name'),
      cell('Year'),
      cell('Letterboxd URI'),
    ];
    if (
      cells.length !== header.length ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      title.trim() === '' ||
      !/^(\d{4})?$/.test(year) ||
      !/^https:\/\/(boxd\.it|letterboxd\.com)\/\S+$/.test(uri)
    ) {
      throw new CinemaError(422, `Row ${String(index + 2)} of ${file} isn’t a complete film.`);
    }
    return { date, title, year: year === '' ? null : Number(year), uri, cell };
  });
}

function readStars(text: string, file: string, title: string): number | null {
  if (text === '') return null;
  const stars = Number(text);
  if (!(stars >= 0.5 && stars <= 5 && Number.isInteger(stars * 2))) {
    throw new CinemaError(422, `${file} has a rating for ${title} that isn’t half to five stars.`);
  }
  return stars;
}

/** "Title (Year)": what a film is called to the owner, and the site's TMDB cache key. */
export function filmName(film: { readonly title: string; readonly year: number | null }): string {
  return film.year === null ? film.title : `${film.title} (${String(film.year)})`;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** A review's words on one line: Letterboxd allows a little HTML in them. */
export function plainReview(html: string): string {
  return html
    .replace(/<br\s*\/?>|<\/p>|<\/blockquote>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d{1,6})|([a-z]+));/gi, (whole, code?: string, name?: string) =>
      code ? String.fromCodePoint(Number(code)) : (ENTITIES[name?.toLowerCase() ?? ''] ?? whole),
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function readReviews(csv: string): Review[] {
  const reviews = new Map<string, Review>();
  for (const row of readRows(csv, REVIEWS, ['Rewatch', 'Review', 'Watched Date'])) {
    const text = plainReview(row.cell('Review'));
    if (text === '') continue;
    reviews.set(row.uri, {
      uri: row.uri,
      film: filmName(row),
      watchedOn: row.cell('Watched Date') || row.date,
      rewatch: row.cell('Rewatch') === 'Yes',
      text,
      hash: createHash('sha256').update(text).digest('hex').slice(0, 16),
    });
  }
  return [...reviews.values()];
}

export function buildSnapshot(
  files: Readonly<Record<FileKey, string>>,
  reviewsCsv: string | null = null,
): Snapshot {
  const ratings = readRows(files.ratings, FILES.ratings, ['Rating']);
  const likes = readRows(files.likes, FILES.likes);
  const watched = readRows(files.watched, FILES.watched);
  const watchlist = readRows(files.watchlist, FILES.watchlist);
  const diary = readRows(files.diary, FILES.diary, ['Rewatch', 'Watched Date']);

  type Draft = { -readonly [K in keyof LetterboxdFilm]: LetterboxdFilm[K] } & {
    viewings: Viewing[];
  };
  // Keyed by link, so a row listed twice is one film.
  const films = new Map<string, Draft>();
  const film = (row: Row): Draft => {
    let found = films.get(row.uri);
    if (!found) {
      found = {
        uri: row.uri,
        title: row.title,
        year: row.year,
        watched: false,
        rating: null,
        ratedOn: null,
        liked: false,
        watchlistedOn: null,
        viewings: [],
      };
      films.set(row.uri, found);
    }
    return found;
  };
  for (const row of ratings) {
    const entry = film(row);
    // Rated twice: the newer one counts.
    if (entry.ratedOn !== null && entry.ratedOn > row.date) continue;
    entry.rating = readStars(row.cell('Rating'), FILES.ratings, filmName(row));
    entry.ratedOn = row.date;
  }
  for (const row of likes) film(row).liked = true;
  for (const row of watched) film(row).watched = true;
  for (const row of watchlist) film(row).watchlistedOn = row.date;

  const byName = new Map<string, Draft[]>();
  for (const entry of films.values()) {
    if (!entry.watched) continue;
    const key = filmName(entry);
    byName.set(key, [...(byName.get(key) ?? []), entry]);
  }
  const unmatchedViewings: string[] = [];
  const seen = new Set<string>();
  for (const row of diary) {
    if (seen.has(row.uri)) continue;
    seen.add(row.uri);
    const watchedOn = row.cell('Watched Date');
    const [match, another] = byName.get(filmName(row)) ?? [];
    if (!match || another || !/^\d{4}-\d{2}-\d{2}$/.test(watchedOn)) {
      unmatchedViewings.push(filmName(row));
      continue;
    }
    match.viewings.push({ watchedOn, rewatch: row.cell('Rewatch') === 'Yes', uri: row.uri });
  }
  for (const entry of films.values()) {
    entry.viewings.sort((a, b) => a.watchedOn.localeCompare(b.watchedOn));
  }

  if (watched.length === 0) {
    throw new CinemaError(422, 'This export has no watched films in it, so it was refused.');
  }
  const latest = [...ratings, ...likes, ...watched, ...watchlist, ...diary].reduce(
    (newest, row) => (row.date > newest ? row.date : newest),
    '',
  );
  return {
    films: [...films.values()],
    unmatchedViewings,
    reviews: reviewsCsv === null ? [] : readReviews(reviewsCsv),
    latest,
  };
}

/** The files, from the ZIP's top folder (or the one folder a re-zipped export sits in). */
function locate(entries: readonly ZipEntry[]): {
  readonly files: Record<FileKey, ZipEntry>;
  readonly reviews: ZipEntry | undefined;
} {
  const byPath = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (entry.directory) continue;
    const path = safeRelativePath(entry.name);
    if (path === null || entry.symlink) {
      throw new CinemaError(
        422,
        'That ZIP has a file path no Letterboxd export would have. Refused.',
      );
    }
    if (byPath.has(path)) throw new CinemaError(422, `That ZIP has ${path} in it twice. Refused.`);
    byPath.set(path, entry);
  }
  const folders = [...byPath.keys()]
    .filter((path) => path === FILES.watched || /^[^/]+\/watched\.csv$/.test(path))
    .map((path) => path.slice(0, -FILES.watched.length))
    .sort((a, b) => a.length - b.length);
  const folder = folders[0] ?? '';
  const missing = FILE_KEYS.filter((key) => !byPath.has(folder + FILES[key]));
  if (missing.length > 0) {
    throw new CinemaError(
      422,
      missing.length === FILE_KEYS.length
        ? 'That isn’t a Letterboxd export.'
        : `That export is missing ${missing.map((key) => FILES[key]).join(', ')}. Nothing was changed.`,
    );
  }
  return {
    files: Object.fromEntries(
      FILE_KEYS.map((key) => [key, byPath.get(folder + FILES[key])]),
    ) as Record<FileKey, ZipEntry>,
    reviews: byPath.get(folder + REVIEWS),
  };
}

export interface ReadExport {
  readonly sha256: string;
  readonly snapshot: Snapshot;
}

/** Reads one uploaded ZIP. Throws CinemaError with a message for the owner; changes nothing. */
export async function readExport(zip: Buffer): Promise<ReadExport> {
  const dir = await mkdtemp(join(tmpdir(), 'letterboxd-'));
  try {
    const path = join(dir, 'export.zip');
    await writeFile(path, zip, { mode: 0o600 });
    const entries = locate(await readCentralDirectory(path, MAX_ENTRIES));
    const read = async (entry: ZipEntry, name: string): Promise<string> => {
      if (entry.size > MAX_CSV_BYTES) {
        throw new CinemaError(413, `${name} in that ZIP is too big.`);
      }
      const target = join(dir, 'file.csv');
      await rm(target, { force: true });
      await extractEntry(path, entry, target);
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(target));
      } catch {
        throw new CinemaError(422, `${name} isn’t readable text. Download the export again.`);
      }
    };
    const files = {} as Record<FileKey, string>;
    for (const key of FILE_KEYS) files[key] = await read(entries.files[key], FILES[key]);
    const reviews = entries.reviews ? await read(entries.reviews, REVIEWS) : null;
    return {
      sha256: createHash('sha256').update(zip).digest('hex'),
      snapshot: buildSnapshot(files, reviews),
    };
  } catch (error) {
    if (error instanceof ZipError) throw new CinemaError(422, error.message);
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** When an export was made, from Letterboxd's own file name (…-2027-01-01-17-46-utc.zip), or null. */
export function exportedAt(filename: string): string | null {
  const match = /-(\d{4}-\d{2}-\d{2})-(\d{2})-(\d{2})-utc\b/.exec(filename);
  return match ? `${match[1] ?? ''}T${match[2] ?? ''}:${match[3] ?? ''}:00Z` : null;
}
