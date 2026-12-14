// VectorForge - pipeline vektorisasi (berjalan di Web Worker, tanpa DOM)
import { quantize } from './quantize.js';
import { buildMasks, marchingSquares, computeHierarchy } from './contour.js';
import { rdp, spacePoints, detectCorners, fitCurve, polygonArea, smoothHandles, markNodeTypes } from './geometry.js';

// ---------------------------------------------------------------
// Resolusi parameter dari pengaturan UI ke nilai numerik
const DETAILS = {
  low:      { maxDim: 560,  rdp: 2.4, fitErr: 2.6, minArea: 24, gap: 6 },
  medium:   { maxDim: 820,  rdp: 1.6, fitErr: 1.7, minArea: 12, gap: 4.5 },
  high:     { maxDim: 1150, rdp: 1.05, fitErr: 1.05, minArea: 6, gap: 3.2 },
  veryHigh: { maxDim: 1550, rdp: 0.7, fitErr: 0.72, minArea: 3, gap: 2.3 },
  ultra:    { maxDim: 2100, rdp: 0.42, fitErr: 0.48, minArea: 1.5, gap: 1.6 },
};

const IMAGE_TYPES = {
  illustration: { sharpAngle: 52, simplifyMul: 1.0, fitMul: 1.0 },
  logo:         { sharpAngle: 44, simplifyMul: 1.15, fitMul: 0.9 },
  anime:        { sharpAngle: 60, simplifyMul: 0.9, fitMul: 1.0 },
  cartoon:      { sharpAngle: 58, simplifyMul: 0.95, fitMul: 1.0 },
  photo:        { sharpAngle: 74, simplifyMul: 1.6, fitMul: 1.7 },
  geometric:    { sharpAngle: 30, simplifyMul: 1.2, fitMul: 0.8 },
  lineart:      { sharpAngle: 66, simplifyMul: 1.3, fitMul: 1.2 },
  custom:       { sharpAngle: 55, simplifyMul: 1.0, fitMul: 1.0 },
};

const ENGINES = {
  original:  { smooth: 0.35, cornerBoost: 0,   fitMul: 1.0 },
  precision: { smooth: 0.15, cornerBoost: 8,   fitMul: 0.75 },
  smooth:    { smooth: 0.85, cornerBoost: -6,  fitMul: 1.5 },
  sharp:     { smooth: 0.1,  cornerBoost: 16,  fitMul: 0.9 },
  hybrid:    { smooth: 0.5,  cornerBoost: 3,   fitMul: 1.05 },
  auto:      { smooth: 0.5,  cornerBoost: 0,   fitMul: 1.0 },
};

export function resolveParams(settings = {}) {
  const detail = DETAILS[settings.detail] || DETAILS.medium;
  const itype = IMAGE_TYPES[settings.imageType] || IMAGE_TYPES.custom;
  const eng = ENGINES[settings.engine] || ENGINES.original;
  const a = settings.advanced || {};
  const s = (v, d) => (v == null ? d : v);

  // Nilai slider 0..100 (default 50)
  const nodeDensity = s(a.nodeDensity, 50);
  const nodeSpacing = s(a.nodeSpacing, 50);
  const simplify = s(a.pathSimplification, 50);
  const precision = s(a.shapePrecision, 50);
  const cornerPres = s(a.cornerPreservation, 55);
  const curveSmooth = s(a.curveSmoothness, 50);
  const noise = s(a.noiseReduction, 30);
  const minArea = s(a.minimumShapeArea, 40);
  const gapDet = s(a.gapDetection, 20);
  const bezierOpt = s(a.bezierOptimization, 55);
  const overlap = s(a.overlapCorrection, 60);

  const detailScale = detail.maxDim / 1000;
  const rdpEps = detail.rdp * (0.4 + simplify / 50) * itype.simplifyMul;
  const fitErr = Math.max(0.18, detail.fitErr * (0.5 + precision / 60) * eng.fitMul * itype.fitMul);

  return {
    maxDim: detail.maxDim,
    numColors: settings.numColors,
    alphaThreshold: s(a.edgeDetection, 24),
    noisePasses: Math.round(noise / 34),          // 0..3
    rdpEps,
    minNodeGap: Math.max(1.2, detail.gap * (0.5 + nodeSpacing / 50)),
    fitErr,
    sharpAngle: Math.max(18, (itype.sharpAngle + eng.cornerBoost) - (cornerPres - 50) * 0.42),
    semiAngle: 20,
    smoothStrength: Math.min(1, curveSmooth / 60 * eng.smooth + eng.smooth * 0.3),
    smoothingOn: eng.smooth > 0.2 || curveSmooth > 40,
    bezierSimplify: bezierOpt / 100,
    minArea: Math.max(0, detail.minArea * (minArea / 40)),
    dilate: gapDet > 35 ? 1 : 0,
    overlapCorrection: overlap > 50,
    shapeMode: settings.shapeMode || 'cutout',
    colorLimit: settings.colorLimit || 'auto',
    palette: settings.customPalette || null,
    detailScale,
  };
}

// ---------------------------------------------------------------
// Preprocessing: downscale (box filter) + median denoise
function downscale(data, w, h, maxDim) {
  const scale = Math.min(1, maxDim / Math.max(w, h));
  if (scale >= 1) return { data, width: w, height: h, scale: 1 };
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const out = new Uint8ClampedArray(nw * nh * 4);
  const sx = w / nw, sy = h / nh;
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.min(h, Math.ceil((y + 1) * sy));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.min(w, Math.ceil((x + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * w + xx) * 4;
          const al = data[o + 3];
          r += data[o] * al; g += data[o + 1] * al; b += data[o + 2] * al; a += al; n++;
        }
      }
      const o2 = (y * nw + x) * 4;
      if (a > 0) { out[o2] = r / a; out[o2 + 1] = g / a; out[o2 + 2] = b / a; }
      out[o2 + 3] = a / n;
    }
  }
  return { data: out, width: nw, height: nh, scale };
}

// Median denoise berbobot alpha: hanya mencampur tetangga yang juga opaque,
// sehingga tepi bentuk tidak tertarik menjadi gelap oleh piksel transparan.
function medianDenoise(data, w, h, alphaThreshold = 24) {
  const src = data.slice();
  const out = data;
  const buf = new Float32Array(9);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const ci = (y * w + x) * 4;
      if (src[ci + 3] < alphaThreshold) continue; // jangan sentuh piksel transparan
      for (let c = 0; c < 3; c++) {
        let k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const o = ((y + dy) * w + (x + dx)) * 4;
            if (src[o + 3] >= alphaThreshold) buf[k++] = src[o + c];
          }
        }
        if (k === 0) continue;
        if (k < 5) { out[ci + c] = src[ci + c]; continue; }
        // insertion sort pada buffer kecil (tanpa alokasi)
        for (let i = 1; i < k; i++) {
          const v = buf[i]; let j = i - 1;
          while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
          buf[j + 1] = v;
        }
        out[ci + c] = buf[k >> 1];
      }
    }
  }
  return out;
}

// Buang bercak: piksel yang sendirian (>=6 dari 8 tetangga berbagi satu label
// lain) dimasukkan ke label mayoritas. Garis tipis yang wajar tetap aman
// karena memiliki tetangga sejajar (bukan 6+).
function despeckleLabels(labels, w, h, numColors, passes = 1) {
  if (numColors > 256) return labels;
  const counts = new Int32Array(numColors);
  for (let p = 0; p < passes; p++) {
    const src = labels.slice();
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const cur = src[i];
        if (cur < 0) continue;
        let maxL = cur, maxC = 0;
        const neigh = [];
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const l = src[(y + dy) * w + (x + dx)];
            if (l < 0) continue;
            neigh.push(l);
            const c = ++counts[l];
            if (c > maxC) { maxC = c; maxL = l; }
          }
        }
        if (maxC >= 6 && maxL !== cur) labels[i] = maxL;
        for (const l of neigh) counts[l] = 0;
      }
    }
  }
  return labels;
}

// ---------------------------------------------------------------
// Bangun node dari daftar kurva Bezier
function curvesToNodes(curves) {
  const nodes = [];
  for (const bez of curves) {
    const [p0, c0, c1, p1] = bez;
    if (nodes.length === 0) {
      nodes.push({ x: p0.x, y: p0.y, inX: p0.x, inY: p0.y, outX: c0.x, outY: c0.y, type: 'corner' });
    } else {
      const last = nodes[nodes.length - 1];
      last.outX = c0.x; last.outY = c0.y;
    }
    nodes.push({ x: p1.x, y: p1.y, inX: c1.x, inY: c1.y, outX: p1.x, outY: p1.y, type: 'corner' });
  }
  // merge node akhir bila sama dengan node awal
  if (nodes.length > 2) {
    const last = nodes[nodes.length - 1], first = nodes[0];
    if (Math.hypot(last.x - first.x, last.y - first.y) < 0.75) {
      first.inX = last.inX; first.inY = last.inY;
      nodes.pop();
    }
  }
  return nodes;
}

// Proses satu loop kontur menjadi node (dengan pemisahan pada sudut tajam)
function processLoop(loop, P, forcedCorners = null) {
  // 1. Simplifikasi (path simplification)
  let pts = rdp(loop, P.rdpEps);
  // 2. Smart node spacing
  pts = spacePoints(pts, P.minNodeGap);
  if (pts.length < 3) return null;

  const n = pts.length;
  const info = detectCorners(pts, { sharpAngle: P.sharpAngle, semiAngle: P.semiAngle, window: 3 });

  // Kumpulkan indeks sudut tajam dengan jarak minimum
  let cornerIdx = [];
  for (let i = 0; i < n; i++) if (info[i].type === 'sharp') cornerIdx.push(i);
  // enforce min spacing antar sudut
  const minCornerGap = Math.max(2, Math.round(P.minNodeGap));
  cornerIdx = cornerIdx.filter((idx, k, arr) => {
    if (k === 0) return true;
    return idx - arr[k - 1] >= minCornerGap;
  });
  if (forcedCorners) for (const fc of forcedCorners) if (!cornerIdx.includes(fc)) cornerIdx.push(fc);
  cornerIdx.sort((a, b) => a - b);

  // Tangent helper
  const curves = [];
  const cornerPoints = [];

  const fitSegment = (aIdx, bIdx) => {
    // titik dari aIdx..bIdx (melingkar)
    const steps = ((bIdx - aIdx) + n) % n || n;
    const seg = [];
    for (let k = 0; k <= steps; k++) seg.push(pts[(aIdx + k) % n]);
    if (seg.length < 2) return;
    curves.push(...fitCurve(seg, P.fitErr));
  };

  if (cornerIdx.length === 0) {
    // seluruh loop halus: tutup dengan mengulang titik awal
    const seg = pts.concat([pts[0]]);
    curves.push(...fitCurve(seg, P.fitErr));
  } else {
    for (let k = 0; k < cornerIdx.length; k++) {
      const aIdx = cornerIdx[k];
      const bIdx = cornerIdx[(k + 1) % cornerIdx.length];
      fitSegment(aIdx, bIdx);
      cornerPoints.push(pts[bIdx]);
    }
  }

  if (curves.length === 0) return null;
  let nodes = curvesToNodes(curves);
  if (nodes.length < 3) return null;

  // 3. Tandai node sudut tajam
  for (const cp of cornerPoints) {
    let best = -1, bd = 1.2;
    for (let i = 0; i < nodes.length; i++) {
      const d = Math.hypot(nodes[i].x - cp.x, nodes[i].y - cp.y);
      if (d < bd) { bd = d; best = i; }
    }
    if (best >= 0) nodes[best].type = 'corner';
  }
  // 4. Tentukan tipe node sisanya & haluskan handle smooth
  markNodeTypes(nodes, 0.32);
  for (const cp of cornerPoints) {
    let best = -1, bd = 1.2;
    for (let i = 0; i < nodes.length; i++) {
      const d = Math.hypot(nodes[i].x - cp.x, nodes[i].y - cp.y);
      if (d < bd) { bd = d; best = i; }
    }
    if (best >= 0) nodes[best].type = 'corner';
  }
  if (P.smoothingOn && P.smoothStrength > 0) smoothHandles(nodes, Math.min(1, P.smoothStrength));

  return { nodes, cornerPoints };
}

// ---------------------------------------------------------------
// Serialisasi node -> string path SVG
export function nodesToPathData(subpaths, precision = 2) {
  const f = (v) => {
    const s = v.toFixed(precision);
    return s.replace(/\.?0+$/, '') || '0';
  };
  let d = '';
  for (const sp of subpaths) {
    const nodes = sp.nodes;
    if (!nodes || nodes.length < 2) continue;
    d += `M ${f(nodes[0].x)} ${f(nodes[0].y)}`;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i], b = nodes[(i + 1) % nodes.length];
      const straight = (Math.abs(a.outX - a.x) < 1e-4 && Math.abs(a.outY - a.y) < 1e-4 &&
                        Math.abs(b.inX - b.x) < 1e-4 && Math.abs(b.inY - b.y) < 1e-4);
      if (straight) d += ` L ${f(b.x)} ${f(b.y)}`;
      else d += ` C ${f(a.outX)} ${f(a.outY)} ${f(b.inX)} ${f(b.inY)} ${f(b.x)} ${f(b.y)}`;
    }
    d += ' Z ';
  }
  return d.trim();
}

// ---------------------------------------------------------------
// Entry utama: vektorisasi citra -> model SVG
export async function traceImage(imageData, settings, onProgress = () => {}) {
  const t0 = performance.now();
  const P = resolveParams(settings);
  let { data, width, height } = imageData;

  onProgress(0.05, 'Preprocessing');
  const ds = downscale(data, width, height, P.maxDim);
  data = ds.data; width = ds.width; height = ds.height;
  for (let i = 0; i < P.noisePasses && i < 2; i++) data = medianDenoise(data, width, height, P.alphaThreshold);

  onProgress(0.2, 'Kuantisasi warna');
  let numColors = settings.numColors;
  if (!numColors || numColors === 'auto') numColors = settings.imageType === 'photo' ? 48 : 16;
  const q = quantize(data, width, height, {
    numColors,
    alphaThreshold: P.alphaThreshold,
    customPalette: P.palette,
  });
  // Hilangkan bercak kecil sebelum deteksi kontur (mengurangi titik & cacat tepi).
  if (P.noisePasses >= 1) despeckleLabels(q.labels, width, height, q.palette.length, 1);

  onProgress(0.4, 'Deteksi kontur');
  const { masks, order, counts } = buildMasks(q.labels, width, height, q.palette.length, {
    mode: P.shapeMode,
    dilate: P.dilate ? 1 : 0,
  });

  const layers = [];
  let totalNodes = 0, totalPaths = 0;
  const minArea = P.minArea;

  for (let li = 0; li < masks.length; li++) {
    const { colorIndex, mask } = masks[li];
    const rgb = q.palette[colorIndex] || [0, 0, 0];
    const color = '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

    onProgress(0.45 + 0.5 * (li / masks.length), 'Tracing warna ' + (li + 1) + '/' + masks.length);
    const loops = marchingSquares(mask, width, height);
    if (loops.length === 0) continue;

    const depthOf = computeHierarchy(loops);
    const subpaths = [];
    for (let i = 0; i < loops.length; i++) {
      const area = Math.abs(polygonArea(loops[i]));
      if (area < minArea) continue;
      const res = processLoop(loops[i], P);
      if (!res || res.nodes.length < 3) continue;
      subpaths.push({ nodes: res.nodes, depth: depthOf[i] || 0, area });
      totalNodes += res.nodes.length;
    }
    if (subpaths.length === 0) continue;
    totalPaths++;

    const d = nodesToPathData(subpaths, 2);
    layers.push({
      id: 'L' + colorIndex,
      name: 'Warna ' + color,
      color,
      opacity: 1,
      visible: true,
      locked: false,
      fillRule: 'evenodd',
      subpaths,
      d,
    });
  }

  onProgress(1, 'Selesai');
  return {
    width, height,
    origWidth: imageData.width, origHeight: imageData.height,
    scale: ds.scale,
    layers,
    stats: {
      colors: layers.length,
      paths: totalPaths,
      nodes: totalNodes,
      time: performance.now() - t0,
    },
  };
}
