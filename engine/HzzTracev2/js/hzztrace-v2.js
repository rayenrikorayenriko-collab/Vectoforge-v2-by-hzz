/**
 * ============================================================================
 *  HzzTrace v2 — High-Fidelity Raster to Vector Tracing Engine
 *  File: engine/js/engin.js
 *  ----------------------------------------------------------------------------
 *  Single-file, standalone JavaScript engine. No dependencies.
 *
 *  Pipeline:
 *    1. Image decoding (HTMLImageElement / ImageBitmap / canvas / ImageData / URL / Blob)
 *    2. Color quantization (median-cut + k-means refinement, adaptive sampling)
 *    3. Edge-aware segmentation (flood-fill regions with color-distance merging)
 *    4. Contour extraction per region (marching squares on binary mask)
 *    5. Contour simplification (Ramer-Douglas-Peucker, adaptive epsilon)
 *    6. Corner detection + Bézier fitting (Schneider's algorithm, cubic)
 *    7. Gradient detection per region (linear/radial least-squares fit)
 *    8. SVG assembly with proper fill-rule, gradients, and path validation
 *
 *  Public API:
 *    HzzTrace.traceImage(image, options) -> Promise<string> (valid SVG)
 *
 *  Options:
 *    quality           'low'|'medium'|'high'|'ultra'  (default 'high')
 *    curveAccuracy     0..1   (default 0.75)  higher = more faithful curves
 *    smoothness        0..1   (default 0.5)   higher = smoother curves
 *    colorPrecision    2..256 (default 32)    number of color clusters
 *    gradientMode      'auto'|'off'|'force'   (default 'auto')
 *    preserveDetails   0..1   (default 0.7)
 *    antiAliasing      boolean (default true)
 *    removeNoise       0..1   (default 0.5)
 *    pathOptimization  boolean (default true)
 *
 *  Error handling: throws/rejects with descriptive HzzTraceError on invalid input.
 * ============================================================================
 */

(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Error type                                                        */
  /* ------------------------------------------------------------------ */
  class HzzTraceError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'HzzTraceError';
      this.code = code || 'ERR_ENGINE';
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Default options                                                   */
  /* ------------------------------------------------------------------ */
  const DEFAULTS = {
    quality: 'high',
    curveAccuracy: 0.75,
    smoothness: 0.5,
    colorPrecision: 32,
    gradientMode: 'auto',
    preserveDetails: 0.7,
    antiAliasing: true,
    removeNoise: 0.5,
    pathOptimization: true,
  };

  const QUALITY_PRESETS = {
    low:    { maxDim: 512,  colorPrecision: 16, minRegionArea: 12, simplifyEps: 1.6, curveAccuracy: 0.55, smoothness: 0.45 },
    medium: { maxDim: 768,  colorPrecision: 24, minRegionArea: 8,  simplifyEps: 1.2, curveAccuracy: 0.65, smoothness: 0.5  },
    high:   { maxDim: 1280, colorPrecision: 32, minRegionArea: 4,  simplifyEps: 0.9, curveAccuracy: 0.75, smoothness: 0.55 },
    ultra:  { maxDim: 2048, colorPrecision: 48, minRegionArea: 2,  simplifyEps: 0.6, curveAccuracy: 0.85, smoothness: 0.6  },
  };

  /* ------------------------------------------------------------------ */
  /*  Utilities                                                         */
  /* ------------------------------------------------------------------ */
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const round2 = (n) => Math.round(n * 100) / 100;

  function dist2(x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    return dx * dx + dy * dy;
  }

  /* ------------------------------------------------------------------ */
  /*  1. IMAGE LOADING / DECODING                                       */
  /* ------------------------------------------------------------------ */

  /**
   * Load any supported image source into an ImageData-like {width,height,data}.
   * Supports: URL string, Blob, File, HTMLImageElement, HTMLCanvasElement,
   * ImageBitmap, ImageData, {width,height,data} plain object.
   */
  async function loadImageData(source) {
    if (!source) throw new HzzTraceError('No image source provided', 'ERR_NO_SOURCE');

    // Plain ImageData-like object
    if (source.data && source.width && source.height) {
      return { width: source.width | 0, height: source.height | 0, data: source.data };
    }

    let bitmap;
    if (typeof source === 'string') {
      bitmap = await loadFromUrl(source);
    } else if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
      return { width: source.width, height: source.height, data: source.data };
    } else if (typeof Blob !== 'undefined' && source instanceof Blob) {
      bitmap = await createImageBitmap(source);
    } else if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
      if (!source.complete || !source.naturalWidth) {
        await new Promise((res, rej) => {
          source.addEventListener('load', res, { once: true });
          source.addEventListener('error', () => rej(new HzzTraceError('Image element failed to load', 'ERR_IMAGE_LOAD')), { once: true });
        });
      }
      bitmap = source;
    } else if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
      bitmap = source;
    } else if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
      bitmap = source;
    } else {
      throw new HzzTraceError('Unsupported image source type', 'ERR_BAD_SOURCE');
    }

    const w = bitmap.naturalWidth || bitmap.width;
    const h = bitmap.naturalHeight || bitmap.height;
    if (!w || !h) throw new HzzTraceError('Image has zero dimensions', 'ERR_EMPTY_IMAGE');

    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(w, h)
      : (typeof document !== 'undefined' ? document.createElement('canvas') : null);
    if (!canvas) throw new HzzTraceError('No canvas available for decoding', 'ERR_NO_CANVAS');

    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return { width: w, height: h, data: imgData.data };
  }

  function loadFromUrl(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new HzzTraceError('Failed to load image from URL: ' + url, 'ERR_URL_LOAD'));
      img.src = url;
    });
  }

  /* ------------------------------------------------------------------ */
  /*  2. RESIZE (downscale to work size, keep aspect)                   */
  /* ------------------------------------------------------------------ */
  function resizeIfNeeded(img, maxDim) {
    const { width, height } = img;
    const longest = Math.max(width, height);
    if (longest <= maxDim) return img;

    const scale = maxDim / longest;
    const nw = Math.max(1, Math.round(width * scale));
    const nh = Math.max(1, Math.round(height * scale));

    const canvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(nw, nh)
      : document.createElement('canvas');
    canvas.width = nw; canvas.height = nh;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    // draw from source via temporary canvas
    const srcCanvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : document.createElement('canvas');
    srcCanvas.width = width; srcCanvas.height = height;
    srcCanvas.getContext('2d').putImageData(
      new ImageData(new Uint8ClampedArray(img.data), width, height), 0, 0
    );
    ctx.drawImage(srcCanvas, 0, 0, nw, nh);
    const out = ctx.getImageData(0, 0, nw, nh);
    return { width: nw, height: nh, data: out.data, _scale: scale, _origW: width, _origH: height };
  }

  /* ------------------------------------------------------------------ */
  /*  3. COLOR QUANTIZATION (median cut + k-means refinement)           */
  /* ------------------------------------------------------------------ */
  function quantizeColors(img, k, preserveDetails) {
    const { data, width, height } = img;
    const n = width * height;

    // Adaptive sampling: skip transparent pixels, sample stride based on size
    const stride = n > 200000 ? 4 : n > 50000 ? 2 : 1;
    const samples = [];
    for (let i = 0; i < n; i += stride) {
      const o = i * 4;
      const a = data[o + 3];
      if (a < 16) continue; // skip near-transparent
      samples.push([data[o], data[o + 1], data[o + 2]]);
    }
    if (samples.length === 0) {
      // fully transparent image
      return { palette: [], assignments: new Int16Array(n).fill(-1) };
    }

    // Median-cut to build initial palette
    const palette = medianCut(samples, Math.max(2, k));

    // k-means refinement (few iterations, bounded for performance)
    const iters = preserveDetails > 0.6 ? 4 : 2;
    kmeansRefine(samples, palette, iters);

    // Assign every pixel to nearest palette color
    const assignments = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const a = data[o + 3];
      if (a < 16) { assignments[i] = -1; continue; }
      assignments[i] = nearestColor(palette, data[o], data[o + 1], data[o + 2]);
    }
    return { palette, assignments };
  }

  function medianCut(samples, k) {
    const boxes = [makeBox(samples)];
    while (boxes.length < k) {
      // pick box with largest range
      let best = -1, bestRange = -1;
      for (let i = 0; i < boxes.length; i++) {
        const r = boxes[i].range;
        if (r > bestRange && boxes[i].pixels.length > 1) { bestRange = r; best = i; }
      }
      if (best < 0) break;
      const box = boxes[best];
      const [a, b] = splitBox(box);
      if (!a || !b) break;
      boxes.splice(best, 1, a, b);
    }
    return boxes.map((b) => b.avg.slice());
  }

  function makeBox(pixels) {
    let rmin = 255, rmax = 0, gmin = 255, gmax = 0, bmin = 255, bmax = 0;
    let rs = 0, gs = 0, bs = 0;
    for (const p of pixels) {
      if (p[0] < rmin) rmin = p[0]; if (p[0] > rmax) rmax = p[0];
      if (p[1] < gmin) gmin = p[1]; if (p[1] > gmax) gmax = p[1];
      if (p[2] < bmin) bmin = p[2]; if (p[2] > bmax) bmax = p[2];
      rs += p[0]; gs += p[1]; bs += p[2];
    }
    const n = pixels.length || 1;
    const range = Math.max(rmax - rmin, gmax - gmin, bmax - bmin);
    return { pixels, avg: [rs / n, gs / n, bs / n], range,
             ext: [rmax - rmin, gmax - gmin, bmax - bmin] };
  }

  function splitBox(box) {
    const ext = box.ext;
    let axis = 0;
    if (ext[1] > ext[axis]) axis = 1;
    if (ext[2] > ext[axis]) axis = 2;
    const sorted = box.pixels.slice().sort((p, q) => p[axis] - q[axis]);
    const mid = sorted.length >> 1;
    if (mid === 0 || mid === sorted.length) return [null, null];
    return [makeBox(sorted.slice(0, mid)), makeBox(sorted.slice(mid))];
  }

  function kmeansRefine(samples, palette, iters) {
    if (palette.length === 0) return;
    const k = palette.length;
    const sums = new Float64Array(k * 3);
    const counts = new Int32Array(k);
    for (let it = 0; it < iters; it++) {
      sums.fill(0); counts.fill(0);
      for (const p of samples) {
        const idx = nearestColor(palette, p[0], p[1], p[2]);
        sums[idx * 3] += p[0]; sums[idx * 3 + 1] += p[1]; sums[idx * 3 + 2] += p[2];
        counts[idx]++;
      }
      for (let i = 0; i < k; i++) {
        if (counts[i] > 0) {
          palette[i][0] = sums[i * 3] / counts[i];
          palette[i][1] = sums[i * 3 + 1] / counts[i];
          palette[i][2] = sums[i * 3 + 2] / counts[i];
        }
      }
    }
  }

  function nearestColor(palette, r, g, b) {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < palette.length; i++) {
      const p = palette[i];
      const dr = r - p[0], dg = g - p[1], db = b - p[2];
      // weighted Euclidean (perceptual-ish)
      const d = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /* ------------------------------------------------------------------ */
  /*  4. REGION SEGMENTATION (connected components per color label)     */
  /* ------------------------------------------------------------------ */
  function segmentRegions(img, assignments, palette, opts) {
    const { width, height, data } = img;
    const labels = new Int32Array(width * height).fill(-1);
    const regions = [];
    const minArea = opts.minRegionArea;

    const stack = new Int32Array(width * height);
    let regionId = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (labels[idx] !== -1) continue;
        const colorIdx = assignments[idx];
        if (colorIdx < 0) { labels[idx] = -2; continue; } // transparent

        // BFS flood fill with edge-aware tolerance
        let sp = 0;
        stack[sp++] = idx;
        labels[idx] = regionId;
        let count = 0;
        let minX = x, maxX = x, minY = y, maxY = y;

        while (sp > 0) {
          const cur = stack[--sp];
          const cy = (cur / width) | 0;
          const cx = cur - cy * width;
          count++;
          if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;

          // 4-neighbors
          if (cx > 0) tryPush(cur - 1, colorIdx);
          if (cx < width - 1) tryPush(cur + 1, colorIdx);
          if (cy > 0) tryPush(cur - width, colorIdx);
          if (cy < height - 1) tryPush(cur + width, colorIdx);
        }

        function tryPush(ni, ref) {
          if (labels[ni] !== -1) return;
          const nc = assignments[ni];
          if (nc < 0) return;
          if (nc === ref) {
            labels[ni] = regionId;
            stack[sp++] = ni;
          } else if (opts.mergeSimilar && isColorClose(palette, nc, ref, opts.colorMergeTol)) {
            // edge-aware merge for very close colors
            labels[ni] = regionId;
            stack[sp++] = ni;
          }
        }

        if (count >= minArea) {
          regions.push({ id: regionId, colorIdx, pixelCount: count,
                         bbox: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } });
          regionId++;
        } else {
          // reject tiny region: mark pixels as unassigned so they can merge
          // (leave labels as regionId; handled in cleanup)
          regions.push({ id: regionId, colorIdx, pixelCount: count,
                         bbox: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }, small: true });
          regionId++;
        }
      }
    }

    // Remove small-region labels (mark as -3) — they will be absorbed by hole fill
    for (let i = 0; i < labels.length; i++) {
      const l = labels[i];
      if (l >= 0 && regions[l] && regions[l].small) labels[i] = -3;
    }
    return { labels, regions };
  }

  function isColorClose(palette, a, b, tol) {
    if (a === b) return true;
    const pa = palette[a], pb = palette[b];
    const dr = pa[0] - pb[0], dg = pa[1] - pb[1], db = pa[2] - pb[2];
    return (dr * dr + dg * dg + db * db) < tol * tol;
  }

  /* ------------------------------------------------------------------ */
  /*  5. CONTOUR EXTRACTION (marching squares per region mask)          */
  /* ------------------------------------------------------------------ */
  function extractContours(mask, width, height) {
    // mask: Uint8Array (0/1) of size width*height. Returns array of contours,
    // each contour = array of [x,y] integer lattice points (pixel corners).
    // Marching squares on a (width+1)x(height+1) grid of cell corners.

    const W = width + 1, H = height + 1;
    const corners = new Uint8Array(W * H);
    // corner value = 1 if any of the 4 surrounding mask pixels is set
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!mask[y * width + x]) continue;
        const c00 = y * W + x;
        corners[c00] = 1;
        corners[c00 + 1] = 1;
        corners[c00 + W] = 1;
        corners[c00 + W + 1] = 1;
      }
    }

    // Build edges by marching squares on each cell (x in [0..width-1], y in [0..height-1])
    // We use the binary corner grid; an edge exists between two cell-corner points
    // where corner values differ.
    const edges = new Map(); // key "x,y" -> array of neighbor keys
    const addEdge = (ax, ay, bx, by) => {
      const ka = ax + ',' + ay, kb = bx + ',' + by;
      if (!edges.has(ka)) edges.set(ka, []);
      if (!edges.has(kb)) edges.set(kb, []);
      edges.get(ka).push([bx, by]);
      edges.get(kb).push([ax, ay]);
    };

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const c00 = corners[y * W + x];
        const c10 = corners[y * W + x + 1];
        const c01 = corners[(y + 1) * W + x];
        const c11 = corners[(y + 1) * W + x + 1];
        // marching squares: connect midpoints of cell edges where corners differ
        // For binary 0/1 we get straight segments along cell edges.
        // Using corner coordinates directly (pixel-corner lattice):
        if (c00 !== c10) addEdge(x + 0, y + 0.5, x + 1, y + 0.5);       // top edge? actually horizontal
        // Simpler & robust: treat each mask pixel as unit square; emit its boundary edges
        // and cancel shared edges. Let's do that instead — cleaner topology.
      }
    }

    // --- Simpler, topology-safe approach: edge cancellation on pixel squares ---
    const edgeSet = new Map(); // undirected edge key -> count
    const edgeKey = (x1, y1, x2, y2) => {
      if (x1 > x2 || (x1 === x2 && y1 > y2)) { const t = x1; x1 = x2; x2 = t; const u = y1; y1 = y2; y2 = u; }
      return x1 + ',' + y1 + '|' + x2 + ',' + y2;
    };
    const toggleEdge = (x1, y1, x2, y2) => {
      const k = edgeKey(x1, y1, x2, y2);
      if (edgeSet.has(k)) edgeSet.delete(k); else edgeSet.set(k, [x1, y1, x2, y2]);
    };

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!mask[y * width + x]) continue;
        // top edge of pixel (x,y): corners (x,y)-(x+1,y)
        toggleEdge(x, y, x + 1, y);
        // bottom
        toggleEdge(x, y + 1, x + 1, y + 1);
        // left
        toggleEdge(x, y, x, y + 1);
        // right
        toggleEdge(x + 1, y, x + 1, y + 1);
      }
    }

    // Build adjacency
    const adj = new Map();
    const nodeKey = (x, y) => x + ',' + y;
    for (const [, e] of edgeSet) {
      const [x1, y1, x2, y2] = e;
      const ka = nodeKey(x1, y1), kb = nodeKey(x2, y2);
      if (!adj.has(ka)) adj.set(ka, []);
      if (!adj.has(kb)) adj.set(kb, []);
      adj.get(ka).push(kb);
      adj.get(kb).push(ka);
    }

    // Walk contours
    const visited = new Set();
    const contours = [];
    for (const [startKey] of adj) {
      if (visited.has(startKey)) continue;
      const contour = [];
      let cur = startKey;
      let prev = null;
      const startCoord = startKey.split(',').map(Number);
      while (true) {
        visited.add(cur);
        const [cx, cy] = cur.split(',').map(Number);
        contour.push([cx, cy]);
        const neighbors = adj.get(cur) || [];
        let next = null;
        for (const nb of neighbors) {
          if (nb === prev) continue;
          if (!visited.has(nb)) { next = nb; break; }
        }
        if (!next) {
          // try to close loop
          if (neighbors.includes(startKey) && contour.length > 2) {
            // closed
          }
          break;
        }
        prev = cur;
        cur = next;
      }
      if (contour.length >= 3) contours.push(contour);
    }

    return contours;
  }

  /* ------------------------------------------------------------------ */
  /*  6. CONTOUR SIMPLIFICATION (Ramer-Douglas-Peucker)                 */
  /* ------------------------------------------------------------------ */
  function simplifyContour(points, epsilon) {
    if (points.length < 3) return points.slice();
    const closed = isClosed(points);
    const pts = closed ? points.slice(0, -1) : points.slice();
    if (pts.length < 3) return points.slice();

    const keep = new Uint8Array(pts.length);
    keep[0] = 1; keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];

    while (stack.length) {
      const [a, b] = stack.pop();
      if (b <= a + 1) continue;
      let maxD = -1, maxI = -1;
      const ax = pts[a][0], ay = pts[a][1];
      const bx = pts[b][0], by = pts[b][1];
      for (let i = a + 1; i < b; i++) {
        const d = pointLineDist(pts[i][0], pts[i][1], ax, ay, bx, by);
        if (d > maxD) { maxD = d; maxI = i; }
      }
      if (maxD > epsilon && maxI > 0) {
        keep[maxI] = 1;
        stack.push([a, maxI], [maxI, b]);
      }
    }

    const out = [];
    for (let i = 0; i < pts.length; i++) if (keep[i]) out.push(pts[i]);
    if (closed) out.push(out[0]);
    return out;
  }

  function pointLineDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.sqrt(dist2(px, py, ax, ay));
    let t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = clamp(t, 0, 1);
    const cx = ax + t * dx, cy = ay + t * dy;
    return Math.sqrt(dist2(px, py, cx, cy));
  }

  function isClosed(pts) {
    if (pts.length < 3) return false;
    const a = pts[0], b = pts[pts.length - 1];
    return a[0] === b[0] && a[1] === b[1];
  }

  /* ------------------------------------------------------------------ */
  /*  7. CORNER DETECTION + BÉZIER FITTING (Schneider)                  */
  /* ------------------------------------------------------------------ */
  function detectCorners(pts, angleThresholdDeg) {
    // returns indices of corner points in open polyline (no duplicate end)
    const n = pts.length;
    const corners = [0];
    if (n < 3) return corners;
    const thresh = Math.cos((angleThresholdDeg * Math.PI) / 180);
    for (let i = 1; i < n - 1; i++) {
      const p0 = pts[i - 1], p1 = pts[i], p2 = pts[i + 1];
      const v1x = p1[0] - p0[0], v1y = p1[1] - p0[1];
      const v2x = p2[0] - p1[0], v2y = p2[1] - p1[1];
      const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
      if (l1 === 0 || l2 === 0) continue;
      const cosA = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (cosA > thresh) corners.push(i);
    }
    corners.push(n - 1);
    return corners;
  }

  /**
   * Fit a cubic Bézier chain to a polyline segment [first..last] using
   * Schneider's algorithm (Graphics Gems). Returns array of cubic segments
   * {p0, p1, p2, p3}.
   */
  function fitCubic(pts, first, last, errorTol, out) {
    const n = last - first + 1;
    if (n === 2) {
      // straight line
      const p0 = pts[first], p3 = pts[last];
      const d = Math.sqrt(dist2(p0[0], p0[1], p3[0], p3[1])) / 3;
      out.push({
        p0, p1: [p0[0] + (p3[0] - p0[0]) / 3, p0[1] + (p3[1] - p0[1]) / 3],
        p2: [p0[0] + 2 * (p3[0] - p0[0]) / 3, p0[1] + 2 * (p3[1] - p0[1]) / 3],
        p3,
      });
      return;
    }

    // parameterize by chord length
    const u = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      u[i] = u[i - 1] + Math.sqrt(dist2(pts[first + i - 1][0], pts[first + i - 1][1],
                                        pts[first + i][0], pts[first + i][1]));
    }
    const total = u[n - 1] || 1;
    for (let i = 0; i < n; i++) u[i] /= total;

    // endpoints and tangents
    const p0 = pts[first], p3 = pts[last];
    const t1 = computeTangent(pts, first, Math.min(last, first + 2));
    const t2 = computeTangent(pts, Math.max(first, last - 2), last);

    const bez = generateBezier(pts, first, last, u, t1, t2);

    // max error
    let maxErr = 0, splitIdx = -1;
    for (let i = 1; i < n - 1; i++) {
      const q = evalCubic(bez, u[i]);
      const err = dist2(q[0], q[1], pts[first + i][0], pts[first + i][1]);
      if (err > maxErr) { maxErr = err; splitIdx = first + i; }
    }

    if (maxErr <= errorTol * errorTol || n <= 3) {
      out.push(bez);
      return;
    }

    // split at max error point
    fitCubic(pts, first, splitIdx, errorTol, out);
    fitCubic(pts, splitIdx, last, errorTol, out);
  }

  function computeTangent(pts, i0, i1) {
    const a = pts[i0], b = pts[i1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  }

  function generateBezier(pts, first, last, u, t1, t2) {
    const n = last - first + 1;
    const p0 = pts[first], p3 = pts[last];

    // C matrix for least squares
    const C00 = 0, C01 = 0, C11 = 0;
    let X0 = 0, X1 = 0;
    // Since we fix tangents, use scalar chord lengths
    let A00 = 0, A01 = 0, A11 = 0, B0 = 0, B1 = 0;
    const C = [[0, 0], [0, 0]];
    const X = [0, 0];

    for (let i = 0; i < n; i++) {
      const t = u[i];
      const mt = 1 - t;
      const b0 = mt * mt * mt;
      const b1 = 3 * mt * mt * t;
      const b2 = 3 * mt * t * t;
      const b3 = t * t * t;

      const a1 = [t1[0] * b1, t1[1] * b1];
      const a2 = [t2[0] * b2, t2[1] * b2];

      C[0][0] += a1[0] * a1[0] + a1[1] * a1[1];
      C[0][1] += a1[0] * a2[0] + a1[1] * a2[1];
      C[1][0] = C[0][1];
      C[1][1] += a2[0] * a2[0] + a2[1] * a2[1];

      const px = pts[first + i][0] - (b0 * p0[0] + b1 * p0[0] + b2 * p3[0] + b3 * p3[0]);
      const py = pts[first + i][1] - (b0 * p0[1] + b1 * p0[1] + b2 * p3[1] + b3 * p3[1]);
      X[0] += a1[0] * px + a1[1] * py;
      X[1] += a2[0] * px + a2[1] * py;
    }

    // solve C * alpha = X
    const det = C[0][0] * C[1][1] - C[0][1] * C[1][0];
    let alpha1, alpha2;
    if (Math.abs(det) < 1e-9) {
      alpha1 = alpha2 = Math.sqrt(dist2(p0[0], p0[1], p3[0], p3[1])) / 3;
    } else {
      alpha1 = (C[1][1] * X[0] - C[0][1] * X[1]) / det;
      alpha2 = (C[0][0] * X[1] - C[1][0] * X[0]) / det;
    }
    const segLen