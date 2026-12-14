// VectorForge - Generator ekspor vektor.
// Target utama: XML project Alight Motion (ffver 106) yang mengikuti skema scene:
// <scene ...> berisi <shape> dengan <transform>, <fillColor>, dan
// <parameter><contour d="..."/></parameter> (exclude="true" untuk lubang).
// Target tambahan (format vektor universal yang dibaca editor lain):
//   - SVG 1.1  (Inkscape, Figma, Canva, Motion Ninja, dll.)
//   - Lottie JSON (After Effects/Bodymovin dan app yang mendukung Lottie)
//   - HTML viewer (embed SVG)
import { nodesToPathData } from './trace.js';
import { buildSVG } from './svg.js';

const AM_VER = '1028425';
const AM = 'com.alightcreative.motion/5.0.273.1028425';
const FPS = 30;
const TOTAL_TIME = 5000;

function f6(v) { return (+v).toFixed(6); }
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function escAttr(s) { return esc(s); }

// #RRGGBB + opacity -> #AARRGGBB
function toARGB(hex, opacity = 1) {
  let r = 0, g = 0, b = 0;
  if (/^#?[0-9a-f]{6}$/i.test(hex)) {
    const h = hex.replace('#', '');
    r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16);
  } else if (/^#?[0-9a-f]{8}$/i.test(hex)) {
    return '#' + hex.replace('#', '').toUpperCase();
  }
  const a = Math.round(Math.max(0, Math.min(1, opacity)) * 255);
  const A = a.toString(16).padStart(2, '0');
  return '#' + (A + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')).toUpperCase();
}

function hexToRgb01(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(hex || '');
  if (!m) return [0, 0, 0];
  const h = m[1];
  return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
}

// Default transparan (bukan abu-abu) agar hasil tidak tampak grigi.
function bgColor(name) {
  switch (name) {
    case 'black': return '#FF000000';
    case 'white': return '#FFFFFFFF';
    case 'grey': return '#FFD8D8D8';
    case 'green': return '#FF00FF00';
    case 'blue': return '#FF0000FF';
    case 'transparent': return '#00000000';
    default: return '#00000000';
  }
}

// ---------------------------------------------------------------
// Optimasi node untuk ekspor (mencegah titik menumpuk)
function optimizeNodes(nodes, quality, preserveSharp) {
  if (quality === 'maximumPrecision') return nodes;
  const out = nodes.slice();
  const minGap = quality === 'cleanNodes' ? 1.6 : quality === 'smoothCurve' ? 1.1 : 0.9;
  const res = [out[0]];
  for (let i = 1; i < out.length; i++) {
    const prev = res[res.length - 1], cur = out[i];
    const isCorner = cur.type === 'corner' || prev.type === 'corner';
    if (preserveSharp && isCorner) { res.push(cur); continue; }
    if (Math.hypot(cur.x - prev.x, cur.y - prev.y) >= minGap) res.push(cur);
    else res[res.length - 1] = cur; // buang titik berdekatan
  }
  while (res.length > 2 && Math.hypot(res[0].x - res[res.length - 1].x, res[0].y - res[res.length - 1].y) < 1e-6) res.pop();
  return res.length >= 3 ? res : nodes;
}

function prepareLayers(model, settings) {
  const quality = settings.quality || 'balanced';
  const preserveSharp = settings.preserveSharpCorners !== false;
  return (model.layers || []).map(layer => {
    if (layer.visible === false) return null;
    const subpaths = (layer.subpaths || []).map(sp => ({
      nodes: optimizeNodes(sp.nodes, quality, preserveSharp),
      depth: sp.depth || 0,
    })).filter(sp => sp.nodes.length >= 3);
    if (!subpaths.length) return null;
    return { ...layer, subpaths };
  }).filter(Boolean);
}

// ---------------------------------------------------------------
// Generator: Alight Motion XML (ffver 106)
export function generateAlightMotionXML(model, settings = {}) {
  const warnings = [];
  const canvasW = Math.round(settings.canvasWidth || model.width);
  const canvasH = Math.round(settings.canvasHeight || model.height);
  const precision = settings.pathPrecision != null ? settings.pathPrecision : 2;
  const posX = settings.positionX || 0;
  const posY = settings.positionY || 0;
  const layerOrg = settings.layerOrganization || 'flat';
  const splitHoles = settings.splitHoles !== false;
  const projectName = settings.projectName || 'VectorForge Project';

  let scale = settings.importScale;
  if (scale == null || scale === 'auto' || scale === 0) scale = canvasW / model.width;

  const layers = prepareLayers(model, settings);
  if (!layers.length) warnings.push('Tidak ada layer yang dapat diekspor.');

  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<!-- Dibuat dengan VectorForge - generator project Alight Motion -->');
  const sceneAttrs = [
    `title="${esc(projectName)}"`,
    `width="${canvasW}"`, `height="${canvasH}"`,
    `exportWidth="${canvasW}"`, `exportHeight="${canvasH}"`,
    `bgcolor="${bgColor(settings.background)}"`,
    `totalTime="${TOTAL_TIME}"`, `fps="${FPS}"`,
    `modifiedTime="${Date.now()}"`,
    `amver="${AM_VER}"`, `ffver="106"`,
    `am="${AM}"`, `amplatform="android"`,
  ];
  lines.push(`<scene ${sceneAttrs.join(' ')}>`);

  let nextId = 1;
  let parentId = null;
  if (layerOrg === 'grouped') {
    parentId = nextId++;
    lines.push(`  <nullobj id="${parentId}" label="Group 1" startTime="0" endTime="${TOTAL_TIME}">`);
    lines.push(`    <transform><location value="0.000000,0.000000,0.000000"/></transform>`);
    lines.push(`  </nullobj>`);
  }

  const stats = { elements: 0, contours: 0, knots: 0 };
  let idx = 0;
  for (const layer of layers) {
    idx++;
    const opacity = layer.opacity != null ? layer.opacity : 1;
    const label = (layer.name && layer.name.trim()) ? layer.name.trim() : ('Shape ' + idx);
    const id = nextId++;
    const attrs = [`id="${id}"`, `label="${esc(label)}"`, `startTime="0"`, `endTime="${TOTAL_TIME}"`, `fillType="color"`];
    if (parentId != null) attrs.splice(2, 0, `parent="${parentId}"`);
    lines.push(`  <shape ${attrs.join(' ')}>`);

    lines.push(`    <transform>`);
    lines.push(`      <location value="${f6(posX)},${f6(posY)},0.000000"/>`);
    if (Math.abs(scale - 1) > 1e-6) lines.push(`      <scale value="${f6(scale)},${f6(scale)}"/>`);
    if (opacity < 1) lines.push(`      <opacity value="${f6(opacity)}"/>`);
    lines.push(`    </transform>`);

    lines.push(`    <fillColor value="${toARGB(layer.color, 1)}"/>`);

    lines.push(`    <parameter>`);
    if (splitHoles && layer.subpaths.some(sp => (sp.depth || 0) > 0)) {
      for (const sp of layer.subpaths) {
        const d = nodesToPathData([sp], precision);
        const isHole = (sp.depth || 0) % 2 === 1;
        lines.push(`      <contour d="${d}"${isHole ? ' exclude="true"' : ''}/>`);
        stats.contours++; stats.knots += sp.nodes.length;
      }
    } else {
      const d = nodesToPathData(layer.subpaths, precision);
      lines.push(`      <contour d="${d}"/>`);
      stats.contours++;
      stats.knots += layer.subpaths.reduce((a, s) => a + s.nodes.length, 0);
    }
    lines.push(`    </parameter>`);

    if (layer.stroke && layer.stroke !== 'none') warnings.push(`Layer "${label}": stroke diekspor sebagai border — verifikasi tampilan di Alight Motion.`);
    if (/gradient/i.test(layer.color || '')) warnings.push(`Layer "${label}": gradient tidak didukung; diekspor sebagai warna solid.`);

    lines.push(`  </shape>`);
    stats.elements++;
  }

  lines.push('</scene>');
  let xml = lines.join('\n');
  if (settings.outputStyle && settings.outputStyle !== 'pretty') {
    xml = xml.replace(/\n\s*/g, '').replace(/>\s+</g, '><');
  }
  return { xml, warnings, stats, scale };
}

// ---------------------------------------------------------------
// Generator: Lottie (Bodymovin) JSON
function nodesToLottiePath(nodes, reverse) {
  let nds = nodes;
  if (reverse) {
    nds = [];
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      nds.push({ x: n.x, y: n.y, inX: n.outX, inY: n.outY, outX: n.inX, outY: n.inY });
    }
  }
  const r = (v) => Math.round(v * 100) / 100;
  const v = [], iA = [], oA = [];
  for (const n of nds) {
    v.push([r(n.x), r(n.y)]);
    iA.push([r(n.inX - n.x), r(n.inY - n.y)]);
    oA.push([r(n.outX - n.x), r(n.outY - n.y)]);
  }
  return { v, i: iA, o: oA, c: true };
}

export function generateLottie(model, settings = {}) {
  const warnings = [];
  const W = Math.round(settings.canvasWidth || model.width);
  const H = Math.round(settings.canvasHeight || model.height);
  const layers = prepareLayers(model, settings);
  if (!layers.length) warnings.push('Tidak ada layer yang dapat diekspor.');
  const op = Math.round(FPS * TOTAL_TIME / 1000);

  const outLayers = layers.map((layer, idx) => {
    const items = [];
    for (const sp of layer.subpaths) {
      const isHole = (sp.depth || 0) % 2 === 1;
      items.push({ ty: 'sh', ks: { a: 0, k: nodesToLottiePath(sp.nodes, isHole) } });
    }
    const rgb = hexToRgb01(layer.color);
    items.push({ ty: 'fl', c: { a: 0, k: rgb }, o: { a: 0, k: Math.round((layer.opacity != null ? layer.opacity : 1) * 100) } });
    items.push({ ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } });
    return {
      ddd: 0, ind: idx + 1, ty: 4, nm: (layer.name && layer.name.trim()) || ('Shape ' + (idx + 1)), sr: 1,
      ks: {
        o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, p: { a: 0, k: [0, 0, 0] }, a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] },
      },
      ao: 0,
      shapes: [{ ty: 'gr', nm: 'Group ' + (idx + 1), it: items }],
      ip: 0, op, st: 0, bm: 0,
    };
  });

  if (layers.some(l => l.subpaths.some(sp => (sp.depth || 0) > 0))) {
    warnings.push('Lubang diekspor sebagai subpath berlawanan arah (aturan fill nonzero Lottie).');
  }
  const json = {
    v: '5.7.4', fr: FPS, ip: 0, op, w: W, h: H,
    nm: settings.projectName || 'VectorForge', ddd: 0, assets: [], layers: outLayers,
  };
  const stats = { elements: outLayers.length, contours: outLayers.reduce((a, l) => a + l.shapes[0].it.filter(i => i.ty === 'sh').length, 0), knots: layers.reduce((a, l) => a + l.subpaths.reduce((b, s) => b + s.nodes.length, 0), 0) };
  const content = settings.outputStyle === 'minified' ? JSON.stringify(json) : JSON.stringify(json, null, 2);
  return { content, warnings, stats };
}

// ---------------------------------------------------------------
// Generator: HTML viewer (embed SVG)
export function generateHTMLViewer(model, settings = {}) {
  const W = Math.round(settings.canvasWidth || model.width);
  const H = Math.round(settings.canvasHeight || model.height);
  const svg = buildSVG(model, {
    variant: 'standard', width: W, height: H, viewBox: true,
    background: settings.background && settings.background !== 'transparent' && settings.background !== 'grey' ? undefined : 'transparent',
    fillRule: 'evenodd', precision: Math.min(3, settings.pathPrecision != null ? settings.pathPrecision : 2),
  });
  const name = settings.projectName || 'VectorForge';
  const content = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escAttr(name)}</title>
<style>
  html,body{margin:0;height:100%;background:#0b0e13;}
  .wrap{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;}
  .wrap svg{max-width:100%;max-height:100%;height:auto;width:auto;}
</style>
</head>
<body>
<div class="wrap">
${svg}
</div>
</body>
</html>`;
  return { content, warnings: [], stats: { elements: model.layers.length, contours: model.layers.length, knots: 0 } };
}

// ---------------------------------------------------------------
// Daftar target ekspor (dipakai UI + dispatcher)
export const EXPORT_TARGETS = [
  { value: 'am106', label: 'Alight Motion — Project XML (ffver 106)', ext: 'xml', mime: 'application/xml' },
  { value: 'svg', label: 'SVG 1.1 — vektor universal (Canva, Figma, Motion Ninja, …)', ext: 'svg', mime: 'image/svg+xml' },
  { value: 'lottie', label: 'Lottie JSON — animasi vektor (AE/Bodymovin & app Lottie)', ext: 'json', mime: 'application/json' },
  { value: 'html', label: 'HTML — viewer (embed SVG)', ext: 'html', mime: 'text/html' },
];

export function targetInfo(value) {
  return EXPORT_TARGETS.find(t => t.value === value) || EXPORT_TARGETS[0];
}

// ---------------------------------------------------------------
// Dispatcher ekspor: kembalikan { fileName, content, mime, warnings, stats, target }
export function generateExport(model, settings = {}) {
  const target = settings.compatibility || settings.target || 'am106';
  const base = String(settings.projectName || 'VectorForge').replace(/[^\w.\-]+/g, '_') || 'VectorForge';

  if (target === 'svg') {
    const W = Math.round(settings.canvasWidth || model.width);
    const H = Math.round(settings.canvasHeight || model.height);
    const bg = settings.background === 'transparent' || settings.background === 'grey' || !settings.background ? 'transparent' : settings.background;
    const content = buildSVG(model, {
      variant: settings.outputStyle === 'minified' ? 'optimized' : 'standard',
      width: W, height: H, viewBox: true, background: bg, fillRule: 'evenodd',
      precision: Math.min(4, settings.pathPrecision != null ? settings.pathPrecision : 2),
    });
    return { fileName: base + '.svg', content, mime: 'image/svg+xml', warnings: [], stats: { elements: model.layers.length, contours: model.layers.length, knots: 0 }, target };
  }
  if (target === 'lottie') {
    const r = generateLottie(model, settings);
    return { fileName: base + '.json', content: r.content, mime: 'application/json', warnings: r.warnings, stats: r.stats, target };
  }
  if (target === 'html') {
    const r = generateHTMLViewer(model, settings);
    return { fileName: base + '.html', content: r.content, mime: 'text/html', warnings: r.warnings, stats: r.stats, target };
  }
  const r = generateAlightMotionXML(model, settings);
  return { fileName: base + '.xml', content: r.xml, mime: 'application/xml', warnings: r.warnings, stats: r.stats, scale: r.scale, target };
}

// ---------------------------------------------------------------
// Validasi XML: parse ulang + cek struktur minimal
export function validateXML(xml) {
  const errors = [];
  const info = {};
  try {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const perr = doc.querySelector('parsererror');
    if (perr) { errors.push('XML tidak dapat di-parse: ' + perr.textContent.slice(0, 120)); return { ok: false, errors, info }; }
    const root = doc.documentElement;
    info.root = root.tagName;
    if (root.tagName !== 'scene' && root.tagName !== 'svg') errors.push('Elemen akar harus <scene> atau <svg>.');
    info.width = root.getAttribute('width');
    info.height = root.getAttribute('height');
    const shapes = root.querySelectorAll('shape');
    const paths = root.querySelectorAll('path');
    info.elements = shapes.length + paths.length;
    if (root.tagName === 'scene') {
      let contours = 0, withContour = 0;
      shapes.forEach(s => {
        const c = s.querySelectorAll('contour');
        contours += c.length;
        if (c.length > 0) withContour++;
        if (!s.getAttribute('id')) errors.push('Elemen tanpa id.');
        if (!s.getAttribute('startTime') || !s.getAttribute('endTime')) errors.push('Elemen tanpa startTime/endTime.');
      });
      info.contours = contours;
      if (shapes.length > 0 && withContour === 0) errors.push('Tidak ada <contour> pada elemen shape.');
    } else {
      info.contours = paths.length;
    }
  } catch (e) {
    errors.push('Gagal memvalidasi: ' + e.message);
  }
  return { ok: errors.length === 0, errors, info };
}
