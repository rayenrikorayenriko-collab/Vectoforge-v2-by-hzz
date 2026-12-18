/*
 * Studio Trace — trace worker (module worker)
 * -------------------------------------------------------------------------
 * Heavy tracing runs off the main thread. The worker dynamically imports the
 * engine module discovered by the Engine Manager, validates it against the
 * engine contract, then calls trace() and streams progress back.
 *
 * Message in : { jobId, engineUrl, imageData:{width,height,data}, options }
 * Message out: { jobId, type:'progress'|'done'|'error', ... }
 * -------------------------------------------------------------------------
 */
self.onmessage = async function (ev) {
  const msg = ev.data || {};
  const jobId = msg.jobId;
  const post = function (m) { m.jobId = jobId; self.postMessage(m); };

  try {
    const mod = await import(msg.engineUrl);
    const engine = mod && (mod.default || mod);
    if (!engine || typeof engine.trace !== 'function') {
      throw new Error('Engine module does not export a valid trace() function');
    }
    const result = await engine.trace(msg.imageData, msg.options || {}, function (fraction, stage) {
      post({ type: 'progress', fraction: fraction, stage: stage });
    });
    post({ type: 'done', result: result });
  } catch (err) {
    post({ type: 'error', message: String((err && err.message) || err), stack: err && err.stack });
  }
};
