/*
 * Silhouette v1 — Studio Trace example second engine
 * -------------------------------------------------------------------------
 * A real, independent tracing engine that follows the same engine contract and
 * produces the same Studio Trace Vector Document (STVD) as HzzTrace v1.
 *
 * It is deliberately different: instead of color segmentation it builds a
 * single foreground silhouette from an alpha or luminance threshold. Useful for
 * logos on flat backgrounds and for turning a mask into an editable vector.
 *
 * This file doubles as the reference template for adding your own engine:
 *   1. copy  Engine/NamaEngine/js/nama-engine.js
 *   2. change id / name / version / description / defaults / trace()
 *   3. register it in Engine/registry.json
 *   4. commit & push to GitHub — it appears in Settings
 * -------------------------------------------------------------------------
 */
const SilhouetteV1 = (function () {
  'use strict';

  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const hexOf = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

  function downscale(data, w, h, maxDim) {
    const scale = Math.min(1, maxDim / Math.max(w, h));
    if (scale >= 1) return { data, w, h, scale: 1 };
    const nw = Math.max(1, Math.round(w * scale)), nh = Math.max(1, Math.round(h * scale));
    const out = new Uint8ClampedArray(nw * nh * 4);
    const sx = w / nw, sy = h / nh;
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.min(w, Math.ceil((x + 1) * sx));
      const y0 = Math.floor(y * sy), y1 = Math.min(h, Math.ceil((y + 1) * sy));
      let r = 0, g = 0, b = 0, a = 0, c = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { const i = (yy * w + xx) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]; c++; }
      const o = (y * nw + x) * 4; out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = a / c;
    }
    return { data: out, w: nw, h: nh, scale };
  }

  function blur(field, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        s += field[yy * w + xx]; c++;
      }
      out[y * w + x] = s / c;
    }
    return out;
  }

  function marchingSquares(field, w, h) {
    const th = 0.5;
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : field[y * w + x];
    const interp = (a, b) => { const d = b - a; return d === 0 ? 0.5 : (th - a) / d; };
    const segs = [];
    for (let cy = -1; cy < h; cy++) for (let cx = -1; cx < w; cx++) {
      const tl = at(cx, cy), tr = at(cx + 1, cy), br = at(cx + 1, cy + 1), bl = at(cx, cy + 1);
      let idx = 0;
      if (tl > th) idx |= 1; if (tr > th) idx |= 2; if (br > th) idx |= 4; if (bl > th) idx |= 8;
      if (idx === 0 || idx === 15) continue;
      const E = (e) => e === 0 ? [cx + interp(tl, tr), cy] : e === 1 ? [cx + 1, cy + interp(tr, br)] : e === 2 ? [cx + interp(bl, br), cy + 1] : [cx, cy + interp(tl, bl)];
      const table = {
        1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]], 6: [[0, 2]], 7: [[3, 2]],
        8: [[2, 3]], 9: [[2, 0]], 11: [[1, 2]], 12: [[1, 3]], 13: [[0, 1]], 14: [[0, 3]],
        5: (tl + tr + br + bl) / 4 > th ? [[3, 2], [0, 1]] : [[3, 0], [1, 2]],
        10: (tl + tr + br + bl) / 4 > th ? [[2, 3], [0, 1]] : [[0, 1], [2, 3]],
      }[idx] || [];
      for (const [a, b] of table) segs.push([E(a), E(b)]);
    }
    return stitch(segs);
  }

  const key = (p) => Math.round(p[0] * 4096) + ',' + Math.round(p[1] * 4096);
  function stitch(segs) {
    const map = new Map();
    segs.forEach((s, i) => s.forEach((p) => { const k = key(p); if (!map.has(k)) map.set(k, []); map.get(k).push(i); }));
    const used = new Uint8Array(segs.length); const loops = [];
    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue; used[i] = 1;
      const loop = [segs[i][0], segs[i][1]]; let guard = 0;
      while (guard++ < 1e7) {
        const last = loop[loop.length - 1];
        const cands = map.get(key(last)) || [];
        let next = -1; for (const ci of cands) if (!used[ci]) { next = ci; break; }
        if (next < 0) break; used[next] = 1;
        const s = segs[next]; const np = key(s[0]) === key(last) ? s[1] : s[0];
        loop.push(np); if (key(np) === key(loop[0])) break;
      }
      if (loop.length >= 4) loops.push(loop);
    }
    return loops;
  }

  function signedArea(pts) { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; }
  function pointInPoly(pt, poly) { let inside = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1]; if (((yi > pt[1]) !== (yj > pt[1])) && (pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi)) inside = !inside; } return inside; }

  function rdp(points, eps) {
    if (points.length < 3) return points.slice();
    const keep = new Uint8Array(points.length); keep[0] = keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop(); const a = points[s], b = points[e];
      const dx = b[0] - a[0], dy = b[1] - a[1]; const l2 = dx * dx + dy * dy || 1;
      let maxD = 0, idx = -1;
      for (let i = s + 1; i < e; i++) {
        const p = points[i]; const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
        const d = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > eps && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
    }
    const out = []; for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
    return out;
  }

  /** closed polygon -> subpath; smooth=true converts to Catmull-Rom cubic splines */
  function toSubpath(poly, smooth) {
    const p = poly.slice();
    if (p.length > 1 && dist(p[0], p[p.length - 1]) < 1e-6) p.pop();
    if (p.length < 3) return null;
    if (!smooth) {
      const segs = [];
      for (let i = 1; i < p.length; i++) segs.push({ t: 'L', p: p[i] });
      return { start: p[0], closed: true, segs };
    }
    const n = p.length, segs = [];
    for (let i = 0; i < n; i++) {
      const p0 = p[(i - 1 + n) % n], p1 = p[i], p2 = p[(i + 1) % n], p3 = p[(i + 2) % n];
      const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
      const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
      segs.push({ t: 'C', c1, c2, p: p2 });
    }
    return { start: p[0], closed: true, segs };
  }

  function trace(img, options, onProgress) {
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const opt = Object.assign({ mode: 'alpha', threshold: 32, detail: 1.2, maxDim: 1400, smooth: true, color: null }, options || {});
    const report = (f, s) => { if (onProgress) onProgress(Math.max(0, Math.min(1, f)), s); };

    const W = img.width, H = img.height;
    report(0.05, 'prepare');
    const ds = downscale(img.data, W, H, opt.maxDim);
    const w = ds.w, h = ds.h, scale = ds.scale, data = ds.data;
    const nPix = w * h;

    // decide foreground mask
    let hasAlpha = false;
    for (let i = 0; i < nPix; i++) if (data[i * 4 + 3] < 250) { hasAlpha = true; break; }
    const mode = opt.mode === 'auto' ? (hasAlpha ? 'alpha' : 'luma') : opt.mode;

    report(0.2, 'threshold');
    const field = new Float32Array(nPix);
    let fr = 0, fg = 0, fb = 0, fc = 0;
    for (let i = 0; i < nPix; i++) {
      const o = i * 4; const r = data[o], g = data[o + 1], b = data[o + 2], a = data[o + 3];
      let fgPix;
      if (mode === 'alpha') fgPix = a >= opt.threshold ? 1 : 0;
      else fgPix = (0.299 * r + 0.587 * g + 0.114 * b) <= opt.threshold ? 1 : 0;
      field[i] = fgPix;
      if (fgPix) { fr += r; fg += g; fb += b; fc++; }
    }
    if (fc === 0) { // empty selection -> nothing
      return { format: 'studio-trace-vector', version: 1, width: W, height: H, background: null, objects: [], stats: { engine: 'silhouette-v1', ms: 0, objects: 0, nodes: 0 } };
    }
    const fillColor = opt.color || hexOf(fr / fc, fg / fc, fb / fc);

    report(0.4, 'contour');
    const loops = marchingSquares(blur(field, w, h), w, h);
    const infos = loops.map((pts) => ({ pts, area: Math.abs(signedArea(pts)) })).filter((i) => i.area > 4 / (scale * scale));
    infos.sort((a, b) => b.area - a.area);
    const parent = new Array(infos.length).fill(-1);
    for (let i = 0; i < infos.length; i++) for (let j = i - 1; j >= 0; j--) {
      const pi = infos[i].pts, pj = infos[j].pts; let inside = 0, tested = 0;
      const step = Math.max(1, Math.floor(pi.length / 8));
      for (let t = 0; t < pi.length && tested < 8; t += step) { if (pointInPoly(pi[t], pj)) inside++; tested++; }
      if (inside > tested / 2) { parent[i] = j; break; }
    }
    const depth = infos.map((_, i) => { let d = 0, p = parent[i]; while (p >= 0) { d++; p = parent[p]; } return d; });

    const objects = []; let idx = 0;
    for (let i = 0; i < infos.length; i++) {
      if (depth[i] % 2 !== 0) continue;
      const spOuter = toSubpath(rdp(infos[i].pts, opt.detail), opt.smooth);
      if (!spOuter) continue;
      const paths = [spOuter];
      for (let j = 0; j < infos.length; j++) {
        if (parent[j] === i && depth[j] === depth[i] + 1) { const sh = toSubpath(rdp(infos[j].pts, opt.detail), opt.smooth); if (sh) paths.push(sh); }
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const sp of paths) for (const p of [sp.start, ...sp.segs.map((s) => s.p)]) { if (p[0] < minX) minX = p[0]; if (p[1] < minY) minY = p[1]; if (p[0] > maxX) maxX = p[0]; if (p[1] > maxY) maxY = p[1]; }
      const inv = 1 / scale;
      // scale coords back
      for (const sp of paths) { sp.start = [sp.start[0] * inv, sp.start[1] * inv]; for (const s of sp.segs) { s.p = [s.p[0] * inv, s.p[1] * inv]; if (s.t === 'C') { s.c1 = [s.c1[0] * inv, s.c1[1] * inv]; s.c2 = [s.c2[0] * inv, s.c2[1] * inv]; } } }
      objects.push({
        id: 'obj_' + (idx + 1), name: 'Shape ' + (idx + 1), z: idx, visible: true,
        fill: { type: 'solid', color: fillColor, opacity: 1 }, opacity: 1,
        paths, bbox: { x: minX * inv, y: minY * inv, w: (maxX - minX) * inv, h: (maxY - minY) * inv },
        meta: { engine: 'silhouette-v1', area: ((maxX - minX) * (maxY - minY)) / (scale * scale), category: null },
      });
      idx++;
    }
    objects.sort((a, b) => b.meta.area - a.meta.area);
    objects.forEach((o, i) => { o.z = i; o.name = 'Shape ' + (i + 1); });

    report(1, 'done');
    const ms = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
    let nodes = 0; for (const o of objects) for (const sp of o.paths) nodes += 1 + sp.segs.length;
    const transparentFrac = 0; // silhouette keeps no full-frame background
    return {
      format: 'studio-trace-vector', version: 1, width: W, height: H,
      background: hasAlpha ? null : null,
      objects,
      stats: { engine: 'silhouette-v1', engineName: 'Silhouette v1', ms: Math.round(ms), objects: objects.length, nodes },
    };
  }

  return {
    id: 'silhouette-v1',
    name: 'Silhouette v1',
    version: '1.0.0',
    description: 'Single-colour silhouette tracer (example engine). Thresholds alpha or luminance and fits polygon / smooth spline paths. Demonstrates the multi-engine contract.',
    capabilities: ['silhouette', 'alpha-mask', 'polygon', 'mono-color'],
    defaults: { mode: 'auto', threshold: 32, detail: 1.2, maxDim: 1400, smooth: true },
    trace,
  };
})();

export default SilhouetteV1;

if (typeof globalThis !== 'undefined') {
  globalThis.StudioTraceEngines = globalThis.StudioTraceEngines || {};
  globalThis.StudioTraceEngines['silhouette-v1'] = SilhouetteV1;
}
