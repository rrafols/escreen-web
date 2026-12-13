// The content repo through the GitHub REST API (Contents endpoint): list, read,
// and one commit per change. Writes name the blob SHA they replace, so two phones
// editing at once can't overwrite each other: the loser gets a conflict, re-reads
// and retries (the store does that). Port of the iPhone app's GitHub.swift.

export class GitHubError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // unauthorized | forbidden | notFound | conflict | http | network | notConfigured
  }
}

function describe(kind, status, message, path) {
  switch (kind) {
    case 'notConfigured':
      return 'Set the repository and token in Settings.';
    case 'unauthorized':
      return 'GitHub rejected the token. Is it expired or revoked?';
    case 'forbidden':
      return `GitHub refused: ${message}. The token needs Contents: Read and write on this repository.`;
    case 'notFound':
      return `Not found on GitHub: ${path}`;
    case 'conflict':
      return 'Someone else changed this file at the same time.';
    case 'network':
      return `No connection to GitHub (${message}).`;
    default:
      return `GitHub error ${status}: ${message}`;
  }
}

function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export class GitHub {
  /** repo: {owner, repo, branch} */
  constructor(repo, token, { base = 'https://api.github.com', fetchFn } = {}) {
    this.repo = repo;
    this.token = token;
    this.base = base;
    this.fetch = fetchFn ?? ((...a) => fetch(...a));
  }

  url(path, withRef) {
    const escaped = path.split('/').map(encodeURIComponent).join('/');
    const u = `${this.base}/repos/${this.repo.owner}/${this.repo.repo}/contents/${escaped}`;
    return withRef ? `${u}?ref=${encodeURIComponent(this.repo.branch)}` : u;
  }

  async send(path, { method = 'GET', accept = 'application/vnd.github+json', body } = {}) {
    if (!this.repo.owner || !this.repo.repo || !this.token) {
      throw new GitHubError('notConfigured', describe('notConfigured'));
    }
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body) headers['Content-Type'] = 'application/json';
    let resp;
    try {
      resp = await this.fetch(this.url(path, method === 'GET'), {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch (e) {
      throw new GitHubError('network', describe('network', 0, e.message));
    }
    if (resp.ok) return resp;
    let message = '';
    try {
      message = (await resp.json()).message ?? '';
    } catch {}
    const s = resp.status;
    const kind =
      s === 401 ? 'unauthorized'
      : s === 403 ? 'forbidden'
      : s === 404 ? 'notFound'
      : s === 409 || (s === 422 && message.includes('sha')) ? 'conflict'
      : 'http';
    throw new GitHubError(kind, describe(kind, s, message, path));
  }

  /** Files and folders in a folder ([{name, path, sha, size, type}]); empty if it doesn't exist. */
  async list(dir) {
    try {
      const r = await this.send(dir);
      const j = await r.json();
      return Array.isArray(j) ? j : [];
    } catch (e) {
      if (e.kind === 'notFound') return [];
      throw e;
    }
  }

  /** Raw content of a file as bytes. */
  async read(path) {
    const r = await this.send(path, { accept: 'application/vnd.github.raw+json' });
    return new Uint8Array(await r.arrayBuffer());
  }

  /** Creates or replaces a file in one commit (sha: the blob replaced, null to create). Returns the new blob SHA. */
  async write(path, bytes, sha, message) {
    const body = { message, content: base64(bytes), branch: this.repo.branch };
    if (sha) body.sha = sha;
    const r = await this.send(path, { method: 'PUT', body });
    const j = await r.json();
    return j?.content?.sha ?? '';
  }

  async delete(path, sha, message) {
    await this.send(path, { method: 'DELETE', body: { message, sha, branch: this.repo.branch } });
  }
}
