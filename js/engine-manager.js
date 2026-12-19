/*
 * Studio Trace — Engine Manager ("Studio Trace Engine Manager")
 * -------------------------------------------------------------------------
 * Engines are AUTO-DISCOVERED. There is no manual registration step anywhere
 * in the UI: just drop a folder in the repository like
 *
 *     engine/YourEngine/js/your-engine.js
 *
 * and the engine shows up in Settings, on its own. The engine folder name is
 * detected case-insensitively (engine, Engine, …), so it just has to read
 * "engine".
 *
 * How discovery works (all sources are tried, results merged + de-duplicated
 * by module URL, so the same engine found twice is listed once):
 *
 *   1. GitHub Contents API — the engine folder is enumerated live for every
 *      dropped subfolder. The owner/repo are inferred from the page URL on
 *      GitHub Pages, or taken from DEFAULT_REPO everywhere else (Vercel, …).
 *   2. engine/engines.json — an optional manifest. It is generated
 *      automatically by tools/scan-engines.mjs (and the bundled GitHub Action),
 *      never hand-written. Used when the API is unavailable (rate limit,
 *      offline, local development).
 *
 * Every discovered module is dynamically imported and validated against the
 * engine contract BEFORE it can be selected, so an engine that does not load
 * is shown as unavailable and can never be used as a "fake" choice.
 *
 * Engine contract (studio-trace-engine/1) — what your module must export:
 *
 *   export default {
 *     id?, name?, version?, description?, capabilities?, defaults?,
 *     trace(imageData, options, onProgress) -> VectorDocument | Promise<...>
 *   }
 *
 *   imageData = { width, height, data: Uint8ClampedArray (RGBA) }
 *   onProgress(fraction 0..1, stage) is optional.
 *
 * Only trace() is required. The id defaults to the folder name.
 * -------------------------------------------------------------------------
 */
// The engine folder is auto-detected: any name that reads "engine"
// (engine, Engine, ENGINE, …) is accepted, so a dropped folder is never
// missed just because of letter casing.
const ENGINE_DIR_CANDIDATES = ['engine', 'Engine'];
const MANIFEST_URLS = ['engine/engines.json', 'Engine/engines.json'];

// Optional: when the app is NOT served from *.github.io (e.g. Vercel, Netlify,
// a custom domain) the owner/repo cannot be inferred from the page URL. Set it
// here once and live folder enumeration keeps working everywhere. Leave null to
// rely on the *.github.io detection + the engines.json manifest only.
const DEFAULT_REPO = { owner: 'rayenrikorayenriko-collab', name: 'Vectoforge-v2-by-hzz', base: '' };

const WORKER_URL = 'js/trace-worker.js';
const STORAGE_KEY = 'studiotrace.engine';
const CACHE_KEY = 'studiotrace.engines';

export class EngineManager {
  constructor(options = {}) {
    this.workerUrl = options.workerUrl || WORKER_URL;
    this.useWorker = options.useWorker !== false;
    this.engines = [];          // discovered entries (+ status / module)
    this.activeId = null;
    this.notes = [];            // human-readable discovery notes for Settings
    this.source = '';           // which discovery strategy produced the list
    this.engineDir = null;      // the engine folder name that was detected
    this._listeners = new Set();
    this._worker = null;
    this._workerBroken = false;
    this._jobs = new Map();
    this._jobSeq = 0;
    this._scanning = null;
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) fn(this); }

  // ---- discovery ----------------------------------------------------------
  /** Discover + validate the engine list. Safe to call repeatedly. */
  discover() {
    if (this._scanning) return this._scanning;
    this._scanning = this._doDiscover().finally(() => { this._scanning = null; });
    return this._scanning;
  }

  async _doDiscover() {
    this.notes = [];
    const byUrl = new Map();
    const add = (list) => {
      for (const e of list) {
        const key = e.url || `id:${e.id}`;
        if (!byUrl.has(key)) byUrl.set(key, e);
      }
    };

    // 1. live GitHub directory listing
    try {
      const gh = await this._discoverFromGithub();
      if (gh.length) { add(gh); this.source = 'github'; }
    } catch (err) {
      this.notes.push('GitHub auto-scan unavailable: ' + msg(err));
    }

    // 2/3. manifest files
    try {
      const mf = await this._discoverFromManifests();
      if (mf.length) { add(mf); if (!this.source) this.source = 'manifest'; }
    } catch (err) {
      this.notes.push('Manifest unavailable: ' + msg(err));
    }

    // 4. last known good list (survives an unavailable API / offline start)
    if (!byUrl.size) {
      const cached = readCache();
      if (cached.length) { add(cached); this.source = 'cache'; this.notes.push('Using cached engine list.'); }
    }

    this.engines = [...byUrl.values()].sort(
      (a, b) => (Number(b.builtin) - Number(a.builtin)) || a.name.localeCompare(b.name),
    );
    this._restoreActive();
    writeCache(this.engines);
    this._emit();
    return this.engines;
  }

  /**
   * Enumerate the engine folder live through the GitHub Contents API.
   *
   * The folder name is auto-detected: the repo root is listed and any entry
   * whose name reads "engine" (engine, Engine, ENGINE …) is used, so dropping
   * a folder in `engine/` just works — no renaming, no registration. Every
   * subfolder inside it is then enumerated, so each dropped engine is picked up.
   */
  async _discoverFromGithub() {
    const repo = detectGithubRepo();
    if (!repo) return [];

    // 1. locate the engine folder at the repo root (case-insensitive)
    const rootPath = repo.base || '';
    let engineDir = null;
    let rootErr = null;
    try {
      const root = await ghList(repo, rootPath);
      const hit = (root || []).find((d) => d && d.type === 'dir' && norm(d.name) === 'engine');
      if (hit) engineDir = hit.name;
    } catch (e) { rootErr = e; }
    if (!engineDir) {
      for (const cand of ENGINE_DIR_CANDIDATES) {
        try { await ghList(repo, joinPath(rootPath, cand)); engineDir = cand; break; } catch (_) { /* try next */ }
      }
    }
    if (!engineDir) {
      if (rootErr) this.notes.push('GitHub auto-scan unavailable: ' + msg(rootErr));
      return [];
    }
    this.engineDir = engineDir;

    // 2. enumerate every folder inside the engine folder
    const enginesPath = joinPath(rootPath, engineDir);
    const dirs = await ghList(repo, enginesPath);
    const entries = [];
    for (const dir of dirs) {
      if (!dir || dir.type !== 'dir' || !dir.name || dir.name.startsWith('.')) continue;
      const folder = dir.name;
      let files = [];
      try { files = await ghList(repo, joinPath(enginesPath, folder, 'js')); } catch (_) { files = []; }
      let js = pick(files, folder);
      if (!js) {
        try { js = pick(await ghList(repo, joinPath(enginesPath, folder)), folder); } catch (_) { js = null; }
      }
      if (!js) {
        entries.push(this._buildEntry({ id: folder, name: folder, status: 'error', reason: `no .js file found in ${engineDir}/${folder}/js/` }));
        continue;
      }
      const url = resolveEngineUrl(repo, js.path);
      entries.push(this._buildEntry({ id: folder, name: folder, url, source: 'github' }));
    }
    if (entries.length) this.notes.push(`Detected engine folder "${engineDir}/".`);
    return entries;
  }

  /** Read the auto-generated engine/engines.json manifest. */
  async _discoverFromManifests() {
    const entries = [];
    for (const manifestUrl of MANIFEST_URLS) {
      let json;
      try {
        const res = await fetch(manifestUrl, { cache: 'no-store' });
        if (!res.ok) continue;
        json = await res.json();
      } catch (_) { continue; }
      if (!json || !Array.isArray(json.engines)) continue;
      const base = new URL(manifestUrl, location.href);
      for (const raw of json.engines) {
        const file = raw.file || raw.url;
        if (typeof file !== 'string' || !file.trim()) continue;
        let url;
        try { url = new URL(file, base).href; } catch (_) { continue; }
        entries.push(this._buildEntry({ ...raw, url, source: 'manifest' }));
      }
    }
    return entries;
  }

  _buildEntry(o) {
    const entry = {
      id: typeof o.id === 'string' ? o.id.trim() : '',
      name: o.name || o.id || 'Unnamed engine',
      version: o.version || '0.0.0',
      description: o.description || '',
      author: o.author || '',
      builtin: !!o.builtin,
      capabilities: Array.isArray(o.capabilities) ? o.capabilities.slice() : [],
      defaults: {},
      url: o.url || null,
      source: o.source || 'manifest',
      status: o.status || 'unloaded',   // unloaded | loading | ready | error
      reason: o.reason || '',
      module: null,
    };
    if (!entry.id) entry.id = idFromUrl(entry.url) || 'engine';
    if (entry.status !== 'error') {
      if (!entry.url) { entry.status = 'error'; entry.reason = 'entry has no "file" path'; }
    }
    return entry;
  }

  // ---- engine loading + contract validation -------------------------------
  async loadEngine(id) {
    const entry = this.getEntry(id);
    if (!entry) throw new Error(`Unknown engine "${id}"`);
    if (entry.status === 'ready') return entry.module;
    if (entry.status === 'error') throw new Error(`Engine "${id}" unavailable: ${entry.reason}`);
    entry.status = 'loading'; entry.reason = ''; this._emit();
    try {
      const mod = await import(/* @vite-ignore */ entry.url);
      const engine = mod && (mod.default || mod);
      validateEngineContract(engine, entry);
      entry.module = engine;
      entry.name = engine.name || entry.name;
      entry.version = engine.version || entry.version;
      entry.description = engine.description || entry.description;
      if (Array.isArray(engine.capabilities) && engine.capabilities.length) entry.capabilities = engine.capabilities;
      entry.defaults = engine.defaults || {};
      entry.status = 'ready';
      this._emit();
      return engine;
    } catch (err) {
      entry.status = 'error';
      entry.reason = String((err && err.message) || err);
      this._emit();
      throw err;
    }
  }

  /** Import & validate every discovered engine (used by the Settings panel). */
  async validateAll() {
    const results = [];
    for (const entry of this.engines) {
      if (entry.status === 'error' && !entry.url) { results.push({ id: entry.id, ok: false, error: entry.reason }); continue; }
      try { await this.loadEngine(entry.id); results.push({ id: entry.id, ok: true }); }
      catch (e) { results.push({ id: entry.id, ok: false, error: entry.reason }); }
    }
    return results;
  }

  getEntry(id) { return this.engines.find((e) => e.id === id) || null; }
  /** Engines that did not fail validation. */
  availableEngines() { return this.engines.filter((e) => e.status !== 'error'); }

  // ---- active engine ------------------------------------------------------
  _restoreActive() {
    let saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    if (saved && this.getEntry(saved)) this.activeId = saved;
    if (!this.activeId || !this.getEntry(this.activeId)) {
      const first = this.engines.find((e) => e.status !== 'error');
      this.activeId = first ? first.id : (this.engines[0] ? this.engines[0].id : null);
    }
    this._emit();
  }

  async setActive(id) {
    const entry = this.getEntry(id);
    if (!entry) throw new Error(`Unknown engine "${id}"`);
    await this.loadEngine(id);       // throws if invalid → never a "fake" choice
    this.activeId = id;
    try { localStorage.setItem(STORAGE_KEY, id); } catch (e) { /* ignore */ }
    this._emit();
    return entry;
  }

  getActive() { return this.getEntry(this.activeId); }

  // ---- worker dispatch ----------------------------------------------------
  _ensureWorker() {
    if (this._workerBroken || !this.useWorker) return null;
    if (this._worker) return this._worker;
    try {
      this._worker = new Worker(new URL(this.workerUrl, location.href), { type: 'module' });
      this._worker.onmessage = (ev) => this._onWorkerMessage(ev.data || {});
      this._worker.onerror = (ev) => {
        this._workerBroken = true;
        this._rejectAllJobs(new Error('trace worker failed: ' + (ev.message || 'unknown')));
      };
    } catch (e) {
      this._workerBroken = true;
      this._worker = null;
    }
    return this._worker;
  }

  _onWorkerMessage(msg) {
    const job = this._jobs.get(msg.jobId);
    if (!job) return;
    if (msg.type === 'progress') { if (job.onProgress) job.onProgress(msg.fraction || 0, msg.stage || ''); return; }
    this._jobs.delete(msg.jobId);
    if (msg.type === 'done') job.resolve(msg.result);
    else job.reject(new Error(msg.message || 'engine error'));
  }

  _rejectAllJobs(err) {
    for (const [, job] of this._jobs) job.reject(err);
    this._jobs.clear();
  }

  /**
   * Run the active (or given) engine.
   * @param {string} engineId
   * @param {{width,height,data}} imageData  RGBA
   * @param {object} options
   * @param {(f:number,stage:string)=>void} onProgress
   * @returns {Promise<object>} VectorDocument
   */
  async trace(engineId, imageData, options, onProgress) {
    const id = engineId || this.activeId;
    await this.loadEngine(id);      // guarantees a real, validated engine
    const entry = this.getEntry(id);
    const opts = Object.assign({}, entry.defaults, options || {});

    const engineModule = entry.module || await this.loadEngine(entry.id);
    if (engineModule.mainThreadOnly) {
      return this._traceOnMainThread(entry, imageData, opts, onProgress);
    }

    const worker = this._ensureWorker();
    if (worker) {
      try {
        return await this._traceViaWorker(worker, entry, imageData, opts, onProgress);
      } catch (e) {
        // If the worker itself is unusable, fall back to the main thread once.
        if (!this._workerBroken) throw e;
      }
    }
    return this._traceOnMainThread(entry, imageData, opts, onProgress);
  }

  _traceViaWorker(worker, entry, imageData, opts, onProgress) {
    return new Promise((resolve, reject) => {
      const jobId = ++this._jobSeq;
      // copy the pixel buffer so the caller's ImageData stays usable, then transfer
      const copy = new Uint8ClampedArray(imageData.data);
      const payload = {
        jobId,
        engineUrl: entry.url,
        imageData: { width: imageData.width, height: imageData.height, data: copy },
        options: opts,
      };
      this._jobs.set(jobId, { resolve, reject, onProgress });
      try {
        worker.postMessage(payload, [copy.buffer]);
      } catch (e) {
        this._jobs.delete(jobId);
        this._workerBroken = true;
        reject(e);
      }
    });
  }

  async _traceOnMainThread(entry, imageData, opts, onProgress) {
    const engine = entry.module || await this.loadEngine(entry.id);
    return engine.trace(imageData, opts, onProgress);
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function validateEngineContract(engine, entry) {
  const where = `engine "${entry.id}"`;
  if (!engine || typeof engine !== 'object') throw new Error(`${where}: module does not export an engine object`);
  if (typeof engine.trace !== 'function') throw new Error(`${where}: missing required trace() function`);
  if (engine.id !== undefined && typeof engine.id !== 'string') throw new Error(`${where}: "id" must be a string`);
  if (engine.name !== undefined && typeof engine.name !== 'string') throw new Error(`${where}: "name" must be a string`);
  if (engine.version !== undefined && typeof engine.version !== 'string') throw new Error(`${where}: "version" must be a string`);
}

function norm(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
function msg(err) { return String((err && err.message) || err); }

/** Pick the engine entry .js file from a GitHub listing for one folder. */
function pick(list, folder) {
  const only = (list || []).filter((f) => f && f.type === 'file' && /\.js$/i.test(f.name));
  if (!only.length) return null;
  const exact = only.find((f) => norm(f.name.replace(/\.js$/i, '')) === norm(folder));
  if (exact) return exact;
  const index = only.find((f) => /^index\.js$/i.test(f.name));
  if (index) return index;
  return only.length === 1 ? only[0] : null;
}

function idFromUrl(url) {
  if (!url) return '';
  const m = /\/([^/]+)\/js\/[^/]+$/i.exec(url) || /\/([^/]+)\/[^/]+$/i.exec(url);
  return m ? m[1] : '';
}

/**
 * Work out which GitHub repository hosts this app.
 *   - On *.github.io the owner/repo are inferred from the page URL.
 *   - Everywhere else (Vercel, Netlify, custom domain, localhost) the page URL
 *     carries no repo information, so the configured DEFAULT_REPO is used.
 * Returns null when nothing can be determined.
 */
function detectGithubRepo() {
  if (typeof location !== 'undefined') {
    const m = /^([^.]+)\.github\.io$/i.exec(location.hostname);
    if (m) {
      const owner = m[1];
      const segs = location.pathname.split('/').filter(Boolean);
      if (segs.length && /\.[A-Za-z0-9]+$/.test(segs[segs.length - 1])) segs.pop(); // drop index.html
      if (!segs.length) return { owner, name: `${owner}.github.io`, base: '' };
      const name = segs.shift();
      return { owner, name, base: segs.join('/') };
    }
  }
  return DEFAULT_REPO ? Object.assign({}, DEFAULT_REPO) : null;
}

/** Directory the app is served from (always ends with "/"). */
function appBaseDir() {
  if (typeof location === 'undefined') return '/';
  const p = location.pathname || '/';
  const dir = p.endsWith('/') ? p : p.replace(/[^/]*$/, '');
  return dir || '/';
}

/**
 * Turn a repo-relative path (as returned by the GitHub API) into a URL on this
 * deployment, so it resolves correctly on GitHub Pages, Vercel or a subpath.
 */
function resolveEngineUrl(repo, pathRelRepo) {
  let rel = String(pathRelRepo || '');
  const base = (repo && repo.base ? repo.base : '').replace(/\/+$/, '');
  if (base && (rel === base || rel.startsWith(base + '/'))) rel = rel.slice(base.length).replace(/^\/+/, '');
  return new URL(rel, location.origin + appBaseDir()).href;
}

function joinPath() {
  return Array.prototype.slice.call(arguments).filter(Boolean).join('/');
}

async function ghList(repo, path) {
  const p = (path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${repo.owner}/${repo.name}/contents/${p}`;
  let res;
  try {
    res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } });
  } catch (e) {
    throw new Error(msg(e));
  }
  if (res.status === 403 || res.status === 429) throw new Error('GitHub API rate limit reached');
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status} for ${path}`);
  const json = await res.json();
  return Array.isArray(json) ? json : [];
}

function readCache() {
  try {
    const list = JSON.parse(localStorage.getItem(CACHE_KEY) || '[]');
    return Array.isArray(list) ? list.map((e) => new EngineManagerEntry(e)) : [];
  } catch (_) { return []; }
}
function writeCache(engines) {
  try {
    const slim = engines.filter((e) => e.url).map((e) => ({
      id: e.id, name: e.name, version: e.version, description: e.description,
      author: e.author, builtin: e.builtin, capabilities: e.capabilities,
      url: e.url, source: 'cache', status: 'unloaded', reason: '',
    }));
    localStorage.setItem(CACHE_KEY, JSON.stringify(slim));
  } catch (_) { /* ignore */ }
}
/** Minimal shim so cached plain objects behave like entries. */
function EngineManagerEntry(o) { return { defaults: {}, module: null, status: 'unloaded', reason: '', ...o }; }
