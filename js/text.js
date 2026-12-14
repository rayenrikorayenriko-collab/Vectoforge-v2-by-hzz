// VectorForge - Precision Text to SVG (teks -> outline path vektor)
// Metode: render teks beresolusi tinggi lalu di-trace menjadi outline path asli (bukan teks raster).
// Mendukung pemisahan per-karakter agar tiap huruf dapat diedit sebagai path terpisah.

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  return c;
}

// Susun teks menjadi baris + posisi tiap karakter
function layoutText(opts) {
  const {
    text = 'Text', fontSize = 96, fontFamily = 'Inter, Arial, sans-serif',
    fontWeight = 400, letterSpacing = 0, lineHeight = 1.2, align = 'left',
  } = opts;
  const lines = String(text).split('\n');
  const measure = makeCanvas(10, 10).getContext('2d');
  measure.font = `${fontWeight} ${fontSize}px ${fontFamily}`;

  const lineData = lines.map(line => {
    const chars = [];
    let x = 0;
    for (const ch of line) {
      const w = measure.measureText(ch).width;
      chars.push({ ch, x, w });
      x += w + letterSpacing;
    }
    const width = Math.max(0, x - letterSpacing);
    return { chars, width };
  });

  const maxW = Math.max(...lineData.map(l => l.width), 1);
  const lineH = fontSize * lineHeight;
  const totalH = lineH * lines.length;
  const pad = Math.ceil(fontSize * 0.35) + 8;

  return { lineData, maxW, lineH, totalH, pad, fontSize, fontWeight, fontFamily, align, lineHeight };
}

// Render teks ke ImageData (putih pada transparan, siap di-trace)
export function renderTextImage(opts) {
  const L = layoutText(opts);
  const ss = Math.max(1, Math.min(4, opts.supersample || 2)); // supersample
  const blur = opts.blur != null ? opts.blur : 0;             // untuk mode raster tracing

  const width = Math.ceil(L.maxW + L.pad * 2);
  const height = Math.ceil(L.totalH + L.pad * 2);

  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `${L.fontWeight} ${L.fontSize}px ${L.fontFamily}`;
  if (blur > 0) ctx.filter = `blur(${blur}px)`;

  L.lineData.forEach((line, li) => {
    const lineY = L.pad + li * L.lineH + L.fontSize * 0.8;
    let startX = L.pad;
    if (L.align === 'center') startX = (width - line.width) / 2;
    else if (L.align === 'right') startX = width - L.pad - line.width;
    for (const c of line.chars) {
      ctx.fillText(c.ch, startX + c.x, lineY);
      if (opts.stroke) ctx.strokeText(c.ch, startX + c.x, lineY);
    }
  });

  const img = ctx.getImageData(0, 0, width, height);
  // Binarisasi alpha (keluaran putih solid) untuk outline tajam
  const data = img.data;
  const th = opts.alphaThreshold != null ? opts.alphaThreshold : 128;
  for (let i = 0; i < data.length; i += 4) {
    const on = data[i + 3] >= th;
    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
    data[i + 3] = on ? 255 : 0;
  }
  return { width, height, data, letterSpacing: opts.letterSpacing || 0, layout: L };
}

// Render satu karakter (untuk pemisahan per-huruf)
export function renderCharImage(ch, opts) {
  const {
    fontSize = 96, fontFamily = 'Inter, Arial, sans-serif',
    fontWeight = 400, letterSpacing = 0, stroke = false,
  } = opts;
  const measure = makeCanvas(10, 10).getContext('2d');
  measure.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
  const w = Math.max(2, measure.measureText(ch).width);
  const pad = Math.ceil(fontSize * 0.3) + 6;
  const width = Math.ceil(w + pad * 2);
  const height = Math.ceil(fontSize * 1.6 + pad);
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
  ctx.textBaseline = 'top';
  ctx.fillText(ch, pad, pad * 0.6);
  if (stroke) ctx.strokeText(ch, pad, pad * 0.6);
  const img = ctx.getImageData(0, 0, width, height);
  const data = img.data;
  const th = opts.alphaThreshold != null ? opts.alphaThreshold : 128;
  for (let i = 0; i < data.length; i += 4) {
    const on = data[i + 3] >= th;
    data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
    data[i + 3] = on ? 255 : 0;
  }
  return { width, height, data };
}

export { layoutText };
