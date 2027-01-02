import { privateBar, renderIndex, renderWaiting, type HubState } from './hub.ts';
import type { Note } from './notes.ts';

/**
 * The private area's own tiny stylesheet — copied from the values in
 * site/src/styles/base.css (paper/ink/muted/rule/serif) rather than linked
 * to the public build's hashed CSS asset, which would be fragile to
 * reference from a process that never runs the Astro build itself. A small
 * duplication of design tokens is cheaper than that coupling.
 */
const STYLE = `
  @font-face {
    font-family: 'Newsreader'; font-weight: 200 800; font-display: swap;
    src: url('/fonts/newsreader-variable.woff2') format('woff2');
  }
  :root {
    --paper: #fdfcf9; --ink: #16130f; --muted: #7c7364; --rule: #d9d4ca;
    --serif: 'Newsreader', 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif;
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
  main { max-width: 46rem; margin: 0 auto; padding: 2.5rem clamp(1rem, 3vw, 2rem) 6rem; }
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
  main:has(.hub) { max-width: 78rem; margin: 0; }
  main:has(.hub) h1 { font-size: 1.875rem; font-weight: 400; letter-spacing: -0.03em; line-height: 1; margin: 0 0 0.75rem; }
  .waiting { list-style: none; margin: 0 0 3rem; padding: 0; border-bottom: 1px solid var(--rule); }
  .waiting a { display: grid; grid-template-columns: 6rem 1fr auto; align-items: baseline; gap: 1rem;
    padding: 0.5rem 0; border-top: 1px solid var(--rule); text-decoration: none; }
  .waiting b { font-size: 2rem; font-weight: 300; line-height: 1; letter-spacing: -0.04em; }
  .waiting span { font-size: 1.25rem; }
  .waiting i, .hub-clear { color: var(--muted); }
  .waiting a:hover :is(b, span) { color: #a32a1c; }
  .hub { display: grid; grid-template-columns: 11rem 1fr; gap: 0 1.5rem;
    border-top: 1px solid var(--rule); padding: 0.375rem 0; }
  .hub h2 { font-size: 1rem; font-weight: 400; font-style: italic; margin: 0; padding: 0.25rem 0; color: var(--muted); }
  .hub ul { list-style: none; margin: 0; padding: 0; }
  .hub li { display: grid; grid-template-columns: 14rem 1fr auto; gap: 0 1rem; align-items: baseline; padding: 0.25rem 0; }
  .hub p { margin: 0; }
  .hub-name { font-size: 1.0625rem; }
  .hub-name a { text-decoration-color: var(--rule); text-underline-offset: 0.2em; }
  .hub-name a:hover { text-decoration-color: currentColor; }
  .hub-name code { display: block; font-size: 0.8125rem; color: var(--muted); }
  .hub-about, .hub-facts { font-size: 0.9375rem; color: var(--muted); }
  .hub-facts strong { font-weight: 500; color: var(--ink); }
  @media (max-width: 48rem) {
    .hub, .hub li { grid-template-columns: 1fr; }
    .hub li { padding: 0.4rem 0; }
    .hub-name a { display: inline-block; padding: 0.3rem 0; }
    .waiting a { grid-template-columns: 4rem 1fr; }
    .waiting i { display: none; }
  }
`;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** `path` is the signed-in page it is, for the bar; the password gate has none. */
function shell(title: string, body: string, path: string | null = null): string {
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
${path === null ? '' : privateBar(path)}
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
 * goes instead of /private (server.ts allows only pages in hub.ts). The
 * script carries a place inside the Film Lab (#/roll/…) through the sign-in,
 * which the server never sees.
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
<script>document.querySelector('.gate').action += location.hash;</script>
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

/** /private: the index of everything behind the scenes (hub.ts). */
export function renderHub(state: HubState): string {
  return shell(
    'Private',
    `<h1>Waiting</h1>\n${renderWaiting(state)}\n<h1>Everything</h1>\n${renderIndex(state)}`,
    '/private',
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
<h1>Notes</h1>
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
    '/private/notes',
  );
}
