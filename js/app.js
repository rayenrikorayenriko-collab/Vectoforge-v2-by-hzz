/*
 * Studio Trace — application shell
 * -------------------------------------------------------------------------
 * Wires together the Engine Manager (multi-engine tracing), the Object Manager
 * (editing + undo/redo) and the SVG / Alight Motion XML exporters with a light,
 * responsive UI. All image processing happens locally in the browser; nothing
 * is uploaded.
 * -------------------------------------------------------------------------
 */
import { EngineManager } from './engine-manager.js';
import { ObjectManager } from './object-manager.js';
import { buildSvg } from './svg-exporter.js';
import { buildAmXml } from './xml-exporter.js';
import { validateSvg, validateAmXml } from './validate.js';
import { pathD, normalizeWinding, normHex, svgEscape } from './util.js';

const $ = (id) => document.getElementById(id);
const PROJECT_KEY = 'studiotrace.project';
const OPTS_KEY = 'studiotrace.engineOptions';

const engineManager = new EngineManager();
const objects = new ObjectManager();

const state = {
  image: null,          // { width, height, data, name }
  view: 'both',         // original | vector | both
  scale: 1, tx: 0, ty: 0,
  tracing: false,
  engineOptions: {},    // overrides for the active engine
  pointers: new Map(),
  drag: null,           // object drag
  pan: null,            // canvas pan
  pinch: null,
};

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
init();

async function init() {
  wireUi();
  wireStage();
  wireKeys();
  restoreProjectName();

  objects.onChange(() => { renderVector(); renderObjectList(); updateSelectionUi(); updateStatus(); });
  engineManager.onChange(() => { updateEngineStatus(); });

  try {
    await engineManager.discover();
    const active = engineManager.getActive();
    if (active) {
      try { await engineManager.loadEngine(active.id); } catch (e) { /* shown in Settings */ }
      loadOptionOverrides();
    }
    updateEngineStatus();
    renderEngines();
    renderOptions();
    const scan = $('scanStatus');
    if (scan) scan.textContent = describeScan();
  } catch (err) {
    setStatus('Engine scan error: ' + err.message);
    toast('Could not scan engines');
  }

  renderVector();
  renderObjectList();
  updateSelectionUi();
  updateStatus();
}

function wireUi() {
  $('btnImport').onclick = () => $('fileInput').click();
  $('btnImport2').onclick = () => $('fileInput').click();
  $('fileInput').onchange = (e) => { if (e.target.files[0]) loadImageFile(e.target.files[0]); e.target.value = ''; };

  $('btnTrace').onclick = () => runTrace(false);
  $('btnTraceText').onclick = () => runTrace(true);
  $('btnUndo').onclick = () => objects.undo();
  $('btnRedo').onclick = () => objects.redo();
  $('btnSplit').onclick = () => setPanel(!isPanelOpen());
  $('btnPanelClose').onclick = () => setPanel(false);

  $('btnExport').onclick = (e) => { e.stopPropagation(); $('exportMenu').classList.toggle('hidden'); };
  document.addEventListener('click', () => $('exportMenu').classList.add('hidden'));
  $('exportMenu').onclick = (e) => e.stopPropagation();
  $('exportMenu').querySelectorAll('.menu-item').forEach((b) => { b.onclick = () => { $('exportMenu').classList.add('hidden'); b.dataset.act === 'svg' ? exportSvg() : exportXml(); }; });
  $('btnExportSvg').onclick = exportSvg;
  $('btnExportXml').onclick = exportXml;

  $('btnFit').onclick = fit;
  $('btnZoomIn').onclick = () => zoomAtCenter(1.2);
  $('btnZoomOut').onclick = () => zoomAtCenter(1 / 1.2);
  document.querySelectorAll('.seg-btn').forEach((b) => { b.onclick = () => setView(b.dataset.view); });

  $('projectName').addEventListener('input', (e) => { try { localStorage.setItem(PROJECT_KEY, e.target.value); } catch (_) {} });

  $('btnSettings').onclick = openSettings;
  document.querySelectorAll('.overlay').forEach((ov) => {
    ov.addEventListener('click', (e) => { if (e.target === ov) closeOverlays(); });
    ov.querySelectorAll('[data-close]').forEach((b) => { b.onclick = closeOverlays; });
  });
  $('btnScanEngines').onclick = rescanEngines;

  // object edit tools
  $('objName').onchange = () => { const o = objects.getSelected()[0]; if (o) objects.renameObject(o.id, $('objName').value.trim() || o.name); };
  $('fillColor').oninput = () => applyFill();
  $('fillOpacity').oninput = () => applyFill();
  $('btnDelete').onclick = () => objects.deleteSelected();
  $('btnMerge').onclick = () => objects.mergeSelected();
  $('btnGroup').onclick = () => objects.groupSelected();
  $('btnUngroup').onclick = () => objects.ungroupSelected();
  $('btnFront').onclick = () => objects.reorderSelected('front');
  $('btnBack').onclick = () => objects.reorderSelected('back');
}

function wireKeys() {
  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? objects.redo() : objects.undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); objects.redo(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { if (!objects.selection.size) return; e.preventDefault(); objects.deleteSelected(); return; }
    if (e.key.startsWith('Arrow') && objects.selection.size) {
      e.preventDefault();
      const d = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0;
      const dy = e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0;
      objects.moveSelected(dx, dy);
    }
  });
}

function wireStage() {
  const stage = $('stage');
  stage.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.1 : 1 / 1.1); }, { passive: false });
  stage.addEventListener('pointerdown', onPointerDown);
  stage.addEventListener('pointermove', onPointerMove);
  stage.addEventListener('pointerup', onPointerUp);
  stage.addEventListener('pointercancel', onPointerUp);
  stage.addEventListener('dragover', (e) => e.preventDefault());
  stage.addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) loadImageFile(f); });
}

// ---------------------------------------------------------------------------
// image import
// ---------------------------------------------------------------------------
function loadImageEl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode failed'));
    img.src = url;
  });
}

async function loadImageFile(file) {
  if (!file || !/^image\//.test(file.type)) { toast('Unsupported file'); return; }
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageEl(url);
    const maxDim = 4096;
    const s = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const W = Math.max(1, Math.round(img.naturalWidth * s));
    const H = Math.max(1, Math.round(img.naturalHeight * s));
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, W, H);
    const id = ctx.getImageData(0, 0, W, H);
    state.image = { width: W, height: H, data: id.data, name: file.name };

    const oc = $('origCanvas'); oc.width = W; oc.height = H;
    oc.getContext('2d').drawImage(img, 0, 0, W, H);

    $('emptyHint').classList.add('hidden');
    objects.loadDocument({ format: 'studio-trace-vector', version: 1, width: W, height: H, background: null, objects: [], groups: [], stats: {} });
    setView('original');
    fit();
    setStatus(`Imported ${file.name} · ${W}×${H}`);
    toast(`Imported ${W}×${H}`);
  } catch (err) {
    toast('Could not read image');
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------------
// tracing
// ---------------------------------------------------------------------------
async function runTrace(asText) {
  if (!state.image) { toast('Import an image first'); return; }
  if (state.tracing) return;
  const entry = engineManager.getActive();
  if (!entry) { toast('No engine selected — open Settings'); return; }
  state.tracing = true;
  setBusy(true);
  setProgress(0, 'starting');
  setStatus(`Tracing with ${entry.name}…`);
  try {
    const res = await engineManager.trace(entry.id, state.image, state.engineOptions, (f, s) => setProgress(f, s));
    if (asText) {
      res.objects.forEach((o, i) => { o.meta = o.meta || {}; o.meta.category = 'text'; if (!/^Text\b/.test(o.name)) o.name = 'Text ' + (i + 1); });
      res.stats = Object.assign({}, res.stats, { text: true });
    }
    objects.loadDocument(res);
    setView('both');
    fit();
    setStatus(`${entry.name} · ${res.objects.length} objects · ${res.stats.nodes} nodes · ${res.stats.ms} ms`);
    toast(`Traced ${res.objects.length} objects with ${entry.name}`);
  } catch (err) {
    setStatus('Trace failed: ' + err.message);
    toast('Trace failed: ' + err.message);
  } finally {
    state.tracing = false;
    setBusy(false);
    setProgress(1, 'done');
    setTimeout(hideProgress, 450);
  }
}

// ---------------------------------------------------------------------------
// preview rendering
// ---------------------------------------------------------------------------
function renderVector() {
  const doc = objects.doc;
  const W = doc.width || 1000, H = doc.height || 1000;
  const defs = []; let gid = 0;
  const parts = [];
  const objs = doc.objects.slice().sort((a, b) => a.z - b.z);
  for (const o of objs) {
    if (o.visible === false) continue;
    const paths = normalizeWinding(o.paths.map((sp) => JSON.parse(JSON.stringify(sp))));
    const d = pathD(paths);
    if (!d) continue;
    let fill = '#000000';
    let extra = '';
    if (o.fill && o.fill.type === 'solid') {
      fill = normHex(o.fill.color);
      const fo = o.fill.opacity != null ? o.fill.opacity : 1;
      if (fo < 1) extra += ` fill-opacity="${fo}"`;
    } else if (o.fill && (o.fill.type === 'linear' || o.fill.type === 'radial')) {
      const id = `pv${++gid}`;
      const stops = (o.fill.stops || []).map((s) => `<stop offset="${s.offset}" stop-color="${normHex(s.color)}" stop-opacity="${s.opacity != null ? s.opacity : 1}"/>`).join('');
      if (o.fill.type === 'linear') {
        defs.push(`<linearGradient id="${id}" gradientUnits="objectBoundingBox" x1="${o.fill.x1}" y1="${o.fill.y1}" x2="${o.fill.x2}" y2="${o.fill.y2}">${stops}</linearGradient>`);
      } else {
        const dx = o.fill.x2 - o.fill.x1, dy = o.fill.y2 - o.fill.y1;
        const r = Math.max(1e-4, Math.hypot(dx, dy) || 0.5);
        defs.push(`<radialGradient id="${id}" gradientUnits="objectBoundingBox" cx="${o.fill.x1}" cy="${o.fill.y1}" r="${r}">${stops}</radialGradient>`);
      }
      fill = `url(#${id})`;
    }
    const op = o.opacity != null ? o.opacity : 1;
    if (op < 1) extra += ` opacity="${op}"`;
    if (objects.selection.has(o.id)) extra += ` class="sel" stroke="#1f6feb" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-dasharray="6 4"`;
    parts.push(`<path data-id="${svgEscape(o.id)}" d="${d}" fill="${fill}"${extra}/>`);
  }
  const bg = doc.background ? `<rect x="0" y="0" width="${W}" height="${H}" fill="${normHex(doc.background)}"/>` : '';
  const defsXml = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  $('svgWrap').innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${defsXml}${bg}${parts.join('')}</svg>`;
  applyLayers();
}

function applyLayers() {
  const showOrig = state.view === 'original' || state.view === 'both';
  const showVec = state.view === 'vector' || state.view === 'both';
  $('layerOrig').style.display = showOrig ? '' : 'none';
  $('layerVector').style.display = showVec ? '' : 'none';
  // In "Both" mode the vector is overlaid semi-transparently so the trace can
  // be compared against the original for alignment.
  $('layerVector').style.opacity = state.view === 'both' ? '0.65' : '1';
}

function setView(v) {
  state.view = v;
  document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  applyLayers();
}

function renderObjectList() {
  const list = $('objectList');
  const objs = objects.doc.objects.slice().sort((a, b) => b.z - a.z); // top layer first
  if (!objs.length) { list.innerHTML = '<p class="hint-dim" style="padding:8px">No objects yet.</p>'; return; }
  const html = objs.map((o) => {
    const sel = objects.selection.has(o.id) ? ' sel' : '';
    const sw = o.fill && o.fill.type === 'solid' ? normHex(o.fill.color) : (o.fill && o.fill.stops && o.fill.stops[0] ? normHex(o.fill.stops[0].color) : '#cccccc');
    const badge = o.groupId ? '<span class="obj-badge">group</span>' : (o.meta && o.meta.category === 'text' ? '<span class="obj-badge">text</span>' : '');
    const eye = o.visible === false ? '◌' : '●';
    return `<div class="obj-row${sel}" data-id="${svgEscape(o.id)}">
      <span class="obj-swatch" style="background:${sw}"></span>
      <span class="obj-name">${svgEscape(o.name)}</span>${badge}
      <button class="obj-eye" data-eye="${svgEscape(o.id)}" title="Toggle visibility">${eye}</button>
    </div>`;
  }).join('');
  list.innerHTML = html;
  list.querySelectorAll('.obj-row').forEach((row) => {
    row.onclick = (e) => {
      if (e.target.dataset.eye) return;
      objects.select(row.dataset.id, e.shiftKey || e.metaKey);
    };
  });
  list.querySelectorAll('[data-eye]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); const o = objects.getObject(b.dataset.eye); if (o) objects.setVisible(o.id, o.visible === false); };
  });
}

function updateSelectionUi() {
  const sel = objects.getSelected();
  const n = sel.length;
  const first = sel[0];
  $('objName').value = first ? first.name : '';
  $('objName').disabled = n !== 1;
  if (first && first.fill && first.fill.type === 'solid') $('fillColor').value = normHex(first.fill.color);
  if (first) $('fillOpacity').value = String(first.fill && first.fill.opacity != null ? first.fill.opacity : 1);
  const multi = n >= 2;
  $('btnMerge').disabled = !multi;
  $('btnGroup').disabled = !multi;
  $('btnUngroup').disabled = !n;
  $('btnDelete').disabled = !n;
  $('btnFront').disabled = !n;
  $('btnBack').disabled = !n;
  $('fillColor').disabled = !n;
  $('fillOpacity').disabled = !n;
  $('panelTitle').textContent = n ? `Objects · ${n} selected` : 'Objects';
}

function applyFill() {
  if (!objects.selection.size) return;
  objects.setFillSelected({ color: $('fillColor').value, opacity: parseFloat($('fillOpacity').value) });
}

function updateStatus() {
  const st = objects.doc.stats || {};
  const n = objects.doc.objects.length;
  if (n) $('statusStats').textContent = `${n} objects · ${st.nodes || countNodes()} nodes`;
  else $('statusStats').textContent = 'No trace yet';
  $('btnUndo').disabled = !objects.canUndo();
  $('btnRedo').disabled = !objects.canRedo();
}

function countNodes() {
  let n = 0;
  for (const o of objects.doc.objects) for (const sp of o.paths) n += 1 + sp.segs.length;
  return n;
}

function updateEngineStatus() {
  const a = engineManager.getActive();
  $('statusEngine').textContent = 'Engine: ' + (a ? `${a.name} ${a.version}` : '—');
}

// ---------------------------------------------------------------------------
// pointer: pan, zoom, pinch, object drag
// ---------------------------------------------------------------------------
function stageRect() { return $('stage').getBoundingClientRect(); }

function applyTransform() {
  $('holder').style.transform = `translate(${state.tx}px, ${state.ty}px) scale(${state.scale})`;
  $('zoomLabel').textContent = Math.round(state.scale * 100) + '%';
}

function zoomAt(clientX, clientY, factor) {
  const r = stageRect();
  const px = clientX - r.left, py = clientY - r.top;
  const ns = Math.max(0.05, Math.min(40, state.scale * factor));
  const k = ns / state.scale;
  state.tx = px - k * (px - state.tx);
  state.ty = py - k * (py - state.ty);
  state.scale = ns;
  applyTransform();
}
function zoomAtCenter(factor) { const r = stageRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, factor); }

function fit() {
  const r = stageRect();
  const W = objects.doc.width || (state.image && state.image.width) || 1000;
  const H = objects.doc.height || (state.image && state.image.height) || 1000;
  const s = Math.min(r.width / W, r.height / H) * 0.92;
  state.scale = Math.max(0.05, Math.min(40, s));
  state.tx = (r.width - W * state.scale) / 2;
  state.ty = (r.height - H * state.scale) / 2;
  applyTransform();
}

function onPointerDown(e) {
  $('stage').setPointerCapture(e.pointerId);
  state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (state.pointers.size === 2) { state.drag = null; state.pan = null; state.pinch = pinchInfo(); return; }
  if (state.pointers.size > 2) return;

  const hit = e.target.closest && e.target.closest('[data-id]');
  if (hit && state.view !== 'original') {
    const id = hit.dataset.id;
    if (!objects.selection.has(id)) objects.select(id, e.shiftKey || e.metaKey);
    else if (e.shiftKey || e.metaKey) { objects.toggle(id); return; }
    objects.beginTransaction();
    state.drag = { id, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
  } else {
    state.pan = { x: e.clientX, y: e.clientY, tx: state.tx, ty: state.ty };
    $('stage').classList.add('panning');
  }
}

function onPointerMove(e) {
  if (state.pointers.has(e.pointerId)) state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (state.pinch && state.pointers.size >= 2) {
    const p = pinchInfo();
    const r = stageRect();
    const midX = p.midX - r.left, midY = p.midY - r.top;
    const factor = p.dist / (state.pinch.dist || p.dist);
    const ns = Math.max(0.05, Math.min(40, state.scale * factor));
    const k = ns / state.scale;
    state.tx = midX - k * (midX - state.tx) + (p.midX - state.pinch.midX);
    state.ty = midY - k * (midY - state.ty) + (p.midY - state.pinch.midY);
    state.scale = ns;
    state.pinch = p;
    applyTransform();
    return;
  }
  if (state.drag) {
    const dx = (e.clientX - state.drag.lastX) / state.scale;
    const dy = (e.clientY - state.drag.lastY) / state.scale;
    if (dx || dy) { objects.moveSelected(dx, dy); state.drag.moved = true; }
    state.drag.lastX = e.clientX; state.drag.lastY = e.clientY;
    return;
  }
  if (state.pan) {
    state.tx = state.pan.tx + (e.clientX - state.pan.x);
    state.ty = state.pan.ty + (e.clientY - state.pan.y);
    applyTransform();
  }
}

function onPointerUp(e) {
  state.pointers.delete(e.pointerId);
  if (state.pointers.size < 2) state.pinch = null;
  if (state.drag) { objects.endTransaction(); state.drag = null; }
  if (state.pan) { state.pan = null; $('stage').classList.remove('panning'); }
}

function pinchInfo() {
  const pts = Array.from(state.pointers.values());
  const a = pts[0], b = pts[1];
  return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, midX: (a.x + b.x) / 2, midY: (a.y + b.y) / 2 };
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------
function fileBase() {
  const raw = $('projectName').value.trim() || 'Untitled';
  return raw.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+$/g, '') || 'Untitled';
}

function download(name, text, mime) {
  const blob = new Blob([text], { type: mime + ';charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function exportSvg() {
  if (!objects.doc.objects.length) { toast('Nothing to export — run Trace first'); return; }
  const svg = buildSvg(objects.doc, {});
  const v = validateSvg(svg);
  download(fileBase() + '.svg', svg, 'image/svg+xml');
  showReport('SVG validation', v, { fileName: fileBase() + '.svg', stat: v.stat, note: 'Real vector SVG (paths + gradients), not a wrapped bitmap.' });
  setStatus(`Exported ${fileBase()}.svg · ${v.stat ? v.stat.paths : 0} paths`);
}

function exportXml() {
  if (!objects.doc.objects.length) { toast('Nothing to export — run Trace first'); return; }
  const xml = buildAmXml(objects.doc, { title: fileBase() });
  const v = validateAmXml(xml);
  download(fileBase() + '.xml', xml, 'application/xml');
  showReport('Alight Motion XML validation', v, {
    fileName: fileBase() + '.xml',
    note: 'Vector parts are imported (custom) shapes (<parameter><contour d="…"/></parameter>) exported flat — every region is its own top-level layer, with no groups or <nullobj>. Syntax validity and format compliance are checked here; import into the Alight Motion app itself must be confirmed on-device.',
    elements: v.elements,
  });
  setStatus(`Exported ${fileBase()}.xml · ${v.elements || 0} layers · ${v.compatibilityOk ? 'valid' : 'check warnings'}`);
}

function showReport(title, v, extra) {
  const ok = v.syntaxOk;
  const compat = v.compatibilityOk;
  const chips = [
    `<span class="chip ${ok ? 'ok' : 'bad'}">syntax ${ok ? 'OK' : 'FAILED'}</span>`,
    compat !== undefined ? `<span class="chip ${compat ? 'ok' : 'bad'}">format ${compat ? 'OK' : 'issues'}</span>` : '',
    extra && extra.stat ? `<span class="chip">${extra.stat.paths} paths · ${extra.stat.gradients} gradients</span>` : '',
    extra && extra.elements != null ? `<span class="chip">${extra.elements} layers</span>` : '',
  ].filter(Boolean).join('');
  const list = (arr, cls) => arr.length ? `<ul class="issues">${arr.map((x) => `<li>${svgEscape(x)}</li>`).join('')}</ul>` : '';
  const body = `
    <div class="report-summary">${chips}</div>
    ${extra && extra.note ? `<p class="hint-dim">${svgEscape(extra.note)}</p>` : ''}
    ${extra && extra.fileName ? `<p class="hint-dim">File: <code>${svgEscape(extra.fileName)}</code></p>` : ''}
    ${(v.errors && v.errors.length) ? `<h3 style="color:#d63a35">Errors</h3>${list(v.errors)}` : ''}
    ${(v.warnings && v.warnings.length) ? `<h3>Warnings</h3>${list(v.warnings)}` : ''}
    ${(!v.errors || !v.errors.length) ? '<p class="hint-dim">No blocking problems found.</p>' : ''}`;
  $('reportTitle').textContent = title;
  $('reportBody').innerHTML = body;
  $('reportModal').classList.remove('hidden');
}

function closeOverlays() { document.querySelectorAll('.overlay').forEach((o) => o.classList.add('hidden')); }

// ---------------------------------------------------------------------------
// settings (Engine Manager UI)
// ---------------------------------------------------------------------------
function openSettings() {
  $('settingsModal').classList.remove('hidden');
  renderEngines();
  // import + validate every discovered engine so the status shown is real
  engineManager.validateAll().then(() => {
    renderEngines();
    renderOptions();
    updateEngineStatus();
    const scan = $('scanStatus');
    if (scan) scan.textContent = describeScan();
  });
}

function renderEngines() {
  const list = $('engineList');
  if (!list) return;
  const activeId = engineManager.activeId;
  // Engines that fail to load (incompatible) are hidden entirely — as if they
  // were never discovered — so only engines that actually work are shown.
  const shown = engineManager.engines.filter((e) => e.status !== 'error');
  if (!shown.length) {
    const notes = engineManager.notes.length ? `<p class="engine-desc">${svgEscape(engineManager.notes.join(' '))}</p>` : '';
    list.innerHTML = `<p class="hint-dim">No engine found. Drop a folder in <code>engine/your-engine/js/your-engine.js</code> and reload.</p>${notes}`;
    return;
  }
  list.innerHTML = shown.map((e) => {
    const cls = e.id === activeId ? ' active' : '';
    const badge = e.status === 'ready' ? '<span class="badge ready">Ready</span>'
      : e.status === 'loading' ? '<span class="badge loading">Loading…</span>'
      : '<span class="badge">Not loaded</span>';
    const tags = (e.capabilities || []).map((c) => `<span class="tag">${svgEscape(c)}</span>`).join('');
    return `<div class="engine-card${cls}" data-id="${svgEscape(e.id)}">
      <div class="engine-top"><span class="engine-title">${svgEscape(e.name)}</span><span class="engine-ver">v${svgEscape(e.version)}</span>${badge}</div>
      <p class="engine-desc">${svgEscape(e.description || '')}</p>
      ${tags ? `<div class="engine-tags">${tags}</div>` : ''}
    </div>`;
  }).join('');
  list.querySelectorAll('.engine-card').forEach((card) => {
    card.onclick = async () => {
      const entry = engineManager.getEntry(card.dataset.id);
      if (!entry || entry.status === 'error') { toast(entry ? `Unavailable: ${entry.reason}` : 'Unknown engine'); return; }
      try {
        await engineManager.setActive(entry.id);
        loadOptionOverrides();
        renderEngines();
        renderOptions();
        updateEngineStatus();
        toast(`Engine: ${entry.name}`);
      } catch (err) { toast('Cannot use engine: ' + err.message); renderEngines(); }
    };
  });
}

function describeScan() {
  const n = engineManager.availableEngines().length;
  const src = { github: 'auto-detected from GitHub', manifest: 'from manifest', cache: 'from cache' }[engineManager.source] || 'auto-detected';
  const notes = engineManager.notes.length ? ' — ' + engineManager.notes.join(' ') : '';
  return `Found ${n} engine(s) ${src}${notes}`;
}

function loadOptionOverrides() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(OPTS_KEY) || '{}'); } catch (_) { saved = {}; }
  const a = engineManager.getActive();
  const defaults = a && a.module && a.module.defaults ? a.module.defaults : (a && a.defaults ? a.defaults : {});
  state.engineOptions = Object.assign({}, defaults, (a && saved[a.id]) ? saved[a.id] : {});
}

function saveOptionOverrides() {
  const a = engineManager.getActive();
  if (!a) return;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(OPTS_KEY) || '{}'); } catch (_) { saved = {}; }
  saved[a.id] = state.engineOptions;
  try { localStorage.setItem(OPTS_KEY, JSON.stringify(saved)); } catch (_) {}
}

function renderOptions() {
  const box = $('engineOptions');
  const a = engineManager.getActive();
  if (!a) { box.innerHTML = '<p class="hint-dim">Select an engine.</p>'; return; }
  const defaults = a.module && a.module.defaults ? a.module.defaults : (a.defaults || {});
  const keys = Object.keys(defaults);
  if (!keys.length) { box.innerHTML = '<p class="hint-dim">This engine has no options.</p>'; return; }
  box.innerHTML = keys.map((k) => {
    const def = defaults[k];
    const val = state.engineOptions[k] !== undefined ? state.engineOptions[k] : def;
    let control;
    if (typeof def === 'boolean') control = `<input type="checkbox" data-opt="${svgEscape(k)}" ${val ? 'checked' : ''}>`;
    else if (typeof def === 'number') control = `<input type="number" data-opt="${svgEscape(k)}" value="${val}" step="any">`;
    else control = `<input type="text" data-opt="${svgEscape(k)}" value="${svgEscape(String(val))}">`;
    return `<div class="opt-row"><label>${svgEscape(k)}</label>${control}</div>`;
  }).join('');
  box.querySelectorAll('[data-opt]').forEach((el) => {
    el.onchange = () => {
      const key = el.dataset.opt;
      if (el.type === 'checkbox') state.engineOptions[key] = el.checked;
      else if (el.type === 'number') state.engineOptions[key] = parseFloat(el.value);
      else state.engineOptions[key] = el.value;
      saveOptionOverrides();
    };
  });
}

async function rescanEngines() {
  const st = $('scanStatus');
  st.textContent = 'Scanning…';
  try {
    await engineManager.discover();
    await engineManager.validateAll();
    const active = engineManager.getActive();
    if (active && active.status !== 'error') { try { await engineManager.loadEngine(active.id); } catch (_) {} }
    loadOptionOverrides();
    renderEngines();
    renderOptions();
    updateEngineStatus();
    st.textContent = describeScan();
  } catch (err) {
    st.textContent = 'Error: ' + err.message;
  }
}

// ---------------------------------------------------------------------------
// misc ui
// ---------------------------------------------------------------------------
function setPanel(open) { $('objectsPanel').setAttribute('aria-hidden', open ? 'false' : 'true'); }
function isPanelOpen() { return $('objectsPanel').getAttribute('aria-hidden') === 'false'; }

function setBusy(busy) {
  ['btnTrace', 'btnTraceText', 'btnImport', 'btnImport2', 'btnExportSvg', 'btnExportXml'].forEach((id) => { const el = $(id); if (el) el.disabled = busy; });
}

function setStatus(msg) { $('statusMsg').textContent = msg || ''; }

function setProgress(f, stage) {
  $('progress').classList.add('on');
  $('progressBar').style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + '%';
  if (stage && stage !== 'done') setStatus(stage + '…');
}
function hideProgress() { $('progress').classList.remove('on'); $('progressBar').style.width = '0'; }

let toastTimer = null;
function toast(msg, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.classList.add('hidden'), 200); }, ms || 2400);
}

function restoreProjectName() {
  let v = null;
  try { v = localStorage.getItem(PROJECT_KEY); } catch (_) {}
  if (v) $('projectName').value = v;
}

window.addEventListener('resize', () => { applyLayers(); });
