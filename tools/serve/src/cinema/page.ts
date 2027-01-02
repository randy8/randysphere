/** The two private pages. server.ts asks `isCinemaPath` before any session is checked. */
export const WATCHLIST_PAGE = '/private/watchlist';
export const LETTERBOXD_PAGE = '/private/letterboxd';

export function isCinemaPath(pathname: string): boolean {
  return (
    pathname === WATCHLIST_PAGE ||
    pathname === LETTERBOXD_PAGE ||
    pathname.startsWith('/private/cinema/')
  );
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

/**
 * One empty page each; its script fills it from the JSON API, as the Film
 * Lab's does. The upload page is the lab's upload page: its masthead, its
 * classes, its stylesheet.
 */
export function renderCinemaPage(path: string): string {
  if (path === LETTERBOXD_PAGE) {
    return `${head('Letterboxd', 'lab.css', 'letterboxd.js')}
<body>
<header class="lab-masthead">
  <a class="lab-title" href="${LETTERBOXD_PAGE}">Films</a>
  <nav class="lab-nav">
    <a href="${WATCHLIST_PAGE}">Watchlist</a>
    <a class="active" href="${LETTERBOXD_PAGE}" aria-current="page">Upload</a>
  </nav>
  <a class="lab-quiet" href="/private">Private</a>
</header>
<main id="page">
<noscript><p>This page needs JavaScript.</p></noscript>
</main>
</body>
</html>
`;
  }
  return `${head('Watchlist', 'cinema.css', 'watchlist.js')}
<body>
<main>
<p class="back"><a href="/private">Private</a></p>
<h1>Watchlist</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p class="error" role="alert" data-error hidden></p>
<div id="page"></div>
</main>
</body>
</html>
`;
}
