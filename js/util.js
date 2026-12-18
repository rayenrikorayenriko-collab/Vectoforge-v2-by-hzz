// Studio Trace - shared utilities (main-thread modules)
// Path model + color helpers used by the editors and exporters.

export const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
export const round = (v, n = 3) => {
  const f = Math.pow(10, n);
  return Math.round(v * f) / f;
};

let _uid = 0;
export function uid(prefix = 'id') {
  _uid += 1;
  return `${prefix}_${Date.now().toString(36)}_${_uid}`;
}

// ---------------------------------------------------------------------------
// Color helpers
// ---------------------------------------------------------------------------

export function normHex(hex) {
  if (!hex) return '#000000';
  let h = String(hex).trim();
  if (h[0] === '#') h = h.slice(1);
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (h.length === 8) h = h.slice(2); // drop alpha
  if (h.length !== 6) return '#000000';
  return '#' + h.toLowerCase();
}

/** Convert #rgb / #rrggbb / #aarrggbb into Alight Motion's #AARRGGBB. */
export function toAARRGGBB(hex, alpha = 1) {
  const h = normHex(hex).slice(1);
  const a = Math.round(clamp(alpha, 0, 1) * 255).toString(16).padStart(2, '0');
  return `#${a}${h}`.toUpperCase();
}

export function hexToRgb(hex) {
  const h = normHex(hex).slice(1);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export function rgbToHex(r, g, b) {
  const c = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

// ---------------------------------------------------------------------------
// Path model
// ---------------------------------------------------------------------------
// subpath = { start:[x,y], closed:boolean, segs:[ seg, ... ] }
// seg = { t:'L', p:[x,y] } | { t:'C', c1:[x,y], c2:[x,y], p:[x,y] }

export function pathD(paths) {
  let d = '';
  for (const sp of paths) {
    if (!sp.segs || sp.segs.length === 0) continue;
    d += `M${round(sp.start[0])} ${round(sp.start[1])}`;
    for (const s of sp.segs) {
      if (s.t === 'L') d += `L${round(s.p[0])} ${round(s.p[1])}`;
      else d += `C${round(s.c1[0])} ${round(s.c1[1])} ${round(s.c2[0])} ${round(s.c2[1])} ${round(s.p[0])} ${round(s.p[1])}`;
    }
    if (sp.closed) d += 'Z';
  }
  return d;
}

export function translatePaths(paths, dx, dy) {
  for (const sp of paths) {
    sp.start = [sp.start[0] + dx, sp.start[1] + dy];
    for (const s of sp.segs) {
      s.p = [s.p[0] + dx, s.p[1] + dy];
      if (s.t === 'C') {
        s.c1 = [s.c1[0] + dx, s.c1[1] + dy];
        s.c2 = [s.c2[0] + dx, s.c2[1] + dy];
      }
    }
  }
  return paths;
}

export function pathsBBox(paths) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const visit = (p) => {
    if (!p) return;
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  };
  for (const sp of paths) {
    visit(sp.start);
    for (const s of sp.segs) {
      visit(s.p);
      if (s.t === 'C') { visit(s.c1); visit(s.c2); }
    }
  }
  if (minX === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export function countNodes(paths) {
  let n = 0;
  for (const sp of paths) { n += 1; for (const s of sp.segs) n += (s.t === 'C' ? 3 : 1); }
  return n;
}

// Signed area of a single subpath (approximated from anchors; good for winding).
export function subpathSignedArea(sp) {
  const pts = [sp.start];
  for (const s of sp.segs) pts.push(s.p);
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export function reverseSubpath(sp) {
  const pts = [sp.start];
  for (const s of sp.segs) pts.push(s.p);
  const segs = sp.segs.slice().reverse();
  const newStart = pts[pts.length - 1];
  const out = { start: newStart, closed: sp.closed, segs: [] };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s.t === 'C') out.segs.push({ t: 'C', c1: s.c2, c2: s.c1, p: pts[i] });
    else out.segs.push({ t: 'L', p: pts[i] });
  }
  return out;
}

/** Even-odd safe: force hole subpaths to wind opposite to the outer path. */
export function normalizeWinding(paths) {
  if (paths.length < 2) return paths;
  const outer = paths[0];
  const outerSign = Math.sign(subpathSignedArea(outer)) || 1;
  const result = [outer];
  for (let i = 1; i < paths.length; i++) {
    const sp = paths[i];
    const sign = Math.sign(subpathSignedArea(sp)) || 1;
    result.push(sign === outerSign ? reverseSubpath(sp) : sp);
  }
  return result;
}

export function svgEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
