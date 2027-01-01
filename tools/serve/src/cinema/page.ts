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

/** One empty page each; its script fills it from the JSON API, as the Film Lab's does. */
export function renderCinemaPage(path: string): string {
  const [title, script] =
    path === WATCHLIST_PAGE ? ['Watchlist', 'watchlist.js'] : ['Letterboxd', 'letterboxd.js'];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="same-origin">
<title>Private: ${title}</title>
<link rel="stylesheet" href="/private/cinema/static/cinema.css">
<script src="/private/cinema/static/${script}" defer></script>
</head>
<body>
<main>
<p class="back"><a href="/private">Private</a></p>
<h1>${title}</h1>
<noscript><p>This page needs JavaScript.</p></noscript>
<p class="error" role="alert" data-error hidden></p>
<div id="page"></div>
</main>
</body>
</html>
`;
}
