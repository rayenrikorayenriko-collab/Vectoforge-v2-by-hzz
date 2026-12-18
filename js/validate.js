// Studio Trace - validation module
// Pure JS (no DOM APIs) so it runs in the browser and under Node for testing.
// It deliberately separates:
//   syntaxOk        -> the document is well-formed and internally consistent
//   compatibilityOk -> it follows the documented Alight Motion import rules

const COLOR = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const ELEMENT_TAGS = new Set(['shape', 'text', 'drawing', 'embedScene', 'audio', 'camera', 'nullobj']);
const BLEND_IDS = new Set([
  'normal', 'multiply', 'screen', 'mask', 'clipping-mask', 'exclude', 'diff', 'exclusion',
  'lighten', 'darken', 'lighter-color', 'darker-color', 'color-burn', 'linear-burn',
  'color-dodge', 'linear-dodge', 'overlay', 'soft-light', 'hard-light', 'soft-overlay',
  'vivid-light', 'linear-light', 'pin-light', 'hue', 'saturation', 'color', 'luminance',
  'subtract', 'divide',
]);
const TRANSFORM_CHILDREN = new Set(['location', 'pivot', 'scale', 'skew', 'rotation', 'opacity']);
const REQUIRED_SCENE_ATTRS = ['width', 'height', 'exportWidth', 'exportHeight', 'bgcolor', 'totalTime', 'fps', 'ffver'];

const isNum = (v) => v !== undefined && v.trim() !== '' && Number.isFinite(Number(v));
const isInt = (v) => isNum(v) && Number.isInteger(Number(v));
const isVec = (v, n) => { if (v === undefined) return false; const p = v.split(',').map((s) => s.trim()); return p.length === n && p.every((s) => s !== '' && Number.isFinite(Number(s))); };

// --- tiny XML parser (elements + attributes only) ---------------------------
export function parseXmlLite(xml) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const errors = [];
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { stack[stack.length - 1].text += xml.slice(i); break; }
    if (lt > i) stack[stack.length - 1].text += xml.slice(i, lt);
    if (xml.startsWith('<?', lt)) { const e = xml.indexOf('?>', lt); i = e < 0 ? n : e + 2; continue; }
    if (xml.startsWith('<!--', lt)) { const e = xml.indexOf('-->', lt); i = e < 0 ? n : e + 3; continue; }
    if (xml.startsWith('<![CDATA[', lt)) { const e = xml.indexOf(']]>', lt); const t = xml.slice(lt + 9, e); stack[stack.length - 1].text += t; i = e < 0 ? n : e + 3; continue; }
    if (xml.startsWith('<!', lt)) { const e = xml.indexOf('>', lt); i = e < 0 ? n : e + 1; continue; }
    if (xml.startsWith('</', lt)) {
      const e = xml.indexOf('>', lt);
      const name = xml.slice(lt + 2, e).trim();
      const cur = stack.pop();
      if (!cur || cur.name !== name) errors.push(`mismatched closing tag </${name}>`);
      i = e + 1; continue;
    }
    // opening tag
    const e = xml.indexOf('>', lt);
    if (e < 0) { errors.push('unterminated tag'); break; }
    let tag = xml.slice(lt + 1, e);
    const selfClose = tag.endsWith('/');
    if (selfClose) tag = tag.slice(0, -1);
    const nameMatch = tag.match(/^([A-Za-z_][\w:.-]*)/);
    if (!nameMatch) { errors.push('invalid tag'); i = e + 1; continue; }
    const node = { name: nameMatch[1], attrs: {}, children: [], text: '' };
    const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
    let m;
    const rest = tag.slice(nameMatch[0].length);
    while ((m = attrRe.exec(rest))) node.attrs[m[1]] = decodeEntities(m[2]);
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
    i = e + 1;
  }
  if (stack.length !== 1) errors.push('unclosed tag(s) at end of document');
  return { root, errors };
}

function decodeEntities(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function collect(node, name, out = []) {
  for (const c of node.children) { if (c.name === name) out.push(c); collect(c, name, out); }
  return out;
}

// --- Alight Motion XML validation -------------------------------------------
export function validateAmXml(xml) {
  const errors = [];
  const warnings = [];
  const { root, errors: parseErrors } = parseXmlLite(xml);
  parseErrors.forEach((e) => errors.push('XML: ' + e));
  if (parseErrors.length) return { syntaxOk: false, compatibilityOk: false, errors, warnings };

  const scenes = collect(root, 'scene');
  if (scenes.length === 0) { errors.push('no <scene> element found'); return { syntaxOk: false, compatibilityOk: false, errors, warnings }; }
  const scene = scenes[0];
  const a = scene.attrs;

  for (const req of REQUIRED_SCENE_ATTRS) if (a[req] === undefined) errors.push(`<scene> missing "${req}"`);
  for (const k of ['width', 'height', 'exportWidth', 'exportHeight', 'totalTime']) if (a[k] !== undefined && !isInt(a[k])) errors.push(`<scene> ${k} must be an integer`);
  if (a.bgcolor !== undefined && !COLOR.test(a.bgcolor)) errors.push('<scene> bgcolor must be #AARRGGBB');
  if (isNum(a.totalTime) && Number(a.totalTime) <= 0) errors.push('<scene> totalTime must be > 0');
  for (const t of ['title', 'modifiedTime', 'amver', 'am', 'amplatform']) if (a[t] === undefined) warnings.push(`<scene> missing recommended "${t}"`);

  const allIds = new Set();
  const counts = new Map();

  // walk elements (direct children of scene and nested)
  const walk = (node, list) => {
    for (const c of node.children) {
      if (ELEMENT_TAGS.has(c.name)) { list.push(c); walk(c, list); }
      else if (c.name === 'scene') walk(c, list);
    }
    return list;
  };
  const elements = walk(scene, []);
  for (const el of elements) {
    if (isInt(el.attrs.id)) { const id = Number(el.attrs.id); allIds.add(id); counts.set(id, (counts.get(id) || 0) + 1); }
  }

  for (const el of elements) {
    const label = el.attrs.label || '';
    const ctx = `<${el.name}${label ? ` "${label}"` : ''}>`;
    if (!isInt(el.attrs.id)) errors.push(`${ctx} invalid/missing id`);
    else if (Number(el.attrs.id) <= 0) errors.push(`${ctx} id must be positive`);
    else if ((counts.get(Number(el.attrs.id)) || 0) > 1) errors.push(`${ctx} duplicate id ${el.attrs.id}`);
    if (!isInt(el.attrs.startTime) || !isInt(el.attrs.endTime)) errors.push(`${ctx} startTime/endTime must be integers`);
    else if (Number(el.attrs.endTime) <= Number(el.attrs.startTime)) errors.push(`${ctx} endTime must be > startTime`);
    if (el.attrs.blending !== undefined && !BLEND_IDS.has(el.attrs.blending)) errors.push(`${ctx} unknown blending "${el.attrs.blending}"`);

    for (const child of el.children) {
      if (child.name === 'transform') {
        for (const tc of child.children) {
          if (!TRANSFORM_CHILDREN.has(tc.name)) { warnings.push(`${ctx} unknown transform child <${tc.name}>`); continue; }
          const hasKf = tc.children.some((k) => k.name === 'kf');
          if (hasKf) continue;
          if (tc.name === 'location') { if (!isVec(tc.attrs.value, 2) && !isVec(tc.attrs.value, 3)) errors.push(`${ctx}.location expected "x,y"`); }
          else if ((tc.name === 'scale' || tc.name === 'pivot' || tc.name === 'skew') && !isVec(tc.attrs.value, 2)) errors.push(`${ctx}.${tc.name} expected "x,y"`);
          else if ((tc.name === 'rotation' || tc.name === 'opacity') && !isNum(tc.attrs.value)) errors.push(`${ctx}.${tc.name} expected a number`);
        }
      } else if (child.name === 'fillColor') { if (!COLOR.test(child.attrs.value || '')) errors.push(`${ctx} fillColor must be #AARRGGBB`); }
      else if (child.name === 'gradient') {
        if (child.attrs.type && !['linear', 'radial', 'sweep'].includes(child.attrs.type)) errors.push(`${ctx} gradient type invalid`);
        if (child.attrs.startColor && !COLOR.test(child.attrs.startColor)) errors.push(`${ctx} gradient startColor invalid`);
        if (child.attrs.endColor && !COLOR.test(child.attrs.endColor)) errors.push(`${ctx} gradient endColor invalid`);
      } else if (child.name === 'effect') {
        if (!child.attrs.id) errors.push(`${ctx} <effect> missing id`);
        if (child.attrs.locallyApplied === undefined) warnings.push(`${ctx} effect "${child.attrs.id}" missing locallyApplied`);
      } else if (child.name === 'path') {
        // imported (custom) shape outline: <path d="..."/> or nested <contour>
        const contours = child.children.filter((k) => k.name === 'contour');
        if (child.attrs.d === undefined && contours.length === 0) warnings.push(`${ctx} <path> has neither d nor contours`);
        for (const c of contours) if (c.attrs.d === undefined) warnings.push(`${ctx} <contour> missing d`);
      } else if (child.name === 'contour') {
        // imported-shape outline: either d="..." or knot children
        if (child.attrs.d === undefined && !child.children.some((k) => k.name === 'knot')) warnings.push(`${ctx} <contour> has neither d nor knots`);
      }
    }
    if (el.attrs.parent !== undefined && !allIds.has(Number(el.attrs.parent))) errors.push(`${ctx} parent "${el.attrs.parent}" does not reference an element`);
  }

  const hasSpeedMap = elements.some((el) => el.children.some((c) => c.name === 'speedMap' && c.children.filter((k) => k.name === 'kf').length > 1));
  const expectedFfver = hasSpeedMap ? 108 : (a.type === 'preset' ? 107 : 106);
  if (a.ffver !== undefined && Number(a.ffver) !== expectedFfver) warnings.push(`<scene> ffver is ${a.ffver}, expected ${expectedFfver}`);

  const syntaxOk = !errors.some((e) => e.startsWith('XML:') || e.includes('missing') || e.includes('must be') || e.includes('duplicate id') || e.includes('invalid'));
  const compatibilityOk = errors.length === 0;
  return { syntaxOk, compatibilityOk, errors, warnings, elements: elements.length, scenes: scenes.length };
}

// --- SVG validation ---------------------------------------------------------
export function validateSvg(xml) {
  const errors = [];
  const warnings = [];
  const { root, errors: parseErrors } = parseXmlLite(xml);
  parseErrors.forEach((e) => errors.push('XML: ' + e));
  if (parseErrors.length) return { syntaxOk: false, errors, warnings };
  const svgs = collect(root, 'svg');
  if (svgs.length === 0) { errors.push('no <svg> root'); return { syntaxOk: false, errors, warnings }; }
  const svg = svgs[0];
  if (!svg.attrs.viewBox) { warnings.push('<svg> missing viewBox'); }
  else { const p = svg.attrs.viewBox.split(/[\s,]+/).map(Number); if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) errors.push('<svg> viewBox malformed'); }
  const paths = collect(svg, 'path');
  const rects = collect(svg, 'rect');
  if (paths.length === 0 && rects.length === 0) warnings.push('no drawable elements');
  for (const p of paths) if (!p.attrs.d) errors.push('<path> without d attribute');
  // gradient refs
  const gradIds = new Set();
  for (const g of [...collect(svg, 'linearGradient'), ...collect(svg, 'radialGradient')]) if (g.attrs.id) gradIds.add(g.attrs.id);
  const g_elems = [...collect(svg, 'path'), ...collect(svg, 'rect')];
  for (const el of g_elems) {
    const fill = el.attrs.fill || '';
    const m = fill.match(/^url\(#(.+)\)$/);
    if (m && !gradIds.has(m[1])) errors.push(`fill references missing gradient "#${m[1]}"`);
    else if (fill && fill !== 'none' && !COLOR.test(fill) && !m) warnings.push(`unusual fill "${fill}"`);
  }
  const syntaxOk = !errors.some((e) => e.startsWith('XML:'));
  return { syntaxOk, errors, warnings, stat: { paths: paths.length, gradients: gradIds.size } };
}
