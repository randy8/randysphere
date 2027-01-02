/* The film pages Claude Code's analysis fills: priorities, recommendations,
   taste and history. Reviews and titles come from outside: textContent only.
   Nothing here starts an analysis; the page says which command does. */
(function () {
  const page = document.getElementById('page');
  const error = document.querySelector('[data-error]');
  const view = page.dataset.view;
  const LEVELS = [
    ['next', 'Next'],
    ['soon', 'Soon'],
    ['someday', 'Someday'],
  ];
  let data;

  function el(tag, attributes, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes || {})) {
      if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (typeof value === 'boolean') node.toggleAttribute(key, value);
      else if (value !== null && value !== undefined) node.setAttribute(key, value);
    }
    node.append(...children.flat().filter((child) => child !== null && child !== undefined));
    return node;
  }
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
    const reply = await response.json();
    if (!response.ok) throw Object.assign(new Error(reply.error), { full: reply.full });
    return reply;
  }
  function fail(problem) {
    error.textContent = problem.full
      ? 'Next is full: ' + problem.full.map((film) => film.name).join(', ') + '. Move one first.'
      : problem.message || 'That didn’t work. Try again.';
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  }
  // One change at a time, in the order tapped.
  let last = Promise.resolve();
  function save(action, body) {
    last = last
      .catch(() => {})
      .then(() => call(action, body))
      .then((reply) => {
        error.hidden = true;
        return reply;
      });
    return last;
  }

  const many = (n, one, more) => n.toLocaleString('en-US') + ' ' + (n === 1 ? one : more);
  const day = (when) =>
    new Date(typeof when === 'number' ? when : when + 'T12:00:00').toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  const time = (minutes) =>
    minutes ? (minutes >= 60 ? Math.floor(minutes / 60) + 'h ' : '') + (minutes % 60) + 'm' : '';
  const language = (code) => {
    // TMDB's own code for Cantonese.
    if (code === 'cn') return 'Cantonese';
    try {
      return new Intl.DisplayNames(['en-US'], { type: 'language' }).of(code);
    } catch {
      return code;
    }
  };
  const out = (href, text) => el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
  const KIND = { great: 'five stars and a heart', good: 'a heart', bad: 'no heart' };

  // ── How things stand ────────────────────────────────────────────────────

  function standing() {
    const s = data.status;
    const waiting = [
      s.fresh && many(s.fresh, 'new review', 'new reviews'),
      s.changed && many(s.changed, 'changed review', 'changed reviews'),
      s.removed && many(s.removed, 'removed review', 'removed reviews'),
      s.ratings && many(s.ratings, 'film', 'films') + ' watched or rated',
      s.feedback && many(s.feedback, 'answer', 'answers') + ' from you',
      s.watchlist && many(s.watchlist, 'watchlist change', 'watchlist changes'),
    ].filter(Boolean);
    return el(
      'div',
      { class: 'note standing', 'data-standing': s.state },
      el(
        'p',
        {},
        'Read by Claude Code on ' +
          day(s.at) +
          ': ' +
          s.analyzed.toLocaleString('en-US') +
          ' of ' +
          many(s.total, 'review', 'reviews') +
          '. ' +
          (waiting.length === 0
            ? 'Nothing has changed since.'
            : 'Since then: ' + waiting.join(', ') + '.'),
      ),
      waiting.length === 0
        ? null
        : el(
            'p',
            {},
            'To catch up, run ',
            el('code', {}, '/films-taste refresh'),
            ' in Claude Code, in the site’s folder.',
          ),
    );
  }

  // ── Evidence ────────────────────────────────────────────────────────────

  const dialog = el('dialog', { 'aria-labelledby': 'dialog-title' });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  function showReviews(name) {
    const source = data.sources[name];
    const content = [
      el('h2', { id: 'dialog-title' }, name),
      el(
        'p',
        { class: 'note' },
        'You gave it ' + (KIND[source.kind] || 'a rating outside the system') + '. ',
        out(source.uri, 'On Letterboxd'),
      ),
      source.reviews.length === 0 ? el('p', { class: 'note' }, 'You never reviewed it.') : null,
      source.reviews.map((review) =>
        el(
          'div',
          { class: 'review' },
          el('p', { class: 'note' }, day(review.watchedOn) + (review.rewatch ? ', again' : '')),
          el('p', {}, review.text),
        ),
      ),
      el('button', { type: 'button', class: 'quiet', onclick: () => dialog.close() }, 'Close'),
    ];
    dialog.replaceChildren(...content.flat().filter(Boolean));
    dialog.showModal();
    dialog.scrollTop = 0;
  }
  const filmButton = (name) =>
    data.sources[name]
      ? el('button', { type: 'button', class: 'film-link', onclick: () => showReviews(name) }, name)
      : el('span', {}, name);
  const quotes = (list) =>
    list.map((quote) =>
      el(
        'blockquote',
        {},
        el('p', {}, '“' + quote.text + '”'),
        el('footer', {}, filmButton(quote.film)),
      ),
    );
  const films = (list, label) =>
    list.length === 0
      ? null
      : el(
          'p',
          { class: 'note films' },
          label + ' ',
          list.flatMap((name, i) => [i > 0 ? ', ' : '', filmButton(name)]),
        );

  // ── Taste ───────────────────────────────────────────────────────────────

  function taste() {
    const { document: analysis, weights, sections } = data;
    const SURE = { strong: 'Well supported', moderate: 'Some support', tentative: 'Tentative' };
    const SAID = { said: 'you say so yourself', inferred: 'worked out from your reviews' };
    return [
      el(
        'div',
        { class: 'essay lead' },
        analysis.summary.map((text) => el('p', {}, text)),
      ),
      standing(),
      sections.flatMap(([key, title]) => {
        const found = analysis.findings.filter((finding) => finding.section === key);
        return found.length === 0
          ? []
          : [
              el('h2', { class: 'part', id: key }, title),
              found.map((finding) =>
                el(
                  'section',
                  { class: 'finding' },
                  el('h3', {}, finding.title),
                  el('p', { class: 'essay' }, finding.text),
                  el(
                    'details',
                    {},
                    el('summary', {}, SURE[finding.confidence] + ', ' + SAID[finding.basis]),
                    quotes(finding.quotes),
                    finding.counter
                      ? el('p', {}, el('strong', {}, 'Against it: '), finding.counter)
                      : null,
                    films(finding.films, 'Films:'),
                  ),
                ),
              ),
            ];
      }),
      el('h2', { class: 'part' }, 'How this was made'),
      el(
        'p',
        {},
        many(weights[3], 'review argues', 'reviews argue') +
          ' a case, ' +
          weights[2].toLocaleString('en-US') +
          ' give a reason, ' +
          weights[1].toLocaleString('en-US') +
          ' make a passing remark, and ' +
          weights[0].toLocaleString('en-US') +
          ' say nothing about the film. The first two kinds count for most.',
      ),
      analysis.evaluation.text.map((text) => el('p', {}, text)),
    ];
  }

  // ── Recommendations ─────────────────────────────────────────────────────

  function answers(film, after) {
    let current = film.feedback || { marks: [], note: '' };
    const group = el('div', {
      class: 'answers',
      role: 'group',
      'aria-label': 'Your answer on ' + film.name,
    });
    const show = () => {
      for (const button of group.children) {
        button.setAttribute('aria-pressed', String(current.marks.includes(button.dataset.mark)));
      }
      after(current);
    };
    group.append(
      ...data.answers.map(([mark, label]) =>
        el(
          'button',
          {
            type: 'button',
            'data-mark': mark,
            onclick: () =>
              save('answer', { film: film.name, mark, on: !current.marks.includes(mark) }).then(
                (reply) => {
                  current = reply;
                  show();
                },
                fail,
              ),
          },
          label,
        ),
      ),
    );
    const text = el('textarea', {
      rows: '2',
      maxlength: '1000',
      'aria-label': 'A note on ' + film.name + ', for the next analysis',
      placeholder: 'Anything else, for the next analysis',
    });
    text.value = current.note;
    const button = el('button', { type: 'submit' }, 'Save note');
    const form = el(
      'form',
      {
        class: 'editor',
        onsubmit: (event) => {
          event.preventDefault();
          save('answer', { film: film.name, note: text.value }).then((reply) => {
            current = reply;
            button.textContent = 'Saved';
            setTimeout(() => (button.textContent = 'Save note'), 2000);
          }, fail);
        },
      },
      text,
      button,
    );
    show();
    return [group, form];
  }

  function recommendation(film, index) {
    const said = el('p', { class: 'note', hidden: true });
    const row = el('li', { class: 'pick', 'data-film': film.name });
    const link = film.uri || 'https://letterboxd.com/tmdb/' + film.tmdbId + '/';
    const facts = [
      film.directors.join(', '),
      film.countries.slice(0, 2).join(', '),
      film.language && film.language !== 'en' ? language(film.language) : null,
      time(film.runtime),
    ].filter(Boolean);
    const body = answers(film, (answer) => {
      const words = data.answers
        .filter(([mark]) => answer.marks.includes(mark))
        .map(([, label]) => label);
      said.textContent = words.join(', ');
      said.hidden = words.length === 0;
      row.classList.toggle(
        'passed',
        answer.marks.includes('not-interested') || answer.marks.includes('seen'),
      );
    });
    row.append(
      el('span', { class: 'rank' }, String(index + 1)),
      el(
        'div',
        {},
        el('h3', {}, out(link, film.title), ' ', el('span', { class: 'year' }, String(film.year))),
        el('p', { class: 'note' }, facts.join(' · ')),
        el('p', { class: 'essay' }, film.why),
        said,
        el(
          'details',
          {},
          el('summary', {}, 'Evidence, reservations and your answer'),
          quotes(film.quotes),
          films(film.films, 'Because of'),
          el('p', {}, el('strong', {}, 'Reservations: '), film.reservations),
          el(
            'p',
            { class: 'note' },
            [
              film.risk === 'calculated' ? 'A calculated risk' : 'A reliable choice',
              { high: 'high', medium: 'medium', low: 'low' }[film.confidence] + ' confidence',
              'affinity ' + film.score + ', relative to this list',
              film.column
                ? 'on your watchlist, in ' + LEVELS.find(([key]) => key === film.column)[1]
                : 'not on your watchlist',
            ].join(' · '),
          ),
          film.column ? levels(film, film.column) : null,
          body,
        ),
      ),
    );
    return row;
  }

  function recommendations() {
    const list = data.document.recommendations;
    const unwanted = (film) =>
      film.feedback &&
      (film.feedback.marks.includes('not-interested') || film.feedback.marks.includes('seen'));
    const shown = list.filter((film) => !unwanted(film));
    const rows = new Map(shown.map((film) => [film, recommendation(film, list.indexOf(film))]));
    const count = el('p', { class: 'note', role: 'status' });
    const select = (label, options) =>
      el(
        'label',
        {},
        el('span', {}, label),
        el(
          'select',
          { onchange: () => filter() },
          options.map(([value, text]) => el('option', { value }, text)),
        ),
      );
    const unique = (get) => [...new Set(shown.flatMap(get))].sort((a, b) => a.localeCompare(b));
    const controls = {
      category: select('Show', [['', 'Everything'], ...data.categories]),
      filmmaker: select('Filmmaker', [
        ['', 'Anyone'],
        ...unique((film) => film.directors).map((name) => [name, name]),
      ]),
      language: select('Language', [
        ['', 'Any'],
        ...unique((film) => (film.language ? [film.language] : [])).map((code) => [
          code,
          language(code),
        ]),
      ]),
      confidence: select('Confidence', [
        ['', 'Any'],
        ['high', 'High'],
        ['medium', 'Medium'],
        ['low', 'Low'],
      ]),
      listed: select('Watchlist', [
        ['', 'On it or not'],
        ['yes', 'On it'],
        ['no', 'Not on it'],
      ]),
    };
    const chosen = (key) => controls[key].querySelector('select').value;
    function filter() {
      let n = 0;
      for (const [film, row] of rows) {
        const show =
          (chosen('category') === '' || film.categories.includes(chosen('category'))) &&
          (chosen('filmmaker') === '' || film.directors.includes(chosen('filmmaker'))) &&
          (chosen('language') === '' || film.language === chosen('language')) &&
          (chosen('confidence') === '' || film.confidence === chosen('confidence')) &&
          (chosen('listed') === '' || (chosen('listed') === 'yes') === (film.uri !== null));
        row.hidden = !show;
        if (show) n += 1;
      }
      count.textContent = many(n, 'film', 'films');
    }
    filter();
    return [
      standing(),
      el(
        'details',
        { class: 'filters' },
        el('summary', {}, 'Filter'),
        el('div', { class: 'row' }, Object.values(controls)),
      ),
      count,
      el('ol', { class: 'picks' }, ...rows.values()),
      el(
        'p',
        { class: 'note' },
        'Films not on your watchlist were checked against TMDB, and their links go through Letterboxd’s TMDB numbers.',
      ),
    ];
  }

  // ── Priorities ──────────────────────────────────────────────────────────

  function levels(film, now) {
    const group = el(
      'div',
      { class: 'levels', role: 'group', 'aria-label': 'Priority for ' + film.title },
      LEVELS.map(([value, label]) =>
        el(
          'button',
          {
            type: 'button',
            'data-level': value,
            'aria-pressed': String(now === value),
            onclick: () =>
              save('priority', { uri: film.uri, priority: value }).then(() => {
                for (const button of group.children) {
                  button.setAttribute('aria-pressed', String(button.dataset.level === value));
                }
              }, fail),
          },
          label,
        ),
      ),
    );
    return group;
  }

  function priorities() {
    const list = data.document.priorities;
    const unplaced = list.filter((film) => film.now === 'someday').length;
    const button = el(
      'button',
      {
        type: 'button',
        class: 'main',
        'data-arrange': '',
        onclick: () => {
          button.disabled = true;
          save('arrange', {}).then((reply) => {
            data = reply.state;
            render();
          }, fail);
        },
      },
      unplaced === 1 ? 'Put it in place' : 'Put all ' + unplaced + ' in place',
    );
    return [
      el(
        'p',
        { class: 'essay' },
        'What to watch first from your watchlist, and the column each film belongs in.',
      ),
      unplaced > 0
        ? el(
            'div',
            { class: 'arrange' },
            button,
            el(
              'p',
              { class: 'note' },
              'Only moves films that are still in Someday. Next and Soon are public from the next deploy.',
            ),
          )
        : el('p', { class: 'note', 'data-placed': '' }, 'All of these are in place.'),
      [
        ['next', 'Next'],
        ['soon', 'Soon'],
      ].map(([column, title]) => [
        el('h2', {}, title),
        el(
          'ol',
          { class: 'picks' },
          list.flatMap((film, index) =>
            film.column !== column
              ? []
              : el(
                  'li',
                  { class: 'pick', 'data-uri': film.uri },
                  el('span', { class: 'rank' }, String(index + 1)),
                  el(
                    'div',
                    {},
                    el(
                      'h3',
                      {},
                      out(film.uri, film.title),
                      ' ',
                      el('span', { class: 'year' }, String(film.year)),
                    ),
                    el(
                      'p',
                      { class: 'note' },
                      [film.directors.join(', '), time(film.runtime)].filter(Boolean).join(' · '),
                    ),
                    el('p', { class: 'essay' }, film.why),
                    levels(film, film.now),
                  ),
                ),
          ),
        ),
      ]),
      standing(),
    ];
  }

  // ── History ─────────────────────────────────────────────────────────────

  function history() {
    const label = new Map(data.answers);
    const MODE = {
      full: 'Everything read',
      rebuild: 'Everything read again',
      incremental: 'New reviews read',
      recommendations: 'New recommendations',
      watchlist: 'New priorities',
    };
    return [
      standing(),
      el('h2', {}, 'Recommended so far'),
      el(
        'ul',
        { class: 'past' },
        data.history.map((entry) => {
          const outcome = entry.outcome;
          return el(
            'li',
            {},
            el('p', {}, entry.film),
            el(
              'p',
              { class: 'note' },
              [
                day(entry.recommendedOn),
                outcome
                  ? 'watched' +
                    (outcome.watchedOn ? ' ' + day(outcome.watchedOn) : '') +
                    ', ' +
                    (KIND[outcome.kind] || 'rated')
                  : entry.listed
                    ? 'not watched yet'
                    : 'no longer on the list',
                ...(entry.feedback ? entry.feedback.marks.map((mark) => label.get(mark)) : []),
              ].join(' · '),
            ),
            entry.feedback && entry.feedback.note ? el('p', {}, entry.feedback.note) : null,
          );
        }),
      ),
      el('h2', {}, 'Analyses'),
      el(
        'ul',
        { class: 'past' },
        [...data.runs]
          .reverse()
          .map((run) => el('li', {}, el('p', {}, day(run.createdAt) + ': ' + MODE[run.mode]))),
      ),
    ];
  }

  // ── The page ────────────────────────────────────────────────────────────

  function render() {
    if (!data.document) {
      page.replaceChildren(
        el(
          'p',
          {},
          data.status.total === 0
            ? 'There are no reviews to read yet. Upload your Letterboxd export first.'
            : many(data.status.total, 'review is', 'reviews are') + ' waiting to be read.',
        ),
        el(
          'p',
          { class: 'note' },
          'To start, run ',
          el('code', {}, '/films-taste full'),
          ' in Claude Code, in the site’s folder.',
        ),
      );
      return;
    }
    const views = { taste, recommendations, priorities, history };
    page.replaceChildren(...views[view]().flat(3).filter(Boolean), dialog);
  }
  call('taste').then((reply) => {
    data = reply;
    render();
  }, fail);
})();
