// The Film Lab's page script: plain browser JavaScript, no bundler, served
// as-is by tools/serve behind the /private session (lab/lab.ts). Every view
// is rendered from the JSON API into <main id="lab">; the URL hash is the
// view (#/, #/queue, #/selection, #/roll/<key>, #/roll/<key>/<sourceId>).
(function () {
  'use strict';

  var API = '/private/lab/api';
  var main = document.getElementById('lab');
  var pollTimer = null;
  // The open roll details form, kept here so a re-render doesn't lose typing:
  // { key, was: { filmStock, notes }, filmStock, notes, error, saving }
  var detailsDraft = null;
  var rollCache = {}; // key -> last roll detail, for paging between frames

  var CATEGORY = {
    keep_as_scanned: 'Keep as scanned',
    batch_correction: 'Batch correction',
    individual_edit: 'Individual edit',
    low_priority: 'Low priority',
    standout: 'Standout',
  };
  var STATE = {
    none: 'Not analyzed',
    current: 'Analyzed',
    older_profile: 'Older profile',
    stale: 'Stale',
  };
  var CAUSE = {
    none: '',
    scan: 'Scan',
    exposure: 'Exposure',
    composition: 'Composition',
    mixed: 'Scan and exposure',
  };
  var STATUS = { todo: 'To do', edited: 'Edited', skipped: 'Skipped', completed: 'Completed' };
  var STATUS_KEYS = { t: 'todo', e: 'edited', s: 'skipped', c: 'completed' };
  // The contact sheet's orders (ranking.ts), and the keys that pick them.
  var ORDER = [
    ['', 'Frame order'],
    ['scanned', 'As scanned, best first'],
    ['potential', 'Potential, best first'],
    ['opportunity', 'Editing opportunity'],
  ];
  // Where you place a frame in its roll. Words, because it's a judgment.
  var PLACEMENT = { top: 'Top', upper: 'Upper', middle: 'Middle', lower: 'Lower' };
  var PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
  var SLIDERS = [
    [
      'White balance',
      [
        ['temp', 'Temp'],
        ['tint', 'Tint'],
      ],
    ],
    [
      'Tone',
      [
        ['exposure', 'Exposure'],
        ['contrast', 'Contrast'],
        ['highlights', 'Highlights'],
        ['shadows', 'Shadows'],
        ['whites', 'Whites'],
        ['blacks', 'Blacks'],
      ],
    ],
    [
      'Presence',
      [
        ['texture', 'Texture'],
        ['clarity', 'Clarity'],
        ['dehaze', 'Dehaze'],
        ['vibrance', 'Vibrance'],
        ['saturation', 'Saturation'],
      ],
    ],
  ];

  // ── Small helpers ─────────────────────────────────────────────────────

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function img(key) {
    return '/' + key;
  }

  function srcset(avif) {
    return avif
      .map(function (v) {
        return img(v.key) + ' ' + v.width + 'w';
      })
      .join(', ');
  }

  function usd(value) {
    if (value === null || value === undefined) return 'unknown';
    if (value > 0 && value < 0.01) return '<$0.01';
    return '$' + value.toFixed(2);
  }

  function when(ms) {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function signed(value, name) {
    if (value === null || value === undefined) return '';
    var text =
      name === 'exposure' ? Math.abs(value).toFixed(2) : String(Math.abs(Math.round(value)));
    return (value > 0 ? '+' : value < 0 ? '−' : '') + text;
  }

  function chip(text, cls) {
    return '<span class="lab-chip ' + esc(cls || '') + '">' + esc(text) + '</span>';
  }

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem('lab-filters') || '{}') || {};
    } catch {
      return {};
    }
  }
  var prefs = loadPrefs();
  function savePrefs() {
    try {
      localStorage.setItem('lab-filters', JSON.stringify(prefs));
    } catch {
      // A private window: filters just don't persist.
    }
  }

  function request(method, path, body) {
    var init = { method: method, headers: {} };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(API + path, init).then(function (res) {
      if (res.status === 401) {
        location.href = '/private/lab/';
        throw new Error('Signed out');
      }
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
        return data;
      });
    });
  }

  function showError(error) {
    main.insertAdjacentHTML(
      'afterbegin',
      '<div class="lab-panel warn lab-error" role="alert">' +
        esc(error.message || error) +
        '</div>',
    );
  }

  function reportRefused(result) {
    if (result && result.refused && result.refused.length) {
      setTimeout(function () {
        showError(
          new Error(
            'Not queued: ' +
              result.refused
                .map(function (r) {
                  return r.key + ' (' + r.reason + ')';
                })
                .join('; '),
          ),
        );
      }, 300);
    }
  }

  /** Line diff (LCS): [['=', line] | ['-', line] | ['+', line]]. */
  function diffLines(a, b) {
    var x = a ? a.split('\n') : [];
    var y = b ? b.split('\n') : [];
    var m = x.length;
    var n = y.length;
    var t = [];
    for (var i = 0; i <= m; i++) {
      t.push(new Array(n + 1).fill(0));
    }
    for (i = m - 1; i >= 0; i--) {
      for (var j = n - 1; j >= 0; j--) {
        t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
      }
    }
    var out = [];
    i = 0;
    j = 0;
    while (i < m && j < n) {
      if (x[i] === y[j]) {
        out.push(['=', x[i]]);
        i++;
        j++;
      } else if (t[i + 1][j] >= t[i][j + 1]) out.push(['-', x[i++]]);
      else out.push(['+', y[j++]]);
    }
    while (i < m) out.push(['-', x[i++]]);
    while (j < n) out.push(['+', y[j++]]);
    return out;
  }

  function diffHtml(a, b) {
    return (
      '<pre class="lab-diff">' +
      diffLines(a, b)
        .map(function (d) {
          var cls = d[0] === '+' ? 'add' : d[0] === '-' ? 'del' : '';
          return (
            '<span class="' +
            cls +
            '">' +
            esc(d[0] === '=' ? '  ' : d[0] + ' ') +
            esc(d[1]) +
            '</span>'
          );
        })
        .join('\n') +
      '</pre>'
    );
  }

  function setNav(name) {
    document.querySelectorAll('[data-nav]').forEach(function (a) {
      a.classList.toggle('active', a.dataset.nav === name);
    });
  }

  function schedulePoll(active, fn) {
    clearTimeout(pollTimer);
    if (active) pollTimer = setTimeout(fn, 4000);
  }

  function filtersHtml(filters, includeStatusDefault, orders) {
    function select(name, label, options) {
      var current = filters[name] || '';
      return (
        '<label>' +
        esc(label) +
        ' <select data-filter="' +
        name +
        '">' +
        options
          .map(function (o) {
            return (
              '<option value="' +
              esc(o[0]) +
              '"' +
              (o[0] === current ? ' selected' : '') +
              '>' +
              esc(o[1]) +
              '</option>'
            );
          })
          .join('') +
        '</select></label>'
      );
    }
    return (
      '<div class="lab-filters">' +
      select('priority', 'Priority', [
        ['', 'Any'],
        ['high', 'High'],
        ['medium', 'Medium'],
        ['low', 'Low'],
      ]) +
      select(
        'category',
        'Category',
        [['', 'Any']].concat(
          Object.keys(CATEGORY).map(function (k) {
            return [k, CATEGORY[k]];
          }),
        ),
      ) +
      select('status', 'Status', [
        ['', includeStatusDefault ? 'Any' : 'Any'],
        ['open', 'Open (to do, edited)'],
        ['todo', 'To do'],
        ['edited', 'Edited'],
        ['skipped', 'Skipped'],
        ['completed', 'Completed'],
      ]) +
      (orders ? select('order', 'Order', orders) : '') +
      '</div>'
    );
  }

  function matches(frame, filters) {
    if (filters.priority && frame.priority !== filters.priority) return false;
    if (filters.category && frame.category !== filters.category) return false;
    if (filters.status === 'open') return frame.status === 'todo' || frame.status === 'edited';
    if (filters.status && frame.status !== filters.status) return false;
    return true;
  }

  /** The roll's frames in the chosen order; any the ranking doesn't cover go last. */
  function ordered(roll, order) {
    var key = {
      scanned: function (r) {
        return [r.sort.scanned, r.sort.potential];
      },
      potential: function (r) {
        return [r.sort.potential, r.sort.scanned];
      },
      // The biggest climb first, then the rest by where they'd stand.
      opportunity: function (r) {
        return [-r.sort.gain, r.sort.potential];
      },
    }[order];
    if (!key) return roll.frames;
    return roll.frames
      .map(function (f, i) {
        return { f: f, i: i, k: f.rank ? key(f.rank) : [Infinity, 0] };
      })
      .sort(function (x, y) {
        if (x.k[0] !== y.k[0]) return x.k[0] < y.k[0] ? -1 : 1;
        return x.k[1] - y.k[1] || x.i - y.i;
      })
      .map(function (x) {
        return x.f;
      });
  }

  function rankText(rank) {
    return 'As scanned: ' + rank.scanned + ' · Potential: ' + rank.potential;
  }

  /** What the owner said about a frame's place, if anything. */
  function placedText(review) {
    if (!review || (!review.scannedRank && !review.potentialRank)) return '';
    return (
      'Yours: ' +
      [
        review.scannedRank && PLACEMENT[review.scannedRank].toLowerCase() + ' as scanned',
        review.potentialRank && PLACEMENT[review.potentialRank].toLowerCase() + ' once edited',
      ]
        .filter(Boolean)
        .join(', ')
    );
  }

  /** The ranking's status line and its one button, above the contact sheet. */
  function rankingHtml(roll) {
    var k = roll.ranking;
    if (!k) return '';
    if (k.running) {
      return (
        '<p class="lab-meta">' + chip('Ranking', 'running') + ' This can take a few minutes.</p>'
      );
    }
    var html = k.error
      ? '<div class="lab-panel warn"><span class="lab-error">Ranking failed:</span> ' +
        esc(k.error) +
        '</div>'
      : '';
    var said =
      k.state === 'none'
        ? 'Compares the frames using the analysis above. No photographs are sent.'
        : 'Ranked ' +
          when(k.at) +
          ', ' +
          usd(k.costUsd) +
          ' spent, from the written analysis, not the photographs.' +
          (k.state === 'changed'
            ? ' The analysis, your feedback, the brief or the profile has changed since.'
            : '');
    html += '<div class="lab-actions lab-ranking">';
    if (k.state !== 'current' && roll.worker) {
      html +=
        '<button class="lab-button secondary" data-rank>' +
        (k.state === 'none' ? 'Rank this roll' : 'Rank again') +
        ' (est. ' +
        usd(k.estimate.usd) +
        ')</button>';
    }
    html += '<span class="lab-meta">' + esc(said) + '</span></div>';
    if (k.warnings.length) html += '<p class="lab-meta">' + k.warnings.map(esc).join(' ') + '</p>';
    return html;
  }

  function bindRanking(roll, rerender) {
    var button = main.querySelector('[data-rank]');
    if (!button) return;
    button.addEventListener('click', function () {
      var ok = confirm(
        'Rank the frames of ' +
          roll.key +
          '?\n\nEstimated cost: ' +
          usd(roll.ranking.estimate.usd) +
          ' (an estimate). One text-only request; earlier rankings are kept.',
      );
      if (!ok) return;
      button.disabled = true;
      request('POST', '/rolls/' + encodeURIComponent(roll.key) + '/rank', { confirm: true }).then(
        rerender,
        function (error) {
          button.disabled = false;
          showError(error);
          window.scrollTo(0, 0);
        },
      );
    });
  }

  function bindFilters(scope, rerender) {
    main.querySelectorAll('[data-filter]').forEach(function (el) {
      el.addEventListener('change', function () {
        prefs[scope] = prefs[scope] || {};
        prefs[scope][el.dataset.filter] = el.value;
        savePrefs();
        rerender();
      });
    });
  }

  // ── Library ───────────────────────────────────────────────────────────

  function renderLibrary() {
    setNav('library');
    return request('GET', '/library').then(function (data) {
      var busy = data.rolls.some(function (r) {
        return r.job && (r.job.status === 'queued' || r.job.status === 'running');
      });
      var analyzed = data.rolls.filter(function (r) {
        return r.analysis.state !== 'none';
      }).length;
      var reviewed = 0;
      var total = 0;
      data.rolls.forEach(function (r) {
        total += r.frameCount;
        reviewed += r.review.completed + r.review.skipped;
      });
      var s = data.spending.all;
      var today = data.spending.today;
      var limits = data.config.limits;
      var html =
        '<h1>Rolls</h1>' +
        '<p class="lab-meta">' +
        esc(data.config.model) +
        ', effort ' +
        esc(data.config.effort) +
        ', ' +
        data.config.concurrency +
        ' at a time · limits ' +
        usd(limits.perRollUsd) +
        ' a roll, ' +
        usd(limits.dailyUsd) +
        ' a day · ' +
        (data.profile
          ? '<a href="#/profile">profile v' + data.profile.version + '</a>'
          : '<a href="#/profile">no profile yet</a>') +
        '</p>';
      data.config.warnings.forEach(function (w) {
        html += '<div class="lab-panel warn">' + esc(w) + '</div>';
      });
      if (!data.config.worker) {
        html +=
          '<div class="lab-panel warn">This server doesn’t run analyses (preview or deploy candidate).</div>';
      }
      html +=
        '<div class="lab-stats">' +
        '<div><strong>' +
        analyzed +
        ' / ' +
        data.rolls.length +
        '</strong>rolls analyzed</div>' +
        '<div><strong>' +
        reviewed +
        ' / ' +
        total +
        '</strong>frames done or skipped</div>' +
        '<div><strong>' +
        usd(s.measuredUsd) +
        '</strong>measured, ' +
        s.calls +
        ' call' +
        (s.calls === 1 ? '' : 's') +
        (s.failedCalls ? ', ' + s.failedCalls + ' failed' : '') +
        (s.provisionalUsd > 0
          ? ', plus ' +
            usd(s.provisionalUsd) +
            ' estimated for calls in flight or of unknown outcome'
          : '') +
        '</div>' +
        '<div><strong>' +
        usd(today.measuredUsd + today.provisionalUsd) +
        ' / ' +
        usd(limits.dailyUsd) +
        '</strong>today</div>' +
        '</div>';
      var u = data.unprocessed;
      html += '<div class="lab-actions" style="margin-bottom:1.5rem">';
      if (!data.config.worker) {
        // Nothing to offer: this server never analyses.
      } else if (u.rolls.length > 0) {
        html +=
          '<button class="lab-button" data-analyze-all>Analyze ' +
          u.rolls.length +
          ' unanalyzed or stale roll' +
          (u.rolls.length === 1 ? '' : 's') +
          ' (' +
          u.frames +
          ' frames, est. ' +
          usd(u.usd) +
          ')</button>';
      } else {
        html +=
          '<span class="lab-meta" style="margin:0">Every roll has been analyzed or is queued.</span>';
      }
      if (busy)
        html += '<button class="lab-button secondary" data-cancel-all>Cancel queued</button>';
      html += '</div><ul class="lab-rolls">';
      data.rolls.forEach(function (r) {
        var done = r.review.completed + r.review.skipped;
        var jobChip = '';
        if (r.job && r.job.status === 'failed') jobChip = chip('Failed', 'failed');
        else if (r.job && (r.job.status === 'queued' || r.job.status === 'running')) {
          jobChip = chip(r.job.status === 'running' ? 'Analyzing' : 'Queued', r.job.status);
        }
        var state = STATE[r.analysis.state];
        html +=
          '<li class="lab-roll"><a href="#/roll/' +
          encodeURIComponent(r.key) +
          '" aria-label="Roll ' +
          esc(r.key.replace(/\/\.$/, '')) +
          '">' +
          '<div class="lab-strip">' +
          r.covers
            .map(function (k) {
              return '<img src="' + esc(img(k)) + '" alt="" loading="lazy">';
            })
            .join('') +
          '</div></a>' +
          '<div class="lab-roll-body">' +
          '<a class="lab-roll-title" href="#/roll/' +
          encodeURIComponent(r.key) +
          '">' +
          esc(r.batch) +
          (r.roll === '.' ? '' : ' / ' + esc(r.roll)) +
          '</a>' +
          '<span class="lab-meta" style="margin:0">' +
          r.frameCount +
          ' frames' +
          (r.filmStock ? ' · ' + esc(r.filmStock) : '') +
          '</span>' +
          '<div class="lab-progress" title="' +
          done +
          ' of ' +
          r.frameCount +
          ' done or skipped"><span style="width:' +
          Math.round((100 * done) / Math.max(1, r.frameCount)) +
          '%"></span></div>' +
          '<div class="lab-roll-footer"><span>' +
          chip(state, r.analysis.state) +
          ' ' +
          jobChip +
          '</span>' +
          '<span class="lab-meta" style="margin:0">' +
          (r.analysis.state === 'none'
            ? 'est. ' + usd(r.estimate.usd)
            : usd(r.analysis.costUsd) + ' spent') +
          '</span></div>' +
          '</div></li>';
      });
      html += '</ul>';
      main.innerHTML = html;

      var all = main.querySelector('[data-analyze-all]');
      if (all) {
        all.addEventListener('click', function () {
          var ok = confirm(
            'Analyze ' +
              u.rolls.length +
              ' rolls (' +
              u.frames +
              ' frames) with ' +
              data.config.model +
              '?\n\nEstimated cost: ' +
              usd(u.usd) +
              ' (an estimate; billed to your Anthropic account). Rolls that would pass a spending limit are not sent.',
          );
          if (!ok) return;
          all.disabled = true;
          request('POST', '/analyze', { rolls: 'unprocessed' }).then(function (result) {
            route();
            reportRefused(result);
          }, showError);
        });
      }
      var cancel = main.querySelector('[data-cancel-all]');
      if (cancel) {
        cancel.addEventListener('click', function () {
          request('POST', '/cancel', {}).then(route, showError);
        });
      }
      schedulePoll(busy, function () {
        if (location.hash === '' || location.hash === '#/') route();
      });
    });
  }

  // ── Roll ──────────────────────────────────────────────────────────────

  function adjustmentRows(columns) {
    // columns: [{ label, values }]; a row appears when any column has a value.
    var html = '';
    SLIDERS.forEach(function (section) {
      var rows = section[1].filter(function (s) {
        return columns.some(function (c) {
          return c.values && c.values[s[0]] !== null && c.values[s[0]] !== undefined;
        });
      });
      if (rows.length === 0) return;
      html +=
        '<tr class="section"><th colspan="' +
        (columns.length + 1) +
        '">' +
        esc(section[0]) +
        '</th></tr>';
      rows.forEach(function (s) {
        html +=
          '<tr><th>' +
          esc(s[1]) +
          '</th>' +
          columns
            .map(function (c) {
              return '<td>' + esc(c.values ? signed(c.values[s[0]], s[0]) : '') + '</td>';
            })
            .join('') +
          '</tr>';
      });
    });
    if (!html) return '<p class="lab-none">No slider changes.</p>';
    var head =
      columns.length > 1
        ? '<tr><th></th>' +
          columns
            .map(function (c) {
              return '<th style="text-align:right">' + esc(c.label) + '</th>';
            })
            .join('') +
          '</tr>'
        : '';
    return '<table class="lab-table">' + head + html + '</table>';
  }

  function thumbFor(frames, id) {
    var f = frames.filter(function (x) {
      return x.sourceId === id;
    })[0];
    return f ? (f.avif[0] ? f.avif[0].key : f.jpeg) : null;
  }

  function detailsHtml(roll) {
    var d = detailsDraft;
    if (!d || d.key !== roll.key) {
      return roll.worker
        ? '<p class="lab-details-open"><button class="lab-quiet" data-details-edit>Edit film stock and notes</button></p>'
        : '';
    }
    var stocks = roll.stocks.slice();
    if (d.filmStock && stocks.indexOf(d.filmStock) < 0) stocks.unshift(d.filmStock);
    var disabled = d.saving ? ' disabled' : '';
    return (
      '<form class="lab-panel lab-details" data-details>' +
      '<label><span class="lab-label">Film stock</span><select name="filmStock"' +
      disabled +
      '><option value="">Not noted</option>' +
      stocks
        .map(function (s) {
          return '<option' + (s === d.filmStock ? ' selected' : '') + '>' + esc(s) + '</option>';
        })
        .join('') +
      '</select></label>' +
      '<label><span class="lab-label">Notes</span><textarea name="notes" rows="3" maxlength="1000"' +
      disabled +
      '>' +
      esc(d.notes) +
      '</textarea></label>' +
      (roll.analysis && roll.analysis.state !== 'stale'
        ? '<p class="lab-meta">The analysis reads both, so a change marks this roll’s analysis stale. Nothing re-runs by itself.</p>'
        : '') +
      (d.error ? '<p class="lab-error" role="alert">' + esc(d.error) + '</p>' : '') +
      '<div class="lab-actions"><button class="lab-button"' +
      disabled +
      '>' +
      (d.saving ? 'Saving…' : 'Save') +
      '</button><button type="button" class="lab-button secondary" data-details-cancel' +
      disabled +
      '>Cancel</button></div></form>'
    );
  }

  function bindDetails(roll) {
    var key = roll.key;
    function rerender() {
      // Saved or failed after you moved on: leave the page you're on alone.
      if (location.hash !== '#/roll/' + encodeURIComponent(key)) return Promise.resolve();
      return renderRoll(key).catch(showError);
    }
    var edit = main.querySelector('[data-details-edit]');
    if (edit) {
      edit.addEventListener('click', function () {
        detailsDraft = {
          key: key,
          was: { filmStock: roll.filmStock, notes: roll.notes },
          filmStock: roll.filmStock,
          notes: roll.notes,
          error: '',
          saving: false,
        };
        rerender().then(function () {
          var field = main.querySelector('[data-details] select');
          if (field) field.focus();
        });
      });
    }
    var form = main.querySelector('[data-details]');
    if (!form) return;
    var draft = detailsDraft;
    form.addEventListener('input', function () {
      draft.filmStock = form.elements.filmStock.value;
      draft.notes = form.elements.notes.value;
    });
    form.querySelector('[data-details-cancel]').addEventListener('click', function () {
      detailsDraft = null;
      rerender();
    });
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (draft.saving) return;
      draft.saving = true;
      draft.error = '';
      form.querySelectorAll('select, textarea, button').forEach(function (el) {
        el.disabled = true;
      });
      request('PUT', '/rolls/' + encodeURIComponent(key), {
        filmStock: draft.filmStock,
        notes: draft.notes,
        was: draft.was,
      }).then(
        function () {
          if (detailsDraft === draft) detailsDraft = null;
          return rerender();
        },
        function (error) {
          draft.saving = false;
          draft.error = error.message;
          return rerender();
        },
      );
    });
  }

  /** `stay` keeps the scroll position: a change of order or filter, or a poll. */
  function renderRoll(key, stay) {
    setNav('library');
    return request('GET', '/rolls/' + encodeURIComponent(key)).then(function (roll) {
      rollCache[key] = roll;
      var a = roll.analysis;
      var job = roll.job;
      var busy = job && (job.status === 'queued' || job.status === 'running');
      var filters = prefs.roll || {};
      var ranked = Boolean(roll.ranking && roll.ranking.state !== 'none');
      var order = ranked ? filters.order || '' : '';
      var html =
        '<p class="lab-meta"><a href="#/">Rolls</a></p>' +
        '<h1>' +
        esc(roll.batch) +
        (roll.roll === '.' ? '' : ' / ' + esc(roll.roll)) +
        '</h1>' +
        '<p class="lab-meta">' +
        roll.frames.length +
        ' frames' +
        (roll.filmStock ? ' · ' + esc(roll.filmStock) : ' · film stock not noted') +
        (roll.notes ? ' · “' + esc(roll.notes) + '”' : '') +
        '</p>' +
        detailsHtml(roll);

      if (job && job.status === 'failed') {
        html +=
          '<div class="lab-panel warn"><span class="lab-error">Analysis failed:</span> ' +
          esc(job.error) +
          '</div>';
      } else if (busy) {
        html +=
          '<div class="lab-panel">' +
          chip(job.status === 'running' ? 'Analyzing' : 'Queued', job.status) +
          ' ' +
          (job.error
            ? esc(job.error)
            : job.status === 'running'
              ? 'A roll takes a few minutes.'
              : 'Waiting for a free slot.') +
          '</div>';
      }
      html += '<div class="lab-actions" style="margin-bottom:1rem">';
      if (busy) {
        if (job.status === 'queued')
          html += '<button class="lab-button secondary" data-cancel>Cancel</button>';
      } else if (roll.worker) {
        var verb = !a
          ? 'Analyze this roll'
          : a.state === 'stale'
            ? 'Re-analyze (inputs changed)'
            : a.state === 'older_profile'
              ? 'Re-analyze with the current profile'
              : 'Re-analyze';
        html +=
          '<button class="lab-button' +
          (a && a.state === 'current' ? ' secondary' : '') +
          '" data-analyze>' +
          esc(verb) +
          ' (est. ' +
          usd(roll.estimate.usd) +
          ')</button>';
      }
      if (a) {
        html +=
          '<span class="lab-meta" style="margin:0">' +
          chip(STATE[a.state], a.state) +
          ' ' +
          esc(a.model) +
          ', ' +
          esc(when(a.at)) +
          ', ' +
          usd(a.costUsd) +
          ' spent' +
          (a.profileVersion ? ', profile v' + a.profileVersion : '') +
          (roll.history.length > 1
            ? ' · ' +
              (roll.history.length - 1) +
              ' earlier analysis' +
              (roll.history.length > 2 ? 'es' : '') +
              ' kept'
            : '') +
          '</span>';
      }
      var next = nextUnreviewed(roll, null);
      if (next) {
        html +=
          '<a class="lab-button secondary" href="#/roll/' +
          encodeURIComponent(key) +
          '/' +
          esc(next.sourceId) +
          '">Next unreviewed: ' +
          esc(next.file) +
          '</a>';
      }
      html += '</div>';

      if (a) {
        html +=
          '<div class="lab-two"><section>' +
          '<span class="lab-label">The roll</span><p>' +
          esc(a.summary) +
          '</p>' +
          '<span class="lab-label">Film character: keep</span><p>' +
          esc(a.keep) +
          '</p>' +
          (a.scanIssues.length
            ? '<span class="lab-label">Scan issues</span><ul>' +
              a.scanIssues
                .map(function (i) {
                  return '<li>' + esc(i) + '</li>';
                })
                .join('') +
              '</ul>'
            : '') +
          '</section><section>' +
          '<span class="lab-label">Roll baseline</span>' +
          adjustmentRows([{ label: 'Baseline', values: a.baseline }]) +
          '<p style="margin-top:0.5rem">' +
          esc(a.baselineWhy) +
          '</p>' +
          '</section></div>';
        if (a.warnings.length) {
          html +=
            '<div class="lab-panel warn"><span class="lab-label">Check before syncing</span>' +
            a.warnings.map(esc).join('<br>') +
            '</div>';
        }
        if (a.groups.length) {
          html += '<h2>Sync groups</h2>';
          a.groups.forEach(function (g) {
            html +=
              '<div class="lab-group"><strong>' +
              esc(g.name) +
              '</strong> ' +
              '<span class="lab-meta">' +
              g.frames.length +
              ' frames</span>' +
              '<p>' +
              esc(g.why) +
              '</p>' +
              adjustmentRows([{ label: 'On top of the baseline', values: g.adjust }]) +
              '<div class="lab-group-frames">' +
              g.frames
                .map(function (id) {
                  var t = thumbFor(roll.frames, id);
                  return t
                    ? '<a href="#/roll/' +
                        encodeURIComponent(key) +
                        '/' +
                        esc(id) +
                        '"><img src="' +
                        esc(img(t)) +
                        '" alt="" loading="lazy"></a>'
                    : '';
                })
                .join('') +
              '</div></div>';
          });
        }
      }

      var visible = ordered(roll, order).filter(function (f) {
        return matches(f, filters);
      });
      var anyGain = visible.some(function (f) {
        return f.rank && f.rank.sort.gain > 0;
      });
      html +=
        '<h2>Contact sheet</h2>' +
        rankingHtml(roll) +
        filtersHtml(filters, false, ranked ? ORDER : null) +
        '<p class="lab-meta">' +
        visible.length +
        ' of ' +
        roll.frames.length +
        ' frames' +
        (ranked
          ? '<span class="lab-keys"> · <kbd>1</kbd>–<kbd>4</kbd> change the order</span>'
          : '') +
        '</p><ul class="lab-sheet">';
      var last = (prefs.lastFrame || {})[key];
      var broken = false;
      visible.forEach(function (f) {
        var t = f.avif[1] || f.avif[0];
        if (order === 'opportunity' && !broken && !(f.rank && f.rank.sort.gain > 0)) {
          broken = true;
          html +=
            '<li class="lab-sheet-break">' +
            (anyGain
              ? 'Where editing wouldn’t clearly change their place'
              : 'Editing wouldn’t clearly change any of these frames’ places') +
            '</li>';
        }
        html +=
          '<li class="' +
          (f.status === 'completed' || f.status === 'skipped' ? 'done' : '') +
          (f.sourceId === last ? ' last' : '') +
          '" data-frame="' +
          esc(f.sourceId) +
          '">' +
          '<a href="#/roll/' +
          encodeURIComponent(key) +
          '/' +
          esc(f.sourceId) +
          '">' +
          '<img src="' +
          esc(img(t ? t.key : f.jpeg)) +
          '" alt="" loading="lazy">' +
          '<div class="lab-frame-caption"><span class="lab-file">' +
          esc(f.file) +
          '</span>' +
          (f.category ? chip(CATEGORY[f.category], f.category) : '') +
          (f.priority ? chip(f.priority, f.priority) : '') +
          (f.status !== 'todo' ? chip(STATUS[f.status], f.status) : '') +
          '</div>' +
          (order && f.rank
            ? '<div class="lab-place">' +
              esc(rankText(f.rank)) +
              (placedText(f.review) ? '<br>' + esc(placedText(f.review)) : '') +
              '</div>'
            : '') +
          '</a></li>';
      });
      html += '</ul>';
      var scrolled = window.scrollY;
      main.innerHTML = html;
      if (stay) window.scrollTo(0, scrolled);
      // Back from a frame: the contact sheet opens where you left it.
      var lastTile = !stay && last && main.querySelector('[data-frame="' + last + '"]');
      if (lastTile) lastTile.scrollIntoView({ block: 'center' });

      bindDetails(roll);
      function rerender() {
        return renderRoll(key, true);
      }
      bindFilters('roll', rerender);
      bindRanking(roll, rerender);
      keyHandler = function (event) {
        if (
          !ranked ||
          event.target.closest('textarea, select, input') ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey
        )
          return;
        var chosen = ORDER[Number(event.key) - 1];
        if (!chosen) return;
        event.preventDefault();
        prefs.roll = prefs.roll || {};
        prefs.roll.order = chosen[0];
        savePrefs();
        rerender();
      };
      var analyze = main.querySelector('[data-analyze]');
      if (analyze) {
        analyze.addEventListener('click', function () {
          var ok = confirm(
            'Analyze ' +
              roll.key +
              ' (' +
              roll.frames.length +
              ' frames)?\n\nEstimated cost: ' +
              usd(roll.estimate.usd) +
              ' (an estimate). Earlier analyses are kept.',
          );
          if (!ok) return;
          analyze.disabled = true;
          request('POST', '/analyze', { rolls: [key], force: true }).then(function (result) {
            renderRoll(key).then(function () {
              reportRefused(result);
            });
          }, showError);
        });
      }
      var cancel = main.querySelector('[data-cancel]');
      if (cancel) {
        cancel.addEventListener('click', function () {
          request('POST', '/cancel', { rolls: [key] }).then(function () {
            renderRoll(key);
          }, showError);
        });
      }
      schedulePoll(busy || (roll.ranking && roll.ranking.running), function poll() {
        if (location.hash !== '#/roll/' + encodeURIComponent(key)) return;
        // Re-rendering would take the keyboard away mid-word: wait for the form to close.
        if (detailsDraft && detailsDraft.key === key) schedulePoll(true, poll);
        else renderRoll(key, true);
      });
    });
  }

  // ── Frame review ──────────────────────────────────────────────────────

  /** The most urgent frame still to do: priority, then standouts, then roll order. */
  function nextUnreviewed(roll, currentId) {
    var open = roll.frames.filter(function (f) {
      return f.status === 'todo' && f.sourceId !== currentId && f.priority;
    });
    open.sort(function (x, y) {
      return (
        PRIORITY_RANK[x.priority] - PRIORITY_RANK[y.priority] ||
        (y.category === 'standout') - (x.category === 'standout') ||
        roll.frames.indexOf(x) - roll.frames.indexOf(y)
      );
    });
    return open[0] || null;
  }

  function toggleButtons(name, options, current) {
    return options
      .map(function (o) {
        return (
          '<button class="lab-button secondary" data-' +
          name +
          '="' +
          o[0] +
          '" aria-pressed="' +
          (current === o[0]) +
          '">' +
          esc(o[1]) +
          (o[2] ? ' <kbd>' + esc(o[2]) + '</kbd>' : '') +
          '</button>'
        );
      })
      .join('');
  }

  // A text field's final value is committed to the review history when it
  // loses focus or the view changes; keystrokes only autosave.
  var pendingCommit = null;
  function flushCommit(keepalive) {
    var fn = pendingCommit;
    pendingCommit = null;
    if (fn) fn(keepalive);
  }

  function placementSelect(field, label, ai, current) {
    return (
      '<label>' +
      esc(label) +
      ' <select data-override="' +
      field +
      '"><option value="">AI: ' +
      esc(ai) +
      '</option>' +
      Object.keys(PLACEMENT)
        .map(function (k) {
          return (
            '<option value="' +
            k +
            '"' +
            (current === k ? ' selected' : '') +
            '>' +
            esc(PLACEMENT[k]) +
            '</option>'
          );
        })
        .join('') +
      '</select></label>'
    );
  }

  /** Why the frame stands where it does, and what an edit would change. */
  function standingHtml(frame, roll) {
    var rank = frame.rank;
    if (!rank) return '';
    var html = '';
    if (rank.lift) {
      html +=
        '<span class="lab-label">What editing could change</span><p>' +
        [rank.lift.holding, rank.lift.edit, rank.lift.why].filter(Boolean).map(esc).join(' ') +
        (rank.lift.inherent
          ? '</p><p class="lab-meta">Editing won’t change: ' + esc(rank.lift.inherent)
          : '') +
        '</p>';
    }
    var notes = [];
    if (rank.why) notes.push('Its place as scanned: ' + rank.why);
    if (rank.taste) {
      notes.push('Your preferences would put it ' + rank.taste.direction + ': ' + rank.taste.why);
    }
    if (frame.originalRank) {
      notes.push(
        'First ranked ' + when(roll.ranking.originalAt) + ': ' + rankText(frame.originalRank),
      );
    }
    return (
      html + (notes.length ? '<p class="lab-meta">' + notes.map(esc).join('<br>') + '</p>' : '')
    );
  }

  function frameHref(key, id) {
    return '#/roll/' + encodeURIComponent(key) + '/' + id;
  }

  function renderFrame(key, sourceId) {
    setNav('library');
    var cached = rollCache[key];
    var load = cached
      ? Promise.resolve(cached)
      : request('GET', '/rolls/' + encodeURIComponent(key));
    return load.then(function (roll) {
      rollCache[key] = roll;
      var frame = roll.frames.filter(function (f) {
        return f.sourceId === sourceId;
      })[0];
      if (!frame) {
        main.innerHTML =
          '<p>That frame isn’t in this roll any more. <a href="#/roll/' +
          encodeURIComponent(key) +
          '">Back to the roll</a></p>';
        return;
      }
      prefs.lastFrame = prefs.lastFrame || {};
      prefs.lastFrame[key] = sourceId;
      savePrefs();
      var filters = prefs.roll || {};
      // Previous and next follow the contact sheet: its order and its filters.
      var inOrder = roll.ranking && roll.ranking.state !== 'none' ? filters.order : '';
      var list = ordered(roll, inOrder).filter(function (f) {
        return matches(f, filters) || f.sourceId === sourceId;
      });
      var index = list.indexOf(frame);
      var prev = list[index - 1];
      var next = list[index + 1];
      var ai = frame.ai;
      var a = roll.analysis;
      var group = a && ai && ai.group !== null ? a.groups[ai.group] : null;
      var position = roll.frames.indexOf(frame) + 1;
      var review = frame.review || {};
      var nextOpen = nextUnreviewed(roll, sourceId);
      var fileOf = function (id) {
        var f = roll.frames.filter(function (x) {
          return x.sourceId === id;
        })[0];
        return f ? f.file : '?';
      };

      var html =
        '<p class="lab-meta"><a href="#/">Rolls</a> / <a href="#/roll/' +
        encodeURIComponent(key) +
        '">' +
        esc(roll.batch) +
        (roll.roll === '.' ? '' : ' / ' + esc(roll.roll)) +
        '</a></p>' +
        '<div class="lab-review"><div class="lab-review-image">' +
        '<a href="' +
        esc(img(frame.jpeg)) +
        '" target="_blank" rel="noopener">' +
        '<img src="' +
        esc(img(frame.jpeg)) +
        '" srcset="' +
        esc(srcset(frame.avif)) +
        '" sizes="(min-width: 64rem) 58vw, 100vw" alt="' +
        esc(frame.file) +
        '"></a>' +
        '<div class="lab-pager">' +
        (prev
          ? '<a class="lab-button secondary" href="' +
            frameHref(key, prev.sourceId) +
            '">← Prev</a>'
          : '<span></span>') +
        '<span class="lab-file">' +
        esc(frame.file) +
        ' · ' +
        position +
        ' of ' +
        roll.frames.length +
        '</span>' +
        (next
          ? '<a class="lab-button secondary" href="' +
            frameHref(key, next.sourceId) +
            '">Next →</a>'
          : '<span></span>') +
        '</div>' +
        (nextOpen
          ? '<p class="lab-next"><a href="' +
            frameHref(key, nextOpen.sourceId) +
            '">Next unreviewed: ' +
            esc(nextOpen.file) +
            ' (' +
            esc(nextOpen.priority) +
            ')</a> <kbd>n</kbd></p>'
          : '<p class="lab-next lab-meta">Nothing left to do in this roll.</p>') +
        '</div><section>';

      // ── The AI's recommendation ──
      html += '<div class="lab-ai"><h2 class="lab-side-title">AI recommendation</h2>';
      if (!ai) {
        html +=
          '<p class="lab-none">' +
          (a
            ? 'This frame wasn’t in the roll when it was analyzed.'
            : 'This roll hasn’t been analyzed yet.') +
          '</p>';
      } else {
        html +=
          '<p>' +
          chip(CATEGORY[ai.category], ai.category) +
          ' ' +
          chip(ai.priority + ' priority', ai.priority) +
          (CAUSE[ai.cause] ? ' ' + chip(CAUSE[ai.cause]) : '') +
          (group ? ' ' + chip('Group: ' + group.name) : '') +
          (frame.published ? ' ' + chip('On the site') : '') +
          '</p>' +
          (frame.rank ? '<p class="lab-place">' + esc(rankText(frame.rank)) + '</p>' : '') +
          '<p class="lab-edit">' +
          esc(ai.edit) +
          '</p><p>' +
          esc(ai.assessment) +
          '</p>' +
          standingHtml(frame, roll);
        if (ai.similar) {
          var best = ai.similar.best;
          html +=
            '<p class="lab-meta">' +
            (best === sourceId
              ? 'Strongest of ' + (ai.similar.others.length + 1) + ' similar frames'
              : 'Similar to ' +
                ai.similar.others
                  .map(function (id) {
                    return (
                      '<a href="' +
                      frameHref(key, id) +
                      '">' +
                      esc(fileOf(id)) +
                      (id === best ? ' (strongest)' : '') +
                      '</a>'
                    );
                  })
                  .join(', ')) +
            (ai.similar.why ? '. ' + esc(ai.similar.why) : '') +
            '</p>';
        }

        var columns = [{ label: 'Roll', values: a.baseline }];
        if (group) columns.push({ label: 'Group', values: group.adjust });
        columns.push({ label: 'Frame', values: ai.adjust });
        columns.push({ label: 'Total', values: ai.total });
        html +=
          '<span class="lab-label">Lightroom Classic, from the unedited scan</span>' +
          adjustmentRows(columns) +
          '<p class="lab-meta" style="margin-top:0.35rem">Sync Roll (and Group) across frames, then add Frame; Total is the same thing typed for this frame alone. Starting points, not answers.</p>';

        if (ai.curve)
          html += '<span class="lab-label">Tone curve</span><p>' + esc(ai.curve) + '</p>';
        if (ai.hsl.length) {
          html +=
            '<span class="lab-label">HSL</span><table class="lab-table"><tr><th></th><th style="text-align:right">Hue</th>' +
            '<th style="text-align:right">Sat</th><th style="text-align:right">Lum</th></tr>' +
            ai.hsl
              .map(function (h) {
                return (
                  '<tr><th>' +
                  esc(h.color) +
                  '</th><td>' +
                  esc(signed(h.hue)) +
                  '</td><td>' +
                  esc(signed(h.saturation)) +
                  '</td><td>' +
                  esc(signed(h.luminance)) +
                  '</td></tr>'
                );
              })
              .join('') +
            '</table>';
        }
        if (ai.crop || ai.straighten) {
          html +=
            '<span class="lab-label">Crop and straighten</span><p>' +
            (ai.straighten ? 'Straighten ' + esc(signed(ai.straighten)) + '°. ' : '') +
            esc(ai.crop || '') +
            '</p>';
        }
        if (ai.defects.length) {
          html +=
            '<span class="lab-label">Possible defects (from a 1200px preview)</span><ul class="lab-defects">' +
            ai.defects
              .map(function (d) {
                return (
                  '<li>' +
                  esc(d.kind.replace(/_/g, ' ')) +
                  ', ' +
                  esc(d.confidence) +
                  ' confidence: ' +
                  esc(d.where) +
                  '</li>'
                );
              })
              .join('') +
            '</ul>';
        }
        if (roll.history.length > 1) {
          html +=
            '<label class="lab-compare">Compare with <select data-compare><option value="">an earlier analysis…</option>' +
            roll.history
              .slice(1)
              .map(function (h) {
                return (
                  '<option value="' +
                  h.id +
                  '">' +
                  esc(when(h.at)) +
                  (h.profileVersion ? ' · profile v' + h.profileVersion : '') +
                  ' · v' +
                  h.version +
                  '</option>'
                );
              })
              .join('') +
            '</select></label><div data-comparison></div>';
        }
      }
      html += '</div>';

      // ── Your review ──
      html +=
        '<div class="lab-yours"><h2 class="lab-side-title">Your review</h2>' +
        '<div class="lab-status" role="group" aria-label="Status">' +
        Object.keys(STATUS)
          .map(function (st) {
            return (
              '<button class="lab-button secondary" data-status="' +
              st +
              '" aria-pressed="' +
              (frame.status === st) +
              '">' +
              esc(STATUS[st]) +
              ' <kbd>' +
              st[0] +
              '</kbd></button>'
            );
          })
          .join('') +
        '</div>';
      if (ai) {
        html +=
          '<div class="lab-feedback"><span class="lab-label">Optional feedback</span>' +
          '<div role="group" aria-label="The AI’s judgment of the picture"><span>Judgment</span>' +
          toggleButtons(
            'aesthetic',
            [
              ['agree', 'Agree', 'a'],
              ['disagree', 'Disagree', 'd'],
            ],
            review.aesthetic,
          ) +
          '</div><div role="group" aria-label="The editing advice"><span>Edit advice</span>' +
          toggleButtons(
            'advice',
            [
              ['useful', 'Useful', 'u'],
              ['not_useful', 'Not useful', 'x'],
            ],
            review.advice,
          ) +
          '</div><div role="group" aria-label="Priority"><span>Priority</span>' +
          '<button class="lab-button secondary" data-shift="-1">Promote <kbd>+</kbd></button>' +
          '<button class="lab-button secondary" data-shift="1">Demote <kbd>−</kbd></button>' +
          '<span class="lab-meta" data-priority-now>' +
          esc(frame.priority || '') +
          (review.priority ? ' (yours)' : '') +
          '</span></div>' +
          '<input class="lab-reason" data-reason maxlength="2000" placeholder="Why, if you disagree (optional)" value="' +
          esc(review.reason || '') +
          '"></div>';
      }
      html +=
        '<div class="lab-overrides lab-filters">' +
        '<label>Category <select data-override="category"><option value="">' +
        (ai ? 'AI: ' + esc(CATEGORY[ai.category]) : 'Not set') +
        '</option>' +
        Object.keys(CATEGORY)
          .map(function (k) {
            return (
              '<option value="' +
              k +
              '"' +
              (review.category === k ? ' selected' : '') +
              '>' +
              esc(CATEGORY[k]) +
              '</option>'
            );
          })
          .join('') +
        '</select></label>' +
        '<label>Priority <select data-override="priority"><option value="">' +
        (ai ? 'AI: ' + esc(ai.priority) : 'Not set') +
        '</option>' +
        ['high', 'medium', 'low']
          .map(function (p) {
            return (
              '<option value="' +
              p +
              '"' +
              (review.priority === p ? ' selected' : '') +
              '>' +
              p +
              '</option>'
            );
          })
          .join('') +
        '</select></label>' +
        (frame.rank
          ? placementSelect('scannedRank', 'As scanned', frame.rank.scanned, review.scannedRank) +
            placementSelect(
              'potentialRank',
              'Once edited',
              frame.rank.potential,
              review.potentialRank,
            )
          : '') +
        '</div>' +
        '<span class="lab-label">Notes</span><textarea class="lab-notes" data-notes placeholder="What you did, or want to try">' +
        esc(review.notes || '') +
        '</textarea>' +
        '<p class="lab-kbd"><button class="lab-link" data-history>Review history</button></p>' +
        '<div data-history-list></div>' +
        '<p class="lab-kbd"><kbd>←</kbd> <kbd>→</kbd> previous, next · <kbd>n</kbd> next unreviewed · ' +
        (frame.rank ? '<kbd>]</kbd> <kbd>[</kbd> place it higher, lower · ' : '') +
        '<kbd>Esc</kbd> contact sheet</p>' +
        '</div></section></div>';
      main.innerHTML = html;
      window.scrollTo(0, 0);

      function save(patch) {
        patch.rollKey = key;
        return request('PUT', '/reviews/' + frame.sourceId, patch).then(function (saved) {
          frame.review = saved;
          review = saved;
          frame.status = saved.status;
          frame.category = saved.category || (ai && ai.category) || null;
          frame.priority = saved.priority || (ai && ai.priority) || null;
          var now = main.querySelector('[data-priority-now]');
          if (now) now.textContent = (frame.priority || '') + (saved.priority ? ' (yours)' : '');
          var sel = main.querySelector('[data-override="priority"]');
          if (sel) sel.value = saved.priority || '';
          var place = main.querySelector('[data-override="scannedRank"]');
          if (place) place.value = saved.scannedRank || '';
          return saved;
        }, showError);
      }
      function press(name, value) {
        main.querySelectorAll('[data-' + name + ']').forEach(function (b) {
          b.setAttribute('aria-pressed', String(b.getAttribute('data-' + name) === value));
        });
      }
      function setStatus(status) {
        save({ status: status }).then(function () {
          press('status', status);
        });
      }
      function toggle(name, value) {
        var next = review[name] === value ? null : value;
        var patch = {};
        patch[name] = next;
        save(patch).then(function () {
          press(name, next);
        });
      }
      function shift(delta) {
        var order = ['high', 'medium', 'low'];
        var at = order.indexOf(frame.priority || 'medium');
        var target = order[Math.max(0, Math.min(2, at + delta))];
        save({ priority: ai && target === ai.priority ? null : target });
      }
      /** ] and [ move your own placement up and down; past the bottom clears it. */
      function place(delta) {
        var order = ['top', 'upper', 'middle', 'lower', null];
        var at = review.scannedRank ? order.indexOf(review.scannedRank) : delta < 0 ? 4 : -1;
        save({ scannedRank: order[Math.max(0, Math.min(4, at + delta))] });
      }
      main.querySelectorAll('[data-status]').forEach(function (b) {
        b.addEventListener('click', function () {
          setStatus(b.dataset.status);
        });
      });
      ['aesthetic', 'advice'].forEach(function (name) {
        main.querySelectorAll('[data-' + name + ']').forEach(function (b) {
          b.addEventListener('click', function () {
            toggle(name, b.getAttribute('data-' + name));
          });
        });
      });
      main.querySelectorAll('[data-shift]').forEach(function (b) {
        b.addEventListener('click', function () {
          shift(Number(b.dataset.shift));
        });
      });
      main.querySelectorAll('[data-override]').forEach(function (el) {
        el.addEventListener('change', function () {
          var patch = {};
          patch[el.dataset.override] = el.value || null;
          save(patch);
        });
      });

      // Notes and reason: autosave while typing, commit to history when done.
      [
        ['notes', main.querySelector('[data-notes]')],
        ['reason', main.querySelector('[data-reason]')],
      ].forEach(function (pair) {
        var field = pair[0];
        var el = pair[1];
        if (!el) return;
        var timer = null;
        var dirty = false;
        function commit(keepalive) {
          clearTimeout(timer);
          if (!dirty) return;
          dirty = false;
          var patch = { commit: true, rollKey: key };
          patch[field] = el.value;
          if (keepalive) {
            fetch(API + '/reviews/' + frame.sourceId, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(patch),
              keepalive: true,
            });
          } else save(patch);
        }
        el.addEventListener('input', function () {
          dirty = true;
          pendingCommit = commit;
          clearTimeout(timer);
          timer = setTimeout(function () {
            var patch = {};
            patch[field] = el.value;
            save(patch);
          }, 800);
        });
        el.addEventListener('blur', function () {
          commit(false);
          if (pendingCommit === commit) pendingCommit = null;
        });
      });

      var compare = main.querySelector('[data-compare]');
      if (compare) {
        compare.addEventListener('change', function () {
          var out = main.querySelector('[data-comparison]');
          if (!compare.value) {
            out.innerHTML = '';
            return;
          }
          request('GET', '/analyses/' + compare.value).then(function (earlier) {
            var then = earlier.frames[sourceId];
            if (!then) {
              out.innerHTML = '<p class="lab-none">This frame wasn’t in that analysis.</p>';
              return;
            }
            var rows = [
              ['Category', CATEGORY[then.category], CATEGORY[ai.category]],
              ['Priority', then.priority, ai.priority],
              ['Advice', then.edit, ai.edit],
            ].filter(function (r) {
              return r[1] !== r[2];
            });
            var sliders = {};
            var thenTotal = {};
            var nowTotal = {};
            Object.keys(then.total)
              .concat(Object.keys(ai.total))
              .forEach(function (k) {
                if (then.total[k] !== ai.total[k]) sliders[k] = true;
              });
            Object.keys(sliders).forEach(function (k) {
              thenTotal[k] = then.total[k] === undefined ? 0 : then.total[k];
              nowTotal[k] = ai.total[k] === undefined ? 0 : ai.total[k];
            });
            out.innerHTML =
              rows.length === 0 && Object.keys(sliders).length === 0
                ? '<p class="lab-none">Same recommendation as then.</p>'
                : (rows.length
                    ? '<table class="lab-table lab-then"><tr><th></th><th>Then</th><th>Now</th></tr>' +
                      rows
                        .map(function (r) {
                          return (
                            '<tr><th>' +
                            esc(r[0]) +
                            '</th><td>' +
                            esc(r[1]) +
                            '</td><td>' +
                            esc(r[2]) +
                            '</td></tr>'
                          );
                        })
                        .join('') +
                      '</table>'
                    : '') +
                  (Object.keys(sliders).length
                    ? adjustmentRows([
                        { label: 'Total then', values: thenTotal },
                        { label: 'Total now', values: nowTotal },
                      ])
                    : '');
          }, showError);
        });
      }

      main.querySelector('[data-history]').addEventListener('click', function () {
        var out = main.querySelector('[data-history-list]');
        if (out.innerHTML) {
          out.innerHTML = '';
          return;
        }
        request('GET', '/reviews/' + sourceId + '/history').then(function (data) {
          out.innerHTML = data.events.length
            ? '<ul class="lab-history">' +
              data.events
                .slice()
                .reverse()
                .map(function (e) {
                  return (
                    '<li><span class="lab-meta">' +
                    esc(when(e.at)) +
                    '</span> ' +
                    esc(
                      { scannedRank: 'place as scanned', potentialRank: 'place once edited' }[
                        e.field
                      ] || e.field,
                    ) +
                    ': ' +
                    esc(e.oldValue || '—') +
                    ' → ' +
                    esc(e.newValue || '—') +
                    '</li>'
                  );
                })
                .join('') +
              '</ul>'
            : '<p class="lab-none">No changes recorded yet.</p>';
        }, showError);
      });

      keyHandler = function (event) {
        if (
          event.target.closest('textarea, select, input') ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey
        )
          return;
        var k = event.key;
        if (k === 'ArrowLeft' || k === 'k') {
          if (prev) location.hash = frameHref(key, prev.sourceId);
        } else if (k === 'ArrowRight' || k === 'j') {
          if (next) location.hash = frameHref(key, next.sourceId);
        } else if (k === 'n') {
          if (nextOpen) location.hash = frameHref(key, nextOpen.sourceId);
        } else if (k === 'Escape') location.hash = '#/roll/' + encodeURIComponent(key);
        else if (STATUS_KEYS[k]) setStatus(STATUS_KEYS[k]);
        else if (ai && k === 'a') toggle('aesthetic', 'agree');
        else if (ai && k === 'd') toggle('aesthetic', 'disagree');
        else if (ai && k === 'u') toggle('advice', 'useful');
        else if (ai && k === 'x') toggle('advice', 'not_useful');
        else if (ai && (k === '+' || k === '=')) shift(-1);
        else if (ai && k === '-') shift(1);
        else if (frame.rank && k === ']') place(-1);
        else if (frame.rank && k === '[') place(1);
        else return;
        event.preventDefault();
      };
    });
  }

  // ── Profile ───────────────────────────────────────────────────────────

  function tallyText(t, a, b) {
    return Object.keys(t)
      .map(function (k) {
        return esc(k.replace(/_/g, ' ')) + ' ' + (t[k][a] || 0) + '/' + (t[k][b] || 0);
      })
      .join(', ');
  }

  function renderProfile() {
    setNav('profile');
    return request('GET', '/profile').then(function (data) {
      var active = data.active;
      var sum = data.summary;
      var html =
        '<h1>Aesthetic profile</h1>' +
        '<p class="lab-meta">Your learned preferences, sent with every analysis alongside the brief (lab/instructions.md). ' +
        (active
          ? 'Version ' +
            active.version +
            ', ' +
            esc(when(active.createdAt)) +
            (active.note ? ': ' + esc(active.note) : '') +
            '.'
          : 'No version yet.') +
        ' Saving never re-analyses anything: older analyses are marked “older profile” and stay valid.</p>' +
        '<div class="lab-two"><section>' +
        '<span class="lab-label">Approved profile</span>' +
        '<textarea class="lab-notes lab-profile" data-body maxlength="' +
        data.limitChars * 2 +
        '">' +
        esc(active ? active.body : '') +
        '</textarea>' +
        '<p class="lab-meta" data-count></p>' +
        '<div class="lab-actions"><input class="lab-reason" data-note placeholder="What changed (optional)">' +
        '<button class="lab-button" data-save>Save as version ' +
        ((active ? active.version : 0) + 1) +
        '</button></div>' +
        '</section><section>' +
        '<span class="lab-label">Feedback so far (explicit feedback only)</span>' +
        '<ul class="lab-summary">' +
        '<li>' +
        sum.reviewed +
        ' of ' +
        sum.analyzed +
        ' analyzed frames reviewed</li>' +
        '<li>Judgment: ' +
        sum.aesthetic.agree +
        ' agree, ' +
        sum.aesthetic.disagree +
        ' disagree' +
        (Object.keys(sum.aesthetic.byCategory).length
          ? ' (by AI category, agree/disagree: ' +
            tallyText(sum.aesthetic.byCategory, 'agree', 'disagree') +
            ')'
          : '') +
        '</li>' +
        '<li>Edit advice: ' +
        sum.advice.useful +
        ' useful, ' +
        sum.advice.notUseful +
        ' not' +
        (Object.keys(sum.advice.byCause).length
          ? ' (by cause: ' + tallyText(sum.advice.byCause, 'useful', 'notUseful') + ')'
          : '') +
        '</li>' +
        (Object.keys(sum.advice.byStock).length
          ? '<li>Advice by stock, useful/not: ' +
            tallyText(sum.advice.byStock, 'useful', 'notUseful') +
            '</li>'
          : '') +
        '<li>Priority: ' +
        sum.priority.promoted +
        ' promoted, ' +
        sum.priority.demoted +
        ' demoted</li>' +
        (sum.categoryOverrides.length
          ? '<li>Category changes: ' +
            sum.categoryOverrides
              .map(function (o) {
                return esc(CATEGORY[o.from] + ' → ' + CATEGORY[o.to]) + ' ×' + o.count;
              })
              .join(', ') +
            '</li>'
          : '') +
        '<li>' +
        sum.since.events +
        (sum.since.events === 1 ? ' review change' : ' review changes') +
        ' since this version</li>' +
        '</ul>' +
        (sum.reasons.length
          ? '<span class="lab-label">Your reasons</span><ul class="lab-summary">' +
            sum.reasons
              .slice(0, 20)
              .map(function (r) {
                return '<li>' + (r.new ? '<strong>new</strong> ' : '') + esc(r.text) + '</li>';
              })
              .join('') +
            '</ul>'
          : '');
      if (data.suggest.worker) {
        html +=
          '<div class="lab-actions"><button class="lab-button secondary" data-suggest' +
          (data.proposal ? ' disabled title="Accept or reject the proposal below first"' : '') +
          '>Suggest an update (' +
          esc(data.suggest.model) +
          ', est. ' +
          usd(data.suggest.estimate.usd) +
          ')</button></div>' +
          '<p class="lab-meta">One text-only request: this profile, the counts above and up to 30 of your reasons. No photographs. It only proposes.</p>';
      }
      html += '</section></div>';

      if (data.proposal) {
        var changes;
        try {
          changes = JSON.parse(data.proposal.rationale);
        } catch {
          changes = [];
        }
        html +=
          '<h2>Proposed update</h2>' +
          (changes.length
            ? '<ul class="lab-summary">' +
              changes
                .map(function (c) {
                  return (
                    '<li>' +
                    esc(c.change) +
                    ' <span class="lab-meta">(' +
                    esc(c.evidence) +
                    ')</span></li>'
                  );
                })
                .join('') +
              '</ul>'
            : '<p class="lab-none">No changes proposed: the feedback doesn’t yet support any.</p>') +
          diffHtml(active ? active.body : '', data.proposal.body) +
          '<span class="lab-label">Accept as is, or edit first</span>' +
          '<textarea class="lab-notes lab-profile" data-proposal>' +
          esc(data.proposal.body) +
          '</textarea>' +
          '<div class="lab-actions"><button class="lab-button" data-accept>Accept</button>' +
          '<button class="lab-button secondary" data-reject>Reject</button></div>';
      }

      html += '<h2>Versions</h2>';
      if (!data.versions.length) html += '<p class="lab-none">None yet.</p>';
      else {
        html += '<ul class="lab-versions">';
        data.versions.forEach(function (v) {
          html +=
            '<li><details><summary>v' +
            v.version +
            ' · ' +
            esc(when(v.createdAt)) +
            ' · ' +
            esc(v.source) +
            (v.note ? ' · ' + esc(v.note) : '') +
            '</summary><pre class="lab-diff">' +
            esc(v.body) +
            '</pre>' +
            (active && v.version !== active.version
              ? '<button class="lab-button secondary" data-rollback="' +
                v.version +
                '">Make this the current profile</button>'
              : '') +
            '</details></li>';
        });
        html += '</ul>';
      }
      main.innerHTML = html;

      var body = main.querySelector('[data-body]');
      var count = main.querySelector('[data-count]');
      function updateCount() {
        var n = body.value.trim().length;
        count.textContent =
          n + ' of ' + data.limitChars + ' characters (about ' + Math.ceil(n / 4) + ' tokens)';
        count.classList.toggle('lab-error', n > data.limitChars);
      }
      body.addEventListener('input', updateCount);
      updateCount();
      main.querySelector('[data-save]').addEventListener('click', function () {
        request('POST', '/profile', {
          body: body.value,
          note: main.querySelector('[data-note]').value,
          eventsThrough: data.lastEventId,
        }).then(renderProfile, showError);
      });
      var suggest = main.querySelector('[data-suggest]');
      if (suggest) {
        suggest.addEventListener('click', function () {
          if (
            !confirm(
              'Ask ' +
                data.suggest.model +
                ' for a profile update?\n\nEstimated cost: ' +
                usd(data.suggest.estimate.usd) +
                '. Nothing changes until you accept.',
            )
          )
            return;
          suggest.disabled = true;
          suggest.textContent = 'Writing a suggestion…';
          request('POST', '/profile/suggest', { confirm: true }).then(renderProfile, function (e) {
            suggest.disabled = false;
            showError(e);
          });
        });
      }
      var accept = main.querySelector('[data-accept]');
      if (accept) {
        accept.addEventListener('click', function () {
          request('POST', '/profile/proposals/' + data.proposal.id, {
            action: 'accept',
            body: main.querySelector('[data-proposal]').value,
          }).then(renderProfile, showError);
        });
        main.querySelector('[data-reject]').addEventListener('click', function () {
          request('POST', '/profile/proposals/' + data.proposal.id, { action: 'reject' }).then(
            renderProfile,
            showError,
          );
        });
      }
      main.querySelectorAll('[data-rollback]').forEach(function (b) {
        b.addEventListener('click', function () {
          request('POST', '/profile/rollback', { version: Number(b.dataset.rollback) }).then(
            renderProfile,
            showError,
          );
        });
      });
    });
  }

  // ── Queue ─────────────────────────────────────────────────────────────

  function renderQueue() {
    setNav('queue');
    return request('GET', '/queue').then(function (data) {
      var filters = prefs.queue || { status: 'open' };
      var frames = data.frames.filter(function (f) {
        return matches(f, filters);
      });
      frames.sort(function (a, b) {
        return (
          PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
          (b.category === 'standout') - (a.category === 'standout') ||
          (a.rollKey < b.rollKey ? -1 : a.rollKey > b.rollKey ? 1 : 0) ||
          (a.file < b.file ? -1 : 1)
        );
      });
      var html =
        '<h1>Queue</h1><p class="lab-meta">Every analyzed frame, most urgent first. ' +
        data.frames.length +
        ' analyzed in all.</p>' +
        filtersHtml(filters) +
        '<p class="lab-meta">' +
        frames.length +
        ' shown</p><ul class="lab-queue">';
      frames.forEach(function (f) {
        html +=
          '<li><a href="#/roll/' +
          encodeURIComponent(f.rollKey) +
          '/' +
          esc(f.sourceId) +
          '">' +
          '<img src="' +
          esc(img(f.thumb)) +
          '" alt="" loading="lazy"><div>' +
          '<span class="lab-file" style="font-family:var(--mono);font-size:0.8rem">' +
          esc(f.rollKey.replace(/\/\.$/, '')) +
          ' · ' +
          esc(f.file) +
          '</span> ' +
          chip(CATEGORY[f.category], f.category) +
          ' ' +
          chip(f.priority, f.priority) +
          (f.status !== 'todo' ? ' ' + chip(STATUS[f.status], f.status) : '') +
          '<p>' +
          esc(f.edit) +
          '</p></div></a></li>';
      });
      html += '</ul>';
      if (data.frames.length === 0)
        html += '<p class="lab-none">Nothing analyzed yet. Start from <a href="#/">Rolls</a>.</p>';
      main.innerHTML = html;
      bindFilters('queue', renderQueue);
    });
  }

  // ── Selection (#/selection): what's on the site (selection.ts) ──────────
  //
  // Hearts and standouts are only reasons to look. Each photograph is put on
  // the site, or not, by its own button, beside what its roll already has there.

  var SELECTION = [
    [
      'decide',
      'Standouts to decide',
      function (f) {
        return f.standout !== null && f.published === null;
      },
    ],
    [
      'published',
      'On the site',
      function (f) {
        return f.published === true;
      },
    ],
    [
      'liked',
      'Hearted, not on the site',
      function (f) {
        return f.rating !== null && f.published !== true;
      },
    ],
    [
      'later',
      'Not for now',
      function (f) {
        return f.published === false;
      },
    ],
  ];
  var selectionScroll = 0; // where the list was when a photograph was opened from it

  function renderSelection() {
    setNav('selection');
    return request('GET', '/selection').then(function (data) {
      var view =
        SELECTION.filter(function (v) {
          return v[0] === prefs.selection;
        })[0] || SELECTION[0];
      var frames = {};
      var html =
        '<h1>Selection</h1><p class="lab-meta">Only what you publish here is on the site, from the next deploy. ' +
        'Hearts and standouts don’t decide it.</p><div class="lab-filters" data-views></div>';
      data.rolls.forEach(function (roll) {
        roll.frames.forEach(function (f) {
          frames[f.sourceId] = f;
          f.rollKey = roll.key;
        });
        var chosen = roll.frames.filter(view[2]);
        if (chosen.length === 0) return;
        // Deciding is comparing: the same size, in the same place.
        var beside = view[0] === 'published' ? [] : roll.frames.filter(SELECTION[1][2]);
        html +=
          '<section class="lab-select"><h2><a href="#/roll/' +
          encodeURIComponent(roll.key) +
          '">' +
          esc(roll.key.replace(/\/\.$/, '')) +
          '</a> <span class="lab-meta">' +
          esc(roll.filmStock) +
          '</span></h2><ul>' +
          chosen.map(card).join('') +
          '</ul>' +
          (view[0] === 'published'
            ? ''
            : beside.length
              ? '<h3 class="lab-label">Already on the site from this roll</h3><ul>' +
                beside.map(card).join('') +
                '</ul>'
              : '<p class="lab-meta">Nothing from this roll is on the site.</p>') +
          '</section>';
      });
      main.innerHTML = html;
      if (!main.querySelector('.lab-select'))
        main.insertAdjacentHTML('beforeend', '<p class="lab-none">Nothing here.</p>');
      views();
      window.scrollTo(0, selectionScroll);
      selectionScroll = 0;

      function views() {
        var all = Object.keys(frames).map(function (id) {
          return frames[id];
        });
        main.querySelector('[data-views]').innerHTML = SELECTION.map(function (v) {
          return (
            '<button type="button" class="lab-button' +
            (v === view ? '' : ' secondary') +
            '" aria-pressed="' +
            (v === view) +
            '" data-view="' +
            v[0] +
            '">' +
            v[1] +
            ' ' +
            all.filter(v[2]).length +
            '</button>'
          );
        }).join('');
      }

      function card(f) {
        function button(action, text, quiet) {
          return (
            '<button type="button" class="lab-button' +
            (quiet ? ' secondary' : '') +
            '" data-do="' +
            action +
            '" aria-label="' +
            esc(text + ': ' + f.file) +
            '">' +
            text +
            '</button>'
          );
        }
        return (
          '<li data-frame="' +
          f.sourceId +
          '"><a href="#/roll/' +
          encodeURIComponent(f.rollKey) +
          '/' +
          f.sourceId +
          '"><img src="' +
          esc(img(f.avif[0].key)) +
          '" srcset="' +
          esc(srcset(f.avif)) +
          '" sizes="(min-width: 50rem) 24rem, 92vw" width="' +
          f.width +
          '" height="' +
          f.height +
          '" alt="' +
          esc(f.file) +
          '" loading="lazy"></a><p class="lab-meta">' +
          (f.published ? chip('On the site', 'current') + ' ' : '') +
          (f.published === false ? chip('Not for now') + ' ' : '') +
          (f.sourceId === data.home && f.published ? chip('Front page', 'current') + ' ' : '') +
          (f.standout !== null ? chip('Standout', 'standout') + ' ' : '') +
          (f.rating ? '<span role="img" aria-label="Hearted">♥</span>' : '') +
          '</p>' +
          (f.standout && !f.published ? '<p>' + esc(f.standout) + '</p>' : '') +
          '<div class="lab-actions">' +
          (f.published
            ? (f.sourceId === data.home ? '' : button('home', 'Use on front page', true)) +
              button('no', 'Take off', true)
            : button('yes', 'Publish') +
              (f.published === false
                ? button('undecided', 'Decide later', true)
                : button('no', 'Not for now', true))) +
          '</div></li>'
        );
      }

      // A decided photograph stays where it is until the view changes, so it can be undone.
      function redraw(id, focus) {
        main.querySelectorAll('[data-frame="' + id + '"]').forEach(function (li) {
          li.outerHTML = card(frames[id]);
        });
        if (focus) {
          var next = main.querySelector('[data-frame="' + id + '"] [data-do]');
          if (next) next.focus({ preventScroll: true });
        }
        views();
      }

      main.onclick = function (event) {
        var view = event.target.closest('[data-view]');
        if (view) {
          prefs.selection = view.dataset.view;
          savePrefs();
          renderSelection().catch(showError);
          return;
        }
        if (event.target.closest('[data-frame] a')) selectionScroll = window.scrollY;
        var pressed = event.target.closest('[data-do]');
        if (!pressed) return;
        var id = pressed.closest('[data-frame]').dataset.frame;
        var action = pressed.dataset.do;
        pressed.disabled = true;
        var saving =
          action === 'home'
            ? request('PUT', '/selection/home', { sourceId: id }).then(function (saved) {
                var before = data.home;
                data.home = saved.home;
                if (frames[before]) redraw(before);
              })
            : request('PUT', '/selection/' + id, {
                published: { yes: true, no: false, undecided: null }[action],
              }).then(function (saved) {
                frames[id].published = saved.published;
              });
        saving.then(
          function () {
            redraw(id, true);
          },
          function (error) {
            pressed.disabled = false;
            showError(error);
            window.scrollTo(0, 0);
          },
        );
      };
    });
  }

  // ── Router ────────────────────────────────────────────────────────────

  var keyHandler = null;
  document.addEventListener('keydown', function (event) {
    if (keyHandler) keyHandler(event);
  });

  window.addEventListener('pagehide', function () {
    flushCommit(true);
  });

  // ── Uploads (#/upload): a roll from a phone or a desktop ────────────────
  //
  // Each file goes up in numbered pieces (uploads.ts), three at a time, each
  // with its SHA-256; a piece that fails is retried with growing pauses for
  // as long as the page is open. Safari can suspend a background tab or lose
  // the page: choosing the same file again finds the upload on the server
  // and sends only the missing pieces. Once every piece is in, the server
  // does the rest and the page can be closed.

  var UPLOAD_EXT = /\.(zip|tiff?|jpe?g|png|webp)$/i;
  var PARALLEL = 3;
  var uploads = []; // local items: { key, files, slug, fields, status, id, sent, total, ... }
  var uploadSeq = 0;
  var wakeLock = null;

  function bytes(n) {
    if (n >= 1073741824) return +(n / 1073741824).toFixed(n >= 10737418240 ? 0 : 2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(n >= 104857600 ? 0 : 1) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }
  function duration(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '';
    if (seconds < 90) return Math.max(1, Math.round(seconds)) + ' s';
    if (seconds < 5400) return Math.round(seconds / 60) + ' min';
    return (seconds / 3600).toFixed(1) + ' h';
  }
  function slugOf(name) {
    return name
      .replace(/\.[^.]+$/, '')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
  }
  function hex(buffer) {
    return Array.prototype.map
      .call(new Uint8Array(buffer), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      })
      .join('');
  }
  function activeUpload() {
    return uploads.some(function (u) {
      return u.status === 'uploading';
    });
  }
  function keepAwake(on) {
    if (on && !wakeLock && window.navigator.wakeLock) {
      window.navigator.wakeLock.request('screen').then(
        function (lock) {
          wakeLock = lock;
          lock.addEventListener('release', function () {
            wakeLock = null;
          });
        },
        function () {},
      );
    } else if (!on && wakeLock) {
      wakeLock.release();
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', function () {
    // iOS drops the wake lock when the page is hidden; take it back on return.
    if (document.visibilityState === 'visible' && activeUpload()) keepAwake(true);
  });
  window.addEventListener('beforeunload', function (event) {
    if (activeUpload()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  /** Files picked or dropped: each ZIP is a roll; loose scans together are one roll. */
  function addFiles(list) {
    var files = Array.prototype.slice.call(list);
    var refused = files.filter(function (f) {
      return !UPLOAD_EXT.test(f.name);
    });
    var zips = files.filter(function (f) {
      return /\.zip$/i.test(f.name);
    });
    var loose = files.filter(function (f) {
      return UPLOAD_EXT.test(f.name) && !/\.zip$/i.test(f.name);
    });
    zips.forEach(function (f) {
      uploads.push(newItem([f], f.name));
    });
    if (loose.length) uploads.push(newItem(loose, loose.length === 1 ? loose[0].name : ''));
    if (location.hash !== '#/upload') location.hash = '#/upload';
    else renderUpload();
    if (refused.length) {
      showError(
        new Error(
          'Skipped ' +
            refused
              .map(function (f) {
                return f.name;
              })
              .slice(0, 3)
              .join(', ') +
            ': only ZIP archives and TIFF, JPEG, PNG or WebP scans.',
        ),
      );
    }
  }
  function newItem(files, name) {
    uploadSeq += 1;
    return {
      key: 'u' + uploadSeq,
      files: files,
      slug: slugOf(name),
      fields: { filmStock: '', camera: '', location: '', date: '' },
      status: 'ready',
      id: null,
      sent: 0,
      total: files.reduce(function (sum, f) {
        return sum + f.size;
      }, 0),
      samples: [],
      note: '',
      error: '',
    };
  }

  function startUpload(item) {
    item.status = 'starting';
    item.error = '';
    renderUpload();
    request('POST', '/uploads', {
      slug: item.slug,
      files: item.files.map(function (f) {
        return { name: f.name, size: f.size, lastModified: f.lastModified };
      }),
      filmStock: item.fields.filmStock,
      camera: item.fields.camera,
      location: item.fields.location,
      date: item.fields.date,
      again: item.again === true,
    }).then(
      function (result) {
        if (result.suggestion !== undefined) {
          item.status = 'ready';
          item.error =
            'There is already a roll called ' +
            item.slug +
            '.' +
            (result.suggestion ? ' Suggested instead: ' + result.suggestion + '.' : '');
          if (result.suggestion) item.slug = result.suggestion;
          renderUpload();
          return;
        }
        if (result.already) {
          item.status = 'already';
          item.already = result.already;
          renderUpload();
          return;
        }
        sendPieces(item, result.import);
      },
      function (error) {
        item.status = 'ready';
        item.error = error.message;
        renderUpload();
      },
    );
  }

  function sendPieces(item, view) {
    item.id = view.id;
    item.slug = view.slug;
    if (view.state !== 'uploading') {
      // Already complete on the server: it's unpacking or done.
      item.status = 'server';
      renderUpload();
      return;
    }
    var queue = [];
    item.sent = 0;
    view.files.forEach(function (f) {
      var have = {};
      f.received.forEach(function (c) {
        have[c] = true;
        item.sent += Math.min(f.chunkSize, f.size - c * f.chunkSize);
      });
      for (var c = 0; c < f.chunks; c += 1) if (!have[c]) queue.push({ file: f, chunk: c });
    });
    item.resumedAt = item.sent;
    item.status = 'uploading';
    item.samples = [{ t: Date.now(), sent: item.sent }];
    keepAwake(true);
    renderUpload();

    var running = 0;
    var finished = false;
    function next() {
      if (finished) return;
      if (item.status !== 'uploading') return;
      if (!queue.length) {
        if (running === 0) {
          finished = true;
          item.status = 'server';
          keepAwake(activeUpload());
          renderUpload();
        }
        return;
      }
      var piece = queue.shift();
      running += 1;
      sendPiece(item, piece, 0).then(
        function () {
          running -= 1;
          next();
        },
        function (error) {
          running -= 1;
          finished = true;
          item.status = 'error';
          item.error = error.message;
          keepAwake(activeUpload());
          renderUpload();
        },
      );
    }
    for (var i = 0; i < PARALLEL; i += 1) next();
  }

  function sendPiece(item, piece, attempt) {
    var f = piece.file;
    var start = piece.chunk * f.chunkSize;
    var blob = item.files[f.idx].slice(start, Math.min(start + f.chunkSize, f.size));
    return blob
      .arrayBuffer()
      .then(function (buffer) {
        return window.crypto.subtle.digest('SHA-256', buffer).then(function (digest) {
          return fetch(API + '/uploads/' + item.id + '/files/' + f.idx + '/chunks/' + piece.chunk, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream', 'x-chunk-sha256': hex(digest) },
            body: buffer,
          });
        });
      })
      .then(function (res) {
        if (res.ok) {
          item.sent += blob.size;
          item.note = '';
          item.samples.push({ t: Date.now(), sent: item.sent });
          if (item.samples.length > 30) item.samples.shift();
          updateProgress(item);
          return;
        }
        if (res.status === 401) {
          location.href = '/private/lab/';
          throw new Error('Signed out');
        }
        return res.json().then(
          function (data) {
            var error = new Error(data.error || 'Upload refused (' + res.status + ')');
            error.permanent = res.status < 500 && res.status !== 408 && res.status !== 429;
            throw error;
          },
          function () {
            var error = new Error('Upload refused (' + res.status + ')');
            error.permanent = false;
            throw error;
          },
        );
      })
      .catch(function (error) {
        if (error.permanent || item.status !== 'uploading') throw error;
        // A dropped connection or a suspended page: wait and try the same piece again.
        var wait = Math.min(30000, 1000 * Math.pow(2, attempt));
        item.note = 'Connection lost. Trying again in ' + Math.round(wait / 1000) + ' s.';
        updateProgress(item);
        return new Promise(function (resolve) {
          setTimeout(resolve, wait);
        }).then(function () {
          return sendPiece(item, piece, attempt + 1);
        });
      });
  }

  function progressText(item) {
    var first = item.samples[0];
    var last = item.samples[item.samples.length - 1];
    var seconds = (last.t - first.t) / 1000;
    var speed = seconds > 1 ? (last.sent - first.sent) / seconds : 0;
    var left = item.total - item.sent;
    return (
      bytes(item.sent) +
      ' of ' +
      bytes(item.total) +
      (speed > 0 ? ' · ' + bytes(speed) + '/s · ' + duration(left / speed) + ' left' : '') +
      (item.resumedAt ? ' · resumed' : '')
    );
  }
  function updateProgress(item) {
    var row = main.querySelector('[data-upload="' + item.key + '"]');
    if (!row) return;
    var bar = row.querySelector('progress');
    if (bar) bar.value = item.sent / item.total;
    var text = row.querySelector('[data-progress]');
    if (text) text.textContent = progressText(item);
    var note = row.querySelector('[data-note]');
    if (note) note.textContent = item.note;
  }

  var SERVER_STAGE = {
    queued: 'Received. Waiting its turn.',
    extracting: 'Unpacking',
    validating: 'Checking each scan',
    waiting: 'Waiting for another import to finish',
    previews: 'Making previews',
  };
  function stageText(view) {
    var label =
      view.state === 'queued'
        ? SERVER_STAGE.queued
        : SERVER_STAGE[view.stage] || SERVER_STAGE[view.state] || view.state;
    return (
      label + (view.total && view.state !== 'queued' ? ' · ' + view.done + ' of ' + view.total : '')
    );
  }

  function reportHtml(report) {
    var lines = [];
    if (report.duplicates && report.duplicates.length) {
      lines.push(
        report.duplicates.length +
          ' already in the archive, skipped: ' +
          report.duplicates
            .slice(0, 4)
            .map(function (d) {
              return esc(d.file) + ' (' + esc(d.existing) + ')';
            })
            .join(', ') +
          (report.duplicates.length > 4 ? ', …' : ''),
      );
    }
    if (report.unsupported && report.unsupported.length) {
      lines.push(
        report.unsupported.length +
          ' in a format the pipeline doesn’t read (export TIFF or JPEG): ' +
          esc(report.unsupported.slice(0, 4).join(', ')) +
          (report.unsupported.length > 4 ? ', …' : ''),
      );
    }
    if (report.notImages && report.notImages.length) {
      lines.push('Not images, skipped: ' + esc(report.notImages.slice(0, 4).join(', ')));
    }
    if (report.links && report.links.length)
      lines.push(report.links.length + ' links, never extracted.');
    if (report.ignored) lines.push(report.ignored + ' other files ignored.');
    return lines.length
      ? '<ul class="lab-upload-report">' +
          lines
            .map(function (l) {
              return '<li>' + l + '</li>';
            })
            .join('') +
          '</ul>'
      : '';
  }

  function itemForm(item) {
    var disabled = item.status === 'starting' ? ' disabled' : '';
    var names = item.files
      .map(function (f) {
        return f.name;
      })
      .slice(0, 3)
      .join(', ');
    return (
      '<li class="lab-upload" data-upload="' +
      item.key +
      '">' +
      '<p class="lab-upload-file">' +
      esc(names) +
      (item.files.length > 3 ? ' and ' + (item.files.length - 3) + ' more' : '') +
      ' <span class="lab-meta">' +
      bytes(item.total) +
      '</span></p>' +
      '<div class="lab-upload-fields">' +
      '<label><span class="lab-label">Roll name</span><input data-field="slug" value="' +
      esc(item.slug) +
      '" autocapitalize="none" autocorrect="off" spellcheck="false" required' +
      disabled +
      '></label>' +
      '<label><span class="lab-label">Film stock</span><input data-field="filmStock" list="lab-stocks" value="' +
      esc(item.fields.filmStock) +
      '" autocapitalize="none"' +
      disabled +
      '></label>' +
      '<label><span class="lab-label">Camera</span><input data-field="camera" value="' +
      esc(item.fields.camera) +
      '"' +
      disabled +
      '></label>' +
      '<label><span class="lab-label">Location</span><input data-field="location" value="' +
      esc(item.fields.location) +
      '"' +
      disabled +
      '></label>' +
      '<label><span class="lab-label">Date</span><input data-field="date" placeholder="e.g. March 2026" value="' +
      esc(item.fields.date) +
      '"' +
      disabled +
      '></label>' +
      '</div>' +
      (item.error ? '<p class="lab-error" role="alert">' + esc(item.error) + '</p>' : '') +
      '<div class="lab-actions"><button class="lab-button" data-start' +
      disabled +
      '>' +
      (item.status === 'starting' ? 'Starting…' : 'Upload') +
      '</button><button class="lab-button secondary" data-remove>Remove</button></div>' +
      '</li>'
    );
  }

  function itemLive(item, view) {
    var body;
    if (item.status === 'uploading') {
      body =
        '<progress max="1" value="' +
        item.sent / item.total +
        '"></progress><p class="lab-meta"><span data-progress>' +
        esc(progressText(item)) +
        '</span> <span class="lab-error" data-note>' +
        esc(item.note) +
        '</span></p>' +
        '<div class="lab-actions"><button class="lab-button secondary" data-pause>Pause</button>' +
        '<button class="lab-quiet" data-cancel>Cancel</button></div>';
    } else if (item.status === 'paused' || item.status === 'error') {
      body =
        '<progress max="1" value="' +
        item.sent / item.total +
        '"></progress><p class="lab-meta">' +
        (item.status === 'paused' ? 'Paused at ' : 'Stopped at ') +
        bytes(item.sent) +
        ' of ' +
        bytes(item.total) +
        '.</p>' +
        (item.error ? '<p class="lab-error" role="alert">' + esc(item.error) + '</p>' : '') +
        '<div class="lab-actions"><button class="lab-button" data-resume>Resume</button>' +
        '<button class="lab-quiet" data-cancel>Cancel</button></div>';
    } else if (item.status === 'already') {
      body =
        '<p>Already imported as <a href="#/">' +
        esc(item.already) +
        '</a>. Nothing was uploaded.</p><div class="lab-actions"><button class="lab-button secondary" data-remove>Dismiss</button></div>';
    } else {
      body = view ? serverBody(view) : '<p class="lab-meta">Received.</p>';
    }
    return (
      '<li class="lab-upload" data-upload="' +
      item.key +
      '"><p class="lab-upload-file"><strong>' +
      esc(item.slug) +
      '</strong> <span class="lab-meta">' +
      bytes(item.total) +
      '</span></p>' +
      body +
      '</li>'
    );
  }

  function serverBody(view) {
    var out = '';
    if (view.state === 'done') {
      out +=
        '<p>' +
        (view.photos
          ? view.photos + ' photograph' + (view.photos === 1 ? '' : 's') + ' imported.'
          : esc(view.message)) +
        (view.rolls.length
          ? ' ' +
            view.rolls
              .map(function (key) {
                return (
                  '<a href="#/roll/' +
                  encodeURIComponent(key) +
                  '">Open ' +
                  esc(key.replace(/\/\.$/, '')) +
                  '</a>'
                );
              })
              .join(' · ')
          : '') +
        '</p>' +
        reportHtml(view.report) +
        '<div class="lab-actions"><button class="lab-quiet" data-dismiss="' +
        view.id +
        '">Clear</button></div>';
    } else if (view.state === 'failed') {
      out +=
        '<p class="lab-error" role="alert">' +
        esc(view.message) +
        '</p>' +
        reportHtml(view.report) +
        '<div class="lab-actions"><input class="lab-reason" data-rename-input="' +
        view.id +
        '" value="' +
        esc(view.slug) +
        '" aria-label="Roll name" autocapitalize="none"><button class="lab-button" data-retry="' +
        view.id +
        '">Retry</button><button class="lab-quiet" data-server-cancel="' +
        view.id +
        '">Delete upload</button></div>';
    } else if (view.state === 'cancelled' || view.state === 'expired') {
      out +=
        '<p class="lab-meta">' +
        (view.state === 'cancelled' ? 'Canceled.' : 'Deleted after being left unfinished.') +
        '</p><div class="lab-actions"><button class="lab-quiet" data-dismiss="' +
        view.id +
        '">Clear</button></div>';
    } else if (view.state === 'uploading') {
      var got = 0;
      var all = 0;
      view.files.forEach(function (f) {
        all += f.size;
        f.received.forEach(function (c) {
          got += Math.min(f.chunkSize, f.size - c * f.chunkSize);
        });
      });
      out +=
        '<progress max="1" value="' +
        (all ? got / all : 0) +
        '"></progress><p class="lab-meta">Paused at ' +
        bytes(got) +
        ' of ' +
        bytes(all) +
        '. Choose the same file again to carry on: only the rest is sent.</p>' +
        '<div class="lab-actions"><button class="lab-button" data-pick>Choose file</button>' +
        '<button class="lab-quiet" data-server-cancel="' +
        view.id +
        '">Delete upload</button></div>';
    } else {
      out +=
        '<progress max="1"' +
        (view.total ? ' value="' + view.done / view.total + '"' : '') +
        '></progress><p class="lab-meta">' +
        esc(stageText(view)) +
        '. You can close this page.</p>' +
        (view.state === 'queued' || view.state === 'extracting'
          ? '<div class="lab-actions"><button class="lab-quiet" data-server-cancel="' +
            view.id +
            '">Cancel</button></div>'
          : '');
    }
    return out;
  }

  function renderUpload() {
    setNav('upload');
    return request('GET', '/uploads').then(function (data) {
      if (location.hash !== '#/upload') return;
      var byId = {};
      data.imports.forEach(function (v) {
        byId[v.id] = v;
      });
      var local = {};
      uploads.forEach(function (u) {
        if (u.id) local[u.id] = u;
      });
      var html =
        '<h1>Upload a roll</h1>' +
        '<p class="lab-meta">A ZIP of the roll’s folder (in Files: touch and hold the folder, then Compress), or the scans themselves. ' +
        'TIFF, JPEG, PNG or WebP, up to ' +
        bytes(data.maxUploadBytes) +
        '. Originals are kept exactly as uploaded. Nothing is analyzed until you ask.</p>';
      if (!data.worker) {
        html +=
          '<div class="lab-panel warn">This server doesn’t take uploads; use the live site.</div>';
      }
      html +=
        '<div class="lab-drop" data-drop tabindex="-1">' +
        '<button class="lab-button" data-pick>Choose a ZIP or scans</button>' +
        '<span class="lab-meta lab-drop-hint"> or drop them here</span>' +
        '<input type="file" data-file multiple hidden accept=".zip,.tif,.tiff,.jpg,.jpeg,.png,.webp,application/zip,image/tiff,image/jpeg,image/png,image/webp">' +
        '</div>' +
        '<datalist id="lab-stocks">' +
        data.stocks
          .map(function (s) {
            return '<option value="' + esc(s) + '">';
          })
          .join('') +
        '</datalist>';

      var rows = uploads.map(function (item) {
        if (item.status === 'ready' || item.status === 'starting') return itemForm(item);
        return itemLive(item, item.id ? byId[item.id] : null);
      });
      if (rows.length) html += '<ul class="lab-uploads">' + rows.join('') + '</ul>';
      if (activeUpload()) {
        html +=
          '<p class="lab-meta lab-upload-help">Keep this page open until the upload finishes. ' +
          'If Safari closes it, open Film Lab again and choose the same file: it carries on where it stopped. ' +
          'Once it says Received, you can close the page.</p>';
      }
      var earlier = data.imports.filter(function (v) {
        return !local[v.id];
      });
      if (earlier.length) {
        html +=
          '<h2>Recent uploads</h2><ul class="lab-uploads">' +
          earlier
            .map(function (v) {
              return (
                '<li class="lab-upload"><p class="lab-upload-file"><strong>' +
                esc(v.slug) +
                '</strong> <span class="lab-meta">' +
                when(v.updatedAt) +
                '</span></p>' +
                serverBody(v) +
                '</li>'
              );
            })
            .join('') +
          '</ul>';
      }
      main.innerHTML = html;
      bindUpload(data);
      var busy = data.imports.some(function (v) {
        return ['queued', 'extracting', 'importing'].indexOf(v.state) >= 0;
      });
      schedulePoll(busy, function () {
        if (location.hash === '#/upload' && !activeUpload()) renderUpload();
      });
    });
  }

  function bindUpload() {
    var input = main.querySelector('[data-file]');
    main.querySelectorAll('[data-pick]').forEach(function (b) {
      b.addEventListener('click', function () {
        input.click();
      });
    });
    input.addEventListener('change', function () {
      if (input.files && input.files.length) addFiles(input.files);
    });
    var drop = main.querySelector('[data-drop]');
    ['dragenter', 'dragover'].forEach(function (name) {
      drop.addEventListener(name, function (event) {
        event.preventDefault();
        drop.classList.add('over');
      });
    });
    ['dragleave', 'drop'].forEach(function (name) {
      drop.addEventListener(name, function () {
        drop.classList.remove('over');
      });
    });
    drop.addEventListener('drop', function (event) {
      event.preventDefault();
      if (event.dataTransfer && event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
    });

    uploads.forEach(function (item) {
      var row = main.querySelector('[data-upload="' + item.key + '"]');
      if (!row) return;
      row.querySelectorAll('[data-field]').forEach(function (field) {
        field.addEventListener('input', function () {
          var name = field.getAttribute('data-field');
          if (name === 'slug') item.slug = field.value.trim();
          else item.fields[name] = field.value;
        });
      });
      var on = function (selector, fn) {
        var el = row.querySelector(selector);
        if (el) el.addEventListener('click', fn);
      };
      on('[data-start]', function () {
        startUpload(item);
      });
      on('[data-remove]', function () {
        uploads.splice(uploads.indexOf(item), 1);
        renderUpload();
      });
      on('[data-pause]', function () {
        item.status = 'paused';
        keepAwake(activeUpload());
        renderUpload();
      });
      on('[data-resume]', function () {
        startUpload(item);
      });
      on('[data-cancel]', function () {
        var was = item.status;
        item.status = 'cancelled';
        var drop = function () {
          uploads.splice(uploads.indexOf(item), 1);
          keepAwake(activeUpload());
          renderUpload();
        };
        if (item.id) {
          request('POST', '/uploads/' + item.id + '/cancel', {}).then(drop, function (error) {
            item.status = was;
            showError(error);
          });
        } else drop();
      });
    });

    main.querySelectorAll('[data-dismiss]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-dismiss');
        request('POST', '/uploads/' + id + '/dismiss', {}).then(function () {
          uploads = uploads.filter(function (u) {
            return u.id !== id;
          });
          renderUpload();
        }, showError);
      });
    });
    main.querySelectorAll('[data-server-cancel]').forEach(function (b) {
      b.addEventListener('click', function () {
        request('POST', '/uploads/' + b.getAttribute('data-server-cancel') + '/cancel', {}).then(
          renderUpload,
          showError,
        );
      });
    });
    main.querySelectorAll('[data-retry]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-retry');
        var field = main.querySelector('[data-rename-input="' + id + '"]');
        var rename =
          field && field.value.trim() && field.defaultValue !== field.value
            ? request('POST', '/uploads/' + id + '/rename', { slug: field.value.trim() })
            : Promise.resolve();
        b.disabled = true;
        rename
          .then(function () {
            return request('POST', '/uploads/' + id + '/retry', {});
          })
          .then(renderUpload, function (error) {
            b.disabled = false;
            showError(error);
          });
      });
    });
  }

  function route() {
    flushCommit(false);
    clearTimeout(pollTimer);
    keyHandler = null;
    main.onclick = null;
    var hash = location.hash.replace(/^#/, '') || '/';
    var parts = hash.split('/').filter(Boolean);
    var done;
    if (parts[0] === 'queue') done = renderQueue();
    else if (parts[0] === 'selection') done = renderSelection();
    else if (parts[0] === 'profile') done = renderProfile();
    else if (parts[0] === 'upload') done = renderUpload();
    else if (parts[0] === 'roll' && parts[1] && parts[2])
      done = renderFrame(decodeURIComponent(parts[1]), parts[2]);
    else if (parts[0] === 'roll' && parts[1]) {
      delete rollCache[decodeURIComponent(parts[1])];
      done = renderRoll(decodeURIComponent(parts[1]));
    } else done = renderLibrary();
    done.catch(function (error) {
      main.innerHTML = '';
      showError(error);
    });
  }

  window.addEventListener('hashchange', route);
  route();
})();
