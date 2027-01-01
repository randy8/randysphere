import { filmName, type LetterboxdFilm, type Snapshot } from './export.ts';

/**
 * What the export and the owner's own choices add up to. Pure: no
 * database, no files. Classifications are always worked out from
 * Letterboxd's data, never stored, so they can't disagree with it.
 *
 *   Great       watched, heart, five stars   /pictures/
 *   Good        watched, heart, no stars     /pictures/rewatch/
 *   Bad         watched, neither             never public, in any form
 *   Unwatched
 *   Unexpected  anything else                flagged for the owner, never guessed
 */
export type Classification = 'great' | 'good' | 'bad' | 'unwatched' | 'unexpected';

export function classify(film: LetterboxdFilm): Classification {
  if (!film.watched) return film.liked || film.rating !== null ? 'unexpected' : 'unwatched';
  if (film.rating === null) return film.liked ? 'good' : 'bad';
  return film.rating === 5 && film.liked ? 'great' : 'unexpected';
}

export const PRIORITIES = ['next', 'soon', 'someday'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const NEXT_LIMIT = 5;

/** The owner's own record of a film. Outlives its place on the watchlist. */
export interface Local {
  readonly priority: Priority;
  /** Order within Next; kept when the film leaves it. */
  readonly position: number | null;
  readonly intention: string;
  readonly intentionPublic: boolean;
  /** Five stars without a heart: on Pictures (true), off it (false), or undecided (null, off). */
  readonly keep: boolean | null;
}
export const NO_LOCAL: Local = {
  priority: 'someday',
  position: null,
  intention: '',
  intentionPublic: false,
  keep: null,
};
export type Locals = ReadonlyMap<string, Local>;
const localOf = (locals: Locals, film: { readonly uri: string }): Local =>
  locals.get(film.uri) ?? NO_LOCAL;

/** On the watchlist and not watched. A film that is both stays in the data, out of the queue. */
export const isQueued = (film: LetterboxdFilm): boolean =>
  film.watchlistedOn !== null && !film.watched;

export interface Queue {
  /** In the owner's order. More than NEXT_LIMIT only if a film came back to a full Next. */
  readonly next: readonly LetterboxdFilm[];
  /** Newest added first. */
  readonly soon: readonly LetterboxdFilm[];
  readonly someday: readonly LetterboxdFilm[];
}

export function queue(snapshot: Snapshot | null, locals: Locals): Queue {
  const films = (snapshot?.films ?? []).filter(isQueued);
  const level = (priority: Priority): LetterboxdFilm[] =>
    films
      .filter((film) => localOf(locals, film).priority === priority)
      .sort(
        (a, b) =>
          (b.watchlistedOn ?? '').localeCompare(a.watchlistedOn ?? '') ||
          a.title.localeCompare(b.title, 'en') ||
          (a.uri < b.uri ? -1 : 1),
      );
  const position = (film: LetterboxdFilm): number =>
    localOf(locals, film).position ?? Number.MAX_SAFE_INTEGER;
  return {
    next: level('next').sort((a, b) => position(a) - position(b)),
    soon: level('soon'),
    someday: level('someday'),
  };
}

export interface PublishedFilm {
  readonly title: string;
  readonly year: number | null;
  readonly uri: string;
  /** The day it was rated (Pictures) or first watched (rewatch). */
  readonly date?: string;
  /** Only one the owner made public, and only while the film is in Next. */
  readonly intention?: string;
}

/** films/published.json: everything the public pages may know, and nothing else. */
export interface Publication {
  readonly pictures: readonly PublishedFilm[];
  readonly rewatch: readonly PublishedFilm[];
  readonly next: readonly PublishedFilm[];
  readonly soon: readonly PublishedFilm[];
}
export const EMPTY_PUBLICATION: Publication = { pictures: [], rewatch: [], next: [], soon: [] };

const onPictures = (film: LetterboxdFilm, locals: Locals): boolean => {
  const kind = classify(film);
  if (kind === 'great') return true;
  return isMissingHeart(film) && localOf(locals, film).keep === true;
};

/** The one unexpected combination the owner may still publish. */
export const isMissingHeart = (film: LetterboxdFilm): boolean =>
  film.watched && film.rating === 5 && !film.liked;

export function publicationOf(snapshot: Snapshot, locals: Locals): Publication {
  const entry = (film: LetterboxdFilm, date?: string | null): PublishedFilm => ({
    title: film.title,
    year: film.year,
    uri: film.uri,
    ...(date ? { date } : {}),
  });
  const { next, soon } = queue(snapshot, locals);
  return {
    pictures: snapshot.films
      .filter((film) => onPictures(film, locals))
      .map((film) => entry(film, film.ratedOn)),
    rewatch: snapshot.films
      .filter((film) => classify(film) === 'good')
      .map((film) => entry(film, film.viewings[0]?.watchedOn)),
    next: next.slice(0, NEXT_LIMIT).map((film) => {
      const { intention, intentionPublic } = localOf(locals, film);
      return intentionPublic && intention !== '' ? { ...entry(film), intention } : entry(film);
    }),
    soon: soon.map((film) => entry(film)),
  };
}

export const serializePublication = (publication: Publication): string =>
  `${JSON.stringify(publication, null, 2)}\n`;

const PAGES = [
  ['pictures', 'Pictures'],
  ['rewatch', 'Would Rewatch'],
  ['next', 'Up next'],
  ['soon', 'On the horizon'],
] as const;

/** The page a film is on, by link. */
function pagesOf(publication: Publication): Map<string, string> {
  return new Map(
    PAGES.flatMap(([key, label]) =>
      publication[key].map((film): [string, string] => [film.uri, label]),
    ),
  );
}

/** What publishing would change, one line each, in the owner's words. */
export function unpublishedChanges(live: Publication, next: Publication): string[] {
  const before = pagesOf(live);
  const after = pagesOf(next);
  const lines: string[] = [];
  for (const [key, label] of PAGES) {
    for (const film of next[key]) {
      const from = before.get(film.uri);
      if (from === undefined) lines.push(`${filmName(film)}: new on ${label}`);
      else if (from !== label) lines.push(`${filmName(film)}: from ${from} to ${label}`);
    }
  }
  for (const [key, label] of PAGES) {
    for (const film of live[key]) {
      if (!after.has(film.uri)) lines.push(`${filmName(film)}: off ${label}`);
    }
  }
  const order = (publication: Publication): string[] => publication.next.map((film) => film.uri);
  const stayed = (uris: string[], other: string[]): string =>
    uris.filter((uri) => other.includes(uri)).join(' ');
  if (stayed(order(live), order(next)) !== stayed(order(next), order(live))) {
    lines.push('Up next: a new order');
  }
  const words = new Map(live.next.map((film) => [film.uri, film.intention ?? '']));
  for (const film of next.next) {
    const was = words.get(film.uri);
    const now = film.intention ?? '';
    if (was === undefined ? now !== '' : was !== now) {
      lines.push(`${filmName(film)}: ${now === '' ? 'its note comes off' : 'a new note'}`);
    }
  }
  return lines;
}

/**
 * Films already on Pictures that the new export shows with five stars and
 * no heart: they stay, flagged, until the owner decides. An import never
 * takes one off by itself.
 */
export function keepsFrom(before: Publication, after: Snapshot, locals: Locals): string[] {
  const shown = new Set(before.pictures.map((film) => film.uri));
  return after.films
    .filter(
      (film) => isMissingHeart(film) && shown.has(film.uri) && localOf(locals, film).keep === null,
    )
    .map((film) => film.uri);
}

export interface Preview {
  /** Nothing has been imported before: the lists that would be every film are counts only. */
  readonly first: boolean;
  readonly counts: {
    readonly watched: number;
    readonly great: number;
    readonly good: number;
    readonly watchlist: number;
  };
  readonly newlyWatched: readonly string[];
  readonly newlyLiked: readonly string[];
  readonly heartsRemoved: readonly string[];
  readonly ratingsChanged: readonly string[];
  readonly goodToGreat: readonly string[];
  readonly greatToGood: readonly string[];
  readonly watchlistAdded: readonly string[];
  readonly watchlistRemoved: readonly string[];
  /** Off Pictures, whether or not another page takes them. */
  readonly leavingPictures: readonly string[];
  /** Public now, on no public page after. */
  readonly leavingPublic: readonly string[];
  readonly unexpected: readonly string[];
  readonly newlyUnexpected: readonly string[];
  readonly watchedAndListed: readonly string[];
  readonly unresolved: readonly string[];
  /** Why the import needs an explicit yes; empty for a routine one. */
  readonly confirm: readonly string[];
}

const stars = (rating: number | null): string =>
  rating === null ? 'no stars' : `${String(rating)} star${rating === 1 ? '' : 's'}`;

export function describeUnexpected(film: LetterboxdFilm): string {
  const what = film.watched
    ? `${stars(film.rating)}, ${film.liked ? 'a heart' : 'no heart'}`
    : `${film.liked ? 'a heart' : stars(film.rating)}, but not marked watched`;
  return `${filmName(film)}: ${what}`;
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;

export function previewImport(options: {
  readonly before: Snapshot | null;
  readonly after: Snapshot;
  /** What the public pages are set to show now. */
  readonly published: Publication;
  readonly locals: Locals;
  readonly older: boolean;
}): Preview {
  const { before, after, published, locals, older } = options;
  const was = new Map((before?.films ?? []).map((film) => [film.uri, film]));
  const is = new Map(after.films.map((film) => [film.uri, film]));
  const names = (
    test: (film: LetterboxdFilm, previous: LetterboxdFilm | undefined) => boolean,
  ): string[] => after.films.filter((film) => test(film, was.get(film.uri))).map(filmName);
  const gone = (test: (film: LetterboxdFilm) => boolean): LetterboxdFilm[] =>
    (before?.films ?? []).filter(test);
  const kind = (film: LetterboxdFilm | undefined): Classification | undefined =>
    film && classify(film);

  const kept = new Map(locals);
  for (const uri of keepsFrom(published, after, locals)) {
    kept.set(uri, { ...(locals.get(uri) ?? NO_LOCAL), keep: true });
  }
  const next = publicationOf(after, kept);
  const pagesAfter = pagesOf(next);
  const pagesBefore = pagesOf(published);
  const picturesAfter = new Set(next.pictures.map((film) => film.uri));
  const leavingPictures = published.pictures
    .filter((film) => !picturesAfter.has(film.uri))
    .map((film) => {
      const to = pagesAfter.get(film.uri);
      return to === undefined ? filmName(film) : `${filmName(film)}: to ${to}`;
    });

  const unexpected = after.films.filter((film) => classify(film) === 'unexpected');
  const newlyUnexpected = unexpected.filter((film) => {
    const previous = was.get(film.uri);
    return !previous || describeUnexpected(previous) !== describeUnexpected(film);
  });
  const watchlistBefore = gone((film) => film.watchlistedOn !== null);
  const watchlistAfter = after.films.filter((film) => film.watchlistedOn !== null);

  // A title and year on two links: a remake Letterboxd dates alike, or one film listed twice.
  const sameName = new Map<string, number>();
  for (const film of after.films) {
    sameName.set(filmName(film), (sameName.get(filmName(film)) ?? 0) + 1);
  }
  const unresolved = [
    ...[...sameName].filter(([, n]) => n > 1).map(([name]) => `${name}: two films share this name`),
    ...after.films.filter((film) => film.year === null).map((film) => `${film.title}: no year`),
    ...[...new Set(after.unmatchedViewings)].map(
      (name) => `${name}: a diary entry that matches no single watched film`,
    ),
  ];

  const first = before === null;
  return {
    first,
    counts: {
      watched: after.films.filter((film) => film.watched).length,
      great: after.films.filter((film) => classify(film) === 'great').length,
      good: after.films.filter((film) => classify(film) === 'good').length,
      watchlist: watchlistAfter.length,
    },
    newlyWatched: first ? [] : names((film, previous) => film.watched && !previous?.watched),
    newlyLiked: first ? [] : names((film, previous) => film.liked && !previous?.liked),
    heartsRemoved: gone((film) => film.liked && !is.get(film.uri)?.liked).map(filmName),
    ratingsChanged: first
      ? []
      : [
          ...after.films
            .filter((film) => (was.get(film.uri)?.rating ?? null) !== film.rating)
            .map(
              (film) =>
                `${filmName(film)}: ${stars(was.get(film.uri)?.rating ?? null)} to ${stars(film.rating)}`,
            ),
          ...gone((film) => film.rating !== null && !is.has(film.uri)).map(
            (film) => `${filmName(film)}: ${stars(film.rating)} to no stars`,
          ),
        ],
    goodToGreat: names((film, previous) => kind(previous) === 'good' && kind(film) === 'great'),
    greatToGood: names((film, previous) => kind(previous) === 'great' && kind(film) === 'good'),
    watchlistAdded: first
      ? []
      : names((film, previous) => film.watchlistedOn !== null && !previous?.watchlistedOn),
    watchlistRemoved: watchlistBefore
      .filter((film) => !is.get(film.uri)?.watchlistedOn)
      .map((film) => `${filmName(film)}${is.get(film.uri)?.watched ? ': watched' : ''}`),
    leavingPictures,
    leavingPublic: PAGES.flatMap(([key]) => published[key])
      .filter((film) => !pagesAfter.has(film.uri))
      .map((film) => `${filmName(film)}: off ${pagesBefore.get(film.uri) ?? ''}`),
    unexpected: unexpected.map(
      (film) =>
        `${describeUnexpected(film)}. ${picturesAfter.has(film.uri) ? 'Stays on Pictures.' : 'Not public.'}`,
    ),
    newlyUnexpected: newlyUnexpected.map(filmName),
    watchedAndListed: names((film) => film.watched && film.watchlistedOn !== null),
    unresolved,
    confirm: [
      ...(older ? ['This export is older than the one in use.'] : []),
      ...(leavingPictures.length > 0
        ? [`${plural(leavingPictures.length, 'film')} would come off Pictures.`]
        : []),
      ...(newlyUnexpected.length > 0
        ? [`${plural(newlyUnexpected.length, 'rating')} outside your system.`]
        : []),
      ...(watchlistBefore.length > 0 && watchlistAfter.length === 0
        ? ['The watchlist in this export is empty.']
        : []),
    ],
  };
}
