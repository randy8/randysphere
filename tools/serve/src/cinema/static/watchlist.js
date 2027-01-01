/* /private/watchlist. Titles and notes come from outside: textContent only. */
(function () {
  const page = document.getElementById('page');
  const error = document.querySelector('[data-error]');
  const LEVELS = [
    ['next', 'Next'],
    ['soon', 'Soon'],
    ['someday', 'Someday'],
  ];
  const IMAGE = 'https://image.tmdb.org/t/p/';
  let films = new Map();
  let next = [];
  let level = '';

  /** el('p', {class: 'x', onclick: f}, 'text', node…) */
  function el(tag, attributes, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes || {})) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (typeof value === 'boolean') node.toggleAttribute(key, value);
      else if (value !== null && value !== undefined) node.setAttribute(key, value);
    }
    node.append(...children.filter((child) => child !== null && child !== undefined));
    return node;
  }
  const named = (film) => film.title + (film.year ? ' (' + film.year + ')' : '');
  const time = (minutes) =>
    minutes ? (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + (minutes % 60) + 'm' : '';
  const credits = (film) =>
    [film.directors.join(', '), time(film.runtime)].filter(Boolean).join(' · ');

  async function call(action, body) {
    const response = await fetch(
      '/private/cinema/api/' + action,
      body && {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (response.status === 401) {
      location.reload();
      return new Promise(() => {});
    }
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { full: data.full });
    return data;
  }
  function fail(problem) {
    error.textContent = problem.message || 'That didn’t work. Try again.';
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  }

  // One change at a time, in the order tapped.
  let last = Promise.resolve();
  function save(action, body) {
    last = last
      .catch(() => {})
      .then(() => call(action, body))
      .then((data) => {
        error.hidden = true;
        next = data.next;
        showNext();
        showUnpublished(data.unpublished);
      });
    return last;
  }

  // ── Changes not published yet ───────────────────────────────────────────

  const changes = el('details', { 'data-unpublished': '' });
  function showUnpublished(lines) {
    changes.hidden = lines.length === 0;
    changes.replaceChildren(
      el(
        'summary',
        {},
        lines.length + (lines.length === 1 ? ' change' : ' changes') + ' not published yet',
      ),
      el('ul', { class: 'note' }, ...lines.map((line) => el('li', {}, line))),
      el('p', { class: 'note' }, 'They go public with the next deploy.'),
    );
  }

  // ── Next, in order ──────────────────────────────────────────────────────

  const nextList = el('ol', { class: 'next', 'data-next': '' });
  const nextNote = el('p', { class: 'note' });
  function showNext() {
    const held = document.activeElement && document.activeElement.dataset.move;
    nextList.replaceChildren(
      ...next.map((uri, index) => {
        const film = films.get(uri);
        const arrow = (by, text, disabled) =>
          el(
            'button',
            {
              type: 'button',
              disabled,
              'data-move': uri + by,
              'aria-label': 'Move ' + film.title + ' ' + by,
              onclick: () => save('move', { uri, by }).catch(fail),
            },
            text,
          );
        return el(
          'li',
          {},
          el('span', { class: 'number' }, String(index + 1)),
          el('span', { class: 'name' }, named(film)),
          arrow('up', '↑', index === 0),
          arrow('down', '↓', index === next.length - 1),
        );
      }),
    );
    nextNote.textContent =
      next.length === 0
        ? 'Nothing here yet. Mark up to five films Next, below.'
        : next.length > 5
          ? 'Next holds five, and a film came back to your watchlist. Only the first five are public: move one to Soon.'
          : '';
    nextNote.hidden = nextNote.textContent === '';
    // Rebuilt under the finger: give a keyboard its place back.
    if (held) {
      const again = nextList.querySelector('[data-move="' + held + '"]');
      if (again) {
        if (again.disabled) again.parentElement.querySelector('button:not(:disabled)')?.focus();
        else again.focus();
      }
    }
  }

  // ── One film ────────────────────────────────────────────────────────────

  const rows = new Map();
  function mark(film, priority) {
    film.priority = priority;
    for (const button of rows.get(film.uri).querySelectorAll('.levels button')) {
      button.setAttribute('aria-pressed', String(button.dataset.level === priority));
    }
  }
  function setLevel(film, priority, replace) {
    const before = film.priority;
    if (before === priority) return;
    mark(film, priority);
    save('priority', { uri: film.uri, priority, replace }).then(
      () => {
        if (replace) mark(films.get(replace), 'soon');
      },
      (problem) => {
        if (film.priority === priority) mark(film, before);
        if (problem.full) askWhichLeaves(film, problem.full);
        else fail(problem);
      },
    );
  }

  const dialog = el('dialog', { 'aria-labelledby': 'dialog-title' });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  function open(...content) {
    dialog.replaceChildren(...content);
    if (!dialog.open) dialog.showModal();
  }
  const closeButton = (text) =>
    el('button', { type: 'button', class: 'quiet', onclick: () => dialog.close() }, text);

  function askWhichLeaves(film, full) {
    open(
      el('h2', { id: 'dialog-title' }, 'Next is full'),
      el('p', {}, 'Which film moves to Soon to make room for ' + named(film) + '?'),
      el(
        'ul',
        { class: 'choices', 'data-full': '' },
        ...full.map((other) =>
          el(
            'li',
            {},
            el(
              'button',
              {
                type: 'button',
                onclick: () => {
                  dialog.close();
                  setLevel(film, 'next', other.uri);
                },
              },
              other.name,
            ),
          ),
        ),
      ),
      closeButton('None of them'),
    );
  }

  function noteEditor(film, shown, toggle) {
    const text = el('textarea', {
      rows: '2',
      maxlength: '200',
      'aria-label': 'Why you want to see ' + film.title,
    });
    text.value = film.intention;
    const shared = el('input', { type: 'checkbox' });
    shared.checked = film.intentionPublic;
    const editor = el(
      'form',
      {
        class: 'editor',
        hidden: true,
        onsubmit: (event) => {
          event.preventDefault();
          const intention = text.value.replace(/\s+/g, ' ').trim();
          const isPublic = shared.checked && intention !== '';
          save('intention', { uri: film.uri, text: intention, public: isPublic }).then(() => {
            film.intention = intention;
            film.intentionPublic = isPublic;
            shared.checked = isPublic;
            shown();
            editor.hidden = true;
            toggle.setAttribute('aria-expanded', 'false');
            toggle.focus();
          }, fail);
        },
      },
      text,
      el(
        'label',
        { class: 'check' },
        shared,
        'Show it on the public watchlist while this film is in Next',
      ),
      el('button', { type: 'submit' }, 'Save note'),
    );
    toggle.addEventListener('click', () => {
      editor.hidden = !editor.hidden;
      toggle.setAttribute('aria-expanded', String(!editor.hidden));
      if (!editor.hidden) text.focus();
    });
    return editor;
  }

  function filmRow(film) {
    const intention = el('p', { class: 'intention' });
    const toggle = el('button', { type: 'button', class: 'quiet', 'aria-expanded': 'false' });
    const shown = () => {
      intention.textContent = film.intention + (film.intentionPublic ? '' : ' (private)');
      intention.hidden = film.intention === '';
      toggle.textContent = film.intention === '' ? 'Add a note' : 'Edit note';
    };
    shown();
    const meta = credits(film);
    const row = el(
      'li',
      { class: 'film', 'data-uri': film.uri },
      film.poster
        ? el('img', {
            class: 'poster',
            src: IMAGE + 'w154' + film.poster,
            alt: '',
            loading: 'lazy',
            width: '56',
            height: '84',
          })
        : el('div', { class: 'poster' }),
      el(
        'div',
        {},
        el(
          'p',
          { class: 'title' },
          el('a', { href: film.uri, target: '_blank', rel: 'noopener noreferrer' }, film.title),
          film.year ? ' ' + film.year : '',
        ),
        meta ? el('p', { class: 'meta' }, meta) : null,
        intention,
        el(
          'div',
          { class: 'levels', role: 'group', 'aria-label': 'Priority for ' + named(film) },
          ...LEVELS.map(([value, label]) =>
            el(
              'button',
              {
                type: 'button',
                'data-level': value,
                'aria-pressed': String(film.priority === value),
                onclick: () => setLevel(film, value),
              },
              label,
            ),
          ),
        ),
        toggle,
        noteEditor(film, shown, toggle),
      ),
    );
    return row;
  }

  // ── Finding one ─────────────────────────────────────────────────────────

  const plain = (text) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const find = el('input', {
    type: 'search',
    class: 'find',
    placeholder: 'Find a film or director',
    'aria-label': 'Find a film or director',
    oninput: () => filter(),
  });
  const nothing = el('p', { class: 'note', hidden: true }, 'No films here.');
  // Chosen when the filter is, not after each tap: a row stays put while you sort.
  function filter() {
    const words = plain(find.value.trim());
    let count = 0;
    for (const film of films.values()) {
      const show =
        (level === '' || film.priority === level) &&
        plain(named(film) + ' ' + film.directors.join(' ')).includes(words);
      rows.get(film.uri).hidden = !show;
      if (show) count += 1;
    }
    nothing.hidden = count > 0;
  }
  const tabs = el(
    'div',
    { class: 'filter', role: 'group', 'aria-label': 'Show' },
    ...[['', 'All'], ...LEVELS].map(([value, label]) =>
      el(
        'button',
        {
          type: 'button',
          'data-show': value,
          'aria-pressed': String(value === ''),
          onclick: (event) => {
            level = value;
            for (const tab of tabs.children) {
              tab.setAttribute('aria-pressed', String(tab === event.currentTarget));
            }
            filter();
          },
        },
        label,
      ),
    ),
  );

  // ── Pick for me ─────────────────────────────────────────────────────────

  const mode = el(
    'select',
    { 'aria-label': 'Pick from' },
    el('option', { value: 'next' }, 'Next'),
    el('option', { value: 'soon' }, 'Soon'),
    el('option', { value: 'all' }, 'Everything'),
    el('option', { value: 'short' }, 'Under 100 minutes'),
  );
  function pick(previous) {
    const pool = [...films.values()].filter((film) =>
      mode.value === 'all'
        ? true
        : mode.value === 'short'
          ? film.runtime > 0 && film.runtime < 100
          : film.priority === mode.value,
    );
    const others = pool.filter((film) => film !== previous);
    const film = others[Math.floor(Math.random() * others.length)] || previous;
    if (!film) {
      open(
        el('h2', { id: 'dialog-title' }, 'Nothing to pick from'),
        el(
          'p',
          {},
          mode.value === 'short'
            ? 'No film has a known running time under 100 minutes.'
            : 'There are no films there yet.',
        ),
        closeButton('Close'),
      );
      return;
    }
    const meta = [film.year, credits(film)].filter(Boolean).join(' · ');
    open(
      el(
        'div',
        { class: 'picked', 'data-picked': film.uri },
        film.poster ? el('img', { src: IMAGE + 'w342' + film.poster, alt: '' }) : el('div', {}),
        el(
          'div',
          {},
          el('h2', { id: 'dialog-title' }, film.title),
          el('p', { class: 'meta' }, meta),
          film.intention ? el('p', { class: 'intention' }, film.intention) : null,
          film.overview ? el('p', {}, film.overview) : null,
        ),
      ),
      el(
        'div',
        { class: 'row actions' },
        el(
          'button',
          { type: 'button', disabled: others.length === 0, onclick: () => pick(film) },
          'Pick another',
        ),
        el('a', { href: film.uri, target: '_blank', rel: 'noopener noreferrer' }, 'On Letterboxd'),
        closeButton('Close'),
      ),
    );
  }

  // ── The page ────────────────────────────────────────────────────────────

  call('watchlist').then((data) => {
    if (data.films.length === 0) {
      page.replaceChildren(
        el(
          'p',
          {},
          'Nothing to watch yet. ',
          el('a', { href: '/private/letterboxd' }, 'Upload your Letterboxd export'),
          '.',
        ),
      );
      return;
    }
    films = new Map(data.films.map((film) => [film.uri, film]));
    next = data.next;
    for (const film of films.values()) rows.set(film.uri, filmRow(film));
    showNext();
    showUnpublished(data.unpublished);
    page.replaceChildren(
      changes,
      el(
        'div',
        { class: 'row' },
        mode,
        el('button', { type: 'button', 'data-pick': '', onclick: () => pick(null) }, 'Pick for me'),
      ),
      data.waiting > 0
        ? el(
            'p',
            { class: 'note' },
            data.waiting +
              ' films have no poster or running time yet' +
              (data.looking ? '. They’re being looked up now: reload in a few minutes.' : '.'),
          )
        : '',
      el('h2', {}, 'Next, in order'),
      nextNote,
      nextList,
      el('h2', {}, 'Everything to watch'),
      find,
      tabs,
      nothing,
      el('ul', { 'data-films': '' }, ...rows.values()),
      dialog,
    );
  }, fail);
})();
