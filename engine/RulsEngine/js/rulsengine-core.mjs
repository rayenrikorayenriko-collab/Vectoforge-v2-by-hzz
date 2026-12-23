/*!
 * RAYENRIKO - ULTRA-PRECISE MICRO DETAIL VECTOR TRACING ENGINE
 * rulsengine.js  v1.0.0
 * ------------------------------------------------------------------
 * Image -> SVG vector tracing engine built around the RAYENRIKO priority
 * order (highest first):
 *   1. Complete image integrity (no missing sections, no accidental holes)
 *   2. Maximum similarity to the reference
 *   3. Micro-detail preservation
 *   4. Sharp corners stay sharp, smooth curves stay smooth - inside ONE path
 *   5. Real measured multi-stop gradients (linear / radial)
 *   6. Correct separation of nearby independent objects (thin lines stay apart)
 *   7. Clean, non-jagged geometry
 *   8. Efficient node & vector-part count
 *
 * The original contour is the absolute reference; the engine never
 * reinterprets, stylises or redesigns the artwork.
 *
 * USAGE (browser, sync):
 *   const r = RulsEngine.trace(canvasElOrImageData, { detail: 'ultra' });
 *   document.body.innerHTML = r.svg;
 *
 * USAGE (browser, async):
 *   RulsEngine.traceImage('art.png', { detail: 'high' }).then(r => r.svg);
 *
 * USAGE (node):
 *   const R = require('./js/rulsengine.js');
 *   const r = R.trace({ data: rgba, width, height });
 *   R.qualityCheck({ data: rgba, width, height }, r);   // -> { mad, similarity }
 *
 * API:
 *   trace(source, options)         -> { svg, width, height, stats, shapes, background }
 *   traceImage(urlOrBlob, options) -> Promise<result>
 *   rasterize(result, options)     -> { data, width, height }
 *   qualityCheck(source, result)   -> { mad, similarity, highDiffRatio, worst }
 *   VERSION
 * ------------------------------------------------------------------
 * MIT License.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else if (typeof define === 'function' && define.amd) define([], factory);
  else root.RulsEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERSION = '1.0.0';

  /* ==================================================================
   * 0. MATH / COLOUR HELPERS
   * ================================================================== */
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function fdist(ax, ay, bx, by) { var dx = ax - bx, dy = ay - by; return Math.sqrt(dx * dx + dy * dy); }
  function hypot2(a, b) { return Math.sqrt(a * a + b * b); }

  /* cheap perceptual RGB distance (redmean approximation) */
  function colorDist(r1, g1, b1, r2, g2, b2) {
    var rm = (r1 + r2) * 0.5, dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
    return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
  }
  function colorDist2(r1, g1, b1, r2, g2, b2) { var dr = r1 - r2, dg = g1 - g2, db = b1 - b2; return dr * dr + dg * dg + db * db; }

  function toHex(c) {
    function h(n) { var s = clamp(Math.round(n), 0, 255).toString(16); return s.length < 2 ? '0' + s : s; }
    return '#' + h(c.r) + h(c.g) + h(c.b);
  }
  function nf(n) {
    if (!isFinite(n)) n = 0;
    var r = Math.round(n * 1000) / 1000;
    if (r === Math.round(r)) return String(r);
    return String(r).replace(/0+$/, '').replace(/\.$/, '');
  }
  function polygonArea(poly) { /* signed, screen coords (y down): outer loops are negative */
    var a = 0;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j].x * poly[i].y - poly[i].x * poly[j].y);
    return a / 2;
  }

  /* ------------------------------------------------------------------
   * 0.5 ANTI-ALIAS SUPPRESSION (edge-aware)
   * Photographs and screenshots are anti-aliased: every real edge carries a
   * 1-2px blend ramp. Left alone, that ramp fragments into thousands of thin
   * fringe regions (bad for part count and for micro-detail separation).
   *
   * This pass snaps a pixel to a flanking "plateau" colour ONLY when the pixel
   * genuinely sits *between* two clearly different neighbour colours
   * (d1 + d2 ~= d(edge)). Consequences:
   *   - AA fringe  -> snapped to the nearer real colour  (ramp removed)
   *   - thin line  -> its own neighbours are uniform, no flanking pair exists,
   *                   so the line colour is preserved untouched
   *   - gradient   -> neighbours are near-identical, no flanking pair exists,
   *                   so smooth ramps survive exactly
   * ------------------------------------------------------------------ */
  function suppressAA(data, w, h, opt) {
    var out = new Uint8ClampedArray(data), edgeGap = 16, between = 1.2, x, y;
    var PAIRS = [[-1, 0, 1, 0], [0, -1, 0, 1], [-1, -1, 1, 1], [1, -1, -1, 1]];
    function at(x, y) { return (y * w + x) * 4; }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var p4 = at(x, y);
      if (data[p4 + 3] < opt.alphaThreshold) continue;
      var pr = data[p4], pg = data[p4 + 1], pb = data[p4 + 2], snapped = false;
      for (var pi = 0; pi < 4 && !snapped; pi++) {
        var P = PAIRS[pi];
        var ax = x + P[0], ay = y + P[1], bx = x + P[2], by = y + P[3];
        if (ax < 0 || ay < 0 || ax >= w || ay >= h || bx < 0 || by < 0 || bx >= w || by >= h) continue;
        var a4 = at(ax, ay), b4 = at(bx, by);
        if (data[a4 + 3] < opt.alphaThreshold || data[b4 + 3] < opt.alphaThreshold) continue;
        var dar = data[a4], dag = data[a4 + 1], dab = data[a4 + 2];
        var dbr = data[b4], dbg = data[b4 + 1], dbb = data[b4 + 2];
        var dEdge = colorDist(dar, dag, dab, dbr, dbg, dbb);
        if (dEdge < edgeGap) continue;                 /* the two sides are the same -> not an edge */
        var da = colorDist(pr, pg, pb, dar, dag, dab);
        var db = colorDist(pr, pg, pb, dbr, dbg, dbb);
        if (da + db > dEdge * between) continue;       /* p is not on the blend line -> real colour */
        if (da <= db) { out[p4] = dar; out[p4 + 1] = dag; out[p4 + 2] = dab; }
        else { out[p4] = dbr; out[p4 + 1] = dbg; out[p4 + 2] = dbb; }
        snapped = true;
      }
    }
    return out;
  }

  /* ==================================================================
   * 1. INPUT NORMALISATION
   * ================================================================== */
  function isImageDataLike(s) { return s && s.data && s.width > 0 && s.height > 0 && s.data.length >= s.width * s.height * 4; }

  function toCanvasLike(source) {
    if (!source) throw new Error('RulsEngine.trace: missing source');
    if (isImageDataLike(source)) return { data: source.data, width: source.width | 0, height: source.height | 0 };
    if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
      var ctx = source.getContext('2d');
      var id = ctx.getImageData(0, 0, source.width, source.height);
      return { data: id.data, width: source.width, height: source.height };
    }
    if (typeof ImageData !== 'undefined' && source instanceof ImageData) return { data: source.data, width: source.width, height: source.height };
    if ((typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) ||
        (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) ||
        (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement)) {
      var w = source.naturalWidth || source.videoWidth || source.width;
      var h = source.naturalHeight || source.videoHeight || source.height;
      var c = document.createElement('canvas'); c.width = w; c.height = h;
      var cx = c.getContext('2d'); cx.drawImage(source, 0, 0, w, h);
      var d = cx.getImageData(0, 0, w, h);
      return { data: d.data, width: w, height: h };
    }
    throw new Error('RulsEngine.trace: unsupported source type');
  }

  /* ==================================================================
   * 2. OPTIONS
   * ================================================================== */
  var DETAIL_PRESETS = {
    fast:   { simplifyTolerance: 2.4, curveError: 3.0, cornerAngle: 62, minRegionArea: 3 },
    normal: { simplifyTolerance: 1.8, curveError: 1.7, cornerAngle: 58, minRegionArea: 1 },
    high:   { simplifyTolerance: 1.3, curveError: 1.2, cornerAngle: 56, minRegionArea: 0 },
    ultra:  { simplifyTolerance: 1.0, curveError: 0.9, cornerAngle: 54, minRegionArea: 0 }
  };

  function resolveOptions(o) {
    o = o || {};
    var p = DETAIL_PRESETS[o.detail] || DETAIL_PRESETS.high;
    return {
      detail: o.detail || 'high',
      /* segmentation */
      regionTolerance: o.regionTolerance != null ? o.regionTolerance : 20,      /* local neighbour tolerance */
      regionGlobalTolerance: o.regionGlobalTolerance != null ? o.regionGlobalTolerance : 300, /* drift budget (gradients) */
      connectivity: o.connectivity === 4 ? 4 : 8,
      minRegionArea: o.minRegionArea != null ? o.minRegionArea : p.minRegionArea,
      mergeSimilar: o.mergeSimilar !== false,
      mergeColorTolerance: o.mergeColorTolerance != null ? o.mergeColorTolerance : 7,
      absorbArea: o.absorbArea != null ? o.absorbArea : 6,
      absorbColorTolerance: o.absorbColorTolerance != null ? o.absorbColorTolerance : 110,
      /* geometry */
      simplifyTolerance: o.simplifyTolerance != null ? o.simplifyTolerance : p.simplifyTolerance,
      curveError: o.curveError != null ? o.curveError : p.curveError,
      straightTolerance: o.straightTolerance != null ? o.straightTolerance : Math.max(0.35, p.simplifyTolerance * 0.6),
      cornerAngle: o.cornerAngle != null ? o.cornerAngle : p.cornerAngle,
      /* gradients */
      gradients: o.gradients !== false,
      gradientMinSD: o.gradientMinSD != null ? o.gradientMinSD : 5.0,
      gradientMinR2: o.gradientMinR2 != null ? o.gradientMinR2 : 0.55,
      gradientStops: o.gradientStops != null ? o.gradientStops : 4,
      /* background + io */
      background: o.background || 'auto',
      bgTolerance: o.bgTolerance != null ? o.bgTolerance : 18,
      holeMinArea: o.holeMinArea != null ? o.holeMinArea : 1.0,
      alphaThreshold: o.alphaThreshold != null ? o.alphaThreshold : 16,
      suppressAA: o.suppressAA !== false
    };
  }

  /* shallow copy of options with geometry tolerances overridden (per region) */
  function cloneWithTol(opt, sTol, cErr, strTol) {
    var o = {};
    for (var k in opt) if (Object.prototype.hasOwnProperty.call(opt, k)) o[k] = opt[k];
    o.simplifyTolerance = sTol; o.curveError = cErr; o.straightTolerance = strTol;
    return o;
  }

  /* ==================================================================
   * 3. BACKGROUND DETECTION
   *    uniform border   -> ONE solid full-canvas rect
   *    canvas gradient  -> ONE gradient full-canvas rect
   *    otherwise        -> safety base rect + full region trace
   * ================================================================== */
  function sampleBorder(data, w, h) {
    var ring = clamp(Math.round(Math.min(w, h) * 0.012), 1, 4), px = [];
    function push(x, y) { var i = (y * w + x) * 4; px.push([data[i], data[i + 1], data[i + 2], data[i + 3]]); }
    for (var x = 0; x < w; x++) for (var r = 0; r < ring; r++) { push(x, r); push(x, h - 1 - r); }
    for (var y = 0; y < h; y++) for (var r2 = 0; r2 < ring; r2++) { push(r2, y); push(w - 1 - r2, y); }
    return px;
  }

  function detectBackground(data, w, h, opt) {
    if (opt.background === 'trace') return { mode: 'complex' };
    var border = sampleBorder(data, w, h), n = border.length, i;
    var sr = 0, sg = 0, sb = 0, sa = 0;
    for (i = 0; i < n; i++) { sr += border[i][0]; sg += border[i][1]; sb += border[i][2]; sa += border[i][3]; }
    sr /= n; sg /= n; sb /= n; sa /= n;
    var varr = 0, varg = 0, varb = 0, mind = 1e9, maxd = -1e9;
    for (i = 0; i < n; i++) {
      varr += (border[i][0] - sr) * (border[i][0] - sr);
      varg += (border[i][1] - sg) * (border[i][1] - sg);
      varb += (border[i][2] - sb) * (border[i][2] - sb);
      var lum = 0.299 * border[i][0] + 0.587 * border[i][1] + 0.114 * border[i][2];
      if (lum < mind) mind = lum; if (lum > maxd) maxd = lum;
    }
    var sd = Math.sqrt(Math.max(varr, varg, varb) / n);
    var transparent = sa / 255 < 0.6;

    if (opt.background === 'rect' || sd <= opt.bgTolerance) return { mode: 'uniform', color: { r: sr, g: sg, b: sb }, transparent: transparent };

    var g = fitGradientFromData(data, w, h, null, opt);
    if (g && g.type !== 'flat' && g.r2 > 0.93 && (maxd - mind) > 8) return { mode: 'gradient', gradient: g, transparent: transparent };

    return { mode: 'complex', transparent: transparent };
  }

  /* ==================================================================
   * 4. REGION GROWING SEGMENTATION
   *    Grows colour-continuous regions so a smooth gradient becomes ONE
   *    region (instead of colour-band patches) while sharp edges stay
   *    hard boundaries (so neighbouring thin lines never merge).
   * ================================================================== */
  function segmentRegions(data, w, h, dropMask, opt) {
    var N = w * h;
    var label = new Int32Array(N).fill(-1);
    var visited = new Uint8Array(N);
    var i;
    if (dropMask) { for (i = 0; i < N; i++) if (dropMask[i]) visited[i] = 1; }
    var regions = [];
    var stack = new Int32Array(N);
    var alpha = opt.alphaThreshold;
    var nbr = opt.connectivity === 4
      ? [[0, -1], [-1, 0], [1, 0], [0, 1]]
      : [[0, -1], [-1, 0], [1, 0], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
    var localTol = opt.regionTolerance, globalTol = opt.regionGlobalTolerance;

    for (var p = 0; p < N; p++) {
      if (visited[p]) continue;
      var p4 = p * 4;
      if (data[p4 + 3] < alpha) { visited[p] = 1; continue; }
      var rid = regions.length;
      var sr = data[p4], sg = data[p4 + 1], sb = data[p4 + 2], cnt = 1;
      var pixels = [p];
      var x0 = p % w, x1 = x0, y0 = (p / w) | 0, y1 = y0;
      visited[p] = 1; label[p] = rid;
      var sp = 0; stack[sp++] = p;
      while (sp > 0) {
        var cur = stack[--sp], c4 = cur * 4;
        var cx = cur % w, cy = (cur / w) | 0;
        if (cx < x0) x0 = cx; if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
        var mr = sr / cnt, mg = sg / cnt, mb = sb / cnt;
        for (var k = 0; k < nbr.length; k++) {
          var nx = cx + nbr[k][0], ny = cy + nbr[k][1];
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          var np = ny * w + nx;
          if (visited[np]) continue;
          var j4 = np * 4;
          if (data[j4 + 3] < alpha) { visited[np] = 1; continue; }
          var dl = colorDist(data[j4], data[j4 + 1], data[j4 + 2], data[c4], data[c4 + 1], data[c4 + 2]);
          if (dl > localTol) continue;
          if (globalTol > 0) {
            var dg = colorDist(data[j4], data[j4 + 1], data[j4 + 2], mr, mg, mb);
            if (dg > globalTol) continue;
          }
          visited[np] = 1; label[np] = rid;
          pixels.push(np);
          sr += data[j4]; sg += data[j4 + 1]; sb += data[j4 + 2]; cnt++;
          stack[sp++] = np;
        }
      }
      regions.push({ label: rid, pixels: pixels, area: cnt, bbox: { x0: x0, y0: y0, x1: x1, y1: y1 }, mean: { r: sr / cnt, g: sg / cnt, b: sb / cnt } });
    }
    return { label: label, regions: regions };
  }

  /* merge adjacent regions whose mean colours are nearly identical */
  function mergeRegions(seg, w, h, opt) {
    var regions = seg.regions, label = seg.label, n = regions.length;
    if (n < 2) return;
    var parent = new Int32Array(n);
    for (var i = 0; i < n; i++) parent[i] = i;
    function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }

    var adj = new Map();
    for (var p = 0; p < label.length; p++) {
      var a = label[p]; if (a < 0) continue;
      var x = p % w, y = (p / w) | 0;
      if (x + 1 < w) { var b = label[p + 1]; if (b >= 0 && b !== a) { var k1 = a < b ? a + '_' + b : b + '_' + a; adj.set(k1, [a, b]); } }
      if (y + 1 < h) { var c = label[p + w]; if (c >= 0 && c !== a) { var k2 = a < c ? a + '_' + c : c + '_' + a; adj.set(k2, [a, c]); } }
    }
    var tol = opt.mergeColorTolerance;
    adj.forEach(function (pair) {
      var A = regions[pair[0]], B = regions[pair[1]];
      if (colorDist(A.mean.r, A.mean.g, A.mean.b, B.mean.r, B.mean.g, B.mean.b) < tol) {
        var ra = find(A.label), rb = find(B.label);
        if (ra !== rb) parent[rb] = ra;
      }
    });

    var groups = new Map();
    for (i = 0; i < n; i++) {
      var r = find(i);
      var g = groups.get(r);
      if (!g) { g = { pixels: [], sr: 0, sg: 0, sb: 0, cnt: 0, x0: 1e9, y0: 1e9, x1: -1, y1: -1 }; groups.set(r, g); }
      var R = regions[i];
      for (var k = 0; k < R.pixels.length; k++) g.pixels.push(R.pixels[k]);
      g.sr += R.mean.r * R.area; g.sg += R.mean.g * R.area; g.sb += R.mean.b * R.area; g.cnt += R.area;
      if (R.bbox.x0 < g.x0) g.x0 = R.bbox.x0; if (R.bbox.y0 < g.y0) g.y0 = R.bbox.y0;
      if (R.bbox.x1 > g.x1) g.x1 = R.bbox.x1; if (R.bbox.y1 > g.y1) g.y1 = R.bbox.y1;
    }
    var groupArr = [];
    groups.forEach(function (g) { groupArr.push(g); });
    groupArr.sort(function (A, B) { return B.cnt - A.cnt; });
    var newRegions = [];
    for (i = 0; i < groupArr.length; i++) {
      var gp = groupArr[i];
      newRegions.push({
        label: i, pixels: gp.pixels, area: gp.cnt,
        bbox: { x0: gp.x0, y0: gp.y0, x1: gp.x1, y1: gp.y1 },
        mean: { r: gp.sr / gp.cnt, g: gp.sg / gp.cnt, b: gp.sb / gp.cnt }
      });
      gp.newIndex = i;
    }
    /* keep seg.label in sync with the merged region indices */
    var rootToNew = [];
    groups.forEach(function (gp, rootKey) { rootToNew[rootKey] = gp.newIndex; });
    for (i = 0; i < seg.label.length; i++) if (seg.label[i] >= 0) seg.label[i] = rootToNew[find(seg.label[i])];
    seg.regions = newRegions;
  }

  /* Absorb tiny speckle regions into their closest-colour neighbour.
     Region growing (and anti-alias) can leave 1-2px islands next to a bigger
     region of the same colour. Dropping them would create holes; the integrity
     rule says reabsorb them instead. Only regions smaller than absorbArea are
     touched, and only when a neighbour's colour is within absorbColorTolerance,
     so genuine small details of a distinct colour survive untouched. */
  function absorbSmallRegions(seg, w, h, opt) {
    var regions = seg.regions, label = seg.label, n = regions.length;
    if (n < 2 || !(opt.absorbArea > 0)) return;
    var parent = new Int32Array(n), i;
    for (i = 0; i < n; i++) parent[i] = i;
    function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
    var nbrs = new Array(n);
    function link(a, b) {
      if (a < 0 || b < 0 || a === b) return;
      if (!nbrs[a]) nbrs[a] = []; if (nbrs[a].indexOf(b) < 0) nbrs[a].push(b);
      if (!nbrs[b]) nbrs[b] = []; if (nbrs[b].indexOf(a) < 0) nbrs[b].push(a);
    }
    var DELTAS = [[1, 0], [0, 1], [1, 1], [-1, 1]];
    for (var p = 0; p < label.length; p++) {
      var a = label[p]; if (a < 0) continue;
      var x = p % w, y = (p / w) | 0;
      for (var d = 0; d < DELTAS.length; d++) {
        var nx = x + DELTAS[d][0], ny = y + DELTAS[d][1];
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        var b = label[ny * w + nx]; if (b >= 0 && b !== a) link(a, b);
      }
    }
    var order = [];
    for (i = 0; i < n; i++) order.push(i);
    order.sort(function (A, B) { return regions[A].area - regions[B].area; });
    for (var oi = 0; oi < order.length; oi++) {
      var r = order[oi], R = regions[r];
      if (R.area >= opt.absorbArea) break;
      var list = nbrs[r]; if (!list) continue;
      var rootR = find(r), bestRoot = -1, bestD = 1e9;
      for (var li = 0; li < list.length; li++) {
        var root = find(list[li]);
        if (root === rootR) continue;
        var dc = colorDist(R.mean.r, R.mean.g, R.mean.b, regions[root].mean.r, regions[root].mean.g, regions[root].mean.b);
        if (dc < bestD) { bestD = dc; bestRoot = root; }
      }
      if (bestRoot >= 0 && bestD <= opt.absorbColorTolerance) parent[rootR] = bestRoot;
    }

    /* Phase 2 - residual speckle reconstruction.
       A tiny region that found no colour-compatible neighbour is anti-alias
       residue sitting next to a region of a *different* colour (e.g. a 2px
       blend patch tucked into a convex corner or a sharp vertex). Rather than
       leave a floating colour patch - or worse, drop it and open a hole - the
       spec says "reconstruct it using the closest visually appropriate colour":
       absorb it into the NEAREST labelled region by proximity, so the corner /
       tip is restored and nothing is lost. The target must itself be a real
       region (area >= absorbArea) so specks never chain onto each other. */
    var maxR = 10;
    for (var oi2 = 0; oi2 < order.length; oi2++) {
      var rr = order[oi2], RR = regions[rr];
      if (RR.area >= opt.absorbArea) break;
      if (find(rr) !== rr) continue;                 /* already merged in phase 1 */
      var bb = RR.bbox, found2 = -1;
      for (var ring = 1; ring <= maxR && found2 < 0; ring++) {
        var rx0 = bb.x0 - ring, ry0 = bb.y0 - ring, rx1 = bb.x1 + ring, ry1 = bb.y1 + ring;
        for (var byy = ry0; byy <= ry1 && found2 < 0; byy++) {
          if (byy < 0 || byy >= h) continue;
          var onY = (byy === ry0 || byy === ry1);
          for (var bxx = rx0; bxx <= rx1; bxx++) {
            if (bxx < 0 || bxx >= w) continue;
            if (!onY && bxx !== rx0 && bxx !== rx1) { bxx = rx1 - 1; continue; } /* jump to right edge */
            var lb = label[byy * w + bxx];
            if (lb < 0 || lb === rr) continue;
            var rootCand = find(lb);
            if (rootCand === rr) continue;
            if (regions[rootCand].area < opt.absorbArea) continue;  /* never chain specks */
            found2 = rootCand;
            break;
          }
        }
      }
      if (found2 >= 0) parent[rr] = found2;
    }

    /* rebuild */
    var groups = new Map();
    for (i = 0; i < n; i++) {
      var root2 = find(i), g = groups.get(root2);
      if (!g) { g = { pixels: [], sr: 0, sg: 0, sb: 0, cnt: 0, x0: 1e9, y0: 1e9, x1: -1, y1: -1 }; groups.set(root2, g); }
      var Rr = regions[i];
      for (var k = 0; k < Rr.pixels.length; k++) g.pixels.push(Rr.pixels[k]);
      g.sr += Rr.mean.r * Rr.area; g.sg += Rr.mean.g * Rr.area; g.sb += Rr.mean.b * Rr.area; g.cnt += Rr.area;
      if (Rr.bbox.x0 < g.x0) g.x0 = Rr.bbox.x0; if (Rr.bbox.y0 < g.y0) g.y0 = Rr.bbox.y0;
      if (Rr.bbox.x1 > g.x1) g.x1 = Rr.bbox.x1; if (Rr.bbox.y1 > g.y1) g.y1 = Rr.bbox.y1;
    }
    var oldToNew = new Int32Array(n);
    var newRegions = [];
    groups.forEach(function (g, root3) {
      var idx = newRegions.length;
      newRegions.push({
        label: idx, pixels: g.pixels, area: g.cnt,
        bbox: { x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1 },
        mean: { r: g.sr / g.cnt, g: g.sg / g.cnt, b: g.sb / g.cnt }
      });
      oldToNew[root3] = idx;
    });
    for (i = 0; i < n; i++) oldToNew[i] = oldToNew[find(i)];
    for (var q = 0; q < label.length; q++) if (label[q] >= 0) label[q] = oldToNew[label[q]];
    newRegions.sort(function (A, B) { return B.area - A.area; });
    for (i = 0; i < newRegions.length; i++) newRegions[i].label = i;
    seg.regions = newRegions;
  }

  /* ==================================================================
   * 5. GRADIENT FITTING (real measured multi-stop gradients)
   * ================================================================== */
  function meanColorOf(samples) {
    var n = samples.length, r = 0, g = 0, b = 0;
    for (var i = 0; i < n; i++) { r += samples[i].r; g += samples[i].g; b += samples[i].b; }
    return { r: r / n, g: g / n, b: b / n };
  }
  function evalStops(stops, t) {
    if (!stops.length) return { r: 0, g: 0, b: 0 };
    if (t <= stops[0].offset) return stops[0];
    if (t >= stops[stops.length - 1].offset) return stops[stops.length - 1];
    for (var i = 0; i < stops.length - 1; i++) {
      var a = stops[i], b = stops[i + 1];
      if (t >= a.offset && t <= b.offset) {
        var f = (t - a.offset) / Math.max(1e-9, b.offset - a.offset);
        return { r: a.r + (b.r - a.r) * f, g: a.g + (b.g - a.g) * f, b: a.b + (b.b - a.b) * f };
      }
    }
    return stops[stops.length - 1];
  }
  function dedupeStops(stops) {
    if (stops.length < 2) return stops;
    stops.sort(function (a, b) { return a.offset - b.offset; });
    var out = [stops[0]];
    for (var i = 1; i < stops.length; i++) {
      var p = out[out.length - 1];
      if (colorDist2(p.r, p.g, p.b, stops[i].r, stops[i].g, stops[i].b) < 9 && Math.abs(stops[i].offset - p.offset) < 0.12) continue;
      out.push(stops[i]);
    }
    if (out.length === 1) out.push({ offset: 1, r: out[0].r, g: out[0].g, b: out[0].b });
    return out;
  }

  function fitGradientFromSamples(samples, opt) {
    var n = samples.length;
    if (n < 8) return { type: 'flat', color: meanColorOf(samples) };
    var i, mr = 0, mg = 0, mb = 0, mx = 0, my = 0;
    for (i = 0; i < n; i++) { mr += samples[i].r; mg += samples[i].g; mb += samples[i].b; mx += samples[i].x; my += samples[i].y; }
    mr /= n; mg /= n; mb /= n; mx /= n; my /= n;
    var varr = 0, varg = 0, varb = 0;
    for (i = 0; i < n; i++) {
      varr += (samples[i].r - mr) * (samples[i].r - mr);
      varg += (samples[i].g - mg) * (samples[i].g - mg);
      varb += (samples[i].b - mb) * (samples[i].b - mb);
    }
    var sd = Math.sqrt(Math.max(varr, varg, varb) / n);
    var meanFlat = { r: mr, g: mg, b: mb };
    if (sd < opt.gradientMinSD) return { type: 'flat', color: meanFlat };

    /* ---- linear model (least-squares plane per channel -> shared axis) ---- */
    var Sxx = 0, Sxy = 0, Syy = 0, Srx = 0, Sry = 0, Sgx = 0, Sgy = 0, Sbx = 0, Sby = 0;
    for (i = 0; i < n; i++) {
      var dx = samples[i].x - mx, dy = samples[i].y - my;
      Sxx += dx * dx; Sxy += dx * dy; Syy += dy * dy;
      var dr = samples[i].r - mr, dg = samples[i].g - mg, db = samples[i].b - mb;
      Srx += dx * dr; Sry += dy * dr; Sgx += dx * dg; Sgy += dy * dg; Sbx += dx * db; Sby += dy * db;
    }
    var det = Sxx * Syy - Sxy * Sxy;
    var lin = { r2: -1, type: 'flat' };
    if (Math.abs(det) > 1e-6) {
      function solve(sxd, syd) { return { b: (sxd * Syy - syd * Sxy) / det, c: (Sxx * syd - Sxy * sxd) / det }; }
      var kr = solve(Srx, Sry), kg = solve(Sgx, Sgy), kb = solve(Sbx, Sby);
      var dirx = kr.b * Math.abs(kr.b) + kg.b * Math.abs(kg.b) + kb.b * Math.abs(kb.b);
      var diry = kr.c * Math.abs(kr.c) + kg.c * Math.abs(kg.c) + kb.c * Math.abs(kb.c);
      var dl = hypot2(dirx, diry);
      if (dl > 1e-6) {
        dirx /= dl; diry /= dl;
        var tmin = 1e18, tmax = -1e18;
        for (i = 0; i < n; i++) {
          var t = (samples[i].x - mx) * dirx + (samples[i].y - my) * diry;
          samples[i].t = t; if (t < tmin) tmin = t; if (t > tmax) tmax = t;
        }
        var rng = tmax - tmin;
        if (rng > 1e-6) {
          var ks = clamp(opt.gradientStops, 2, 6), bins = [], cnts = [], k;
          for (k = 0; k < ks; k++) { bins.push({ r: 0, g: 0, b: 0, t: 0 }); cnts.push(0); }
          for (i = 0; i < n; i++) {
            var bi = clamp(Math.round((samples[i].t - tmin) / rng * (ks - 1)), 0, ks - 1);
            bins[bi].r += samples[i].r; bins[bi].g += samples[i].g; bins[bi].b += samples[i].b; bins[bi].t += samples[i].t; cnts[bi]++;
          }
          var stops = [], k2;
          for (k2 = 0; k2 < ks; k2++) {
            if (!cnts[k2]) continue;
            stops.push({ offset: clamp((bins[k2].t / cnts[k2] - tmin) / rng, 0, 1), r: bins[k2].r / cnts[k2], g: bins[k2].g / cnts[k2], b: bins[k2].b / cnts[k2] });
          }
          /* anchor both ends with the true extreme colours (bin means stop
             short of offset 0 / 1, which would otherwise lighten/darken the
             gradient's corners away from the source's real colours) */
          var loCut = tmin + rng * 0.1, hiCut = tmax - rng * 0.1, lr = 0, lg = 0, lb = 0, ln = 0, hr = 0, hg = 0, hb = 0, hn = 0;
          for (i = 0; i < n; i++) {
            if (samples[i].t <= loCut) { lr += samples[i].r; lg += samples[i].g; lb += samples[i].b; ln++; }
            if (samples[i].t >= hiCut) { hr += samples[i].r; hg += samples[i].g; hb += samples[i].b; hn++; }
          }
          if (ln) stops.push({ offset: 0, r: lr / ln, g: lg / ln, b: lb / ln });
          if (hn) stops.push({ offset: 1, r: hr / hn, g: hg / hn, b: hb / hn });
          stops = dedupeStops(stops);
          var sse = 0, sst = 0;
          for (i = 0; i < n; i++) {
            var c = evalStops(stops, (samples[i].t - tmin) / rng);
            sse += colorDist2(samples[i].r, samples[i].g, samples[i].b, c.r, c.g, c.b);
            sst += colorDist2(samples[i].r, samples[i].g, samples[i].b, mr, mg, mb);
          }
          lin = {
            r2: sst > 1e-9 ? 1 - sse / sst : 0, type: 'linear', stops: stops,
            coords: { x1: mx + dirx * tmin, y1: my + diry * tmin, x2: mx + dirx * tmax, y2: my + diry * tmax }
          };
        }
      }
    }

    /* ---- radial model ---- */
    var rad = { r2: -1, type: 'flat' };
    var wsum = 0, cx = 0, cy = 0;
    for (i = 0; i < n; i++) {
      var wgt = Math.abs(samples[i].r - mr) + Math.abs(samples[i].g - mg) + Math.abs(samples[i].b - mb);
      wsum += wgt; cx += samples[i].x * wgt; cy += samples[i].y * wgt;
    }
    if (wsum > 1e-6) {
      cx /= wsum; cy /= wsum;
      var rmin = 1e18, rmax = -1e18;
      for (i = 0; i < n; i++) { samples[i].rr = fdist(samples[i].x, samples[i].y, cx, cy); if (samples[i].rr < rmin) rmin = samples[i].rr; if (samples[i].rr > rmax) rmax = samples[i].rr; }
      var rrg = rmax - rmin;
      if (rrg > 1e-6) {
        var ksr = clamp(opt.gradientStops, 2, 6), br = [], cr = [], k3;
        for (k3 = 0; k3 < ksr; k3++) { br.push({ r: 0, g: 0, b: 0, rr: 0 }); cr.push(0); }
        for (i = 0; i < n; i++) {
          var ix = clamp(Math.round((samples[i].rr - rmin) / rrg * (ksr - 1)), 0, ksr - 1);
          br[ix].r += samples[i].r; br[ix].g += samples[i].g; br[ix].b += samples[i].b; br[ix].rr += samples[i].rr; cr[ix]++;
        }
        var rstops = [], k4;
        for (k4 = 0; k4 < ksr; k4++) {
          if (!cr[k4]) continue;
          rstops.push({ offset: clamp((br[k4].rr / cr[k4] - rmin) / rrg, 0, 1), r: br[k4].r / cr[k4], g: br[k4].g / cr[k4], b: br[k4].b / cr[k4] });
        }
        /* anchor centre + outer edge with the true extreme colours */
        var irLo = rmin + rrg * 0.1, irHi = rmax - rrg * 0.1, ir0r = 0, ir0g = 0, ir0b = 0, ir0n = 0, ir1r = 0, ir1g = 0, ir1b = 0, ir1n = 0;
        for (i = 0; i < n; i++) {
          if (samples[i].rr <= irLo) { ir0r += samples[i].r; ir0g += samples[i].g; ir0b += samples[i].b; ir0n++; }
          if (samples[i].rr >= irHi) { ir1r += samples[i].r; ir1g += samples[i].g; ir1b += samples[i].b; ir1n++; }
        }
        if (ir0n) rstops.push({ offset: 0, r: ir0r / ir0n, g: ir0g / ir0n, b: ir0b / ir0n });
        if (ir1n) rstops.push({ offset: 1, r: ir1r / ir1n, g: ir1g / ir1n, b: ir1b / ir1n });
        rstops = dedupeStops(rstops);
        var sse2 = 0, sst2 = 0;
        for (i = 0; i < n; i++) {
          var c2 = evalStops(rstops, (samples[i].rr - rmin) / rrg);
          sse2 += colorDist2(samples[i].r, samples[i].g, samples[i].b, c2.r, c2.g, c2.b);
          sst2 += colorDist2(samples[i].r, samples[i].g, samples[i].b, mr, mg, mb);
        }
        rad = { r2: sst2 > 1e-9 ? 1 - sse2 / sst2 : 0, type: 'radial', stops: rstops, coords: { cx: cx, cy: cy, r: rmax } };
      }
    }

    var best = lin.r2 >= rad.r2 ? lin : rad;
    if (best.r2 < opt.gradientMinR2) return { type: 'flat', color: meanFlat };
    return best;
  }

  function fitGradientFromData(data, w, h, bbox, opt) {
    var x0 = bbox ? bbox.x0 : 0, y0 = bbox ? bbox.y0 : 0, x1 = bbox ? bbox.x1 : w - 1, y1 = bbox ? bbox.y1 : h - 1;
    var step = Math.max(1, Math.round(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 3000)));
    var samples = [];
    for (var y = y0; y <= y1; y += step) for (var x = x0; x <= x1; x += step) {
      var i = (y * w + x) * 4;
      if (data[i + 3] < opt.alphaThreshold) continue;
      samples.push({ x: x, y: y, r: data[i], g: data[i + 1], b: data[i + 2] });
    }
    return fitGradientFromSamples(samples, opt);
  }

  /* ==================================================================
   * 6. BOUNDARY TRACING (crack following, interior kept on the left)
   * ================================================================== */
  function traceMaskLoops(mask, w, h, bbox) {
    var x0 = bbox.x0, y0 = bbox.y0, x1 = bbox.x1, y1 = bbox.y1, vw = w + 1;
    var fromMap = new Map();
    function vid(vx, vy) { return vy * vw + vx; }
    function addEdge(aX, aY, bX, bY) {
      var k = vid(aX, aY), arr = fromMap.get(k);
      if (!arr) { arr = []; fromMap.set(k, arr); }
      arr.push({ to: vid(bX, bY), ox: aX, oy: aY, tx: bX, ty: bY, used: false });
    }
    function inside(x, y) { return (x < 0 || y < 0 || x >= w || y >= h) ? 0 : mask[y * w + x]; }

    for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) {
      if (!mask[y * w + x]) continue;
      if (!inside(x, y - 1)) addEdge(x + 1, y, x, y);         /* top   */
      if (!inside(x + 1, y)) addEdge(x + 1, y + 1, x + 1, y); /* right */
      if (!inside(x, y + 1)) addEdge(x, y + 1, x + 1, y + 1); /* bottom*/
      if (!inside(x - 1, y)) addEdge(x, y, x, y + 1);         /* left  */
    }

    /* collect vertices once, then walk each unused edge into a closed loop */
    var keys = [];
    fromMap.forEach(function (v, k) { keys.push(k); });
    var loops = [];
    for (var ki = 0; ki < keys.length; ki++) {
      var startV = keys[ki], list = fromMap.get(startV), seed = null, s;
      for (s = 0; s < list.length; s++) if (!list[s].used) { seed = s; break; }
      if (seed === null) continue;
      var loop = [], e = list[seed]; e.used = true;
      loop.push([e.ox, e.oy]);
      var curTo = e.to, guard = 0, maxSteps = (w + h) * 8 + 128;
      while (guard++ < maxSteps) {
        loop.push([e.tx, e.ty]);
        if (curTo === startV) break;
        var outs = fromMap.get(curTo);
        if (!outs) break;
        var inX = e.tx - e.ox, inY = e.ty - e.oy;
        var want = [[-inY, inX], [inX, inY], [inY, -inX]];  /* cw turn, straight, ccw turn */
        var best = null;
        for (var ci = 0; ci < want.length && !best; ci++) {
          for (var oi = 0; oi < outs.length; oi++) {
            if (outs[oi].used) continue;
            if (outs[oi].tx - outs[oi].ox === want[ci][0] && outs[oi].ty - outs[oi].oy === want[ci][1]) { best = outs[oi]; break; }
          }
        }
        if (!best) break;
        best.used = true; e = best; curTo = e.to;
      }
      if (loop.length >= 4) loops.push(loop);
    }
    return loops;
  }

  /* ==================================================================
   * 7. POLYGON SIMPLIFICATION + CURVE FITTING (Schneider)
   * ================================================================== */
  function removeCollinear(pts) {
    var out = [], i, n = pts.length;
    for (i = 0; i < n; i++) {
      var p = pts[i];
      /* accept both {x,y} objects and [x,y] arrays (traceMaskLoops output) */
      var px = p.x != null ? p.x : p[0];
      var py = p.y != null ? p.y : p[1];
      if (out.length && out[out.length - 1].x === px && out[out.length - 1].y === py) continue;
      out.push({ x: px, y: py });
    }
    var res = [];
    n = out.length;
    for (i = 0; i < n; i++) {
      var a = out[(i - 1 + n) % n], b = out[i], c = out[(i + 1) % n];
      var cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      if (Math.abs(cross) < 1e-9) continue;
      res.push(b);
    }
    return res.length >= 3 ? res : out;
  }

  function dpIndices(pts, tol) {
    var n = pts.length, keep = new Uint8Array(n);
    keep[0] = 1; keep[n - 1] = 1;
    var stack = [0, n - 1];
    while (stack.length) {
      var j = stack.pop(), i = stack.pop();
      if (j <= i + 1) continue;
      var ax = pts[i].x, ay = pts[i].y, bx = pts[j].x, by = pts[j].y;
      var dx = bx - ax, dy = by - ay, L = hypot2(dx, dy) || 1e-9, maxD = -1, idx = -1;
      for (var k = i + 1; k < j; k++) {
        var d = Math.abs(dx * (pts[k].y - ay) - dy * (pts[k].x - ax)) / L;
        if (d > maxD) { maxD = d; idx = k; }
      }
      if (maxD > tol) { keep[idx] = 1; stack.push(i, idx, idx, j); }
    }
    var out = [];
    for (var m = 0; m < n; m++) if (keep[m]) out.push(pts[m]);
    return out;
  }

  function simplifyClosed(pts, tol) {
    pts = removeCollinear(pts);
    var n = pts.length;
    if (n < 5) return pts;
    var b = 0, maxd = -1, i;
    for (i = 1; i < n; i++) { var d = fdist(pts[0].x, pts[0].y, pts[i].x, pts[i].y); if (d > maxd) { maxd = d; b = i; } }
    var chain1 = pts.slice(0, b + 1);
    var chain2 = pts.slice(b); chain2.push(pts[0]);
    var k1 = dpIndices(chain1, tol), k2 = dpIndices(chain2, tol);
    var out = [];
    for (i = 0; i < k1.length; i++) out.push(k1[i]);
    for (i = 1; i < k2.length - 1; i++) out.push(k2[i]);
    return removeCollinear(out);
  }

  function detectCorners(pts, angleDeg, minSegLen) {
    var n = pts.length, corners = [], thr = angleDeg * Math.PI / 180;
    for (var i = 0; i < n; i++) {
      var p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
      var a1x = p1.x - p0.x, a1y = p1.y - p0.y, a2x = p2.x - p1.x, a2y = p2.y - p1.y;
      var l1 = hypot2(a1x, a1y), l2 = hypot2(a2x, a2y);
      if (l1 < 1e-6 || l2 < 1e-6) continue;
      var dot = clamp((a1x * a2x + a1y * a2y) / (l1 * l2), -1, 1);
      var turn = Math.PI - Math.acos(dot);
      if (turn >= thr && Math.min(l1, l2) >= minSegLen) corners.push(i);
    }
    return corners;
  }

  function vsub(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
  function vadd(a, b) { return { x: a.x + b.x, y: a.y + b.y }; }
  function vmul(a, s) { return { x: a.x * s, y: a.y * s }; }
  function vnorm(a) { var l = hypot2(a.x, a.y) || 1e-9; return { x: a.x / l, y: a.y / l }; }
  function vdot(a, b) { return a.x * b.x + a.y * b.y; }

  function bezOn(ctrl, t) {
    var n = ctrl.length - 1, tmp = [], i;
    for (i = 0; i <= n; i++) tmp.push({ x: ctrl[i].x, y: ctrl[i].y });
    for (var k = 1; k <= n; k++) for (var j = 0; j <= n - k; j++) {
      var s = 1 - t;
      tmp[j].x = s * tmp[j].x + t * tmp[j + 1].x;
      tmp[j].y = s * tmp[j].y + t * tmp[j + 1].y;
    }
    return tmp[0];
  }
  function chordLengthParameterize(pts) {
    var u = [0], i;
    for (i = 1; i < pts.length; i++) u.push(u[i - 1] + fdist(pts[i].x, pts[i].y, pts[i - 1].x, pts[i - 1].y));
    var last = u[u.length - 1] || 1;
    for (i = 0; i < u.length; i++) u[i] /= last;
    return u;
  }
  function B0(u) { var s = 1 - u; return s * s * s; }
  function B1(u) { var s = 1 - u; return 3 * u * s * s; }
  function B2(u) { var s = 1 - u; return 3 * u * u * s; }
  function B3(u) { return u * u * u; }

  function generateBezier(pts, u, t1, t2) {
    var n = pts.length, p0 = pts[0], p3 = pts[n - 1], i;
    var C00 = 0, C01 = 0, C11 = 0, X0 = 0, X1 = 0;
    for (i = 0; i < n; i++) {
      var a0 = vmul(t1, B1(u[i])), a1 = vmul(t2, B2(u[i]));
      C00 += vdot(a0, a0); C01 += vdot(a0, a1); C11 += vdot(a1, a1);
      var tmp = vsub(pts[i], vadd(vmul(p0, B0(u[i]) + B1(u[i])), vmul(p3, B2(u[i]) + B3(u[i]))));
      X0 += vdot(a0, tmp); X1 += vdot(a1, tmp);
    }
    var det = C00 * C11 - C01 * C01, alphaL = 0, alphaR = 0;
    if (Math.abs(det) > 1e-12) { alphaL = (X0 * C11 - X1 * C01) / det; alphaR = (C00 * X1 - C01 * X0) / det; }
    var segLen = fdist(p0.x, p0.y, p3.x, p3.y), eps = 1e-5 * segLen;
    if (alphaL < eps || alphaR < eps || !isFinite(alphaL) || !isFinite(alphaR)) {
      var d = segLen / 3;
      return [p0, vadd(p0, vmul(t1, d)), vadd(p3, vmul(t2, d)), p3];
    }
    return [p0, vadd(p0, vmul(t1, alphaL)), vadd(p3, vmul(t2, alphaR)), p3];
  }

  function computeMaxError(pts, curve, u) {
    var maxD = 0, idx = (pts.length / 2) | 0;
    for (var i = 1; i < pts.length - 1; i++) {
      var p = bezOn(curve, u[i]), d = colorDist2(p.x, p.y, pts[i].x, pts[i].y);
      if (d > maxD) { maxD = d; idx = i; }
    }
    return { error: Math.sqrt(maxD), index: idx };
  }
  function newtonRaphson(curve, P, u) {
    var Q1 = [], Q2 = [], i;
    for (i = 0; i < 3; i++) Q1.push({ x: 3 * (curve[i + 1].x - curve[i].x), y: 3 * (curve[i + 1].y - curve[i].y) });
    for (i = 0; i < 2; i++) Q2.push({ x: 2 * (Q1[i + 1].x - Q1[i].x), y: 2 * (Q1[i + 1].y - Q1[i].y) });
    var qp = bezOn(Q1, u), qpp = bezOn(Q2, u), q = bezOn(curve, u);
    var num = (q.x - P.x) * qp.x + (q.y - P.y) * qp.y;
    var den = qp.x * qp.x + qp.y * qp.y + (q.x - P.x) * qpp.x + (q.y - P.y) * qpp.y;
    if (Math.abs(den) < 1e-12) return u;
    return u - num / den;
  }
  function reparameterize(pts, u, curve) {
    for (var i = 0; i < pts.length; i++) { var nu = newtonRaphson(curve, pts[i], u[i]); u[i] = isFinite(nu) ? clamp(nu, 0, 1) : u[i]; }
    return u;
  }
  function fitCubic(pts, t1, t2, error, out, depth) {
    depth = depth || 0;
    var n = pts.length;
    if (n === 2) {
      var d = fdist(pts[0].x, pts[0].y, pts[1].x, pts[1].y) / 3;
      out.push([pts[0], vadd(pts[0], vmul(t1, d)), vadd(pts[1], vmul(t2, d)), pts[1]]);
      return;
    }
    if (n < 2) return;
    var u = chordLengthParameterize(pts);
    var curve = generateBezier(pts, u, t1, t2);
    var me = computeMaxError(pts, curve, u);
    if (me.error < error || depth > 14) { out.push(curve); return; }
    if (me.error < error * 4) {
      for (var it = 0; it < 4; it++) {
        var uP = reparameterize(pts.slice(), u, curve);
        var c2 = generateBezier(pts, uP, t1, t2), e2 = computeMaxError(pts, c2, uP);
        if (e2.error < me.error) { u = uP; curve = c2; me = e2; } else break;
      }
      if (me.error < error) { out.push(curve); return; }
    }
    var split = clamp(me.index, 1, n - 2), c = pts[split];
    var tCenter = vnorm(vadd(vnorm(vsub(pts[split - 1], c)), vnorm(vsub(pts[split + 1], c))));
    if (!isFinite(tCenter.x) || (tCenter.x === 0 && tCenter.y === 0)) tCenter = vnorm(vsub(pts[split + 1], pts[split - 1]));
    if (!isFinite(tCenter.x) || (tCenter.x === 0 && tCenter.y === 0)) tCenter = { x: -t1.y, y: t1.x };
    fitCubic(pts.slice(0, split + 1), t1, tCenter, error, out, depth + 1);
    fitCubic(pts.slice(split), vmul(tCenter, -1), t2, error, out, depth + 1);
  }
  function straightness(pts) {
    var n = pts.length, a = pts[0], b = pts[n - 1];
    var dx = b.x - a.x, dy = b.y - a.y, L = hypot2(dx, dy) || 1e-9, maxD = 0;
    for (var i = 1; i < n - 1; i++) { var d = Math.abs(dx * (pts[i].y - a.y) - dy * (pts[i].x - a.x)) / L; if (d > maxD) maxD = d; }
    return maxD;
  }
  function fitPolyline(pts, opt, t1opt, t2opt) {
    var n = pts.length;
    if (n < 2) return [];
    if (straightness(pts) <= opt.straightTolerance) return [{ t: 'L', p: pts[n - 1] }];
    var t1 = t1opt || vnorm(vsub(pts[1], pts[0]));
    var t2 = t2opt || vnorm(vsub(pts[n - 2], pts[n - 1]));
    var curves = [];
    fitCubic(pts, t1, t2, opt.curveError, curves, 0);
    var out = [];
    for (var i = 0; i < curves.length; i++) out.push({ t: 'C', c1: curves[i][1], c2: curves[i][2], p: curves[i][3] });
    return out;
  }
  function chainFrom(pts, start, end) {
    var n = pts.length, out = [], i = start;
    for (var g = 0; g <= n + 1; g++) {
      out.push(pts[i % n]);
      if (i % n === end && out.length > 1) break;
      i++;
    }
    return out;
  }

  function contourToPath(pts, opt) {
    if (pts.length < 3) return null;
    var corners = detectCorners(pts, opt.cornerAngle, Math.max(opt.simplifyTolerance * 1.2, 1.0));
    var segs = [], startPt, ci, k;
    if (corners.length === 0) {
      var loopPts = pts.slice(); loopPts.push(pts[0]);
      var t1 = vnorm(vsub(pts[1], pts[pts.length - 1]));
      var t2 = vnorm(vsub(pts[0], pts[pts.length - 2]));
      startPt = pts[0];
      segs = fitPolyline(loopPts, opt, t1, vmul(t2, -1));
      if (segs.length && segs[segs.length - 1].p === pts[0]) segs.pop();
    } else {
      startPt = pts[corners[0]];
      for (ci = 0; ci < corners.length; ci++) {
        var a = corners[ci], b = corners[(ci + 1) % corners.length], chain;
        if (corners.length === 1) chain = pts.slice(a).concat(pts.slice(0, a + 1));
        else chain = chainFrom(pts, a, b);
        if (chain.length < 2) continue;
        var tA = vnorm(vsub(chain[1], chain[0]));
        var tB = vnorm(vsub(chain[chain.length - 2], chain[chain.length - 1]));
        var cs = fitPolyline(chain, opt, tA, tB);
        for (k = 0; k < cs.length; k++) segs.push(cs[k]);
      }
    }
    var d = 'M' + nf(startPt.x) + ' ' + nf(startPt.y);
    for (var s = 0; s < segs.length; s++) {
      var sg = segs[s];
      if (sg.t === 'L') d += 'L' + nf(sg.p.x) + ' ' + nf(sg.p.y);
      else d += 'C' + nf(sg.c1.x) + ' ' + nf(sg.c1.y) + ' ' + nf(sg.c2.x) + ' ' + nf(sg.c2.y) + ' ' + nf(sg.p.x) + ' ' + nf(sg.p.y);
    }
    return d + 'Z';
  }

  /* ==================================================================
   * 8. RASTERIZER (used by the final quality check)
   * ================================================================== */
  function colorAtFill(fill, x, y) {
    if (!fill) return null;
    if (fill.type === 'flat' || fill.type === 'color') return fill.color;
    if (fill.type === 'linear') {
      var c = fill.coords, dx = c.x2 - c.x1, dy = c.y2 - c.y1, L2 = dx * dx + dy * dy || 1e-9;
      return evalStops(fill.stops, clamp(((x - c.x1) * dx + (y - c.y1) * dy) / L2, 0, 1));
    }
    if (fill.type === 'radial') {
      var r = fill.coords.r || 1e-9;
      return evalStops(fill.stops, clamp(fdist(x, y, fill.coords.cx, fill.coords.cy) / r, 0, 1));
    }
    return null;
  }

  function rasterize(shapes, w, h, bgFill, opt) {
    var out = new Uint8ClampedArray(w * h * 3), x, y, i;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      var c = colorAtFill(bgFill, x, y) || { r: 255, g: 255, b: 255 };
      i = (y * w + x) * 3; out[i] = c.r; out[i + 1] = c.g; out[i + 2] = c.b;
    }
    for (var s = 0; s < shapes.length; s++) {
      var shp = shapes[s], polys = shp.polygons, pi, vi;
      var minY = Infinity, maxY = -Infinity;
      for (pi = 0; pi < polys.length; pi++) {
        var poly = polys[pi];
        for (vi = 0; vi < poly.length; vi++) { if (poly[vi].y < minY) minY = poly[vi].y; if (poly[vi].y > maxY) maxY = poly[vi].y; }
      }
      var y0 = clamp(Math.floor(minY), 0, h - 1), y1 = clamp(Math.ceil(maxY), 0, h - 1);
      for (y = y0; y <= y1; y++) {
        var xcross = [], sy = y + 0.5;
        for (pi = 0; pi < polys.length; pi++) {
          poly = polys[pi];
          for (var ei = 0, ej = poly.length - 1; ei < poly.length; ej = ei++) {
            var ay = poly[ej].y, by = poly[ei].y;
            if ((ay <= sy && by > sy) || (by <= sy && ay > sy)) {
              var ax = poly[ej].x, bx = poly[ei].x;
              xcross.push(ax + (sy - ay) / (by - ay) * (bx - ax));
            }
          }
        }
        if (xcross.length < 2) continue;
        xcross.sort(function (a, b) { return a - b; });
        for (var w2 = 0; w2 + 1 < xcross.length; w2 += 2) {
          var xa = clamp(Math.ceil(xcross[w2] - 0.5), 0, w - 1);
          var xb = clamp(Math.floor(xcross[w2 + 1] - 0.5), -1, w - 1);
          for (x = xa; x <= xb; x++) {
            var col = colorAtFill(shp.fill, x + 0.5, sy) || { r: 255, g: 255, b: 255 };
            i = (y * w + x) * 3; out[i] = col.r; out[i + 1] = col.g; out[i + 2] = col.b;
          }
        }
      }
    }
    return { data: out, width: w, height: h };
  }

  /* ==================================================================
   * 9. SVG OUTPUT
   * ================================================================== */
  function gradientDefs(g, id) {
    var stops = g.stops.map(function (st) {
      return '<stop offset="' + nf(clamp(st.offset, 0, 1)) + '" stop-color="' + toHex(st) + '"/>';
    }).join('');
    if (g.type === 'linear') {
      var c = g.coords;
      return '<linearGradient id="' + id + '" gradientUnits="userSpaceOnUse" x1="' + nf(c.x1) + '" y1="' + nf(c.y1) + '" x2="' + nf(c.x2) + '" y2="' + nf(c.y2) + '">' + stops + '</linearGradient>';
    }
    var rc = g.coords;
    return '<radialGradient id="' + id + '" gradientUnits="userSpaceOnUse" cx="' + nf(rc.cx) + '" cy="' + nf(rc.cy) + '" r="' + nf(Math.max(1e-3, rc.r)) + '">' + stops + '</radialGradient>';
  }
  function fillToSvg(fill, defs, idc) {
    if (fill.type === 'flat') return toHex(fill.color);
    var id = 'rg' + (idc.n++);
    defs.push(gradientDefs(fill, id));
    return 'url(#' + id + ')';
  }
  function buildSvg(shapes, bgFill, w, h) {
    var defs = [], idc = { n: 0 }, bgAttr = null;
    if (bgFill) bgAttr = bgFill.type === 'flat' ? toHex(bgFill.color) : fillToSvg(bgFill, defs, idc);
    var body = [];
    for (var i = 0; i < shapes.length; i++) {
      var fill = fillToSvg(shapes[i].fill, defs, idc);
      body.push('<path fill="' + fill + '" fill-rule="evenodd" d="' + shapes[i].d + '"/>');
    }
    var out = [];
    out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" shape-rendering="geometricPrecision">');
    if (defs.length) out.push('<defs>' + defs.join('') + '</defs>');
    if (bgAttr) out.push('<rect x="0" y="0" width="' + w + '" height="' + h + '" fill="' + bgAttr + '"/>');
    out.push(body.join(''));
    out.push('</svg>');
    return out.join('');
  }

  /* ==================================================================
   * 10. MAIN TRACE PIPELINE
   * ================================================================== */
  function trace(source, options) {
    var opt = resolveOptions(options);
    var img = toCanvasLike(source);
    var data = img.data, w = img.width, h = img.height, N = w * h;
    if (opt.suppressAA) data = suppressAA(data, w, h, opt);

    var bg = detectBackground(data, w, h, opt);

    /* ---- background drop mask (solid / gradient backgrounds) ---- */
    var dropMask = new Uint8Array(N);
    var hasBgColor = (bg.mode === 'uniform' || bg.mode === 'gradient');
    var bgc = bg.mode === 'uniform' ? bg.color : null;
    var bgDropTol = opt.bgTolerance * 1.6;
    if (hasBgColor) {
      for (var p = 0; p < N; p++) {
        var i4 = p * 4;
        if (data[i4 + 3] < opt.alphaThreshold) { dropMask[p] = 1; continue; }
        var bc = bgc || colorAtFill(bg.gradient, p % w + 0.5, ((p / w) | 0) + 0.5);
        if (colorDist(data[i4], data[i4 + 1], data[i4 + 2], bc.r, bc.g, bc.b) < bgDropTol) dropMask[p] = 1;
      }
    } else {
      for (var p2 = 0; p2 < N; p2++) if (data[p2 * 4 + 3] < opt.alphaThreshold) dropMask[p2] = 1;
    }

    /* ---- segment (region growing keeps smooth gradients whole) ---- */
    var seg = segmentRegions(data, w, h, dropMask, opt);
    /* merge first, then absorb: absorbing after merging guarantees that
       reabsorbing an anti-alias speck can never bridge two genuinely separate
       objects into one (which would violate the separation rule). */
    if (opt.mergeSimilar) mergeRegions(seg, w, h, opt);
    absorbSmallRegions(seg, w, h, opt);
    var regions = seg.regions;

    /* ---- trace each region ---- */
    var mask = new Uint8Array(N);
    var shapes = [];
    for (var c = 0; c < regions.length; c++) {
      var R = regions[c];
      if (R.area < opt.minRegionArea) continue;
      var pix = R.pixels, k;
      for (k = 0; k < pix.length; k++) mask[pix[k]] = 1;
      /* region "width" ~ 2*area/perimeter: lets us cap the simplification
         tolerance for thin ribbons so their two sides never self-intersect
         (which would otherwise produce lumpy/blobby thin lines), while thick
         shapes still get the full smooth tolerance. */
      var perim = 0;
      for (k = 0; k < pix.length; k++) {
        var pp0 = pix[k], px0 = pp0 % w, py0 = (pp0 / w) | 0;
        if (px0 > 0 && !mask[pp0 - 1]) perim++;
        if (px0 < w - 1 && !mask[pp0 + 1]) perim++;
        if (py0 > 0 && !mask[pp0 - w]) perim++;
        if (py0 < h - 1 && !mask[pp0 + w]) perim++;
      }
      var thinW = perim > 0 ? 2 * R.area / perim : 1e9;
      var cap = Math.max(0.4, thinW * 0.42);
      var rTol = Math.min(opt.simplifyTolerance, cap);
      var rErr = Math.min(opt.curveError, cap);
      var rStr = Math.min(opt.straightTolerance, cap * 0.7);
      var rOpt = thinW * 0.42 < opt.simplifyTolerance ? cloneWithTol(opt, rTol, rErr, rStr) : opt;

      var loops = traceMaskLoops(mask, w, h, R.bbox);
      for (k = 0; k < pix.length; k++) mask[pix[k]] = 0;

      var loopPolys = [];
      for (k = 0; k < loops.length; k++) {
        var poly = simplifyClosed(loops[k], rTol);
        if (poly.length < 3) continue;
        loopPolys.push({ poly: poly, area: polygonArea(poly) });
      }
      if (!loopPolys.length) continue;
      loopPolys.sort(function (A, B) { return A.area - B.area; });
      /* anti-artifact: drop degenerate (zero / sub-pixel area) slivers that would
         otherwise emit single-point or collinear "paths" (e.g. "M157 24L157 24Z").
         A genuine single pixel has area 1.0, so anything under that is residue. */
      if (Math.abs(loopPolys[0].area) < 1.0 || loopPolys[0].poly.length < 3) continue;
      var outer = loopPolys[0], holes = [];
      for (k = 1; k < loopPolys.length; k++) if (Math.abs(loopPolys[k].area) >= opt.holeMinArea) holes.push(loopPolys[k]);

      var outerD = contourToPath(outer.poly, rOpt);
      if (!outerD) continue;
      var d = outerD, polygons = [outer.poly];
      for (k = 0; k < holes.length; k++) {
        var hd = contourToPath(holes[k].poly, rOpt);
        if (hd) { d += hd; polygons.push(holes[k].poly); }
      }
      /* final anti-artifact: a real shape needs >= 3 vertices (2 line/curve
         commands); anything less is a degenerate point path - skip it. */
      if ((d.match(/[LC]/g) || []).length < 2) continue;

      /* ---- colour : real gradient or flat ---- */
      var fill;
      if (opt.gradients && R.area >= 24) {
        var samples = [], stepC = Math.max(1, Math.floor(R.area / 3000));
        for (k = 0; k < pix.length; k += stepC) {
          var pp = pix[k], sp4 = pp * 4;
          samples.push({ x: pp % w, y: (pp / w) | 0, r: data[sp4], g: data[sp4 + 1], b: data[sp4 + 2] });
        }
        var g = fitGradientFromSamples(samples, opt);
        fill = (g.type !== 'flat') ? g : { type: 'flat', color: (g.color || R.mean) };
      } else {
        fill = { type: 'flat', color: R.mean };
      }

      shapes.push({ d: d, fill: fill, polygons: polygons, area: Math.abs(outer.area) || R.area });
    }

    /* ---- background fill ---- */
    var bgFill;
    if (bg.mode === 'uniform') bgFill = { type: 'flat', color: bg.color };
    else if (bg.mode === 'gradient') bgFill = bg.gradient;
    else {
      var hist = new Map();
      var stepH = Math.max(1, Math.floor(N / 20000));
      for (var s2 = 0; s2 < N; s2 += stepH) {
        var s4 = s2 * 4;
        var key = ((data[s4] >> 3) << 10) | ((data[s4 + 1] >> 3) << 5) | (data[s4 + 2] >> 3);
        var e = hist.get(key) || { n: 0, r: 0, g: 0, b: 0 };
        e.n++; e.r += data[s4]; e.g += data[s4 + 1]; e.b += data[s4 + 2]; hist.set(key, e);
      }
      var bestE = null;
      hist.forEach(function (v) { if (!bestE || v.n > bestE.n) bestE = v; });
      bgFill = { type: 'flat', color: bestE ? { r: bestE.r / bestE.n, g: bestE.g / bestE.n, b: bestE.b / bestE.n } : { r: 255, g: 255, b: 255 } };
    }
    /* a genuinely transparent background stays transparent (no opaque rect) */
    if (bg.transparent) bgFill = null;

    /* ---- painter's order (largest first) + de-dup ---- */
    shapes.sort(function (A, B) { return B.area - A.area; });
    var seen = new Set(), uniq = [];
    for (var u = 0; u < shapes.length; u++) { if (seen.has(shapes[u].d)) continue; seen.add(shapes[u].d); uniq.push(shapes[u]); }
    shapes = uniq;

    var svg = buildSvg(shapes, bgFill, w, h);
    var stats = {
      width: w, height: h, backgroundMode: bg.mode,
      regions: regions.length, parts: shapes.length,
      gradients: shapes.filter(function (s) { return s.fill.type !== 'flat'; }).length,
      nodes: shapes.reduce(function (acc, s) { return acc + (s.d.match(/[LC]/g) || []).length; }, 0)
    };
    return { svg: svg, width: w, height: h, stats: stats, shapes: shapes, background: bgFill };
  }

  /* ==================================================================
   * 11. QUALITY CHECK (compare rendered vector vs source)
   * ================================================================== */
  function qualityCheck(source, result, opt) {
    var img = toCanvasLike(source), w = img.width, h = img.height, data = img.data;
    var rast = rasterize(result.shapes, w, h, result.background, opt), rd = rast.data;
    var step = (opt && opt.step) || 1, sum = 0, cnt = 0, high = 0, worst = 0;
    for (var y = 0; y < h; y += step) for (var x = 0; x < w; x += step) {
      var i4 = (y * w + x) * 4, i3 = (y * w + x) * 3;
      if (data[i4 + 3] < 16) continue;   /* transparent source pixel: no ground truth to score */
      var d = (Math.abs(data[i4] - rd[i3]) + Math.abs(data[i4 + 1] - rd[i3 + 1]) + Math.abs(data[i4 + 2] - rd[i3 + 2])) / 3;
      sum += d; cnt++; if (d > 64) high++; if (d > worst) worst = d;
    }
    if (!cnt) cnt = 1;
    var mad = sum / cnt;
    return { mad: mad, similarity: 1 - mad / 255, highDiffRatio: high / cnt, worst: worst };
  }

  /* ==================================================================
   * 12. PUBLIC API
   * ================================================================== */
  function traceImage(source, options) {
    return new Promise(function (resolve, reject) {
      try {
        if (typeof source === 'string') {
          if (typeof Image === 'undefined') return reject(new Error('traceImage: no DOM Image available'));
          var im = new Image();
          im.crossOrigin = 'anonymous';
          im.onload = function () { try { resolve(trace(im, options)); } catch (e) { reject(e); } };
          im.onerror = function () { reject(new Error('traceImage: failed to load ' + source)); };
          im.src = source;
        } else if (source && typeof source.then === 'function') {
          source.then(function (r) { resolve(traceImage(r, options)); }, reject);
        } else if (typeof Blob !== 'undefined' && source instanceof Blob) {
          var url = URL.createObjectURL(source);
          traceImage(url, options).then(function (r) { URL.revokeObjectURL(url); resolve(r); }, reject);
        } else resolve(trace(source, options));
      } catch (e) { reject(e); }
    });
  }

  return {
    VERSION: VERSION,
    trace: trace,
    traceImage: traceImage,
    rasterize: rasterize,
    qualityCheck: qualityCheck,
    colorAtFill: colorAtFill,
    _internal: {
      detectBackground: detectBackground,
      segmentRegions: segmentRegions,
      fitGradientFromSamples: fitGradientFromSamples,
      traceMaskLoops: traceMaskLoops,
      simplifyClosed: simplifyClosed,
      contourToPath: contourToPath,
      resolveOptions: resolveOptions
    }
  };
});
