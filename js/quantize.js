// VectorForge - kuantisasi warna: median cut + penyempurnaan k-means
// Output: palet warna + peta label per piksel.

function nearestIndex(palette, r, g, b) {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i];
    const dr = r - p[0], dg = g - p[1], db = b - p[2];
    // bobot perseptual sederhana
    const d = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

function medianCut(samples, maxColors) {
  if (samples.length === 0) return [[0, 0, 0]];
  let boxes = [makeBox(samples)];
  while (boxes.length < maxColors) {
    // pilih box dengan volume*warna terbesar yang masih bisa dipotong
    let bi = -1, bestScore = -1;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.pts.length < 2) continue;
      const score = b.range * b.pts.length;
      if (score > bestScore) { bestScore = score; bi = i; }
    }
    if (bi < 0) break;
    const box = boxes[bi];
    const [a, b] = splitBox(box);
    boxes.splice(bi, 1, a, b);
  }
  return boxes.map(boxAverage);
}

function makeBox(pts) {
  let rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0;
  for (const p of pts) {
    if (p[0] < rmin) rmin = p[0]; if (p[0] > rmax) rmax = p[0];
    if (p[1] < gmin) gmin = p[1]; if (p[1] > gmax) gmax = p[1];
    if (p[2] < bmin) bmin = p[2]; if (p[2] > bmax) bmax = p[2];
  }
  const dr = rmax - rmin, dg = gmax - gmin, db = bmax - bmin;
  let ch = 0, range = dr;
  if (dg > range) { range = dg; ch = 1; }
  if (db > range) { range = db; ch = 2; }
  return { pts, ch, range };
}

function splitBox(box) {
  const { pts, ch } = box;
  const sorted = pts.slice().sort((x, y) => x[ch] - y[ch]);
  const mid = sorted.length >> 1;
  return [makeBox(sorted.slice(0, mid)), makeBox(sorted.slice(mid))];
}

function boxAverage(box) {
  let r = 0, g = 0, b = 0, w = 0;
  for (const p of box.pts) {
    const wt = p[3] || 1;
    r += p[0] * wt; g += p[1] * wt; b += p[2] * wt; w += wt;
  }
  if (w === 0) return [0, 0, 0];
  return [r / w, g / w, b / w];
}

// Penyempurnaan k-means terhadap palet awal
function refineKMeans(samples, palette, iterations = 6) {
  let pal = palette.map(p => p.slice());
  const k = pal.length;
  for (let it = 0; it < iterations; it++) {
    const sums = Array.from({ length: k }, () => [0, 0, 0, 0]);
    for (const p of samples) {
      const idx = nearestIndex(pal, p[0], p[1], p[2]);
      const w = p[3] || 1;
      sums[idx][0] += p[0] * w; sums[idx][1] += p[1] * w;
      sums[idx][2] += p[2] * w; sums[idx][3] += w;
    }
    let moved = 0;
    for (let i = 0; i < k; i++) {
      if (sums[i][3] > 0) {
        const nr = sums[i][0] / sums[i][3], ng = sums[i][1] / sums[i][3], nb = sums[i][2] / sums[i][3];
        moved += Math.abs(nr - pal[i][0]) + Math.abs(ng - pal[i][1]) + Math.abs(nb - pal[i][2]);
        pal[i] = [nr, ng, nb];
      }
    }
    if (moved < 1.5) break;
  }
  return pal;
}

// Terima palet kustom sebagai [[r,g,b],…] atau ["#rrggbb",…]
function normalizePalette(custom) {
  const out = [];
  for (const c of custom) {
    if (Array.isArray(c) && c.length >= 3) {
      out.push([Math.round(c[0]) & 255, Math.round(c[1]) & 255, Math.round(c[2]) & 255]);
    } else if (typeof c === 'string') {
      const h = c.replace('#', '');
      if (h.length >= 6) out.push([parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]);
    }
  }
  return out;
}

// Ambil sampel piksel yang memenuhi ambang alpha
function sampleOpaque(data, width, height, minAlpha, sampleMax) {
  const total = width * height;
  const step = Math.max(1, Math.floor(Math.sqrt(total / sampleMax)));
  const samples = [];
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const o = (y * width + x) * 4;
      if (data[o + 3] < minAlpha) continue;
      samples.push([data[o], data[o + 1], data[o + 2], 1]);
    }
  }
  return samples;
}

/**
 * Kuantisasi citra.
 * @param {Uint8ClampedArray} data RGBA
 * @param {number} width
 * @param {number} height
 * @param {object} opts { numColors, alphaThreshold, paletteAlpha, sampleMax, customPalette }
 * @returns {{ palette:number[][], labels:Int16Array, width, height }}
 */
export function quantize(data, width, height, opts = {}) {
  const numColors = Math.max(2, Math.min(256, opts.numColors || 16));
  const alphaThreshold = opts.alphaThreshold != null ? opts.alphaThreshold : 24;
  // Palet HANYA dibangun dari piksel nyaris opaque. Piksel tepi anti-alias
  // (yang warnanya campuran dengan latar) tidak boleh menjadi warna palet —
  // inilah penyebab garis gelap/abu tebal di sekeliling vektor.
  const paletteAlpha = opts.paletteAlpha != null ? opts.paletteAlpha : 250;
  const sampleMax = opts.sampleMax || 60000;
  const total = width * height;

  const customPalette = opts.customPalette ? normalizePalette(opts.customPalette) : null;

  let palette;
  if (customPalette && customPalette.length >= 2) {
    palette = customPalette;
  } else {
    let samples = [];
    for (const minA of [paletteAlpha, Math.max(alphaThreshold, 180), alphaThreshold]) {
      samples = sampleOpaque(data, width, height, minA, sampleMax);
      if (samples.length >= Math.min(numColors * 4, 200)) break;
    }
    if (samples.length === 0) {
      return { palette: [], labels: new Int16Array(total).fill(-1), width, height };
    }
    palette = medianCut(samples, numColors);
    palette = refineKMeans(samples, palette, 6);
    palette = palette.map(p => [Math.round(p[0]), Math.round(p[1]), Math.round(p[2])]);
  }

  // Peta label dengan cache kunci 5:5:5
  const cache = new Int16Array(32768).fill(-1);
  const labels = new Int16Array(total);
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    if (data[o + 3] < alphaThreshold) { labels[i] = -1; continue; }
    const r = data[o], g = data[o + 1], b = data[o + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = cache[key];
    if (idx < 0) { idx = nearestIndex(palette, r, g, b); cache[key] = idx; }
    labels[i] = idx;
  }

  return { palette, labels, width, height };
}

export { nearestIndex };
