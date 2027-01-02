/* /private/letterboxd: the Film Lab's upload page (lab.js, renderUpload) for
   one ZIP. Choosing it is the whole job. Everything in an export is
   someone's text: textContent only. */
(function () {
  const page = document.getElementById('page');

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
  const count = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');
  const meta = (...content) => el('p', { class: 'lab-meta' }, ...content);
  const problemLine = (problem) =>
    el(
      'p',
      { class: 'lab-error', role: 'alert', 'data-error': '' },
      problem.message || 'That didn’t work. Try again.',
    );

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

  // ── The upload ──────────────────────────────────────────────────────────

  const input = el('input', {
    type: 'file',
    hidden: true,
    accept: '.zip,application/zip',
    'data-export': '',
    onchange: () => input.files[0] && send(input.files[0]),
  });
  const pick = el(
    'button',
    { type: 'button', class: 'lab-button', onclick: () => input.click() },
    'Choose the export ZIP',
  );
  const drop = el(
    'div',
    { class: 'lab-drop', 'data-drop': '' },
    pick,
    el('span', { class: 'lab-meta lab-drop-hint' }, ' or drop it here'),
    input,
  );
  for (const name of ['dragenter', 'dragover']) {
    drop.addEventListener(name, (event) => {
      event.preventDefault();
      drop.classList.add('over');
    });
  }
  for (const name of ['dragleave', 'drop']) {
    drop.addEventListener(name, () => drop.classList.remove('over'));
  }
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    const file = event.dataTransfer && event.dataTransfer.files[0];
    if (file && !pick.disabled) send(file);
  });

  const result = el('ul', { class: 'lab-uploads', role: 'status', 'data-result': '' });
  const row = (title, note, ...body) =>
    el(
      'li',
      { class: 'lab-upload' },
      el(
        'p',
        { class: 'lab-upload-file' },
        el('strong', {}, title),
        note ? el('span', { class: 'lab-meta' }, ' ' + note) : null,
      ),
      ...body,
    );

  function send(file) {
    const say = (...body) => result.replaceChildren(row(file.name, '', ...body));
    pick.disabled = true;
    say(el('progress', { max: '1' }), meta('Reading'));
    call('import', file, {
      'content-type': 'application/octet-stream',
      'x-filename': encodeURIComponent(file.name),
    })
      .then(
        (data) =>
          data.same
            ? say(el('p', {}, 'Nothing new: this is the export already in use.'))
            : say(...reportOf(data.report)),
        (problem) => say(problemLine(problem)),
      )
      .then(() => {
        input.value = '';
        pick.disabled = false;
        return refresh();
      });
  }

  /** What the import did: one sentence, then only the lines that have something in them. */
  function reportOf(report) {
    const { counts } = report;
    const lines = [
      ['ignored, outside your rating system', report.unexpected],
      ['off Pictures', report.leavingPictures],
      ['newly watched', report.newlyWatched],
      ['from Good to Great', report.goodToGreat],
      ['new on the watchlist', report.watchlistAdded],
      ['off the watchlist', report.watchlistRemoved],
    ].filter(([, films]) => films.length > 0);
    return [
      el(
        'p',
        {},
        'Imported. ' +
          counts.great +
          ' great, ' +
          counts.good +
          ' good, ' +
          counts.watchlist +
          ' on the watchlist.',
      ),
      lines.length > 0
        ? el(
            'ul',
            { class: 'lab-upload-report' },
            ...lines.map(([label, films]) =>
              el(
                'li',
                {},
                el(
                  'details',
                  {},
                  el('summary', {}, films.length + ' ' + label),
                  ...films.map((film) => el('div', {}, film)),
                ),
              ),
            ),
          )
        : null,
    ];
  }

  // ── Earlier uploads ─────────────────────────────────────────────────────

  const state = el('div', {});
  let timer = 0;
  const refresh = () =>
    call('letterboxd').then(show, (problem) => state.replaceChildren(problemLine(problem)));

  function undoButton(id) {
    const ask = el('button', { type: 'button', class: 'lab-quiet' }, 'Undo');
    ask.addEventListener('click', () => {
      if (!ask.dataset.sure) {
        ask.dataset.sure = 'yes';
        ask.textContent = 'Undo this import?';
        return;
      }
      ask.disabled = true;
      call('undo', { id }).then(
        (data) => {
          result.replaceChildren();
          show(data);
        },
        (problem) => ask.replaceWith(problemLine(problem)),
      );
    });
    return el('div', { class: 'lab-actions' }, ask);
  }

  function show(data) {
    const when = (ms) =>
      new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    pick.disabled = !data.writable;
    const parts = [];
    if (!data.writable) {
      parts.push(
        el(
          'div',
          { class: 'lab-panel warn' },
          'This server doesn’t take uploads; use the live site.',
        ),
      );
    }
    if (data.unpublished.length > 0) {
      parts.push(
        meta(count(data.unpublished.length, 'change') + ' will go public with the next deploy.'),
      );
    }
    if (data.looking) {
      parts.push(meta('Finding posters: ' + data.waiting + ' to go. You can close this page.'));
    }
    if (data.history.length > 0) {
      parts.push(
        el('h2', {}, 'Recent uploads'),
        el(
          'ul',
          { class: 'lab-uploads', 'data-history': '' },
          ...data.history.map((entry) =>
            row(
              entry.filename || 'Letterboxd export',
              when(entry.appliedAt) +
                (entry.id === data.current
                  ? ' · in use'
                  : entry.status === 'undone'
                    ? ' · undone'
                    : ''),
              entry.id === data.current ? undoButton(entry.id) : null,
            ),
          ),
        ),
      );
    }
    state.replaceChildren(...parts);
    clearTimeout(timer);
    if (data.looking) {
      timer = setTimeout(() => {
        // Not while an undo is being confirmed: this rebuilds the list.
        if (state.contains(document.activeElement)) show(data);
        else void refresh();
      }, 5000);
    }
  }

  page.append(
    el('h1', {}, 'Upload from Letterboxd'),
    meta(
      'The export ZIP from ',
      el(
        'a',
        {
          href: 'https://letterboxd.com/settings/data/',
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        'Letterboxd: Settings, Data',
      ),
      ', as downloaded. Films outside your rating system are ignored. Nothing is public until the next deploy.',
    ),
    drop,
    result,
    state,
  );
  void refresh();
})();
