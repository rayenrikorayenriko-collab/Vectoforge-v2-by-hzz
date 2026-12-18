// Studio Trace - Alight Motion XML exporter
// -------------------------------------------------------------------------
// Written against the reverse-engineered Alight Motion project format
// (scene / media / elements / transform / property / keyframes, format v106).
//
// Vector parts are emitted as *imported* (custom) shapes: a <shape> with no
// s=".slug" attribute whose outline lives in a direct <path> child. A single
// contour uses <path d="..."/>; a shape with holes uses one <contour> per
// subpath inside <path>, with every inner (hole) contour flagged
// exclude="true". This matches the native Alight Motion 5.0.273 Android schema
// (verified from device-exported projects). Geometry is stored relative to the
// scene centre and placed with <transform><location w/2,h/2></transform>,
// which is the proven layout Alight Motion imports reliably.
//
// Everything is exported FLAT: no group layers, no <nullobj>, no parent links.
// Each traced region becomes its own top-level shape so the objects show up
// directly in Alight Motion without any nesting.
// -------------------------------------------------------------------------
import { toAARRGGBB, xmlEscape } from './util.js';

const AM_DEFAULTS = {
  amver: '1028425',
  am: 'com.alightcreative.motion/5.0.273.1028425',
  amplatform: 'android',
  fps: '60',
  duration: 3000,
};

const f = (v) => (Math.round((Number(v) || 0) * 1000) / 1000).toString();
const f6 = (v) => (Number(v) || 0).toFixed(6);

function transformXml(ind, cx, cy, opacity) {
  const lines = [`${ind}    <location value="${f6(cx)},${f6(cy)},0.000000"/>`];
  if (opacity != null && opacity < 1) lines.push(`${ind}    <opacity value="${f6(opacity)}"/>`);
  return `${ind}  <transform>\n${lines.join('\n')}\n${ind}  </transform>`;
}

function shapeXml(obj, id, duration, indent, cx, cy) {
  const ind = indent || '  ';
  // store geometry relative to the scene centre; place with <transform>
  const paths = obj.paths.map((sp) => JSON.parse(JSON.stringify(sp)));
  for (const sp of paths) {
    sp.start = [sp.start[0] - cx, sp.start[1] - cy];
    for (const s of sp.segs) {
      s.p = [s.p[0] - cx, s.p[1] - cy];
      if (s.t === 'C') { s.c1 = [s.c1[0] - cx, s.c1[1] - cy]; s.c2 = [s.c2[0] - cx, s.c2[1] - cy]; }
    }
  }
  const label = xmlEscape(obj.name || 'Shape');
  const attrs = [
    `id="${id}"`,
    `label="${label}"`,
    `startTime="0"`,
    `endTime="${duration}"`,
    `fillType="color"`,
    `mediaFillMode="fill"`,
  ].join(' ');

  const parts = [`${ind}<shape ${attrs}>`];
  parts.push(transformXml(ind, cx, cy, obj.opacity ?? 1));

  if (obj.fill && obj.fill.type === 'solid') {
    const alpha = (obj.opacity ?? 1) * (obj.fill.opacity ?? 1);
    parts.push(`${ind}  <fillColor value="${toAARRGGBB(obj.fill.color, alpha)}"/>`);
  } else if (obj.fill && (obj.fill.type === 'linear' || obj.fill.type === 'radial')) {
    const stops = obj.fill.stops || [];
    const first = stops[0] || { color: '#000000', opacity: 1 };
    const last = stops[stops.length - 1] || { color: '#ffffff', opacity: 1 };
    parts.push(`${ind}  <fillColor value="${toAARRGGBB(first.color, (obj.opacity ?? 1) * (first.opacity ?? 1))}"/>`);
    parts.push(`${ind}  <gradient type="${obj.fill.type}" startColor="${toAARRGGBB(first.color, first.opacity ?? 1)}" endColor="${toAARRGGBB(last.color, last.opacity ?? 1)}" start="${f(obj.fill.x1)},${f(obj.fill.y1)}" end="${f(obj.fill.x2)},${f(obj.fill.y2)}"/>`);
  } else {
    parts.push(`${ind}  <fillColor value="#FFFFFFFF"/>`);
  }

  parts.push(pathElementXml(paths, ind));
  parts.push(`${ind}</shape>`);
  return parts.join('\n');
}

// One contour -> SVG path data in "d". Alight Motion wants explicit
// separators between tokens and an explicit Z close, otherwise the outline
// can be dropped or left open.
function contourD(sp) {
  const r = (v) => String(Math.round((Number(v) || 0) * 1000) / 1000);
  const out = [`M ${r(sp.start[0])} ${r(sp.start[1])}`];
  for (const s of sp.segs) {
    if (s.t === 'L') out.push(`L ${r(s.p[0])} ${r(s.p[1])}`);
    else out.push(`C ${r(s.c1[0])} ${r(s.c1[1])} ${r(s.c2[0])} ${r(s.c2[1])} ${r(s.p[0])} ${r(s.p[1])}`);
  }
  out.push('Z');
  return out.join(' ');
}

// Alight Motion stores an imported shape's outline in a direct <path> child.
// One contour -> <path d="..."/>. Holes -> nested <contour> elements, the
// first being the outer boundary and the rest (inner boundaries) flagged
// exclude="true" so Alight Motion cuts them out instead of filling them.
function pathElementXml(paths, ind) {
  const drawable = paths.filter((sp) => sp.segs && sp.segs.length);
  if (drawable.length === 0) return `${ind}  <path d=""/>`;
  if (drawable.length === 1) {
    return `${ind}  <path d="${xmlEscape(contourD(drawable[0]))}"/>`;
  }
  const lines = [`${ind}  <path>`];
  drawable.forEach((sp, i) => {
    const ex = i === 0 ? '' : ' exclude="true"';
    lines.push(`${ind}    <contour${ex} d="${xmlEscape(contourD(sp))}"/>`);
  });
  lines.push(`${ind}  </path>`);
  return lines.join('\n');
}

export function buildAmXml(doc, options = {}) {
  const W = Math.round(doc.width || 1080);
  const H = Math.round(doc.height || 1080);
  const duration = Math.max(1, Math.round(options.duration || AM_DEFAULTS.duration));
  const fps = options.fps || AM_DEFAULTS.fps;
  const title = xmlEscape(options.title || 'Studio Trace Project');
  const bg = doc.background ? toAARRGGBB(doc.background, 1) : '#00000000';

  const objects = (doc.objects || []).filter((o) => o.visible !== false).slice().sort((a, b) => a.z - b.z);

  const bodyLines = [];
  let nextId = 1;

  // Flat export: every object is a top-level shape, no grouping.
  for (const obj of objects) {
    const id = nextId++;
    bodyLines.push(shapeXml(obj, id, duration, '  ', W / 2, H / 2));
  }

  const header = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Created by Studio Trace — Alight Motion XML export
     format ffver="106" · ${xmlEscape(doc.stats && doc.stats.engineName ? doc.stats.engineName : 'HzzTrace v1')}
     NOTE: vector parts are imported (custom) shapes whose outline lives in a
     direct <path> child (<path d="..."/> for a single contour, nested
     <contour exclude="true"/> for holes); exported flat (no groups). -->`;

  const sceneAttrs = [
    `title="${title}"`,
    `width="${W}"`,
    `height="${H}"`,
    `exportWidth="${W}"`,
    `exportHeight="${H}"`,
    `precompose="dynamicResolution"`,
    `bgcolor="${bg}"`,
    `totalTime="${duration}"`,
    `fps="${fps}"`,
    `modifiedTime="${Date.now()}"`,
    `amver="${options.amver || AM_DEFAULTS.amver}"`,
    `ffver="106"`,
    `am="${xmlEscape(options.am || AM_DEFAULTS.am)}"`,
    `amplatform="${options.amplatform || AM_DEFAULTS.amplatform}"`,
  ].join(' ');

  return `${header}
<scene ${sceneAttrs}>
${bodyLines.join('\n')}
</scene>
`;
}
