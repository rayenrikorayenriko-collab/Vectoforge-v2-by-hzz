/*
 * Studio Trace — Engine Manager ("Studio Trace Engine Manager")
 * -------------------------------------------------------------------------
 * Loads Engine/registry.json, dynamically imports each registered engine and
 * validates it against the shared engine contract before it can be used. This
 * is the only source of truth for available engines: nothing is auto-detected
 * from the filesystem, so it works on static hosting (GitHub Pages).
 *
 * Engine contract (studio-trace-engine/1):
 *   export default {
 *     id, name, version, description,
 *     capabilities?: string[],
 *     defaults?: object,
 *     trace(imageData, options, onProgress) -> VectorDocument | Promise<…>
 *   }
 *
 * To add your own engine:
 *   1. create  Engine/YourEngine/js/your-engine.js  exporting the contract above
 *   2. register it in  Engine/registry.json
 *   3. commit & push — it appears in Settings automatically
 * -------------------------------------------------------------------------
 */
const DEFAULT_REGISTRY = 'Engine/registry.json';
const WORKER_URL = 'js/trace-worker.js';
const STORAGE_KEY = 'studiotrace.engine';

export class EngineManager {
  constructor(options = {}) {
    this.registryUrl = options.registryUrl || DEFAULT_REGISTRY;
    this.workerUrl = options.workerUrl || WORKER_URL;
    this.useWorker = options.useWorker !== false;
    this.engines = [];          // registry entries (+ status / module)
    this.registryMeta = null;   // { schema }
    this.activeId = null;
    this._listeners = new Set();
    this._worker = null;
    this._workerBroken = false;
    this._jobs = new Map();
    this._jobSeq = 0;
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) fn(this); }

  // ---- registry -----------------------------------------------------------
  async loadRegistry() {
    let res;
    try {
      res = await fetch(this.registryUrl, { cache: 'no-store' });
    } catch (e) {
      throw new Error(`Cannot load ${this.registryUrl}: ${e.message}`);
    }
    if (!res.ok) throw new Error(`Cannot load ${this.registryUrl}: HTTP ${res.status}`);
    const json = await res.json();
    if (!json || !Array.isArray(json.engines)) throw new Error('registry.json must contain an "engines" array');
    this.registryMeta = { schema: json.schema || 'unknown' };

    const base = new URL(this.registryUrl, location.href);
    this.engines = json.engines.map((raw) => this._buildEntry(raw, base));
    this._restoreActive();
    this._emit();
    return this.engines;
  }

  _buildEntry(raw, base) {
    const entry = {
      id: typeof raw.id === 'string' ? raw.id.trim() : '',
      name: raw.name || raw.id || 'Unnamed engine',
      version: raw.version || '0.0.0',
      description: raw.description || '',
      author: raw.author || '',
      builtin: !!raw.builtin,
      capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.slice() : [],
      defaults: {},
      status: 'unloaded',   // unloaded | loading | ready | error
      reason: '',
      module: null,
      url: null,
    };
    if (!entry.id) { entry.status = 'error'; entry.reason = 'registry entry is missing "id"'; return entry; }
    if (typeof raw.file !== 'string' || !raw.file.trim()) {
      entry.status = 'error'; entry.reason = 'registry entry is missing "file"'; return entry;
    }
    try {
      entry.url = new URL(raw.file, base).href;
    } catch (e) {
      entry.status = 'error'; entry.reason = `invalid file path "${raw.file}"`;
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
      entry.version = engine.version || entry.version;
      entry.name = engine.name || entry.name;
      entry.description = engine.description || entry.description;
      entry.capabilities = engine.capabilities || entry.capabilities;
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

  /** Import & validate every engine (used by the Settings panel to show status). */
  async validateAll() {
    const results = [];
    for (const entry of this.engines) {
      try { await this.loadEngine(entry.id); results.push({ id: entry.id, ok: true }); }
      catch (e) { results.push({ id: entry.id, ok: false, error: entry.reason }); }
    }
    return results;
  }

  getEntry(id) { return this.engines.find((e) => e.id === id) || null; }
  /** Engines that actually loaded and can be selected. */
  availableEngines() { return this.engines.filter((e) => e.status !== 'error'); }

  // ---- active engine ------------------------------------------------------
  _restoreActive() {
    let saved = null;
    try { saved = localStorage.getItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    if (saved && this.getEntry(saved)) this.activeId = saved;
    if (!this.activeId) {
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

function validateEngineContract(engine, entry) {
  const where = `engine "${entry.id}"`;
  if (!engine || typeof engine !== 'object') throw new Error(`${where}: module has no default export object`);
  if (typeof engine.id !== 'string' || !engine.id) throw new Error(`${where}: missing "id"`);
  if (engine.id !== entry.id) throw new Error(`${where}: id "${engine.id}" does not match registry id "${entry.id}"`);
  if (typeof engine.trace !== 'function') throw new Error(`${where}: missing trace() function`);
  if (engine.name !== undefined && typeof engine.name !== 'string') throw new Error(`${where}: "name" must be a string`);
  if (engine.version !== undefined && typeof engine.version !== 'string') throw new Error(`${where}: "version" must be a string`);
}
