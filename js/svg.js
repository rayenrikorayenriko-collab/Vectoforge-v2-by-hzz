// VectorForge - SVG: serialisasi model, parsing path, dan pembuatan berkas SVG
import { nodesToPathData } from './trace.js';

const num = (v, p = 2) => {
  const s = (+v).toFixed(p);
  return s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') || '0';
};

// ---------------------------------------------------------------
// Model -> string SVG
export function buildSVG(model, opts = {}) {
  const {
    variant = 'standard',
    width = model.width,
    height = model.height,
    viewBox = true,
    background = 'transparent',
    fillRule = 'evenodd',
    pathOptimization = false,
    precision = 2,
  } = opts;

  const vb = viewBox === false ? '' : `viewBox="0 0 ${model.width} ${model.height}"`;
  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="${num(width, 0)}" height="${num(height, 0)}"${vb ? ' ' + vb : ''}>`;
  const parts = [head];

  if (background && background !== 'transparent') {
    parts.push(`<rect width="100%" height="100%" fill="${background}"/>`);
  }

  const multiline = variant !== 'optimized';
  const nl = multiline ? '\n' : '';
  const ind = multiline ? '  ' : '';

  for (const layer of model.layers) {
    if (layer.visible === false) continue;
    const attrs = [
      `fill="${layer.color || '#000000'}"`,
      `fill-rule="${fillRule}"`,
    ];
    if (layer.opacity != null && layer.opacity !== 1) attrs.push(`opacity="${num(layer.opacity)}"`);
    if (layer.stroke && layer.stroke !== 'none') {
      attrs.push(`stroke="${layer.stroke}"`);
      attrs.push(`stroke-width="${num(layer.strokeWidth || 1)}"`);
    }

    let d = layer.d;
    if (pathOptimization) {
      d = d.replace(/\s+/g, ' ').replace(/([MLCZmlcz]) /g, '$1');
    } else if (variant !== 'optimized') {
      d = layer.d; // sudah rapi
    }

    if (variant === 'layered') {
      parts.push(`${ind}<g id="${layer.id}" data-name="${escapeAttr(layer.name || '')}">`);
      parts.push(`${ind}${ind}<path d="${d}" ${attrs.join(' ')}/>`);
      parts.push(`${ind}</g>`);
    } else if (variant === 'editable') {
      const nm = layer.name ? ` data-name="${escapeAttr(layer.name)}"` : '';
      parts.push(`${ind}<path id="${layer.id}"${nm} d="${d}" ${attrs.join(' ')}/>`);
    } else {
      parts.push(`${ind}<path d="${d}" ${attrs.join(' ')}/>`);
    }
  }

  parts.push('</svg>');
  return parts.join(nl);
}

function escapeAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

// ---------------------------------------------------------------
// Parser path "d" -> subpath node (mendukung M L H V C S Q T A Z)
export function parsePathData(d) {
  const tokens = tokenize(d);
  const subpaths = [];
  let cur = null;
  let x = 0, y = 0, sx = 0, sy = 0;
  let prevC2 = null, prevQ = null;
  let i = 0;

  const startSub = (px, py) => {
    cur = { nodes: [], closed: false };
    pushNode(cur, px, py);
  };
  const pushNode = (sub, px, py) => {
    const n = { x: px, y: py, inX: px, inY: py, outX: px, outY: py, type: 'corner' };
    sub.nodes.push(n);
    return n;
  };
  const last = () => cur.nodes[cur.nodes.length - 1];

  let cmd = null;
  while (i < tokens.length) {
    const tk = tokens[i];
    if (typeof tk === 'string') { cmd = tk; i++; }
    else if (cmd == null) { i++; continue; }
    // jika cmd null dan angka, ulangi cmd terakhir (tidak terjadi karena cmd diset)

    switch (cmd) {
      case 'M': case 'm': {
        const nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 'm') { x += nx; y += ny; } else { x = nx; y = ny; }
        if (cur) subpaths.push(cur);
        startSub(x, y);
        sx = x; sy = y;
        cmd = cmd === 'm' ? 'l' : 'L';
        break;
      }
      case 'L': case 'l': {
        const nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 'l') { x += nx; y += ny; } else { x = nx; y = ny; }
        pushNode(cur, x, y);
        break;
      }
      case 'H': case 'h': {
        const nx = +tokens[i++];
        x = cmd === 'h' ? x + nx : nx;
        pushNode(cur, x, y);
        break;
      }
      case 'V': case 'v': {
        const ny = +tokens[i++];
        y = cmd === 'v' ? y + ny : ny;
        pushNode(cur, x, y);
        break;
      }
      case 'C': case 'c': {
        let x1 = +tokens[i++], y1 = +tokens[i++], x2 = +tokens[i++], y2 = +tokens[i++], nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 'c') { x1 += x; y1 += y; x2 += x; y2 += y; nx += x; ny += y; }
        last().outX = x1; last().outY = y1;
        const nd = pushNode(cur, nx, ny); nd.inX = x2; nd.inY = y2;
        x = nx; y = ny; prevC2 = { x: x2, y: y2 }; prevQ = null;
        break;
      }
      case 'S': case 's': {
        let x2 = +tokens[i++], y2 = +tokens[i++], nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 's') { x2 += x; y2 += y; nx += x; ny += y; }
        const ref = prevC2 ? { x: 2 * x - prevC2.x, y: 2 * y - prevC2.y } : { x, y };
        last().outX = ref.x; last().outY = ref.y;
        const nd = pushNode(cur, nx, ny); nd.inX = x2; nd.inY = y2;
        x = nx; y = ny; prevC2 = { x: x2, y: y2 }; prevQ = null;
        break;
      }
      case 'Q': case 'q': {
        let x1 = +tokens[i++], y1 = +tokens[i++], nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 'q') { x1 += x; y1 += y; nx += x; ny += y; }
        const c0 = { x: x + 2 / 3 * (x1 - x), y: y + 2 / 3 * (y1 - y) };
        const c1 = { x: nx + 2 / 3 * (x1 - nx), y: ny + 2 / 3 * (y1 - ny) };
        last().outX = c0.x; last().outY = c0.y;
        const nd = pushNode(cur, nx, ny); nd.inX = c1.x; nd.inY = c1.y;
        x = nx; y = ny; prevQ = { x: x1, y: y1 }; prevC2 = null;
        break;
      }
      case 'T': case 't': {
        let nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 't') { nx += x; ny += y; }
        const q = prevQ ? { x: 2 * x - prevQ.x, y: 2 * y - prevQ.y } : { x, y };
        const c0 = { x: x + 2 / 3 * (q.x - x), y: y + 2 / 3 * (q.y - y) };
        const c1 = { x: nx + 2 / 3 * (q.x - nx), y: ny + 2 / 3 * (q.y - ny) };
        last().outX = c0.x; last().outY = c0.y;
        const nd = pushNode(cur, nx, ny); nd.inX = c1.x; nd.inY = c1.y;
        x = nx; y = ny; prevQ = q; prevC2 = null;
        break;
      }
      case 'A': case 'a': {
        const rx = +tokens[i++], ry = +tokens[i++], rot = +tokens[i++], laf = +tokens[i++], sf = +tokens[i++];
        let nx = +tokens[i++], ny = +tokens[i++];
        if (cmd === 'a') { nx += x; ny += y; }
        const curves = arcToCubic(x, y, rx, ry, rot, laf, sf, nx, ny);
        for (const c of curves) {
          last().outX = c[0]; last().outY = c[1];
          const nd = pushNode(cur, c[4], c[5]); nd.inX = c[2]; nd.inY = c[3];
        }
        x = nx; y = ny; prevC2 = null; prevQ = null;
        break;
      }
      case 'Z': case 'z': {
        if (cur) {
          cur.closed = true;
          // hapus node terakhir jika sama dengan titik awal
          const n0 = cur.nodes[0], nl = last();
          if (cur.nodes.length > 1 && Math.hypot(n0.x - nl.x, n0.y - nl.y) < 1e-6) {
            n0.inX = nl.inX; n0.inY = nl.inY;
            cur.nodes.pop();
          }
          subpaths.push(cur);
          cur = null;
        }
        x = sx; y = sy;
        break;
      }
      default:
        i++;
    }
  }
  if (cur && cur.nodes.length > 1) subpaths.push(cur);
  return subpaths.filter(sp => sp.nodes.length >= 2);
}

function tokenize(d) {
  const out = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|(-?\d*\.?\d+(?:e[-+]?\d+)?)/g;
  let m;
  while ((m = re.exec(d)) !== null) {
    if (m[1]) out.push(m[1]);
    else out.push(parseFloat(m[2]));
  }
  return out;
}

// Aproksimasi busur elips dengan kurva kubik
function arcToCubic(x1, y1, rx, ry, phiDeg, fa, fs, x2, y2) {
  if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
  const phi = (phiDeg * Math.PI) / 180;
  const cosp = Math.cos(phi), sinp = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cosp * dx + sinp * dy;
  const y1p = -sinp * dx + cosp * dy;
  const rx2 = rx * rx, ry2 = ry * ry;
  const lam = (x1p * x1p) / rx2 + (y1p * y1p) / ry2;
  if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
  let sign = fa === fs ? -1 : 1;
  const num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
  const den = rx2 * y1p * y1p + ry2 * x1p * x1p;
  let co = sign * Math.sqrt(Math.max(0, num / den));
  const cxp = co * (rx * y1p) / ry;
  const cyp = co * -(ry * x1p) / rx;
  const cx = cosp * cxp - sinp * cyp + (x1 + x2) / 2;
  const cy = sinp * cxp + cosp * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let a = Math.acos(Math.max(-1, Math.min(1, dot / len)));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };
  const theta1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!fs && dTheta > 0) dTheta -= 2 * Math.PI;
  if (fs && dTheta < 0) dTheta += 2 * Math.PI;
  const segs = Math.ceil(Math.abs(dTheta / (Math.PI / 2)));
  const out = [];
  const delta = dTheta / segs;
  const t = (4 / 3) * Math.tan(delta / 4);
  let th = theta1;
  for (let i = 0; i < segs; i++) {
    const th2 = th + delta;
    const p1 = arcPoint(rx, ry, cosp, sinp, cx, cy, th);
    const p2 = arcPoint(rx, ry, cosp, sinp, cx, cy, th2);
    const d1 = arcDeriv(rx, ry, cosp, sinp, th);
    const d2 = arcDeriv(rx, ry, cosp, sinp, th2);
    out.push([p1.x + t * d1.x, p1.y + t * d1.y, p2.x - t * d2.x, p2.y - t * d2.y, p2.x, p2.y]);
    th = th2;
  }
  return out;
}
function arcPoint(rx, ry, cosp, sinp, cx, cy, th) {
  const x = rx * Math.cos(th), y = ry * Math.sin(th);
  return { x: cosp * x - sinp * y + cx, y: sinp * x + cosp * y + cy };
}
function arcDeriv(rx, ry, cosp, sinp, th) {
  const x = -rx * Math.sin(th), y = ry * Math.cos(th);
  return { x: cosp * x - sinp * y, y: sinp * x + cosp * y };
}

// ---------------------------------------------------------------
// Parse dokumen SVG sederhana -> model (untuk impor)
export function parseSVG(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const svg = doc.querySelector('svg');
  if (!svg) throw new Error('SVG tidak valid');
  let width = parseFloat(svg.getAttribute('width')) || 0;
  let height = parseFloat(svg.getAttribute('height')) || 0;
  const vbAttr = svg.getAttribute('viewBox');
  if (vbAttr) {
    const vb = vbAttr.split(/[\s,]+/).map(Number);
    if (!width) width = vb[2];
    if (!height) height = vb[3];
  }
  if (!width) width = 512;
  if (!height) height = 512;

  const layers = [];
  const paths = svg.querySelectorAll('path');
  let idx = 0;
  paths.forEach((p) => {
    const d = p.getAttribute('d');
    if (!d) return;
    const subpaths = parsePathData(d);
    if (!subpaths.length) return;
    const fill = p.getAttribute('fill') || '#000000';
    const g = p.closest('g');
    const name = (g && g.getAttribute('data-name')) || p.getAttribute('data-name') || p.id || ('Path ' + (++idx));
    layers.push({
      id: p.id || ('P' + (++idx)),
      name,
      color: fill === 'none' ? '#00000000' : fill,
      opacity: parseFloat(p.getAttribute('opacity') || p.getAttribute('fill-opacity') || '1'),
      visible: true,
      locked: false,
      fillRule: p.getAttribute('fill-rule') || 'evenodd',
      subpaths,
      d: nodesToPathData(subpaths, 3),
    });
  });
  return { width, height, layers, source: 'imported' };
}
