// iCalendar editing, a port of the iPhone app's ICS.swift and EventDraft.swift.
// The document model keeps everything it doesn't touch (alarms, descriptions,
// other clients' fields) and writes it back with CRLF line folding. Drafts are
// what the editor shows: one event, its timing and how it repeats.

import * as tz from './tz.js';

// ---------- document model ----------

export class Property {
  constructor(name, value, params = []) {
    this.name = name.toUpperCase();
    this.value = value; // raw (still escaped)
    this.params = params; // [[KEY, value]]
  }
  param(key) {
    const k = key.toUpperCase();
    const p = this.params.find(([a]) => a.toUpperCase() === k);
    return p ? p[1] : null;
  }
}

export class Component {
  constructor(name) {
    this.name = name.toUpperCase();
    this.properties = [];
    this.components = [];
  }
  first(name) {
    return this.properties.find((p) => p.name === name) ?? null;
  }
  all(name) {
    return this.properties.filter((p) => p.name === name);
  }
  /** Replaces every property with this name by p, at the first one's position. */
  set(p) {
    let i = this.properties.findIndex((q) => q.name === p.name);
    if (i < 0) i = this.properties.length;
    this.properties = this.properties.filter((q) => q.name !== p.name);
    this.properties.splice(Math.min(i, this.properties.length), 0, p);
  }
  remove(name) {
    this.properties = this.properties.filter((p) => p.name !== name);
  }
}

export class Document {
  constructor(root) {
    if (root) {
      this.root = root;
    } else {
      this.root = new Component('VCALENDAR');
      this.root.properties = [new Property('VERSION', '2.0'), new Property('PRODID', '-//eScreen//Family display//EN')];
    }
  }

  static parse(text) {
    const stack = [];
    let result = null;
    for (const line of unfold(text)) {
      if (!line) continue;
      const p = parseLine(line);
      if (!p) continue;
      if (p.name === 'BEGIN') {
        stack.push(new Component(p.value.trim()));
      } else if (p.name === 'END') {
        const done = stack.pop();
        if (!done) continue;
        if (stack.length === 0) {
          if (done.name === 'VCALENDAR' && !result) result = done;
        } else {
          stack[stack.length - 1].components.push(done);
        }
      } else if (stack.length) {
        stack[stack.length - 1].properties.push(p);
      }
    }
    const r = result ?? stack.find((c) => c.name === 'VCALENDAR');
    if (!r) throw new Error('Not an iCalendar file.');
    return new Document(r);
  }

  get events() {
    return this.root.components.filter((c) => c.name === 'VEVENT');
  }

  serialize() {
    let out = '';
    const emit = (c) => {
      out += `BEGIN:${c.name}\r\n`;
      for (const p of c.properties) out += fold(format(p));
      for (const sub of c.components) emit(sub);
      out += `END:${c.name}\r\n`;
    };
    emit(this.root);
    return out;
  }
}

export function unfold(text) {
  const lines = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    if ((raw[0] === ' ' || raw[0] === '\t') && lines.length) {
      lines[lines.length - 1] += raw.slice(1);
    } else {
      lines.push(raw.replace(/^[\r﻿]+|[\r﻿]+$/g, ''));
    }
  }
  return lines;
}

export function parseLine(line) {
  let i = 0;
  const n = line.length;
  while (i < n && line[i] !== ';' && line[i] !== ':') i++;
  if (i >= n) return null;
  const name = line.slice(0, i);
  const params = [];
  while (i < n && line[i] === ';') {
    i++;
    const k0 = i;
    while (i < n && line[i] !== '=' && line[i] !== ';' && line[i] !== ':') i++;
    const key = line.slice(k0, i);
    let val = '';
    if (i < n && line[i] === '=') {
      i++;
      let quoted = false;
      const v0 = i;
      while (i < n && (quoted || (line[i] !== ';' && line[i] !== ':'))) {
        if (line[i] === '"') quoted = !quoted;
        i++;
      }
      val = line.slice(v0, i);
    }
    params.push([key.toUpperCase(), val]);
  }
  if (i >= n || line[i] !== ':') return null;
  return new Property(name, line.slice(i + 1), params);
}

function format(p) {
  let s = p.name;
  for (const [k, v] of p.params) s += `;${k}=${v}`;
  return s + ':' + p.value;
}

const utf8 = new TextEncoder();

/** Lines longer than 75 octets continue on the next line after a space, never splitting a character. */
export function fold(line) {
  let out = '';
  let current = '';
  let octets = 0;
  for (const ch of line) {
    const n = utf8.encode(ch).length;
    if (octets + n > 75) {
      out += current + '\r\n';
      current = ' ';
      octets = 1;
    }
    current += ch;
    octets += n;
  }
  return out + current + '\r\n';
}

export function escape(s) {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n/g, '\\n')
    .replace(/\n/g, '\\n');
}

export function unescape(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) {
      const n = s[++i];
      out += n === 'n' || n === 'N' ? '\n' : n;
    } else {
      out += c;
    }
  }
  return out;
}

// ---------- date values ----------

/** A DTSTART / DTEND / UNTIL / RECURRENCE-ID value -> {ms, zone, isDate, isUTC}, or null. */
export function icsTime(p, displayZone) {
  const v = p.value.trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/.exec(v);
  if (!m) return null;
  const isDate = v.length === 8 || (p.param('VALUE') || '').toUpperCase() === 'DATE';
  let zone = displayZone;
  let isUTC = false;
  const comps = { y: +m[1], m: +m[2], d: +m[3] };
  if (!isDate) {
    if (m[4] === undefined) return null;
    Object.assign(comps, { hh: +m[4], mm: +m[5], ss: +m[6] });
    if (m[7]) {
      isUTC = true;
      zone = 'UTC';
    } else {
      const tzid = (p.param('TZID') || '').replace(/^"|"$/g, '');
      if (tzid) zone = tz.isValidZone(tzid) ? tzid : zoneFromSuffix(tzid) ?? displayZone;
    }
  }
  return { ms: tz.fromParts(comps, zone), zone, isDate, isUTC };
}

/** "/mozilla.org/20050126_1/Europe/Madrid" -> Europe/Madrid */
function zoneFromSuffix(id) {
  const parts = id.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const z = parts.slice(-2).join('/');
  return tz.isValidZone(z) ? z : null;
}

/** ISO 8601 duration ("PT1H30M", "-P1D") -> milliseconds, or null. */
export function duration(v) {
  let s = v.toUpperCase();
  let sign = 1;
  if (s[0] === '-') {
    sign = -1;
    s = s.slice(1);
  } else if (s[0] === '+') s = s.slice(1);
  if (s[0] !== 'P') return null;
  let total = 0, num = '', time = false;
  for (const c of s.slice(1)) {
    if (c === 'T') {
      time = true;
      continue;
    }
    if (c >= '0' && c <= '9') {
      num += c;
      continue;
    }
    if (!num) return null;
    const n = +num;
    num = '';
    if (c === 'W' && !time) total += n * 7 * 86400;
    else if (c === 'D' && !time) total += n * 86400;
    else if (c === 'H' && time) total += n * 3600;
    else if (c === 'M' && time) total += n * 60;
    else if (c === 'S' && time) total += n;
    else return null;
  }
  return sign * total * 1000;
}

// ---------- drafts ----------

export const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
export const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];

function uidOf(c) {
  return unescape(c.first('UID')?.value ?? '');
}

function randomUID() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}@escreen`;
}

/**
 * A draft: {uid, title, allDay, start, end (ms; all-day: midnights of the first and the
 * last day, inclusive), timeZone, repeats: Repeat|null, customRule: string|null, notes}.
 * Repeat: {frequency, interval, weekdays: [0..6] (empty = the start's weekday),
 * monthly: 'day'|'weekday', end: {kind: 'never'} | {kind: 'until', date} | {kind: 'count', count}}
 */
export function newDraft({ start, end, timeZone, allDay = false, uid = randomUID() }) {
  return { uid, title: '', allDay, start, end, timeZone, repeats: null, customRule: null, notes: '' };
}

export function newRepeat(frequency = 'WEEKLY') {
  return { frequency, interval: 1, weekdays: [], monthly: 'day', end: { kind: 'never' } };
}

export function repeatKey(r) {
  if (!r) return '';
  return JSON.stringify([r.frequency, r.interval, [...r.weekdays].sort(), r.monthly, r.end]);
}

const nthOf = (day) => Math.floor((day - 1) / 7) + 1;

/**
 * A weekly event whose start isn't on one of its chosen weekdays would also happen on
 * the start day (RFC 5545 counts DTSTART as an occurrence). Moves the start, and the
 * end with it, to the first chosen weekday on or after it, like Apple's Calendar.
 */
export function alignWeeklyStart(d) {
  const r = d.repeats;
  if (!r || r.frequency !== 'WEEKLY' || !r.weekdays.length) return d;
  const wd = tz.parts(d.start, d.timeZone).wd;
  let shift = 0;
  while (!r.weekdays.includes((wd + shift) % 7)) shift++;
  if (shift) {
    const days = d.allDay ? Math.round((d.end - d.start) / 86400000) : 0;
    const len = d.end - d.start;
    d.start = tz.addDays(d.start, shift, d.timeZone);
    d.end = d.allDay ? tz.addDays(d.start, days, d.timeZone) : d.start + len;
  }
  return d;
}

/** Reads the main VEVENT (no RECURRENCE-ID) for uid into a draft, or null. */
export function readDraft(uid, doc, displayZone) {
  const ev = doc.events.find((c) => uidOf(c) === uid && !c.first('RECURRENCE-ID'));
  const dtstart = ev?.first('DTSTART');
  const s = dtstart && icsTime(dtstart, displayZone);
  if (!s) return null;
  // UTC times (Google) are edited in the display's zone; the instant doesn't change.
  const zone = s.isUTC ? displayZone : s.zone;
  const d = newDraft({ uid, start: s.ms, end: s.ms, timeZone: zone, allDay: s.isDate });
  d.title = unescape(ev.first('SUMMARY')?.value ?? '');
  d.notes = unescape(ev.first('DESCRIPTION')?.value ?? '');
  const dtend = ev.first('DTEND');
  const e = dtend && icsTime(dtend, displayZone);
  const dur = ev.first('DURATION') && duration(ev.first('DURATION').value);
  if (e) d.end = e.ms;
  else if (dur != null) d.end = d.start + dur;
  else d.end = d.allDay ? tz.addDays(d.start, 1, zone) : d.start;
  if (d.allDay) d.end = Math.max(d.start, tz.addDays(d.end, -1, zone)); // stored exclusive, edited inclusive
  const rule = ev.first('RRULE')?.value;
  if (rule) {
    const r = parseRepeat(rule, d.start, zone);
    if (r) d.repeats = r;
    else d.customRule = rule;
  }
  return d;
}

/** Only rules the editor can show exactly; anything else returns null. */
export function parseRepeat(rrule, start, zone) {
  const parts = new Map();
  for (const p of rrule.toUpperCase().split(';')) {
    if (!p) continue;
    const i = p.indexOf('=');
    if (i < 0) return null;
    parts.set(p.slice(0, i), p.slice(i + 1));
  }
  const take = (k) => {
    const v = parts.get(k);
    parts.delete(k);
    return v;
  };
  const f = take('FREQ');
  if (!FREQUENCIES.includes(f)) return null;
  const r = newRepeat(f);
  const iv = take('INTERVAL');
  if (iv !== undefined) {
    if (!/^\d+$/.test(iv) || +iv < 1) return null;
    r.interval = +iv;
  }
  const wkst = take('WKST');
  if (wkst !== undefined && wkst !== 'MO' && f === 'WEEKLY' && r.interval > 1) return null;
  const count = take('COUNT');
  const until = take('UNTIL');
  if (count !== undefined) {
    if (!/^\d+$/.test(count)) return null;
    r.end = { kind: 'count', count: +count };
  } else if (until !== undefined) {
    const t = icsTime(new Property('UNTIL', until), zone);
    if (!t) return null;
    r.end = { kind: 'until', date: t.ms };
  }
  const p = tz.parts(start, zone);
  const byday = take('BYDAY');
  if (f === 'WEEKLY') {
    if (byday !== undefined) {
      const days = new Set();
      for (const code of byday.split(',')) {
        const i = WEEKDAY_CODES.indexOf(code);
        if (i < 0) return null;
        days.add(i);
      }
      r.weekdays = [...days].sort();
    }
  } else if (f === 'MONTHLY') {
    if (byday !== undefined) {
      if (byday !== `${nthOf(p.d)}${WEEKDAY_CODES[p.wd]}`) return null; // only "the n-th <weekday>" of the start
      r.monthly = 'weekday';
    }
    const md = take('BYMONTHDAY');
    if (md !== undefined && +md !== p.d) return null;
  } else if (f === 'YEARLY') {
    const bm = take('BYMONTH');
    if (bm !== undefined && +bm !== p.m) return null;
    const md = take('BYMONTHDAY');
    if (md !== undefined && +md !== p.d) return null;
    if (byday !== undefined) return null;
  } else if (byday !== undefined) {
    return null;
  }
  return parts.size ? null : r;
}

export function rruleString(r, start, allDay, zone) {
  let s = `FREQ=${r.frequency}`;
  if (r.interval > 1) s += `;INTERVAL=${r.interval}`;
  const p = tz.parts(start, zone);
  if (r.frequency === 'WEEKLY') {
    const days = r.weekdays.length ? [...r.weekdays].sort() : [p.wd];
    s += ';BYDAY=' + days.map((d) => WEEKDAY_CODES[d]).join(',');
  } else if (r.frequency === 'MONTHLY' && r.monthly === 'weekday') {
    s += `;BYDAY=${nthOf(p.d)}${WEEKDAY_CODES[p.wd]}`;
  }
  if (r.end.kind === 'count') {
    s += `;COUNT=${Math.max(1, r.end.count)}`;
  } else if (r.end.kind === 'until') {
    if (allDay) {
      s += ';UNTIL=' + tz.dateString(r.end.date, zone);
    } else {
      // Through the end of that day, as UTC like RFC 5545 asks.
      const q = tz.parts(r.end.date, zone);
      s += ';UNTIL=' + tz.utcString(tz.fromParts({ y: q.y, m: q.m, d: q.d, hh: 23, mm: 59, ss: 59 }, zone));
    }
  }
  return s;
}

/**
 * Adds the event or updates its main VEVENT, keeping properties the editor doesn't know.
 * If the timing or repetition changed, changes made to single occurrences are dropped,
 * since they may no longer line up with the series.
 */
export function saveDraft(doc, d, now = Date.now()) {
  const zone = d.timeZone;
  const comps = doc.root.components;
  let ev = new Component('VEVENT');
  let old = null;
  const i = comps.findIndex((c) => c.name === 'VEVENT' && !c.first('RECURRENCE-ID') && uidOf(c) === d.uid);
  if (i >= 0) {
    ev = comps[i];
    old = readDraft(d.uid, doc, zone);
    comps.splice(i, 1);
  }
  const stamp = tz.utcString(now);
  ev.set(new Property('UID', escape(d.uid)));
  ev.set(new Property('DTSTAMP', stamp));
  ev.set(new Property('LAST-MODIFIED', stamp));
  if (old) {
    const seq = parseInt(ev.first('SEQUENCE')?.value ?? '0', 10) || 0;
    ev.set(new Property('SEQUENCE', String(seq + 1)));
  } else {
    ev.set(new Property('CREATED', stamp));
  }
  ev.set(new Property('SUMMARY', escape(d.title)));
  if (d.notes) ev.set(new Property('DESCRIPTION', escape(d.notes)));
  else ev.remove('DESCRIPTION');
  ev.remove('DURATION');
  if (d.allDay) {
    const first = tz.startOfDay(d.start, zone);
    const last = Math.max(first, tz.startOfDay(d.end, zone));
    ev.set(new Property('DTSTART', tz.dateString(first, zone), [['VALUE', 'DATE']]));
    ev.set(new Property('DTEND', tz.dateString(tz.addDays(last, 1, zone), zone), [['VALUE', 'DATE']]));
  } else {
    const tzid = [['TZID', zone]];
    ev.set(new Property('DTSTART', tz.localString(d.start, zone), tzid));
    ev.set(new Property('DTEND', tz.localString(Math.max(d.start, d.end), zone), tzid));
  }
  if (d.repeats) ev.set(new Property('RRULE', rruleString(d.repeats, d.start, d.allDay, zone)));
  else if (d.customRule) ev.set(new Property('RRULE', d.customRule));
  else ev.remove('RRULE');
  const timingChanged =
    old &&
    (old.start !== d.start ||
      old.allDay !== d.allDay ||
      repeatKey(old.repeats) !== repeatKey(d.repeats) ||
      old.customRule !== d.customRule ||
      old.timeZone !== d.timeZone);
  if (timingChanged || !ev.first('RRULE')) {
    ev.remove('EXDATE');
    ev.remove('RDATE');
    doc.root.components = comps.filter(
      (c) => !(c.name === 'VEVENT' && c.first('RECURRENCE-ID') && uidOf(c) === d.uid),
    );
  }
  doc.root.components.push(ev);
}

/** Removes the event and every change to its single occurrences. */
export function deleteEvent(doc, uid) {
  doc.root.components = doc.root.components.filter((c) => !(c.name === 'VEVENT' && uidOf(c) === uid));
}

/**
 * Removes one occurrence of a repeating event (original start in UTC seconds, as the
 * display code reports it) by adding an EXDATE, and drops any change made to it.
 */
export function deleteOccurrence(doc, uid, occurrence, displayZone, now = Date.now()) {
  const when = occurrence * 1000;
  doc.root.components = doc.root.components.filter((c) => {
    if (c.name !== 'VEVENT' || uidOf(c) !== uid) return true;
    const rid = c.first('RECURRENCE-ID');
    const t = rid && icsTime(rid, displayZone);
    if (!t) return true;
    return !(Math.abs(t.ms - when) < 1000 || (t.isDate && tz.sameDay(t.ms, when, t.zone)));
  });
  const ev = doc.root.components.find((c) => c.name === 'VEVENT' && !c.first('RECURRENCE-ID') && uidOf(c) === uid);
  const dtstart = ev?.first('DTSTART');
  const s = dtstart && icsTime(dtstart, displayZone);
  if (!s) return;
  let ex;
  if (s.isDate) ex = new Property('EXDATE', tz.dateString(when, s.zone), [['VALUE', 'DATE']]);
  else if (s.isUTC) ex = new Property('EXDATE', tz.utcString(when));
  else if (dtstart.param('TZID')) ex = new Property('EXDATE', tz.localString(when, s.zone), [['TZID', dtstart.param('TZID')]]);
  else ex = new Property('EXDATE', tz.localString(when, s.zone));
  ev.properties.push(ex);
  ev.set(new Property('LAST-MODIFIED', tz.utcString(now)));
}
