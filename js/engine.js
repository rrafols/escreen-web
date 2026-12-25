// The display's own C++ code, compiled to WebAssembly (web/src/escreen_web.cpp):
// event lists and the week preview exactly as the E1002 draws them, and age
// encryption with the same code that decrypts on the device.

import createModule from '../wasm/escreen.mjs';

let M = null;

export async function loadEngine() {
  if (!M) M = await createModule();
  return M;
}

function engine() {
  if (!M) throw new Error('engine not loaded');
  return M;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function allocBytes(bytes) {
  const p = M._malloc(bytes.length || 1);
  M.HEAPU8.set(bytes, p);
  return p;
}

function allocString(s) {
  const b = enc.encode(s);
  const p = M._malloc(b.length + 1);
  M.HEAPU8.set(b, p);
  M.HEAPU8[p + b.length] = 0;
  return [p, b.length];
}

function takeString(p) {
  if (!p) return null;
  const s = M.UTF8ToString(p);
  M._free(p);
  return s;
}

/** cals: [{name, text|null}] -> calls fn(ptr, count) with es_calendar structs alive. */
function withCalendars(cals, fn) {
  const m = engine();
  const ptrs = [];
  const arr = m._malloc(12 * Math.max(1, cals.length));
  try {
    cals.forEach((c, i) => {
      const [name] = allocString(c.name ?? '');
      ptrs.push(name);
      let text = 0, len = 0;
      if (c.text != null) {
        [text, len] = allocString(c.text);
        ptrs.push(text);
      }
      m.setValue(arr + 12 * i, name, 'i32');
      m.setValue(arr + 12 * i + 4, text, 'i32');
      m.setValue(arr + 12 * i + 8, len, 'i32');
    });
    return fn(arr, cals.length);
  } finally {
    ptrs.forEach((p) => m._free(p));
    m._free(arr);
  }
}

function withString(s, fn) {
  const [p] = allocString(s);
  try {
    return fn(p);
  } finally {
    M._free(p);
  }
}

/** POSIX TZ rule the display uses for an IANA zone, or null if it doesn't know it. */
export function posixTZ(iana) {
  engine();
  return withString(iana, (p) => {
    const r = M._esw_posix_tz(p);
    return r ? M.UTF8ToString(r) : null;
  });
}

/**
 * Occurrences in [start, end) (UTC seconds), merged like the display does:
 * [{calendar, color, start, end, allDay, title, uid, occurrence, recurring}]
 */
export function occurrences(cals, tz, start, end) {
  return withCalendars(cals, (arr, n) =>
    withString(tz, (tzp) => JSON.parse(takeString(M._esw_events_json(arr, n, tzp, start, end)) || '[]')),
  );
}

export const FRAME_BYTES = 192000;

/** pictures: Map 'YYYYMMDD' -> bytes -> calls fn(ptr, count) with es_day_picture structs alive. */
function withPictures(pictures, fn) {
  const m = engine();
  const ptrs = [];
  const arr = m._malloc(12 * Math.max(1, pictures.size));
  try {
    let i = 0;
    for (const [date, bytes] of pictures) {
      const p = allocBytes(bytes);
      ptrs.push(p);
      m.setValue(arr + 12 * i, Number(date), 'i32');
      m.setValue(arr + 12 * i + 4, p, 'i32');
      m.setValue(arr + 12 * i + 8, bytes.length, 'i32');
      i++;
    }
    return fn(arr, pictures.size);
  } finally {
    ptrs.forEach((p) => m._free(p));
    m._free(arr);
  }
}

/** The week screen as the display draws it at `now` (UTC seconds): 192000 bytes. */
export function renderWeek(cals, tz, now, lowBattery = false, pictures = new Map()) {
  return withCalendars(cals, (arr, n) => withPictures(pictures, (pics, picCount) =>
    withString(tz, (tzp) => {
      const out = M._malloc(FRAME_BYTES);
      try {
        M._esw_render_week(arr, n, tzp, now, lowBattery ? 1 : 0, pics, picCount, out);
        return M.HEAPU8.slice(out, out + FRAME_BYTES);
      } finally {
        M._free(out);
      }
    }),
  ));
}

function bytesCall(fnName, keyText, data) {
  const m = engine();
  const outLen = m._malloc(8);
  const errp = outLen + 4;
  m.setValue(errp, 0, 'i32');
  const dp = allocBytes(data);
  try {
    const r = withString(keyText, (kp) => m[fnName](kp, dp, data.length, outLen, errp));
    if (!r) throw new AgeError(takeString(m.getValue(errp, 'i32')) || 'age failed');
    const n = m.getValue(outLen, 'i32');
    const out = m.HEAPU8.slice(r, r + n);
    m._free(r);
    return out;
  } finally {
    m._free(dp);
    m._free(outLen);
  }
}

export class AgeError extends Error {}

/** Decrypts an age file with the identity text ("AGE-SECRET-KEY-1..."). */
export function ageDecrypt(identity, data) {
  return bytesCall('_esw_age_decrypt', identity, data);
}

/** Encrypts to the given recipients (["age1...", ...]). */
export function ageEncrypt(recipients, data) {
  return bytesCall('_esw_age_encrypt', recipients.join('\n'), data);
}

/** "age1..." for an identity, or null if it isn't a valid X25519 age key. */
export function ageRecipient(identity) {
  engine();
  return withString(identity || '', (p) => takeString(M._esw_age_recipient(p)));
}

export function ageGenerate() {
  return takeString(engine()._esw_age_generate());
}

/** Recipients file -> the X25519 keys in it (comments and other key types skipped). */
export function parseRecipients(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('age1') && !l.startsWith('age1pq'));
}

export const textOf = (bytes) => dec.decode(bytes);
export const bytesOf = (s) => enc.encode(s);

// How the inks look on the panel (server/escreen/palette.py PERCEIVED_RGB).
export const PERCEIVED = {
  0: [25, 30, 33],
  1: [232, 232, 232],
  2: [239, 222, 68],
  3: [178, 19, 24],
  5: [33, 87, 186],
  6: [18, 95, 32],
};

export function panelCSS(code) {
  const c = PERCEIVED[code] ?? PERCEIVED[1];
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

/** Frame bytes -> ImageData-compatible RGBA array (800x480). */
export function frameRGBA(frame) {
  const rgba = new Uint8ClampedArray(800 * 480 * 4);
  for (let i = 0; i < frame.length; i++) {
    const b = frame[i];
    for (let k = 0; k < 2; k++) {
      const c = PERCEIVED[k ? b & 15 : b >> 4] ?? PERCEIVED[1];
      const p = (2 * i + k) * 4;
      rgba[p] = c[0];
      rgba[p + 1] = c[1];
      rgba[p + 2] = c[2];
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}
