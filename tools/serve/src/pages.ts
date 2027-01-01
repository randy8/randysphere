import type { Note } from './notes.ts';

/**
 * The private area's own tiny stylesheet — copied from the values in
 * site/src/styles/base.css (paper/ink/muted/rule/serif) rather than linked
 * to the public build's hashed CSS asset, which would be fragile to
 * reference from a process that never runs the Astro build itself. A small
 * duplication of design tokens is cheaper than that coupling.
 */
const STYLE = `
  :root {
    --paper: #f6f1e6; --ink: #16130f; --muted: #7c7364; --rule: #ddd3c0;
    --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif;
    --sans: ui-sans-serif, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root { --paper: #0d0c09; --ink: #ece6d8; --muted: #948a76; --rule: #262219; }
  }
  * { box-sizing: border-box; }
  html { background: var(--paper); color-scheme: light dark; }
  body {
    margin: 0; background: var(--paper); color: var(--ink);
    font-family: var(--serif); line-height: 1.5;
  }
  main { max-width: 40rem; margin: 0 auto; padding: 4rem 1.5rem 6rem; }
  h1 { font-size: 1.75rem; font-weight: 500; margin: 0 0 1.5rem; }
  a { color: inherit; }
  form.gate { display: flex; gap: 0.6rem; }
  input[type='password'] {
    flex: 1; font: inherit; font-size: 1rem; padding: 0.6rem 0.75rem;
    border: 1px solid var(--rule); background: transparent; color: var(--ink);
    border-radius: 3px;
  }
  button {
    font: inherit; font-size: 0.95rem; padding: 0.6rem 1rem; cursor: pointer;
    border: 1px solid var(--ink); background: var(--ink); color: var(--paper);
    border-radius: 3px;
  }
  .error { color: #a3372f; margin: 0 0 1rem; font-size: 0.9rem; }
  .private-header {
    display: flex; align-items: baseline; justify-content: space-between;
    gap: 1rem; margin-bottom: 1.5rem;
  }
  .private-header form button, .quiet-button {
    background: none; color: var(--muted); border: none; font-size: 0.85rem;
    padding: 0; text-decoration: underline;
  }
  .private-filter {
    display: flex; gap: 1.25rem; margin: 0 0 2.5rem; padding: 0; list-style: none;
    font-family: var(--sans); font-size: 0.85rem; text-transform: uppercase;
    letter-spacing: 0.04em; color: var(--muted);
  }
  .private-filter a { text-decoration: none; border-bottom: 1px solid transparent; cursor: pointer; }
  .private-filter a.active { color: var(--ink); border-bottom-color: var(--ink); }
  .private-entries { list-style: none; margin: 0; padding: 0; }
  .private-entry { padding: 1.1rem 0; border-top: 1px solid var(--rule); }
  .private-entry:last-child { border-bottom: 1px solid var(--rule); }
  .private-entry time {
    display: block; font-family: var(--sans); font-size: 0.75rem;
    color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em;
    margin-bottom: 0.35rem;
  }
  .private-entry p { margin: 0; font-size: 1.05rem; }
  .private-entry img {
    display: block; max-width: 100%; height: auto; margin-top: 0.75rem;
    border-radius: 2px;
  }
  .private-empty { color: var(--muted); }
  .private-back { font-family: var(--sans); font-size: 0.85rem; color: var(--muted); margin: 0 0 0.5rem; }
  .hub { border-top: 1px solid var(--rule); padding: 1.25rem 0 1.5rem; }
  .hub h2 { font-size: 1.2rem; font-weight: 500; margin: 0 0 0.25rem; }
  .hub p { margin: 0 0 0.5rem; }
  .hub .hub-note { font-family: var(--sans); font-size: 0.85rem; color: var(--muted); }
  .hub-links { display: flex; flex-wrap: wrap; gap: 0 1.5rem; margin: 0; padding: 0; list-style: none; }
  .hub-links a { display: inline-block; padding: 0.4rem 0; }
`;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

/**
 * The password gate; `message` is a plain-text notice above the field (a
 * wrong password, a lockout), or null. `next` is where a successful login
 * goes instead of /private (server.ts allows only the Film Lab).
 */
export function renderGate(message: string | null, next: string | null = null): string {
  return shell(
    'Private',
    `
<h1>Private</h1>
${message === null ? '' : `<p class="error" role="alert">${escapeHtml(message)}</p>`}
<form class="gate" method="POST" action="/private/login">
  ${next === null ? '' : `<input type="hidden" name="next" value="${escapeHtml(next)}">`}
  <input type="password" name="password" aria-label="Password" autofocus autocomplete="current-password">
  <button type="submit">Enter</button>
</form>
`,
  );
}

function formatDate(date: string): string {
  // Left as-authored ("2026-08-08" or a full timestamp) rather than
  // reformatted — this is a private notebook for one reader who wrote the
  // dates themselves, not a public page that needs a polished date format.
  return date;
}

function renderEntry(note: Note): string {
  const photo = note.photo
    ? `<img src="/private/photos/${encodeURIComponent(note.photo)}" alt="" loading="lazy">`
    : '';
  return `<li class="private-entry" data-joy="${String(note.joy)}" data-photo="${String(note.photo !== null)}">
  <time>${escapeHtml(formatDate(note.date))}</time>
  <p>${escapeHtml(note.text)}</p>
  ${photo}
</li>`;
}

const LOG_OUT =
  '<form method="POST" action="/private/logout"><button type="submit" class="quiet-button">Log out</button></form>';

/**
 * /private: the owner's one page for running the site. Each tool keeps its
 * own page; this only links to them. `films` is one line on the watchlist
 * and what isn't published yet (cinema/cinema.ts), or null without it.
 */
export function renderHub(films: string | null): string {
  return shell(
    'Private',
    `
<div class="private-header">
  <h1>Private</h1>
  ${LOG_OUT}
</div>
<section class="hub">
  <h2>Film Lab</h2>
  <ul class="hub-links">
    <li><a href="/private/lab/#/upload">Upload a roll</a></li>
    <li><a href="/private/lab/">Rolls</a></li>
    <li><a href="/private/lab/#/queue">Editing queue</a></li>
  </ul>
</section>
<section class="hub">
  <h2>Pictures</h2>
  ${films === null ? '' : `<p class="hub-note">${escapeHtml(films)}</p>`}
  <ul class="hub-links">
    <li><a href="/private/watchlist">Watchlist</a></li>
    <li><a href="/private/letterboxd">Upload Letterboxd export</a></li>
    <li><a href="/pictures/">Pictures</a></li>
  </ul>
</section>
<section class="hub">
  <h2>Everything else</h2>
  <ul class="hub-links">
    <li><a href="/private/notes">Notes</a></li>
    <li><a href="/system">Site status</a></li>
    <li><a href="/exposures/archives/">Every photograph</a></li>
  </ul>
</section>
`,
  );
}

export function renderArchive(notes: readonly Note[]): string {
  const entries =
    notes.length > 0
      ? `<ul class="private-entries">${notes.map(renderEntry).join('\n')}</ul>`
      : '<p class="private-empty">Nothing here yet.</p>';

  return shell(
    'Private — Notes',
    `
<p class="private-back"><a href="/private">Private</a></p>
<div class="private-header">
  <h1>Notes</h1>
  ${LOG_OUT}
</div>
<nav>
  <ul class="private-filter" data-private-filter>
    <li><a href="#" data-filter="all" class="active">All</a></li>
    <li><a href="#" data-filter="joy">Joys</a></li>
    <li><a href="#" data-filter="photo">Photos</a></li>
  </ul>
</nav>
${entries}
<script>
(function () {
  var nav = document.querySelector('[data-private-filter]');
  if (!nav) return;
  var links = nav.querySelectorAll('a');
  var items = document.querySelectorAll('.private-entry');
  nav.addEventListener('click', function (event) {
    var link = event.target.closest('a[data-filter]');
    if (!link) return;
    event.preventDefault();
    links.forEach(function (l) { l.classList.toggle('active', l === link); });
    var filter = link.dataset.filter;
    items.forEach(function (item) {
      var show = filter === 'all'
        || (filter === 'joy' && item.dataset.joy === 'true')
        || (filter === 'photo' && item.dataset.photo === 'true');
      item.style.display = show ? '' : 'none';
    });
  });
})();
</script>
`,
  );
}
