/** The private film pages. server.ts asks `isCinemaPath` before any session is checked. */
export const WATCHLIST_PAGE = '/private/watchlist';
export const LETTERBOXD_PAGE = '/private/letterboxd';
/** The pages taste.js fills, by path: what Claude Code made of the reviews. */
export const TASTE_PAGES = {
  '/private/watchlist/priorities': ['priorities', 'Priorities'],
  '/private/watchlist/recommendations': ['recommendations', 'Recommendations'],
  '/private/watchlist/taste': ['taste', 'Taste'],
  '/private/watchlist/history': ['history', 'History'],
} as const;
const tastePage = (pathname: string): readonly [string, string] | undefined =>
  Object.hasOwn(TASTE_PAGES, pathname)
    ? TASTE_PAGES[pathname as keyof typeof TASTE_PAGES]
    : undefined;
export const CINEMA_PAGES: readonly string[] = [
  WATCHLIST_PAGE,
  ...Object.keys(TASTE_PAGES),
  LETTERBOXD_PAGE,
];

export function isCinemaPath(pathname: string): boolean {
  return CINEMA_PAGES.includes(pathname) || pathname.startsWith('/private/cinema/');
}

const head = (title: string, stylesheet: string, script: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
<title>Private: ${title}</title>
<link rel="stylesheet" href="/private/cinema/static/${stylesheet}">
<script src="/private/cinema/static/${script}" defer></script>
</head>`;

/** The films' own pages, under the private bar; the Film Lab's masthead. */
const masthead = (path: string): string => {
  const link = (href: string, label: string): string =>
    `<a href="${href}"${href === path ? ' class="active" aria-current="page"' : ''}>${label}</a>`;
  return `<header class="lab-masthead">
  <a class="lab-title" href="${WATCHLIST_PAGE}">Films</a>
  <nav class="lab-nav" aria-label="Films">
    ${link(WATCHLIST_PAGE, 'Watchlist')}
    ${Object.entries(TASTE_PAGES)
      .map(([href, [, label]]) => link(href, label))
      .join('\n    ')}
    ${link(LETTERBOXD_PAGE, 'Upload')}
  </nav>
</header>`;
};

/**
 * One empty page each; its script fills it from the JSON API, as the Film
 * Lab's does. The upload page is the lab's upload page: its classes and its
 * stylesheet. `bar` is the private area's (hub.ts).
 */
export function renderCinemaPage(path: string, bar: string): string {
  if (path === LETTERBOXD_PAGE) {
    return `${head('Letterboxd', 'lab.css', 'letterboxd.js')}
<body>
${bar}
${masthead(path)}
<main id="page">
<noscript><p>This page needs JavaScript.</p></noscript>
</main>
</body>
</html>
`;
  }
  const taste = tastePage(path);
  if (taste) {
    return `${head(taste[1], 'cinema.css', 'taste.js')}
<body>
${bar}
${masthead(path)}
<main>
<h1>${taste[1]}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p class="error" role="alert" data-error hidden></p>
<div id="page" data-view="${taste[0]}"></div>
</main>
</body>
</html>
`;
  }
  return `${head('Watchlist', 'cinema.css', 'watchlist.js')}
<body>
${bar}
${masthead(path)}
<main>
<h1>Watchlist</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p class="error" role="alert" data-error hidden></p>
<div id="page"></div>
</main>
</body>
</html>
`;
}
