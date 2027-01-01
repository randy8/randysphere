/** Where the lab lives; the /private session cookie (Path=/private) covers it. */
export const LAB_HOME = '/private/lab/';

/**
 * Whether a path is the lab's. server.ts checks the session for every such
 * path before the lab sees the request. Kept here, free of the SDK import,
 * so server.ts can ask without loading the lab.
 */
export function isLabPath(pathname: string): boolean {
  return pathname === '/private/lab' || pathname.startsWith(LAB_HOME);
}

/**
 * The lab's one HTML page; static/lab.js renders every view into it from
 * the JSON API. A private tool like the chats and the quiz, so it needs
 * JavaScript (invariant 7 is about the public site).
 */
export function renderLabPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Film Lab</title>
<link rel="stylesheet" href="/private/lab/static/lab.css">
<script src="/private/lab/static/lab.js" defer></script>
</head>
<body>
<header class="lab-masthead">
  <a class="lab-title" href="#/">Film Lab</a>
  <nav class="lab-nav">
    <a href="#/" data-nav="library">Rolls</a>
    <a href="#/queue" data-nav="queue">Queue</a>
    <a href="#/profile" data-nav="profile">Profile</a>
    <a href="#/upload" data-nav="upload">Upload</a>
  </nav>
  <form method="POST" action="/private/logout"><button type="submit" class="lab-quiet">Log out</button></form>
</header>
<main id="lab" aria-live="polite">
  <noscript><p>The Film Lab needs JavaScript.</p></noscript>
</main>
</body>
</html>
`;
}
