// Studio Trace - Alight Motion XML exporter
// -------------------------------------------------------------------------
// Written against the reverse-engineered Alight Motion project format
// (scene / media / elements / transform / property / keyframes, format v106).
//
// Vector parts are emitted as *imported* shapes: a <shape> with no s=".slug"
// attribute whose outline lives in a <parameter><contour d="..."/></parameter>
// block. Geometry is centred on the shape origin and placed with <transform>.
// This is the documented representation for non-live (custom/imported) shapes
// and keeps every region individually editable inside Alight Motion.
//
// Automatic grouping (XML export only, never in the web editor) is achieved
// with <nullobj> group layers whose children reference them via parent="<id>".
// -------------------------------------------------------------------------
import { pathD, normalizeWinding, toAARRGGBB, xmlEscape } from './util.js';

const AM_DEFAULTS = {
  amver: '1028425',
  am: 'com.alightcreative.motion/5.0.273.1028425',
  amplatform: 'android',
  fps: '60',
  duration: 3000,
};

/** Classify an object into one of the XML auto-groups. */
export function classifyObject(obj, canvasArea) {
  const area = (obj.meta && obj.meta.area) || (obj.bbox ? obj.bbox.w * obj.bbox.h : 0);
  if (obj.meta && obj.meta.category === 'text') return 'Text Group';
  if (area >= canvasArea * 0.5) return 'Background Group';
  if (area >= canvasArea * 0.05) return 'Main Object Group';
  if (area >= canvasArea * 0.005) return 'Decoration Group';
  return 'Detail Group';
}

const GROUP_ORDER = ['Background Group', 'Main Object Group', 'Decoration Group', 'Detail Group', 'Text Group'];

export function autoGroupObjects(objects, width, height) {
  const canvasArea = Math.max(1, width * height);
  const groups = new Map();
  for (const obj of objects) {
    const name = classifyObject(obj, canvasArea);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(obj);
  }
  return GROUP_ORDER.filter((g) => groups.has(g)).map((name) => ({ name, objects: groups.get(name) }));
}

const f = (v) => (Math.round((Number(v) || 0) * 1000) / 1000).toString();
const f6 = (v) => (Number(v) || 0).toFixed(6);

function transformXml(ind, cx, cy, opacity) {
  const lines = [`${ind}    <location value="${f6(cx)},${f6(cy)},0.000000"/>`];
  if (opacity != null && opacity < 1) lines.push(`${ind}    <opacity value="${f6(opacity)}"/>`);
  return `${ind}  <transform>\n${lines.join('\n')}\n${ind}  </transform>`;
}

function shapeXml(obj, id, parentId, duration, indent) {
  const ind = indent || '  ';
  // centre geometry on the origin; place with <transform>
  const paths = normalizeWinding(obj.paths.map((sp) => JSON.parse(JSON.stringify(sp))));
  const bbox = obj.bbox || { x: 0, y: 0, w: 0, h: 0 };
  const cx = bbox.x + bbox.w / 2;
  const cy = bbox.y + bbox.h / 2;
  // shift coords so bbox centre is at (0,0)
  for (const sp of paths) {
    sp.start = [sp.start[0] - cx, sp.start[1] - cy];
    for (const s of sp.segs) {
      s.p = [s.p[0] - cx, s.p[1] - cy];
      if (s.t === 'C') { s.c1 = [s.c1[0] - cx, s.c1[1] - cy]; s.c2 = [s.c2[0] - cx, s.c2[1] - cy]; }
    }
  }
  const d = pathD(paths);
  const label = xmlEscape(obj.name || 'Shape');
  const attrs = [
    `id="${id}"`,
    `label="${label}"`,
    `startTime="0"`,
    `endTime="${duration}"`,
    `fillType="color"`,
    `mediaFillMode="stretch"`,
    parentId != null ? `parent="${parentId}"` : null,
  ].filter(Boolean).join(' ');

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

  parts.push(`${ind}  <parameter>`);
  parts.push(`${ind}    <contour d="${xmlEscape(d)}"/>`);
  parts.push(`${ind}  </parameter>`);
  parts.push(`${ind}</shape>`);
  return parts.join('\n');
}

export function buildAmXml(doc, options = {}) {
  const W = Math.round(doc.width || 1080);
  const H = Math.round(doc.height || 1080);
  const duration = Math.max(1, Math.round(options.duration || AM_DEFAULTS.duration));
  const fps = options.fps || AM_DEFAULTS.fps;
  const title = xmlEscape(options.title || 'Studio Trace Project');
  const autoGroup = options.autoGroup !== false;
  const bg = doc.background ? toAARRGGBB(doc.background, 1) : '#00000000';

  const objects = (doc.objects || []).filter((o) => o.visible !== false).slice().sort((a, b) => a.z - b.z);

  const bodyLines = [];
  let nextId = 1;

  if (autoGroup) {
    const groups = autoGroupObjects(objects, W, H);
    for (const group of groups) {
      const gid = nextId++;
      // A group is a <nullobj> layer; its parts are nested inside it and also
      // carry parent="<gid>" so the hierarchy survives import in either form.
      bodyLines.push(`  <nullobj id="${gid}" label="${xmlEscape(group.name)}" startTime="0" endTime="${duration}">`);
      bodyLines.push(`    <transform>`);
      bodyLines.push(`      <location value="0.000000,0.000000,0.000000"/>`);
      bodyLines.push(`    </transform>`);
      for (const obj of group.objects) {
        const id = nextId++;
        bodyLines.push(shapeXml(obj, id, gid, duration, '    '));
      }
      bodyLines.push(`  </nullobj>`);
    }
  } else {
    for (const obj of objects) {
      const id = nextId++;
      bodyLines.push(shapeXml(obj, id, null, duration, '  '));
    }
  }

  const header = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Created by Studio Trace — Alight Motion XML export
     format ffver="106" · ${xmlEscape(doc.stats && doc.stats.engineName ? doc.stats.engineName : 'HzzTrace v1')}
     NOTE: vector parts are imported (custom) shapes using <parameter><contour/></parameter>. -->`;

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

export const AM_GROUP_ORDER = GROUP_ORDER;
