// VectorForge - logika aplikasi utama (router, raster, editor, text, XML, storage)
import { icon, $, $$, toast, confirmDialog, inputDialog } from './ui.js';
import { buildSVG, parseSVG } from './svg.js';
import { generateExport, validateXML, EXPORT_TARGETS } from './xml.js';
import { SvgEditor } from './editor.js';
import { renderTextImage } from './text.js';
import * as storage from './storage.js';
import { uid, fmtBytes, fmtMs, download, debounce } from './util.js';
import { nodesToPathData } from './trace.js';
import { pointInPolygon } from './geometry.js';

// ===============================================================
// State
const DEFAULT_ADVANCED = {
  curveSmoothness: 50, nodeDensity: 50, nodeSpacing: 50, pathSimplification: 50,
  edgeDetection: 24, cornerPreservation: 55, noiseReduction: 30, minimumShapeArea: 40,
  gapDetection: 20, colorAccuracy: 50, shapePrecision: 50, bezierOptimization: 55,
  overlapCorrection: 60,
};

const state = {
  route: 'home',
  model: null,                 // model kerja bersama (raster / editor / xml)
  selLayer: 0,
  activeId: null,
  queue: [],
  view: { mode: 'vector', bg: 'checker', showNodes: true, showOutline: false, showLayers: true, zoom: 1, splitPct: 50 },
  raster: {
    numColors: 'auto', shapeMode: 'cutout', imageType: 'illustration',
    colorLimit: 'auto', detail: 'high', engine: 'original',
    advanced: { ...DEFAULT_ADVANCED },
  },
  xml: { xml: '', warnings: [], stats: null },
  projectName: 'Proyek Tanpa Nama',
  settings: { useWorker: true, debounce: true, maxRes: 2100, reducedMotion: false, showNodes: true },
  text: { model: null },
  editor: null,
};

const BG_CLASS = { checker: 'bg-checker', transparent: 'bg-transparent', white: 'bg-white', black: 'bg-black' };

// ===============================================================
// Helpers
const normHex = (h) => {
  if (typeof h !== 'string') return '#000000';
  let m = /^#([0-9a-f]{6})/i.exec(h);
  if (m) return '#' + m[1].toLowerCase();
  m = /^#([0-9a-f]{3})$/i.exec(h);
  if (m) return '#' + m[1].replace(/./g, c => c + c);
  return '#000000';
};
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clampNum = (v, a, b) => (v < a ? a : v > b ? b : v);

// ===============================================================
// Ikon
function injectIcons() {
  $$('.nav-item[data-icon]').forEach(b => { b.insertAdjacentHTML('afterbegin', icon(b.dataset.icon, 15)); });
  $$('[data-icon]').forEach(n => {
    if (n.classList.contains('nav-item')) return;
    let size = 16;
    if (n.classList.contains('hc-ico')) size = 22;
    else if (n.classList.contains('se-ico')) size = 30;
    else if (n.classList.contains('dz-ico')) size = 22;
    n.innerHTML = icon(n.dataset.icon, size);
  });
  const btnIcons = {
    btnSave: ['save', 'Simpan'], btnLoad: ['folder', 'Muat'],
    zoomOut: ['zoomOut'], zoomIn: ['zoomIn'], zoomFit: ['grid'],
    btnProcess: ['wand', 'Vektorisasi'], btnAutoOptimize: ['wand', 'Auto Optimize'],
    btnResetDefaults: ['refresh', 'Reset Default'],
    edUndo: ['undo'], edRedo: ['redo'], edZoomOut: ['zoomOut'], edZoomIn: ['zoomIn'], edFit: ['grid'],
    btnExportSvg: ['download', 'Ekspor SVG'], btnExportSvgAll: ['download', 'Ekspor semua'],
    btnMakeText: ['type', 'Buat outline'], btnValidateXml: ['check', 'Validasi XML'], btnExportXml: ['download', 'Ekspor XML'],
  };
  for (const [id, [name, label]] of Object.entries(btnIcons)) {
    const n = document.getElementById(id);
    if (!n) continue;
    n.innerHTML = icon(name, 15) + (label ? `<span>${label}</span>` : '');
  }
  $$('#overlays [data-toggle]').forEach(b => {
    const map = { showNodes: 'node', showOutline: 'square', showLayers: 'layers' };
    b.innerHTML = icon(map[b.dataset.toggle] || 'square', 14);
  });
  $$('#bgMode [data-val]').forEach(b => {
    const map = { checker: 'grid', transparent: 'square', white: 'square', black: 'square' };
    b.innerHTML = icon(map[b.dataset.val] || 'square', 14);
  });
}

// ===============================================================
// Segmented control generik
const segSyncs = [];
function setupSeg(container, options, getVal, setVal) {
  container.innerHTML = '';
  const btns = options.map(o => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = o.label;
    b.dataset.val = String(o.val);
    b.onclick = () => setVal(String(o.val));
    if (o.title) b.title = o.title;
    container.appendChild(b);
    return b;
  });
  const sync = () => btns.forEach(b => b.classList.toggle('active', String(b.dataset.val) === String(getVal())));
  segSyncs.push(sync);
  sync();
}
function syncSegs() { segSyncs.forEach(s => s()); }

// ===============================================================
// Pengaturan raster
const NUM_COLORS = [
  { val: 'auto', label: 'Auto' }, { val: 2, label: '2' }, { val: 4, label: '4' },
  { val: 8, label: '8' }, { val: 16, label: '16' }, { val: 32, label: '32' },
  { val: 64, label: '64' }, { val: 128, label: '128' }, { val: 'custom', label: 'Custom' },
];
const IMAGE_TYPES = [
  { val: 'illustration', label: 'Ilustrasi tajam' }, { val: 'logo', label: 'Logo' },
  { val: 'anime', label: 'Anime' }, { val: 'cartoon', label: 'Kartun' },
  { val: 'photo', label: 'Foto' }, { val: 'geometric', label: 'Geometris' },
  { val: 'lineart', label: 'Line Art' }, { val: 'custom', label: 'Custom' },
];
const ENGINES = [
  { val: 'original', label: 'Original — Stabil', desc: 'Default seimbang, aman untuk semua gambar.' },
  { val: 'precision', label: 'Precision', desc: 'Lebih presisi mengikuti kontur, node lebih rapat.' },
  { val: 'smooth', label: 'Smooth Curve', desc: 'Kurva lebih halus dan mengalir.' },
  { val: 'sharp', label: 'Sharp Edge', desc: 'Menonjolkan sudut tajam dan garis lurus.' },
  { val: 'hybrid', label: 'Hybrid', desc: 'Kombinasi sudut tajam dan kurva halus.' },
  { val: 'auto', label: 'Auto Engine', desc: 'Menyesuaikan otomatis dengan jenis gambar.' },
];
const SHAPE_HINTS = {
  stacked: 'Stacked: layer bertumpuk dari belakang ke depan (paling ringan).',
  cutout: 'Cutout: tiap warna berdiri sendiri tanpa tumpang tindih (aman untuk SVG).',
  hybrid: 'Hybrid: gabungan cutout dengan dilasi untuk menutup celah.',
};
const ADVANCED = [
  ['curveSmoothness', 'Curve Smoothness', 'Kehalusan kurva Bézier. Tinggi = lebih mengalir.'],
  ['nodeDensity', 'Node Density', 'Kerapatan node pada kontur.'],
  ['nodeSpacing', 'Node Spacing', 'Jarak minimum antar node agar tidak menumpuk.'],
  ['pathSimplification', 'Path Simplification', 'Kurangi node berlebih tanpa merusak bentuk.'],
  ['edgeDetection', 'Edge Detection', 'Ambang tepi / batas transparan.'],
  ['cornerPreservation', 'Corner Preservation', 'Jaga sudut tajam agar tetap tajam.'],
  ['noiseReduction', 'Noise Reduction', 'Tekan bintik/noise sebelum tracing.'],
  ['minimumShapeArea', 'Minimum Shape Area', 'Abaikan bentuk lebih kecil dari ambang.'],
  ['gapDetection', 'Gap Detection', 'Tutup celah kecil antarlayer.'],
  ['colorAccuracy', 'Color Accuracy', 'Ketepatan pemetaan warna asli.'],
  ['shapePrecision', 'Shape Precision', 'Tingkat presisi mengikuti kontur.'],
  ['bezierOptimization', 'Bézier Optimization', 'Seimbangkan jumlah kurva vs akurasi.'],
  ['overlapCorrection', 'Overlap Correction', 'Koreksi tumpang tindih antarlayer.'],
];

function buildAdvanced() {
  const host = $('#advanced');
  host.innerHTML = '';
  for (const [key, label, desc] of ADVANCED) {
    const val = state.raster.advanced[key];
    const item = document.createElement('div');
    item.className = 'adv-item';
    item.innerHTML = `<div class="adv-head"><label>${label}</label><span class="adv-val" id="advv-${key}">${val}</span></div>
      <div class="adv-desc">${desc}</div>
      <input type="range" min="0" max="100" value="${val}" data-adv="${key}">`;
    host.appendChild(item);
  }
  host.addEventListener('input', (e) => {
    const key = e.target.dataset.adv;
    if (!key) return;
    state.raster.advanced[key] = +e.target.value;
    const v = document.getElementById('advv-' + key);
    if (v) v.textContent = e.target.value;
    markDirty();
  });
}
function refreshAdvancedUI() {
  for (const [key] of ADVANCED) {
    const r = document.querySelector(`input[data-adv="${key}"]`);
    const v = document.getElementById('advv-' + key);
    if (r) r.value = state.raster.advanced[key];
    if (v) v.textContent = state.raster.advanced[key];
  }
}

function buildRasterControls() {
  setupSeg($('#numColors'), NUM_COLORS, () => state.raster.numColors, (v) => {
    state.raster.numColors = (v === 'auto' || v === 'custom') ? v : +v;
    $('#customColorRow').hidden = state.raster.numColors !== 'custom';
    markDirty(); syncSegs();
  });
  $('#customColors').addEventListener('input', markDirty);

  const shapeBtns = [
    { val: 'stacked', label: 'Stacked' }, { val: 'cutout', label: 'Cutout' }, { val: 'hybrid', label: 'Hybrid' },
  ];
  setupSeg($('#shapeMode'), shapeBtns, () => state.raster.shapeMode, (v) => {
    state.raster.shapeMode = v; $('#shapeHint').textContent = SHAPE_HINTS[v] || ''; markDirty(); syncSegs();
  });
  $('#shapeHint').textContent = SHAPE_HINTS[state.raster.shapeMode];

  setupSeg($('#detail'), [
    { val: 'low', label: 'Rendah' }, { val: 'medium', label: 'Sedang' }, { val: 'high', label: 'Tinggi' },
    { val: 'veryHigh', label: 'Sangat' }, { val: 'ultra', label: 'Ultra' },
  ], () => state.raster.detail, (v) => { state.raster.detail = v; markDirty(); syncSegs(); });

  // chip-grid jenis gambar
  setupSeg($('#imageType'), IMAGE_TYPES, () => state.raster.imageType, (v) => { state.raster.imageType = v; markDirty(); syncSegs(); });

  // engine list
  const eng = $('#engine');
  eng.innerHTML = '';
  ENGINES.forEach(e => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.val = e.val;
    b.innerHTML = `<div class="en-name">${e.label}</div><div class="en-desc">${e.desc}</div>`;
    b.onclick = () => { state.raster.engine = e.val; syncEngines(); markDirty(); };
    eng.appendChild(b);
  });
  syncEngines();

  $('#colorLimit').addEventListener('change', (e) => { state.raster.colorLimit = e.target.value; markDirty(); });
}
function syncEngines() {
  $$('#engine button').forEach(b => b.classList.toggle('active', b.dataset.val === state.raster.engine));
}

function markDirty() {
  state.queue.forEach(it => { it.dirty = true; });
}
function rasterPayload() {
  const numColors = state.raster.numColors === 'custom' ? (+$('#customColors').value || 16) : state.raster.numColors;
  return {
    numColors, shapeMode: state.raster.shapeMode, imageType: state.raster.imageType,
    colorLimit: state.raster.colorLimit, detail: state.raster.detail, engine: state.raster.engine,
    advanced: { ...state.raster.advanced },
  };
}

// ===============================================================
// Worker / tracing
let worker = null;
const workerTasks = new Map();
function ensureWorker() {
  if (worker || state.settings.useWorker === false) return worker;
  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const m = e.data;
      const t = workerTasks.get(m.id);
      if (!t) return;
      if (m.type === 'progress') { if (t.onProgress) t.onProgress(m.progress, m.label); }
      else if (m.type === 'done') { workerTasks.delete(m.id); t.resolve(m.result); }
      else if (m.type === 'error') { workerTasks.delete(m.id); t.reject(new Error(m.error)); }
    };
    worker.onerror = (err) => {
      console.error('Worker error', err);
      workerTasks.forEach(t => t.reject(new Error('Worker gagal')));
      workerTasks.clear();
      try { worker.terminate(); } catch (e) { /* abaikan */ }
      worker = null;
    };
  } catch (e) { console.warn('Web Worker tidak tersedia, fallback inline.', e); worker = null; }
  return worker;
}
function runInWorker(w, imageData, settings, onProgress) {
  return new Promise((resolve, reject) => {
    const id = uid('t');
    workerTasks.set(id, { resolve, reject, onProgress });
    const copy = imageData.data.slice();
    w.postMessage({ type: 'trace', id, width: imageData.width, height: imageData.height, buffer: copy.buffer, settings }, [copy.buffer]);
  });
}
async function traceAsync(imageData, settings, onProgress) {
  const w = state.settings.useWorker !== false ? ensureWorker() : null;
  if (w) {
    try { return await runInWorker(w, imageData, settings, onProgress); }
    catch (e) { console.warn('Worker gagal, fallback inline.', e); }
  }
  const mod = await import('./trace.js');
  return mod.traceImage(imageData, settings, onProgress);
}

function imageToImageData(img, maxDim) {
  let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  const s = Math.min(1, (maxDim || 2100) / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, cw, ch);
  ctx.drawImage(img, 0, 0, cw, ch);
  return ctx.getImageData(0, 0, cw, ch);
}

// ===============================================================
// Upload & antrean
function initUpload() {
  const dz = $('#dropzone');
  const input = $('#fileInput');
  dz.addEventListener('click', () => input.click());
  input.addEventListener('change', (e) => { addFiles(e.target.files); input.value = ''; });
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files); });
}

function addFiles(files) {
  const list = Array.from(files || []);
  for (const file of list) {
    if (state.queue.length >= 10) { toast('Maksimum 10 gambar dalam antrean', 'warn'); break; }
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('Format tidak didukung: ' + file.name, 'warn'); continue; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const item = {
        id: uid('q'), name: file.name, size: file.size, type: file.type, url, img,
        width: img.naturalWidth, height: img.naturalHeight, status: 'pending', model: null, dirty: true,
      };
      state.queue.push(item);
      renderQueue();
      if (!state.activeId) setActiveItem(item.id);
      toast(file.name + ' ditambahkan', 'success', 1800);
    };
    img.onerror = () => toast('Gagal memuat ' + file.name, 'error');
    img.src = url;
  }
}

const findItem = (id) => state.queue.find(it => it.id === id);
const activeItem = () => findItem(state.activeId);

function renderQueue() {
  const host = $('#queue');
  host.innerHTML = '';
  if (!state.queue.length) return;
  state.queue.forEach(it => {
    const el = document.createElement('div');
    el.className = 'queue-item' + (it.id === state.activeId ? ' active' : '');
    const st = it.status === 'done' ? 'Selesai' : it.status === 'working' ? 'Proses' : it.status === 'error' ? 'Gagal' : 'Menunggu';
    el.innerHTML = `
      <img src="${it.url}" alt="">
      <div class="qi-meta">
        <div class="qi-name">${escapeHtml(it.name)}</div>
        <div class="qi-sub">${it.width}×${it.height} · ${fmtBytes(it.size)}</div>
      </div>
      <span class="qi-status ${it.status}">${st}</span>
      <button class="lr-btn" data-act="remove" title="Hapus">${icon('trash', 14)}</button>`;
    el.onclick = (e) => { if (e.target.closest('[data-act="remove"]')) return; setActiveItem(it.id); };
    el.querySelector('[data-act="remove"]').onclick = (e) => { e.stopPropagation(); removeItem(it.id); };
    host.appendChild(el);
  });
}
function setItemStatus(it, status) { it.status = status; renderQueue(); }

function removeItem(id) {
  const it = findItem(id);
  if (!it) return;
  if (it.url) URL.revokeObjectURL(it.url);
  state.queue = state.queue.filter(q => q.id !== id);
  if (state.activeId === id) {
    state.activeId = state.queue.length ? state.queue[0].id : null;
    const a = activeItem();
    if (a) { setStageImage(a); if (a.model) { state.model = a.model; } }
    else { state.model = null; }
  }
  renderQueue();
  renderPreview();
  rebuildLayerList();
  syncExportFields();
}
function setActiveItem(id) {
  state.activeId = id;
  const it = activeItem();
  if (it) { setStageImage(it); if (it.model) state.model = it.model; }
  renderQueue();
  renderPreview();
  rebuildLayerList();
  syncExportFields();
  updateStageStatus();
}

// ===============================================================
// Preview
function setStageImage(it) {
  const orig = $('#stageOrig');
  orig.innerHTML = '';
  if (it && it.url) {
    const img = document.createElement('img');
    img.src = it.url; img.alt = it.name || '';
    orig.appendChild(img);
  }
}

function makePreviewSVG(m) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('xmlns', NS);
  svg.setAttribute('viewBox', `0 0 ${m.width} ${m.height}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.setAttribute('width', m.width);
  svg.setAttribute('height', m.height);
  for (const layer of m.layers) {
    if (layer.visible === false || !state.view.showLayers) continue;
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', layer.d);
    p.setAttribute('fill', layer.color || '#000000');
    p.setAttribute('fill-rule', layer.fillRule || 'evenodd');
    if (layer.opacity != null && layer.opacity !== 1) p.setAttribute('opacity', layer.opacity);
    if (state.view.showOutline) {
      p.setAttribute('stroke', 'rgba(120,180,255,0.8)');
      p.setAttribute('stroke-width', String(Math.max(0.4, m.width / 800)));
    }
    svg.appendChild(p);
  }
  if (state.view.showNodes) {
    const r = Math.max(0.8, m.width / 380);
    const g = document.createElementNS(NS, 'g');
    for (const layer of m.layers) {
      if (layer.visible === false) continue;
      for (const sp of layer.subpaths || []) {
        for (const nd of sp.nodes) {
          const c = document.createElementNS(NS, 'circle');
          c.setAttribute('cx', nd.x); c.setAttribute('cy', nd.y); c.setAttribute('r', r);
          c.setAttribute('fill', nd.type === 'corner' ? '#ffb020' : '#39d98a');
          c.setAttribute('stroke', '#0b0e13');
          c.setAttribute('stroke-width', String(r * 0.32));
          g.appendChild(c);
        }
      }
    }
    svg.appendChild(g);
  }
  return svg;
}

function renderPreview() {
  const stageEmpty = $('#stageEmpty');
  const orig = $('#stageOrig'), vec = $('#stageVector'), div = $('#stageDivider');
  const m = state.model;
  if (!m) {
    stageEmpty.hidden = false;
    orig.hidden = true; vec.hidden = true; div.hidden = true;
    $('#stageStatus').textContent = '';
    return;
  }
  stageEmpty.hidden = true;
  vec.innerHTML = '';
  vec.appendChild(makePreviewSVG(m));
  applyViewMode();
  applyBg();
  updateStageStatus();
  syncExportFields();
}

function applyViewMode() {
  const orig = $('#stageOrig'), vec = $('#stageVector'), div = $('#stageDivider');
  const mode = state.view.mode;
  const pct = state.view.splitPct;
  orig.hidden = false; vec.hidden = false; div.hidden = true;
  orig.style.clipPath = ''; vec.style.clipPath = '';
  if (mode === 'original') { vec.hidden = true; }
  else if (mode === 'vector') { orig.hidden = true; }
  else if (mode === 'beforeafter') {
    orig.style.clipPath = 'inset(0 50% 0 0)';
    vec.style.clipPath = 'inset(0 0 0 50%)';
  } else if (mode === 'split') {
    orig.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    vec.style.clipPath = `inset(0 0 0 ${pct}%)`;
    div.hidden = false;
    div.style.left = pct + '%';
  }
  const z = state.view.zoom;
  orig.style.transform = `scale(${z})`;
  vec.style.transform = `scale(${z})`;
  $('#zoomLabel').textContent = Math.round(z * 100) + '%';
}

function applyBg() {
  const stage = $('#stageCanvas');
  Object.values(BG_CLASS).forEach(c => stage.classList.remove(c));
  stage.classList.add(BG_CLASS[state.view.bg] || BG_CLASS.checker);
}

function updateStageStatus() {
  const m = state.model;
  const s = $('#stageStatus');
  if (!m) { s.textContent = ''; return; }
  const st = m.stats || {};
  s.innerHTML = `Kontur <b>${st.colors || m.layers.length}</b> warna · <b>${st.paths || m.layers.length}</b> path · <b>${st.nodes || 0}</b> node · ${fmtMs(st.time || 0)} · ukuran ${m.width}×${m.height}`;
}

function initStageControls() {
  $('#viewMode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-val]'); if (!b) return;
    state.view.mode = b.dataset.val;
    $$('#viewMode button').forEach(x => x.classList.toggle('active', x === b));
    applyViewMode();
  });
  $('#bgMode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-val]'); if (!b) return;
    state.view.bg = b.dataset.val;
    $$('#bgMode button').forEach(x => x.classList.toggle('active', x === b));
    applyBg();
  });
  $('#overlays').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-toggle]'); if (!b) return;
    b.classList.toggle('active');
    state.view[b.dataset.toggle] = b.classList.contains('active');
    renderPreview();
  });
  $('#zoomIn').onclick = () => { state.view.zoom = clampNum(state.view.zoom * 1.25, 0.1, 8); applyViewMode(); };
  $('#zoomOut').onclick = () => { state.view.zoom = clampNum(state.view.zoom / 1.25, 0.1, 8); applyViewMode(); };
  $('#zoomFit').onclick = () => { state.view.zoom = 1; applyViewMode(); };

  const div = $('#stageDivider');
  let drag = false;
  div.addEventListener('pointerdown', (e) => { drag = true; e.preventDefault(); });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const r = $('#stageCanvas').getBoundingClientRect();
    state.view.splitPct = clampNum(((e.clientX - r.left) / r.width) * 100, 2, 98);
    applyViewMode();
  });
  window.addEventListener('pointerup', () => { drag = false; });
}

// ===============================================================
// Proses vektorisasi
function showProgress(on) { $('#procProgress').hidden = !on; }
function setProgress(p, label) {
  $('#procProgress').querySelector('i').style.width = Math.round(p * 100) + '%';
  $('#procProgress').querySelector('.progress-label').textContent = label || '';
}

async function runTrace() {
  if (!state.queue.length) { toast('Tambahkan gambar terlebih dahulu', 'warn'); return; }
  let targets = state.queue.filter(it => !it.model || it.dirty);
  if (!targets.length) {
    const a = activeItem();
    targets = a ? [a] : [state.queue[0]];
    targets[0].dirty = true;
  }
  state.queue.forEach(it => { if (targets.includes(it)) it.dirty = true; });
  showProgress(true);
  const btn = $('#btnProcess');
  btn.disabled = true;
  let last = null;
  try {
    for (const it of targets) {
      setItemStatus(it, 'working');
      setProgress(0.02, 'Menyiapkan ' + it.name);
      try {
        const imageData = imageToImageData(it.img, state.settings.maxRes);
        const model = await traceAsync(
          { width: imageData.width, height: imageData.height, data: imageData.data },
          rasterPayload(),
          (p, label) => setProgress(0.05 + p * 0.95, label),
        );
        it.model = model;
        it.dirty = false;
        setItemStatus(it, 'done');
        last = it;
        renderQueue();
      } catch (err) {
        console.error(err);
        setItemStatus(it, 'error');
        toast('Gagal memproses ' + it.name + ': ' + (err.message || err), 'error', 5000);
      }
    }
  } finally {
    showProgress(false);
    btn.disabled = false;
  }
  if (last) {
    state.activeId = last.id;
    setStageImage(last);
    state.model = last.model;
    renderQueue(); renderPreview(); rebuildLayerList(); syncExportFields();
    const st = last.model.stats || {};
    toast(`Selesai: ${st.colors || last.model.layers.length} warna, ${st.nodes || 0} node (${fmtMs(st.time || 0)})`, 'success', 3200);
  }
}

// ===============================================================
// Layer manager
function rebuildLayerList() {
  const host = $('#layerList');
  const m = state.model;
  $('#layerCount').textContent = m ? (m.layers.length + ' layer') : '0 layer';
  host.innerHTML = '';
  if (!m || !m.layers.length) { host.innerHTML = '<div class="empty-note">Belum ada layer.</div>'; return; }
  m.layers.forEach((layer, i) => host.appendChild(layerRow(layer, i, false)));
}
function layerRow(layer, i, compact) {
  const row = document.createElement('div');
  row.className = 'layer-row' + (i === state.selLayer ? ' active' : '');
  const name = escapeHtml(layer.name || ('Layer ' + (i + 1)));
  const opacity = Math.round((layer.opacity != null ? layer.opacity : 1) * 100);
  row.innerHTML = `
    <input type="color" class="swatch" value="${normHex(layer.color)}" title="Warna">
    <input class="lr-name" value="${name}" spellcheck="false">
    <input type="number" class="lr-op" min="0" max="100" value="${opacity}" title="Opacity %">
    <button class="lr-btn" data-act="up" title="Naik">${icon('chevronUp', 14)}</button>
    <button class="lr-btn" data-act="down" title="Turun">${icon('chevronDown', 14)}</button>
    <button class="lr-btn ${layer.visible === false ? 'off' : ''}" data-act="vis" title="Tampil/sembunyi">${icon(layer.visible === false ? 'eyeOff' : 'eye', 14)}</button>
    <button class="lr-btn ${layer.locked ? '' : 'off'}" data-act="lock" title="Kunci">${icon(layer.locked ? 'lock' : 'unlock', 14)}</button>
    <button class="lr-btn" data-act="del" title="Hapus">${icon('trash', 14)}</button>`;
  row.onclick = (e) => {
    if (e.target.closest('.lr-btn') || e.target.tagName === 'INPUT') { /* tetap pilih */ }
    state.selLayer = i;
    $$('#layerList .layer-row').forEach((r, k) => r.classList.toggle('active', k === i));
    if (state.editor) { state.editor.selectedLayer = i; state.editor.render(); renderEditorLayerProps(); }
  };
  const colorIn = row.querySelector('.swatch');
  const nameIn = row.querySelector('.lr-name');
  const opIn = row.querySelector('.lr-op');
  colorIn.addEventListener('input', () => { layer.color = colorIn.value; renderPreview(); });
  nameIn.addEventListener('change', () => { layer.name = nameIn.value; });
  opIn.addEventListener('input', () => { layer.opacity = clampNum(+opIn.value / 100, 0, 1); renderPreview(); });
  row.querySelector('[data-act="up"]').onclick = (e) => { e.stopPropagation(); moveLayer(i, -1); };
  row.querySelector('[data-act="down"]').onclick = (e) => { e.stopPropagation(); moveLayer(i, 1); };
  row.querySelector('[data-act="vis"]').onclick = (e) => { e.stopPropagation(); layer.visible = layer.visible === false ? true : false; rebuildLayerList(); renderPreview(); };
  row.querySelector('[data-act="lock"]').onclick = (e) => { e.stopPropagation(); layer.locked = !layer.locked; rebuildLayerList(); };
  row.querySelector('[data-act="del"]').onclick = (e) => { e.stopPropagation(); deleteLayer(i); };
  return row;
}
function moveLayer(i, dir) {
  const m = state.model; if (!m) return;
  const j = i + dir;
  if (j < 0 || j >= m.layers.length) return;
  [m.layers[i], m.layers[j]] = [m.layers[j], m.layers[i]];
  state.selLayer = j;
  rebuildLayerList(); renderPreview();
}
async function deleteLayer(i) {
  const m = state.model; if (!m) return;
  const ok = await confirmDialog(`Hapus layer "${escapeHtml(m.layers[i].name || '')}"?`, { okLabel: 'Hapus' });
  if (!ok) return;
  m.layers.splice(i, 1);
  state.selLayer = clampNum(state.selLayer, 0, Math.max(0, m.layers.length - 1));
  rebuildLayerList(); renderPreview(); syncExportFields();
}
function mergeLayers() {
  const m = state.model; if (!m || m.layers.length < 2) { toast('Perlu minimal 2 layer', 'warn'); return; }
  const i = clampNum(state.selLayer, 0, m.layers.length - 2);
  const a = m.layers[i], b = m.layers[i + 1];
  a.subpaths = (a.subpaths || []).concat(b.subpaths || []);
  a.d = nodesToPathData(a.subpaths, 2);
  m.layers.splice(i + 1, 1);
  rebuildLayerList(); renderPreview(); syncExportFields();
  toast('Layer digabung', 'success', 1600);
}
function splitLayer() {
  const m = state.model; if (!m) return;
  const layer = m.layers[state.selLayer];
  if (!layer || !layer.subpaths || layer.subpaths.length < 2) { toast('Layer ini hanya punya 1 subpath', 'warn'); return; }
  const parts = layer.subpaths.map((sp, k) => ({
    id: layer.id + '_' + k, name: (layer.name || 'Layer') + ' ' + (k + 1),
    color: layer.color, opacity: layer.opacity, visible: layer.visible, locked: false,
    fillRule: layer.fillRule || 'evenodd', subpaths: [sp], d: nodesToPathData([sp], 2),
  }));
  m.layers.splice(state.selLayer, 1, ...parts);
  rebuildLayerList(); renderPreview(); syncExportFields();
  toast('Layer dipisah menjadi ' + parts.length + ' bagian', 'success', 1800);
}
function initLayerToolbar() {
  const tb = $('#rasterRight .layer-toolbar');
  tb.style.display = 'flex'; tb.style.alignItems = 'center'; tb.style.gap = '6px';
  const cnt = $('#layerCount'); cnt.style.flex = '1';
  tb.insertAdjacentHTML('beforeend',
    `<button class="btn btn-ghost btn-sm" id="btnMerge" title="Gabung ke layer di bawah">${icon('merge', 13)}</button>
     <button class="btn btn-ghost btn-sm" id="btnSplit" title="Pisah per subpath">${icon('split', 13)}</button>`);
  $('#btnMerge').onclick = mergeLayers;
  $('#btnSplit').onclick = splitLayer;
}

// ===============================================================
// Ekspor SVG
function svgOptsFromUI() {
  const m = state.model;
  return {
    variant: $('#svgVariant').value,
    width: +$('#svgW').value || (m ? m.width : 0),
    height: +$('#svgH').value || (m ? m.height : 0),
    viewBox: $('#svgViewBox').value === 'true',
    background: $('#svgBg').value,
    fillRule: $('#svgFillRule').value,
    pathOptimization: $('#svgPathOpt').checked,
    precision: +$('#svgPrecision').value,
  };
}
function syncExportFields() {
  const m = state.model;
  if (m) {
    if (!$('#svgW').value) $('#svgW').value = m.width;
    if (!$('#svgH').value) $('#svgH').value = m.height;
    const st = m.stats || {};
    $('#svgStats').innerHTML = `
      <div class="stat"><div class="st-val">${st.colors || m.layers.length}</div><div class="st-key">Warna</div></div>
      <div class="stat"><div class="st-val">${st.paths || m.layers.length}</div><div class="st-key">Path</div></div>
      <div class="stat"><div class="st-val">${st.nodes || 0}</div><div class="st-key">Node</div></div>
      <div class="stat"><div class="st-val">${fmtMs(st.time || 0)}</div><div class="st-key">Waktu</div></div>`;
  } else {
    $('#svgW').value = ''; $('#svgH').value = ''; $('#svgStats').innerHTML = '';
  }
}
function doExportSvg() {
  if (!state.model) { toast('Belum ada hasil vektorisasi', 'warn'); return; }
  const opts = svgOptsFromUI();
  const svg = buildSVG(state.model, opts);
  const name = ($('#svgName').value || 'vectorforge').replace(/[^\w.-]+/g, '_');
  download(name + '.svg', svg, 'image/svg+xml');
  toast('SVG diekspor (' + opts.variant + ')', 'success');
}
function doExportSvgAll() {
  const items = state.queue.filter(it => it.model);
  if (!items.length) { toast('Belum ada hasil vektorisasi', 'warn'); return; }
  const opts = svgOptsFromUI();
  const base = ($('#svgName').value || 'vectorforge').replace(/[^\w.-]+/g, '_');
  const savedModel = state.model;
  items.forEach((it, k) => {
    state.model = it.model;
    const svg = buildSVG(it.model, { ...opts, width: it.model.width, height: it.model.height });
    setTimeout(() => download(`${base}-${k + 1}.svg`, svg, 'image/svg+xml'), k * 120);
  });
  state.model = savedModel;
  toast(items.length + ' berkas SVG diekspor', 'success');
}
function initSvgExport() {
  $('#svgPrecision').addEventListener('input', (e) => { $('#svgPrecisionVal').textContent = e.target.value; });
  $('#btnExportSvg').onclick = doExportSvg;
  $('#btnExportSvgAll').onclick = doExportSvgAll;
}

// ===============================================================
// Tabs kanan
function initTabs() {
  $('#rightTabs').addEventListener('click', (e) => {
    const t = e.target.closest('.tab'); if (!t) return;
    $$('#rightTabs .tab').forEach(x => x.classList.toggle('active', x === t));
    $$('[data-tabbody]').forEach(b => { b.hidden = b.dataset.tabbody !== t.dataset.tab; });
  });
}

// ===============================================================
// Editor
function initEditor() {
  const host = $('#editorCanvas');
  const mount = document.createElement('div');
  mount.style.position = 'absolute'; mount.style.inset = '0';
  host.appendChild(mount);
  state.editor = new SvgEditor(mount, { onChange: onEditorChange });

  $('#edShowNodes').addEventListener('change', (e) => { state.editor.showNodes = e.target.checked; state.editor.render(); });
  $('#edShowOutline').addEventListener('change', (e) => { state.editor.showOutline = e.target.checked; state.editor.render(); });
  $('#edUndo').onclick = () => state.editor.undo();
  $('#edRedo').onclick = () => state.editor.redo();
  $('#edZoomIn').onclick = () => state.editor.zoom(1.25);
  $('#edZoomOut').onclick = () => state.editor.zoom(1 / 1.25);
  $('#edFit').onclick = () => { state.editor.fitView(); state.editor.render(); };
  $('#edMakeCorner').onclick = () => state.editor.setNodeType('corner');
  $('#edMakeSmooth').onclick = () => state.editor.setNodeType('smooth');
  $('#edDeleteNode').onclick = () => state.editor.deleteSelected();
  $('#edLoadFromRaster').onclick = () => {
    if (!state.model) { toast('Belum ada hasil vektorisasi', 'warn'); return; }
    loadEditorModel(state.model);
  };
  $('#edImportSvg').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const text = await f.text();
      const model = parseSVG(text);
      if (!model.layers.length) { toast('SVG tidak memiliki path', 'warn'); return; }
      state.model = model;
      loadEditorModel(model);
      toast('SVG dimuat: ' + model.layers.length + ' path', 'success');
    } catch (err) { toast('Gagal mengimpor SVG: ' + err.message, 'error'); }
  });
  $('#edToXml').onclick = () => {
    if (!state.editor || !state.editor.model) { toast('Muat SVG dulu', 'warn'); return; }
    state.model = state.editor.model;
    navigate('xml');
    generateXmlPreview();
  };
}
function loadEditorModel(model) {
  $('#editorEmpty').hidden = true;
  state.editor.setModel(model);
  const rect = $('#editorCanvas').getBoundingClientRect();
  if (!rect.width) requestAnimationFrame(() => { state.editor.fitView(); state.editor.render(); });
  renderEditorLayerList();
  renderEditorLayerProps();
  renderEditorNodeInfo();
}
let _edSelLayer = -1;
function onEditorChange() {
  renderEditorNodeInfo();
  if (state.editor.selectedLayer !== _edSelLayer) {
    _edSelLayer = state.editor.selectedLayer;
    renderEditorLayerProps();
    renderEditorLayerList();
  }
}
function renderEditorNodeInfo() {
  const info = $('#edNodeInfo');
  const ed = state.editor;
  const actions = $('#edNodeActions');
  if (!ed || !ed.model || ed.selectedNode < 0) { info.textContent = 'Tidak ada node dipilih'; actions.hidden = true; return; }
  const layer = ed.model.layers[ed.selectedLayer];
  const sp = layer && layer.subpaths[ed.selectedSub];
  const nd = sp && sp.nodes[ed.selectedNode];
  if (!nd) { info.textContent = 'Tidak ada node dipilih'; actions.hidden = true; return; }
  info.innerHTML = `X ${nd.x.toFixed(1)} · Y ${nd.y.toFixed(1)} · ${nd.type === 'corner' ? 'Corner' : 'Smooth'}<br>Layer: ${escapeHtml(layer.name || '')}`;
  actions.hidden = false;
}
function renderEditorLayerList() {
  const host = $('#edLayerList');
  const ed = state.editor;
  host.innerHTML = '';
  if (!ed || !ed.model) { host.innerHTML = '<div class="empty-note">Belum ada layer.</div>'; return; }
  ed.model.layers.forEach((layer, i) => {
    const row = document.createElement('div');
    row.className = 'layer-row' + (i === ed.selectedLayer ? ' active' : '');
    row.innerHTML = `
      <input type="color" class="swatch" value="${normHex(layer.color)}" title="Warna">
      <input class="lr-name" value="${escapeHtml(layer.name || '')}" spellcheck="false">
      <button class="lr-btn ${layer.visible === false ? 'off' : ''}" data-act="vis" title="Tampil/sembunyi">${icon(layer.visible === false ? 'eyeOff' : 'eye', 14)}</button>`;
    row.onclick = () => { ed.selectedLayer = i; ed.selectedNode = -1; ed.render(); renderEditorLayerList(); renderEditorLayerProps(); renderEditorNodeInfo(); };
    row.querySelector('.swatch').addEventListener('input', (e) => { layer.color = e.target.value; ed.render(); });
    row.querySelector('.lr-name').addEventListener('change', (e) => { layer.name = e.target.value; });
    row.querySelector('[data-act="vis"]').addEventListener('click', (e) => { e.stopPropagation(); layer.visible = layer.visible === false ? true : false; ed.render(); renderEditorLayerList(); });
    host.appendChild(row);
  });
}
function renderEditorLayerProps() {
  const host = $('#edLayerProps');
  const ed = state.editor;
  if (!ed || !ed.model) { host.textContent = 'Pilih layer…'; return; }
  const layer = ed.model.layers[ed.selectedLayer];
  if (!layer) { host.textContent = 'Pilih layer…'; return; }
  host.innerHTML = `
    <div class="field"><label>Nama</label><input type="text" id="lpName" value="${escapeHtml(layer.name || '')}"></div>
    <div class="field"><label>Pilih warna</label><input type="color" id="lpColor" value="${normHex(layer.color)}"></div>
    <div class="field"><label>Opacity</label><input type="range" id="lpOpacity" min="0" max="100" value="${Math.round((layer.opacity != null ? layer.opacity : 1) * 100)}"><span class="range-val" id="lpOpacityVal">${Math.round((layer.opacity != null ? layer.opacity : 1) * 100)}</span></div>
    <div class="field"><label>Fill rule</label><select class="select" id="lpFill"><option value="evenodd" ${layer.fillRule !== 'nonzero' ? 'selected' : ''}>evenodd</option><option value="nonzero" ${layer.fillRule === 'nonzero' ? 'selected' : ''}>nonzero</option></select></div>
    <div class="muted">Node: ${(layer.subpaths || []).reduce((a, s) => a + s.nodes.length, 0)} · Subpath: ${(layer.subpaths || []).length}</div>`;
  host.querySelector('#lpName').addEventListener('change', (e) => { layer.name = e.target.value; renderEditorLayerList(); });
  host.querySelector('#lpColor').addEventListener('input', (e) => { layer.color = e.target.value; ed.render(); renderEditorLayerList(); });
  host.querySelector('#lpOpacity').addEventListener('input', (e) => { layer.opacity = +e.target.value / 100; host.querySelector('#lpOpacityVal').textContent = e.target.value; ed.render(); });
  host.querySelector('#lpFill').addEventListener('change', (e) => { layer.fillRule = e.target.value; ed.render(); });
}

// ===============================================================
// Text to SVG
function initText() {
  $('#txtSpacing').addEventListener('input', (e) => { $('#txtSpacingVal').textContent = e.target.value; });
  $('#txtLineHeight').addEventListener('input', (e) => { $('#txtLineHeightVal').textContent = e.target.value; });
  $$('#txtMethod button').forEach(b => b.addEventListener('click', () => {
    $$('#txtMethod button').forEach(x => x.classList.toggle('active', x === b));
    $('#txtMethodHint').textContent = b.dataset.val === 'vector'
      ? 'Text to Vector: render supersample lalu trace menjadi outline tajam.'
      : 'Raster Text Tracing: render dengan blur ringan lalu trace, cocok untuk efek lembut.';
  }));
  $('#btnMakeText').onclick = makeText;
  $('#btnTextToEditor').onclick = () => {
    if (!state.text.model) return;
    state.model = state.text.model;
    navigate('editor');
    loadEditorModel(state.model);
  };
}

async function makeText() {
  const method = ($('#txtMethod .active') && $('#txtMethod .active').dataset.val) || 'vector';
  const opts = {
    text: $('#txtContent').value || ' ',
    fontSize: +$('#txtSize').value || 120,
    fontFamily: $('#txtFont').value,
    fontWeight: +$('#txtWeight').value || 400,
    letterSpacing: +$('#txtSpacing').value || 0,
    lineHeight: +$('#txtLineHeight').value || 1.2,
    align: $('#txtAlign').value,
    stroke: $('#txtStroke').checked,
    supersample: method === 'vector' ? 3 : 1,
    blur: method === 'raster' ? 1.2 : 0,
  };
  const img = renderTextImage(opts);
  const settings = {
    numColors: 2, shapeMode: 'stacked', imageType: 'lineart',
    colorLimit: 'limited', detail: method === 'vector' ? 'veryHigh' : 'high', engine: 'sharp',
    advanced: { ...DEFAULT_ADVANCED, cornerPreservation: 72, nodeSpacing: 55, noiseReduction: method === 'raster' ? 55 : 20, pathSimplification: 45, bezierOptimization: 60 },
  };
  $('#textStatus').textContent = 'Memproses outline teks…';
  $('#btnMakeText').disabled = true;
  try {
    const model = await traceAsync(
      { width: img.width, height: img.height, data: img.data },
      settings,
      (p, label) => { $('#textStatus').textContent = label + '…'; },
    );
    if ($('#txtSplitChars').checked) splitTextLayers(model);
    state.text.model = model;
    renderTextPreview(model);
    const st = model.stats || {};
    $('#textStatus').innerHTML = `Outline siap · ${model.layers.length} layer · ${st.nodes || 0} node`;
    $('#textInfo').innerHTML = `Ukuran ${model.width}×${model.height}<br>Layer: ${model.layers.length}<br>Node: ${st.nodes || 0}<br>Waktu: ${fmtMs(st.time || 0)}`;
    $('#btnTextToEditor').hidden = false;
    toast('Outline teks dibuat', 'success');
  } catch (err) {
    console.error(err);
    $('#textStatus').textContent = 'Gagal: ' + err.message;
    toast('Gagal membuat outline: ' + err.message, 'error');
  } finally {
    $('#btnMakeText').disabled = false;
  }
}

function splitTextLayers(model) {
  const layer = model.layers[0];
  if (!layer) return;
  const subs = layer.subpaths || [];
  const outers = subs.filter(s => (s.depth || 0) % 2 === 0);
  const holes = subs.filter(s => (s.depth || 0) % 2 === 1);
  if (outers.length < 2) return;
  const groups = outers.map(o => ({ outer: o, holes: [] }));
  for (const h of holes) {
    const pt = { x: h.nodes[0].x, y: h.nodes[0].y };
    let gi = groups.findIndex(g => pointInPolygon(pt, g.outer.nodes));
    if (gi < 0) gi = 0;
    groups[gi].holes.push(h);
  }
  model.layers = groups.map((g, i) => {
    const subpaths = [g.outer, ...g.holes];
    return {
      id: 'T' + i, name: 'Karakter ' + (i + 1), color: layer.color, opacity: 1,
      visible: true, locked: false, fillRule: 'evenodd', subpaths, d: nodesToPathData(subpaths, 2),
    };
  });
}

function renderTextPreview(model) {
  const host = $('#textCanvas');
  $('#textEmpty').hidden = true;
  const old = host.querySelector('.stage-vector');
  if (old) old.remove();
  const wrap = document.createElement('div');
  wrap.className = 'stage-vector';
  wrap.style.background = 'transparent';
  wrap.appendChild(makePreviewSVG(Object.assign({}, model, {})));
  host.appendChild(wrap);
}

// ===============================================================
// Alight Motion XML
function parseScaleInput(v) {
  if (!v || v === 'auto') return 'auto';
  const n = parseFloat(v);
  return isFinite(n) && n > 0 ? n : 'auto';
}
function xmlSettingsFromUI() {
  let W = +$('#xmlW').value || 1080;
  let H = +$('#xmlH').value || 1080;
  const aspect = $('#xmlAspect').value;
  if (aspect !== 'auto') {
    const [a, b] = aspect.split(':').map(Number);
    H = Math.round(W * b / a);
    $('#xmlH').value = H;
  }
  return {
    projectName: state.projectName || 'VectorForge Project',
    canvasWidth: W, canvasHeight: H, aspectRatio: aspect,
    background: $('#xmlBg').value,
    importScale: parseScaleInput($('#xmlScale').value),
    positionX: +$('#xmlPosX').value || 0,
    positionY: +$('#xmlPosY').value || 0,
    layerOrganization: $('#xmlLayerOrg').value,
    pathPrecision: +$('#xmlPrecision').value,
    quality: ($('#xmlQuality .active') || { dataset: {} }).dataset.val || 'balanced',
    preserveSharpCorners: $('#xmlPreserveSharp').checked,
    adaptive: $('#xmlAdaptive').checked,
    splitHoles: $('#xmlSplitHoles').checked,
    compatibility: $('#xmlCompat').value,
    outputStyle: $('#xmlFormat').value,
  };
}
function exportLabelFor(target) {
  return target === 'svg' ? 'Ekspor SVG' : target === 'lottie' ? 'Ekspor Lottie' : target === 'html' ? 'Ekspor HTML' : 'Ekspor XML';
}
function updateExportButtonLabel() {
  const b = $('#btnExportXml');
  if (!b) return;
  const target = $('#xmlCompat').value;
  b.innerHTML = icon('download', 15) + `<span>${exportLabelFor(target)}</span>`;
}
function initXml() {
  // Isi daftar target ekspor dari satu sumber (xml.js)
  const compat = $('#xmlCompat');
  compat.innerHTML = '';
  EXPORT_TARGETS.forEach(t => {
    const o = document.createElement('option');
    o.value = t.value; o.textContent = t.label;
    compat.appendChild(o);
  });
  compat.value = 'am106';

  setupSeg($('#xmlQuality'), [
    { val: 'cleanNodes', label: 'Clean Nodes' }, { val: 'balanced', label: 'Balanced Nodes' },
    { val: 'maximumPrecision', label: 'Maximum Precision' }, { val: 'smoothCurve', label: 'Smooth Curve' },
  ], () => xmlSettingsFromUI().quality, () => { generateXmlPreview(); syncSegs(); });
  $('#xmlPrecision').addEventListener('input', (e) => { $('#xmlPrecisionVal').textContent = e.target.value; });
  $('#xmlFromEditor').onclick = () => {
    if (!state.model) { toast('Belum ada SVG. Vektorisasi atau impor dulu.', 'warn'); return; }
    updateXmlSourceInfo();
    generateXmlPreview();
  };
  $('#xmlUploadSvg').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const text = await f.text();
      const model = parseSVG(text);
      if (!model.layers.length) { toast('SVG tidak memiliki path', 'warn'); return; }
      state.model = model;
      updateXmlSourceInfo();
      generateXmlPreview();
      toast('SVG dimuat: ' + model.layers.length + ' path', 'success');
    } catch (err) { toast('Gagal memuat SVG: ' + err.message, 'error'); }
  });
  // Project name di halaman ini = nama proyek aplikasi (satu sumber)
  $('#xmlProjectName').addEventListener('input', (e) => {
    state.projectName = e.target.value || state.projectName;
    updateProjectNameUI();
  });
  const rerun = debounce(() => generateXmlPreview(), 220);
  ['#xmlProjectName', '#xmlW', '#xmlH', '#xmlAspect', '#xmlBg', '#xmlScale', '#xmlPosX', '#xmlPosY',
    '#xmlLayerOrg', '#xmlPrecision', '#xmlSplitHoles', '#xmlPreserveSharp', '#xmlAdaptive'].forEach(sel => {
    const n = $(sel); if (n) n.addEventListener('input', rerun);
  });
  compat.addEventListener('change', () => { updateExportButtonLabel(); generateXmlPreview(); });
  $('#xmlFormat').addEventListener('change', () => generateXmlPreview());
  $('#btnValidateXml').onclick = validateXmlNow;
  $('#btnExportXml').onclick = exportXml;
  updateExportButtonLabel();
  updateXmlCompatNotes();
}
function updateXmlCompatNotes() {
  const t = $('#xmlCompat').value;
  const notes = {
    am106: 'Alight Motion project XML (ffver 106). Didukung: path/Bézier, isi warna, posisi, skala, opacity, urutan layer, <code>exclude</code> untuk lubang.',
    svg: 'SVG 1.1 standar — dapat dibuka di Inkscape, Figma, Canva, Motion Ninja, dan editor vektor lain.',
    lottie: 'Lottie JSON (Bodymovin) — animasi vektor yang didukung banyak app & web.',
    html: 'HTML mandiri dengan SVG tertanam — dapat dibuka di peramban (browser).',
  };
  const unsupported = {
    am106: 'Tidak didukung: gradient, pattern, filter, clip-path, teks (konversi ke path dulu), gambar raster (harus di-trace).',
    svg: 'Path diekspor sebagai <code>&lt;path&gt;</code> dengan fill-rule evenodd; gradient/filter tidak dikonversi.',
    lottie: 'Warna solid per shape; lubang memakai aturan fill nonzero.',
    html: 'Hanya menampilkan SVG; tanpa interaksi.',
  };
  $('#xmlCompatNotes').innerHTML = `<div class="adv-desc">${notes[t] || ''}</div>
    <div class="adv-desc" style="margin-top:6px">${unsupported[t] || ''}</div>`;
}
function updateXmlSourceInfo() {
  const m = state.model;
  $('#xmlSourceInfo').textContent = m
    ? `SVG ${m.width}×${m.height} · ${m.layers.length} layer`
    : 'Belum ada SVG dimuat.';
}
function generateXmlPreview() {
  if (!state.model) { $('#xmlPreview').textContent = 'Belum ada XML dibuat.'; $('#xmlStatsBar').textContent = ''; return; }
  const s = xmlSettingsFromUI();
  const res = generateExport(state.model, s);
  state.xml = res;
  const full = res.content;
  $('#xmlPreview').textContent = full.length > 14000 ? full.slice(0, 14000) + '\n<!-- … dipotong untuk pratinjau … -->' : full;
  const scaleTxt = res.scale != null ? ` · skala ${res.scale.toFixed(3)}` : '';
  $('#xmlStatsBar').textContent = `${res.stats.elements} element · ${res.stats.contours} contour · ${res.stats.knots} knot${scaleTxt}`;
  $('#xmlWarnings').innerHTML = res.warnings && res.warnings.length
    ? res.warnings.map(w => icon('alert', 14) + ' ' + escapeHtml(w)).join('<br>')
    : 'Tidak ada peringatan.';
  updateXmlCompatNotes();
  updateXmlSourceInfo();
}
function validateXmlNow() {
  if (!state.xml || !state.xml.content) { toast('Buat berkas ekspor terlebih dahulu', 'warn'); return; }
  const host = $('#xmlValidation');
  const target = state.xml.target;
  if (target === 'am106' || target === 'svg') {
    const r = validateXML(state.xml.content);
    if (r.ok) {
      host.innerHTML = `${icon('check', 14)} <b>Valid</b><br>Root: &lt;${r.info.root}&gt;<br>Elemen: ${r.info.elements}<br>Contour: ${r.info.contours}<br>Ukuran: ${r.info.width}×${r.info.height}`;
      toast('Berkas valid dan dapat di-parse', 'success');
    } else {
      host.innerHTML = r.errors.map(e => icon('x', 14) + ' ' + escapeHtml(e)).join('<br>');
      toast('Berkas tidak valid', 'error');
    }
    return;
  }
  if (target === 'lottie') {
    try {
      const j = JSON.parse(state.xml.content);
      host.innerHTML = `${icon('check', 14)} <b>JSON valid</b><br>Versi: ${j.v}<br>Frame: ${j.ip}–${j.op} @ ${j.fr}fps<br>Layer: ${j.layers.length}<br>Ukuran: ${j.w}×${j.h}`;
      toast('Lottie JSON valid', 'success');
    } catch (e) { host.innerHTML = icon('x', 14) + ' JSON tidak valid: ' + escapeHtml(e.message); toast('JSON tidak valid', 'error'); }
    return;
  }
  host.innerHTML = `${icon('info', 14)} HTML viewer — dapat langsung dibuka di peramban.`;
  toast('HTML viewer siap', 'success');
}
function exportXml() {
  if (!state.model) { toast('Belum ada SVG', 'warn'); return; }
  if (!state.xml || !state.xml.content) generateXmlPreview();
  const res = state.xml;
  download(res.fileName, res.content, res.mime);
  const label = res.target === 'svg' ? 'SVG' : res.target === 'lottie' ? 'Lottie JSON' : res.target === 'html' ? 'HTML' : 'XML Alight Motion';
  toast(label + ' diekspor: ' + res.fileName, 'success');
}

// ===============================================================
// Nama proyek (satu sumber: state.projectName)
function updateProjectNameUI() {
  const t = $('#projectNameBtn .pn-text');
  if (t) t.textContent = state.projectName;
  const inp = $('#xmlProjectName');
  if (inp && document.activeElement !== inp && inp.value !== state.projectName) inp.value = state.projectName;
}
function setProjectName(name) {
  const n = String(name == null ? '' : name).trim();
  if (n) state.projectName = n;
  updateProjectNameUI();
}
async function renameCurrentProject() {
  const name = await inputDialog('Ubah nama proyek', { value: state.projectName, label: 'Nama proyek', okLabel: 'Simpan' });
  if (name == null) return;
  setProjectName(name);
  generateXmlPreview();
  toast('Nama proyek diperbarui', 'success', 1600);
}

// ===============================================================
// Proyek (IndexedDB)
async function buildProject() {
  const m = state.model;
  if (!m) return null;
  const proj = {
    id: uid('proj'),
    name: state.projectName,
    settings: { raster: JSON.parse(JSON.stringify(state.raster)) },
    xml: xmlSettingsFromUI(),
    model: m,
    thumb: 'data:image/svg+xml;utf8,' + encodeURIComponent(buildSVG(m, { variant: 'optimized', width: 128, height: 128 })),
  };
  const a = activeItem();
  if (a && a.img) {
    try {
      const max = 1024;
      const s = Math.min(1, max / Math.max(a.width, a.height));
      const c = document.createElement('canvas');
      c.width = Math.round(a.width * s); c.height = Math.round(a.height * s);
      c.getContext('2d').drawImage(a.img, 0, 0, c.width, c.height);
      proj.source = { dataUrl: c.toDataURL('image/png'), name: a.name, width: a.width, height: a.height, type: a.type };
    } catch (e) { /* abaikan */ }
  }
  return proj;
}

async function saveCurrentProject() {
  if (!state.model) { toast('Belum ada yang bisa disimpan', 'warn'); return; }
  const name = await inputDialog('Simpan proyek', { value: state.projectName, label: 'Nama proyek', okLabel: 'Simpan' });
  if (name == null) return;
  setProjectName(name);
  const proj = await buildProject();
  if (!proj) return;
  proj.name = state.projectName;
  await storage.saveProject(proj);
  toast('Proyek "' + proj.name + '" disimpan', 'success');
  renderHomeRecent();
}

async function loadProjectInto(proj) {
  if (proj.settings && proj.settings.raster) {
    state.raster = Object.assign(state.raster, proj.settings.raster);
    Object.assign(state.raster.advanced, proj.settings.raster.advanced || {});
  }
  state.projectName = proj.name || state.projectName;
  updateProjectNameUI();
  if (proj.xml && proj.xml.compatibility) {
    if ($('#xmlCompat')) $('#xmlCompat').value = proj.xml.compatibility;
    if ($('#xmlFormat')) $('#xmlFormat').value = proj.xml.outputStyle || 'pretty';
    updateExportButtonLabel();
  }
  refreshRasterUI();
  if (proj.model) {
    state.model = proj.model;
    preconditionModel(proj.model);
  }
  if (proj.source && proj.source.dataUrl) {
    const img = new Image();
    img.onload = () => {
      const item = { id: uid('q'), name: proj.source.name, size: 0, type: proj.source.type, url: proj.source.dataUrl, img, width: proj.source.width, height: proj.source.height, status: proj.model ? 'done' : 'pending', model: proj.model || null, dirty: false };
      state.queue = [item];
      state.activeId = item.id;
      setStageImage(item); renderQueue();
      renderPreview(); rebuildLayerList(); syncExportFields();
    };
    img.src = proj.source.dataUrl;
  }
  navigate('raster');
  toast('Proyek "' + (proj.name || '') + '" dimuat', 'success');
}
function preconditionModel(m) {
  // Pastikan setiap layer punya `d` (untuk pemuatan proyek lama/impor)
  m.layers.forEach(l => { if (!l.d && l.subpaths) l.d = nodesToPathData(l.subpaths, 2); });
}

async function renderHistory() {
  const list = await storage.listProjects();
  const host = $('#historyList');
  host.innerHTML = '';
  if (!list.length) { host.innerHTML = '<div class="empty-note">Belum ada proyek tersimpan.</div>'; return; }
  list.forEach(p => host.appendChild(projectCard(p, false)));
}
async function renderHomeRecent() {
  let list = [];
  try { list = await storage.listProjects(); } catch (e) { return; }
  const host = $('#homeRecent');
  host.innerHTML = '';
  if (!list.length) { host.innerHTML = '<div class="empty-note">Belum ada proyek. Mulai dari Raster to SVG.</div>'; return; }
  list.slice(0, 4).forEach(p => host.appendChild(projectCard(p, true)));
}
function projectCard(p, compact) {
  const card = document.createElement('div');
  card.className = 'recent-card';
  const when = p.updatedAt ? new Date(p.updatedAt).toLocaleString('id-ID') : '';
  card.innerHTML = `
    <img class="thumb" src="${p.thumb || ''}" alt="">
    <div class="rc-meta">
      <div class="rc-name">${escapeHtml(p.name || 'Proyek')}</div>
      <div class="rc-sub">${p.model ? p.model.layers.length + ' layer' : '—'} · ${when}</div>
    </div>
    <div class="rc-actions">
      <button class="lr-btn" data-a="load" title="Muat">${icon('folder', 14)}</button>
      ${compact ? '' : `<button class="lr-btn" data-a="rename" title="Ganti nama">${icon('pen', 14)}</button>
      <button class="lr-btn" data-a="export" title="Ekspor data">${icon('download', 14)}</button>`}
      <button class="lr-btn" data-a="del" title="Hapus">${icon('trash', 14)}</button>
    </div>`;
  card.querySelector('[data-a="load"]').onclick = () => loadProjectInto(p);
  const rn = card.querySelector('[data-a="rename"]');
  if (rn) rn.onclick = async () => {
    const name = await inputDialog('Ubah nama proyek', { value: p.name, label: 'Nama proyek', okLabel: 'Simpan' });
    if (name == null) return;
    p.name = name.trim() || p.name;
    await storage.saveProject(p);
    renderHistory(); renderHomeRecent();
    toast('Nama proyek diperbarui', 'success', 1600);
  };
  const ex = card.querySelector('[data-a="export"]');
  if (ex) ex.onclick = () => download((p.name || 'proyek').replace(/[^\w.-]+/g, '_') + '.vfproj.json', JSON.stringify(p), 'application/json');
  card.querySelector('[data-a="del"]').onclick = async () => {
    const ok = await confirmDialog(`Hapus proyek "${escapeHtml(p.name || '')}"?`);
    if (!ok) return;
    await storage.deleteProject(p.id);
    renderHistory(); renderHomeRecent();
    toast('Proyek dihapus', 'success', 1600);
  };
  return card;
}

// ===============================================================
// Pengaturan
function loadSettings() {
  try {
    const raw = localStorage.getItem('vf-settings');
    if (raw) Object.assign(state.settings, JSON.parse(raw));
  } catch (e) { /* abaikan */ }
  $('#setWorker').checked = state.settings.useWorker;
  $('#setDebounce').checked = state.settings.debounce;
  $('#setMaxRes').value = state.settings.maxRes;
  $('#setReducedMotion').checked = state.settings.reducedMotion;
  $('#setShowNodes').checked = state.settings.showNodes;
  applyReducedMotion();
  state.view.showNodes = state.settings.showNodes;
  const nb = $('#overlays [data-toggle="showNodes"]');
  if (nb) nb.classList.toggle('active', !!state.settings.showNodes);
}
function persistSettings() {
  try { localStorage.setItem('vf-settings', JSON.stringify(state.settings)); } catch (e) { /* abaikan */ }
}
function applyReducedMotion() { document.body.classList.toggle('reduced-motion', !!state.settings.reducedMotion); }
function initSettings() {
  const bind = (id, key, cast = (v) => v) => $(id).addEventListener('change', (e) => {
    state.settings[key] = cast(e.target.checked != null && e.target.type === 'checkbox' ? e.target.checked : e.target.value);
    persistSettings(); applyReducedMotion();
  });
  bind('#setWorker', 'useWorker');
  bind('#setDebounce', 'debounce');
  bind('#setMaxRes', 'maxRes', (v) => +v || 2100);
  bind('#setReducedMotion', 'reducedMotion');
  bind('#setShowNodes', 'showNodes');
  $('#setShowNodes').addEventListener('change', (e) => {
    state.view.showNodes = e.target.checked;
    const b = $('#overlays [data-toggle="showNodes"]');
    if (b) b.classList.toggle('active', e.target.checked);
    if (state.route === 'raster') renderPreview();
  });
  $('#setReducedMotion').addEventListener('change', applyReducedMotion);
  $('#btnClearAll').onclick = async () => {
    const ok = await confirmDialog('Hapus SEMUA proyek tersimpan? Tindakan ini tidak dapat dibatalkan.');
    if (!ok) return;
    await storage.clearProjects();
    renderHistory(); renderHomeRecent();
    toast('Semua proyek dihapus', 'success');
  };
}

// ===============================================================
// Router
function navigate(route) {
  state.route = route;
  $$('.page').forEach(p => p.classList.toggle('active', p.dataset.page === route));
  $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.route === route));
  if (route === 'history') renderHistory();
  else if (route === 'home') renderHomeRecent();
  else if (route === 'editor' && state.editor && state.editor.model) {
    requestAnimationFrame(() => { state.editor.render(); });
  } else if (route === 'xml') { updateXmlSourceInfo(); }
  else if (route === 'raster') { renderPreview(); rebuildLayerList(); }
}
function initRouter() {
  $('#mainNav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item'); if (!b) return;
    navigate(b.dataset.route);
  });
  $$('[data-goto]').forEach(b => b.addEventListener('click', () => navigate(b.dataset.goto)));
}

// ===============================================================
// Pengaturan lanjutan tombol
function initAdvancedButtons() {
  const adv = $('#advanced'), tg = $('#toggleAdvanced');
  tg.onclick = () => {
    const collapsed = adv.classList.toggle('collapsed');
    tg.textContent = collapsed ? 'tampilkan' : 'sembunyikan';
  };
  $('#btnAutoOptimize').onclick = () => {
    state.raster.advanced = {
      curveSmoothness: 55, nodeDensity: 50, nodeSpacing: 62, pathSimplification: 55,
      edgeDetection: 24, cornerPreservation: 70, noiseReduction: 35, minimumShapeArea: 38,
      gapDetection: 25, colorAccuracy: 55, shapePrecision: 58, bezierOptimization: 65, overlapCorrection: 70,
    };
    refreshAdvancedUI(); markDirty();
    toast('Optimasi otomatis diterapkan', 'success', 1800);
  };
  $('#btnResetDefaults').onclick = () => {
    state.raster.advanced = { ...DEFAULT_ADVANCED };
    refreshAdvancedUI(); markDirty();
    toast('Pengaturan lanjutan direset', 'success', 1600);
  };
  $('#btnProcess').onclick = runTrace;
}

function refreshRasterUI() {
  $('#customColorRow').hidden = state.raster.numColors !== 'custom';
  $('#colorLimit').value = state.raster.colorLimit;
  $('#shapeHint').textContent = SHAPE_HINTS[state.raster.shapeMode] || '';
  refreshAdvancedUI();
  syncSegs();
  syncEngines();
}

// ===============================================================
// Header
function initHeader() {
  $('#btnSave').onclick = saveCurrentProject;
  $('#btnLoad').onclick = () => navigate('history');
  const pn = $('#projectNameBtn');
  if (pn) {
    const txt = pn.querySelector('.pn-text');
    if (txt && !pn.querySelector('.ico')) txt.insertAdjacentHTML('beforebegin', icon('pen', 13));
    pn.onclick = renameCurrentProject;
  }
  updateProjectNameUI();
}

// ===============================================================
// Init
function init() {
  injectIcons();
  loadSettings();
  buildRasterControls();
  buildAdvanced();
  initUpload();
  initStageControls();
  initLayerToolbar();
  initTabs();
  initSvgExport();
  initEditor();
  initText();
  initXml();
  initSettings();
  initAdvancedButtons();
  initHeader();
  initRouter();

  window.addEventListener('resize', debounce(() => {
    const b = $('#overlays [data-toggle="showNodes"]');
    if (b) b.classList.toggle('active', state.view.showNodes);
    if (state.route === 'raster') renderPreview();
    if (state.route === 'editor' && state.editor && state.editor.model) state.editor.render();
  }, 150));

  navigate('home');
  renderHomeRecent();
  renderPreview();
  rebuildLayerList();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
