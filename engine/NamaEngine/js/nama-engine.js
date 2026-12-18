/*
 * NamaEngine — TEMPLATE for adding your own Studio Trace engine
 * =========================================================================
 * This file is a copy-paste starting point. It is NOT registered in
 * Engine/registry.json, so it does not appear in the app until you register it.
 *
 * How to add an engine (exactly as the Engine Manager expects):
 *   1. Copy this folder to  Engine/YourEngine/js/your-engine.js
 *   2. Change the object returned below (id / name / version / description /
 *      defaults / trace). The id MUST be unique.
 *   3. Register it in  Engine/registry.json:
 *
 *        {
 *          "id": "your-engine",
 *          "name": "Your Engine",
 *          "version": "0.1.0",
 *          "description": "What it does.",
 *          "author": "you",
 *          "file": "YourEngine/js/your-engine.js",
 *          "builtin": false,
 *          "capabilities": ["solid-color"]
 *        }
 *
 *   4. Commit & push to GitHub — the engine appears in Settings and is loaded
 *      and validated on demand. Nothing is auto-detected from the filesystem.
 *
 * CONTRACT (studio-trace-engine/1)
 *   export default {
 *     id, name, version, description, capabilities?, defaults?,
 *     trace(imageData, options, onProgress) -> VectorDocument | Promise<…>
 *   }
 *
 * imageData = { width, height, data: Uint8ClampedArray }  // RGBA
 *
 * VectorDocument (STVD) — the SAME internal format every engine must return so
 * it works with Preview, Split Objects, the SVG exporter and the XML exporter:
 *   { format:"studio-trace-vector", version:1, width, height,
 *     background:"#rrggbb"|null,
 *     objects:[ { id, name, z, visible,
 *                 fill:{type:'solid',color,opacity}
 *                      |{type:'linear'|'radial',stops:[{offset,color,opacity}],x1,y1,x2,y2},
 *                 opacity,
 *                 paths:[{ start:[x,y], closed:bool,
 *                          segs:[{t:'L',p} | {t:'C',c1,c2,p}] }],
 *                 bbox:{x,y,w,h}, meta:{engine,area,category?} } ],
 *     stats:{ engine, engineName, ms, objects, nodes } }
 *
 * The file must be dependency-free so it can run on the main thread AND inside
 * the module Web Worker.
 * =========================================================================
 */
const NamaEngine = (function () {
  'use strict';

  function trace(img, options, onProgress) {
    const report = (f, s) => { if (onProgress) onProgress(Math.max(0, Math.min(1, f)), s); };
    report(0.1, 'start');

    // TODO: implement your real tracing here.
    // Return an empty (but well-formed) document so the contract is respected.
    report(1, 'done');
    return {
      format: 'studio-trace-vector',
      version: 1,
      width: img.width,
      height: img.height,
      background: null,
      objects: [],
      stats: { engine: 'nama-engine', engineName: 'NamaEngine', ms: 0, objects: 0, nodes: 0 },
    };
  }

  return {
    id: 'nama-engine',
    name: 'NamaEngine',
    version: '0.1.0',
    description: 'Template engine — copy this file and implement trace() to add your own tracer.',
    capabilities: [],
    defaults: {},
    trace,
  };
})();

export default NamaEngine;

if (typeof globalThis !== 'undefined') {
  globalThis.StudioTraceEngines = globalThis.StudioTraceEngines || {};
  globalThis.StudioTraceEngines['nama-engine'] = NamaEngine;
}
