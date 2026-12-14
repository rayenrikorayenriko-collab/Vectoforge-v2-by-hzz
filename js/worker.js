// VectorForge - Web Worker untuk pemrosesan vektorisasi (menjaga UI tetap ringan)
import { traceImage } from './trace.js';

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'trace') {
    const { id, width, height, buffer, settings } = msg;
    try {
      const data = new Uint8ClampedArray(buffer);
      const result = await traceImage(
        { width, height, data },
        settings,
        (p, label) => self.postMessage({ type: 'progress', id, progress: p, label }),
      );
      self.postMessage({ type: 'done', id, result });
    } catch (err) {
      self.postMessage({ type: 'error', id, error: String(err && err.stack || err) });
    }
  }
};
