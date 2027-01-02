import { CinemaError, filmName, type LetterboxdFilm, type Snapshot } from './export.ts';
import { classify, isQueued, NEXT_LIMIT, type Classification } from './library.ts';
import type { Details } from './store.ts';

/**
 * The taste profile and the recommendations (docs/cinema.md). Claude Code
 * reads the reviews and writes the analysis, as a file, on the owner's
 * computer; this checks the file, joins it to what was there and says how
 * far it has fallen behind. Nothing here, or in anything that serves it,
 * asks a model anything.
 *
 * Pure: no database, no files, no network.
 */
export const METHOD = '2027-01';

export const MODES = ['full', 'incremental', 'recommendations', 'watchlist', 'rebuild'] as const;
export type Mode = (typeof MODES)[number];

export const SECTIONS = [
  ['values', 'What you look for'],
  ['against', 'What loses you'],
  ['conditional', 'It depends'],
  ['filmmakers', 'Filmmakers'],
  ['tensions', 'Contradictions'],
  ['evolution', 'How it has changed'],
  ['blind', 'What you haven’t seen'],
] as const;

export const CATEGORIES = [
  ['affinity', 'Closest to you'],
  ['filmmaker', 'Filmmakers you know'],
  ['aesthetic', 'For the look of it'],
  ['hidden', 'Unexpected connections'],
  ['risk', 'Risks worth taking'],
  ['watchlist', 'On your watchlist'],
  ['blind', 'Blind spots'],
] as const;

export const FEEDBACK = [
  ['interested', 'Interested'],
  ['not-interested', 'Not interested'],
  ['seen', 'Already seen'],
  ['because', 'Watched because of this'],
  ['excellent', 'Excellent recommendation'],
  ['poor', 'Poor recommendation'],
] as const;
export type FeedbackMark = (typeof FEEDBACK)[number][0];
/** Saying one takes back the other. */
const OPPOSITES: readonly (readonly [FeedbackMark, FeedbackMark])[] = [
  ['interested', 'not-interested'],
  ['excellent', 'poor'],
];
export const MAX_FEEDBACK_NOTE = 1000;

export interface Feedback {
  readonly marks: readonly FeedbackMark[];
  readonly note: string;
  readonly at: number;
}

/** Words from one review, exactly as written there. */
export interface Quote {
  readonly film: string;
  readonly text: string;
}

export interface Finding {
  readonly section: (typeof SECTIONS)[number][0];
  readonly title: string;
  readonly text: string;
  /** filmName()s of watched films. */
  readonly films: readonly string[];
  readonly quotes: readonly Quote[];
  /** What doesn't fit, or ''. */
  readonly counter: string;
  readonly confidence: 'strong' | 'moderate' | 'tentative';
  /** Whether the reviews say it, or it was worked out from them. */
  readonly basis: 'said' | 'inferred';
}

export interface Recommendation {
  readonly title: string;
  readonly year: number;
  /** For a film not on the watchlist: how its identity was checked. */
  readonly tmdbId: number | null;
  /** Relative to the others on the list, 0 to 100. Not a probability. */
  readonly score: number;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly risk: 'reliable' | 'calculated';
  readonly categories: readonly (typeof CATEGORIES)[number][0][];
  readonly why: string;
  readonly films: readonly string[];
  readonly quotes: readonly Quote[];
  readonly reservations: string;
  /** From TMDB when it was saved; null for one it doesn't have. */
  readonly details?: Details | null;
}

export interface Suggested {
  readonly title: string;
  readonly year: number;
  readonly column: 'next' | 'soon';
  readonly why: string;
}

export interface Evaluation {
  readonly text: readonly string[];
}

export interface TasteDocument {
  readonly summary: readonly string[];
  readonly findings: readonly Finding[];
  readonly evaluation: Evaluation;
  readonly recommendations: readonly Recommendation[];
  readonly priorities: readonly Suggested[];
}

/** What Claude Code writes. A part left out stays as it was. */
export interface TasteFile extends Partial<TasteDocument> {
  /** Review link to mark: see MARK. */
  readonly reviews?: Readonly<Record<string, string>>;
}

/** Enough of an import to tell later what is different. */
export interface Basis {
  /** Watched film's link to its classification. */
  readonly watched: Readonly<Record<string, Classification>>;
  readonly watchlist: readonly string[];
}

export interface TasteRun {
  readonly id: number;
  readonly createdAt: number;
  readonly mode: Mode;
  readonly method: string;
  readonly basis: Basis;
  readonly document: TasteDocument;
}

/**
 * How one review was read: how much it can bear (0 says nothing about the
 * film, 3 argues a case), its tone (sincere, joking, quotation, mixed, log
 * entry), then what it is evidence of (the letters, in docs/cinema.md).
 */
export const MARK = /^[0-3][sjqml][ACDEFGHKLMNOPRSTUVWX]{0,8}$/;

type Marks = ReadonlyMap<string, { readonly hash: string; readonly mark: string }>;

export function basisOf(snapshot: Snapshot): Basis {
  return {
    watched: Object.fromEntries(
      snapshot.films.filter((film) => film.watched).map((film) => [film.uri, classify(film)]),
    ),
    watchlist: snapshot.films.filter(isQueued).map((film) => film.uri),
  };
}

const plain = (title: string): string =>
  title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

/** Finds a recommended film in an export: by name, then by title a year either side. */
export function finder(
  films: readonly LetterboxdFilm[],
): (film: { readonly title: string; readonly year: number }) => LetterboxdFilm | null {
  const byName = new Map(films.map((film) => [filmName(film), film]));
  const byTitle = new Map<string, LetterboxdFilm[]>();
  for (const film of films) {
    byTitle.set(plain(film.title), [...(byTitle.get(plain(film.title)) ?? []), film]);
  }
  return (film) =>
    byName.get(filmName(film)) ??
    byTitle
      .get(plain(film.title))
      ?.find((other) => other.year !== null && Math.abs(other.year - film.year) <= 1) ??
    null;
}

export interface TasteStatus {
  readonly state: 'none' | 'current' | 'stale';
  readonly at: number | null;
  readonly mode: Mode | null;
  readonly total: number;
  readonly analyzed: number;
  readonly fresh: number;
  readonly changed: number;
  readonly removed: number;
  /** Films watched, unwatched, or with another heart or rating since. */
  readonly ratings: number;
  readonly watchlist: number;
  readonly feedback: number;
}

export function statusOf(
  snapshot: Snapshot | null,
  run: TasteRun | null,
  marks: Marks,
  feedback: ReadonlyMap<string, Feedback>,
): TasteStatus {
  const reviews = snapshot?.reviews ?? [];
  const uris = new Set(reviews.map((review) => review.uri));
  const fresh = reviews.filter((review) => !marks.has(review.uri)).length;
  const changed = reviews.filter((review) => {
    const mark = marks.get(review.uri);
    return mark !== undefined && mark.hash !== review.hash;
  }).length;
  const removed = [...marks.keys()].filter((uri) => !uris.has(uri)).length;
  const now = snapshot ? basisOf(snapshot) : { watched: {}, watchlist: [] };
  const was = run?.basis ?? now;
  const ratings = [...new Set([...Object.keys(now.watched), ...Object.keys(was.watched)])].filter(
    (uri) => now.watched[uri] !== was.watched[uri],
  ).length;
  const [before, after] = [new Set(was.watchlist), new Set(now.watchlist)];
  const watchlist =
    was.watchlist.filter((uri) => !after.has(uri)).length +
    now.watchlist.filter((uri) => !before.has(uri)).length;
  return {
    state: run === null ? 'none' : fresh + changed + removed + ratings > 0 ? 'stale' : 'current',
    at: run?.createdAt ?? null,
    mode: run?.mode ?? null,
    total: reviews.length,
    analyzed: reviews.length - fresh - changed,
    fresh,
    changed,
    removed,
    ratings,
    watchlist,
    feedback: run ? [...feedback.values()].filter(({ at }) => at > run.createdAt).length : 0,
  };
}

/** A tap on one of FEEDBACK, on or off. */
export function toggle(marks: readonly FeedbackMark[], mark: unknown, on: unknown): FeedbackMark[] {
  const known = FEEDBACK.find(([key]) => key === mark)?.[0];
  if (known === undefined || typeof on !== 'boolean') {
    throw new CinemaError(400, 'Choose one of the answers.');
  }
  const off = OPPOSITES.find((pair) => pair.includes(known))?.find((other) => other !== known);
  const rest = marks.filter((other) => other !== known && !(on && other === off));
  return on ? [...rest, known] : rest;
}

// ── Checking and joining ────────────────────────────────────────────────────

/** Collects everything wrong, so one run of the command shows all of it. */
class Problems {
  readonly found: string[] = [];
  text(value: unknown, where: string, max: number, empty = false): void {
    if (typeof value !== 'string' || (!empty && value.trim() === '') || value.length > max) {
      this.found.push(`${where}: expected text, at most ${String(max)} characters`);
    }
  }
  one(value: unknown, allowed: readonly string[], where: string): void {
    if (typeof value !== 'string' || !allowed.includes(value)) {
      this.found.push(`${where}: expected one of ${allowed.join(', ')}`);
    }
  }
  list(value: unknown, where: string): readonly unknown[] {
    if (Array.isArray(value)) return value as unknown[];
    this.found.push(`${where}: expected a list`);
    return [];
  }
}
const object = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

export interface Joined {
  readonly document: TasteDocument;
  readonly marks: Map<string, { readonly hash: string; readonly mark: string }>;
  /** Older parts that no longer hold and were dropped. */
  readonly dropped: readonly string[];
}

/** The parts each mode may write, and the ones it must. */
const PARTS: Readonly<
  Record<Mode, { readonly may: readonly string[]; readonly must: readonly string[] }>
> = (() => {
  const all = ['reviews', 'summary', 'findings', 'evaluation', 'recommendations', 'priorities'];
  return {
    full: { may: all, must: all.slice(1) },
    rebuild: { may: all, must: all },
    incremental: { may: all, must: [] },
    recommendations: { may: ['recommendations', 'priorities'], must: ['recommendations'] },
    watchlist: { may: ['priorities'], must: ['priorities'] },
  };
})();

/**
 * Checks a file Claude Code wrote and joins it to the analysis before it,
 * or throws with every problem and nothing changed. Above all: every
 * quotation is in the review it names, every film it leans on was watched,
 * and no film it recommends was.
 */
export function join(options: {
  readonly file: unknown;
  readonly mode: Mode;
  readonly snapshot: Snapshot;
  readonly previous: TasteDocument | null;
  readonly marks: Marks;
  readonly feedback: ReadonlyMap<string, Feedback>;
}): Joined {
  const { mode, snapshot, previous, feedback } = options;
  const input = object(options.file) as TasteFile & Record<string, unknown>;
  const problems = new Problems();
  const reviews = snapshot.reviews ?? [];
  const words = new Map<string, string[]>();
  for (const { film, text } of reviews) words.set(film, [...(words.get(film) ?? []), text]);
  const watched = snapshot.films.filter((film) => film.watched);
  const watchedNames = new Set(watched.map(filmName));
  const findWatched = finder(watched);
  const findQueued = finder(snapshot.films.filter(isQueued));

  const { may, must } = PARTS[mode];
  for (const key of Object.keys(input)) {
    if (!may.includes(key)) problems.found.push(`${key}: not something a ${mode} run writes`);
  }
  for (const key of must) if (!(key in input)) problems.found.push(`${key}: missing`);
  if (previous === null && mode !== 'full' && mode !== 'rebuild') {
    problems.found.push('There is no analysis yet: the first has to be full.');
  }

  // Every review is read, or the run is refused: nothing is skipped quietly.
  const rereads = mode !== 'recommendations' && mode !== 'watchlist';
  const marks = new Map<string, { readonly hash: string; readonly mark: string }>(
    rereads ? [] : options.marks,
  );
  const written = object(input.reviews);
  const known = new Set(reviews.map((review) => review.uri));
  for (const uri of Object.keys(written)) {
    if (!known.has(uri)) problems.found.push(`reviews: ${uri} isn’t in this export`);
  }
  let unread = 0;
  for (const { uri, hash } of reviews) {
    const mark = written[uri];
    const old = mode === 'rebuild' ? undefined : options.marks.get(uri);
    if (typeof mark === 'string' && MARK.test(mark)) marks.set(uri, { hash, mark });
    else if (mark !== undefined)
      problems.found.push(`reviews: ${uri} has a mark that can’t be read`);
    else if (old?.hash === hash) marks.set(uri, old);
    else if (rereads) unread += 1;
  }
  if (unread > 0) problems.found.push(`reviews: ${String(unread)} not read`);

  const verbatim = (quote: Quote): boolean =>
    words.get(quote.film)?.some((text) => text.includes(quote.text)) ?? false;
  const evidence = (entry: Record<string, unknown>, where: string): void => {
    for (const film of problems.list(entry['films'], `${where}, films`)) {
      if (typeof film !== 'string' || !watchedNames.has(film)) {
        problems.found.push(`${where}: ${String(film)} isn’t a watched film`);
      }
    }
    for (const raw of problems.list(entry['quotes'], `${where}, quotes`)) {
      const { film, text } = object(raw);
      if (typeof film !== 'string' || typeof text !== 'string' || text === '') {
        problems.found.push(`${where}: a quotation needs its film and words`);
      } else if (!verbatim({ film, text })) {
        problems.found.push(`${where}: “${text}” isn’t in a review of ${film}`);
      }
    }
  };

  if (input.summary !== undefined) {
    for (const text of problems.list(input.summary, 'summary'))
      problems.text(text, 'summary', 2000);
  }
  if (input.evaluation !== undefined) {
    const { text } = object(input.evaluation);
    for (const line of problems.list(text, 'evaluation')) problems.text(line, 'evaluation', 2000);
  }
  if (input.findings !== undefined) {
    for (const raw of problems.list(input.findings, 'findings')) {
      const entry = object(raw);
      const where = `finding “${String(entry['title'])}”`;
      problems.text(entry['title'], where, 120);
      problems.text(entry['text'], where, 2000);
      problems.text(entry['counter'], `${where}, counter`, 1000, true);
      problems.one(
        entry['section'],
        SECTIONS.map(([key]) => key),
        where,
      );
      problems.one(entry['confidence'], ['strong', 'moderate', 'tentative'], where);
      problems.one(entry['basis'], ['said', 'inferred'], where);
      evidence(entry, where);
    }
  }
  if (input.recommendations !== undefined) {
    const names = new Set<string>();
    let above = 100;
    for (const raw of problems.list(input.recommendations, 'recommendations')) {
      const entry = object(raw);
      const { title, year, tmdbId, score } = entry;
      const where = `${String(title)} (${String(year)})`;
      problems.text(title, where, 300);
      if (!Number.isInteger(year)) problems.found.push(`${where}: no year`);
      problems.text(entry['why'], `${where}, why`, 1500);
      problems.text(entry['reservations'], `${where}, reservations`, 800);
      problems.one(entry['confidence'], ['high', 'medium', 'low'], where);
      problems.one(entry['risk'], ['reliable', 'calculated'], where);
      for (const category of problems.list(entry['categories'], `${where}, categories`)) {
        problems.one(
          category,
          CATEGORIES.map(([key]) => key),
          `${where}, categories`,
        );
      }
      if (typeof score !== 'number' || score < 0 || score > above) {
        problems.found.push(`${where}: scores run from 100 down, in order`);
      } else above = score;
      evidence(entry, where);
      if (names.has(where)) problems.found.push(`${where}: recommended twice`);
      names.add(where);
      const film = { title: String(title), year: Number(year) };
      if (findWatched(film)) problems.found.push(`${where}: already watched`);
      const said = feedback.get(where)?.marks ?? [];
      if (said.includes('seen') || said.includes('not-interested')) {
        problems.found.push(`${where}: already seen, or not wanted`);
      }
      if (!findQueued(film) && !Number.isInteger(tmdbId)) {
        problems.found.push(`${where}: not on the watchlist, so it needs its TMDB number`);
      }
    }
  }
  if (input.priorities !== undefined) {
    let next = 0;
    for (const raw of problems.list(input.priorities, 'priorities')) {
      const { title, year, column, why } = object(raw);
      const where = `${String(title)} (${String(year)})`;
      problems.one(column, ['next', 'soon'], where);
      problems.text(why, `${where}, why`, 400);
      if (column === 'next') next += 1;
      if (!findQueued({ title: String(title), year: Number(year) })) {
        problems.found.push(`${where}: not on the watchlist`);
      }
    }
    if (next > NEXT_LIMIT) problems.found.push(`priorities: Next holds ${String(NEXT_LIMIT)}`);
  }
  if (problems.found.length > 0) {
    throw new CinemaError(422, `Nothing was saved.\n${problems.found.join('\n')}`);
  }

  // What carries over has to hold still: words since edited, films since seen.
  const dropped: string[] = [];
  const held = <T extends { readonly quotes: readonly Quote[] }>(entry: T, where: string): T => {
    const quotes = entry.quotes.filter(verbatim);
    if (quotes.length < entry.quotes.length) dropped.push(`${where}: a quotation no longer there`);
    return { ...entry, quotes };
  };
  const old = previous ?? {
    summary: [],
    findings: [],
    evaluation: { text: [] },
    recommendations: [],
    priorities: [],
  };
  const stillWanted = (film: Recommendation): boolean => {
    const said = feedback.get(filmName(film))?.marks ?? [];
    const out =
      findWatched(film) !== null || said.includes('seen') || said.includes('not-interested');
    if (out) dropped.push(`${filmName(film)}: seen or not wanted`);
    return !out;
  };
  return {
    document: {
      summary: input.summary ?? old.summary,
      evaluation: input.evaluation ?? old.evaluation,
      findings: input.findings ?? old.findings.map((entry) => held(entry, entry.title)),
      recommendations:
        input.recommendations ??
        old.recommendations.filter(stillWanted).map((entry) => held(entry, filmName(entry))),
      priorities: input.priorities ?? old.priorities.filter((film) => findQueued(film) !== null),
    },
    marks,
    dropped,
  };
}

// ── For the pages ───────────────────────────────────────────────────────────

export interface Remembered {
  readonly film: string;
  readonly recommendedOn: number;
  /** In the newest list and not watched yet. */
  readonly listed: boolean;
  /** From Letterboxd, if it was watched since. */
  readonly outcome: { readonly kind: Classification; readonly watchedOn: string | null } | null;
  readonly feedback: Feedback | null;
}

/** Every film ever recommended, newest first, and what came of it. */
export function remembered(
  runs: readonly TasteRun[],
  snapshot: Snapshot | null,
  feedback: ReadonlyMap<string, Feedback>,
): Remembered[] {
  const find = finder((snapshot?.films ?? []).filter((film) => film.watched));
  const first = new Map<string, { at: number; film: Recommendation }>();
  for (const run of runs) {
    for (const film of run.document.recommendations) {
      const name = filmName(film);
      if (!first.has(name)) first.set(name, { at: run.createdAt, film });
    }
  }
  const now = new Set(runs.at(-1)?.document.recommendations.map(filmName));
  return [...first]
    .map(([name, { at, film }]) => {
      const found = find(film);
      return {
        film: name,
        recommendedOn: at,
        listed: now.has(name) && found === null,
        outcome: found && {
          kind: classify(found),
          watchedOn: found.viewings[0]?.watchedOn ?? null,
        },
        feedback: feedback.get(name) ?? null,
      };
    })
    .sort((a, b) => b.recommendedOn - a.recommendedOn);
}
