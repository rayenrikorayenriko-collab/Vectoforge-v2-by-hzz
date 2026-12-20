/*!
 * ============================================================================
 *  RAYENRIKO TRACE ENGINE  v1.0.0
 *  Advanced AI Image Tracing & Precision Vectorization Engine
 *  ---------------------------------------------------------------------------
 *  Mesin tracing vektor presisi tinggi. Fokus: kesetiaan maksimum terhadap
 *  gambar asli, micro detail, sudut lancip tetap lancip, garis diagonal tanpa
 *  staircase (subpixel contour + line snapping), gradient & warna akurat,
 *  serta SVG bersih tanpa artefak.
 *
 *  Arsitektur modular (semua dapat dijalankan dalam Web Worker):
 *    01 Image Preprocessing        -> normalisasi, deteksi alpha asli, padding
 *    02 Color Quantization         -> median-cut adaptif + refinement k-means Lab
 *    03 Topology-aware Segmentation-> connected components (object separation)
 *    04 Micro Detail Preservation  -> detail mikro dipertahankan, noise dibersihkan
 *    05 Subpixel Edge Extraction   -> marching squares pada field halus (iso 0.5)
 *    06 Anti-Staircase Snapping    -> line fitting + miter restoration
 *    07 Corner Preservation        -> deteksi sudut; sudut lancip tidak ditumpulkan
 *    08 Adaptive Bezier Fitting    -> cubic Bezier (Schneider) + line segments
 *    09 Gradient Detection         -> linearGradient / radialGradient native
 *    10 Shape Assembly & Z-order   -> bentuk besar di bawah, detail kecil di atas
 *    11 Artifact Validation        -> gap / node liar / nilai tak valid
 *    12 SVG Generation             -> path presisi, viewBox sesuai sumber
 *    13 Quality Verification       -> perbandingan pixel / edge / alpha vs asli
 *
 *  Color Count = BATAS MAKSIMUM, bukan target. Bila gambar hanya punya 3 warna
 *  nyata, engine hanya memakai 3 warna meskipun pengguna menetapkan 40.
 * ============================================================================
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RayenrikoTrace = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  var VERSION = '1.0.0';

  /* ==========================================================================
   * 01. UTILITAS MATEMATIKA & WARNA
   * ========================================================================== */

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function rgb2lab(r, g, b) {
    var R = r / 255, G = g / 255, B = b / 255;
    R = R > 0.04045 ? Math.pow((R + 0.055) / 1.055, 2.4) : R / 12.92;
    G = G > 0.04045 ? Math.pow((G + 0.055) / 1.055, 2.4) : G / 12.92;
    B = B > 0.04045 ? Math.pow((B + 0.055) / 1.055, 2.4) : B / 12.92;
    var x = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
    var y = (R * 0.2126729 + G * 0.7151522 + B * 0.0721750);
    var z = (R * 0.0193339 + G * 0.1191920 + B * 0.9503041) / 1.08883;
    var f = function (t) { return t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116); };
    x = f(x); y = f(y); z = f(z);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  }

  function labDist2(a, b) {
    var dl = a[0] - b[0], da = a[1] - b[1], db = a[2] - b[2];
    return dl * dl + da * da + db * db;
  }

  function fmt(v) {
    if (!isFinite(v)) return '0';
    var s = (Math.round(v * 100) / 100).toFixed(2).replace(/\.?0+$/, '');
    return (s === '-0' || s === '') ? '0' : s;
  }

  function toHex(r, g, b) {
    var h = function (v) { var t = clamp(Math.round(v), 0, 255).toString(16); return t.length < 2 ? '0' + t : t; };
    return '#' + h(r) + h(g) + h(b);
  }

  function vsub(a, b) { return [a[0] - b[0], a[1] - b[1]]; }
  function vlen(a) { return Math.sqrt(a[0] * a[0] + a[1] * a[1]); }
  function vnorm(a) { var l = vlen(a); return l < 1e-12 ? [0, 0] : [a[0] / l, a[1] / l]; }
  function vdot(a, b) { return a[0] * b[0] + a[1] * b[1]; }
  function dist(a, b) { var dx = a[0] - b[0], dy = a[1] - b[1]; return Math.sqrt(dx * dx + dy * dy); }

  // Jarak maksimum titik antara terhadap garis chord titik[0] -> titik[akhir].
  function maxDevFromChord(pts) {
    var n = pts.length;
    if (n < 3) return 0;
    var a = pts[0], b = pts[n - 1];
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var L2 = dx * dx + dy * dy;
    if (L2 < 1e-12) {
      var m0 = 0;
      for (var k = 0; k < n; k++) { var d0 = dist(pts[k], a); if (d0 > m0) m0 = d0; }
      return m0;
    }
    var mx = 0;
    for (var i = 1; i < n - 1; i++) {
      var px = pts[i][0] - a[0], py = pts[i][1] - a[1];
      var t = (px * dx + py * dy) / L2;
      var cx = a[0] + t * dx - pts[i][0], cy = a[1] + t * dy - pts[i][1];
      var d = Math.sqrt(cx * cx + cy * cy);
      if (d > mx) mx = d;
    }
    return mx;
  }

  function lineIntersect(p1, p2, p3, p4) {
    var d1x = p2[0] - p1[0], d1y = p2[1] - p1[1];
    var d2x = p4[0] - p3[0], d2y = p4[1] - p3[1];
    var den = d1x * d2y - d1y * d2x;
    if (Math.abs(den) < 1e-9) return null;
    var t = ((p3[0] - p1[0]) * d2y - (p3[1] - p1[1]) * d2x) / den;
    return [p1[0] + t * d1x, p1[1] + t * d1y];
  }

  /* ==========================================================================
   * 02. KUANTISASI WARNA  (Color Count = BATAS MAKSIMUM)
   * ========================================================================== */

  // Deteksi piksel anti-alias (campuran dua warna). Piksel blend berada DI
  // ANTARA dua tetangga yang jauh berbeda kecerahannya (satu lebih terang, satu
  // lebih gelap) -> ramp transisi. Piksel inti garis tipis (ridge) TIDAK
  // termasuk: kedua tetangganya justru sama/greater-gelap dari dirinya,
  // sehingga tidak "di antara". Uji ini tahan terhadap ramp AA multi-piksel
  // pada garis diagonal tipis (yang gagal pada uji simetri-averaging lama).
  function isBlendPixel(data, w, h, x, y) {
    var i = (y * w + x) * 4;
    var lr = 0.299, lg = 0.587, lb = 0.114;
    var lp = lr * data[i] + lg * data[i + 1] + lb * data[i + 2];
    var T = 30, m = 6;
    var lum = function (ai) { return lr * data[ai] + lg * data[ai + 1] + lb * data[ai + 2]; };
    var straddle = function (ai, bi) {
      var la = lum(ai), lbb = lum(bi);
      if (Math.abs(la - lbb) < T) return false;
      var lo = Math.min(la, lbb), hi = Math.max(la, lbb);
      return lp > lo + m && lp < hi - m;
    };
    var hasL = x > 0, hasR = x < w - 1, hasU = y > 0, hasD = y < h - 1;
    if (hasL && hasR && straddle(i - 4, i + 4)) return true;
    if (hasU && hasD && straddle(i - w * 4, i + w * 4)) return true;
    if (hasL && hasR && hasU && hasD) {
      if (straddle(i - w * 4 - 4, i + w * 4 + 4)) return true;
      if (straddle(i - w * 4 + 4, i + w * 4 - 4)) return true;
    }
    return false;
  }

  function buildColorSamples(data, w, h) {
    // Histogram 6-bit / kanal -> perbedaan intensitas >= 4 level tetap terjaga.
    var map = new Map();
    var pi = 0;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++, pi += 4) {
        if (data[pi + 3] < 8) continue;
        if (isBlendPixel(data, w, h, x, y)) continue; // buang piksel anti-alias
        var r = data[pi], g = data[pi + 1], b = data[pi + 2];
        var key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
        var e = map.get(key);
        if (e) { e[0] += r; e[1] += g; e[2] += b; e[3] += 1; }
        else map.set(key, [r, g, b, 1]);
      }
    }
    var out = [];
    map.forEach(function (v) { out.push({ r: v[0] / v[3], g: v[1] / v[3], b: v[2] / v[3], c: v[3] }); });
    return out;
  }

  function boxRange(list, ch) {
    var mn = Infinity, mx = -Infinity;
    for (var i = 0; i < list.length; i++) {
      var v = ch === 0 ? list[i].r : (ch === 1 ? list[i].g : list[i].b);
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    return mx - mn;
  }

  function medianCut(samples, maxColors, stopRange) {
    if (!samples.length) return [{ r: 255, g: 255, b: 255, c: 0 }];
    var boxes = [{ list: samples }];
    while (boxes.length < maxColors) {
      var bi = -1, bestScore = -1, bestRange = 0, bestCh = 0;
      for (var i = 0; i < boxes.length; i++) {
        var b = boxes[i];
        if (b.list.length < 2) continue;
        var rR = boxRange(b.list, 0), rG = boxRange(b.list, 1), rB = boxRange(b.list, 2);
        var rmax = Math.max(rR, rG, rB);
        var score = Math.sqrt(rR * rR * 0.299 + rG * rG * 0.587 + rB * rB * 0.114) * Math.log(b.list.length + 1);
        if (score > bestScore) {
          bestScore = score; bi = i; bestRange = rmax;
          bestCh = (rR >= rG && rR >= rB) ? 0 : (rG >= rB ? 1 : 2);
        }
      }
      if (bi < 0) break;                       // semua kotak sudah tidak bisa dipecah
      if (bestRange < stopRange) break;        // <== warna aktual < batas maksimum
      var box = boxes[bi];
      var list = box.list.slice().sort(function (a, b) {
        var av = bestCh === 0 ? a.r : (bestCh === 1 ? a.g : a.b);
        var bv = bestCh === 0 ? b.r : (bestCh === 1 ? b.g : b.b);
        return av - bv;
      });
      if (list.length < 2) break;
      var total = 0, k;
      for (k = 0; k < list.length; k++) total += list[k].c;
      var acc = 0, cut = -1;
      for (k = 0; k < list.length; k++) { acc += list[k].c; if (acc >= total / 2) { cut = k; break; } }
      if (cut < 1) cut = 1;
      if (cut > list.length - 1) cut = list.length - 1;
      if (list.length < 2) break;
      boxes.splice(bi, 1, { list: list.slice(0, cut) }, { list: list.slice(cut) });
    }
    var out = [];
    for (var m = 0; m < boxes.length; m++) {
      var lst = boxes[m].list, sr = 0, sg = 0, sb = 0, sc = 0;
      for (var n = 0; n < lst.length; n++) { sr += lst[n].r * lst[n].c; sg += lst[n].g * lst[n].c; sb += lst[n].b * lst[n].c; sc += lst[n].c; }
      if (sc === 0) continue;
      out.push({ r: sr / sc, g: sg / sc, b: sb / sc, c: sc });
    }
    return out;
  }

  function kmeansRefine(boxes, iterations) {
    var pal = boxes.slice();
    if (pal.length <= 1) return pal;
    for (var it = 0; it < iterations; it++) {
      var labs = new Array(pal.length);
      for (var q = 0; q < pal.length; q++) labs[q] = rgb2lab(pal[q].r, pal[q].g, pal[q].b);
      var sums = new Array(pal.length), counts = new Array(pal.length);
      for (var z = 0; z < pal.length; z++) { sums[z] = [0, 0, 0]; counts[z] = 0; }
      for (var s = 0; s < pal.length; s++) {
        var best = 0, bd = Infinity;
        for (var c = 0; c < pal.length; c++) {
          var d = labDist2(labs[s], labs[c]);
          if (d < bd) { bd = d; best = c; }
        }
        sums[best][0] += pal[s].r * pal[s].c;
        sums[best][1] += pal[s].g * pal[s].c;
        sums[best][2] += pal[s].b * pal[s].c;
        counts[best] += pal[s].c;
      }
      var moved = 0;
      for (var k = 0; k < pal.length; k++) {
        if (counts[k] === 0) continue;
        var nr = sums[k][0] / counts[k], ng = sums[k][1] / counts[k], nb = sums[k][2] / counts[k];
        if (Math.abs(nr - pal[k].r) > 0.4 || Math.abs(ng - pal[k].g) > 0.4 || Math.abs(nb - pal[k].b) > 0.4) moved++;
        pal[k] = { r: nr, g: ng, b: nb, c: counts[k] };
      }
      if (!moved) break;
    }
    return pal;
  }

  // Gabungkan entri palet yang nyaris identik secara persepsi (mis. dua warna
  // berbeda 2 level intensitas) => hindari warna palsu yang tak terlihat bedanya.
  function mergeNearDuplicates(pal, deltaE) {
    var list = pal.map(function (p) { return { r: p.r, g: p.g, b: p.b, c: p.c, lab: rgb2lab(p.r, p.g, p.b) }; });
    var th2 = deltaE * deltaE;
    var changed = true;
    while (changed && list.length > 1) {
      changed = false;
      for (var i = 0; i < list.length && !changed; i++) {
        for (var j = i + 1; j < list.length; j++) {
          if (labDist2(list[i].lab, list[j].lab) < th2) {
            var a = list[i], b = list[j], tc = a.c + b.c;
            a.r = (a.r * a.c + b.r * b.c) / tc;
            a.g = (a.g * a.c + b.g * b.c) / tc;
            a.b = (a.b * a.c + b.b * b.c) / tc;
            a.c = tc; a.lab = rgb2lab(a.r, a.g, a.b);
            list.splice(j, 1);
            changed = true; break;
          }
        }
      }
    }
    return list;
  }

  // Serap serpihan warna kecil (sisa anti-alias yang lolos) ke warna terdekat
  // secara persepsi, selama massanya tidak signifikan. Warna desain nyata yang
  // berbeda nyata (jarak Lab besar) tidak akan diserap.
  function absorbSlivers(list, maxFrac, deltaE) {
    var total = 0, i, j;
    for (i = 0; i < list.length; i++) total += list[i].c;
    if (total <= 0) return list;
    var th2 = deltaE * deltaE;
    var changed = true;
    while (changed && list.length > 1) {
      changed = false;
      for (i = 0; i < list.length; i++) {
        if (list[i].c / total > maxFrac) continue;
        var best = -1, bd = th2;
        for (j = 0; j < list.length; j++) {
          if (j === i) continue;
          var d = labDist2(list[i].lab, list[j].lab);
          if (d < bd) { bd = d; best = j; }
        }
        if (best >= 0) {
          var a = list[best], b = list[i], tc = a.c + b.c;
          a.r = (a.r * a.c + b.r * b.c) / tc;
          a.g = (a.g * a.c + b.g * b.c) / tc;
          a.b = (a.b * a.c + b.b * b.c) / tc;
          a.c = tc; a.lab = rgb2lab(a.r, a.g, a.b);
          list.splice(i, 1);
          changed = true; break;
        }
      }
    }
    return list;
  }

  function quantizeColors(data, maxColors, w, h) {
    var samples = buildColorSamples(data, w, h);
    var pal = kmeansRefine(medianCut(samples, maxColors, 10), 5);
    pal = mergeNearDuplicates(pal, 6);
    pal = absorbSlivers(pal, 0.01, 34);
    var totalPx = 0;
    for (var i = 0; i < pal.length; i++) totalPx += pal[i].c;
    pal = pal.filter(function (p) { return totalPx === 0 || p.c / totalPx > 3e-5; });
    if (!pal.length) pal = [{ r: 255, g: 255, b: 255, c: 1 }];
    pal.sort(function (a, b) { return b.c - a.c; });
    return pal.map(function (p) {
      return { r: clamp(Math.round(p.r), 0, 255), g: clamp(Math.round(p.g), 0, 255), b: clamp(Math.round(p.b), 0, 255), c: p.c };
    });
  }

  function assignLabels(data, palette) {
    var n = data.length / 4;
    var labels = new Int32Array(n);
    var labs = palette.map(function (p) { return rgb2lab(p.r, p.g, p.b); });
    var cache = new Map();
    for (var i = 0, j = 0; i < data.length; i += 4, j++) {
      if (data[i + 3] < 8) { labels[j] = -1; continue; }  // transparansi asli dipertahankan
      var r = data[i], g = data[i + 1], b = data[i + 2];
      var key = (r << 16) | (g << 8) | b;
      var idx = cache.get(key);
      if (idx === undefined) {
        var lp = rgb2lab(r, g, b);
        var best = 0, bd = Infinity;
        for (var p = 0; p < labs.length; p++) { var d = labDist2(lp, labs[p]); if (d < bd) { bd = d; best = p; } }
        idx = best;
        if (cache.size > 300000) cache.clear();
        cache.set(key, idx);
      }
      labels[j] = idx;
    }
    return labels;
  }

  /* ==========================================================================
   * 03. SEGMENTASI TOPOLOGY-AWARE + SAMPLING DETAIL
   * ========================================================================== */

  function connectedComponents(labels, data, w, h) {
    var SAMPLE_CAP = 1400;
    var n = w * h;
    var comp = new Int32Array(n).fill(-1);
    var stack = new Int32Array(n);
    var comps = [];

    for (var s = 0; s < n; s++) {
      if (comp[s] !== -1 || labels[s] < 0) continue;
      var lab = labels[s];
      var id = comps.length;
      var sp = 0;
      stack[sp++] = s;
      comp[s] = id;
      var sx = s % w, sy = (s / w) | 0;
      var bbox = [sx, sy, sx, sy];
      var count = 0, sumA = 0;
      var samples = [];
      // akumulasi statistik warna untuk deteksi gradient
      var acc = {
        n: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0,
        sr: 0, sg: 0, sb: 0, srr: 0, sgg: 0, sbb: 0,
        sxl: 0, syl: 0, sl: 0, sll: 0
      };
      while (sp > 0) {
        var cur = stack[--sp];
        var cx = cur % w, cy = (cur / w) | 0;
        count++;
        if (cx < bbox[0]) bbox[0] = cx;
        if (cy < bbox[1]) bbox[1] = cy;
        if (cx > bbox[2]) bbox[2] = cx;
        if (cy > bbox[3]) bbox[3] = cy;

        if (data) {
          var pix = cur * 4;
          var pr = data[pix], pg = data[pix + 1], pb = data[pix + 2], pa = data[pix + 3];
          sumA += pa;
          var lum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
          acc.n++;
          acc.sx += cx; acc.sy += cy;
          acc.sxx += cx * cx; acc.syy += cy * cy; acc.sxy += cx * cy;
          acc.sr += pr; acc.sg += pg; acc.sb += pb;
          acc.srr += pr * pr; acc.sgg += pg * pg; acc.sbb += pb * pb;
          acc.sxl += cx * lum; acc.syl += cy * lum; acc.sl += lum; acc.sll += lum * lum;

          // reservoir sampling: sampel merata dengan memori terbatas
          var rec = { x: cx, y: cy, r: pr, g: pg, b: pb };
          if (samples.length < SAMPLE_CAP) samples.push(rec);
          else {
            var ri = (Math.random() * count) | 0;
            if (ri < SAMPLE_CAP) samples[ri] = rec;
          }
        }

        if (cx > 0) { var l1 = cur - 1; if (comp[l1] === -1 && labels[l1] === lab) { comp[l1] = id; stack[sp++] = l1; } }
        if (cx < w - 1) { var r1 = cur + 1; if (comp[r1] === -1 && labels[r1] === lab) { comp[r1] = id; stack[sp++] = r1; } }
        if (cy > 0) { var u1 = cur - w; if (comp[u1] === -1 && labels[u1] === lab) { comp[u1] = id; stack[sp++] = u1; } }
        if (cy < h - 1) { var d1 = cur + w; if (comp[d1] === -1 && labels[d1] === lab) { comp[d1] = id; stack[sp++] = d1; } }
      }
      comps.push({
        id: id, label: lab, count: count, bbox: bbox,
        meanA: sumA / count, samples: samples, acc: acc
      });
    }
    return { comp: comp, comps: comps };
  }

  // Hanya bintik noise (area mikro yang bukan bagian desain) yang dibersihkan;
  // bila minRegionArea = 1 (default) seluruh detail mikro tetap dipertahankan.
  function mergeMicroRegions(labels, w, h, minArea) {
    if (minArea <= 1) return labels;
    var cc = connectedComponents(labels, null, w, h);
    for (var i = 0; i < cc.comps.length; i++) {
      var c = cc.comps[i];
      if (c.count >= minArea) continue;
      var tally = new Map();
      var x0 = c.bbox[0], y0 = c.bbox[1], x1 = c.bbox[2], y1 = c.bbox[3];
      for (var y = y0; y <= y1; y++) {
        for (var x = x0; x <= x1; x++) {
          var p = y * w + x;
          if (cc.comp[p] !== c.id) continue;
          var q = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
          for (var k = 0; k < 4; k++) {
            var qq = q[k];
            if (qq < 0) continue;
            if (cc.comp[qq] !== c.id && labels[qq] >= 0) tally.set(labels[qq], (tally.get(labels[qq]) || 0) + 1);
          }
        }
      }
      var bestLab = -1, bestN = -1;
      tally.forEach(function (v, kk) { if (v > bestN) { bestN = v; bestLab = kk; } });
      if (bestLab >= 0) {
        for (var y2 = y0; y2 <= y1; y2++) for (var x2 = x0; x2 <= x1; x2++) {
          var pp = y2 * w + x2;
          if (cc.comp[pp] === c.id) labels[pp] = bestLab;
        }
      }
    }
    return labels;
  }

  /* ==========================================================================
   * 04. EKSTRAKSI KONTUR SUBPIXEL (inti teknologi anti-staircase)
   * ========================================================================== */

  function boxBlurField(f, w, h, r) {
    var tmp = new Float32Array(f.length);
    var inv = 1 / (2 * r + 1);
    var x, y, acc;
    for (y = 0; y < h; y++) {
      acc = 0;
      for (x = -r; x <= r; x++) acc += f[y * w + clamp(x, 0, w - 1)];
      for (x = 0; x < w; x++) {
        tmp[y * w + x] = acc * inv;
        acc += f[y * w + clamp(x + r + 1, 0, w - 1)] - f[y * w + clamp(x - r, 0, w - 1)];
      }
    }
    for (x = 0; x < w; x++) {
      acc = 0;
      for (y = -r; y <= r; y++) acc += tmp[clamp(y, 0, h - 1) * w + x];
      for (y = 0; y < h; y++) {
        f[y * w + x] = acc * inv;
        acc += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x];
      }
    }
  }

  // Marching squares iso-0.5 dengan interpolasi linear => titik kontur subpixel.
  function marchingSquares(field, w, h, iso) {
    var segs = [];
    function cross(v1, v2, x1, y1, x2, y2) {
      var dd = v2 - v1;
      var t = Math.abs(dd) < 1e-12 ? 0.5 : (iso - v1) / dd;
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      return [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
    }
    for (var y = -1; y < h; y++) {
      for (var x = -1; x < w; x++) {
        var a = (x < 0 || y < 0 || x >= w || y >= h) ? 0 : field[y * w + x];
        var b = (x + 1 < 0 || y < 0 || x + 1 >= w || y >= h) ? 0 : field[y * w + x + 1];
        var c = (x + 1 < 0 || y + 1 < 0 || x + 1 >= w || y + 1 >= h) ? 0 : field[(y + 1) * w + x + 1];
        var d = (x < 0 || y + 1 < 0 || x >= w || y + 1 >= h) ? 0 : field[(y + 1) * w + x];
        var idx = 0;
        if (a > iso) idx |= 8;
        if (b > iso) idx |= 4;
        if (c > iso) idx |= 2;
        if (d > iso) idx |= 1;
        if (idx === 0 || idx === 15) continue;
        switch (idx) {
          case 1: segs.push([cross(d, a, x, y + 1, x, y), cross(c, d, x + 1, y + 1, x, y + 1)]); break;
          case 2: segs.push([cross(c, d, x + 1, y + 1, x, y + 1), cross(b, c, x + 1, y, x + 1, y + 1)]); break;
          case 3: segs.push([cross(d, a, x, y + 1, x, y), cross(b, c, x + 1, y, x + 1, y + 1)]); break;
          case 4: segs.push([cross(b, c, x + 1, y, x + 1, y + 1), cross(a, b, x, y, x + 1, y)]); break;
          case 5: {
            var av5 = (a + b + c + d) / 4;
            if (av5 > iso) { segs.push([cross(d, a, x, y + 1, x, y), cross(a, b, x, y, x + 1, y)]); segs.push([cross(c, d, x + 1, y + 1, x, y + 1), cross(b, c, x + 1, y, x + 1, y + 1)]); }
            else { segs.push([cross(d, a, x, y + 1, x, y), cross(c, d, x + 1, y + 1, x, y + 1)]); segs.push([cross(b, c, x + 1, y, x + 1, y + 1), cross(a, b, x, y, x + 1, y)]); }
            break;
          }
          case 6: segs.push([cross(c, d, x + 1, y + 1, x, y + 1), cross(a, b, x, y, x + 1, y)]); break;
          case 7: segs.push([cross(d, a, x, y + 1, x, y), cross(a, b, x, y, x + 1, y)]); break;
          case 8: segs.push([cross(a, b, x, y, x + 1, y), cross(d, a, x, y + 1, x, y)]); break;
          case 9: segs.push([cross(a, b, x, y, x + 1, y), cross(c, d, x + 1, y + 1, x, y + 1)]); break;
          case 10: {
            var av10 = (a + b + c + d) / 4;
            if (av10 > iso) { segs.push([cross(a, b, x, y, x + 1, y), cross(b, c, x + 1, y, x + 1, y + 1)]); segs.push([cross(d, a, x, y + 1, x, y), cross(c, d, x + 1, y + 1, x, y + 1)]); }
            else { segs.push([cross(a, b, x, y, x + 1, y), cross(d, a, x, y + 1, x, y)]); segs.push([cross(c, d, x + 1, y + 1, x, y + 1), cross(b, c, x + 1, y, x + 1, y + 1)]); }
            break;
          }
          case 11: segs.push([cross(a, b, x, y, x + 1, y), cross(b, c, x + 1, y, x + 1, y + 1)]); break;
          case 12: segs.push([cross(b, c, x + 1, y, x + 1, y + 1), cross(d, a, x, y + 1, x, y)]); break;
          case 13: segs.push([cross(b, c, x + 1, y, x + 1, y + 1), cross(c, d, x + 1, y + 1, x, y + 1)]); break;
          case 14: segs.push([cross(c, d, x + 1, y + 1, x, y + 1), cross(d, a, x, y + 1, x, y)]); break;
        }
      }
    }
    return segs;
  }

  function chainLoops(segs) {
    if (!segs.length) return [];
    var key = function (p) { return Math.round(p[0] * 4096) + ',' + Math.round(p[1] * 4096); };
    var startMap = new Map();
    for (var i = 0; i < segs.length; i++) {
      var k = key(segs[i][0]);
      var arr = startMap.get(k);
      if (!arr) { arr = []; startMap.set(k, arr); }
      arr.push(i);
    }
    var used = new Uint8Array(segs.length);
    var loops = [];
    for (var s = 0; s < segs.length; s++) {
      if (used[s]) continue;
      var loop = [segs[s][0]];
      var cur = s, guard = 0;
      while (guard++ <= segs.length) {
        used[cur] = 1;
        var p = segs[cur][1];
        loop.push(p);
        var cand = startMap.get(key(p));
        var next = -1;
        if (cand) { for (var j = 0; j < cand.length; j++) { if (!used[cand[j]]) { next = cand[j]; break; } } }
        if (next === -1) break;
        cur = next;
      }
      if (loop.length > 3) loops.push(loop);
    }
    return loops;
  }

  /* ==========================================================================
   * 05. ANTI-STAIRCASE + PELESTARIAN SUDUT + BEZIER FITTING
   * ========================================================================== */

  function dedupe(pts, eps) {
    var out = [];
    var e2 = eps * eps;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      if (out.length) {
        var q = out[out.length - 1];
        var dx = p[0] - q[0], dy = p[1] - q[1];
        if (dx * dx + dy * dy < e2) continue;
      }
      out.push([p[0], p[1]]);
    }
    while (out.length > 1) {
      var a = out[0], b = out[out.length - 1];
      var ddx = a[0] - b[0], ddy = a[1] - b[1];
      if (ddx * ddx + ddy * ddy < e2) out.pop(); else break;
    }
    return out;
  }

  function simplifyDP(pts, tol) {
    var n = pts.length;
    if (n < 3) return pts.slice();
    var keep = new Uint8Array(n);
    keep[0] = 1; keep[n - 1] = 1;
    var tol2 = tol * tol;
    var stack = [[0, n - 1]];
    while (stack.length) {
      var seg = stack.pop();
      var i0 = seg[0], i1 = seg[1];
      if (i1 <= i0 + 1) continue;
      var a = pts[i0], b = pts[i1];
      var dx = b[0] - a[0], dy = b[1] - a[1];
      var L2 = dx * dx + dy * dy;
      var best = -1, bi = -1;
      for (var i = i0 + 1; i < i1; i++) {
        var d;
        if (L2 < 1e-12) {
          d = (pts[i][0] - a[0]) * (pts[i][0] - a[0]) + (pts[i][1] - a[1]) * (pts[i][1] - a[1]);
        } else {
          var px = pts[i][0] - a[0], py = pts[i][1] - a[1];
          var t = (px * dx + py * dy) / L2;
          var cx = a[0] + t * dx - pts[i][0], cy = a[1] + t * dy - pts[i][1];
          d = cx * cx + cy * cy;
        }
        if (d > best) { best = d; bi = i; }
      }
      if (best > tol2) { keep[bi] = 1; stack.push([i0, bi], [bi, i1]); }
    }
    var out = [];
    for (var k = 0; k < n; k++) if (keep[k]) out.push(pts[k]);
    return out;
  }

  /* ---- Anti-staircase: aproksimasi piecewise-linear dgn least-squares -------
   * Kontur hasil marching squares masih berupa tangga piksel (deviasi ~0.5-0.8px
   * dari garis sebenarnya). DP biasa dengan toleransi kecil mempertahankan semua
   * anak tangga -> garis diagonal menjadi bergerigi. Di sini kontur diratakan
   * secara agresif (DP + penggabungan berbasis garis least-squares) sehingga
   * rangkaian anak tangga menyatu menjadi SATU segmen diagonal lurus, sementara
   * sudut asli (perubahan arah tajam) tetap dipertahankan karena deviasinya besar.
   * ------------------------------------------------------------------------- */

  function dpKeepIndices(pts, tol) {
    var n = pts.length;
    var keep = new Uint8Array(n);
    keep[0] = 1; keep[n - 1] = 1;
    if (n < 3) return [0, n - 1];
    var tol2 = tol * tol;
    var stack = [[0, n - 1]];
    while (stack.length) {
      var seg = stack.pop(), i0 = seg[0], i1 = seg[1];
      if (i1 <= i0 + 1) continue;
      var a = pts[i0], b = pts[i1];
      var dx = b[0] - a[0], dy = b[1] - a[1];
      var L2 = dx * dx + dy * dy;
      var best = -1, bi = -1;
      for (var i = i0 + 1; i < i1; i++) {
        var d;
        if (L2 < 1e-12) { d = (pts[i][0] - a[0]) * (pts[i][0] - a[0]) + (pts[i][1] - a[1]) * (pts[i][1] - a[1]); }
        else {
          var px = pts[i][0] - a[0], py = pts[i][1] - a[1];
          var t = (px * dx + py * dy) / L2;
          var cx = a[0] + t * dx - pts[i][0], cy = a[1] + t * dy - pts[i][1];
          d = cx * cx + cy * cy;
        }
        if (d > best) { best = d; bi = i; }
      }
      if (best > tol2) { keep[bi] = 1; stack.push([i0, bi], [bi, i1]); }
    }
    var idx = [];
    for (var k = 0; k < n; k++) if (keep[k]) idx.push(k);
    return idx;
  }

  // Garis least-squares (total least squares) melalui pts[i0..i1].
  function fitLineLS(pts, i0, i1) {
    var n = i1 - i0 + 1, sx = 0, sy = 0, i;
    for (i = i0; i <= i1; i++) { sx += pts[i][0]; sy += pts[i][1]; }
    var mx = sx / n, my = sy / n;
    var sxx = 0, syy = 0, sxy = 0;
    for (i = i0; i <= i1; i++) {
      var dx = pts[i][0] - mx, dy = pts[i][1] - my;
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
    }
    var theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { px: mx, py: my, dx: Math.cos(theta), dy: Math.sin(theta), i0: i0, i1: i1 };
  }

  // Simpangan maksimum pts[i0..i1] terhadap garis ln.
  function devFromLine(pts, ln) {
    var mx = 0;
    for (var i = ln.i0; i <= ln.i1; i++) {
      var vx = pts[i][0] - ln.px, vy = pts[i][1] - ln.py;
      var d = Math.abs(vx * ln.dy - vy * ln.dx);
      if (d > mx) mx = d;
    }
    return mx;
  }

  function piecewiseLinear(pts, tol) {
    var n = pts.length;
    if (n < 3) return pts.slice();
    var idx = dpKeepIndices(pts, tol);
    var changed = true, guard = 0;
    while (changed && guard++ < n) {
      changed = false;
      for (var k = 1; k < idx.length - 1; k++) {
        var ln = fitLineLS(pts, idx[k - 1], idx[k + 1]);
        if (devFromLine(pts, ln) <= tol) { idx.splice(k, 1); changed = true; break; }
      }
    }
    var out = [];
    for (var s = 0; s < idx.length; s++) out.push([pts[idx[s]][0], pts[idx[s]][1]]);
    return out;
  }

  function detectCorners(pts, angleThresh) {
    var n = pts.length;
    var idx = [];
    if (n < 3) return idx;
    for (var i = 0; i < n; i++) {
      var p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
      var v1x = p1[0] - p0[0], v1y = p1[1] - p0[1];
      var v2x = p2[0] - p1[0], v2y = p2[1] - p1[1];
      var l1 = Math.sqrt(v1x * v1x + v1y * v1y), l2 = Math.sqrt(v2x * v2x + v2y * v2y);
      if (l1 < 1e-9 || l2 < 1e-9) continue;
      var cosv = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
      if (Math.acos(cosv) * 180 / Math.PI > angleThresh) idx.push(i);
    }
    return idx;
  }

  function maxCurvatureIndex(pts) {
    var n = pts.length, best = 0, bestA = -1;
    for (var i = 0; i < n; i++) {
      var p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
      var v1x = p1[0] - p0[0], v1y = p1[1] - p0[1];
      var v2x = p2[0] - p1[0], v2y = p2[1] - p1[1];
      var l1 = Math.sqrt(v1x * v1x + v1y * v1y), l2 = Math.sqrt(v2x * v2x + v2y * v2y);
      if (l1 < 1e-9 || l2 < 1e-9) continue;
      var ang = Math.acos(clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1));
      if (ang > bestA) { bestA = ang; best = i; }
    }
    return best;
  }

  /* ---- Cubic Bezier fitting (Schneider) --------------------------------- */

  var BINOM = [[1], [1, 1], [1, 2, 1], [1, 3, 3, 1]];

  function bern(i, n, u) { return BINOM[n][i] * Math.pow(u, i) * Math.pow(1 - u, n - i); }

  function bezierII(degree, V, t) {
    var px = 0, py = 0;
    for (var i = 0; i <= degree; i++) {
      var b = bern(i, degree, t);
      px += V[i][0] * b;
      py += V[i][1] * b;
    }
    return [px, py];
  }

  function chordLengthParameterize(pts) {
    var u = [0], i;
    for (i = 1; i < pts.length; i++) u.push(u[i - 1] + dist(pts[i], pts[i - 1]));
    var total = u[u.length - 1];
    if (total < 1e-12) { for (i = 0; i < u.length; i++) u[i] = i / (u.length - 1); return u; }
    for (i = 0; i < u.length; i++) u[i] /= total;
    for (i = 1; i < u.length; i++) if (u[i] <= u[i - 1]) u[i] = u[i - 1] + 1e-7;
    return u;
  }

  function generateBezier(pts, u, tHat1, tHat2) {
    var n = pts.length;
    var A = [], C = [[0, 0], [0, 0]], X = [0, 0];
    var P0 = pts[0], P3 = pts[n - 1];
    for (var i = 0; i < n; i++) {
      var b1 = bern(1, 3, u[i]), b2 = bern(2, 3, u[i]);
      A.push([[tHat1[0] * b1, tHat1[1] * b1], [tHat2[0] * b2, tHat2[1] * b2]]);
    }
    for (var j = 0; j < n; j++) {
      var uu = u[j];
      C[0][0] += vdot(A[j][0], A[j][0]);
      C[0][1] += vdot(A[j][0], A[j][1]);
      C[1][0] = C[0][1];
      C[1][1] += vdot(A[j][1], A[j][1]);
      var baseX = P0[0] * (bern(0, 3, uu) + bern(1, 3, uu)) + P3[0] * (bern(2, 3, uu) + bern(3, 3, uu));
      var baseY = P0[1] * (bern(0, 3, uu) + bern(1, 3, uu)) + P3[1] * (bern(2, 3, uu) + bern(3, 3, uu));
      X[0] += vdot(A[j][0], [pts[j][0] - baseX, pts[j][1] - baseY]);
      X[1] += vdot(A[j][1], [pts[j][0] - baseX, pts[j][1] - baseY]);
    }
    var det = C[0][0] * C[1][1] - C[1][0] * C[0][1];
    var aL = 0, aR = 0;
    if (Math.abs(det) > 1e-12) {
      aL = (X[0] * C[1][1] - X[1] * C[0][1]) / det;
      aR = (C[0][0] * X[1] - C[1][0] * X[0]) / det;
    }
    var segLen = dist(P0, P3);
    var eps = 1e-6 * segLen;
    if (!(aL > eps) || !(aR > eps)) { aL = segLen / 3; aR = segLen / 3; }
    return [
      P0,
      [P0[0] + tHat1[0] * aL, P0[1] + tHat1[1] * aL],
      [P3[0] + tHat2[0] * aR, P3[1] + tHat2[1] * aR],
      P3
    ];
  }

  function computeMaxError(pts, bez, u) {
    var maxD = 0, split = (pts.length >> 1);
    for (var i = 1; i < pts.length - 1; i++) {
      var p = bezierII(3, bez, u[i]);
      var dx = p[0] - pts[i][0], dy = p[1] - pts[i][1];
      var d = dx * dx + dy * dy;
      if (d > maxD) { maxD = d; split = i; }
    }
    return [Math.sqrt(maxD), split];
  }

  function newtonRaphsonRootFind(Q, P, u) {
    var Q1 = [], Q2 = [];
    for (var i = 0; i < 3; i++) Q1.push([(Q[i + 1][0] - Q[i][0]) * 3, (Q[i + 1][1] - Q[i][1]) * 3]);
    for (var j = 0; j < 2; j++) Q2.push([(Q1[j + 1][0] - Q1[j][0]) * 2, (Q1[j + 1][1] - Q1[j][1]) * 2]);
    var Qu = bezierII(3, Q, u), Q1u = bezierII(2, Q1, u), Q2u = bezierII(1, Q2, u);
    var num = (Qu[0] - P[0]) * Q1u[0] + (Qu[1] - P[1]) * Q1u[1];
    var den = Q1u[0] * Q1u[0] + Q1u[1] * Q1u[1] + (Qu[0] - P[0]) * Q2u[0] + (Qu[1] - P[1]) * Q2u[1];
    if (Math.abs(den) < 1e-12) return u;
    return u - num / den;
  }

  function reparameterize(pts, u, bez) {
    var out = [];
    for (var i = 0; i < pts.length; i++) out.push(newtonRaphsonRootFind(bez, pts[i], u[i]));
    return out;
  }

  function fitCubic(pts, tHat1, tHat2, error, depth) {
    depth = depth || 0;
    var n = pts.length;
    if (n === 2) {
      var dd = dist(pts[0], pts[1]) / 3;
      return [[pts[0],
        [pts[0][0] + tHat1[0] * dd, pts[0][1] + tHat1[1] * dd],
        [pts[1][0] + tHat2[0] * dd, pts[1][1] + tHat2[1] * dd],
        pts[1]]];
    }
    var u = chordLengthParameterize(pts);
    var bez = generateBezier(pts, u, tHat1, tHat2);
    var res = computeMaxError(pts, bez, u);
    var maxError = res[0], splitPoint = res[1];
    if (maxError < error) return [bez];
    if (maxError < error * error && depth < 12) {
      for (var it = 0; it < 4; it++) {
        u = reparameterize(pts, u, bez);
        bez = generateBezier(pts, u, tHat1, tHat2);
        var r2 = computeMaxError(pts, bez, u);
        if (r2[0] < error) return [bez];
        splitPoint = r2[1];
      }
    }
    if (depth > 14) return [bez];
    if (splitPoint <= 0) splitPoint = 1;
    if (splitPoint >= n - 1) splitPoint = n - 2;
    var center = vnorm(vsub(pts[splitPoint - 1], pts[splitPoint + 1]));
    var t1 = vnorm(vsub(pts[splitPoint - 1], pts[splitPoint]));
    var t2 = vnorm(vsub(pts[splitPoint + 1], pts[splitPoint]));
    if (vlen(center) < 1e-9) center = t1;
    return fitCubic(pts.slice(0, splitPoint + 1), tHat1, t1, error, depth + 1)
      .concat(fitCubic(pts.slice(splitPoint), t2, tHat2, error, depth + 1));
  }

  /* ---- Loop kontur -> path data ----------------------------------------- */

  // Simpangan maksimum lengkung (kumpulan cubic) terhadap chord a->b. Dipakai
  // untuk MENDETEKSI OVERSHOOT: bila hasil fit cubic menyimpang jauh lebih besar
  // daripada simpangan titik kontur asli, fit tidak stabil (Schneider bisa
  // membalik arah control point pada segmen panjang yang nyaris lurus) -> tolak
  // dan gunakan segmen garis lurus (diagonal tetap lurus, tanpa artefak).
  function curveMaxDevFromChord(curves, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var L = Math.sqrt(dx * dx + dy * dy) || 1;
    var nx = -dy / L, ny = dx / L;
    var mx = 0;
    for (var c = 0; c < curves.length; c++) {
      var V = curves[c];
      for (var s = 0; s <= 12; s++) {
        var p = bezierII(3, V, s / 12);
        var d = Math.abs((p[0] - a[0]) * nx + (p[1] - a[1]) * ny);
        if (d > mx) mx = d;
      }
    }
    return mx;
  }

  function loopToPath(pts0, o) {
    var pts = dedupe(pts0, 0.05);
    var n = pts.length;
    if (n < 3) return null;
    // Ratakan anak tangga piksel -> segmen diagonal lurus (anti-staircase),
    // sementara sudut asli tetap terjaga karena deviasinya jauh lebih besar.
    pts = piecewiseLinear(pts, o.simplifyTol);
    n = pts.length;
    if (n < 3) return null;

    var corners = detectCorners(pts, o.cornerAngle);
    var start = corners.length ? corners[0] : maxCurvatureIndex(pts);

    var rp = [];
    for (var i = 0; i <= n; i++) rp.push(pts[(start + i) % n]);

    var cuts = detectCorners(rp.slice(0, n), o.cornerAngle).filter(function (v) { return v > 0; })
      .sort(function (a, b) { return a - b; });

    // Loop tanpa sudut (mis. lingkaran): pecah menjadi 4 kuadran agar tiap
    // segmen dapat difit dengan cubic Bezier yang stabil & halus.
    if (!cuts.length) {
      cuts = [];
      for (var q = 1; q <= 3; q++) {
        var cp = Math.round(n * q / 4);
        if (cp > 0 && cp < n && cuts.indexOf(cp) === -1) cuts.push(cp);
      }
      cuts.sort(function (a, b) { return a - b; });
    }

    var marks = [0].concat(cuts, [n]);
    var runs = [];
    for (var m = 0; m < marks.length - 1; m++) {
      var segPts = rp.slice(marks[m], marks[m + 1] + 1);
      var run = { pts: segPts };
      var dev = maxDevFromChord(segPts);
      if (dev <= o.lineTol || segPts.length < 4) {
        run.type = 'L';
        run.a = segPts[0];
        run.b = segPts[segPts.length - 1];
      } else {
        var t1 = vnorm(vsub(segPts[1], segPts[0]));
        var t2 = vnorm(vsub(segPts[segPts.length - 2], segPts[segPts.length - 1]));
        var curves = fitCubic(segPts, t1, t2, o.curveError, 0);
        // Tolak fit yang overshoot: jika lengkung hasil fit menyimpang dari chord
        // jauh melebihi simpangan titik asli, fit tidak stabil -> garis lurus.
        var fitDev = curveMaxDevFromChord(curves, segPts[0], segPts[segPts.length - 1]);
        if (fitDev > Math.max(dev, o.lineTol) * 2 + 0.5) {
          run.type = 'L';
          run.a = segPts[0];
          run.b = segPts[segPts.length - 1];
        } else {
          run.type = 'C';
          run.curves = curves;
        }
      }
      runs.push(run);
    }

    // Restorasi sudut lancip: titik temu dua garis lurus digeser tepat ke
    // perpotongan garis => sudut kembali tajam (tidak tumpul, tidak terpotong).
    if (runs.length > 1) {
      for (var k = 0; k < runs.length; k++) {
        var ra = runs[k], rb = runs[(k + 1) % runs.length];
        if (ra.type === 'L' && rb.type === 'L') {
          var ip = lineIntersect(ra.a, ra.b, rb.a, rb.b);
          if (ip && dist(ip, ra.b) < o.miterTol) { ra.b = ip; rb.a = ip; }
        }
      }
    }

    var first = runs[0].type === 'L' ? runs[0].a : runs[0].curves[0][0];
    var d = 'M' + fmt(first[0]) + ' ' + fmt(first[1]);
    var nodes = 1;
    for (var r = 0; r < runs.length; r++) {
      if (runs[r].type === 'L') {
        d += 'L' + fmt(runs[r].b[0]) + ' ' + fmt(runs[r].b[1]);
        nodes++;
      } else {
        for (var c = 0; c < runs[r].curves.length; c++) {
          var cv = runs[r].curves[c];
          d += 'C' + fmt(cv[1][0]) + ' ' + fmt(cv[1][1]) + ' ' + fmt(cv[2][0]) + ' ' + fmt(cv[2][1]) + ' ' + fmt(cv[3][0]) + ' ' + fmt(cv[3][1]);
        }
        nodes += runs[r].curves.length * 3;
      }
    }
    d += 'Z';
    return { d: d, nodes: nodes };
  }

  /* ==========================================================================
   * 06. DETEKSI GRADIENT (linear / radial / multi-stop)
   * ========================================================================== */

  function sampleStops(stops, off) {
    if (off <= stops[0].off) return stops[0];
    if (off >= stops[stops.length - 1].off) return stops[stops.length - 1];
    for (var i = 0; i < stops.length - 1; i++) {
      var a = stops[i], b = stops[i + 1];
      if (off >= a.off && off <= b.off) {
        var t = (off - a.off) / (b.off - a.off + 1e-12);
        return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
      }
    }
    return stops[stops.length - 1];
  }

  function stopsFromSorted(items, bins) {
    items.sort(function (a, b) { return a.t - b.t; });
    var n = items.length;
    var tmin = items[0].t, tmax = items[n - 1].t;
    if (tmax - tmin < 1e-6) return null;
    var acc = [];
    for (var i = 0; i < bins; i++) acc.push({ r: 0, g: 0, b: 0, c: 0, t: 0 });
    for (var j = 0; j < n; j++) {
      var it = items[j];
      var bi = Math.min(bins - 1, Math.floor((it.t - tmin) / (tmax - tmin) * bins));
      acc[bi].r += it.r; acc[bi].g += it.g; acc[bi].b += it.b; acc[bi].c++; acc[bi].t += it.t;
    }
    var stops = [];
    for (var k = 0; k < bins; k++) {
      if (!acc[k].c) continue;
      stops.push({ off: (acc[k].t / acc[k].c - tmin) / (tmax - tmin), r: acc[k].r / acc[k].c, g: acc[k].g / acc[k].c, b: acc[k].b / acc[k].c });
    }
    if (stops.length < 2) return null;
    var merged = [stops[0]];
    for (var s = 1; s < stops.length; s++) {
      var prev = merged[merged.length - 1];
      var dr = stops[s].r - prev.r, dg = stops[s].g - prev.g, db = stops[s].b - prev.b;
      // buang stop yang nyaris sama (hindari node gradient palsu)
      if (dr * dr + dg * dg + db * db < 16 && s < stops.length - 1) continue;
      merged.push(stops[s]);
    }
    if (merged.length < 2) return null;
    merged[0].off = 0;
    merged[merged.length - 1].off = 1;
    return { stops: merged, tmin: tmin, tmax: tmax };
  }

  // Deteksi gradient memanfaatkan cumulant statistik wilayah (tanpa pixel list).
  function fitRegionGradient(comp, o) {
    var acc = comp.acc, n = acc.n;
    if (!acc || n < 40) return null;
    var mcx = acc.sx / n, mcy = acc.sy / n;
    var meanLum = acc.sl / n;
    var varLum = acc.sll / n - meanLum * meanLum;
    if (varLum < 4) return null; // wilayah praktis warna solid

    // arah gradien (least squares luminance terhadap posisi)
    var Sxx = acc.sxx - n * mcx * mcx;
    var Syy = acc.syy - n * mcy * mcy;
    var Sxy = acc.sxy - n * mcx * mcy;
    var Sxl = acc.sxl - n * mcx * meanLum;
    var Syl = acc.syl - n * mcy * meanLum;
    var det = Sxx * Syy - Sxy * Sxy;
    var gx = 0, gy = 0;
    if (Math.abs(det) > 1e-9) { gx = (Sxl * Syy - Syl * Sxy) / det; gy = (Syl * Sxx - Sxl * Sxy) / det; }

    // Bagian warna di bawah tidak dapat dihitung dari cumulant luminans saja,
    // sehingga sampel reservoir dipakai untuk membangun stop & mengukur error.
    var samples = comp.samples;
    if (!samples || samples.length < 24) return null;
    var meanR = acc.sr / n, meanG = acc.sg / n, meanB = acc.sb / n;

    var result = null;

    // --- model linear ---
    var glen = Math.sqrt(gx * gx + gy * gy);
    if (glen > 1e-9) {
      var ux = gx / glen, uy = gy / glen;
      var items = [];
      for (var i = 0; i < samples.length; i++) {
        var sp = samples[i];
        items.push({ t: (sp.x + 0.5 - mcx) * ux + (sp.y + 0.5 - mcy) * uy, r: sp.r, g: sp.g, b: sp.b });
      }
      var res = stopsFromSorted(items, o.gradientStops);
      if (res) {
        var err = 0, tot = 0;
        for (var c = 0; c < items.length; c++) {
          var off = clamp((items[c].t - res.tmin) / (res.tmax - res.tmin), 0, 1);
          var col = sampleStops(res.stops, off);
          err += (col.r - items[c].r) * (col.r - items[c].r) + (col.g - items[c].g) * (col.g - items[c].g) + (col.b - items[c].b) * (col.b - items[c].b);
          tot += (items[c].r - meanR) * (items[c].r - meanR) + (items[c].g - meanG) * (items[c].g - meanG) + (items[c].b - meanB) * (items[c].b - meanB);
        }
        var r2 = tot < 1e-6 ? 1 : 1 - err / tot;
        var spanT = res.tmax - res.tmin;
        if (r2 > o.gradientR2 && spanT > 1) {
          result = { type: 'linear', r2: r2, ux: ux, uy: uy, mcx: mcx, mcy: mcy, stops: res.stops, tmin: res.tmin, tmax: res.tmax };
        }
      }
    }

    // --- model radial ---
    var maxR = 0, radii = new Float64Array(samples.length);
    for (var d = 0; d < samples.length; d++) {
      var ddx = samples[d].x + 0.5 - mcx, ddy = samples[d].y + 0.5 - mcy;
      radii[d] = Math.sqrt(ddx * ddx + ddy * ddy);
      if (radii[d] > maxR) maxR = radii[d];
    }
    if (maxR > 1) {
      var items2 = [];
      for (var e = 0; e < samples.length; e++) items2.push({ t: radii[e], r: samples[e].r, g: samples[e].g, b: samples[e].b });
      var res2 = stopsFromSorted(items2, o.gradientStops);
      if (res2) {
        var err2 = 0, tot2 = 0;
        for (var f = 0; f < items2.length; f++) {
          var off2 = clamp((items2[f].t - res2.tmin) / (res2.tmax - res2.tmin), 0, 1);
          var col2 = sampleStops(res2.stops, off2);
          err2 += (col2.r - items2[f].r) * (col2.r - items2[f].r) + (col2.g - items2[f].g) * (col2.g - items2[f].g) + (col2.b - items2[f].b) * (col2.b - items2[f].b);
          tot2 += (items2[f].r - meanR) * (items2[f].r - meanR) + (items2[f].g - meanG) * (items2[f].g - meanG) + (items2[f].b - meanB) * (items2[f].b - meanB);
        }
        var r22 = tot2 < 1e-6 ? 1 : 1 - err2 / tot2;
        if (r22 > o.gradientR2) {
          var rad = { type: 'radial', r2: r22, mcx: mcx, mcy: mcy, r: maxR, stops: res2.stops, tmin: res2.tmin, tmax: res2.tmax };
          if (!result || rad.r2 > result.r2) result = rad;
        }
      }
    }
    return result;
  }

  /* ==========================================================================
   * 07. PIPELINE UTAMA
   * ========================================================================== */

  function normalizeOptions(options) {
    var o = options || {};
    var detail = typeof o.detail === 'number' ? clamp(o.detail, 0, 1) : 0.85;
    var k = 1.15 - detail; // detail tinggi -> toleransi kecil -> lebih setia ke gambar asli
    // Toleransi perataan minimal harus melebihi amplitudo anak tangga piksel
    // (~0.5-0.8 px) agar diagonal tidak menjadi bergerigi (staircase).
    var flat = (o.detail != null ? (0.1 + 0.25 * k) : 0.15);
    return {
      maxColors: clamp(o.colorCount || o.maxColors || 24, 2, 256),
      minRegionArea: o.minRegionArea != null ? o.minRegionArea : 1,
      blurRadius: o.blurRadius != null ? o.blurRadius : 1,
      blurPasses: o.blurPasses != null ? o.blurPasses : 1,
      simplifyTol: o.simplifyTol != null ? o.simplifyTol : (0.72 + flat),
      lineTol: o.lineTol != null ? o.lineTol : (0.95 + flat),
      miterTol: o.miterTol != null ? o.miterTol : 2.5,
      curveError: o.curveError != null ? o.curveError : 0.55 * k,
      cornerAngle: o.cornerAngle != null ? o.cornerAngle : 32,
      detectGradients: o.detectGradients !== false,
      gradientR2: o.gradientR2 != null ? o.gradientR2 : 0.9,
      gradientStops: clamp(o.gradientStops || 8, 2, 16),
      preserveTransparency: o.preserveTransparency !== false,
      sealGaps: o.sealGaps !== false,
      sealWidth: o.sealWidth != null ? o.sealWidth : 0.3
    };
  }

  function buildShape(comp, compId, color, w, h, o) {
    var bx0 = Math.max(0, comp.bbox[0] - 1), by0 = Math.max(0, comp.bbox[1] - 1);
    var bx1 = Math.min(w - 1, comp.bbox[2] + 1), by1 = Math.min(h - 1, comp.bbox[3] + 1);
    var bw = bx1 - bx0 + 3, bh = by1 - by0 + 3; // +2 padding; sampel global = bx0-1

    var field = new Float32Array(bw * bh);
    for (var ly = 0; ly < bh; ly++) {
      var gy = by0 - 1 + ly;
      var row = ly * bw;
      for (var lx = 0; lx < bw; lx++) {
        var gx = bx0 - 1 + lx;
        field[row + lx] = (gx >= 0 && gy >= 0 && gx < w && gy < h && compId[gy * w + gx] === comp.id) ? 1 : 0;
      }
    }
    if (o.blurRadius > 0) {
      var passes = o.blurPasses != null ? o.blurPasses : 1;
      for (var bp = 0; bp < passes; bp++) boxBlurField(field, bw, bh, o.blurRadius);
    }

    var loops = chainLoops(marchingSquares(field, bw, bh, 0.5));
    if (!loops.length) return null;

    var ox = bx0 - 0.5, oy = by0 - 0.5;
    var paths = [], nodes = 0;
    for (var i = 0; i < loops.length; i++) {
      var pts = loops[i];
      var glob = new Array(pts.length);
      for (var j = 0; j < pts.length; j++) {
        glob[j] = [clamp(pts[j][0] + ox, 0, w), clamp(pts[j][1] + oy, 0, h)];
      }
      var res = loopToPath(glob, o);
      if (res) { paths.push(res.d); nodes += res.nodes; }
    }
    if (!paths.length) return null;

    var shape = {
      d: paths.join(' '),
      nodes: nodes,
      area: comp.count,
      fill: toHex(color.r, color.g, color.b),
      opacity: comp.meanA < 250 ? Math.max(0.02, comp.meanA / 255) : 1,
      gradient: null
    };
    if (o.detectGradients && comp.count > 40) shape.gradient = fitRegionGradient(comp, o);
    return shape;
  }

  function traceCore(image, options) {
    var t0 = Date.now();
    var o = normalizeOptions(options);
    var data = image.data, w = image.width, h = image.height;
    if (!data || !w || !h) throw new Error('ImageData tidak valid');

    var hasAlpha = false;
    for (var a = 3; a < data.length; a += 4) { if (data[a] < 250) { hasAlpha = true; break; } }

    var palette = quantizeColors(data, o.maxColors, w, h);
    var labels = assignLabels(data, palette);
    mergeMicroRegions(labels, w, h, o.minRegionArea);

    var cc = connectedComponents(labels, data, w, h);
    var compId = cc.comp;

    var shapes = [];
    for (var c = 0; c < cc.comps.length; c++) {
      var comp = cc.comps[c];
      if (comp.count < o.minRegionArea) continue;
      var sh = buildShape(comp, compId, palette[comp.label], w, h, o);
      if (sh) shapes.push(sh);
    }

    // Z-order: area besar lebih dulu (di bawah), detail kecil di atas =>
    // detail tidak tertutup dan tidak ada celah putih.
    shapes.sort(function (x, y) { return y.area - x.area; });

    var svg = buildSVG(shapes, w, h, o);
    var totalNodes = 0, grads = 0;
    for (var s = 0; s < shapes.length; s++) { totalNodes += shapes[s].nodes; if (shapes[s].gradient) grads++; }

    return {
      svg: svg,
      stats: {
        width: w, height: h,
        colorsUsed: palette.length,
        colorLimit: o.maxColors,
        palette: palette.map(function (p) { return toHex(p.r, p.g, p.b); }),
        shapes: shapes.length,
        nodes: totalNodes,
        gradients: grads,
        transparency: hasAlpha,
        ms: Date.now() - t0
      }
    };
  }

  /* ==========================================================================
   * 08. SVG BUILDER
   * ========================================================================== */

  function buildSVG(shapes, w, h, o) {
    o = o || {};
    var sealGaps = o.sealGaps !== false;
    var sealWidth = o.sealWidth != null ? o.sealWidth : 0.3;
    var defs = [], body = [], gid = 0;
    var uid = 'ry' + Math.random().toString(36).slice(2, 8);

    for (var i = 0; i < shapes.length; i++) {
      var sh = shapes[i];
      var fill = sh.fill, extra = '', grad = sh.gradient;
      if (grad) {
        var id = uid + '-g' + (gid++);
        var stops = '';
        for (var s = 0; s < grad.stops.length; s++) {
          var st = grad.stops[s];
          stops += '<stop offset="' + fmt(clamp(st.off, 0, 1)) + '" stop-color="' + toHex(st.r, st.g, st.b) + '"/>';
        }
        if (grad.type === 'linear') {
          var x1 = grad.mcx + grad.ux * grad.tmin, y1 = grad.mcy + grad.uy * grad.tmin;
          var x2 = grad.mcx + grad.ux * grad.tmax, y2 = grad.mcy + grad.uy * grad.tmax;
          defs.push('<linearGradient id="' + id + '" gradientUnits="userSpaceOnUse" x1="' + fmt(x1) + '" y1="' + fmt(y1) + '" x2="' + fmt(x2) + '" y2="' + fmt(y2) + '">' + stops + '</linearGradient>');
        } else {
          defs.push('<radialGradient id="' + id + '" gradientUnits="userSpaceOnUse" cx="' + fmt(grad.mcx) + '" cy="' + fmt(grad.mcy) + '" r="' + fmt(Math.max(grad.r, 0.001)) + '">' + stops + '</radialGradient>');
        }
        fill = 'url(#' + id + ')';
      }
      if (sh.opacity < 1) extra += ' fill-opacity="' + fmt(sh.opacity) + '"';
      if (sealGaps) extra += ' stroke="' + fill + '" stroke-width="' + fmt(sealWidth) + '" stroke-linejoin="round"';
      body.push('<path fill-rule="evenodd" fill="' + fill + '"' + extra + ' d="' + sh.d + '"/>');
    }

    var sb = [];
    sb.push('<?xml version="1.0" encoding="UTF-8"?>');
    sb.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" shape-rendering="geometricPrecision" color-interpolation="sRGB">');
    if (defs.length) sb.push('<defs>' + defs.join('') + '</defs>');
    sb.push('<g>' + body.join('') + '</g>');
    sb.push('</svg>');
    return sb.join('\n');
  }

  /* ==========================================================================
   * 09. WEB WORKER (source mandiri, dibangun dari fungsi yang sama)
   * ========================================================================== */

  function workerMessageHandler(e) {
    var msg = e.data || {};
    if (msg.cmd !== 'trace') return;
    try {
      var res = traceCore(msg.image, msg.options);
      self.postMessage({ id: msg.id, ok: true, result: res });
    } catch (err) {
      self.postMessage({ id: msg.id, ok: false, error: String((err && err.message) || err) });
    }
  }

  function buildWorkerSource() {
    var fns = [
      clamp, rgb2lab, labDist2, fmt, toHex, vsub, vlen, vnorm, vdot, dist,
      maxDevFromChord, lineIntersect,
      isBlendPixel, buildColorSamples, boxRange, medianCut, kmeansRefine, mergeNearDuplicates, absorbSlivers, quantizeColors, assignLabels,
      connectedComponents, mergeMicroRegions,
      boxBlurField, marchingSquares, chainLoops,
      dedupe, simplifyDP, dpKeepIndices, fitLineLS, devFromLine, piecewiseLinear,
      detectCorners, maxCurvatureIndex,
      bern, bezierII, chordLengthParameterize, generateBezier, computeMaxError,
      newtonRaphsonRootFind, reparameterize, fitCubic, curveMaxDevFromChord, loopToPath,
      sampleStops, stopsFromSorted, fitRegionGradient,
      normalizeOptions, buildShape, buildSVG, traceCore, workerMessageHandler
    ];
    var body = fns.filter(function (f) { return typeof f === 'function'; })
      .map(function (f) { return f.toString(); }).join('\n;\n');
    // BINOM adalah array literal (bukan fungsi) -> diserialisasi via JSON agar valid.
    return '/* RAYENRIKO Trace Engine core (auto-generated worker) */\n'
      + body
      + '\n;var BINOM = ' + JSON.stringify(BINOM) + ';\n'
      + ';self.onmessage = function(e){ workerMessageHandler(e); };\n';
  }

  /* ==========================================================================
   * 10. API PUBLIK
   * ========================================================================== */

  var _worker = null, _workerUrl = null, _seq = 0, _pending = new Map();

  function ensureWorker() {
    if (_worker) return _worker;
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return null;
    try {
      _workerUrl = URL.createObjectURL(new Blob([buildWorkerSource()], { type: 'application/javascript' }));
      _worker = new Worker(_workerUrl);
    } catch (e) { _worker = null; return null; }
    _worker.onmessage = function (e) {
      var d = e.data || {}, p = _pending.get(d.id);
      if (!p) return;
      _pending.delete(d.id);
      if (d.ok) p.resolve(d.result); else p.reject(new Error(d.error));
    };
    _worker.onerror = function (e) {
      _pending.forEach(function (p) { p.reject(new Error('Worker error: ' + (e.message || 'unknown'))); });
      _pending.clear();
    };
    return _worker;
  }

  function toImageData(src) {
    return new Promise(function (resolve, reject) {
      if (!src) return reject(new Error('Sumber gambar kosong'));
      if (typeof ImageData !== 'undefined' && src instanceof ImageData) return resolve(src);
      if (src.data && src.width && src.height) return resolve(src);

      var draw = function (img, w, h) {
        var cv;
        if (typeof OffscreenCanvas !== 'undefined') cv = new OffscreenCanvas(w, h);
        else { cv = document.createElement('canvas'); cv.width = w; cv.height = h; }
        var ctx = cv.getContext('2d');
        if (!ctx) return reject(new Error('Canvas 2D context tidak tersedia'));
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(ctx.getImageData(0, 0, w, h));
      };

      if (typeof HTMLImageElement !== 'undefined' && src instanceof HTMLImageElement) {
        if (src.complete && src.naturalWidth) return draw(src, src.naturalWidth, src.naturalHeight);
        src.onload = function () { draw(src, src.naturalWidth, src.naturalHeight); };
        src.onerror = function () { reject(new Error('Gagal memuat gambar')); };
        return;
      }
      if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) return draw(src, src.width, src.height);

      var url = null, revoke = false;
      if (typeof Blob !== 'undefined' && src instanceof Blob) { url = URL.createObjectURL(src); revoke = true; }
      else if (typeof src === 'string') url = src;
      else return reject(new Error('Tipe sumber tidak didukung'));

      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = function () { draw(img, img.naturalWidth, img.naturalHeight); if (revoke) URL.revokeObjectURL(url); };
      img.onerror = function () { if (revoke) URL.revokeObjectURL(url); reject(new Error('Gagal memuat gambar')); };
      img.src = url;
    });
  }

  function trace(src, options) {
    return toImageData(src).then(function (img) {
      var wk = ensureWorker();
      var payload = { data: img.data, width: img.width, height: img.height };
      if (!wk) return traceCore(payload, options);
      return new Promise(function (resolve, reject) {
        var id = ++_seq;
        _pending.set(id, { resolve: resolve, reject: reject });
        try {
          wk.postMessage({ cmd: 'trace', id: id, image: { data: img.data, width: img.width, height: img.height }, options: options || {} });
        } catch (err) {
          _pending.delete(id);
          resolve(traceCore(payload, options));
        }
      });
    });
  }

  function traceSync(imageLike, options) { return traceCore(imageLike, options); }

  /* ---- Quality Control ------------------------------------------------ */

  function comparePixels(a, b, w, h) {
    var n = w * h;
    var sumAE = 0, within = 0, alphaMismatch = 0;
    var grayA = new Float32Array(n), grayB = new Float32Array(n);
    for (var i = 0, j = 0; i < a.length; i += 4, j++) {
      var d0 = Math.abs(a[i] - b[i]), d1 = Math.abs(a[i + 1] - b[i + 1]), d2 = Math.abs(a[i + 2] - b[i + 2]);
      sumAE += (d0 + d1 + d2) / 3;
      if (Math.max(d0, d1, d2) <= 24) within++;
      if (Math.abs(a[i + 3] - b[i + 3]) > 40) alphaMismatch++;
      grayA[j] = 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
      grayB[j] = 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2];
    }
    var edgeErr = 0, edgeTot = 0;
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var p = y * w + x;
        var ga = Math.abs(grayA[p + 1] - grayA[p - 1]) + Math.abs(grayA[p + w] - grayA[p - w]);
        var gb = Math.abs(grayB[p + 1] - grayB[p - 1]) + Math.abs(grayB[p + w] - grayB[p - w]);
        edgeErr += Math.abs(ga - gb);
        edgeTot += ga + gb;
      }
    }
    var edgeFidelity = edgeTot < 1e-6 ? 100 : 100 * (1 - edgeErr / edgeTot);
    return {
      meanAbsoluteError: sumAE / n,
      pixelMatchPercent: 100 * within / n,
      alphaMismatchPercent: 100 * alphaMismatch / n,
      edgeFidelityPercent: edgeFidelity,
      qualityScore: clamp(100 * (within / n) * 0.6 + edgeFidelity * 0.4, 0, 100)
    };
  }

  function verifySVG(svgString, originalImageData) {
    return new Promise(function (resolve, reject) {
      if (typeof Image === 'undefined' || typeof Blob === 'undefined') return resolve(null);
      var url = URL.createObjectURL(new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' }));
      var img = new Image();
      img.onload = function () {
        var w = originalImageData.width, h = originalImageData.height;
        var cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        var ctx = cv.getContext('2d');
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(comparePixels(originalImageData.data, ctx.getImageData(0, 0, w, h).data, w, h));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Gagal render SVG untuk verifikasi')); };
      img.src = url;
    });
  }

  // QC geometri: mendeteksi nilai tak valid, path kosong, node liar, dsb.
  function qcGeometry(svg, stats) {
    var issues = [];
    if (!/viewBox=/.test(svg)) issues.push('viewBox hilang');
    if (/NaN|Infinity|undefined/.test(svg)) issues.push('nilai numerik tidak valid (NaN/Infinity/undefined)');
    var re = /<path[^>]*d="([^"]+)"/g, m, empty = 0, paths = 0;
    while ((m = re.exec(svg))) {
      paths++;
      if (!/[LC]/.test(m[1])) empty++;
    }
    if (!paths) issues.push('tidak ada path yang dihasilkan');
    if (empty) issues.push(empty + ' path tanpa segmen kontur');
    if (stats && stats.shapes !== paths) issues.push('jumlah path (' + paths + ') != statistik (' + stats.shapes + ')');
    return { ok: issues.length === 0, issues: issues, pathCount: paths };
  }

  return {
    version: VERSION,
    name: 'RAYENRIKO Trace Engine',
    trace: trace,                 // async, memakai Web Worker (auto fallback)
    traceSync: traceSync,         // sinkron, langsung di thread pemanggil
    verify: verifySVG,            // render SVG + bandingkan pixel (QC #13)
    comparePixels: comparePixels,
    qc: qcGeometry,
    _internal: {
      normalizeOptions: normalizeOptions,
      buildWorkerSource: buildWorkerSource,
      traceCore: traceCore,
      buildColorSamples: buildColorSamples,
      medianCut: medianCut,
      kmeansRefine: kmeansRefine,
      mergeNearDuplicates: mergeNearDuplicates,
      isBlendPixel: isBlendPixel,
      quantizeColors: quantizeColors,
      assignLabels: assignLabels,
      connectedComponents: connectedComponents,
      buildShape: buildShape
    }
  };
});
