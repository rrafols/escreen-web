// Where this phone keeps its settings and secrets. Nothing here is ever uploaded:
// the token is only sent to GitHub to sign each request, and the age key never
// leaves the phone.
//
//   escreen.settings  {owner, repo, branch, zone}: not secret.
//   escreen.secrets   {token, identity} in plain text, or
//   escreen.vault     the same, encrypted (AES-GCM) with a key that only Face ID /
//                     Touch ID / the phone passcode can produce: a passkey for this
//                     site with the WebAuthn PRF extension (iOS 18+, recent Chrome,
//                     Android). The passkey derives the same 32 secret bytes each
//                     time it's used, and they never leave the authenticator
//                     except as that output.

const SETTINGS = 'escreen.settings';
const PLAIN = 'escreen.secrets';
const VAULT = 'escreen.vault';

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS)) ?? {};
  } catch {
    return {};
  }
}

export function saveSettings(s) {
  const { owner, repo, branch, zone } = s;
  localStorage.setItem(SETTINGS, JSON.stringify({ owner, repo, branch, zone }));
}

/** 'empty' | 'plain' | 'locked' */
export function state() {
  if (localStorage.getItem(VAULT)) return 'locked';
  if (localStorage.getItem(PLAIN)) return 'plain';
  return 'empty';
}

export function loadPlain() {
  try {
    return JSON.parse(localStorage.getItem(PLAIN)) ?? null;
  } catch {
    return null;
  }
}

// The AES key, while unlocked. Non-extractable: script can use it but not read it.
let sessionKey = null;

/** Saves the secrets the way they're kept now (encrypted if Face ID is on and unlocked). */
export async function save(secrets) {
  const data = JSON.stringify({ token: secrets.token ?? '', identity: secrets.identity ?? '' });
  if (state() === 'locked') {
    if (!sessionKey) throw new Error('Unlock first.');
    const v = JSON.parse(localStorage.getItem(VAULT));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, sessionKey, new TextEncoder().encode(data));
    localStorage.setItem(VAULT, JSON.stringify({ ...v, iv: b64(iv), data: b64(ct) }));
  } else {
    localStorage.setItem(PLAIN, data);
  }
}

/** Erases everything this app stored on the phone. */
export function forget() {
  for (const k of [SETTINGS, PLAIN, VAULT]) localStorage.removeItem(k);
  sessionKey = null;
}

// ---------- Face ID ----------

export function faceIDAvailable() {
  return !!(window.PublicKeyCredential && navigator.credentials?.create && crypto?.subtle);
}

async function keyFromPRF(prfOutput) {
  const ikm = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('eScreen vault v1') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function evaluatePRF(credId, salt) {
  const a = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: credId }],
      userVerification: 'required',
      timeout: 60000,
      extensions: { prf: { eval: { first: salt } } },
    },
  });
  const out = a?.getClientExtensionResults?.().prf?.results?.first;
  if (!out) throw new Error("This phone can't lock with Face ID from a web page (it needs iOS 18 or later).");
  return out;
}

/**
 * Turns the lock on: makes a passkey for this site (Face ID prompt), derives the key
 * from it (a second prompt on some phones), and replaces the plain copy with the
 * encrypted one.
 */
export async function enableFaceID(secrets) {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { name: 'eScreen', id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'eScreen on this phone', displayName: 'eScreen' },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
      timeout: 60000,
      extensions: { prf: { eval: { first: salt } } },
    },
  });
  const ext = cred.getClientExtensionResults?.().prf;
  if (ext && ext.enabled === false) {
    throw new Error("This phone can't lock with Face ID from a web page (it needs iOS 18 or later).");
  }
  const credId = new Uint8Array(cred.rawId);
  const out = ext?.results?.first ?? (await evaluatePRF(credId, salt));
  sessionKey = await keyFromPRF(out);
  localStorage.setItem(VAULT, JSON.stringify({ credId: b64(credId), salt: b64(salt) }));
  try {
    await save(secrets);
  } catch (e) {
    localStorage.removeItem(VAULT);
    sessionKey = null;
    throw e;
  }
  localStorage.removeItem(PLAIN);
}

/** Face ID prompt, then the decrypted secrets. */
export async function unlock() {
  const v = JSON.parse(localStorage.getItem(VAULT));
  const out = await evaluatePRF(unb64(v.credId), unb64(v.salt));
  const key = await keyFromPRF(out);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv) }, key, unb64(v.data));
  } catch {
    throw new Error("Face ID worked, but the saved settings couldn't be unlocked with it.");
  }
  sessionKey = key;
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Turns the lock off (must be unlocked): stores the secrets in plain text again. */
export async function disableFaceID(secrets) {
  localStorage.removeItem(VAULT);
  sessionKey = null;
  await save(secrets);
}

/** Forgets the key in memory; the next use needs Face ID again. */
export function lock() {
  sessionKey = null;
}

// ---------- setup links ----------

const b64url = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => new TextDecoder().decode(unb64(s.replace(/-/g, '+').replace(/_/g, '/')));

/**
 * A link that sets up another phone: everything after "#" stays in the browser
 * (it is never sent to the web server), and the app removes it once read.
 */
export function setupLink(settings, secrets) {
  const payload = {
    r: `${settings.owner}/${settings.repo}`,
    b: settings.branch || 'main',
    z: settings.zone,
    t: secrets.token,
    k: (secrets.identity.match(/AGE-SECRET-KEY-1[0-9A-Z]+/) ?? [''])[0],
  };
  return `${location.origin}${location.pathname}#setup=${b64url(JSON.stringify(payload))}`;
}

/** Reads a setup link or the code part of it; null if it isn't one. */
export function parseSetup(text) {
  const m = /setup=([A-Za-z0-9_-]+)/.exec(text || '');
  if (!m) return null;
  try {
    const p = JSON.parse(unb64url(m[1]));
    const [owner, repo] = String(p.r || '').split('/');
    if (!owner || !repo || !p.t || !p.k) return null;
    return {
      settings: { owner, repo, branch: p.b || 'main', zone: p.z },
      secrets: { token: p.t, identity: p.k },
    };
  } catch {
    return null;
  }
}
