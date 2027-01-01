/**
 * Side projects: apps and ideas on this site that aren't collections and
 * don't earn a place in the masthead. Hand-written; this list is the whole
 * of it, and only what's built goes on it. An entry is served by something
 * other than the Astro build (tools/serve), so this file only links to it.
 */
export interface ConcourseEntry {
  readonly title: string;
  readonly href: string;
  /** A small drawing on the card (pages/concourse/index.astro); absent for none. */
  readonly glyph?: 'board';
}

export const concourse: readonly ConcourseEntry[] = [
  {
    title: 'Trivia',
    href: '/trivia/',
    glyph: 'board',
  },
];
