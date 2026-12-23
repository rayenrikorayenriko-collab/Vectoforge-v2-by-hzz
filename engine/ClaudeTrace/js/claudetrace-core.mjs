/*!
 * RAYENRIKO RulsEngine v1.0 — raster ke SVG, tanpa dependensi.
 *
 * Browser : const hasil = await RulsEngine.traceFile(file);
 *           const terbaik = await RulsEngine.traceBest(imageData);
 * Node    : const { trace } = require('./claudetrace.js');
 *           trace({ width, height, data /* RGBA *\/ });
 * Hasil   : { svg, width, height, parts, mode }
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RulsEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    cornerAngle: 34,     // derajat; di atas ini dan terkonsentrasi = sudut tajam
    tolerance: 0.6,      // error maksimum kurva Bezier (px)
    lineTolerance: 0.45, // error maksimum garis lurus (px)
    detail: 0.35,        // penajaman celah sempit / garis tipis (mode 2 warna)
    colorStep: 7,        // beda warna antar-piksel yang masih dianggap satu gradient
    bgTolerance: 4,
    minArea: 1.5,        // bintik lebih kecil dari ini dibuang
    maxStops: 16
  };

  /* ---------- util ---------- */
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const num = v => String(Math.round(v * 100) / 100);
  const hex = c => '#' + c.map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, s) => [a[0] * s, a[1] * s];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const len = a => Math.hypot(a[0], a[1]);
  const unit = a => { const l = len(a) || 1; return [a[0] / l, a[1] / l]; };
  const cdist = (d, i, c) => Math.max(Math.abs(d[i] - c[0]), Math.abs(d[i + 1] - c[1]), Math.abs(d[i + 2] - c[2]));

  /* ---------- analisis gambar ---------- */
  function flatten(img) {               // alpha -> komposit putih, simpan mask transparan
    const n = img.width * img.height, d = new Float32Array(n * 3), clear = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const a = img.data[i * 4 + 3] / 255;
      for (let k = 0; k < 3; k++) d[i * 3 + k] = img.data[i * 4 + k] * a + 255 * (1 - a);
      clear[i] = a < 0.02 ? 1 : 0;
    }
    return { W: img.width, H: img.height, d, clear };
  }

  function borderColor(im) {
    const { W, H, d, clear } = im, idx = [];
    for (let x = 0; x < W; x++) idx.push(x, (H - 1) * W + x);
    for (let y = 1; y < H - 1; y++) idx.push(y * W, y * W + W - 1);
    if (idx.filter(i => clear[i]).length > idx.length * 0.5) return { transparent: true };
    const bins = new Map();
    for (const i of idx) {
      const key = (d[i * 3] >> 3) * 1024 + (d[i * 3 + 1] >> 3) * 32 + (d[i * 3 + 2] >> 3);
      if (!bins.has(key)) bins.set(key, []);
      bins.get(key).push(i);
    }
    const best = [...bins.values()].sort((a, b) => b.length - a.length)[0];
    const color = [0, 1, 2].map(k => best.reduce((s, i) => s + d[i * 3 + k], 0) / best.length);
    const share = idx.filter(i => cdist(d, i * 3, color) <= 10).length / idx.length;
    return share > 0.4 ? { color } : {};
  }

  /* Deteksi gambar 2 warna (logo, line art). Gradient TIDAK lolos: punya midtone datar. */
  function twoTone(im, bg) {
    if (!bg) return null;
    const { W, H, d } = im, n = W * H, dist = new Float32Array(n), hist = new Uint32Array(442);
    let fgCount = 0;
    for (let i = 0; i < n; i++) {
      dist[i] = Math.hypot(d[i * 3] - bg[0], d[i * 3 + 1] - bg[1], d[i * 3 + 2] - bg[2]);
      if (dist[i] > 30) { hist[dist[i] | 0]++; fgCount++; }
    }
    if (!fgCount) return null;
    let cut = 441, acc = 0;
    while (cut > 30 && acc < fgCount * 0.25) acc += hist[cut--];
    const fg = [0, 0, 0]; let m = 0;
    for (let i = 0; i < n; i++) if (dist[i] >= cut) { for (let k = 0; k < 3; k++) fg[k] += d[i * 3 + k]; m++; }
    for (let k = 0; k < 3; k++) fg[k] /= m;
    const v = fg.map((c, k) => c - bg[k]), vv = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
    if (vv < 1600) return null;
    const t = new Float32Array(n); let off = 0, flatMid = 0;
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (let k = 0; k < 3; k++) p += (d[i * 3 + k] - bg[k]) * v[k];
      p /= vv;
      let e = 0;
      for (let k = 0; k < 3; k++) e += (d[i * 3 + k] - bg[k] - p * v[k]) ** 2;
      if (e > 1600) off++;
      t[i] = clamp(p, 0, 1);
    }
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (t[i] < 0.2 || t[i] > 0.8) continue;
      const a = t[i - 1], b = t[i + 1], c = t[i - W], e = t[i + W];
      if (Math.max(a, b, c, e) - Math.min(a, b, c, e) < 0.12) flatMid++;
    }
    return off < n * 0.02 && flatMid < n * 0.02 ? { t, fg } : null;
  }

  /* ---------- kontur sub-piksel (marching squares) ---------- */
  function contours(F, w, h, ox, oy) {   // F sudah berbingkai 0 selebar 1 piksel
    const next = new Map(), pos = new Map();
    const T = 0, R = 1, B = 2, L = 3;
    const table = { 1: [[L, B]], 2: [[B, R]], 3: [[L, R]], 4: [[R, T]], 6: [[B, T]], 7: [[L, T]], 8: [[T, L]], 9: [[T, B]], 11: [[T, R]], 12: [[R, L]], 13: [[R, B]], 14: [[B, L]] };
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
      const i = y * w + x, a = F[i], b = F[i + 1], c = F[i + w + 1], e = F[i + w];
      const code = (a >= 0.5 ? 8 : 0) | (b >= 0.5 ? 4 : 0) | (c >= 0.5 ? 2 : 0) | (e >= 0.5 ? 1 : 0);
      if (!code || code === 15) continue;
      const mid = (a + b + c + e) / 4 >= 0.5;
      const segs = code === 5 ? (mid ? [[L, T], [R, B]] : [[L, B], [R, T]])
        : code === 10 ? (mid ? [[T, R], [B, L]] : [[T, L], [B, R]]) : table[code];
      const edge = s => {
        const id = s === T ? i * 2 : s === B ? (i + w) * 2 : s === L ? i * 2 + 1 : (i + 1) * 2 + 1;
        if (!pos.has(id)) {
          const p0 = id >> 1, vert = id & 1, v0 = F[p0], v1 = F[p0 + (vert ? w : 1)];
          const f = (0.5 - v0) / (v1 - v0), px = p0 % w, py = (p0 / w) | 0;
          pos.set(id, [ox + px - 0.5 + (vert ? 0 : f), oy + py - 0.5 + (vert ? f : 0)]);
        }
        return id;
      };
      for (const [s, t] of segs) next.set(edge(s), edge(t));
    }
    const loops = [];
    for (const start of next.keys()) {
      let k = start; const loop = [];
      while (next.has(k)) { loop.push(pos.get(k)); const q = next.get(k); next.delete(k); k = q; }
      if (loop.length > 2) loops.push(loop);
    }
    return loops;
  }

  /* ---------- sudut tajam ---------- */
  function walk(P, i, dir, L, stop) {     // indeks sejauh L px searah dir
    const n = P.length; let j = i, s = 0;
    for (let k = 0; k < n / 3 && s < L; k++) {
      const q = (j + dir + n) % n;
      s += len(sub(P[q], P[j])); j = q;
      if (stop && stop.has(j)) break;
    }
    return j;
  }
  function turn(P, i, L) {
    const a = unit(sub(P[i], P[walk(P, i, -1, L)])), b = unit(sub(P[walk(P, i, 1, L)], P[i]));
    return Math.acos(clamp(dot(a, b), -1, 1)) * 180 / Math.PI;
  }
  function fitLine(pts) {
    const c = mul(pts.reduce(add, [0, 0]), 1 / pts.length);
    let xx = 0, xy = 0, yy = 0;
    for (const p of pts) { const [x, y] = sub(p, c); xx += x * x; xy += x * y; yy += y * y; }
    const a = 0.5 * Math.atan2(2 * xy, xx - yy);
    return { c, v: [Math.cos(a), Math.sin(a)] };
  }
  function findCorners(P, o) {
    const cand = [];
    for (let i = 0; i < P.length; i++) {
      const a = turn(P, i, 3.5);
      if (a > o.cornerAngle && a > 0.7 * turn(P, i, 8)) cand.push([a, i]);
    }
    cand.sort((a, b) => b[0] - a[0]);
    const chosen = [];
    for (const [, i] of cand) if (chosen.every(j => len(sub(P[i], P[j])) > 3)) chosen.push(i);
    return chosen.sort((a, b) => a - b);
  }
  /* Pulihkan ujung lancip: perpotongan dua garis sisi, bukan titik yang terpangkas. */
  function sharpen(P, corners) {
    const set = new Set(corners), drop = new Set(), moved = new Map();
    for (const i of corners) {
      const side = dir => {
        const pts = []; let j = walk(P, i, dir, 1.2, set), s = 0;
        while (s < 6 && !set.has(j)) {
          pts.push(P[j]);
          const q = (j + dir + P.length) % P.length; s += len(sub(P[q], P[j])); j = q;
        }
        return pts;
      };
      const A = side(-1), B = side(1);
      if (A.length < 3 || B.length < 3) continue;
      const a = fitLine(A), b = fitLine(B), den = a.v[0] * b.v[1] - a.v[1] * b.v[0];
      if (Math.abs(den) < 0.2) continue;
      const d = sub(b.c, a.c), x = add(a.c, mul(a.v, (d[0] * b.v[1] - d[1] * b.v[0]) / den));
      if (len(sub(x, P[i])) > 2.5) continue;
      moved.set(i, x);
      for (const dir of [-1, 1]) {
        let j = i;
        for (let k = 0; k < 3; k++) {
          j = (j + dir + P.length) % P.length;
          if (set.has(j) || len(sub(P[j], P[i])) > 1.2) break;
          drop.add(j);
        }
      }
    }
    const out = [], idx = [];
    P.forEach((p, i) => {
      if (drop.has(i)) return;
      if (set.has(i)) idx.push(out.length);
      out.push(moved.get(i) || p);
    });
    return { P: out, corners: idx };
  }

  /* ---------- fitting garis + Bezier (Schneider) ---------- */
  const bez = (c, t) => {
    const u = 1 - t, a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t;
    return [a * c[0][0] + b * c[1][0] + d * c[2][0] + e * c[3][0], a * c[0][1] + b * c[1][1] + d * c[2][1] + e * c[3][1]];
  };
  function fitCubic(p, t1, t2, tol, out, depth) {
    const a = p[0], z = p[p.length - 1], chord = len(sub(z, a));
    if (p.length < 4) { out.push(['C', add(a, mul(t1, chord / 3)), add(z, mul(t2, chord / 3)), z]); return; }
    let u = [0];
    for (let i = 1; i < p.length; i++) u.push(u[i - 1] + len(sub(p[i], p[i - 1])));
    u = u.map(v => v / u[u.length - 1]);
    let c, worst = 0, split = p.length >> 1;
    for (let it = 0; it < 5; it++) {
      let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
      for (let i = 0; i < p.length; i++) {
        const t = u[i], s = 1 - t, A = mul(t1, 3 * s * s * t), B = mul(t2, 3 * s * t * t);
        const r = sub(p[i], bez([a, a, z, z], t));
        c00 += dot(A, A); c01 += dot(A, B); c11 += dot(B, B); x0 += dot(A, r); x1 += dot(B, r);
      }
      const det = c00 * c11 - c01 * c01;
      let l = det ? (x0 * c11 - x1 * c01) / det : 0, r = det ? (c00 * x1 - c01 * x0) / det : 0;
      if (l < chord * 0.01 || r < chord * 0.01 || l > chord * 1.5 || r > chord * 1.5) l = r = chord / 3;
      c = [a, add(a, mul(t1, l)), add(z, mul(t2, r)), z];
      worst = 0;
      for (let i = 1; i < p.length - 1; i++) {
        const q = sub(bez(c, u[i]), p[i]), e = len(q);
        if (e > worst) { worst = e; split = i; }
        const t = u[i], s = 1 - t;                       // reparametrisasi Newton
        const d1 = [0, 1].map(k => 3 * (s * s * (c[1][k] - c[0][k]) + 2 * s * t * (c[2][k] - c[1][k]) + t * t * (c[3][k] - c[2][k])));
        const d2 = [0, 1].map(k => 6 * (s * (c[2][k] - 2 * c[1][k] + c[0][k]) + t * (c[3][k] - 2 * c[2][k] + c[1][k])));
        const den = dot(d1, d1) + dot(q, d2);
        if (den) u[i] = clamp(t - dot(q, d1) / den, 0, 1);
      }
      if (worst <= tol) break;
    }
    if (worst <= tol || depth > 14) { out.push(['C', c[1], c[2], z]); return; }
    const mid = unit(sub(p[Math.max(0, split - 2)], p[Math.min(p.length - 1, split + 2)]));
    fitCubic(p.slice(0, split + 1), t1, mid, tol, out, depth + 1);
    fitCubic(p.slice(split), mul(mid, -1), t2, tol, out, depth + 1);
  }
  function isStraight(p, i, j, tol) {
    const v = unit(sub(p[j], p[i])); let sum = 0;
    for (let k = i + 1; k < j; k++) {
      const q = sub(p[k], p[i]), e = v[0] * q[1] - v[1] * q[0];
      if (Math.abs(e) > tol) return false;
      sum += e;
    }
    return j - i < 2 || Math.abs(sum / (j - i - 1)) < tol * 0.4; // tolak busur landai
  }
  /* Satu segmen antar-sudut: bagian lurus tetap lurus, sisanya kurva. */
  function fitSegment(p, t1, t2, o, out) {
    if (isStraight(p, 0, p.length - 1, o.lineTolerance * 1.4)) { out.push(['L', p[p.length - 1]]); return; }
    const runs = [];
    for (let i = 0; i < p.length - 1;) {
      let lo = i + 1, step = 8;
      while (lo + step < p.length && isStraight(p, i, lo + step, o.lineTolerance)) { lo += step; step *= 2; }
      for (step >>= 1; step; step >>= 1) if (lo + step < p.length && isStraight(p, i, lo + step, o.lineTolerance)) lo += step;
      if (len(sub(p[lo], p[i])) >= 28) { runs.push([i, lo]); i = lo; } else i += 3;
    }
    let at = 0, tan = t1;
    for (const [i, j] of runs) {
      const v = unit(sub(p[j], p[i]));
      if (i > at) fitCubic(p.slice(at, i + 1), tan, mul(v, -1), o.tolerance, out, 0);
      out.push(['L', p[j]]); at = j; tan = v;
    }
    if (at < p.length - 1) fitCubic(p.slice(at), tan, t2, o.tolerance, out, 0);
  }
  function smooth(p) {
    return p.map((q, i) => (i === 0 || i === p.length - 1) ? q
      : [(p[i - 1][0] + 2 * q[0] + p[i + 1][0]) / 4, (p[i - 1][1] + 2 * q[1] + p[i + 1][1]) / 4]);
  }
  function loopPath(loop, o) {
    let { P, corners } = sharpen(loop, findCorners(loop, o));
    const n = P.length, hard = new Set(corners);
    let cuts = corners.slice();
    if (cuts.length === 0) cuts = [0, n >> 1];
    else if (cuts.length === 1) cuts.push((cuts[0] + (n >> 1)) % n);
    cuts.sort((a, b) => a - b);
    const tangent = i => unit(sub(P[(i + 2) % n], P[(i - 2 + n) % n]));
    const cmds = [];
    for (let k = 0; k < cuts.length; k++) {
      const a = cuts[k], b = cuts[(k + 1) % cuts.length], seg = [];
      for (let i = a; ; i = (i + 1) % n) { seg.push(P[i]); if (i === b && seg.length > 1) break; }
      const s = smooth(smooth(seg)), m = Math.min(3, s.length - 1);
      const t1 = hard.has(a) ? unit(sub(s[m], s[0])) : tangent(a);
      const t2 = hard.has(b) ? unit(sub(s[s.length - 1 - m], s[s.length - 1])) : mul(tangent(b), -1);
      fitSegment(s, t1, t2, o, cmds);
    }
    const pt = q => num(q[0]) + ' ' + num(q[1]);
    return 'M' + pt(P[cuts[0]]) + cmds.map(c => c[0] + c.slice(1).map(pt).join(' ')).join('') + 'Z';
  }

  /* Kelompokkan kontur luar + lubang aslinya menjadi part independen. */
  function toParts(loops, o) {
    const area = l => l.reduce((s, p, i) => { const q = l[(i + 1) % l.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
    const items = loops.map(l => ({ l, a: area(l) })).filter(x => Math.abs(x.a) >= o.minArea);
    if (!items.length) return [];
    const sign = Math.sign(items.reduce((m, x) => (Math.abs(x.a) > Math.abs(m.a) ? x : m)).a);
    const outers = items.filter(x => Math.sign(x.a) === sign).sort((a, b) => Math.abs(a.a) - Math.abs(b.a));
    for (const x of outers) {
      x.holes = [];
      const xs = x.l.map(p => p[0]), ys = x.l.map(p => p[1]);
      x.box = [xs.reduce((a, b) => Math.min(a, b)), ys.reduce((a, b) => Math.min(a, b)), xs.reduce((a, b) => Math.max(a, b)), ys.reduce((a, b) => Math.max(a, b))];
    }
    const inside = (p, l) => {
      let c = false;
      for (let i = 0, j = l.length - 1; i < l.length; j = i++)
        if ((l[i][1] > p[1]) !== (l[j][1] > p[1]) && p[0] < (l[j][0] - l[i][0]) * (p[1] - l[i][1]) / (l[j][1] - l[i][1]) + l[i][0]) c = !c;
      return c;
    };
    for (const h of items.filter(x => Math.sign(x.a) !== sign)) {
      const p = h.l[0];
      const own = outers.find(x => p[0] >= x.box[0] && p[0] <= x.box[2] && p[1] >= x.box[1] && p[1] <= x.box[3] && inside(p, x.l));
      if (own) own.holes.push(h.l);
    }
    return outers.reverse().map(x => [x.l, ...x.holes].map(l => loopPath(l, o)).join(''));
  }

  /* ---------- segmentasi warna + gradient ---------- */
  function segment(im, bg, o, step) {
    const { W, H, d, clear } = im, n = W * H, lab = new Int32Array(n).fill(-1), q = new Int32Array(n);
    const each = (i, f) => { if (i % W) f(i - 1); if (i % W < W - 1) f(i + 1); if (i >= W) f(i - W); if (i < n - W) f(i + W); };
    const near = (i, j, t) => Math.abs(d[i * 3] - d[j * 3]) <= t && Math.abs(d[i * 3 + 1] - d[j * 3 + 1]) <= t && Math.abs(d[i * 3 + 2] - d[j * 3 + 2]) <= t;
    const BG = -2;
    let tail = 0;
    for (let i = 0; i < n; i++) if (clear[i]) lab[i] = BG;
    if (bg) {
      const isBg = i => lab[i] === -1 && cdist(d, i * 3, bg) <= o.bgTolerance;
      const push = i => { if (isBg(i)) { lab[i] = BG; q[tail++] = i; } };
      for (let x = 0; x < W; x++) { push(x); push(n - 1 - x); }
      for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
      for (let h = 0; h < tail; h++) each(q[h], push);
    }
    const regions = [], seen = new Uint8Array(n);
    for (let s = 0; s < n; s++) {
      if (seen[s] || lab[s] !== -1) continue;
      let h = 0, t = 0; q[t++] = s; seen[s] = 1;
      while (h < t) {
        const i = q[h++];
        each(i, j => { if (!seen[j] && lab[j] === -1 && near(i, j, step)) { seen[j] = 1; q[t++] = j; } });
      }
      const core = t >= 60 || (t >= 6 && q.subarray(0, t).some(i => {
        let same = 0;
        each(i, j => { if (seen[j] && near(i, j, step * 2)) same++; });
        return same === 4;
      }));                                               // serpihan anti-alias bukan objek
      if (core) { const px = Array.from(q.subarray(0, t)); for (const i of px) lab[i] = regions.length; regions.push(px); }
    }
    // piksel tepi/anti-alias diserap tetangga termirip: tidak ada piksel yang jadi lubang
    let pending = [];
    for (let i = 0; i < n; i++) if (lab[i] === -1) pending.push(i);
    while (pending.length) {
      const moves = [], rest = [];
      for (const i of pending) {
        let best = -1, bd = 1e9;
        each(i, j => {
          if (lab[j] === -1) return;
          const e = Math.abs(d[i * 3] - d[j * 3]) + Math.abs(d[i * 3 + 1] - d[j * 3 + 1]) + Math.abs(d[i * 3 + 2] - d[j * 3 + 2]);
          if (e < bd) { bd = e; best = j; }
        });
        if (best < 0) rest.push(i); else moves.push([i, lab[best]]);
      }
      if (!moves.length) { if (rest.length) { for (const i of rest) lab[i] = regions.length; regions.push(rest); } break; }
      for (const [i, l] of moves) { lab[i] = l; if (l >= 0) regions[l].push(i); }
      pending = rest;
    }
    // serpihan kecil yang warnanya menyatu dengan tetangga dilebur (ringing JPEG, sisa anti-alias)
    const order = regions.map((_, r) => r).sort((a, b) => regions[a].length - regions[b].length);
    for (const r of order) {
      const px = regions[r];
      if (!px.length || px.length > n * 0.01) continue;
      const sum = new Map();
      for (const i of px) each(i, j => {
        const l = lab[j];
        if (l === r) return;
        const s = sum.get(l) || [0, 0];
        s[0] += Math.abs(d[i * 3] - d[j * 3]) + Math.abs(d[i * 3 + 1] - d[j * 3 + 1]) + Math.abs(d[i * 3 + 2] - d[j * 3 + 2]); s[1]++;
        sum.set(l, s);
      });
      let to = null, bd = 36;
      for (const [l, s] of sum) if (s[0] / s[1] < bd) { bd = s[0] / s[1]; to = l; }
      if (to === null) continue;
      for (const i of px) { lab[i] = to; if (to >= 0) regions[to].push(i); }
      regions[r] = [];
    }
    const kept = regions.filter(px => px.length);
    kept.forEach((px, r) => { for (const i of px) lab[i] = r; });
    return { lab, regions: kept };
  }

  function fitGradient(im, px, o) {
    const { W, d } = im;
    let mx = 0, my = 0;
    for (const i of px) { mx += i % W; my += (i / W) | 0; }
    mx /= px.length; my /= px.length;
    const mean = [0, 0, 0], bx = [0, 0, 0], by = [0, 0, 0];
    let xx = 0, xy = 0, yy = 0;
    for (const i of px) for (let k = 0; k < 3; k++) mean[k] += d[i * 3 + k] / px.length;
    for (const i of px) {
      const x = (i % W) - mx, y = ((i / W) | 0) - my;
      xx += x * x; xy += x * y; yy += y * y;
      for (let k = 0; k < 3; k++) { bx[k] += x * (d[i * 3 + k] - mean[k]); by[k] += y * (d[i * 3 + k] - mean[k]); }
    }
    const sq = px.reduce((s, i) => s + (d[i * 3] - mean[0]) ** 2 + (d[i * 3 + 1] - mean[1]) ** 2 + (d[i * 3 + 2] - mean[2]) ** 2, 0);
    const flat = { type: 'flat', color: mean, rmse: Math.sqrt(sq / px.length / 3) };
    if (flat.rmse < 2.5 || px.length < 20) return flat;
    const det = xx * yy - xy * xy;
    if (!det) return flat;
    let gxx = 0, gxy = 0, gyy = 0;
    for (let k = 0; k < 3; k++) {
      const a = (bx[k] * yy - by[k] * xy) / det, b = (by[k] * xx - bx[k] * xy) / det;
      gxx += a * a; gxy += a * b; gyy += b * b;
    }
    const ang = 0.5 * Math.atan2(2 * gxy, gxx - gyy), vx = Math.cos(ang), vy = Math.sin(ang);
    const sample = px.length > 6000 ? px.filter((_, i) => i % Math.ceil(px.length / 6000) === 0) : px;
    const evaluate = (list, tf) => {
      const t = list.map(i => tf(i % W + 0.5, ((i / W) | 0) + 0.5));
      let lo = Infinity, hi = -Infinity;
      for (const v of t) { if (v < lo) lo = v; if (v > hi) hi = v; }
      const N = 48, bins = Array.from({ length: N }, () => [0, 0, 0, 0]);
      const bi = v => Math.min(N - 1, ((v - lo) / (hi - lo || 1) * N) | 0);
      list.forEach((i, j) => { const b = bins[bi(t[j])]; for (let k = 0; k < 3; k++) b[k] += d[i * 3 + k]; b[3]++; });
      let e = 0;
      list.forEach((i, j) => { const b = bins[bi(t[j])]; for (let k = 0; k < 3; k++) e += (d[i * 3 + k] - b[k] / b[3]) ** 2; });
      return { lo, hi, bins, rmse: Math.sqrt(e / list.length / 3) };
    };
    const linT = (x, y) => x * vx + y * vy;
    let type = 'linear', tf = linT, best = evaluate(sample, linT), centre = null;
    if (best.rmse > 3) {                                  // coba radial
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const i of sample) { const x = i % W, y = (i / W) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
      const small = sample.filter((_, i) => i % Math.ceil(sample.length / 1500) === 0);
      let c = [(x0 + x1) / 2, (y0 + y1) / 2], span = Math.max(x1 - x0, y1 - y0) / 2, score = Infinity, pick = c;
      for (let pass = 0; pass < 4; pass++, c = pick, span /= 3)
        for (let a = -3; a <= 3; a++) for (let b = -3; b <= 3; b++) {
          const cx = c[0] + a * span / 3, cy = c[1] + b * span / 3;
          const r = evaluate(small, (x, y) => Math.hypot(x - cx, y - cy)).rmse;
          if (r < score) { score = r; pick = [cx, cy]; }
        }
      const rt = (x, y) => Math.hypot(x - c[0], y - c[1]), rad = evaluate(sample, rt);
      if (rad.rmse < best.rmse * 0.8) { type = 'radial'; tf = rt; best = rad; centre = c.slice(); }
    }
    const full = evaluate(px, tf), lo = type === 'radial' ? 0 : full.lo, span = full.hi - lo || 1;
    const pts = [];
    full.bins.forEach((b, i) => {
      if (b[3]) pts.push({ o: (full.lo + (i + 0.5) / 48 * (full.hi - full.lo) - lo) / span, c: [b[0] / b[3], b[1] / b[3], b[2] / b[3]] });
    });
    if (pts.length < 2) return flat;
    // ekstrapolasi ujung supaya warna awal/akhir tidak pudar
    const ext = (p, q, at) => ({ o: at, c: p.c.map((v, k) => clamp(v + (v - q.c[k]) * (at - p.o) / (p.o - q.o || 1), 0, 255)) });
    pts.unshift(ext(pts[0], pts[1], type === 'radial' ? 0 : 0));
    pts.push(ext(pts[pts.length - 1], pts[pts.length - 2], 1));
    const keep = new Set([0, pts.length - 1]);
    while (keep.size < o.maxStops) {                      // pilih stop paling penting
      const k = [...keep].sort((a, b) => a - b);
      let worst = 1.5, at = -1;
      for (let s = 0; s < k.length - 1; s++) for (let i = k[s] + 1; i < k[s + 1]; i++) {
        const a = pts[k[s]], b = pts[k[s + 1]], f = (pts[i].o - a.o) / (b.o - a.o || 1);
        const e = Math.max(...[0, 1, 2].map(c => Math.abs(pts[i].c[c] - a.c[c] - f * (b.c[c] - a.c[c]))));
        if (e > worst) { worst = e; at = i; }
      }
      if (at < 0) break;
      keep.add(at);
    }
    const g = { type, rmse: best.rmse, stops: [...keep].sort((a, b) => a - b).map(i => pts[i]) };
    if (type === 'radial') { g.cx = centre[0] + 0; g.cy = centre[1] + 0; g.r = full.hi; }
    else {
      const base = mx * vx + my * vy, cx = mx + 0.5, cy = my + 0.5, off = base + 0.5 * (vx + vy);
      g.p = [cx + vx * (full.lo - off), cy + vy * (full.lo - off), cx + vx * (full.hi - off), cy + vy * (full.hi - off)];
    }
    return g;
  }

  /* Gradient multi-arah: pecah jadi gradient lokal. */
  function localize(im, seg, o) {
    const { regions, lab } = seg, { W } = im, paints = [];
    for (let r = 0; r < regions.length; r++) {
      const px = regions[r], depth = px.depth || 0;
      const g = fitGradient(im, px, o);
      if (g.rmse > 9 && px.length > 600 && depth < 3 && regions.length < 500) {
        let x0 = 1e9, x1 = 0, y0 = 1e9, y1 = 0;
        for (const i of px) { const x = i % W, y = (i / W) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
        const wide = x1 - x0 > y1 - y0, mid = wide ? (x0 + x1) / 2 : (y0 + y1) / 2;
        const A = [], B = [];
        for (const i of px) ((wide ? i % W : (i / W) | 0) <= mid ? A : B).push(i);
        if (A.length && B.length) {
          A.depth = B.depth = depth + 1;
          for (const i of B) lab[i] = regions.length;
          regions[r] = A; regions.push(B); r--; continue;
        }
      }
      paints[r] = g;
    }
    return paints;
  }

  function regionField(im, seg, r, rank, bg) {
    const { W, H, d } = im, { lab, regions } = seg, px = regions[r];
    let x0 = W, x1 = 0, y0 = H, y1 = 0;
    for (const i of px) { const x = i % W, y = (i / W) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(W - 1, x1 + 1); y1 = Math.min(H - 1, y1 + 1);
    const w = x1 - x0 + 3, h = y1 - y0 + 3, F = new Float32Array(w * h);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * W + x, mine = lab[i] === r;
      let v = mine ? 1 : 0, other = -1, ox = 0, oy = 0;
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
        const l = lab[Y * W + X];
        if (mine ? l !== r : l === r) { other = Y * W + X; ox = dx; oy = dy; break; }
      }
      if (other >= 0) {
        if (!mine && lab[i] >= 0 && rank[lab[i]] > rank[r]) v = 1;        // underlap: anti-celah
        else {                                                             // cakupan sub-piksel
          const a = clamp(y - 2 * oy, 0, H - 1) * W + clamp(x - 2 * ox, 0, W - 1);
          const b = clamp(y + 2 * oy, 0, H - 1) * W + clamp(x + 2 * ox, 0, W - 1);
          const inA = mine ? a : b, outB = mine ? b : a;
          let p = 0, q = 0;
          for (let k = 0; k < 3; k++) {
            const s = d[inA * 3 + k] - d[outB * 3 + k];
            p += (d[i * 3 + k] - d[outB * 3 + k]) * s; q += s * s;
          }
          const toBg = (mine ? lab[other] : lab[i]) === -2;
          if (q > 300) v = toBg ? clamp(p / q, 0, 1) : mine ? clamp(p / q, 0.51, 1) : clamp(p / q, 0, 0.49);
          else {                                             // kontras rendah: haluskan tangga piksel
            let c = 0;
            for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) c += lab[clamp(y + dy, 0, H - 1) * W + clamp(x + dx, 0, W - 1)] === r ? 1 : 0;
            v = c / 25;
          }
        }
      }
      if (bg && (mine || lab[i] === -2)) {                 // tepi ke background, termasuk diagonal
        let nx = 0, ny = 0, out = 0, own = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const l = lab[clamp(y + dy, 0, H - 1) * W + clamp(x + dx, 0, W - 1)];
          if (l === r) { own++; nx += dx; ny += dy; } else if (l === -2) out++;
        }
        const nl = Math.hypot(nx, ny);
        if (own && out && nl) {
          const j = clamp(Math.round(y + 4 * ny / nl), 0, H - 1) * W + clamp(Math.round(x + 4 * nx / nl), 0, W - 1);
          if (lab[j] === r) {
            let p = 0, q = 0;
            for (let k = 0; k < 3; k++) { const c = d[j * 3 + k] - bg[k]; p += (d[i * 3 + k] - bg[k]) * c; q += c * c; }
            if (q > 900) v = clamp(p / q, 0, 1);
          }
        }
      }
      F[(y - y0 + 1) * w + (x - x0 + 1)] = v;
    }
    return contours(F, w, h, x0, y0);
  }

  function paintDef(g, id) {
    if (g.type === 'flat') return { fill: hex(g.color), def: '' };
    const stops = g.stops.map(s => `<stop offset="${num(clamp(s.o, 0, 1) * 100)}%" stop-color="${hex(s.c)}"/>`).join('');
    const head = g.type === 'linear'
      ? `linearGradient id="${id}" x1="${num(g.p[0])}" y1="${num(g.p[1])}" x2="${num(g.p[2])}" y2="${num(g.p[3])}"`
      : `radialGradient id="${id}" cx="${num(g.cx)}" cy="${num(g.cy)}" r="${num(g.r)}"`;
    return { fill: `url(#${id})`, def: `<${head} gradientUnits="userSpaceOnUse">${stops}</${g.type}Gradient>` };
  }

  /* ---------- API ---------- */
  function trace(img, options) {
    const o = Object.assign({}, DEFAULTS, options), im = flatten(img), { W, H } = im;
    const border = borderColor(im), bg = border.color || null;
    const body = [], defs = [];
    let mode = 'multi-warna/gradient';
    if (bg) body.push(`<rect width="${W}" height="${H}" fill="${hex(bg)}"/>`);
    const two = twoTone(im, bg);
    if (two) {
      mode = 'dua-warna';
      const w = W + 2, F = new Float32Array(w * (H + 2)), t = two.t;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) sum += t[clamp(y + dy, 0, H - 1) * W + clamp(x + dx, 0, W - 1)];
        const v = t[y * W + x];
        F[(y + 1) * w + x + 1] = clamp(v + o.detail * (v - sum / 9), 0, 1);
      }
      for (const d of toParts(contours(F, w, H + 2, 0, 0), o)) body.push(`<path fill="${hex(two.fg)}" fill-rule="evenodd" d="${d}"/>`);
    } else {
      let seg = segment(im, bg, o, o.colorStep);
      for (let s = o.colorStep * 1.8; seg.regions.length > 800 && s < 40; s *= 1.6) seg = segment(im, bg, o, s);
      const paints = localize(im, seg, o);
      const order = seg.regions.map((_, i) => i).sort((a, b) => seg.regions[b].length - seg.regions[a].length);
      const rank = [];
      order.forEach((r, i) => { rank[r] = i; });
      order.forEach((r, i) => {
        const p = paintDef(paints[r], 'g' + i);
        const parts = toParts(regionField(im, seg, r, rank, bg), o);
        if (!parts.length) return;
        if (p.def) defs.push(p.def);
        for (const d of parts) body.push(`<path fill="${p.fill}" fill-rule="evenodd" d="${d}"/>`);
      });
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
      + (defs.length ? `<defs>${defs.join('')}</defs>` : '') + body.join('') + '</svg>';
    return { svg, width: W, height: H, parts: body.length, mode };
  }

  /* Khusus browser: render ulang SVG, bandingkan dengan sumber (0 = identik, skala 0-255). */
  function compare(img, svg) {
    return new Promise((resolve, reject) => {
      const el = new Image(), url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      el.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const x = c.getContext('2d');
        x.drawImage(el, 0, 0);
        const b = x.getImageData(0, 0, c.width, c.height).data, a = flatten(img).d;
        let e = 0;
        for (let i = 0; i < a.length / 3; i++) for (let k = 0; k < 3; k++) {
          const al = b[i * 4 + 3] / 255;
          e += Math.abs(a[i * 3 + k] - (b[i * 4 + k] * al + 255 * (1 - al)));
        }
        URL.revokeObjectURL(url);
        resolve(e / a.length);
      };
      el.onerror = reject;
      el.src = url;
    });
  }

  /* Coba beberapa setelan, pilih yang hasil rendernya paling mirip. */
  async function traceBest(img, options) {
    const tries = [{}, { tolerance: 0.4, lineTolerance: 0.3, detail: 0.2 }, { detail: 0.6, colorStep: 5 }];
    let best = null;
    for (const t of tries) {
      const r = trace(img, Object.assign({}, options, t));
      r.error = await compare(img, r.svg);
      if (!best || r.error < best.error) best = r;
      if (best.error < 1) break;
    }
    return best;
  }

  async function traceFile(file, options) {
    const bmp = await createImageBitmap(file), c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const x = c.getContext('2d');
    x.drawImage(bmp, 0, 0);
    return traceBest(x.getImageData(0, 0, c.width, c.height), options);
  }

  return { trace, traceBest, traceFile, compare, DEFAULTS };
});
