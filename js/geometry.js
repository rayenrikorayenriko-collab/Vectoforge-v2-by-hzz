// VectorForge - geometri komputasi: simplifikasi, deteksi sudut, fitting Bezier adaptif
// Semua fungsi bekerja pada array titik {x, y}.

const EPS = 1e-9;

export function dist(a, b) { const dx = a.x - b.x, dy = a.y - b.y; return Math.hypot(dx, dy); }
function dist2(a, b) { const dx = a.x - b.x, dy = a.y - b.y; return dx * dx + dy * dy; }

// ---------------------------------------------------------------
// Luas (shoelace) - bernilai positif = searah jarum jam pada layar (y ke bawah)
export function polygonArea(pts) {
  let a = 0;
  for (let i = 0, n = pts.length; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

export function polygonPerimeter(pts) {
  let p = 0;
  for (let i = 0, n = pts.length; i < n; i++) p += dist(pts[i], pts[(i + 1) % n]);
  return p;
}

// Titik dalam poligon (ray casting)
export function pointInPolygon(pt, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    const intersect = ((yi > pt.y) !== (yj > pt.y)) && (pt.x < (xj - xi) * (pt.y - yi) / (yj - yi + EPS) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------
// Ramer-Douglas-Peucker (menjaga sudut tajam, mengurangi node bentik)
export function rdp(points, epsilon) {
  if (points.length < 3) return points.slice();
  const first = 0, last = points.length - 1;
  const keep = new Uint8Array(points.length);
  keep[first] = 1; keep[last] = 1;
  const stack = [[first, last]];
  while (stack.length) {
    const [i0, i1] = stack.pop();
    let maxD = -1, idx = -1;
    const a = points[i0], b = points[i1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const segLen2 = dx * dx + dy * dy;
    for (let i = i0 + 1; i < i1; i++) {
      const p = points[i];
      let d;
      if (segLen2 < EPS) d = dist(p, a);
      else {
        let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / segLen2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        d = Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > epsilon && idx > 0) {
      keep[idx] = 1;
      stack.push([i0, idx], [idx, i1]);
    }
  }
  const out = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
  return out;
}

// Hapus titik yang hampir bertumpuk / terlalu rapat (Smart Node Spacing)
export function spacePoints(points, minGap) {
  if (points.length < 2 || minGap <= 0) return points.slice();
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    if (dist(points[i], out[out.length - 1]) >= minGap) out.push(points[i]);
  }
  // Pastikan loop tertutup
  if (out.length > 2 && dist(out[0], out[out.length - 1]) < minGap) out.pop();
  return out;
}

// ---------------------------------------------------------------
// Kelengkungan lokal -> klasifikasi sudut
// Mengembalikan array {i, angle, type} dengan type: 'sharp' | 'semi' | 'smooth'
export function detectCorners(points, { sharpAngle = 55, semiAngle = 22, window = 3 } = {}) {
  const n = points.length;
  const res = new Array(n);
  const sharpRad = (sharpAngle * Math.PI) / 180;
  const semiRad = (semiAngle * Math.PI) / 180;
  for (let i = 0; i < n; i++) {
    const a = points[(i - window + n) % n];
    const b = points[i];
    const c = points[(i + window) % n];
    const v1x = b.x - a.x, v1y = b.y - a.y;
    const v2x = c.x - b.x, v2y = c.y - b.y;
    const l1 = Math.hypot(v1x, v1y) || EPS;
    const l2 = Math.hypot(v2x, v2y) || EPS;
    const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
    const turn = Math.acos(Math.max(-1, Math.min(1, dot))); // 0 = lurus
    let type = 'smooth';
    if (turn >= sharpRad) type = 'sharp';
    else if (turn >= semiRad) type = 'semi';
    res[i] = { i, angle: turn, type };
  }
  return res;
}

// ---------------------------------------------------------------
// Schneider: fitting kurva kubik ke deret titik (least squares + split adaptif)
function normalize(v) { const l = Math.hypot(v.x, v.y) || EPS; return { x: v.x / l, y: v.y / l }; }
function subtract(a, b) { return { x: a.x - b.x, y: a.y - b.y }; }
function add(a, b) { return { x: a.x + b.x, y: a.y + b.y }; }
function mul(v, s) { return { x: v.x * s, y: v.y * s }; }

function chordLengthParameterize(pts) {
  const u = [0];
  for (let i = 1; i < pts.length; i++) u[i] = u[i - 1] + dist(pts[i], pts[i - 1]);
  for (let i = 0; i < u.length; i++) u[i] /= u[u.length - 1] || 1;
  return u;
}

function bern(i, u) {
  const mu = 1 - u;
  switch (i) {
    case 0: return mu * mu * mu;
    case 1: return 3 * u * mu * mu;
    case 2: return 3 * u * u * mu;
    case 3: return u * u * u;
  }
  return 0;
}

function generateBezier(pts, u, tHat1, tHat2) {
  const n = pts.length;
  const A = new Array(n), C = [[0, 0], [0, 0]], X = [0, 0];
  for (let i = 0; i < n; i++) {
    A[i] = [mul(tHat1, bern(1, u[i])), mul(tHat2, bern(2, u[i]))];
  }
  for (let i = 0; i < n; i++) {
    C[0][0] += dot(A[i][0], A[i][0]);
    C[0][1] += dot(A[i][0], A[i][1]);
    C[1][0] = C[0][1];
    C[1][1] += dot(A[i][1], A[i][1]);
    const tmp = subtract(pts[i], add(mul(pts[0], bern(0, u[i]) + bern(1, u[i])), mul(pts[n - 1], bern(2, u[i]) + bern(3, u[i]))));
    X[0] += dot(A[i][0], tmp);
    X[1] += dot(A[i][1], tmp);
  }
  const detC0C1 = C[0][0] * C[1][1] - C[1][0] * C[0][1];
  const detC0X = C[0][0] * X[1] - C[1][0] * X[0];
  const detXC1 = X[0] * C[1][1] - X[1] * C[0][1];
  let alphaL = detC0C1 < EPS ? 0 : detXC1 / detC0C1;
  let alphaR = detC0C1 < EPS ? 0 : detC0X / detC0C1;
  const segLen = dist(pts[0], pts[n - 1]);
  const eps = EPS * segLen;
  if (alphaL < eps || alphaR < eps) {
    const d = segLen / 3;
    alphaL = alphaR = d;
  }
  return [pts[0], add(pts[0], mul(tHat1, alphaL)), add(pts[n - 1], mul(tHat2, alphaR)), pts[n - 1]];
}
function dot(a, b) { return a.x * b.x + a.y * b.y; }

function bezierPoint(bez, t) {
  const mu = 1 - t;
  const a = mu * mu * mu, b = 3 * t * mu * mu, c = 3 * t * t * mu, d = t * t * t;
  return {
    x: a * bez[0].x + b * bez[1].x + c * bez[2].x + d * bez[3].x,
    y: a * bez[0].y + b * bez[1].y + c * bez[2].y + d * bez[3].y,
  };
}

function computeMaxError(pts, bez, u) {
  let maxDist = 0, split = Math.floor(pts.length / 2);
  for (let i = 1; i < pts.length - 1; i++) {
    const p = bezierPoint(bez, u[i]);
    const d = dist2(p, pts[i]);
    if (d >= maxDist) { maxDist = d; split = i; }
  }
  return [maxDist, split];
}

function reparameterize(pts, u, bez) {
  return u.map((ui, i) => {
    // Newton-Raphson sekali iterasi
    const p = bezierPoint(bez, ui);
    const d1 = bezierDerivative(bez, ui);
    const d2 = bezierDerivative2(bez, ui);
    const diff = subtract(p, pts[i]);
    const numerator = dot(diff, d1);
    const denom = dot(d1, d1) + dot(diff, d2);
    if (Math.abs(denom) < EPS) return ui;
    return ui - numerator / denom;
  });
}
function bezierDerivative(bez, t) {
  const mu = 1 - t;
  return {
    x: 3 * (mu * mu * (bez[1].x - bez[0].x) + 2 * mu * t * (bez[2].x - bez[1].x) + t * t * (bez[3].x - bez[2].x)),
    y: 3 * (mu * mu * (bez[1].y - bez[0].y) + 2 * mu * t * (bez[2].y - bez[1].y) + t * t * (bez[3].y - bez[2].y)),
  };
}
function bezierDerivative2(bez, t) {
  const mu = 1 - t;
  return {
    x: 6 * (mu * (bez[2].x - 2 * bez[1].x + bez[0].x) + t * (bez[3].x - 2 * bez[2].x + bez[1].x)),
    y: 6 * (mu * (bez[2].y - 2 * bez[1].y + bez[0].y) + t * (bez[3].y - 2 * bez[2].y + bez[1].y)),
  };
}

function fitCubic(pts, tHat1, tHat2, error, out, depth = 0) {
  const n = pts.length;
  if (n < 2) return;
  if (n === 2) {
    const d = dist(pts[0], pts[1]) / 3;
    out.push([pts[0], add(pts[0], mul(tHat1, d)), add(pts[1], mul(tHat2, d)), pts[1]]);
    return;
  }
  let u = chordLengthParameterize(pts);
  let bez = generateBezier(pts, u, tHat1, tHat2);
  let [maxErr, split] = computeMaxError(pts, bez, u);
  if (maxErr < error) { out.push(bez); return; }
  if (maxErr < error * 4 && depth < 8) {
    for (let i = 0; i < 4; i++) {
      u = reparameterize(pts, u, bez);
      bez = generateBezier(pts, u, tHat1, tHat2);
      const [e2, s2] = computeMaxError(pts, bez, u);
      maxErr = e2; split = s2;
      if (maxErr < error) { out.push(bez); return; }
    }
  }
  if (depth > 24) { out.push(bez); return; }
  if (split <= 0) split = 1;
  if (split >= n - 1) split = n - 2;
  const centerTangent = normalize(subtract(pts[split - 1], pts[split + 1]));
  fitCubic(pts.slice(0, split + 1), tHat1, centerTangent, error, out, depth + 1);
  fitCubic(pts.slice(split), mul(centerTangent, -1), tHat2, error, out, depth + 1);
}

// Fitting satu segmen (terbuka) dengan arah tangen dari ujung-ujungnya
export function fitCurve(points, error, tHat1 = null, tHat2 = null) {
  const pts = points;
  if (pts.length < 2) return [];
  const t1 = tHat1 || normalize(subtract(pts[1], pts[0]));
  const t2 = tHat2 || normalize(subtract(pts[pts.length - 2], pts[pts.length - 1]));
  const out = [];
  fitCubic(pts, t1, t2, error * error, out); // error dipakai sebagai dist^2 di computeMaxError
  return out;
}

// ---------------------------------------------------------------
// Deteksi titik sudut dari segmen kontur (loop tertutup) -> index sudut
export function detectContourCorners(points, opts = {}) {
  const info = detectCorners(points, opts);
  const corners = [];
  for (const c of info) if (c.type === 'sharp') corners.push(c.i);
  return { corners, info };
}

// ---------------------------------------------------------------
// Bangun node SVG dari deret segmen Bezier.
// node = { x, y, inX, inY, outX, outY, type }
export function buildNodesFromCurves(curves, closed = true, smoothAngle = 0.35) {
  const nodes = [];
  for (const bez of curves) {
    const p0 = bez[0], c0 = bez[1], c1 = bez[2], p1 = bez[3];
    if (nodes.length === 0) {
      nodes.push({ x: p0.x, y: p0.y, inX: p0.x, inY: p0.y, outX: c0.x, outY: c0.y, type: 'corner' });
    } else {
      // sinkronkan handle keluar dari node terakhir
      nodes[nodes.length - 1].outX = c0.x;
      nodes[nodes.length - 1].outY = c0.y;
    }
    nodes.push({ x: p1.x, y: p1.y, inX: c1.x, inY: c1.y, outX: p1.x, outY: p1.y, type: 'corner' });
  }
  if (closed && nodes.length > 1) {
    // node terakhir == node pertama jika kontur tertutup
    const last = nodes[nodes.length - 1], first = nodes[0];
    if (dist(last, first) < 1e-6) {
      first.inX = last.inX; first.inY = last.inY;
      nodes.pop();
    }
  }
  markNodeTypes(nodes, smoothAngle);
  return nodes;
}

// Tentukan tipe node (corner / smooth) berdasarkan kolinearitas handle
export function markNodeTypes(nodes, angleTol = 0.35, forceCorners = null) {
  const n = nodes.length;
  const cornerSet = forceCorners ? new Set(forceCorners.map(i => i % n)) : null;
  for (let i = 0; i < n; i++) {
    const nd = nodes[i];
    const ix = nd.x - nd.inX, iy = nd.y - nd.inY;
    const ox = nd.outX - nd.x, oy = nd.outY - nd.y;
    const li = Math.hypot(ix, iy), lo = Math.hypot(ox, oy);
    if (li < 1e-6 || lo < 1e-6) { nd.type = 'corner'; continue; }
    const cos = (ix * ox + iy * oy) / (li * lo);
    const ang = Math.acos(Math.max(-1, Math.min(1, cos)));
    nd.type = ang < angleTol ? 'smooth' : 'corner';
  }
  if (cornerSet) for (const i of cornerSet) nodes[i].type = 'corner';
}

// Haluskan node smooth: buat handle kolinear (tetap menjaga sudut tajam)
export function smoothHandles(nodes, strength = 0.5) {
  const n = nodes.length;
  if (n < 3) return;
  for (let i = 0; i < n; i++) {
    const nd = nodes[i];
    if (nd.type !== 'smooth') continue;
    // arah singgung rata-rata dari titik tetangga
    const prev = nodes[(i - 1 + n) % n], next = nodes[(i + 1) % n];
    let tx = next.x - prev.x, ty = next.y - prev.y;
    const tl = Math.hypot(tx, ty) || 1;
    tx /= tl; ty /= tl;
    const li = Math.hypot(nd.x - nd.inX, nd.y - nd.inY);
    const lo = Math.hypot(nd.outX - nd.x, nd.outY - nd.y);
    // proyeksikan handle ke arah singgung (jaga panjang, ubah arah)
    nd.inX = nd.x - tx * li;
    nd.inY = nd.y - ty * li;
    nd.outX = nd.x + tx * lo;
    nd.outY = nd.y + ty * lo;
  }
}
