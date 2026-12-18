/*
 * HzzTrace v1 — Studio Trace built-in image-to-vector engine
 * -------------------------------------------------------------------------
 * ENGINE CONTRACT (studio-trace-engine/1)
 *
 * Every engine module must `export default` an object with:
 *   id           : string  unique id (defaults to the folder name)
 *   name         : string  display name
 *   version      : string  semver-ish
 *   description  : string  short description shown in Settings
 *   capabilities : string[] free-form tags
 *   defaults     : object  default options for trace()
 *   trace(imageDataLike, options, onProgress) : Promise<VectorDocument> | VectorDocument
 *
 * imageDataLike = { width:number, height:number, data:Uint8ClampedArray|Uint8Array (RGBA) }
 *
 * onProgress(fraction:0..1, stage:string) is optional.
 *
 * VectorDocument (STVD) — the shared internal format consumed by Preview,
 * Split Objects, the SVG exporter and the Alight Motion XML exporter:
 * {
 *   format:"studio-trace-vector", version:1,
 *   width, height,
 *   background: "#rrggbb" | null,          // null = transparent background
 *   objects: [{
 *     id, name, z, visible,
 *     fill: {type:'solid', color:'#rrggbb', opacity}
 *         | {type:'linear'|'radial', stops:[{offset,color,opacity}],
 *            x1,y1,x2,y2},              // normalized 0..1 in object bbox
 *     opacity,
 *     paths:[ { start:[x,y], closed:bool,
 *               segs:[ {t:'L',p:[x,y]} | {t:'C',c1:[x,y],c2:[x,y],p:[x,y]} ] } ],
 *     bbox:{x,y,w,h},
 *     meta:{ engine, area, category? }
 *   }],
 *   stats:{ engine, ms, objects, nodes }
 * }
 *
 * This file is intentionally dependency-free so it can run both on the main
 * thread and inside a Web Worker (module worker).
 * -------------------------------------------------------------------------
 */
const HzzTraceV1 = (function () {
  'use strict';

  const VERSION = '1.0.0';

  // ---- small vector helpers -------------------------------------------------
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, s) => [a[0] * s, a[1] * s];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const len = (a) => Math.hypot(a[0], a[1]);
  const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l]; };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // ---- color space (sRGB <-> CIELAB) ---------------------------------------
  function srgbToLinear(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function linearToSrgb(c) { return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055); }

  function rgbToLab(r, g, b) {
    const R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
    let X = R * 0.4124564 + G * 0.3575761 + B * 0.1804375;
    let Y = R * 0.2126729 + G * 0.7151522 + B * 0.0721750;
    let Z = R * 0.0193339 + G * 0.1191920 + B * 0.9503041;
    X /= 0.95047; Y /= 1.0; Z /= 1.08883;
    const f = (t) => t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  function hexOf(r, g, b) {
    const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
    return '#' + c(r) + c(g) + c(b);
  }

  // ---- Median-cut init for k-means (deterministic) -------------------------
  function medianCutInit(samples, k) {
    // samples: Float32Array triples in Lab
    const idx = [];
    const n = samples.length / 3;
    for (let i = 0; i < n; i++) idx.push(i);
    let boxes = [{ idx }];
    const range = (idxs, ch) => {
      let lo = Infinity, hi = -Infinity;
      for (const i of idxs) { const v = samples[i * 3 + ch]; if (v < lo) lo = v; if (v > hi) hi = v; }
      return hi - lo;
    };
    while (boxes.length < k) {
      // split the box with the largest weighted range
      let best = -1, bestScore = -1, bestCh = 0;
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        if (b.idx.length < 2) continue;
        let ch = 0, maxR = -1;
        for (let c = 0; c < 3; c++) { const r = range(b.idx, c); if (r > maxR) { maxR = r; ch = c; } }
        const score = maxR * b.idx.length;
        if (score > bestScore) { bestScore = score; best = i; bestCh = ch; }
      }
      if (best < 0) break;
      const b = boxes[best];
      b.idx.sort((p, q) => samples[p * 3 + bestCh] - samples[q * 3 + bestCh]);
      const mid = Math.floor(b.idx.length / 2);
      boxes.splice(best, 1, { idx: b.idx.slice(0, mid) }, { idx: b.idx.slice(mid) });
    }
    return boxes.filter((b) => b.idx.length > 0).map((b) => {
      let r = 0, g = 0, bl = 0;
      for (const i of b.idx) { r += samples[i * 3]; g += samples[i * 3 + 1]; bl += samples[i * 3 + 2]; }
      const c = b.idx.length;
      return [r / c, g / c, bl / c];
    });
  }

  function kmeansLab(samples, k, iters) {
    let cents = medianCutInit(samples, k);
    if (cents.length === 0) return [];
    const n = samples.length / 3;
    const assign = new Int32Array(n);
    for (let it = 0; it < iters; it++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        const L = samples[i * 3], A = samples[i * 3 + 1], B = samples[i * 3 + 2];
        let best = 0, bestD = Infinity;
        for (let c = 0; c < cents.length; c++) {
          const dl = L - cents[c][0], da = A - cents[c][1], db = B - cents[c][2];
          const d = dl * dl + da * da + db * db;
          if (d < bestD) { bestD = d; best = c; }
        }
        if (assign[i] !== best) { assign[i] = best; moved = true; }
      }
      const sum = cents.map(() => [0, 0, 0, 0]);
      for (let i = 0; i < n; i++) {
        const c = assign[i];
        sum[c][0] += samples[i * 3]; sum[c][1] += samples[i * 3 + 1];
        sum[c][2] += samples[i * 3 + 2]; sum[c][3] += 1;
      }
      for (let c = 0; c < cents.length; c++) {
        if (sum[c][3] > 0) cents[c] = [sum[c][0] / sum[c][3], sum[c][1] / sum[c][3], sum[c][2] / sum[c][3]];
      }
      if (!moved && it > 0) break;
    }
    return cents;
  }

  // ---- box downscale --------------------------------------------------------
  function downscale(data, w, h, maxDim) {
    const scale = Math.min(1, maxDim / Math.max(w, h));
    if (scale >= 1) return { data, w, h, scale: 1 };
    const nw = Math.max(1, Math.round(w * scale));
    const nh = Math.max(1, Math.round(h * scale));
    const out = new Uint8ClampedArray(nw * nh * 4);
    const sx = w / nw, sy = h / nh;
    for (let y = 0; y < nh; y++) {
      const y0 = Math.floor(y * sy), y1 = Math.min(h, Math.ceil((y + 1) * sy));
      for (let x = 0; x < nw; x++) {
        const x0 = Math.floor(x * sx), x1 = Math.min(w, Math.ceil((x + 1) * sx));
        let r = 0, g = 0, b = 0, a = 0, c = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
          const i = (yy * w + xx) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]; c++;
        }
        const o = (y * nw + x) * 4;
        out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = a / c;
      }
    }
    return { data: out, w: nw, h: nh, scale };
  }

  // ---- 3x3 blur of a scalar field ------------------------------------------
  function blurField(field, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0, c = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            s += field[yy * w + xx]; c++;
          }
        }
        out[y * w + x] = s / c;
      }
    }
    return out;
  }

  // ---- marching squares: smoothed field -> closed loops (subpixel) ---------
  const EDGE_SEGS = {
    1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]],
    6: [[0, 2]], 7: [[3, 2]], 8: [[2, 3]], 9: [[2, 0]],
    11: [[1, 2]], 12: [[1, 3]], 13: [[0, 1]], 14: [[0, 3]],
  };
  const EDGE_SEGS_SWAP = { 5: [[3, 2], [0, 1]], 10: [[2, 3], [0, 1]] };
  const EDGE_SEGS_ALT = { 5: [[3, 0], [1, 2]], 10: [[0, 1], [2, 3]] };

  function marchingSquares(field, w, h, th) {
    const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : field[y * w + x];
    const segs = [];
    const interp = (a, b) => { const d = b - a; return d === 0 ? 0.5 : (th - a) / d; };
    for (let cy = -1; cy < h; cy++) {
      for (let cx = -1; cx < w; cx++) {
        const tl = at(cx, cy), tr = at(cx + 1, cy), br = at(cx + 1, cy + 1), bl = at(cx, cy + 1);
        let idx = 0;
        if (tl > th) idx |= 1;
        if (tr > th) idx |= 2;
        if (br > th) idx |= 4;
        if (bl > th) idx |= 8;
        if (idx === 0 || idx === 15) continue;
        const E = (e) => {
          if (e === 0) return [cx + interp(tl, tr), cy];
          if (e === 1) return [cx + 1, cy + interp(tr, br)];
          if (e === 2) return [cx + interp(bl, br), cy + 1];
          return [cx, cy + interp(tl, bl)];
        };
        let list;
        if (idx === 5 || idx === 10) {
          const avg = (tl + tr + br + bl) / 4;
          list = avg > th ? EDGE_SEGS_SWAP[idx] : EDGE_SEGS_ALT[idx];
        } else {
          list = EDGE_SEGS[idx] || [];
        }
        for (const [a, b] of list) segs.push([E(a), E(b)]);
      }
    }
    return stitch(segs);
  }

  function key(p) { return Math.round(p[0] * 4096) + ',' + Math.round(p[1] * 4096); }

  function stitch(segs) {
    const map = new Map();
    for (let i = 0; i < segs.length; i++) {
      for (const p of segs[i]) {
        const k = key(p);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(i);
      }
    }
    const used = new Uint8Array(segs.length);
    const loops = [];
    for (let i = 0; i < segs.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const loop = [segs[i][0], segs[i][1]];
      let guard = 0;
      while (guard++ < 1e7) {
        const last = loop[loop.length - 1];
        const cands = map.get(key(last)) || [];
        let next = -1;
        for (const ci of cands) { if (!used[ci]) { next = ci; break; } }
        if (next < 0) break;
        used[next] = 1;
        const s = segs[next];
        const np = key(s[0]) === key(last) ? s[1] : s[0];
        loop.push(np);
        if (key(np) === key(loop[0])) break;
      }
      if (loop.length >= 4) loops.push(loop);
    }
    return loops;
  }

  // ---- geometry -------------------------------------------------------------
  function signedArea(pts) {
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], q = pts[(i + 1) % pts.length];
      a += p[0] * q[1] - q[0] * p[1];
    }
    return a / 2;
  }

  function pointInPoly(pt, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if (((yi > pt[1]) !== (yj > pt[1])) && (pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }

  function rdp(points, eps) {
    if (points.length < 3) return points.slice();
    const keep = new Uint8Array(points.length);
    keep[0] = 1; keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    while (stack.length) {
      const [s, e] = stack.pop();
      let maxD = 0, idx = -1;
      const a = points[s], b = points[e];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy || 1;
      for (let i = s + 1; i < e; i++) {
        const p = points[i];
        const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
        const px = a[0] + t * dx, py = a[1] + t * dy;
        const d = Math.hypot(p[0] - px, p[1] - py);
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (maxD > eps && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
    }
    const out = [];
    for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
    return out;
  }

  // ---- Schneider cubic fitting ---------------------------------------------
  function bezPoint(bez, t) {
    const u = 1 - t;
    const b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
    return [
      b0 * bez.p0[0] + b1 * bez.p1[0] + b2 * bez.p2[0] + b3 * bez.p3[0],
      b0 * bez.p0[1] + b1 * bez.p1[1] + b2 * bez.p2[1] + b3 * bez.p3[1],
    ];
  }

  function chordLengthParams(pts) {
    const u = [0];
    for (let i = 1; i < pts.length; i++) u.push(u[i - 1] + dist(pts[i], pts[i - 1]));
    const total = u[u.length - 1] || 1;
    for (let i = 0; i < u.length; i++) u[i] /= total;
    return u;
  }

  function generateBezier(pts, u, tHat1, tHat2) {
    const n = pts.length;
    const A = [];
    const C = [[0, 0], [0, 0]];
    const X = [0, 0];
    for (let i = 0; i < n; i++) {
      const u1 = 1 - u[i];
      const B0 = u1 * u1 * u1, B1 = 3 * u1 * u1 * u[i], B2 = 3 * u1 * u[i] * u[i], B3 = u[i] * u[i] * u[i];
      const a0 = mul(tHat1, B1), a1 = mul(tHat2, B2);
      A.push([a0, a1]);
      C[0][0] += dot(a0, a0); C[0][1] += dot(a0, a1);
      C[1][0] = C[0][1]; C[1][1] += dot(a1, a1);
      const tmp = sub(pts[i], add(mul(pts[0], B0 + B1), mul(pts[n - 1], B2 + B3)));
      X[0] += dot(a0, tmp); X[1] += dot(a1, tmp);
    }
    const det = C[0][0] * C[1][1] - C[1][0] * C[0][1];
    let aL = 0, aR = 0;
    if (Math.abs(det) > 1e-12) {
      aL = (X[0] * C[1][1] - X[1] * C[0][1]) / det;
      aR = (C[0][0] * X[1] - C[1][0] * X[0]) / det;
    }
    const segLen = dist(pts[0], pts[n - 1]);
    const eps = 1e-6 * segLen;
    if (aL < eps || aR < eps) { aL = aR = segLen / 3; }
    return { p0: pts[0], p1: add(pts[0], mul(tHat1, aL)), p2: add(pts[n - 1], mul(tHat2, aR)), p3: pts[n - 1] };
  }

  function computeMaxError(pts, bez, u) {
    let maxD = 0, split = Math.floor(pts.length / 2);
    for (let i = 1; i < pts.length - 1; i++) {
      const p = bezPoint(bez, u[i]);
      const d = (p[0] - pts[i][0]) ** 2 + (p[1] - pts[i][1]) ** 2;
      if (d > maxD) { maxD = d; split = i; }
    }
    return { maxError: maxD, splitPoint: split };
  }

  function newtonRaphson(bez, u, p) {
    const u1 = 1 - u;
    const q = [
      3 * (bez.p1[0] - bez.p0[0]) * u1 * u1 + 6 * (bez.p2[0] - bez.p1[0]) * u1 * u + 3 * (bez.p3[0] - bez.p2[0]) * u * u,
      3 * (bez.p1[1] - bez.p0[1]) * u1 * u1 + 6 * (bez.p2[1] - bez.p1[1]) * u1 * u + 3 * (bez.p3[1] - bez.p2[1]) * u * u,
    ];
    const q2 = [
      6 * (bez.p2[0] - 2 * bez.p1[0] + bez.p0[0]) * u1 + 6 * (bez.p3[0] - 2 * bez.p2[0] + bez.p1[0]) * u,
      6 * (bez.p2[1] - 2 * bez.p1[1] + bez.p0[1]) * u1 + 6 * (bez.p3[1] - 2 * bez.p2[1] + bez.p1[1]) * u,
    ];
    const pt = bezPoint(bez, u);
    const dx = pt[0] - p[0], dy = pt[1] - p[1];
    const num = dx * q[0] + dy * q[1];
    const den = q[0] * q[0] + q[1] * q[1] + dx * q2[0] + dy * q2[1];
    if (Math.abs(den) < 1e-12) return u;
    return Math.max(0, Math.min(1, u - num / den));
  }

  function fitCubic(pts, tHat1, tHat2, error, out) {
    const n = pts.length;
    if (n < 2) return;
    if (n === 2) {
      const d = dist(pts[0], pts[1]) / 3;
      out.push({ p0: pts[0], p1: add(pts[0], mul(tHat1, d)), p2: add(pts[1], mul(tHat2, d)), p3: pts[1] });
      return;
    }
    let u = chordLengthParams(pts);
    let bez = generateBezier(pts, u, tHat1, tHat2);
    let { maxError, splitPoint } = computeMaxError(pts, bez, u);
    if (maxError < error) { out.push(bez); return; }
    if (maxError < error * error * 16) {
      const u2 = u.map((t, i) => newtonRaphson(bez, t, pts[i]));
      const bez2 = generateBezier(pts, u2, tHat1, tHat2);
      const r = computeMaxError(pts, bez2, u2);
      if (r.maxError < error) { out.push(bez2); return; }
      splitPoint = r.splitPoint;
    }
    splitPoint = Math.max(1, Math.min(n - 2, splitPoint));
    const center = norm(sub(pts[splitPoint - 1], pts[splitPoint + 1]));
    fitCubic(pts.slice(0, splitPoint + 1), tHat1, center, error, out);
    fitCubic(pts.slice(splitPoint), mul(center, -1), tHat2, error, out);
  }

  function angleAt(prev, cur, next) {
    const v1 = norm(sub(prev, cur)), v2 = norm(sub(next, cur));
    return Math.acos(Math.max(-1, Math.min(1, dot(v1, v2))));
  }

  /** Fit a closed contour (dense point loop) into a closed subpath. */
  function fitLoop(points, error, cornerDeg, minSegLen) {
    // remove duplicates
    const pts = [];
    for (const p of points) {
      if (pts.length === 0 || dist(pts[pts.length - 1], p) > minSegLen) pts.push(p);
    }
    if (pts.length > 1 && dist(pts[0], pts[pts.length - 1]) < minSegLen) pts.pop();
    if (pts.length < 3) return null;

    const n = pts.length;
    const cornerCos = Math.cos(cornerDeg * Math.PI / 180);
    const corners = [];
    for (let i = 0; i < n; i++) {
      const prev = pts[(i - 1 + n) % n], cur = pts[i], next = pts[(i + 1) % n];
      const a = angleAt(prev, cur, next);
      if (a > (Math.PI - Math.acos(cornerCos)) || Math.cos(a) < cornerCos) corners.push(i);
    }
    // build runs
    const breaks = corners.length ? corners : [0];
    const sp = { start: null, closed: true, segs: [] };
    const beziers = [];
    for (let bi = 0; bi < breaks.length; bi++) {
      const s = breaks[bi];
      const e = breaks[(bi + 1) % breaks.length];
      const run = [];
      let i = s;
      run.push(pts[i]);
      while (i !== e) { i = (i + 1) % n; run.push(pts[i]); if (run.length > n + 1) break; }
      if (run.length < 2) continue;
      const tHat1 = norm(sub(run[1], run[0]));
      const tHat2 = norm(sub(run[run.length - 2], run[run.length - 1]));
      const local = [];
      fitCubic(run, tHat1, tHat2, error, local);
      for (const b of local) beziers.push(b);
    }
    if (beziers.length === 0) return null;
    sp.start = beziers[0].p0;
    for (const b of beziers) {
      // skip degenerate overlap
      if (dist(b.p0, b.p3) < 1e-6 && dist(b.p1, b.p0) < 1e-6 && dist(b.p2, b.p3) < 1e-6) continue;
      const straight = dist(b.p1, b.p0) < 1e-3 && dist(b.p2, b.p3) < 1e-3;
      if (straight) sp.segs.push({ t: 'L', p: b.p3 });
      else sp.segs.push({ t: 'C', c1: b.p1, c2: b.p2, p: b.p3 });
    }
    if (sp.segs.length === 0) return null;
    return sp;
  }

  // ---- gradient detection (best effort) ------------------------------------
  function sampleComponentPixels(labelMap, L, w, h, outer, bbox, limit) {
    const pixels = [];
    const x0 = Math.max(0, Math.floor(bbox.x)), x1 = Math.min(w - 1, Math.ceil(bbox.x + bbox.w));
    const y0 = Math.max(0, Math.floor(bbox.y)), y1 = Math.min(h - 1, Math.ceil(bbox.y + bbox.h));
    const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / limit)));
    for (let y = y0; y <= y1; y += step) {
      for (let x = x0; x <= x1; x += step) {
        if (labelMap[y * w + x] !== L) continue;
        pixels.push([x + 0.5, y + 0.5]);
        if (pixels.length >= limit) return pixels;
      }
    }
    return pixels;
  }

  function fitGradient(rgb, pixels, bbox) {
    // rgb getter: (x,y) -> [r,g,b]; bbox in image pixels.
    if (pixels.length < 24) return null;
    const bw = Math.max(1e-6, bbox.w), bh = Math.max(1e-6, bbox.h), bmax = Math.max(bw, bh);
    let cx = 0, cy = 0;
    for (const p of pixels) { cx += p[0]; cy += p[1]; }
    cx /= pixels.length; cy /= pixels.length;
    // PCA principal axis
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of pixels) { const dx = p[0] - cx, dy = p[1] - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const axis = [Math.cos(theta), Math.sin(theta)];

    const linRes = fitAxis(pixels, axis, [cx, cy], rgb, 8);
    const radialRes = fitAxis(pixels, null, [cx, cy], rgb, 8);
    const useRadial = radialRes && (!linRes || radialRes.res < linRes.res * 0.8);
    const chosen = useRadial ? radialRes : linRes;
    if (!chosen || chosen.res > 26 || chosen.range < 14) return null; // not a confident gradient
    const stops = chosen.stops;
    const nx = (x) => (x - bbox.x) / bw;
    const ny = (y) => (y - bbox.y) / bh;
    if (useRadial) {
      let rMax = 0;
      for (const p of pixels) { const r = Math.hypot(p[0] - cx, p[1] - cy); if (r > rMax) rMax = r; }
      const x1 = nx(cx), y1 = ny(cy);
      return { type: 'radial', stops, x1, y1, x2: x1 + (rMax || 1) / bmax, y2: y1 };
    }
    // projections relative to the centroid along the principal axis
    let pMin = Infinity, pMax = -Infinity;
    for (const p of pixels) {
      const d = (p[0] - cx) * axis[0] + (p[1] - cy) * axis[1];
      if (d < pMin) pMin = d;
      if (d > pMax) pMax = d;
    }
    const s0 = [cx + axis[0] * pMin, cy + axis[1] * pMin];
    const s1 = [cx + axis[0] * pMax, cy + axis[1] * pMax];
    return { type: 'linear', stops, x1: nx(s0[0]), y1: ny(s0[1]), x2: nx(s1[0]), y2: ny(s1[1]) };
  }

  function fitAxis(pixels, axis, center, rgb, bins) {
    const vals = [];
    for (const p of pixels) {
      const d = axis ? (p[0] - center[0]) * axis[0] + (p[1] - center[1]) * axis[1]
        : Math.hypot(p[0] - center[0], p[1] - center[1]);
      vals.push(d);
    }
    const lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi - lo < 1e-6) return null;
    const sums = Array.from({ length: bins }, () => [0, 0, 0, 0]);
    for (let i = 0; i < pixels.length; i++) {
      const b = Math.min(bins - 1, Math.floor((vals[i] - lo) / (hi - lo) * bins));
      const c = rgb(pixels[i][0], pixels[i][1]);
      sums[b][0] += c[0]; sums[b][1] += c[1]; sums[b][2] += c[2]; sums[b][3] += 1;
    }
    const stops = [];
    let res = 0, count = 0;
    let minL = Infinity, maxL = -Infinity;
    for (let b = 0; b < bins; b++) {
      if (sums[b][3] === 0) continue;
      const r = sums[b][0] / sums[b][3], g = sums[b][1] / sums[b][3], bl = sums[b][2] / sums[b][3];
      const off = (b + 0.5) / bins;
      stops.push({ offset: off, color: hexOf(r, g, bl), opacity: 1 });
      const lum = 0.299 * r + 0.587 * g + 0.114 * bl;
      minL = Math.min(minL, lum); maxL = Math.max(maxL, lum);
    }
    if (stops.length < 2) return null;
    // residual around a linear fit of each channel
    for (let ch = 0; ch < 3; ch++) {
      const xs = stops.map((s, i) => s.offset), ys = stops.map((s) => {
        const hx = s.color.slice(1); return ch === 0 ? parseInt(hx.slice(0, 2), 16) : ch === 1 ? parseInt(hx.slice(2, 4), 16) : parseInt(hx.slice(4, 6), 16);
      });
      const n = xs.length;
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; }
      const den = n * sxx - sx * sx;
      const m = den ? (n * sxy - sx * sy) / den : 0, b0 = (sy - m * sx) / n;
      for (let i = 0; i < n; i++) { res += Math.abs(ys[i] - (m * xs[i] + b0)); count++; }
    }
    res = count ? res / count : 0;
    return { res, range: maxL - minL, stops };
  }

  // ---- main trace -----------------------------------------------------------
  function trace(img, options, onProgress) {
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const opt = Object.assign({
      colors: 12,
      detail: 0.9,          // RDP tolerance (px)
      curveError: 1.4,      // bezier fit tolerance (px)
      cornerAngle: 62,      // degrees -> corner threshold
      alphaThreshold: 16,
      minArea: 6,           // px^2 noise floor
      maxDim: 1400,
      gradients: true,
      smooth: true,
    }, options || {});
    const report = (f, s) => { if (onProgress) onProgress(Math.max(0, Math.min(1, f)), s); };

    const W = img.width, H = img.height;
    report(0.02, 'prepare');
    const ds = downscale(img.data, W, H, opt.maxDim);
    const w = ds.w, h = ds.h, scale = ds.scale;
    const data = ds.data;

    // build pixel + lab arrays
    report(0.08, 'analyze');
    const nPix = w * h;
    const lab = new Float32Array(nPix * 3);
    const opaque = new Uint8Array(nPix);
    let transparentCount = 0;
    for (let i = 0; i < nPix; i++) {
      const o = i * 4;
      const a = data[o + 3];
      if (a < opt.alphaThreshold) { transparentCount++; opaque[i] = 0; lab[i * 3] = -9999; continue; }
      opaque[i] = 1;
      const L = rgbToLab(data[o], data[o + 1], data[o + 2]);
      lab[i * 3] = L[0]; lab[i * 3 + 1] = L[1]; lab[i * 3 + 2] = L[2];
    }

    // sample for k-means
    const k = Math.max(2, Math.min(32, opt.colors | 0));
    const samples = [];
    const targetSamples = Math.min(nPix, 24000);
    const stride = Math.max(1, Math.floor(nPix / targetSamples));
    for (let i = 0; i < nPix; i += stride) {
      if (!opaque[i]) continue;
      samples.push(lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]);
    }
    const sampleArr = new Float32Array(samples);
    let cents = kmeansLab(sampleArr, k, 12);
    if (cents.length === 0) cents = [[100, 0, 0]];

    report(0.2, 'segment');
    const labelMap = new Int16Array(nPix).fill(-1);
    const counts = new Int32Array(cents.length);
    for (let i = 0; i < nPix; i++) {
      if (!opaque[i]) continue;
      const L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
      let best = 0, bestD = Infinity;
      for (let c = 0; c < cents.length; c++) {
        const dl = L - cents[c][0], da = A - cents[c][1], db = B - cents[c][2];
        const d = dl * dl + da * da + db * db;
        if (d < bestD) { bestD = d; best = c; }
      }
      labelMap[i] = best;
      counts[best]++;
    }

    // palette colors (Lab -> RGB)
    const paletteRgb = cents.map((c) => {
      // Lab -> XYZ -> sRGB
      const fy = (c[0] + 16) / 116, fx = fy + c[1] / 500, fz = fy - c[2] / 200;
      const f = (t) => { const t3 = t * t * t; return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787; };
      const X = 0.95047 * f(fx), Y = 1.0 * f(fy), Z = 1.08883 * f(fz);
      const R = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
      const G = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
      const Bb = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
      return [linearToSrgb(R), linearToSrgb(G), linearToSrgb(Bb)];
    });
    const rgbAt = (x, y) => {
      const xi = Math.max(0, Math.min(w - 1, Math.round(x - 0.5)));
      const yi = Math.max(0, Math.min(h - 1, Math.round(y - 0.5)));
      const o = (yi * w + xi) * 4;
      return [data[o], data[o + 1], data[o + 2]];
    };

    // trace loops per palette cluster
    report(0.3, 'contour');
    const minLoopArea = Math.max(2, opt.minArea) / (scale * scale);
    const objects = [];
    let objIndex = 0;
    const activeLabels = [];
    for (let c = 0; c < cents.length; c++) if (counts[c] > 0) activeLabels.push(c);

    for (let li = 0; li < activeLabels.length; li++) {
      const L = activeLabels[li];
      const field = new Float32Array(nPix);
      for (let i = 0; i < nPix; i++) field[i] = labelMap[i] === L ? 1 : 0;
      const smoothed = opt.smooth ? blurField(field, w, h) : field;
      const loops = marchingSquares(smoothed, w, h, 0.5);
      if (loops.length === 0) continue;

      // group loops into components (outer + holes) via containment
      const infos = loops.map((pts) => {
        const a = signedArea(pts);
        return { pts, area: Math.abs(a), sign: Math.sign(a) || 1 };
      }).filter((inf) => inf.area > minLoopArea);
      infos.sort((a, b) => b.area - a.area);
      const parent = new Array(infos.length).fill(-1);
      for (let i = 0; i < infos.length; i++) {
        for (let j = i - 1; j >= 0; j--) {
          // check if info[i] is inside info[j]
          const pj = infos[j].pts;
          const pi = infos[i].pts;
          let inside = 0, tested = 0;
          const stepT = Math.max(1, Math.floor(pi.length / 8));
          for (let t = 0; t < pi.length; t += stepT) {
            if (pointInPoly(pi[t], pj)) inside++;
            tested++;
            if (tested >= 8) break;
          }
          if (inside > tested / 2) { parent[i] = j; break; }
        }
      }
      const depth = new Array(infos.length).fill(0);
      for (let i = 0; i < infos.length; i++) {
        let d = 0, p = parent[i];
        while (p >= 0) { d++; p = parent[p]; }
        depth[i] = d;
      }
      // even depth = component root
      for (let i = 0; i < infos.length; i++) {
        if (depth[i] % 2 !== 0) continue;
        const holes = [];
        for (let j = 0; j < infos.length; j++) if (parent[j] === i && depth[j] === depth[i] + 1) holes.push(infos[j]);
        const outer = infos[i];
        // subpaths
        const subOuter = fitLoop(outer.pts, opt.curveError, opt.cornerAngle, Math.max(0.4, opt.detail * 0.5));
        if (!subOuter) continue;
        const subpaths = [subOuter];
        for (const hh of holes) {
          const sh = fitLoop(hh.pts, opt.curveError, opt.cornerAngle, Math.max(0.4, opt.detail * 0.5));
          if (sh) subpaths.push(sh);
        }
        // bbox
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const sp of subpaths) {
          const pts = [sp.start, ...sp.segs.map((s) => s.p)];
          for (const p of pts) { if (p[0] < minX) minX = p[0]; if (p[1] < minY) minY = p[1]; if (p[0] > maxX) maxX = p[0]; if (p[1] > maxY) maxY = p[1]; }
        }
        // color / gradient
        let fill;
        let centroidRgb = paletteRgb[L];
        if (opt.gradients) {
          const bbox = { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
          const pix = sampleComponentPixels(labelMap, L, w, h, outer.pts, bbox, 900);
          const grad = fitGradient(rgbAt, pix, bbox);
          if (grad) fill = { type: grad.type, stops: grad.stops, x1: grad.x1, y1: grad.y1, x2: grad.x2, y2: grad.y2 };
        }
        if (!fill) fill = { type: 'solid', color: hexOf(centroidRgb[0], centroidRgb[1], centroidRgb[2]), opacity: 1 };

        objects.push({
          id: 'obj_' + (objIndex + 1),
          name: 'Region ' + (objIndex + 1),
          z: objIndex,
          visible: true,
          fill,
          opacity: 1,
          paths: subpaths,
          bbox: { x: minX * (1 / scale), y: minY * (1 / scale), w: (maxX - minX) * (1 / scale), h: (maxY - minY) * (1 / scale) },
          meta: { engine: 'hzztrace-v1', area: ((maxX - minX) * (maxY - minY)) / (scale * scale), areaPx: outer.area, category: null, _scale: scale },
        });
        objIndex++;
      }
      report(0.3 + 0.55 * ((li + 1) / activeLabels.length), 'contour');
    }

    // scale coordinates back to source resolution
    report(0.9, 'refine');
    const inv = 1 / scale;
    for (const obj of objects) {
      for (const sp of obj.paths) {
        sp.start = [sp.start[0] * inv, sp.start[1] * inv];
        for (const s of sp.segs) {
          s.p = [s.p[0] * inv, s.p[1] * inv];
          if (s.t === 'C') { s.c1 = [s.c1[0] * inv, s.c1[1] * inv]; s.c2 = [s.c2[0] * inv, s.c2[1] * inv]; }
        }
      }
    }

    // order: largest first (background plate at bottom)
    objects.sort((a, b) => b.meta.area - a.meta.area);
    objects.forEach((o, i) => { o.z = i; if (o.name.startsWith('Region')) o.name = 'Region ' + (i + 1); });

    const transparentFrac = transparentCount / nPix;
    const background = transparentFrac < 0.02 ? '#ffffff' : null;

    report(1, 'done');
    const ms = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
    let nodes = 0;
    for (const o of objects) for (const sp of o.paths) { nodes += 1; nodes += sp.segs.length; }
    return {
      format: 'studio-trace-vector',
      version: 1,
      width: W, height: H,
      background,
      objects,
      stats: { engine: 'hzztrace-v1', engineName: 'HzzTrace v1', ms: Math.round(ms), objects: objects.length, nodes },
    };
  }

  return {
    id: 'hzztrace-v1',
    name: 'HzzTrace v1',
    version: VERSION,
    description: 'Adaptive color-segmentation tracer with marching-squares contours, cubic Bézier fitting, shape/corner preservation, subpixel refinement and gradient detection.',
    capabilities: ['solid-color', 'linear-gradient', 'radial-gradient', 'multi-color', 'transparency', 'text', 'holes', 'corners'],
    defaults: {
      colors: 12,
      detail: 0.9,
      curveError: 1.4,
      cornerAngle: 62,
      alphaThreshold: 16,
      minArea: 6,
      maxDim: 1400,
      gradients: true,
      smooth: true,
    },
    trace,
  };
})();

export default HzzTraceV1;

// self-register (main thread convenience; ignored inside workers)
if (typeof globalThis !== 'undefined') {
  globalThis.StudioTraceEngines = globalThis.StudioTraceEngines || {};
  globalThis.StudioTraceEngines['hzztrace-v1'] = HzzTraceV1;
}
