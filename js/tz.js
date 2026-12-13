// Wall-clock dates in an IANA time zone, on Intl (no library). Times are UTC
// milliseconds; "parts" are {y, m (1-12), d, hh, mm, ss, wd (0 = Monday)}.

const fmts = new Map();
const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function fmt(zone) {
  let f = fmts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
      era: 'short',
    });
    fmts.set(zone, f);
  }
  return f;
}

export function isValidZone(zone) {
  if (!zone) return false;
  try {
    fmt(zone);
    return true;
  } catch {
    return false;
  }
}

export function localZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function parts(ms, zone) {
  const o = {};
  for (const p of fmt(zone).formatToParts(new Date(ms))) o[p.type] = p.value;
  let y = +o.year;
  if (o.era === 'BC' || o.era === 'B') y = 1 - y;
  const hh = +o.hour === 24 ? 0 : +o.hour;
  return { y, m: +o.month, d: +o.day, hh, mm: +o.minute, ss: +o.second, wd: WD[o.weekday] };
}

function offset(ms, zone) {
  const p = parts(ms, zone);
  const asUTC = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  return asUTC - Math.floor(ms / 1000) * 1000;
}

/** Wall time in zone -> UTC ms. Times in a spring-forward gap move forward, like Foundation. */
export function fromParts({ y, m, d, hh = 0, mm = 0, ss = 0 }, zone) {
  const guess = Date.UTC(y, m - 1, d, hh, mm, ss);
  const o1 = offset(guess, zone);
  let t = guess - o1;
  const o2 = offset(t, zone);
  if (o2 !== o1) {
    const t2 = guess - o2;
    t = offset(t2, zone) === o2 ? t2 : Math.max(t, t2);
  }
  return t;
}

export function startOfDay(ms, zone) {
  const p = parts(ms, zone);
  return fromParts({ y: p.y, m: p.m, d: p.d }, zone);
}

/** Same wall-clock time n days later (calendar days, DST-safe). */
export function addDays(ms, n, zone) {
  const p = parts(ms, zone);
  const c = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return fromParts({ y: c.getUTCFullYear(), m: c.getUTCMonth() + 1, d: c.getUTCDate(), hh: p.hh, mm: p.mm, ss: p.ss }, zone);
}

/** Same wall-clock time n months later, clamped to the month's last day. */
export function addMonths(ms, n, zone) {
  const p = parts(ms, zone);
  const first = new Date(Date.UTC(p.y, p.m - 1 + n, 1));
  const y = first.getUTCFullYear(), m = first.getUTCMonth() + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return fromParts({ y, m, d: Math.min(p.d, last), hh: p.hh, mm: p.mm, ss: p.ss }, zone);
}

export function sameDay(a, b, zone) {
  const p = parts(a, zone), q = parts(b, zone);
  return p.y === q.y && p.m === q.m && p.d === q.d;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

export function dateString(ms, zone) {
  const p = parts(ms, zone);
  return `${pad(p.y, 4)}${pad(p.m)}${pad(p.d)}`;
}

export function localString(ms, zone) {
  const p = parts(ms, zone);
  return `${pad(p.y, 4)}${pad(p.m)}${pad(p.d)}T${pad(p.hh)}${pad(p.mm)}${pad(p.ss)}`;
}

export function utcString(ms) {
  return localString(ms, 'UTC') + 'Z';
}

/** For <input type=date> / <input type=time>. */
export function inputDate(ms, zone) {
  const p = parts(ms, zone);
  return `${pad(p.y, 4)}-${pad(p.m)}-${pad(p.d)}`;
}

export function inputTime(ms, zone) {
  const p = parts(ms, zone);
  return `${pad(p.hh)}:${pad(p.mm)}`;
}

export function fromInputs(dateStr, timeStr, zone) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
  return fromParts({ y, m, d, hh, mm }, zone);
}
