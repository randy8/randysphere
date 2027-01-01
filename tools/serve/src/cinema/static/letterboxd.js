/* /private/letterboxd. Everything in an export is someone's text: textContent only. */
(function () {
  const page = document.getElementById('page');
  const error = document.querySelector('[data-error]');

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
  const button = (text, onclick, kind) =>
    el('button', { type: 'button', class: kind, onclick }, text);
  const count = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

  async function call(action, body, headers) {
    const response = await fetch(
      '/private/cinema/api/' + action,
      body && {
        method: 'POST',
        headers: headers || { 'content-type': 'application/json' },
        body: headers ? body : JSON.stringify(body),
      },
    );
    if (response.status === 401) {
      location.reload();
      return new Promise(() => {});
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }
  function fail(problem) {
    error.textContent = problem.message || 'That didn’t work. Try again.';
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  }
  function change(action, body) {
    error.hidden = true;
    return call(action, body).then(show, fail);
  }

  /** A list behind its own count; short ones open. Nothing at all when empty. */
  function list(label, lines, open) {
    if (lines.length === 0) return null;
    return el(
      'details',
      { open: open === true || lines.length <= 8 },
      el('summary', {}, lines.length + ' ' + label),
      el('ul', { class: 'note' }, ...lines.map((line) => el('li', {}, line))),
    );
  }

  // ── Upload and preview ──────────────────────────────────────────────────

  const input = el('input', {
    type: 'file',
    accept: '.zip,application/zip',
    'data-export': '',
    onchange: () => input.files[0] && send(input.files[0]),
  });
  const result = el('div', { role: 'status', 'data-result': '' });
  const say = (...content) => result.replaceChildren(...content.filter(Boolean));
  const ready = () => {
    input.value = '';
    input.disabled = false;
  };

  function send(file) {
    error.hidden = true;
    input.disabled = true;
    say(el('p', {}, 'Reading ' + file.name + '…'));
    call('preview', file, {
      'content-type': 'application/octet-stream',
      'x-filename': encodeURIComponent(file.name),
    }).then(
      (data) => {
        if (data.same) {
          say(el('p', {}, 'Nothing new: this is the export already in use.'));
          ready();
        } else showPreview(data);
      },
      (problem) => {
        say();
        ready();
        fail(problem);
      },
    );
  }

  function showPreview({ id, preview }) {
    const needs = preview.confirm.length > 0;
    const finish = (action, body, words) =>
      call(action, body).then(
        (state) => {
          show(state);
          say(el('p', {}, words));
          ready();
        },
        (problem) => {
          say();
          ready();
          fail(problem);
        },
      );
    const { counts } = preview;
    const lists = [
      list('leaving Pictures', preview.leavingPictures, true),
      list('leaving the public pages', preview.leavingPublic, true),
      list('outside your rating system', preview.unexpected, preview.newlyUnexpected.length > 0),
      list('newly watched', preview.newlyWatched),
      list('new on the watchlist', preview.watchlistAdded),
      list('off the watchlist', preview.watchlistRemoved),
      list('new hearts', preview.newlyLiked),
      list('hearts removed', preview.heartsRemoved),
      list('changed ratings', preview.ratingsChanged),
      list('from Good to Great', preview.goodToGreat),
      list('from Great to Good', preview.greatToGood),
      list('watched but still on your Letterboxd watchlist', preview.watchedAndListed),
      list('not identified for certain', preview.unresolved),
    ].filter(Boolean);
    say(
      el('h2', {}, needs ? 'Check this before importing' : 'Ready to import'),
      needs
        ? el(
            'ul',
            { class: 'error', 'data-confirm': '' },
            ...preview.confirm.map((line) => el('li', {}, line)),
          )
        : null,
      el(
        'p',
        {},
        count(counts.watched, 'film') +
          ' watched: ' +
          counts.great +
          ' great, ' +
          counts.good +
          ' good. ' +
          counts.watchlist +
          ' on the watchlist.',
      ),
      ...lists,
      lists.length === 0 && !preview.first ? el('p', {}, 'No film changes in this one.') : null,
      el(
        'div',
        { class: 'row actions' },
        button(
          needs ? 'Import it anyway' : 'Import',
          (event) => {
            event.currentTarget.disabled = true;
            finish(
              'apply',
              { id, confirmed: needs },
              'Imported. Public pages follow on the next deploy.',
            );
          },
          'main',
        ),
        button('Cancel', () => finish('discard', { id }, 'Canceled. Nothing changed.'), 'quiet'),
      ),
    );
  }

  // ── What is in use ──────────────────────────────────────────────────────

  const state = el('div', {});
  let timer = 0;

  function matchRow(film) {
    const id = el('input', {
      type: 'number',
      min: '1',
      inputmode: 'numeric',
      'aria-label': 'TMDB number for ' + film.name,
      placeholder: 'TMDB number',
    });
    return el(
      'li',
      {},
      el(
        'p',
        {},
        film.name,
        film.match ? ' matched to ' : null,
        film.match
          ? el(
              'a',
              {
                href: 'https://www.themoviedb.org/movie/' + film.tmdbId,
                target: '_blank',
                rel: 'noopener noreferrer',
              },
              film.match,
            )
          : null,
      ),
      el(
        'form',
        {
          class: 'row',
          onsubmit: (event) => {
            event.preventDefault();
            change('match', { uri: film.uri, tmdbId: Number(id.value) });
          },
        },
        film.match
          ? button('That’s right', () => change('match', { uri: film.uri, tmdbId: film.tmdbId }))
          : null,
        id,
        el('button', { type: 'submit' }, 'Use this one'),
      ),
    );
  }
  const section = (title, note, ...content) => [
    el('h2', {}, title),
    note ? el('p', { class: 'note' }, note) : null,
    ...content,
  ];

  function show(data) {
    const { current } = data;
    const day = (ms) =>
      new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });
    const parts = [];
    if (data.unpublished.length > 0) {
      parts.push(
        list('changes not published yet. They go public with the next deploy.', data.unpublished),
      );
    }
    if (data.unexpected.length > 0) {
      parts.push(
        ...section(
          'Ratings to check',
          'Fix these on Letterboxd and the next import clears them. Until then, you choose which stay on Pictures.',
          el(
            'ul',
            { class: 'check-list', 'data-unexpected': '' },
            ...data.unexpected.map((film) =>
              el(
                'li',
                { class: 'row' },
                el('span', {}, film.text),
                film.missingHeart
                  ? button(film.keep ? 'Take off Pictures' : 'Show on Pictures', () =>
                      change('keep', { uri: film.uri, keep: !film.keep }),
                    )
                  : null,
              ),
            ),
          ),
        ),
      );
    }
    if (data.watchedAndListed.length > 0) {
      parts.push(list('watched but still on your Letterboxd watchlist', data.watchedAndListed));
    }
    if (data.waiting > 0) {
      parts.push(
        el(
          'p',
          { class: 'note', 'data-waiting': '' },
          count(data.waiting, 'film') + ' without a poster or running time yet. ',
          data.looking
            ? 'Looking them up now.'
            : data.canLookUp
              ? button('Look them up', () => change('lookup', {}), 'quiet')
              : 'There is no TMDB key on this server.',
        ),
      );
    }
    for (const [title, note, films] of [
      [
        'No match on TMDB',
        'Find the film on themoviedb.org: the number is in its address.',
        data.noMatch,
      ],
      ['Matches to check', 'Right year, different title. Usually a translation.', data.uncertain],
    ]) {
      if (films.length === 0) continue;
      parts.push(
        el(
          'details',
          {},
          el('summary', {}, title + ' (' + films.length + ')'),
          el('p', { class: 'note' }, note),
          el('ul', { class: 'check-list' }, ...films.map(matchRow)),
        ),
      );
    }
    if (data.history.length > 0) {
      parts.push(
        ...section(
          'Imports',
          '',
          el(
            'ul',
            { class: 'check-list', 'data-history': '' },
            ...data.history.map((row) =>
              el(
                'li',
                { class: 'row' },
                el(
                  'span',
                  {},
                  day(row.appliedAt) +
                    (current && row.id === current.id
                      ? ', in use'
                      : row.status === 'undone'
                        ? ', undone'
                        : ''),
                ),
                current && row.id === current.id
                  ? button('Undo this import', (event) => {
                      const ask = event.currentTarget;
                      if (ask.dataset.sure) change('undo', { id: row.id });
                      else {
                        ask.dataset.sure = 'yes';
                        ask.textContent = 'Undo it? Priorities and notes stay';
                      }
                    })
                  : null,
              ),
            ),
          ),
        ),
      );
    }
    state.replaceChildren(...parts.filter(Boolean));
    clearTimeout(timer);
    // While TMDB is being asked, keep the count honest.
    if (data.looking) {
      timer = setTimeout(() => {
        // Not while a match is being typed: this rebuilds the lists.
        if (state.contains(document.activeElement)) show(data);
        else call('letterboxd').then(show, () => {});
      }, 5000);
    }
  }

  page.append(
    el('p', {}, el('label', {}, 'Choose the export ZIP, as downloaded', el('br'), input)),
    el(
      'p',
      { class: 'note' },
      'Get it from ',
      el(
        'a',
        {
          href: 'https://letterboxd.com/settings/data/',
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        'Letterboxd: Settings, Data',
      ),
      '. You see what would change before anything does.',
    ),
    result,
    state,
  );
  call('letterboxd').then(show, fail);
})();
