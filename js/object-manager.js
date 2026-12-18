/*
 * Studio Trace — Object Manager
 * -------------------------------------------------------------------------
 * Owns the editable vector document and every edit operation used by the
 * editor: selection, move, delete, recolour, merge, manual grouping, layer
 * reordering, plus undo/redo. Exporters read the document straight from here;
 * the manager is the single writer of the state.
 *
 * Document (Studio Trace Vector Document / STVD):
 *   { format, version, width, height, background, objects[], groups[], stats }
 * object: { id, name, z, visible, fill, opacity, paths[], bbox, groupId?, meta }
 * group : { id, name, members:[objectId] }
 * -------------------------------------------------------------------------
 */
import { pathsBBox, translatePaths, uid } from './util.js';

const clone = (o) => (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)));

export class ObjectManager {
  constructor() {
    this.doc = emptyDoc(1000, 1000);
    this.selection = new Set();
    this._undo = [];
    this._redo = [];
    this._tx = null;        // transaction snapshot
    this._listeners = new Set();
    this.maxHistory = 80;
  }

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit(kind) { for (const fn of this._listeners) fn(this, kind); }

  // ---- document -----------------------------------------------------------
  get objects() { return this.doc.objects; }
  get width() { return this.doc.width; }
  get height() { return this.doc.height; }

  loadDocument(doc) {
    this.doc = normalizeDoc(doc);
    this.selection.clear();
    this._undo = []; this._redo = []; this._tx = null;
    this._emit('load');
  }

  isEmpty() { return this.doc.objects.length === 0; }

  // ---- history ------------------------------------------------------------
  _pushHistory() {
    this._undo.push(clone(this.doc));
    if (this._undo.length > this.maxHistory) this._undo.shift();
    this._redo.length = 0;
  }

  /** Atomic edit: captures history once, then runs fn(). */
  mutate(fn) {
    if (this._tx) { fn(); this._emit('change'); return; }
    this._pushHistory();
    fn();
    this._emit('change');
  }

  beginTransaction() { if (!this._tx) this._tx = clone(this.doc); }
  endTransaction() {
    if (!this._tx) return;
    const changed = JSON.stringify(this._tx) !== JSON.stringify(this.doc);
    if (changed) {
      this._undo.push(this._tx);
      if (this._undo.length > this.maxHistory) this._undo.shift();
      this._redo.length = 0;
    }
    this._tx = null;
    this._emit('change');
  }

  canUndo() { return this._undo.length > 0; }
  canRedo() { return this._redo.length > 0; }

  undo() {
    if (!this._undo.length) return false;
    this._redo.push(clone(this.doc));
    this.doc = this._undo.pop();
    this._pruneSelection();
    this._emit('change');
    return true;
  }

  redo() {
    if (!this._redo.length) return false;
    this._undo.push(clone(this.doc));
    this.doc = this._redo.pop();
    this._pruneSelection();
    this._emit('change');
    return true;
  }

  _pruneSelection() {
    const ids = new Set(this.doc.objects.map((o) => o.id));
    for (const id of Array.from(this.selection)) if (!ids.has(id)) this.selection.delete(id);
  }

  // ---- selection ----------------------------------------------------------
  select(id, additive) {
    if (id == null) return;
    if (!additive) this.selection.clear();
    this.selection.add(id);
    this._emit('selection');
  }
  selectMany(ids, additive) {
    if (!additive) this.selection.clear();
    for (const id of ids) this.selection.add(id);
    this._emit('selection');
  }
  toggle(id) {
    if (this.selection.has(id)) this.selection.delete(id); else this.selection.add(id);
    this._emit('selection');
  }
  clearSelection() { this.selection.clear(); this._emit('selection'); }
  isSelected(id) { return this.selection.has(id); }
  getSelected() { return this.doc.objects.filter((o) => this.selection.has(o.id)); }
  getObject(id) { return this.doc.objects.find((o) => o.id === id) || null; }

  /** ids of selected objects plus all members of any group they belong to */
  _effectiveIds() {
    const ids = new Set(this.selection);
    for (const g of this.doc.groups) {
      if (g.members.some((m) => ids.has(m))) for (const m of g.members) ids.add(m);
    }
    return ids;
  }

  // ---- edits --------------------------------------------------------------
  setObjects(objects, meta) {
    this.mutate(() => {
      this.doc.objects = objects.map((o, i) => finalizeObject(o, i));
      this._reindex();
      if (meta) this.doc.stats = Object.assign({}, this.doc.stats, meta);
    });
  }

  moveSelected(dx, dy) {
    if (!dx && !dy) return;
    this.mutate(() => {
      for (const obj of this.doc.objects) {
        if (!this.selection.has(obj.id)) continue;
        translatePaths(obj.paths, dx, dy);
        obj.bbox = pathsBBox(obj.paths);
      }
    });
  }

  deleteSelected() {
    if (!this.selection.size) return;
    this.mutate(() => {
      this.doc.objects = this.doc.objects.filter((o) => !this.selection.has(o.id));
      for (const g of this.doc.groups) g.members = g.members.filter((m) => this.selection.has(m) === false);
      this.doc.groups = this.doc.groups.filter((g) => g.members.length > 1);
      this.selection.clear();
      this._reindex();
    });
  }

  setFillSelected(fill) {
    if (!this.selection.size) return;
    this.mutate(() => {
      for (const obj of this.doc.objects) {
        if (!this.selection.has(obj.id)) continue;
        obj.fill = Object.assign({}, obj.fill, fill);
      }
    });
  }

  setOpacitySelected(opacity) {
    const v = Math.max(0, Math.min(1, opacity));
    this.mutate(() => {
      for (const obj of this.doc.objects) if (this.selection.has(obj.id)) obj.opacity = v;
    });
  }

  renameObject(id, name) {
    this.mutate(() => { const o = this.getObject(id); if (o) o.name = name; });
  }

  setVisible(id, visible) {
    this.mutate(() => { const o = this.getObject(id); if (o) o.visible = !!visible; });
  }

  /** Merge selected objects into a single object (paths combined, one fill). */
  mergeSelected() {
    if (this.selection.size < 2) return;
    this.mutate(() => {
      const chosen = this.doc.objects.filter((o) => this.selection.has(o.id));
      const keep = chosen[0];
      const paths = [];
      for (const o of chosen) for (const sp of o.paths) paths.push(clone(sp));
      keep.paths = paths;
      // keep the first (largest) object's fill; recompute bbox
      const merged = Object.assign({}, keep, {
        id: keep.id,
        name: 'Merged',
        paths,
        bbox: pathsBBox(paths),
      });
      this.doc.objects = this.doc.objects.filter((o) => !(this.selection.has(o.id) && o.id !== keep.id));
      const idx = this.doc.objects.findIndex((o) => o.id === keep.id);
      this.doc.objects[idx] = merged;
      // drop groups that referenced removed members
      const removed = new Set(chosen.filter((o) => o.id !== keep.id).map((o) => o.id));
      for (const g of this.doc.groups) {
        g.members = g.members.filter((m) => !removed.has(m));
        if (g.members.includes(keep.id) === false && g.members.length) g.members.push(keep.id);
      }
      this.doc.groups = this.doc.groups.filter((g) => g.members.length > 1);
      this.selection.clear();
      this.selection.add(keep.id);
      this._reindex();
    });
  }

  /** Manual group (web-editor feature; auto-grouping is export-only). */
  groupSelected(name) {
    if (this.selection.size < 2) return;
    this.mutate(() => {
      const members = this.doc.objects.filter((o) => this.selection.has(o.id)).map((o) => o.id);
      const id = uid('grp');
      this.doc.groups.push({ id, name: name || 'Group', members });
      for (const m of members) { const o = this.getObject(m); if (o) o.groupId = id; }
      this._emit('change');
    });
  }

  ungroupSelected() {
    const groups = new Set();
    for (const o of this.getSelected()) if (o.groupId) groups.add(o.groupId);
    if (!groups.size) return;
    this.mutate(() => {
      for (const gid of groups) {
        for (const o of this.doc.objects) if (o.groupId === gid) delete o.groupId;
      }
      this.doc.groups = this.doc.groups.filter((g) => !groups.has(g.id));
    });
  }

  /** Reorder layers. dir = 'front' | 'back' | 'forward' | 'backward'. */
  reorderSelected(dir) {
    if (!this.selection.size) return;
    this.mutate(() => {
      const arr = this.doc.objects;                 // kept sorted by z
      const sel = new Set(this.selection);
      const picked = arr.filter((o) => sel.has(o.id));
      const rest = arr.filter((o) => !sel.has(o.id));
      let out;
      if (dir === 'front') out = rest.concat(picked);
      else if (dir === 'back') out = picked.concat(rest);
      else {
        out = arr.slice();
        // simple adjacent swaps
        if (dir === 'forward') {
          for (let i = arr.length - 2; i >= 0; i--) if (sel.has(arr[i].id) && !sel.has(arr[i + 1].id)) { const t = out[i]; out[i] = out[i + 1]; out[i + 1] = t; }
        } else {
          for (let i = 1; i < arr.length; i++) if (sel.has(arr[i].id) && !sel.has(arr[i - 1].id)) { const t = out[i]; out[i] = out[i - 1]; out[i - 1] = t; }
        }
      }
      out.forEach((o, i) => { o.z = i; });
      this.doc.objects = out;
      this._reindex();
    });
  }

  _reindex() {
    this.doc.objects.sort((a, b) => a.z - b.z);
    this.doc.objects.forEach((o, i) => {
      o.z = i;
      if (!o.bbox) o.bbox = pathsBBox(o.paths);
    });
  }
}

function emptyDoc(w, h) {
  return {
    format: 'studio-trace-vector', version: 1,
    width: w, height: h, background: null,
    objects: [], groups: [], stats: {},
  };
}

function normalizeDoc(doc) {
  const out = emptyDoc(doc.width || 1000, doc.height || 1000);
  out.width = doc.width || 1000;
  out.height = doc.height || 1000;
  out.background = doc.background != null ? doc.background : null;
  out.format = doc.format || 'studio-trace-vector';
  out.version = doc.version || 1;
  out.stats = doc.stats || {};
  out.objects = (doc.objects || []).map((o, i) => finalizeObject(o, i));
  out.groups = Array.isArray(doc.groups) ? doc.groups.map((g) => ({ id: g.id, name: g.name, members: g.members.slice() })) : [];
  out.objects.sort((a, b) => a.z - b.z);
  out.objects.forEach((o, i) => { o.z = i; });
  out.groups = out.groups.filter((g) => g.members.length > 1);
  return out;
}

function finalizeObject(o, i) {
  const obj = {
    id: o.id || uid('obj'),
    name: o.name || `Region ${i + 1}`,
    z: typeof o.z === 'number' ? o.z : i,
    visible: o.visible !== false,
    fill: o.fill || { type: 'solid', color: '#000000', opacity: 1 },
    opacity: typeof o.opacity === 'number' ? o.opacity : 1,
    paths: o.paths || [],
    bbox: o.bbox || pathsBBox(o.paths || []),
    meta: o.meta || {},
  };
  if (o.groupId) obj.groupId = o.groupId;
  return obj;
}
