// VectorForge - deteksi kontur & hierarki (marching squares + chaining loop)
// Menghasilkan loop tertutup per warna, termasuk lubang (hole) melalui aturan fill genap-ganjil.

import { polygonArea, pointInPolygon } from './geometry.js';

// ---------------------------------------------------------------
// Mask biner per warna + operasi morfologi sederhana
export function buildMasks(labels, width, height, numColors, opts = {}) {
  const { mode = 'cutout', dilate = 0, minShapeArea = 0 } = opts;
  const total = width * height;

  // Hitung luas tiap warna untuk urutan gambar (bawah -> atas)
  const counts = new Int32Array(numColors);
  for (let i = 0; i < total; i++) { const l = labels[i]; if (l >= 0) counts[l]++; }
  const order = Array.from({ length: numColors }, (_, i) => i)
    .filter(i => counts[i] > 0)
    .sort((a, b) => counts[b] - counts[a]); // indeks 0 = paling banyak = palin bawah
  const rank = new Int32Array(numColors).fill(-1);
  order.forEach((c, i) => rank[c] = i);

  const masks = [];
  for (let lay = 0; lay < order.length; lay++) {
    const color = order[lay];
    const mask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
      const l = labels[i];
      if (l < 0) continue;
      const r = rank[l];
      if (mode === 'stacked') {
        if (r >= lay) mask[i] = 1;               // lapisan bawah menutup lapisan atas
      } else {
        mask[i] = (l === color) ? 1 : 0;          // cutout / hybrid: area persis
      }
    }
    if (mode === 'hybrid') fillEnclosedHoles(mask, width, height);
    if (dilate > 0 && mode !== 'stacked') dilateMask(mask, width, height, dilate);
    masks.push({ colorIndex: color, mask });
  }
  return { masks, order, counts };
}

// Isi lubang yang sepenuhnya tertutup (mencegah area putih tak diinginkan)
function fillEnclosedHoles(mask, W, H) {
  const outside = new Uint8Array(W * H);
  const stack = [];
  for (let x = 0; x < W; x++) { pushBg(x, 0); pushBg(x, H - 1); }
  for (let y = 0; y < H; y++) { pushBg(0, y); pushBg(W - 1, y); }
  function pushBg(x, y) {
    const i = y * W + x;
    if (!outside[i] && !mask[i]) { outside[i] = 1; stack.push(i); }
  }
  while (stack.length) {
    const i = stack.pop();
    const x = i % W, y = (i / W) | 0;
    if (x > 0) pushBg(x - 1, y);
    if (x < W - 1) pushBg(x + 1, y);
    if (y > 0) pushBg(x, y - 1);
    if (y < H - 1) pushBg(x, y + 1);
  }
  for (let i = 0; i < W * H; i++) if (!outside[i] && !mask[i]) mask[i] = 1;
}

// Dilatasi biner (memperluas bentuk 1px untuk menutup celah antarlayer)
function dilateMask(mask, W, H, radius = 1) {
  const src = mask.slice();
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (src[i]) continue;
      let hit = 0;
      for (let dy = -radius; dy <= radius && !hit; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          if (src[ny * W + nx]) { hit = 1; break; }
        }
      }
      if (hit) mask[i] = 1;
    }
  }
}

// ---------------------------------------------------------------
// Marching squares: menghasilkan loop tertutup dari mask biner
// Mask dianggap 0 di luar batas (loop menutup di tepi citra).
export function marchingSquares(mask, W, H) {
  const inside = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? 0 : mask[y * W + x];

  const segs = []; // {ax,ay,bx,by} titik pada koordinat half-integer
  const pushSeg = (x1, y1, x2, y2) => segs.push([x1, y1, x2, y2]);

  for (let y = -1; y < H; y++) {
    for (let x = -1; x < W; x++) {
      const tl = inside(x, y), tr = inside(x + 1, y), br = inside(x + 1, y + 1), bl = inside(x, y + 1);
      const idx = tl | (tr << 1) | (br << 2) | (bl << 3);
      const T = [x + 0.5, y], R = [x + 1, y + 0.5], B = [x + 0.5, y + 1], L = [x, y + 0.5];
      switch (idx) {
        case 1: case 14: pushSeg(L[0], L[1], T[0], T[1]); break;
        case 2: case 13: pushSeg(T[0], T[1], R[0], R[1]); break;
        case 3: case 12: pushSeg(L[0], L[1], R[0], R[1]); break;
        case 4: case 11: pushSeg(R[0], R[1], B[0], B[1]); break;
        case 6: case 9:  pushSeg(T[0], T[1], B[0], B[1]); break;
        case 7: case 8:  pushSeg(L[0], L[1], B[0], B[1]); break;
        case 5: // TL + BR
          pushSeg(L[0], L[1], T[0], T[1]); pushSeg(R[0], R[1], B[0], B[1]); break;
        case 10: // TR + BL
          pushSeg(T[0], T[1], R[0], R[1]); pushSeg(L[0], L[1], B[0], B[1]); break;
        default: break;
      }
    }
  }

  // Chaining titik tengah tepi (setiap titik tepat 2 segmen)
  const key = (x, y) => (Math.round(x * 2)) * 100000 + Math.round(y * 2);
  const adj = new Map();
  const addAdj = (k, segIdx) => { let a = adj.get(k); if (!a) { a = []; adj.set(k, a); } a.push(segIdx); };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    addAdj(key(s[0], s[1]), i);
    addAdj(key(s[2], s[3]), i);
  }

  const used = new Uint8Array(segs.length);
  const loops = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const loop = [];
    const s = segs[i];
    let cx = s[0], cy = s[1], ex = s[2], ey = s[3];
    loop.push({ x: cx, y: cy });
    let guard = 0;
    while (guard++ < segs.length + 4) {
      loop.push({ x: ex, y: ey });
      if (ex === s[0] && ey === s[1]) break; // kembali ke awal
      const k = key(ex, ey);
      const cand = adj.get(k) || [];
      let next = -1;
      for (const c of cand) { if (!used[c]) { next = c; break; } }
      if (next < 0) break;
      used[next] = 1;
      const ns = segs[next];
      // lanjutkan dari ujung yang bukan titik sekarang
      if (Math.abs(ns[0] - ex) < 1e-6 && Math.abs(ns[1] - ey) < 1e-6) { ex = ns[2]; ey = ns[3]; }
      else { ex = ns[0]; ey = ns[1]; }
    }
    if (loop.length > 3) loops.push(loop);
  }
  return loops;
}

// ---------------------------------------------------------------
// Hierarki loop: hitung kedalaman sarang (nesting) via containment
export function computeHierarchy(loops) {
  const items = loops.map((pts, i) => ({
    i, pts,
    area: Math.abs(polygonArea(pts)),
    sample: pts[Math.floor(pts.length / 2)],
  }));
  items.sort((a, b) => b.area - a.area);
  for (const it of items) it.depth = 0;
  for (let a = 0; a < items.length; a++) {
    for (let b = 0; b < a; b++) {
      // b lebih besar dari a; uji apakah a berada dalam b
      if (pointInPolygon(items[a].sample, items[b].pts)) items[a].depth = items[b].depth + 1;
    }
  }
  const depthOf = new Array(loops.length);
  for (const it of items) depthOf[it.i] = it.depth;
  return depthOf;
}
