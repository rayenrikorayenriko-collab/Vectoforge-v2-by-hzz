// Studio Trace - SVG exporter
// Produces a real SVG document (vector paths), not a wrapped bitmap.
import { pathD, normalizeWinding, normHex, xmlEscape } from './util.js';

export function buildSvg(doc, options = {}) {
  const W = doc.width || 1000;
  const H = doc.height || 1000;
  const objects = (doc.objects || []).filter((o) => o.visible !== false).slice().sort((a, b) => a.z - b.z);
  const precision = options.precision ?? 3;
  const defs = [];
  const body = [];
  let gradId = 0;

  const fmt = (v) => {
    const p = Math.pow(10, precision);
    return String(Math.round(v * p) / p);
  };

  for (const obj of objects) {
    const paths = normalizeWinding(obj.paths.map((sp) => JSON.parse(JSON.stringify(sp))));
    const d = pathD(paths);
    if (!d) continue;
    let fill = 'none';
    let extra = '';
    const op = obj.opacity != null ? obj.opacity : 1;
    if (obj.fill && obj.fill.type === 'solid') {
      fill = normHex(obj.fill.color);
      if ((obj.fill.opacity ?? 1) < 1) extra += ` fill-opacity="${fmt(obj.fill.opacity)}"`;
    } else if (obj.fill && (obj.fill.type === 'linear' || obj.fill.type === 'radial')) {
      const id = `grad${++gradId}`;
      const stops = (obj.fill.stops || []).map((s) => `<stop offset="${fmt(s.offset)}" stop-color="${normHex(s.color)}" stop-opacity="${fmt(s.opacity ?? 1)}"/>`).join('');
      if (obj.fill.type === 'linear') {
        defs.push(`<linearGradient id="${id}" gradientUnits="objectBoundingBox" x1="${fmt(obj.fill.x1)}" y1="${fmt(obj.fill.y1)}" x2="${fmt(obj.fill.x2)}" y2="${fmt(obj.fill.y2)}">${stops}</linearGradient>`);
      } else {
        const dx = obj.fill.x2 - obj.fill.x1, dy = obj.fill.y2 - obj.fill.y1;
        const r = Math.max(1e-4, Math.hypot(dx, dy) || 0.5);
        defs.push(`<radialGradient id="${id}" gradientUnits="objectBoundingBox" cx="${fmt(obj.fill.x1)}" cy="${fmt(obj.fill.y1)}" r="${fmt(r)}">${stops}</radialGradient>`);
      }
      fill = `url(#${id})`;
    }
    if (op < 1) extra += ` opacity="${fmt(op)}"`;
    const name = obj.name ? ` id="${xmlEscape(obj.id || '')}" data-name="${xmlEscape(obj.name)}"` : '';
    body.push(`<path${name} d="${d}" fill="${fill}"${extra}/>`);
  }

  const bgRect = doc.background
    ? `<rect x="0" y="0" width="${W}" height="${H}" fill="${normHex(doc.background)}"/>`
    : '';
  const defsXml = defs.length ? `<defs>${defs.join('')}</defs>` : '';

  const indent = (s) => s.split('\n').map((l) => '  ' + l).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
${defsXml ? indent(defsXml) + '\n' : ''}${bgRect ? indent(bgRect) + '\n' : ''}${indent(body.join('\n'))}
</svg>
`;
}
