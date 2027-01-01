// The Film Lab's page script: plain browser JavaScript, no bundler, served
// as-is by tools/serve behind the /private session (lab/lab.ts). Every view
// is rendered from the JSON API into <main id="lab">; the URL hash is the
// view (#/, #/queue, #/roll/<key>, #/roll/<key>/<sourceId>).
(function () {
  'use strict';

  var API = '/private/lab/api';
  var main = document.getElementById('lab');
  var pollTimer = null;
  var rollCache = {}; // key -> last roll detail, for paging between frames

  var CATEGORY = {
    keep_as_scanned: 'Keep as scanned',
    batch_correction: 'Batch correction',
    individual_edit: 'Individual edit',
    low_priority: 'Low priority',
    standout: 'Standout',
  };
  var STATUS = { todo: 'To do', edited: 'Edited', skipped: 'Skipped', completed: 'Completed' };
  var STATUS_KEYS = { t: 'todo', e: 'edited', s: 'skipped', c: 'completed' };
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

  function setNav(name) {
    document.querySelectorAll('[data-nav]').forEach(function (a) {
      a.classList.toggle('active', a.dataset.nav === name);
    });
  }

  function schedulePoll(active, fn) {
    clearTimeout(pollTimer);
    if (active) pollTimer = setTimeout(fn, 4000);
  }

  function filtersHtml(filters, includeStatusDefault) {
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
      var analysed = data.rolls.filter(function (r) {
        return r.analysis.state !== 'none';
      }).length;
      var reviewed = 0;
      var total = 0;
      data.rolls.forEach(function (r) {
        total += r.frameCount;
        reviewed += r.review.completed + r.review.skipped;
      });
      var s = data.spending;
      var html =
        '<h1>Rolls</h1>' +
        '<p class="lab-meta">' +
        esc(data.config.model) +
        ', effort ' +
        esc(data.config.effort) +
        ', ' +
        data.config.concurrency +
        ' at a time. Settings in lab/config.yaml.</p>';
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
        analysed +
        ' / ' +
        data.rolls.length +
        '</strong>rolls analysed</div>' +
        '<div><strong>' +
        reviewed +
        ' / ' +
        total +
        '</strong>frames done or skipped</div>' +
        '<div><strong>' +
        usd(s.costUsd) +
        '</strong>spent, ' +
        s.calls +
        ' call' +
        (s.calls === 1 ? '' : 's') +
        (s.failedCalls ? ' (' + s.failedCalls + ' failed)' : '') +
        '</div>' +
        '</div>';
      var u = data.unprocessed;
      html += '<div class="lab-actions" style="margin-bottom:1.5rem">';
      if (!data.config.worker) {
        // Nothing to offer: this server never analyses.
      } else if (u.rolls.length > 0) {
        html +=
          '<button class="lab-button" data-analyse-all>Analyse ' +
          u.rolls.length +
          ' unprocessed roll' +
          (u.rolls.length === 1 ? '' : 's') +
          ' (' +
          u.frames +
          ' frames, about ' +
          usd(u.usd) +
          ')</button>';
      } else {
        html +=
          '<span class="lab-meta" style="margin:0">Every roll has been analysed or is queued.</span>';
      }
      if (busy)
        html += '<button class="lab-button secondary" data-cancel-all>Cancel queued</button>';
      html += '</div><ul class="lab-rolls">';
      data.rolls.forEach(function (r) {
        var done = r.review.completed + r.review.skipped;
        var jobChip = '';
        if (r.job && r.job.status === 'failed') jobChip = chip('Failed', 'failed');
        else if (r.job && (r.job.status === 'queued' || r.job.status === 'running')) {
          jobChip = chip(r.job.status === 'running' ? 'Analysing' : 'Queued', r.job.status);
        }
        var state = { none: 'Not analysed', current: 'Analysed', stale: 'Stale' }[r.analysis.state];
        html +=
          '<li class="lab-roll"><a href="#/roll/' +
          encodeURIComponent(r.key) +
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
          (r.analysis.state === 'none' ? '~' + usd(r.estimate.usd) : usd(r.analysis.costUsd)) +
          '</span></div>' +
          '</div></li>';
      });
      html += '</ul>';
      main.innerHTML = html;

      var all = main.querySelector('[data-analyse-all]');
      if (all) {
        all.addEventListener('click', function () {
          var ok = confirm(
            'Analyse ' +
              u.rolls.length +
              ' rolls (' +
              u.frames +
              ' frames) with ' +
              data.config.model +
              '?\n\nEstimated cost: about ' +
              usd(u.usd) +
              '. This is billed to your Anthropic account.',
          );
          if (!ok) return;
          all.disabled = true;
          request('POST', '/analyze', { rolls: 'unprocessed' }).then(route, showError);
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

  function renderRoll(key) {
    setNav('library');
    return request('GET', '/rolls/' + encodeURIComponent(key)).then(function (roll) {
      rollCache[key] = roll;
      var a = roll.analysis;
      var job = roll.job;
      var busy = job && (job.status === 'queued' || job.status === 'running');
      var filters = prefs.roll || {};
      var html =
        '<p class="lab-meta"><a href="#/">Rolls</a></p>' +
        '<h1>' +
        esc(roll.batch) +
        (roll.roll === '.' ? '' : ' / ' + esc(roll.roll)) +
        '</h1>' +
        '<p class="lab-meta">' +
        roll.frames.length +
        ' frames' +
        (roll.filmStock ? ' · ' + esc(roll.filmStock) : ' · film stock not noted in rolls.yaml') +
        (roll.notes ? ' · “' + esc(roll.notes) + '”' : '') +
        '</p>';

      if (job && job.status === 'failed') {
        html +=
          '<div class="lab-panel warn"><span class="lab-error">Analysis failed:</span> ' +
          esc(job.error) +
          '</div>';
      } else if (busy) {
        html +=
          '<div class="lab-panel">' +
          chip(job.status === 'running' ? 'Analysing' : 'Queued', job.status) +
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
          ? 'Analyse this roll'
          : a.state === 'stale'
            ? 'Re-analyse (inputs changed)'
            : 'Re-analyse';
        html +=
          '<button class="lab-button' +
          (a && a.state === 'current' ? ' secondary' : '') +
          '" data-analyse>' +
          esc(verb) +
          ' (about ' +
          usd(roll.estimate.usd) +
          ')</button>';
      }
      if (a) {
        html +=
          '<span class="lab-meta" style="margin:0">' +
          chip(a.state === 'stale' ? 'Stale' : 'Analysed', a.state) +
          ' ' +
          esc(a.model) +
          ', ' +
          esc(when(a.at)) +
          ', ' +
          usd(a.costUsd) +
          '</span>';
      }
      html += '</div>';

      if (a) {
        html +=
          '<div class="lab-two"><section>' +
          '<span class="lab-label">The roll</span><p>' +
          esc(a.summary) +
          '</p>' +
          '<span class="lab-label">Film character: keep</span><p>' +
          esc(a.filmCharacter) +
          '</p>' +
          (a.commonIssues.length
            ? '<span class="lab-label">Common issues</span><ul>' +
              a.commonIssues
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
          esc(a.baselineRationale) +
          '</p>' +
          '</section></div>';
        if (a.syncGroups.length) {
          html += '<h2>Sync groups</h2>';
          a.syncGroups.forEach(function (g) {
            html +=
              '<div class="lab-group"><strong>' +
              esc(g.name) +
              '</strong> ' +
              '<span class="lab-meta">' +
              g.frames.length +
              ' frames</span>' +
              '<p>' +
              esc(g.rationale) +
              '</p>' +
              adjustmentRows([{ label: 'Group', values: g.adjustments }]) +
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

      var visible = roll.frames.filter(function (f) {
        return matches(f, filters);
      });
      html +=
        '<h2>Contact sheet</h2>' +
        filtersHtml(filters) +
        '<p class="lab-meta">' +
        visible.length +
        ' of ' +
        roll.frames.length +
        ' frames</p><ul class="lab-sheet">';
      visible.forEach(function (f) {
        var t = f.avif[1] || f.avif[0];
        html +=
          '<li class="' +
          (f.status === 'completed' || f.status === 'skipped' ? 'done' : '') +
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
          '</div></a></li>';
      });
      html += '</ul>';
      main.innerHTML = html;

      bindFilters('roll', function () {
        renderRoll(key);
      });
      var analyse = main.querySelector('[data-analyse]');
      if (analyse) {
        analyse.addEventListener('click', function () {
          var ok = confirm(
            'Analyse ' +
              roll.key +
              ' (' +
              roll.frames.length +
              ' frames)?\n\nEstimated cost: about ' +
              usd(roll.estimate.usd) +
              '.',
          );
          if (!ok) return;
          analyse.disabled = true;
          request('POST', '/analyze', { rolls: [key], force: true }).then(function () {
            renderRoll(key);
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
      schedulePoll(busy, function () {
        if (location.hash === '#/roll/' + encodeURIComponent(key)) renderRoll(key);
      });
    });
  }

  // ── Frame review ──────────────────────────────────────────────────────

  function sum(parts, name) {
    var total = null;
    parts.forEach(function (p) {
      if (p && p[name] !== null && p[name] !== undefined) total = (total || 0) + p[name];
    });
    if (total === null) return null;
    var limit = name === 'exposure' ? 5 : 100;
    return Math.max(
      -limit,
      Math.min(limit, name === 'exposure' ? Math.round(total * 100) / 100 : total),
    );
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
      var filters = prefs.roll || {};
      var list = roll.frames.filter(function (f) {
        return matches(f, filters) || f.sourceId === sourceId;
      });
      var index = list.indexOf(frame);
      var prev = list[index - 1];
      var next = list[index + 1];
      var ai = frame.ai;
      var a = roll.analysis;
      var group = a && frame.group !== null ? a.syncGroups[frame.group] : null;
      var base = roll.frames.indexOf(frame) + 1;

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
          ? '<a class="lab-button secondary" href="#/roll/' +
            encodeURIComponent(key) +
            '/' +
            esc(prev.sourceId) +
            '" data-prev>← Prev</a>'
          : '<span></span>') +
        '<span class="lab-file">' +
        esc(frame.file) +
        ' · frame ' +
        base +
        ' of ' +
        roll.frames.length +
        '</span>' +
        (next
          ? '<a class="lab-button secondary" href="#/roll/' +
            encodeURIComponent(key) +
            '/' +
            esc(next.sourceId) +
            '" data-next>Next →</a>'
          : '<span></span>') +
        '</div></div><section>';

      html +=
        '<div class="lab-status" role="group" aria-label="Status">' +
        Object.keys(STATUS)
          .map(function (s) {
            return (
              '<button class="lab-button secondary" data-status="' +
              s +
              '" aria-pressed="' +
              (frame.status === s) +
              '">' +
              esc(STATUS[s]) +
              '</button>'
            );
          })
          .join('') +
        '</div>';

      if (!ai) {
        html +=
          '<p class="lab-none" style="margin-top:1rem">' +
          (a
            ? 'This frame wasn’t in the roll when it was analysed.'
            : 'This roll hasn’t been analysed yet.') +
          '</p>';
      } else {
        html +=
          '<p style="margin-top:1rem">' +
          chip(CATEGORY[frame.category], frame.category) +
          ' ' +
          chip(frame.priority + ' priority', frame.priority) +
          (group ? ' ' + chip('Group: ' + group.name) : '') +
          (frame.rating ? ' ' + chip('On the site') : '') +
          '</p>' +
          '<p style="font-size:1.1rem">' +
          esc(ai.explanation) +
          '</p>';

        var hasGroup = group !== null;
        var columns = [{ label: 'Roll', values: a.baseline }];
        if (hasGroup) columns.push({ label: 'Group', values: group.adjustments });
        columns.push({ label: 'Frame', values: ai.adjustments });
        var total = {};
        SLIDERS.forEach(function (sec) {
          sec[1].forEach(function (s) {
            total[s[0]] = sum(
              [a.baseline, hasGroup ? group.adjustments : null, ai.adjustments],
              s[0],
            );
          });
        });
        columns.push({ label: 'Total', values: total });
        html +=
          '<span class="lab-label">Lightroom starting point</span>' +
          adjustmentRows(columns) +
          '<p class="lab-meta" style="margin-top:0.35rem">Roll and group values are meant to be synced; Total is what to type for this frame alone.</p>';

        if (ai.toneCurve)
          html += '<span class="lab-label">Tone curve</span><p>' + esc(ai.toneCurve) + '</p>';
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
                  esc(d.description) +
                  '</li>'
                );
              })
              .join('') +
            '</ul>';
        }
        html +=
          '<span class="lab-label">Aesthetic</span><p>' +
          esc(ai.aesthetic) +
          '</p>' +
          '<span class="lab-label">Technical</span><p>' +
          esc(ai.technical) +
          '</p>';
      }

      html +=
        '<span class="lab-label">Your call</span><div class="lab-overrides lab-filters">' +
        '<label>Category <select data-override="category"><option value="">' +
        (ai ? 'AI: ' + esc(CATEGORY[ai.category]) : 'Not set') +
        '</option>' +
        Object.keys(CATEGORY)
          .map(function (k) {
            return (
              '<option value="' +
              k +
              '"' +
              (frame.review && frame.review.category === k ? ' selected' : '') +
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
              (frame.review && frame.review.priority === p ? ' selected' : '') +
              '>' +
              p +
              '</option>'
            );
          })
          .join('') +
        '</select></label></div>' +
        '<span class="lab-label">Notes</span><textarea class="lab-notes" data-notes placeholder="What you did, or want to try">' +
        esc(frame.review ? frame.review.notes : '') +
        '</textarea>' +
        '<p class="lab-kbd"><kbd>←</kbd> <kbd>→</kbd> previous, next · <kbd>t</kbd> <kbd>e</kbd> <kbd>s</kbd> <kbd>c</kbd> to do, edited, skipped, completed · <kbd>Esc</kbd> contact sheet</p>' +
        '</section></div>';
      main.innerHTML = html;
      window.scrollTo(0, 0);

      function save(patch) {
        return request('PUT', '/reviews/' + frame.sourceId, patch).then(function (review) {
          frame.review = review;
          frame.status = review.status;
          frame.category = review.category || (ai && ai.category) || null;
          frame.priority = review.priority || (ai && ai.priority) || null;
          return review;
        }, showError);
      }
      function setStatus(status) {
        save({ status: status }).then(function () {
          main.querySelectorAll('[data-status]').forEach(function (b) {
            b.setAttribute('aria-pressed', String(b.dataset.status === status));
          });
        });
      }
      main.querySelectorAll('[data-status]').forEach(function (b) {
        b.addEventListener('click', function () {
          setStatus(b.dataset.status);
        });
      });
      main.querySelectorAll('[data-override]').forEach(function (el) {
        el.addEventListener('change', function () {
          var patch = {};
          patch[el.dataset.override] = el.value || null;
          save(patch);
        });
      });
      var notes = main.querySelector('[data-notes]');
      var noteTimer = null;
      notes.addEventListener('input', function () {
        clearTimeout(noteTimer);
        noteTimer = setTimeout(function () {
          save({ notes: notes.value });
        }, 800);
      });
      notes.addEventListener('blur', function () {
        clearTimeout(noteTimer);
        if ((frame.review ? frame.review.notes : '') !== notes.value) save({ notes: notes.value });
      });

      keyHandler = function (event) {
        if (
          event.target.closest('textarea, select, input') ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey
        )
          return;
        if (event.key === 'ArrowLeft' || event.key === 'k') {
          if (prev) location.hash = '#/roll/' + encodeURIComponent(key) + '/' + prev.sourceId;
        } else if (event.key === 'ArrowRight' || event.key === 'j') {
          if (next) location.hash = '#/roll/' + encodeURIComponent(key) + '/' + next.sourceId;
        } else if (event.key === 'Escape') location.hash = '#/roll/' + encodeURIComponent(key);
        else if (STATUS_KEYS[event.key]) setStatus(STATUS_KEYS[event.key]);
        else return;
        event.preventDefault();
      };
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
        '<h1>Queue</h1><p class="lab-meta">Every analysed frame, most urgent first. ' +
        data.frames.length +
        ' analysed in all.</p>' +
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
          esc(f.explanation) +
          '</p></div></a></li>';
      });
      html += '</ul>';
      if (data.frames.length === 0)
        html += '<p class="lab-none">Nothing analysed yet. Start from <a href="#/">Rolls</a>.</p>';
      main.innerHTML = html;
      bindFilters('queue', renderQueue);
    });
  }

  // ── Router ────────────────────────────────────────────────────────────

  var keyHandler = null;
  document.addEventListener('keydown', function (event) {
    if (keyHandler) keyHandler(event);
  });

  function route() {
    clearTimeout(pollTimer);
    keyHandler = null;
    var hash = location.hash.replace(/^#/, '') || '/';
    var parts = hash.split('/').filter(Boolean);
    var done;
    if (parts[0] === 'queue') done = renderQueue();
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
