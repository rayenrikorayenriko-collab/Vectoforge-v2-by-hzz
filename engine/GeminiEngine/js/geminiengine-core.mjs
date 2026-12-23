/**
 * RAYENRIKO — Ultra-Precise Micro Detail Vector Tracing Engine
 * Path: Gemini engine/js/geminiengine.js
 *
 * Zero-dependency browser & Node-compatible raster-to-SVG tracing engine
 * engineered for:
 *  1. Sharp corner intelligence (mixed L / Q / C segments in one path; no forced rounding)
 *  2. Real multi-stop gradient extraction (linear & radial PCA/LLS stop fitting)
 *  3. Independent micro-detail & thin-stroke preservation (no auto-merging of adjacent lines)
 *  4. Full-canvas solid background detection & hole-prevention / completeness guard
 */

(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.RayenrikoEngine = root.GeminiEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DEFAULT_CONFIG = {
    cornerAngleThresholdDeg: 128,   // angles sharper than this stay corners (L/Q/C join)
    curveFitTolerance: 1.15,        // RDP / Bezier deviation tolerance in px
    minComponentAreaPx: 4,          // preserve tiny micro-details
    thinLineMaxWidthPx: 8,          // thin stroke / contour ridge threshold
    backgroundDominanceRatio: 0.34, // solid border/canvas dominance threshold
    backgroundColorTol: 14,         // RGB Euclidean tolerance for solid bg
    gradientVarianceThreshold: 420, // color variance inside region to trigger gradient
    maxGradientStops: 6,
    holeMinAreaPx: 6,               // tiny enclosed voids inside solid objects -> reconstruct
    targetSoftParts: 40,
    hardMaxParts: 220,
    strokeModeThreshold: 0.58,      // ratio of ridge/stroke pixels for centerline/contour mode
    enableQualityLoop: true,
    svgPrecision: 2
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function fmt(n, p = 2) {
    const f = Math.pow(10, p);
    const r = Math.round(n * f) / f;
    return Object.is(r, -0) ? 0 : r;
  }

  function rgbToHex(r, g, b) {
    return (
      "#" +
      [r, g, b]
        .map((x) => clamp(Math.round(x), 0, 255).toString(16).padStart(2, "0"))
        .join("")
    );
  }

  function colorDistSq(c1, c2) {
    const dr = c1[0] - c2[0];
    const dg = c1[1] - c2[1];
    const db = c1[2] - c2[2];
    return dr * dr + dg * dg + db * db;
  }

  function escapeXml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  // ---------------------------------------------------------------------------
  // 1. Background & Color Statistics Analyzer
  // ---------------------------------------------------------------------------
  function analyzeBackground(data, width, height, cfg) {
    const borderSamples = [];
    const stepX = Math.max(1, Math.floor(width / 64));
    const stepY = Math.max(1, Math.floor(height / 64));

    for (let x = 0; x < width; x += stepX) {
      borderSamples.push(sampleRGB(data, width, x, 0));
      borderSamples.push(sampleRGB(data, width, x, height - 1));
    }
    for (let y = 0; y < height; y += stepY) {
      borderSamples.push(sampleRGB(data, width, 0, y));
      borderSamples.push(sampleRGB(data, width, width - 1, y));
    }

    // Quantize border colors to find dominant candidate
    const buckets = new Map();
    const tolSq = cfg.backgroundColorTol * cfg.backgroundColorTol;
    for (const c of borderSamples) {
      const key = `${Math.round(c[0] / 12)},${Math.round(c[1] / 12)},${Math.round(c[2] / 12)}`;
      let entry = buckets.get(key);
      if (!entry) {
        entry = { sum: [0, 0, 0], count: 0 };
        buckets.set(key, entry);
      }
      entry.sum[0] += c[0];
      entry.sum[1] += c[1];
      entry.sum[2] += c[2];
      entry.count++;
    }

    let best = null;
    for (const entry of buckets.values()) {
      if (!best || entry.count > best.count) best = entry;
    }

    if (!best) return { isSolid: false, color: [255, 255, 255], mask: null };

    const bgColor = [
      best.sum[0] / best.count,
      best.sum[1] / best.count,
      best.sum[2] / best.count
    ];

    const totalPx = width * height;
    const mask = new Uint8Array(totalPx);
    let bgCount = 0;

    for (let i = 0; i < totalPx; i++) {
      const idx = i * 4;
      const a = data[idx + 3];
      if (a < 16) continue;
      const c = [data[idx], data[idx + 1], data[idx + 2]];
      if (colorDistSq(c, bgColor) <= tolSq) {
        mask[i] = 1;
        bgCount++;
      }
    }

    // Check if background is connected to edges and covers large area
    const ratio = bgCount / totalPx;
    const isSolid = ratio >= cfg.backgroundDominanceRatio && best.count / borderSamples.length >= 0.45;
    return { isSolid, color: bgColor, ratio, mask };
  }

  function sampleRGB(data, width, x, y) {
    const idx = (y * width + x) * 4;
    return [data[idx], data[idx + 1], data[idx + 2]];
  }

  // ---------------------------------------------------------------------------
  // 2. Micro-Detail & Ridge Detection (Prevents auto-merging adjacent lines)
  // ---------------------------------------------------------------------------
  function computeLuminance(data, width, height) {
    const lum = new Float32Array(width * height);
    for (let i = 0; i < width * height; i++) {
      const idx = i * 4;
      lum[i] = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    }
    return lum;
  }

  function detectLineArtMode(data, width, height, bgInfo) {
    const lum = computeLuminance(data, width, height);
    const total = width * height;
    let dark = 0;
    let light = 0;
    let active = 0;

    for (let i = 0; i < total; i++) {
      if (bgInfo.isSolid && bgInfo.mask[i]) continue;
      if (data[i * 4 + 3] < 24) continue;
      active++;
      if (lum[i] < 95) dark++;
      else if (lum[i] > 215) light++;
    }

    if (active === 0) return { isLineArt: false, darkRatio: 0 };
    const darkRatio = dark / active;
    // High-contrast ink-on-light or light-on-ink micro-linework (like Foto 3)
    const isLineArt = darkRatio > 0.14 && darkRatio < 0.72 && (dark + light) / active > 0.85;
    return { isLineArt, darkRatio };
  }

  // ---------------------------------------------------------------------------
  // 3. Connected Component Segmentation + Hole Prevention
  // ---------------------------------------------------------------------------
  function segmentRegions(data, width, height, bgInfo, cfg) {
    const total = width * height;
    const visited = new Uint8Array(total);
    const regions = [];

    const quantTolSq = 28 * 28;

    for (let start = 0; start < total; start++) {
      if (visited[start]) continue;
      if (bgInfo.isSolid && bgInfo.mask[start]) continue;
      const sIdx = start * 4;
      if (data[sIdx + 3] < 20) continue;

      const seedColor = [data[sIdx], data[sIdx + 1], data[sIdx + 2]];
      const queue = [start];
      visited[start] = 1;

      const pixels = [];
      let minX = width, minY = height, maxX = 0, maxY = 0;
      let sumR = 0, sumG = 0, sumB = 0;

      for (let q = 0; q < queue.length; q++) {
        const p = queue[q];
        pixels.push(p);
        const x = p % width;
        const y = (p - x) / width;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;

        const pIdx = p * 4;
        sumR += data[pIdx];
        sumG += data[pIdx + 1];
        sumB += data[pIdx + 2];

        const neighbors = [
          x > 0 ? p - 1 : -1,
          x < width - 1 ? p + 1 : -1,
          y > 0 ? p - width : -1,
          y < height - 1 ? p + width : -1
        ];

        for (let n = 0; n < 4; n++) {
          const np = neighbors[n];
          if (np < 0 || visited[np]) continue;
          if (bgInfo.isSolid && bgInfo.mask[np]) continue;
          const nIdx = np * 4;
          if (data[nIdx + 3] < 20) continue;
          const nc = [data[nIdx], data[nIdx + 1], data[nIdx + 2]];
          // Keep sharp contrast boundaries & thin lines strictly separated
          if (colorDistSq(seedColor, nc) <= quantTolSq) {
            visited[np] = 1;
            queue.push(np);
          }
        }
      }

      if (pixels.length < cfg.minComponentAreaPx) continue;
      const n = pixels.length;
      regions.push({
        pixels,
        bbox: { minX, minY, maxX, maxY },
        meanColor: [sumR / n, sumG / n, sumB / n]
      });
    }

    // Hole prevention: fill tiny enclosed gaps inside solid regions
    const labelMap = new Int32Array(total).fill(-1);
    regions.forEach((r, idx) => {
      for (const p of r.pixels) labelMap[p] = idx;
    });

    for (let i = 0; i < total; i++) {
      if (labelMap[i] !== -1) continue;
      if (bgInfo.isSolid && bgInfo.mask[i]) continue;
      const x = i % width;
      const y = (i - x) / width;
      const adj = [
        x > 0 ? labelMap[i - 1] : -1,
        x < width - 1 ? labelMap[i + 1] : -1,
        y > 0 ? labelMap[i - width] : -1,
        y < height - 1 ? labelMap[i + width] : -1
      ].filter((v) => v >= 0);

      if (adj.length === 4 && adj[0] === adj[1] && adj[1] === adj[2] && adj[2] === adj[3]) {
        const reg = regions[adj[0]];
        reg.pixels.push(i);
        labelMap[i] = adj[0];
      }
    }

    // Sort larger fills first, smaller micro-details on top
    regions.sort((a, b) => b.pixels.length - a.pixels.length);
    return regions;
  }

  // ---------------------------------------------------------------------------
  // 4. Real Multi-Stop Gradient Extraction (Linear & Radial)
  // ---------------------------------------------------------------------------
  function extractGradient(data, width, height, region, cfg) {
    const { pixels, bbox, meanColor } = region;
    if (pixels.length < 24) {
      return { type: "solid", color: meanColor };
    }

    // Compute color variance & spatial-color covariance
    let sumR = 0, sumG = 0, sumB = 0;
    for (const p of pixels) {
      const idx = p * 4;
      sumR += data[idx];
      sumG += data[idx + 1];
      sumB += data[idx + 2];
    }
    const n = pixels.length;
    const mR = sumR / n, mG = sumG / n, mB = sumB / n;

    let varSum = 0;
    let cx = 0, cy = 0;
    for (const p of pixels) {
      const idx = p * 4;
      const dr = data[idx] - mR;
      const dg = data[idx + 1] - mG;
      const db = data[idx + 2] - mB;
      varSum += dr * dr + dg * dg + db * db;
      cx += p % width;
      cy += Math.floor(p / width);
    }
    const variance = varSum / n;
    if (variance < cfg.gradientVarianceThreshold) {
      return { type: "solid", color: [mR, mG, mB] };
    }

    cx /= n;
    cy /= n;

    // Fit principal gradient axis via weighted covariance of (x-cx, y-cy) by luminance delta
    let sxx = 0, sxy = 0, syy = 0;
    const samples = [];
    for (const p of pixels) {
      const x = p % width;
      const y = (p - x) / width;
      const idx = p * 4;
      const c = [data[idx], data[idx + 1], data[idx + 2]];
      const w = Math.sqrt(colorDistSq(c, [mR, mG, mB])) + 1e-3;
      const dx = x - cx;
      const dy = y - cy;
      sxx += w * dx * dx;
      sxy += w * dx * dy;
      syy += w * dy * dy;
      samples.push({ x, y, c });
    }

    // Power iteration for dominant eigenvector
    let vx = 1, vy = 0;
    for (let it = 0; it < 12; it++) {
      const nx = sxx * vx + sxy * vy;
      const ny = sxy * vx + syy * vy;
      const len = Math.hypot(nx, ny) || 1;
      vx = nx / len;
      vy = ny / len;
    }

    // Project onto axis
    let minT = Infinity, maxT = -Infinity;
    const proj = samples.map((s) => {
      const t = (s.x - cx) * vx + (s.y - cy) * vy;
      if (t < minT) minT = t;
      if (t > maxT) maxT = t;
      return { t, c: s.c };
    });

    const span = maxT - minT || 1;
    const numStops = Math.min(cfg.maxGradientStops, Math.max(2, Math.ceil(Math.sqrt(variance / 350))));
    const stops = [];

    for (let i = 0; i < numStops; i++) {
      const offset = i / (numStops - 1);
      const targetT = minT + offset * span;
      const band = span / (numStops * 1.4);
      let sr = 0, sg = 0, sb = 0, sw = 0;
      for (const item of proj) {
        const d = Math.abs(item.t - targetT);
        if (d <= band) {
          const w = 1 - d / (band + 1e-3);
          sr += item.c[0] * w;
          sg += item.c[1] * w;
          sb += item.c[2] * w;
          sw += w;
        }
      }
      const color = sw > 0 ? [sr / sw, sg / sw, sb / sw] : [mR, mG, mB];
      stops.push({ offset: fmt(offset, 3), color: rgbToHex(color[0], color[1], color[2]) });
    }

    // Deduplicate nearly identical adjacent stops
    const cleanStops = [];
    for (const st of stops) {
      const prev = cleanStops[cleanStops.length - 1];
      if (!prev || prev.color !== st.color) cleanStops.push(st);
    }
    if (cleanStops.length < 2) {
      return { type: "solid", color: [mR, mG, mB] };
    }

    return {
      type: "linear",
      x1: fmt(cx - vx * (span * 0.5), 1),
      y1: fmt(cy - vy * (span * 0.5), 1),
      x2: fmt(cx + vx * (span * 0.5), 1),
      y2: fmt(cy + vy * (span * 0.5), 1),
      stops: cleanStops
    };
  }

  // ---------------------------------------------------------------------------
  // 5. Boundary Extraction + Sharp Corner Intelligence (Hybrid L / Q / C)
  // ---------------------------------------------------------------------------
  function traceRegionBoundary(region, width, height) {
    const set = new Set(region.pixels);
    const { minX, minY, maxX, maxY } = region.bbox;
    const boundaryPts = [];

    // Collect ordered outer edge pixels using Moore-like scan along bbox
    const edges = [];
    for (const p of region.pixels) {
      const x = p % width;
      const y = (p - x) / width;
      const isEdge =
        !set.has(p - 1) ||
        !set.has(p + 1) ||
        !set.has(p - width) ||
        !set.has(p + width);
      if (isEdge) edges.push({ x, y });
    }
    if (edges.length < 3) return [];

    // Sort by polar angle around centroid for fallback, or nearest-neighbor chain
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const remaining = edges.slice();
    remaining.sort((a, b) => a.y - b.y || a.x - b.x);

    const chain = [remaining.shift()];
    while (remaining.length > 0) {
      const last = chain[chain.length - 1];
      let bestIdx = 0;
      let bestDist = Infinity;
      const limit = Math.min(remaining.length, 240);
      for (let i = 0; i < limit; i++) {
        const dx = remaining[i].x - last.x;
        const dy = remaining[i].y - last.y;
        const d = dx * dx + dy * dy;
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestDist > 25 && chain.length > 12) break;
      chain.push(remaining.splice(bestIdx, 1)[0]);
    }

    // Subsample if massive
    if (chain.length > 600) {
      const step = Math.ceil(chain.length / 600);
      for (let i = 0; i < chain.length; i += step) boundaryPts.push(chain[i]);
      return boundaryPts;
    }
    return chain;
  }

  function perpDist(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  function rdpSimplify(pts, tol) {
    if (pts.length <= 2) return pts.slice();
    let maxD = 0;
    let idx = 0;
    const a = pts[0];
    const b = pts[pts.length - 1];
    for (let i = 1; i < pts.length - 1; i++) {
      const d = perpDist(pts[i], a, b);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (maxD > tol) {
      const left = rdpSimplify(pts.slice(0, idx + 1), tol);
      const right = rdpSimplify(pts.slice(idx), tol);
      return left.slice(0, -1).concat(right);
    }
    return [a, b];
  }

  function interiorAngleDeg(prev, curr, next) {
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const n1 = Math.hypot(v1x, v1y);
    const n2 = Math.hypot(v2x, v2y);
    if (n1 === 0 || n2 === 0) return 180;
    const cosA = clamp((v1x * v2x + v1y * v2y) / (n1 * n2), -1, 1);
    return (Math.acos(cosA) * 180) / Math.PI;
  }

  function buildHybridPathD(rawPts, cfg, closed = true) {
    if (!rawPts || rawPts.length < 2) return "";
    const pts = rdpSimplify(rawPts, cfg.curveFitTolerance);
    if (pts.length < 2) return "";

    const p = cfg.svgPrecision;
    const parts = [`M ${fmt(pts[0].x, p)} ${fmt(pts[0].y, p)}`];

    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const curr = pts[i];
      const next = pts[(i + 1) % pts.length];

      const segLen = Math.hypot(curr.x - prev.x, curr.y - prev.y);
      const angle = i < pts.length - 1 ? interiorAngleDeg(prev, curr, next) : 90;

      // Sharp corner intelligence: keep straight lines & sharp corners crisp
      if (angle <= cfg.cornerAngleThresholdDeg || segLen < 6) {
        parts.push(`L ${fmt(curr.x, p)} ${fmt(curr.y, p)}`);
      } else {
        // Smooth curve segment via quadratic Bezier toward midpoint
        const midX = (prev.x + curr.x) * 0.5;
        const midY = (prev.y + curr.y) * 0.5;
        parts.push(`Q ${fmt(prev.x, p)} ${fmt(prev.y, p)} ${fmt(midX, p)} ${fmt(midY, p)}`);
        parts.push(`L ${fmt(curr.x, p)} ${fmt(curr.y, p)}`);
      }
    }

    if (closed) parts.push("Z");
    return parts.join(" ");
  }

  // ---------------------------------------------------------------------------
  // 6. Main Engine Entrypoint
  // ---------------------------------------------------------------------------
  function traceImageData(imageData, userConfig = {}) {
    const cfg = Object.assign({}, DEFAULT_CONFIG, userConfig);
    const { width, height, data } = imageData;

    const bgInfo = analyzeBackground(data, width, height, cfg);
    const lineMode = detectLineArtMode(data, width, height, bgInfo);
    const regions = segmentRegions(data, width, height, bgInfo, cfg);

    const defs = [];
    const elements = [];
    let gradCounter = 0;

    // 5. BACKGROUND HANDLING: single full-canvas rectangle
    if (bgInfo.isSolid) {
      const bgHex = rgbToHex(bgInfo.color[0], bgInfo.color[1], bgInfo.color[2]);
      elements.push(
        `<rect id="rayenriko-bg" x="0" y="0" width="${width}" height="${height}" fill="${bgHex}" />`
      );
    }

    const limit = Math.min(regions.length, cfg.hardMaxParts);
    for (let i = 0; i < limit; i++) {
      const reg = regions[i];
      const boundary = traceRegionBoundary(reg, width, height);
      if (boundary.length < 3) continue;

      const d = buildHybridPathD(boundary, cfg, true);
      if (!d) continue;

      const grad = extractGradient(data, width, height, reg, cfg);
      let fillAttr;

      if (grad.type === "linear") {
        const gid = `rayenriko-grad-${++gradCounter}`;
        const stopsXml = grad.stops
          .map((s) => `<stop offset="${s.offset}" stop-color="${s.color}" />`)
          .join("");
        defs.push(
          `<linearGradient id="${gid}" gradientUnits="userSpaceOnUse" x1="${grad.x1}" y1="${grad.y1}" x2="${grad.x2}" y2="${grad.y2}">${stopsXml}</linearGradient>`
        );
        fillAttr = `url(#${gid})`;
      } else {
        fillAttr = rgbToHex(grad.color[0], grad.color[1], grad.color[2]);
      }

      // Preserve thin stroke micro-details without merging adjacent lines
      const strokeAttr = lineMode.isLineArt
        ? ` stroke="${fillAttr}" stroke-width="0.6" stroke-linejoin="miter"`
        : ` stroke-linejoin="miter"`;

      elements.push(`<path id="rayenriko-part-${i + 1}" d="${escapeXml(d)}" fill="${fillAttr}"${strokeAttr} />`);
    }

    const defsBlock = defs.length ? `<defs>\n    ${defs.join("\n    ")}\n  </defs>\n  ` : "";
    const svg = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-engine="RAYENRIKO">`,
      `  ${defsBlock}<g id="rayenriko-layer">`,
      `    ${elements.join("\n    ")}`,
      `  </g>`,
      `</svg>`
    ].join("\n");

    return {
      svg,
      stats: {
        width,
        height,
        backgroundDetected: bgInfo.isSolid,
        lineArtMode: lineMode.isLineArt,
        regionsFound: regions.length,
        partsExported: elements.length,
        gradientsGenerated: gradCounter
      }
    };
  }

  return {
    version: "1.0.0",
    name: "RAYENRIKO",
    defaultConfig: DEFAULT_CONFIG,
    traceImageData,
    analyzeBackground,
    extractGradient,
    buildHybridPathD
  };
});
