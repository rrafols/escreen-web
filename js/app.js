// eScreen web app: edits the family display's calendars and photos from a phone,
// committing straight to the content repo through the GitHub API. Same features
// as the iPhone app in app/, without the App Store.

import * as E from './engine.js';
import * as ics from './ics.js';
import * as tz from './tz.js';
import * as vault from './vault.js';
import * as photo from './photo.js';
import { Store } from './store.js';

const LOCK_AFTER_MS = 5 * 60 * 1000; // with Face ID on: lock again after 5 minutes in the background
const REFRESH_AFTER_MS = 2 * 60 * 1000;

let store;
const ui = {
  screen: 'loading', // loading | welcome | lock | main
  tab: 'calendar',
  editor: null, // {draft, calendarPath, originalPath, occ, saving, error}
  photo: null,
  qr: false,
  install: false,
  sheet: null, // {title, message, actions: [{label, danger, fn}]}
  weekOffset: 0,
  uploading: 0,
  message: null, // settings: transient status line
  lockError: null,
  welcomeError: null,
};

// ---------- DOM helpers ----------

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'svg') el.innerHTML = ICONS[v]; // static icons only, never user text
    else if (['value', 'checked', 'disabled', 'selected', 'min', 'max', 'type'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS = {
  calendar: svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'),
  photos: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-8 8"/>'),
  display: svg('<rect x="2" y="4" width="20" height="13" rx="1.5"/><path d="M8 21h8M12 17v4"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/>'),
  repeat: svg('<path d="m17 2 4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>'),
  lock: svg('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
};

const $ = (id) => document.getElementById(id);
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function drawFrame(canvas, bytes) {
  canvas.width = 800;
  canvas.height = 480;
  canvas.getContext('2d').putImageData(new ImageData(E.frameRGBA(bytes), 800, 480), 0, 0);
}

function fmtTime(ms) {
  return new Intl.DateTimeFormat(undefined, { timeZone: store.zone, hour: 'numeric', minute: '2-digit' }).format(ms);
}

function dayTitle(dayMs) {
  const today = tz.startOfDay(Date.now(), store.zone);
  if (tz.sameDay(dayMs, today, store.zone)) return 'Today';
  if (tz.sameDay(dayMs, tz.addDays(today, 1, store.zone), store.zone)) return 'Tomorrow';
  return new Intl.DateTimeFormat(undefined, { timeZone: store.zone, weekday: 'long', day: 'numeric', month: 'long' }).format(dayMs);
}

// ---------- rendering ----------

function render() {
  renderMain();
  renderOverlay();
}

function renderMain() {
  const app = $('app');
  app.replaceChildren(
    ui.screen === 'welcome' ? welcomeScreen()
    : ui.screen === 'lock' ? lockScreen()
    : ui.screen === 'main' ? mainScreen()
    : h('div', { class: 'center muted' }, 'Loading…'),
  );
}

function mainScreen() {
  const views = { calendar: calendarTab, photos: photosTab, display: displayTab, settings: settingsTab };
  const tabs = [
    ['calendar', 'Calendar'],
    ['photos', 'Photos'],
    ['display', 'Display'],
    ['settings', 'Settings'],
  ];
  return h('div', null,
    views[ui.tab](),
    h('nav', { class: 'tabs' }, tabs.map(([id, label]) =>
      h('button', { class: ui.tab === id ? 'on' : '', onclick: () => { ui.tab = id; window.scrollTo(0, 0); renderMain(); } },
        h('span', { svg: id }), label))),
  );
}

function header(title, ...actions) {
  return h('header', null, h('h1', null, title), store.busy ? h('span', { class: 'spinner', 'aria-label': 'Working' }) : null, ...actions);
}

function refreshButton() {
  return h('button', { class: 'iconbtn', svg: 'refresh', 'aria-label': 'Refresh', disabled: !!store.busy || !store.isConfigured,
    onclick: () => store.refresh() });
}

function errorBanner() {
  return store.lastError ? h('div', { class: 'banner' }, store.lastError) : null;
}

// ---------- calendar ----------

function calendarTab() {
  const groups = new Map();
  for (const o of store.occurrences) {
    const day = tz.startOfDay(o.start * 1000, store.zone);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(o);
  }
  const canAdd = store.calendars.some((c) => c.doc);
  return h('div', null,
    header('Calendar', refreshButton(),
      h('button', { class: 'iconbtn', svg: 'plus', 'aria-label': 'Add event', disabled: !canAdd, onclick: () => openEditor(null) })),
    h('main', null,
      errorBanner(),
      faceIDSuggestion(),
      store.calendars.filter((c) => c.error).map((c) => h('div', { class: 'banner warn' }, `${c.name}: ${c.error}`)),
      !store.isConfigured ? h('div', { class: 'empty' }, h('b', null, 'Not set up yet'), 'Open Settings to connect this phone.')
      : !store.occurrences.length && !store.busy ? h('div', { class: 'empty' }, h('b', null, 'Nothing in the next 60 days'), 'Tap + to add an event.')
      : null,
      [...groups.entries()].map(([day, items]) => [
        h('div', { class: 'section-title' }, dayTitle(day)),
        h('div', { class: 'group' }, items.map(occurrenceRow)),
      ]),
    ),
  );
}

function occurrenceRow(o) {
  const cal = store.calendars[o.calendar];
  let when;
  if (o.allDay) {
    const days = Math.round((o.end - o.start) / 86400);
    when = days > 1 ? `All day · ${days} days` : 'All day';
  } else {
    when = o.end > o.start ? `${fmtTime(o.start * 1000)} – ${fmtTime(o.end * 1000)}` : fmtTime(o.start * 1000);
  }
  const bar = h('span', { class: 'bar' });
  bar.style.background = E.panelCSS(o.color);
  return h('button', { class: 'row', onclick: () => openEditor(o) },
    bar,
    h('span', { class: 'grow' },
      h('div', { class: 'title' }, o.title || '(no title)'),
      h('div', { class: 'sub' }, cal ? `${when} · ${cal.name}` : when, o.recurring ? h('span', { svg: 'repeat', 'aria-label': 'repeats' }) : null)),
  );
}

function faceIDSuggestion() {
  if (vault.state() !== 'plain' || !vault.faceIDAvailable() || localStorage.getItem('escreen.faceid-asked')) return null;
  const dismiss = () => {
    localStorage.setItem('escreen.faceid-asked', '1');
    renderMain();
  };
  return h('div', { class: 'banner info' },
    'Lock the GitHub token and calendar key with Face ID? Anyone using this phone unlocked would otherwise be able to read them.',
    h('div', { class: 'actions' },
      h('button', { onclick: async () => { dismiss(); await turnOnFaceID(); } }, 'Turn on'),
      h('button', { onclick: dismiss }, 'Not now')));
}

// ---------- event editor ----------

function openEditor(occ) {
  if (occ) {
    const draft = store.draftFor(occ);
    if (!draft) return;
    const path = store.calendars[occ.calendar].path;
    ui.editor = { draft, calendarPath: path, originalPath: path, occ, saving: false, error: null };
  } else {
    const first = store.calendars.find((c) => c.doc);
    if (!first) return;
    ui.editor = { draft: store.newDraft(), calendarPath: first.path, originalPath: null, occ: null, saving: false, error: null };
  }
  renderOverlay();
}

function editorView() {
  const ed = ui.editor;
  const d = ed.draft;
  const zone = d.timeZone;
  const p = tz.parts(d.start, zone);
  const rerender = () => renderOverlay();

  const saveBtn = h('button', { class: 'textbtn bold', disabled: !d.title.trim() || ed.saving, onclick: saveEditor }, 'Save');
  const calSelect = h('select', { onchange: (e) => { ed.calendarPath = e.target.value; } },
    store.calendars.filter((c) => c.doc).map((c) => h('option', { value: c.path, selected: c.path === ed.calendarPath }, c.name)));

  const allDay = h('label', { class: 'switch' },
    h('input', { type: 'checkbox', checked: d.allDay, onchange: (e) => {
      d.allDay = e.target.checked;
      if (d.allDay) {
        d.start = tz.startOfDay(d.start, zone);
        d.end = Math.max(d.start, tz.startOfDay(d.end, zone));
      } else {
        const q = tz.parts(d.start, zone);
        d.start = tz.fromParts({ y: q.y, m: q.m, d: q.d, hh: 9 }, zone);
        d.end = d.start + 3600 * 1000;
      }
      rerender();
    } }),
    h('span'));

  const dateTime = (ms, onChange, minMs) => {
    const date = h('input', { type: 'date', value: tz.inputDate(ms, zone), min: minMs != null ? tz.inputDate(minMs, zone) : null });
    const time = d.allDay ? null : h('input', { type: 'time', value: tz.inputTime(ms, zone) });
    const fire = () => {
      if (!date.value || (time && !time.value)) return;
      onChange(tz.fromInputs(date.value, time ? time.value : '00:00', zone));
    };
    date.addEventListener('change', fire);
    time?.addEventListener('change', fire);
    return h('span', { class: 'pair' }, date, time);
  };

  const startRow = h('div', { class: 'row' }, h('label', null, 'Starts'), dateTime(d.start, (ns) => {
    if (d.allDay) {
      const days = Math.round((d.end - d.start) / 86400000);
      d.start = ns;
      d.end = tz.addDays(ns, Math.max(0, days), zone);
    } else {
      const len = d.end - d.start;
      d.start = ns;
      d.end = ns + Math.max(0, len);
    }
    rerender();
  }));
  const endRow = h('div', { class: 'row' }, h('label', null, 'Ends'), dateTime(d.end, (ne) => {
    d.end = Math.max(d.start, ne);
    rerender();
  }, d.start));

  return h('div', { class: 'sheet', role: 'dialog', 'aria-label': ed.originalPath ? 'Edit event' : 'New event' },
    h('div', { class: 'bar-top' },
      h('div', { class: 'left' }, h('button', { class: 'textbtn', disabled: ed.saving, onclick: () => { ui.editor = null; render(); } }, 'Cancel')),
      h('h2', null, ed.originalPath ? 'Edit event' : 'New event'),
      h('div', { class: 'right' }, ed.saving ? h('span', { class: 'spinner' }) : saveBtn)),
    h('main', null,
      h('div', { class: 'section-title' }, ''),
      h('div', { class: 'group' },
        h('div', { class: 'row stack' }, h('input', { placeholder: 'Title', value: d.title, 'aria-label': 'Title',
          oninput: (e) => { d.title = e.target.value; saveBtn.disabled = !d.title.trim(); } })),
        h('div', { class: 'row' }, h('label', null, 'Calendar'), calSelect)),
      h('div', { class: 'section-title' }, ''),
      h('div', { class: 'group' },
        h('div', { class: 'row' }, h('label', null, 'All day'), allDay),
        startRow, endRow),
      zone !== tz.localZone() ? h('div', { class: 'footnote' }, `Times are in ${zone}.`) : null,
      repeatSection(d, p, ed, rerender),
      h('div', { class: 'section-title' }, 'Notes'),
      h('div', { class: 'group' },
        h('div', { class: 'row stack' }, h('textarea', { placeholder: 'Not shown on the display', rows: 3,
          oninput: (e) => { d.notes = e.target.value; } }, d.notes))),
      ed.error ? h('div', { class: 'banner' }, ed.error) : null,
      ed.occ ? [h('div', { class: 'section-title' }, ''),
        h('div', { class: 'group' }, h('button', { class: 'row button danger', disabled: ed.saving, onclick: () => askDelete(ed.occ) }, 'Delete event'))] : null,
    ),
  );
}

function repeatSection(d, p, ed, rerender) {
  const zone = d.timeZone;
  const r = d.repeats;
  const choice = r ? r.frequency : d.customRule ? 'custom' : 'never';
  const repeatSelect = h('select', { onchange: (e) => {
    const v = e.target.value;
    if (v === 'never') {
      d.repeats = null;
      d.customRule = null;
    } else if (v !== 'custom') {
      d.repeats = { ...(d.repeats ?? ics.newRepeat()), frequency: v };
      d.customRule = null;
    }
    rerender();
  } },
    [['never', 'Never'], ['DAILY', 'Every day'], ['WEEKLY', 'Every week'], ['MONTHLY', 'Every month'], ['YEARLY', 'Every year']]
      .concat(d.customRule ? [['custom', 'Custom (kept as is)']] : [])
      .map(([v, t]) => h('option', { value: v, selected: v === choice }, t)));

  const rows = [h('div', { class: 'row' }, h('label', null, 'Repeat'), repeatSelect)];
  if (r) {
    const unit = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' }[r.frequency];
    const step = (n) => { r.interval = Math.min(52, Math.max(1, r.interval + n)); rerender(); };
    rows.push(h('div', { class: 'row' }, h('label', null, r.interval === 1 ? `Every ${unit}` : `Every ${r.interval} ${unit}s`),
      h('span', { class: 'stepper' },
        h('button', { 'aria-label': 'Less often', onclick: () => step(-1) }, '−'),
        h('button', { 'aria-label': 'More', onclick: () => step(1) }, '+'))));
    if (r.frequency === 'WEEKLY') {
      const selected = r.weekdays.length ? r.weekdays : [p.wd];
      rows.push(h('div', { class: 'row' }, h('div', { class: 'chips' }, ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((name, i) => {
        const on = selected.includes(i);
        return h('button', { class: on ? 'on' : '', 'aria-pressed': String(on), onclick: () => {
          if (on) { if (selected.length > 1) r.weekdays = selected.filter((x) => x !== i); }
          else r.weekdays = [...selected, i].sort();
          rerender();
        } }, name);
      }))));
    }
    if (r.frequency === 'MONTHLY') {
      const nth = Math.floor((p.d - 1) / 7) + 1;
      const ordinal = ['first', 'second', 'third', 'fourth', 'fifth'][Math.min(nth, 5) - 1];
      const weekday = new Intl.DateTimeFormat(undefined, { timeZone: zone, weekday: 'long' }).format(d.start);
      rows.push(h('div', { class: 'row' }, h('label', null, 'On'),
        h('select', { onchange: (e) => { r.monthly = e.target.value; } },
          h('option', { value: 'day', selected: r.monthly === 'day' }, `Day ${p.d}`),
          h('option', { value: 'weekday', selected: r.monthly === 'weekday' }, `The ${ordinal} ${weekday}`))));
    }
    rows.push(h('div', { class: 'row' }, h('label', null, 'End repeat'),
      h('select', { onchange: (e) => {
        const v = e.target.value;
        r.end = v === 'until' ? { kind: 'until', date: tz.addMonths(d.start, 3, zone) }
          : v === 'count' ? { kind: 'count', count: 10 } : { kind: 'never' };
        rerender();
      } },
        h('option', { value: 'never', selected: r.end.kind === 'never' }, 'Never'),
        h('option', { value: 'until', selected: r.end.kind === 'until' }, 'On date'),
        h('option', { value: 'count', selected: r.end.kind === 'count' }, 'After'))));
    if (r.end.kind === 'until') {
      rows.push(h('div', { class: 'row' }, h('label', null, 'Last day'),
        h('input', { type: 'date', value: tz.inputDate(r.end.date, zone), min: tz.inputDate(d.start, zone),
          onchange: (e) => { if (e.target.value) r.end = { kind: 'until', date: tz.fromInputs(e.target.value, '00:00', zone) }; } })));
    } else if (r.end.kind === 'count') {
      const step = (n) => { r.end = { kind: 'count', count: Math.min(999, Math.max(1, r.end.count + n)) }; rerender(); };
      rows.push(h('div', { class: 'row' }, h('label', null, `${r.end.count} times`),
        h('span', { class: 'stepper' },
          h('button', { 'aria-label': 'Fewer', onclick: () => step(-1) }, '−'),
          h('button', { 'aria-label': 'More', onclick: () => step(1) }, '+'))));
    }
  } else if (d.customRule) {
    rows.push(h('div', { class: 'row small muted' }, h('code', null, d.customRule)));
  }
  return [
    h('div', { class: 'section-title' }, ''),
    h('div', { class: 'group' }, rows),
    ed.originalPath && (r || d.customRule)
      ? h('div', { class: 'footnote' }, 'Changing when it happens or how it repeats resets any occurrences you skipped.') : null,
  ];
}

async function saveEditor() {
  const ed = ui.editor;
  const d = structuredClone(ed.draft);
  d.title = d.title.trim();
  if (!d.title) return;
  if (d.allDay) {
    d.start = tz.startOfDay(d.start, d.timeZone);
    d.end = tz.startOfDay(d.end, d.timeZone);
  }
  ics.alignWeeklyStart(d);
  ed.saving = true;
  ed.error = null;
  renderOverlay();
  const ok = await store.save(d, ed.calendarPath, ed.originalPath);
  if (ui.editor !== ed) return;
  ed.saving = false;
  if (ok) ui.editor = null;
  else ed.error = store.lastError;
  render();
}

function askDelete(occ) {
  const del = async (onlyThisOne) => {
    ui.sheet = null;
    const ed = ui.editor;
    if (ed) ed.saving = true;
    renderOverlay();
    const ok = await store.delete(occ, onlyThisOne);
    if (ed && ui.editor === ed) {
      ed.saving = false;
      if (ok) ui.editor = null;
      else ed.error = store.lastError;
    }
    render();
  };
  ui.sheet = {
    title: `Delete "${occ.title}"?`,
    actions: occ.recurring
      ? [{ label: 'Only this one', danger: true, fn: () => del(true) }, { label: 'All of them', danger: true, fn: () => del(false) }]
      : [{ label: 'Delete', danger: true, fn: () => del(false) }],
  };
  renderOverlay();
}

// ---------- photos ----------

const thumbs = new Map(); // frame name -> canvas

function thumbFor(p) {
  if (!p.frameName) {
    return h('span', null, '⏳', h('div', null, 'Preparing'));
  }
  let c = thumbs.get(p.frameName);
  if (!c) {
    c = h('canvas', { width: 800, height: 480, 'aria-label': p.path.split('/').pop() });
    thumbs.set(p.frameName, c);
    store.frameFor(p).then((bytes) => {
      if (bytes) drawFrame(c, bytes);
      else thumbs.delete(p.frameName);
    });
  }
  return c;
}

function photosTab() {
  const input = h('input', { type: 'file', accept: 'image/*', multiple: true, class: 'hidden', onchange: (e) => upload([...e.target.files]) });
  const addLabel = h('label', { class: 'iconbtn', svg: 'plus', 'aria-label': 'Add photos' });
  addLabel.append(input);
  if (ui.uploading || !store.isConfigured) addLabel.classList.add('hidden');
  const missingFrames = store.photos.some((p) => !p.frameName);
  return h('div', null,
    header('Photos', refreshButton(), addLabel),
    h('main', null,
      errorBanner(),
      ui.uploading ? h('div', { class: 'banner info' }, `Uploading ${ui.uploading} photo${ui.uploading === 1 ? '' : 's'}…`) : null,
      !store.photos.length && !store.busy
        ? h('div', { class: 'empty' }, h('b', null, 'No photos yet'), 'Add some and the display will show one every half hour.') : null,
      h('div', { class: 'grid' }, store.photos.map((p) =>
        h('button', { class: 'thumb', onclick: () => { ui.photo = p; renderOverlay(); } }, thumbFor(p)))),
      store.photos.length && !store.hasFrameIndex
        ? h('div', { class: 'footnote warn-text' }, "The repository has no frames/ folder yet, so the display can't show these. Add the frames GitHub Action to it (content-repo/ in the eScreen project).")
        : missingFrames ? h('div', { class: 'footnote' }, 'New photos are prepared for the display by GitHub in a minute or two. Tap refresh to see them.')
        : null,
    ),
  );
}

async function upload(files) {
  if (!files.length) return;
  ui.uploading = files.length;
  renderMain();
  const items = [];
  for (const f of files) {
    try {
      items.push({ name: photo.newName(), bytes: await photo.shrink(f) });
    } catch (e) {
      store.lastError = e.message;
    }
  }
  if (items.length) await store.addPhotos(items);
  ui.uploading = 0;
  renderMain();
}

function photoView() {
  const p = ui.photo;
  const big = h('canvas', { class: 'frame', width: 800, height: 480 });
  if (p.frameName) store.frameFor(p).then((b) => b && drawFrame(big, b));
  return h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Photo' },
    h('div', { class: 'bar-top' }, h('div'), h('h2', null, 'Photo'),
      h('div', { class: 'right' }, h('button', { class: 'textbtn bold', onclick: () => { ui.photo = null; render(); } }, 'Done'))),
    h('main', null,
      p.frameName ? h('div', { class: 'bezel' }, big) : h('div', { class: 'empty' }, h('b', null, 'Being prepared'), 'GitHub turns it into a display frame in a minute or two.'),
      h('div', { class: 'footnote' }, 'As the display shows it: cropped to 800×480 and drawn with its six inks.'),
      h('div', { class: 'footnote' }, h('code', null, p.path)),
      h('div', { class: 'section-title' }, ''),
      h('div', { class: 'group' }, h('button', { class: 'row button danger', onclick: () => {
        ui.sheet = {
          title: 'Remove this photo from the display?',
          message: "It's deleted from the repository. Your photo library keeps its copy.",
          actions: [{ label: 'Remove', danger: true, fn: async () => {
            ui.sheet = null;
            ui.photo = null;
            render();
            await store.deletePhoto(p);
          } }],
        };
        renderOverlay();
      } }, 'Remove from display')),
    ),
  );
}

// ---------- display ----------

let preview = { key: '', frame: null };

function displayTab() {
  const key = `${ui.weekOffset}|${store.calendars.map((c) => c.sha).join()}|${[...store.dayPictures.values()].map((p) => p.sha).join()}|${store.zone}`;
  if (preview.key !== key) {
    const now = tz.addDays(Date.now(), 7 * ui.weekOffset, store.zone);
    preview = { key, frame: store.calendars.length ? store.weekPreview(now) : null };
  }
  const canvas = h('canvas', { class: 'frame', width: 800, height: 480 });
  if (preview.frame) drawFrame(canvas, preview.frame);
  return h('div', null,
    header('Display', refreshButton()),
    h('main', null,
      errorBanner(),
      h('div', { class: 'bezel' }, canvas),
      h('div', { class: 'segments' }, [['This week', 0], ['Next week', 1], ['In 2 weeks', 2]].map(([t, n]) =>
        h('button', { class: ui.weekOffset === n ? 'on' : '', onclick: () => { ui.weekOffset = n; renderMain(); } }, t))),
      h('div', { class: 'footnote' }, 'Drawn by the display\'s own code with the same fonts. The display checks for changes every 15 minutes while it shows the calendar, and redraws only when something changed.'),
      store.zone !== tz.localZone() ? h('div', { class: 'footnote' }, `Times are in ${store.zone}, the display's time zone.`) : null,
    ),
  );
}

// ---------- settings ----------

function settingsTab() {
  const s = store.settings;
  const sec = store.secrets;
  const recipient = sec.identity ? E.ageRecipient(sec.identity) : null;
  let keyStatus = ['Not set', 'muted'];
  if (sec.identity && !recipient) keyStatus = ['Not a valid age key', 'err-text'];
  else if (recipient && !store.recipients.length) keyStatus = ['Set', 'muted'];
  else if (recipient) keyStatus = store.recipients.includes(recipient)
    ? ['Matches the repository', 'ok']
    : ['Not in age-recipients.txt: new calendars are readable by this phone only', 'warn-text'];

  const saveSecret = async (patch) => {
    Object.assign(store.secrets, patch);
    await vault.save(store.secrets);
    renderMain();
  };

  const zones = (() => {
    const all = Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [];
    const list = ['Europe/Madrid', 'Europe/London', 'Europe/Lisbon', 'Europe/Paris', 'Europe/Berlin', 'Atlantic/Canary',
      'America/New_York', 'America/Los_Angeles', 'UTC'];
    for (const z of [tz.localZone(), s.zone]) if (!list.includes(z)) list.unshift(z);
    return [...list, ...all.filter((z) => !list.includes(z))];
  })();

  const st = vault.state();
  const lockRows = !vault.faceIDAvailable()
    ? [h('div', { class: 'row muted' }, "This browser can't lock with Face ID.")]
    : st === 'locked'
      ? [h('div', { class: 'row' }, h('label', null, 'Face ID lock'), h('span', { class: 'ok' }, 'On')),
         h('button', { class: 'row button', onclick: () => { lockNow(); } }, 'Lock now'),
         h('button', { class: 'row button', onclick: turnOffFaceID }, 'Turn off Face ID lock')]
      : [h('button', { class: 'row button', disabled: !store.isConfigured, onclick: turnOnFaceID }, 'Lock with Face ID')];

  return h('div', null,
    header('Settings'),
    h('main', null,
      h('div', { class: 'section-title' }, 'GitHub'),
      h('div', { class: 'group' },
        h('div', { class: 'row' }, h('label', null, 'Repository'),
          h('input', { value: s.owner ? `${s.owner}/${s.repo}` : '', placeholder: 'owner/repository', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
            onchange: (e) => {
              const [owner = '', repo = ''] = e.target.value.trim().split('/');
              store.updateSettings({ owner, repo });
            } })),
        h('div', { class: 'row' }, h('label', null, 'Branch'),
          h('input', { value: s.branch, autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
            onchange: (e) => store.updateSettings({ branch: e.target.value.trim() || 'main' }) })),
        h('div', { class: 'row' }, h('label', null, 'Token'),
          h('input', { type: 'password', placeholder: sec.token ? 'Saved; paste to replace' : 'github_pat_…', autocomplete: 'off',
            onchange: (e) => { const v = e.target.value.trim(); if (v) saveSecret({ token: v }); } }))),
      h('div', { class: 'footnote' }, 'A fine-grained token for this repository only, with Contents: Read and write. Kept on this phone; only ever sent to GitHub.'),

      h('div', { class: 'section-title' }, 'Calendar key'),
      h('div', { class: 'group' },
        h('div', { class: 'row' }, h('label', null, 'Key'), h('span', { class: keyStatus[1] }, keyStatus[0])),
        h('div', { class: 'row' }, h('input', { type: 'password', placeholder: 'AGE-SECRET-KEY-1…', autocomplete: 'off',
          onchange: (e) => {
            const v = e.target.value.trim();
            if (!v) return;
            if (E.ageRecipient(v)) saveSecret({ identity: v });
            else { ui.message = ["That isn't an age key (it starts with AGE-SECRET-KEY-1).", 'err-text']; renderMain(); }
          } }))),
      h('div', { class: 'footnote' }, 'The age key that unlocks the calendars, the same one the display uses. Kept on this phone, never uploaded.'),

      h('div', { class: 'section-title' }, 'Display'),
      h('div', { class: 'group' },
        h('div', { class: 'row' }, h('label', null, 'Time zone'),
          h('select', { onchange: (e) => store.updateSettings({ zone: e.target.value }) },
            zones.map((z) => h('option', { value: z, selected: z === s.zone }, z)))),
        E.posixTZ(s.zone) ? null : h('div', { class: 'row warn-text small' }, "The display doesn't know this zone; times would show in UTC.")),

      h('div', { class: 'section-title' }, ''),
      h('div', { class: 'group' },
        h('button', { class: 'row button', disabled: !store.isConfigured || !!store.busy, onclick: () => store.refresh() },
          store.busy ? h('span', { class: 'spinner' }) : 'Test connection'),
        store.lastError ? h('div', { class: 'row err-text small' }, store.lastError)
        : store.lastRefresh ? h('div', { class: 'row ok small' },
            `Connected: ${store.calendars.length} calendar${store.calendars.length === 1 ? '' : 's'}, ${store.photos.length} photo${store.photos.length === 1 ? '' : 's'} (${new Date(store.lastRefresh).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})`)
        : null,
        ui.message ? h('div', { class: `row small ${ui.message[1]}` }, ui.message[0]) : null),

      store.lastRefresh ? [
        h('div', { class: 'section-title' }, 'Calendars'),
        h('div', { class: 'group' },
          store.calendars.map((c) => {
            const dot = h('span', { class: 'dot' });
            dot.style.background = E.panelCSS(c.color);
            return h('div', { class: 'row' }, dot, h('span', { class: 'grow' }, c.name));
          }),
          h('button', { class: 'row button', onclick: async () => {
            const name = prompt('Name of the new calendar. It gets its own colour on the display.');
            if (name && name.trim()) await store.createCalendar(name.trim());
          } }, 'New calendar…')),
      ] : null,

      h('div', { class: 'section-title' }, 'Security'),
      h('div', { class: 'group' }, lockRows),
      h('div', { class: 'footnote' }, 'With the lock on, the token and key are stored encrypted, and opening the app needs Face ID (or the phone\'s passcode). It locks again after 5 minutes in the background.'),

      h('div', { class: 'section-title' }, 'Family'),
      h('div', { class: 'group' },
        h('button', { class: 'row button', disabled: !store.isConfigured, onclick: () => { ui.qr = true; renderOverlay(); } }, 'Set up another phone…')),

      h('div', { class: 'section-title' }, ''),
      h('div', { class: 'group' },
        h('button', { class: 'row button danger', onclick: () => {
          ui.sheet = {
            title: "Forget this phone's settings?",
            message: 'The token and calendar key are erased from this phone. Nothing changes on GitHub or on the display.',
            actions: [{ label: 'Forget', danger: true, fn: () => { vault.forget(); location.replace(location.pathname); } }],
          };
          renderOverlay();
        } }, "Forget this phone's settings")),
    ),
  );
}

async function turnOnFaceID() {
  try {
    await vault.enableFaceID(store.secrets);
    ui.message = ['Face ID lock is on.', 'ok'];
  } catch (e) {
    ui.message = e.name === 'NotAllowedError' ? ['Face ID was cancelled.', 'muted'] : [e.message, 'err-text'];
  }
  localStorage.setItem('escreen.faceid-asked', '1');
  ui.tab = 'settings';
  renderMain();
}

async function turnOffFaceID() {
  await vault.disableFaceID(store.secrets);
  ui.message = ['Face ID lock is off.', 'muted'];
  renderMain();
}

function lockNow() {
  vault.lock();
  store.secrets = { token: '', identity: '' };
  store.calendars = [];
  store.occurrences = [];
  store.photos = [];
  thumbs.clear();
  preview = { key: '', frame: null };
  ui.editor = ui.photo = ui.sheet = null;
  ui.qr = false;
  ui.screen = 'lock';
  render();
}

// ---------- overlays ----------

function renderOverlay() {
  const o = $('overlay');
  const parts = [];
  if (ui.editor) parts.push(editorView());
  if (ui.photo) parts.push(photoView());
  if (ui.qr) parts.push(qrView());
  if (ui.install) parts.push(installView());
  if (ui.sheet) parts.push(actionSheet());
  o.replaceChildren(...parts);
  document.body.classList.toggle('modal', parts.length > 0);
}

function actionSheet() {
  const sh = ui.sheet;
  const close = () => { ui.sheet = null; renderOverlay(); };
  return h('div', { class: 'scrim', onclick: (e) => { if (e.target === e.currentTarget) close(); } },
    h('div', { class: 'actionsheet', role: 'dialog' },
      h('div', { class: 'group' },
        h('div', { class: 'head' }, h('b', null, sh.title), sh.message || null),
        sh.actions.map((a) => h('button', { class: `row${a.danger ? ' danger' : ''}`, onclick: a.fn }, a.label))),
      h('div', { class: 'group' }, h('button', { class: 'row cancel', onclick: close }, 'Cancel'))));
}

function qrView() {
  const link = vault.setupLink(store.settings, store.secrets);
  const canvas = h('canvas');
  try {
    const qr = qrcode(0, 'L'); // eslint-disable-line no-undef
    qr.addData(link, 'Byte');
    qr.make();
    const n = qr.getModuleCount();
    const cell = 6, margin = 4;
    canvas.width = canvas.height = (n + 2 * margin) * cell;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
  } catch {}
  const copyBtn = h('button', { class: 'big secondary', onclick: async () => {
    try { await navigator.clipboard.writeText(link); copyBtn.textContent = 'Copied'; } catch { copyBtn.textContent = "Couldn't copy"; }
  } }, 'Copy setup link');
  return h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Set up another phone' },
    h('div', { class: 'bar-top' }, h('div'), h('h2', null, 'Set up another phone'),
      h('div', { class: 'right' }, h('button', { class: 'textbtn bold', onclick: () => { ui.qr = false; renderOverlay(); } }, 'Done'))),
    h('main', null,
      h('ol', { class: 'steps' },
        h('li', null, 'On the other iPhone, open the Camera and point it at this code.'),
        h('li', null, 'Open the link in Safari, then tap Share and “Add to Home Screen”.'),
        h('li', null, 'Open eScreen from the Home Screen.')),
      h('div', { class: 'qr' }, canvas),
      h('div', { class: 'banner warn' }, 'This code holds the GitHub token and the calendar key. Anyone who scans it can read and change the calendar and photos: show it only to family, in person. Don’t send a screenshot.'),
      copyBtn,
    ),
  );
}

function installView() {
  const link = location.href;
  const copyBtn = h('button', { class: 'big secondary', onclick: async () => {
    try { await navigator.clipboard.writeText(link); copyBtn.textContent = 'Copied'; } catch { copyBtn.textContent = "Couldn't copy"; }
  } }, 'Copy setup code');
  return h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Add to Home Screen' },
    h('div', { class: 'hero' },
      h('img', { class: 'logo', src: 'icons/icon-180.png', alt: '' }),
      h('h1', null, 'Add eScreen to your Home Screen'),
      h('p', null, 'This phone is set up. To use eScreen like an app:')),
    h('main', null,
      h('ol', { class: 'steps' },
        h('li', null, 'Tap the Share button (the square with the arrow).'),
        h('li', null, 'Choose “Add to Home Screen”, then Add.'),
        h('li', null, 'Open eScreen from the Home Screen.')),
      h('div', { class: 'footnote' }, 'If the Home Screen app asks for a setup code, copy it here first and paste it there.'),
      copyBtn,
      h('button', { class: 'big', onclick: () => { ui.install = false; clearHash(); render(); } }, 'Use it in Safari instead'),
    ),
  );
}

// ---------- welcome & lock ----------

function welcomeScreen() {
  const area = h('textarea', { rows: 3, placeholder: 'Paste the setup link or code', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' });
  return h('div', null,
    h('div', { class: 'hero' },
      h('img', { class: 'logo', src: 'icons/icon-180.png', alt: '' }),
      h('h1', null, 'eScreen'),
      h('p', null, "Edit the family display's calendar and photos. To set up this phone, scan the code from Settings → “Set up another phone” on a phone that already has eScreen, or paste its setup link here.")),
    h('main', null,
      h('div', { class: 'group' }, h('div', { class: 'row stack' }, area)),
      ui.welcomeError ? h('div', { class: 'banner' }, ui.welcomeError) : null,
      h('button', { class: 'big', onclick: async () => {
        const setup = vault.parseSetup(area.value);
        if (!setup) { ui.welcomeError = "That isn't an eScreen setup link."; renderMain(); return; }
        await importSetup(setup);
        start();
      } }, 'Continue'),
      h('button', { class: 'big secondary', onclick: () => { ui.screen = 'main'; ui.tab = 'settings'; render(); } }, 'Enter the details by hand')),
  );
}

function lockScreen() {
  const unlock = async () => {
    try {
      store.secrets = await vault.unlock();
      ui.lockError = null;
      start();
    } catch (e) {
      ui.lockError = e.name === 'NotAllowedError' ? null : e.message;
      renderMain();
    }
  };
  return h('div', null,
    h('div', { class: 'hero' },
      h('img', { class: 'logo', src: 'icons/icon-180.png', alt: '' }),
      h('h1', null, 'eScreen is locked'),
      h('p', null, 'The GitHub token and calendar key on this phone are protected with Face ID.')),
    h('main', null,
      ui.lockError ? h('div', { class: 'banner' }, ui.lockError) : null,
      h('button', { class: 'big', onclick: unlock }, 'Unlock with Face ID'),
      h('button', { class: 'big secondary', onclick: () => {
        ui.sheet = {
          title: "Forget this phone's settings?",
          message: 'Use this if Face ID no longer works. You can set the phone up again with a setup code.',
          actions: [{ label: 'Forget', danger: true, fn: () => { vault.forget(); location.replace(location.pathname); } }],
        };
        renderOverlay();
      } }, 'Forget settings')),
  );
}

// ---------- startup ----------

function clearHash() {
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
}

async function importSetup(setup) {
  vault.forget();
  vault.saveSettings({ ...setup.settings, zone: tz.isValidZone(setup.settings.zone) ? setup.settings.zone : tz.localZone() });
  await vault.save(setup.secrets);
  store = newStore();
  store.secrets = setup.secrets;
}

function newStore() {
  const s = new Store(vault.loadSettings(), {}, { onSettings: vault.saveSettings });
  s.subscribe(() => {
    if (ui.screen === 'main') renderMain();
  });
  return s;
}

function start() {
  ui.screen = 'main';
  if (!store.isConfigured) ui.tab = 'settings';
  render();
  if (store.isConfigured) store.refresh();
}

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const away = Date.now() - hiddenAt;
  if (vault.state() === 'locked' && ui.screen === 'main' && away > LOCK_AFTER_MS) lockNow();
  else if (ui.screen === 'main' && store.isConfigured && !store.busy && Date.now() - (store.lastRefresh ?? 0) > REFRESH_AFTER_MS && !ui.editor) store.refresh();
});

async function boot() {
  try {
    await E.loadEngine();
  } catch (e) {
    $('app').replaceChildren(h('div', { class: 'center' }, `eScreen couldn't start: ${e.message}`));
    return;
  }
  store = newStore();

  const setup = vault.parseSetup(location.hash);
  if (setup) {
    const cur = vault.state() === 'plain' ? vault.loadPlain() : null;
    const s = vault.loadSettings();
    const same = cur && cur.token === setup.secrets.token && cur.identity === setup.secrets.identity
      && s.owner === setup.settings.owner && s.repo === setup.settings.repo;
    if (!same) {
      if (vault.state() === 'empty' || confirm("Replace this phone's eScreen settings with the ones in this link?")) {
        await importSetup(setup);
      } else {
        clearHash();
      }
    }
    // In Safari the link stays in the address bar, so "Add to Home Screen" carries it to the app.
    if (standalone()) clearHash();
    else if (location.hash) ui.install = true;
  }

  const st = vault.state();
  if (st === 'locked') {
    ui.screen = 'lock';
    render();
  } else if (st === 'plain') {
    store.secrets = vault.loadPlain() ?? { token: '', identity: '' };
    start();
  } else {
    ui.screen = 'welcome';
    render();
  }
}

boot();
