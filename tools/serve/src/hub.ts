import { CINEMA_PAGES, LETTERBOXD_PAGE, WATCHLIST_PAGE } from './cinema/page.ts';
import type { TasteStatus } from './cinema/taste.ts';
import { LAB_HOME } from './lab/page.ts';

/**
 * Everything behind the scenes, listed once. The hub at /private, the bar
 * across every private page and where a sign-in may lead are all read from
 * TOOLS, so a new tool is one entry here (docs/private.md).
 *
 * This only describes and links. Each page still checks the session itself,
 * in server.ts.
 */
export const SECTIONS = [
  ['photographs', 'Photographs'],
  ['films', 'Films'],
  ['personal', 'Personal'],
  ['site', 'The site'],
  ['apart', 'With their own sign-in'],
  ['computer', 'At the computer'],
] as const;
type Section = (typeof SECTIONS)[number][0];

/** What the tools already know about themselves; null for one this server doesn't run. */
export interface HubState {
  readonly lab: {
    readonly rolls: number;
    readonly unanalyzed: number;
    readonly framesOpen: number;
    readonly standouts: number;
    readonly uploadsFailed: number;
    readonly proposal: boolean;
  } | null;
  readonly films: {
    readonly lastImport: number | null;
    readonly next: number;
    readonly soon: number;
    readonly someday: number;
    readonly unpublished: number;
    readonly taste: TasteStatus;
  } | null;
  readonly notes: number;
}

export interface PrivateTool {
  readonly section: Section;
  readonly name: string;
  readonly about: string;
  /** Where it is, or for one that only runs on the computer, `command`. */
  readonly href?: string;
  readonly command?: string;
  /** In the bar, under this name, and current on any path starting with one of these. */
  readonly bar?: { readonly label: string; readonly current: readonly string[] };
  /** One line on how things stand. */
  readonly status?: (state: HubState) => string | null;
  /** Something waiting for the owner. */
  readonly pending?: (state: HubState) => string | null;
}

const count = (n: number, one: string, many = `${one}s`): string =>
  `${String(n)} ${n === 1 ? one : many}`;
const some = (n: number | undefined, text: (n: number) => string): string | null =>
  n === undefined || n === 0 ? null : text(n);
const day = (ms: number): string =>
  new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });

/** What the film analysis hasn't caught up with. */
const waiting = (taste: TasteStatus): string | null =>
  taste.state !== 'stale'
    ? null
    : (some(taste.fresh + taste.changed, (n) => `${count(n, 'review')} to read`) ??
      some(taste.ratings, (n) => `${count(n, 'film')} rated since`) ??
      'Out of date');

export const TOOLS: readonly PrivateTool[] = [
  {
    section: 'photographs',
    name: 'Film Lab',
    about: 'Every roll, with Lightroom recommendations and your reviews.',
    href: LAB_HOME,
    bar: { label: 'Film Lab', current: ['/private/lab'] },
    status: ({ lab }) => lab && count(lab.rolls, 'roll'),
    pending: ({ lab }) => some(lab?.unanalyzed, (n) => `${count(n, 'roll')} not analyzed`),
  },
  {
    section: 'photographs',
    name: 'Selection',
    about: 'What’s on the site, what could be, and the front page’s photograph.',
    href: `${LAB_HOME}#/selection`,
    pending: ({ lab }) => some(lab?.standouts, (n) => `${count(n, 'standout')} to decide`),
  },
  {
    section: 'photographs',
    name: 'Editing queue',
    about: 'Analyzed frames, most urgent first.',
    href: `${LAB_HOME}#/queue`,
    pending: ({ lab }) => some(lab?.framesOpen, (n) => `${count(n, 'frame')} to decide`),
  },
  {
    section: 'photographs',
    name: 'Editing profile',
    about: 'What the Film Lab has learned about how you edit.',
    href: `${LAB_HOME}#/profile`,
    pending: ({ lab }) => (lab?.proposal ? 'A proposed change to read' : null),
  },
  {
    section: 'photographs',
    name: 'Upload a roll',
    about: 'A ZIP or the scans, from a phone or a computer.',
    href: `${LAB_HOME}#/upload`,
    pending: ({ lab }) => some(lab?.uploadsFailed, (n) => `${count(n, 'upload')} failed`),
  },
  {
    section: 'photographs',
    name: 'Every photograph',
    about: 'The whole archive, published or not, newest batch first. Unlisted.',
    href: '/exposures/archives/',
  },
  {
    section: 'films',
    name: 'Watchlist',
    about: 'Next, Soon and Someday, notes, and Pick for me.',
    href: WATCHLIST_PAGE,
    bar: { label: 'Films', current: [WATCHLIST_PAGE, LETTERBOXD_PAGE] },
    status: ({ films }) =>
      films &&
      `${String(films.next)} next, ${String(films.soon)} soon, ${String(films.someday)} someday`,
    pending: ({ films }) =>
      some(films?.unpublished, (n) => `${count(n, 'change')} public at the next deploy`),
  },
  {
    section: 'films',
    name: 'Recommendations',
    about: 'Films you haven’t seen, and what your own reviews say for them.',
    href: `${WATCHLIST_PAGE}/recommendations`,
    status: ({ films }) =>
      films && (films.taste.at === null ? 'Not analyzed yet' : `Analyzed ${day(films.taste.at)}`),
    pending: ({ films }) => films && waiting(films.taste),
  },
  {
    section: 'films',
    name: 'Taste',
    about: 'A critical reading of everything you’ve written about films.',
    href: `${WATCHLIST_PAGE}/taste`,
    status: ({ films }) =>
      films &&
      `${films.taste.analyzed.toLocaleString('en-US')} of ${films.taste.total.toLocaleString('en-US')} reviews read`,
  },
  {
    section: 'films',
    name: 'Upload from Letterboxd',
    about: 'The export ZIP, imported in one step.',
    href: LETTERBOXD_PAGE,
    status: ({ films }) =>
      films &&
      (films.lastImport === null ? 'Nothing imported yet' : `Last ${day(films.lastImport)}`),
  },
  {
    section: 'personal',
    name: 'Notes',
    about: 'Dated entries, some with photographs.',
    href: '/private/notes',
    bar: { label: 'Notes', current: ['/private/notes'] },
    status: ({ notes }) => count(notes, 'entry', 'entries'),
  },
  {
    section: 'site',
    name: 'Site status',
    about: 'Health, deploys and speed.',
    href: '/system',
  },
  {
    section: 'site',
    name: 'Services',
    about: 'What runs on the server. Opens only on your own Tailscale devices.',
    href: '/infra',
  },
  { section: 'apart', name: 'Family', about: 'The family chat.', href: '/family/' },
  { section: 'apart', name: 'Disc', about: 'The other chat.', href: '/disc/' },
  {
    section: 'apart',
    name: 'Trivia',
    about: 'Host a game, or write one with its edit key.',
    href: '/trivia/',
  },
  {
    section: 'computer',
    name: 'Photo editor',
    about: 'Tags, hearts, captions, Selected Work and rotation.',
    command: 'pnpm run edit',
  },
  {
    section: 'computer',
    name: 'Recipe import',
    about: 'An Instagram Reel into a reviewed recipe.',
    command: 'pnpm recipes:import',
  },
  {
    section: 'computer',
    name: 'Chat accounts',
    about: 'Members, passwords and backups.',
    command: 'pnpm family list, pnpm disc list',
  },
  {
    section: 'computer',
    name: 'Trivia library',
    about: 'Episodes, results and rooms.',
    command: 'pnpm quiz episodes',
  },
  {
    section: 'computer',
    name: 'Deploy',
    about: 'Publishes photographs, films and code.',
    command: 'pnpm deploy',
  },
];

/** The pages a sign-in may lead to: an allowlist, so the login can't be an open redirect. */
export const PRIVATE_PAGES: readonly string[] = [
  ...new Set([
    ...TOOLS.flatMap(({ href }) =>
      href?.startsWith('/private') ? (href.split('#')[0] ?? '') : [],
    ),
    ...CINEMA_PAGES,
  ]),
];

/**
 * The bar across the top of every private page. Its colors are the page's
 * own (--ink, --muted, --rule, --sans): every private stylesheet names them
 * alike. Public pages never have it.
 */
export function privateBar(pathname: string): string {
  const link = (href: string, label: string, current: boolean): string =>
    `<a href="${href}"${current ? ' aria-current="page"' : ''}>${label}</a>`;
  const tools = TOOLS.flatMap(({ href, bar }) =>
    bar && href
      ? link(
          href,
          bar.label,
          bar.current.some((path) => pathname.startsWith(path)),
        )
      : [],
  );
  // Wide screens have room for all of it, always to hand, down the left.
  const rail = SECTIONS.map(([key, title]) => {
    const links = TOOLS.filter((tool) => tool.section === key && tool.href).map(
      ({ href = '', name }) => `<li>${link(href, name, href === pathname)}</li>`,
    );
    return links.length === 0 ? '' : `<h2>${title}</h2><ul>${links.join('')}</ul>`;
  }).join('');
  return `<style>
.private-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0 1.25rem;
  padding: 0 clamp(1rem, 3vw, 2rem); border-bottom: 1px solid var(--rule);
  font: 1rem/1.5 Newsreader, Georgia, serif; color: var(--muted); }
.private-bar a, .private-bar button { display: inline-flex; align-items: center; min-height: 2.75rem;
  padding: 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: none; cursor: pointer; }
.private-bar a:hover, .private-bar button:hover { color: var(--ink); background: none; }
.private-bar a[aria-current] { color: #a32a1c; font-style: italic; }
.private-bar form { margin: 0 0 0 auto; }
.private-short { display: flex; flex-wrap: wrap; gap: 0 1.25rem; }
.private-rail { display: none; }
@media (min-width: 64rem) {
  body { padding-left: 14rem; }
  .private-bar { position: fixed; inset: 0 auto 0 0; z-index: 10; width: 14rem; overflow-y: auto;
    flex-flow: column nowrap; align-items: stretch; gap: 0; padding: 1.25rem 1.25rem 1rem;
    border: 0; border-right: 1px solid var(--rule); background: var(--paper); }
  .private-bar a, .private-bar button { min-height: 0; padding: 0.1875rem 0; }
  .private-short { display: none; }
  .private-bar > a { font-size: 1.375rem; color: var(--ink); }
  .private-rail { display: block; }
  .private-rail h2 { margin: 1.125rem 0 0.25rem; padding-bottom: 0.1875rem; border-bottom: 1px solid var(--rule);
    font: italic 400 0.9375rem/1.5 Newsreader, Georgia, serif; }
  .private-rail ul { margin: 0; padding: 0; list-style: none; }
  .private-rail a { color: var(--ink); }
  .private-bar form { margin: auto 0 0; padding-top: 1rem; }
}
@media (prefers-color-scheme: dark) { .private-bar a[aria-current] { color: #e0796b; } }
</style>
<nav class="private-bar" aria-label="Private">
  ${link('/private', 'Private', pathname === '/private')}
  <div class="private-short">${tools.join('')}</div>
  <div class="private-rail">${rail}</div>
  <form method="POST" action="/private/logout"><button type="submit">Log out</button></form>
</nav>`;
}

/** What's waiting for the owner, the count leading: "72 frames to decide". */
export function renderWaiting(state: HubState): string {
  const rows = TOOLS.flatMap(({ name, href, pending }) => {
    const text = pending?.(state);
    if (!text || !href) return [];
    const [, number = '', rest = text] = /^([\d,]+) (.+)$/.exec(text) ?? [];
    return `<li><a href="${href}"><b>${number}</b><span>${rest}</span><i>${name}</i></a></li>`;
  });
  return rows.length === 0
    ? '<p class="hub-clear">Nothing is waiting.</p>'
    : `<ul class="waiting">${rows.join('\n')}</ul>`;
}

/** The hub's index: every tool, by section. */
export function renderIndex(state: HubState): string {
  return SECTIONS.map(([key, title]) => {
    const rows = TOOLS.filter((tool) => tool.section === key).map((tool) => {
      const name = tool.href
        ? `<a href="${tool.href}">${tool.name}</a>`
        : `${tool.name} <code>${tool.command ?? ''}</code>`;
      const pending = tool.pending?.(state);
      const status = tool.status?.(state);
      const facts = [
        status ? `<span>${status}</span>` : '',
        pending ? `<strong>${pending}</strong>` : '',
      ].filter(Boolean);
      return `    <li>
      <p class="hub-name">${name}</p>
      <p class="hub-about">${tool.about}</p>${
        facts.length > 0 ? `\n      <p class="hub-facts">${facts.join(' · ')}</p>` : ''
      }
    </li>`;
    });
    return `<section class="hub">
  <h2>${title}</h2>
  <ul>
${rows.join('\n')}
  </ul>
</section>`;
  }).join('\n');
}
