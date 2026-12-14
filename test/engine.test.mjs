// Uji mandiri engine vektorisasi (tanpa DOM). Jalankan: node test/engine.test.mjs
import { traceImage } from '../js/trace.js';

function makeImage(w, h, draw) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b, a] = draw(x, y);
    const o = (y * w + x) * 4;
    data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
  }
  return { width: w, height: h, data };
}

function countSubpaths(d) { return (d.match(/M/g) || []).length; }

async function main() {
  const W = 240, H = 240;
  // Latar putih + lingkaran merah dengan lubang (donut) + kotak biru
  const img = makeImage(W, H, (x, y) => {
    const dx = x - 120, dy = y - 120;
    const dist = Math.hypot(dx, dy);
    if (dist < 24) return [255, 255, 255, 255];       // lubang putih
    if (dist < 72) return [220, 30, 40, 255];         // donut merah
    if (x > 30 && x < 90 && y > 30 && y < 90) return [30, 90, 220, 255]; // kotak biru
    return [245, 245, 245, 255];                      // latar
  });

  const settings = {
    numColors: 16, shapeMode: 'cutout', imageType: 'logo', detail: 'high',
    engine: 'hybrid', colorLimit: 'auto', advanced: {},
  };

  const t0 = Date.now();
  const res = await traceImage(img, settings, (p, l) => process.stdout.write(`\r  ${(p * 100).toFixed(0)}% ${l}          `));
  process.stdout.write('\r');
  console.log('Selesai dalam', Date.now() - t0, 'ms');
  console.log('Layer:', res.layers.length, '| Path:', res.stats.paths, '| Node:', res.stats.nodes);

  let ok = true;
  for (const layer of res.layers) {
    const subs = countSubpaths(layer.d);
    const closed = (layer.d.match(/Z/g) || []).length === subs;
    console.log(`  ${layer.name}  subpaths=${subs} nodes=${layer.subpaths.reduce((a, s) => a + s.nodes.length, 0)} closed=${closed}`);
    if (!closed) { ok = false; console.error('    ! path tidak tertutup'); }
  }

  // Sanity: harus ada minimal 3 warna terdeteksi
  if (res.layers.length < 3) { ok = false; console.error('! jumlah warna terlalu sedikit'); }
  // Sanity: node tidak boleh berlebihan (anti "ratusan titik")
  if (res.stats.nodes > 400) { ok = false; console.error('! node berlebihan:', res.stats.nodes); }

  // Uji cek titik menumpuk
  for (const layer of res.layers) {
    for (const sp of layer.subpaths) {
      for (let i = 1; i < sp.nodes.length; i++) {
        const d = Math.hypot(sp.nodes[i].x - sp.nodes[i - 1].x, sp.nodes[i].y - sp.nodes[i - 1].y);
        if (d < 0.4) { ok = false; console.error('! titik menumpuk pada', layer.name, d.toFixed(3)); }
      }
    }
  }

  console.log(ok ? '\nOK - semua pemeriksaan lolos' : '\nGAGAL');
  process.exit(ok ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
