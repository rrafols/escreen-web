// Everything the app shows and changes in the content repo. Port of the iPhone
// app's ContentStore.swift.
//
// Calendars: calendar/*.ics.age, decrypted with the age key, edited as ICS
// documents and re-encrypted to calendar/age-recipients.txt (plus this phone's
// own key). Every change is one commit that names the version it replaces; if
// someone else committed first, the change is re-applied to theirs (3 tries).
// Photos: pictures/ (uploads are shrunk first); frames/ (made by the repo's
// GitHub Action) gives the thumbnails, exactly as the display shows them.

import * as E from './engine.js';
import * as ics from './ics.js';
import * as tz from './tz.js';
import { GitHub, GitHubError } from './github.js';

export const CALENDAR_DIR = 'calendar';
export const RECIPIENTS_PATH = 'calendar/age-recipients.txt';
export const PICTURES_DIR = 'pictures';
export const FRAMES_DIR = 'frames';
export const DAYS_DIR = 'frames/days'; // small pictures shown on their day in the week view
const AUTO_COLORS = [5, 6, 3, 2, 0]; // blue, green, red, yellow, black, like the display
const PHOTO_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif']);

/** "kids.ics.age" -> "Kids", like the display's footer. */
export function calendarLabel(fileName) {
  let n = fileName;
  for (const suf of ['.age', '.ics', '.ical']) if (n.endsWith(suf)) n = n.slice(0, -suf.length);
  n = n.replace(/[_-]/g, ' ').trim();
  return n.slice(0, 1).toUpperCase() + n.slice(1).toLowerCase();
}

export class Store {
  /**
   * settings: {owner, repo, branch, zone}; secrets: {token, identity}.
   * Options: fetchFn and base for tests; onSettings(settings) to persist them.
   */
  constructor(settings, secrets, { fetchFn, base, onSettings } = {}) {
    this.settings = {
      owner: settings?.owner || '',
      repo: settings?.repo || '',
      branch: settings?.branch || 'main',
      zone: tz.isValidZone(settings?.zone) ? settings.zone : tz.localZone(),
    };
    this.secrets = { token: secrets?.token || '', identity: secrets?.identity || '' };
    this.fetchFn = fetchFn;
    this.base = base;
    this.onSettings = onSettings ?? (() => {});
    this.calendars = [];
    this.recipients = [];
    this.occurrences = [];
    this.photos = [];
    this.frames = new Map(); // frame name -> bytes
    this.frameFiles = new Map(); // frame name -> repo file
    this.dayPictures = new Map(); // 'YYYYMMDD' -> {sha, bytes}
    this.hasFrameIndex = false;
    this.busy = 0;
    this.lastError = null;
    this.lastRefresh = null;
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    for (const fn of this.listeners) fn();
  }

  get isConfigured() {
    const s = this.settings;
    return !!(s.owner && s.repo && this.secrets.token && this.secrets.identity);
  }

  /** The display's rule for the configured zone (the display itself uses DISPLAY_TZ in config.h). */
  get displayTZ() {
    return E.posixTZ(this.settings.zone) ?? 'UTC0';
  }

  get zone() {
    return this.settings.zone;
  }

  updateSettings(patch) {
    Object.assign(this.settings, patch);
    this.onSettings(this.settings);
    this.recompute();
    this.emit();
  }

  get client() {
    const { owner, repo, branch } = this.settings;
    return new GitHub({ owner, repo, branch: branch || 'main' }, this.secrets.token, {
      fetchFn: this.fetchFn,
      base: this.base,
    });
  }

  identity() {
    if (!E.ageRecipient(this.secrets.identity)) throw new Error("The calendar key isn't valid (it starts with AGE-SECRET-KEY-1).");
    return this.secrets.identity;
  }

  /** Runs work with the busy flag; errors end up in lastError. Returns true on success. */
  async run(work) {
    this.busy++;
    this.emit();
    try {
      await work();
      this.lastError = null;
      return true;
    } catch (e) {
      this.lastError = e?.message || String(e);
      return false;
    } finally {
      this.busy--;
      this.emit();
    }
  }

  // ---------- loading ----------

  refresh() {
    return this.run(async () => {
      const gh = this.client;
      const id = this.identity();
      const [files, pictures, frameList, dayList] = await Promise.all([
        gh.list(CALENDAR_DIR),
        this.listRecursive(gh, PICTURES_DIR, 3),
        gh.list(FRAMES_DIR),
        gh.list(DAYS_DIR),
      ]);
      const cals = await this.readCalendars(gh, id, files);
      this.recipients = files.some((f) => f.name === 'age-recipients.txt')
        ? E.parseRecipients(E.textOf(await gh.read(RECIPIENTS_PATH)))
        : [];
      this.calendars = cals;
      this.dayPictures = await this.readDayPictures(gh, dayList);

      this.frameFiles = new Map(frameList.map((f) => [f.name, f]));
      const byPhoto = new Map();
      this.hasFrameIndex = this.frameFiles.has('index.txt');
      if (this.hasFrameIndex) {
        const index = E.textOf(await gh.read(`${FRAMES_DIR}/index.txt`));
        for (const line of index.split(/\r?\n/)) {
          const parts = line.split(' ');
          if (parts.length >= 4) byPhoto.set(`${PICTURES_DIR}/${parts.slice(3).join(' ')}`, parts[2]);
        }
      }
      this.photos = pictures
        .map((f) => ({ path: f.path, sha: f.sha, frameName: byPhoto.get(f.path) ?? null }))
        .sort((a, b) => (a.path < b.path ? 1 : a.path > b.path ? -1 : 0)); // newest (date-named) first
      this.recompute();
      this.lastRefresh = Date.now();
    });
  }

  async readCalendars(gh, id, files) {
    const list = files
      .filter((f) => f.type === 'file' && f.name.endsWith('.ics.age'))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return Promise.all(
      list.map(async (f, i) => {
        const c = { name: calendarLabel(f.name), path: f.path, sha: f.sha, doc: null, error: null,
                    color: AUTO_COLORS[i % AUTO_COLORS.length] };
        const old = this.calendars.find((o) => o.path === f.path && o.sha === f.sha);
        if (old) {
          c.doc = old.doc;
          c.error = old.error;
          return c;
        }
        try {
          c.doc = ics.Document.parse(E.textOf(E.ageDecrypt(id, await gh.read(f.path))));
        } catch (e) {
          c.error = e.message.startsWith('no matching recipient') ? "This calendar wasn't encrypted to your key." : e.message;
        }
        return c;
      }),
    );
  }

  /** Pictures of the days the previews can show (this week and the next two). */
  async readDayPictures(gh, files) {
    const today = tz.startOfDay(Date.now(), this.zone);
    const stamp = (ms) => {
      const p = tz.parts(ms, this.zone);
      return String(p.y * 10000 + p.m * 100 + p.d);
    };
    const first = stamp(today);
    const last = stamp(tz.addDays(today, 21, this.zone));
    const wanted = files.filter((f) => /^\d{8}\.bin$/.test(f.name) && f.name.slice(0, 8) >= first && f.name.slice(0, 8) <= last);
    return new Map(await Promise.all(wanted.map(async (f) => {
      const date = f.name.slice(0, 8);
      const old = this.dayPictures.get(date);
      return [date, old?.sha === f.sha ? old : { sha: f.sha, bytes: await gh.read(f.path) }];
    })));
  }

  async listRecursive(gh, dir, depth) {
    const out = [];
    for (const f of await gh.list(dir)) {
      if (f.type === 'dir' && depth > 0) out.push(...(await this.listRecursive(gh, f.path, depth - 1)));
      else if (f.type === 'file' && PHOTO_EXT.has(f.name.split('.').pop().toLowerCase())) out.push(f);
    }
    return out;
  }

  calendarTexts() {
    return this.calendars.map((c) => ({ name: c.name, text: c.doc ? c.doc.serialize() : null }));
  }

  recompute(from = Date.now(), days = 60) {
    if (!this.calendars.length) {
      this.occurrences = [];
      return;
    }
    const start = tz.startOfDay(from, this.zone);
    const end = tz.addDays(start, days, this.zone);
    this.occurrences = E.occurrences(this.calendarTexts(), this.displayTZ, start / 1000, end / 1000);
  }

  weekPreview(nowMs = Date.now()) {
    const pictures = new Map([...this.dayPictures].map(([date, p]) => [date, p.bytes]));
    return E.renderWeek(this.calendarTexts(), this.displayTZ, Math.floor(nowMs / 1000), false, pictures);
  }

  /** The display frame for a photo (cached by blob SHA), or null if the Action hasn't made it yet. */
  async frameFor(photo) {
    const name = photo.frameName;
    if (!name) return null;
    if (this.frames.has(name)) return this.frames.get(name);
    const file = this.frameFiles.get(name);
    if (!file) return null;
    const cache = globalThis.caches ? await caches.open('escreen-frames').catch(() => null) : null;
    const key = cache ? new URL(`frame-cache/${file.sha}`, location.href).href : null;
    if (cache) {
      const hit = await cache.match(key);
      if (hit) {
        const bytes = new Uint8Array(await hit.arrayBuffer());
        if (bytes.length === E.FRAME_BYTES) {
          this.frames.set(name, bytes);
          return bytes;
        }
      }
    }
    try {
      const bytes = await this.client.read(file.path);
      if (bytes.length !== E.FRAME_BYTES) return null;
      if (cache) await cache.put(key, new Response(bytes)).catch(() => {});
      this.frames.set(name, bytes);
      return bytes;
    } catch {
      return null;
    }
  }

  // ---------- calendar changes ----------

  draftFor(occ) {
    const c = this.calendars[occ.calendar];
    return c?.doc ? ics.readDraft(occ.uid, c.doc, this.zone) : null;
  }

  newDraft(dayMs = Date.now()) {
    const base = tz.parts(tz.startOfDay(dayMs, this.zone), this.zone);
    const nextHour = tz.parts(Date.now(), this.zone).hh + 1;
    const start = tz.fromParts({ y: base.y, m: base.m, d: base.d, hh: Math.min(Math.max(nextHour, 8), 20) }, this.zone);
    return ics.newDraft({ start, end: start + 3600 * 1000, timeZone: this.zone });
  }

  /** Saves the event into the calendar at calendarPath, moving it out of previousPath if that differs. */
  save(d, calendarPath, previousPath) {
    return this.run(async () => {
      const title = d.title ? `"${d.title}"` : 'event';
      if (previousPath && previousPath !== calendarPath) {
        await this.modify(previousPath, `Move ${title} out`, (doc) => ics.deleteEvent(doc, d.uid));
      }
      await this.modify(calendarPath, previousPath ? `Edit ${title}` : `Add ${title}`, (doc) => ics.saveDraft(doc, d));
    });
  }

  delete(occ, onlyThisOne) {
    const c = this.calendars[occ.calendar];
    if (!c) return Promise.resolve(false);
    return this.run(async () => {
      if (onlyThisOne) {
        await this.modify(c.path, `Skip "${occ.title}" once`, (doc) =>
          ics.deleteOccurrence(doc, occ.uid, occ.occurrence, this.zone));
      } else {
        await this.modify(c.path, `Delete "${occ.title}"`, (doc) => ics.deleteEvent(doc, occ.uid));
      }
    });
  }

  createCalendar(name) {
    const slug = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) return Promise.resolve(false);
    return this.run(async () => {
      const path = `${CALENDAR_DIR}/${slug}.ics.age`;
      if (this.calendars.some((c) => c.path === path)) return;
      const data = E.ageEncrypt(this.encryptionRecipients(), E.bytesOf(new ics.Document().serialize()));
      await this.client.write(path, data, null, `Add calendar ${name}`);
      await this.reloadCalendars();
    });
  }

  /** Read the newest version, apply the edit, encrypt, commit; on a conflict start over (3 tries). */
  async modify(path, message, edit) {
    const gh = this.client;
    const id = this.identity();
    let last = new GitHubError('conflict', 'Someone else changed this file at the same time.');
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = (await gh.list(CALENDAR_DIR)).find((f) => f.path === path);
      if (!file) throw new GitHubError('notFound', `Not found on GitHub: ${path}`);
      const doc = ics.Document.parse(E.textOf(E.ageDecrypt(id, await gh.read(path))));
      edit(doc);
      const data = E.ageEncrypt(this.encryptionRecipients(), E.bytesOf(doc.serialize()));
      try {
        await gh.write(path, data, file.sha, message);
        await this.reloadCalendars();
        return;
      } catch (e) {
        if (e.kind !== 'conflict') throw e;
        last = e;
      }
    }
    throw last;
  }

  /** The repo's recipients plus this phone's own key, so it can always read back what it wrote. */
  encryptionRecipients() {
    const mine = E.ageRecipient(this.identity());
    return this.recipients.includes(mine) ? [...this.recipients] : [...this.recipients, mine];
  }

  async reloadCalendars() {
    const gh = this.client;
    this.calendars = await this.readCalendars(gh, this.identity(), await gh.list(CALENDAR_DIR));
    this.recompute();
  }

  // ---------- photos ----------

  /** Uploads already-shrunk JPEGs ([{name, bytes}]), one commit each. Returns how many were added. */
  async addPhotos(items) {
    let added = 0;
    await this.run(async () => {
      for (const { name, bytes } of items) {
        const path = `${PICTURES_DIR}/${name}`;
        const sha = await this.client.write(path, bytes, null, `Add photo ${name}`);
        this.photos.unshift({ path, sha, frameName: null });
        added++;
        this.emit();
      }
    });
    return added;
  }

  deletePhoto(p) {
    return this.run(async () => {
      await this.client.delete(p.path, p.sha, `Remove photo ${p.path.split('/').pop()}`);
      this.photos = this.photos.filter((q) => q.path !== p.path);
    });
  }
}
