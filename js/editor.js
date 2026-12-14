// VectorForge - SVG Editor interaktif (node, handle Bezier, undo/redo, zoom/pan)
import { icon, toast } from './ui.js';
import { nodesToPathData } from './trace.js';

const clone = (o) => JSON.parse(JSON.stringify(o));
const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export class SvgEditor {
  constructor(container, opts = {}) {
    this.container = container;
    this.onChange = opts.onChange || (() => {});
    this.model = null;
    this.selectedLayer = 0;
    this.selectedNode = -1;
    this.selectedSub = 0;
    this.history = [];
    this.hIndex = -1;
    this.view = { x: 0, y: 0, k: 1 };
    this.showNodes = true;
    this.showOutline = false;
    this.drag = null;
    this._build();
  }

  _build() {
    this.container.innerHTML = '';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'editor-svg');
    this.svg = svg;
    this.viewport = document.createElementNS(svg.namespaceURI, 'g');
    this.contentG = document.createElementNS(svg.namespaceURI, 'g');
    this.overlayG = document.createElementNS(svg.namespaceURI, 'g');
    this.viewport.appendChild(this.contentG);
    this.viewport.appendChild(this.overlayG);
    svg.appendChild(this.viewport);
    this.container.appendChild(svg);

    this.svg.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });
    this.svg.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    window.addEventListener('pointermove', (e) => this._onPointerMove(e));
    window.addEventListener('pointerup', (e) => this._onPointerUp(e));
    this.svg.addEventListener('dblclick', (e) => this._onDblClick(e));
    this.svg.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  setModel(model, resetView = true) {
    this.model = model;
    this.selectedLayer = 0; this.selectedNode = -1;
    this.history = []; this.hIndex = -1;
    this._pushHistory();
    if (resetView) this.fitView();
    this.render();
  }

  fitView() {
    if (!this.model) return;
    const rect = this.container.getBoundingClientRect();
    const k = Math.min(rect.width / this.model.width, rect.height / this.model.height) * 0.9 || 1;
    this.view = { k, x: (rect.width - this.model.width * k) / 2, y: (rect.height - this.model.height * k) / 2 };
  }

  _applyView() {
    this.viewport.setAttribute('transform', `translate(${this.view.x} ${this.view.y}) scale(${this.view.k})`);
  }

  render() {
    if (!this.model) return;
    this._applyView();
    const NS = 'http://www.w3.org/2000/svg';
    this.svg.setAttribute('viewBox', `0 0 ${this.container.clientWidth} ${this.container.clientHeight}`);
    this.contentG.innerHTML = '';
    this.overlayG.innerHTML = '';

    this.model.layers.forEach((layer, li) => {
      if (layer.visible === false) return;
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', layer.d);
      p.setAttribute('fill', layer.color || '#000');
      p.setAttribute('fill-rule', layer.fillRule || 'evenodd');
      if (layer.opacity != null) p.setAttribute('opacity', layer.opacity);
      if (this.showOutline) { p.setAttribute('stroke', 'rgba(255,255,255,0.35)'); p.setAttribute('stroke-width', String(1 / this.view.k)); }
      if (li === this.selectedLayer) p.classList.add('sel');
      this.contentG.appendChild(p);
    });

    // Overlay untuk layer terpilih
    const layer = this.model.layers[this.selectedLayer];
    if (layer && this.showNodes) {
      const r = 4 / this.view.k;
      layer.subpaths.forEach((sp, si) => {
        sp.nodes.forEach((nd, ni) => {
          // handle lines
          const isSelNode = si === this.selectedSub && ni === this.selectedNode;
          if (isSelNode) {
            for (const h of ['in', 'out']) {
              const hx = nd[h + 'X'], hy = nd[h + 'Y'];
              if (Math.abs(hx - nd.x) > 1e-3 || Math.abs(hy - nd.y) > 1e-3) {
                const line = document.createElementNS(NS, 'line');
                line.setAttribute('x1', nd.x); line.setAttribute('y1', nd.y);
                line.setAttribute('x2', hx); line.setAttribute('y2', hy);
                line.setAttribute('stroke', 'rgba(120,180,255,0.8)');
                line.setAttribute('stroke-width', String(1 / this.view.k));
                this.overlayG.appendChild(line);
                const hc = document.createElementNS(NS, 'circle');
                hc.setAttribute('cx', hx); hc.setAttribute('cy', hy); hc.setAttribute('r', String(r * 0.8));
                hc.setAttribute('fill', '#7cb3ff'); hc.setAttribute('stroke', '#0b0e13'); hc.setAttribute('stroke-width', String(1 / this.view.k));
                hc.dataset.handle = h; hc.dataset.si = si; hc.dataset.ni = ni;
                hc.classList.add('node-handle');
                this.overlayG.appendChild(hc);
              }
            }
          }
          const c = document.createElementNS(NS, 'circle');
          c.setAttribute('cx', nd.x); c.setAttribute('cy', nd.y);
          c.setAttribute('r', String(isSelNode ? r * 1.25 : r));
          c.setAttribute('fill', isSelNode ? '#39d98a' : (nd.type === 'corner' ? '#c9d3df' : '#8d97a5'));
          c.setAttribute('stroke', '#0b0e13'); c.setAttribute('stroke-width', String(1 / this.view.k));
          if (nd.type === 'sharp') c.setAttribute('stroke', '#ffb020');
          c.dataset.si = si; c.dataset.ni = ni;
          c.classList.add('node-dot');
          this.overlayG.appendChild(c);
        });
      });
    }
  }

  // ---- transform helper
  toWorld(clientX, clientY) {
    const rect = this.svg.getBoundingClientRect();
    return { x: (clientX - rect.left - this.view.x) / this.view.k, y: (clientY - rect.top - this.view.y) / this.view.k };
  }

  // ---- events
  _onWheel(e) {
    e.preventDefault();
    const factor = Math.exp(-e.deltaY * 0.0016);
    const k2 = Math.max(0.05, Math.min(40, this.view.k * factor));
    const rect = this.svg.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    this.view.x = mx - (mx - this.view.x) * (k2 / this.view.k);
    this.view.y = my - (my - this.view.y) * (k2 / this.view.k);
    this.view.k = k2;
    this.render();
  }

  _onPointerDown(e) {
    const target = e.target;
    const world = this.toWorld(e.clientX, e.clientY);
    if (target.classList.contains('node-dot')) {
      this.drag = { type: 'node', si: +target.dataset.si, ni: +target.dataset.ni, start: world, orig: clone(this.model.layers[this.selectedLayer]) };
      this.selectedSub = +target.dataset.si; this.selectedNode = +target.dataset.ni;
      this.render();
      return;
    }
    if (target.classList.contains('node-handle')) {
      this.drag = { type: 'handle', which: target.dataset.handle, si: +target.dataset.si, ni: +target.dataset.ni, start: world, orig: clone(this.model.layers[this.selectedLayer]) };
      return;
    }
    // pan
    this.drag = { type: 'pan', startClient: { x: e.clientX, y: e.clientY }, startView: { ...this.view } };
    this.svg.classList.add('panning');
  }

  _onPointerMove(e) {
    if (!this.drag) return;
    const layer = this.model.layers[this.selectedLayer];
    if (!layer) return;
    if (this.drag.type === 'pan') {
      this.view.x = this.drag.startView.x + (e.clientX - this.drag.startClient.x);
      this.view.y = this.drag.startView.y + (e.clientY - this.drag.startClient.y);
      this._applyView();
      return;
    }
    const world = this.toWorld(e.clientX, e.clientY);
    const orig = this.drag.orig;
    const sp = orig.subpaths[this.drag.si];
    if (this.drag.type === 'node') {
      const nd = sp.nodes[this.drag.ni];
      const dx = world.x - this.drag.start.x, dy = world.y - this.drag.start.y;
      const cur = layer.subpaths[this.drag.si].nodes[this.drag.ni];
      cur.x = nd.x + dx; cur.y = nd.y + dy;
      cur.inX = nd.inX + dx; cur.inY = nd.inY + dy;
      cur.outX = nd.outX + dx; cur.outY = nd.outY + dy;
    } else if (this.drag.type === 'handle') {
      const nd = layer.subpaths[this.drag.si].nodes[this.drag.ni];
      const origNd = sp.nodes[this.drag.ni];
      if (this.drag.which === 'out') {
        nd.outX = world.x; nd.outY = world.y;
        if (nd.type === 'smooth') {
          const vx = nd.outX - nd.x, vy = nd.outY - nd.y;
          const li = Math.hypot(origNd.x - origNd.inX, origNd.y - origNd.inY);
          const l = Math.hypot(vx, vy) || 1;
          nd.inX = nd.x - vx / l * li; nd.inY = nd.y - vy / l * li;
        }
      } else {
        nd.inX = world.x; nd.inY = world.y;
        if (nd.type === 'smooth') {
          const vx = nd.inX - nd.x, vy = nd.inY - nd.y;
          const lo = Math.hypot(origNd.outX - origNd.x, origNd.outY - origNd.y);
          const l = Math.hypot(vx, vy) || 1;
          nd.outX = nd.x + vx / l * lo; nd.outY = nd.y + vy / l * lo;
        }
      }
    }
    this._refreshLayerPath(this.selectedLayer);
    this.render();
    this.onChange();
  }

  _onPointerUp() {
    if (this.drag && (this.drag.type === 'node' || this.drag.type === 'handle')) {
      this._pushHistory();
      this.onChange();
    }
    this.drag = null;
    this.svg.classList.remove('panning');
  }

  _onDblClick(e) {
    // Sisipkan node pada segmen terdekat (de Casteljau split)
    const world = this.toWorld(e.clientX, e.clientY);
    const layer = this.model.layers[this.selectedLayer];
    if (!layer) return;
    let best = null;
    layer.subpaths.forEach((sp, si) => {
      const n = sp.nodes.length;
      for (let i = 0; i < n; i++) {
        const a = sp.nodes[i], b = sp.nodes[(i + 1) % n];
        const d = this._segDist(world, a, b);
        if (!best || d.d < best.d) best = { d, si, i, a, b, t: d.t };
      }
    });
    if (!best) return;
    const sp = layer.subpaths[best.si];
    const a = sp.nodes[best.i], b = sp.nodes[(best.i + 1) % sp.nodes.length];
    const t = Math.max(0.08, Math.min(0.92, best.t));
    const P0 = { x: a.x, y: a.y }, P1 = { x: a.outX, y: a.outY }, P2 = { x: b.inX, y: b.inY }, P3 = { x: b.x, y: b.y };
    const a1 = lerp(P0, P1, t), b1 = lerp(P1, P2, t), c1 = lerp(P2, P3, t);
    const a2 = lerp(a1, b1, t), b2 = lerp(b1, c1, t);
    const p = lerp(a2, b2, t);
    a.outX = a1.x; a.outY = a1.y;
    b.inX = c1.x; b.inY = c1.y;
    const nn = { x: p.x, y: p.y, inX: a2.x, inY: a2.y, outX: b2.x, outY: b2.y, type: 'smooth' };
    sp.nodes.splice(best.i + 1, 0, nn);
    this.selectedSub = best.si; this.selectedNode = best.i + 1;
    this._refreshLayerPath(this.selectedLayer);
    this._pushHistory();
    this.render();
    this.onChange();
    toast('Node ditambahkan', 'success', 1400);
  }

  _segDist(pt, a, b) {
    let bestD = Infinity, bestT = 0.5;
    for (let s = 0; s <= 16; s++) {
      const t = s / 16;
      const q = cubicAt({ x: a.x, y: a.y }, { x: a.outX, y: a.outY }, { x: b.inX, y: b.inY }, { x: b.x, y: b.y }, t);
      const d = dist(pt, q);
      if (d < bestD) { bestD = d; bestT = t; }
    }
    return { d: bestD, t: bestT };
  }

  // ---- edit ops
  deleteSelected() {
    const layer = this.model.layers[this.selectedLayer];
    if (!layer || this.selectedNode < 0) return;
    const sp = layer.subpaths[this.selectedSub];
    if (!sp || sp.nodes.length <= 3) { toast('Minimal 3 node diperlukan', 'warn', 1600); return; }
    sp.nodes.splice(this.selectedNode, 1);
    this.selectedNode = -1;
    this._refreshLayerPath(this.selectedLayer);
    this._pushHistory(); this.render(); this.onChange();
  }

  setNodeType(type) {
    const layer = this.model.layers[this.selectedLayer];
    if (!layer || this.selectedNode < 0) return;
    const nd = layer.subpaths[this.selectedSub].nodes[this.selectedNode];
    if (type === 'corner') {
      nd.type = 'corner';
      nd.inX = nd.x; nd.inY = nd.y; nd.outX = nd.x; nd.outY = nd.y;
    } else {
      nd.type = 'smooth';
      const prev = layer.subpaths[this.selectedSub].nodes[(this.selectedNode - 1 + layer.subpaths[this.selectedSub].nodes.length) % layer.subpaths[this.selectedSub].nodes.length];
      const next = layer.subpaths[this.selectedSub].nodes[(this.selectedNode + 1) % layer.subpaths[this.selectedSub].nodes.length];
      const tx = next.x - prev.x, ty = next.y - prev.y;
      const l = Math.hypot(tx, ty) || 1;
      const len = Math.min(40, dist(nd, prev) / 2 + dist(nd, next) / 2) || 20;
      nd.outX = nd.x + tx / l * len; nd.outY = nd.y + ty / l * len;
      nd.inX = nd.x - tx / l * len; nd.inY = nd.y - ty / l * len;
    }
    this._refreshLayerPath(this.selectedLayer);
    this._pushHistory(); this.render(); this.onChange();
  }

  _refreshLayerPath(li) {
    const layer = this.model.layers[li];
    layer.d = nodesToPathData(layer.subpaths, 2);
  }

  _pushHistory() {
    this.history = this.history.slice(0, this.hIndex + 1);
    this.history.push(clone(this.model.layers.map(l => ({ subpaths: l.subpaths }))));
    if (this.history.length > 40) this.history.shift();
    this.hIndex = this.history.length - 1;
  }

  undo() {
    if (this.hIndex <= 0) return;
    this.hIndex--;
    this._restore();
  }
  redo() {
    if (this.hIndex >= this.history.length - 1) return;
    this.hIndex++;
    this._restore();
  }
  _restore() {
    const snap = this.history[this.hIndex];
    snap.forEach((s, i) => { this.model.layers[i].subpaths = clone(s.subpaths); this._refreshLayerPath(i); });
    this.selectedNode = -1;
    this.render(); this.onChange();
  }

  zoom(factor) {
    const rect = this.svg.getBoundingClientRect();
    const mx = rect.width / 2, my = rect.height / 2;
    const k2 = Math.max(0.05, Math.min(40, this.view.k * factor));
    this.view.x = mx - (mx - this.view.x) * (k2 / this.view.k);
    this.view.y = my - (my - this.view.y) * (k2 / this.view.k);
    this.view.k = k2;
    this.render();
  }
}

function cubicAt(p0, p1, p2, p3, t) {
  const mu = 1 - t;
  const a = mu * mu * mu, b = 3 * t * mu * mu, c = 3 * t * t * mu, d = t * t * t;
  return { x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y };
}
