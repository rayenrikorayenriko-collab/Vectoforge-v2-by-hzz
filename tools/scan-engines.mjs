#!/usr/bin/env node
/*
 * Studio Trace — engine manifest generator
 * -------------------------------------------------------------------------
 * Scans engine/<Folder>/js/*.js (the engine folder name is auto-detected, so
 * "engine" or "Engine" both work) and writes engine/engines.json.
 *
 * You never edit the manifest by hand: drop a folder in the engine folder and
 * run
 *
 *     node tools/scan-engines.mjs
 *
 * (the bundled GitHub Action runs it automatically on every push, so you don't
 * even have to run it yourself).
 * -------------------------------------------------------------------------
 */
import { readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Locate the engine folder at the repo root, whatever its letter casing. */
function findEngineDir() {
  const entries = readdirSync(root).filter((n) => {
    try { return statSync(join(root, n)).isDirectory(); } catch (_) { return false; }
  });
  const direct = entries.find((n) => norm(n) === 'engine');
  if (direct) return join(root, direct);
  return null;
}

const engineRoot = findEngineDir();
if (!engineRoot) {
  console.error('No engine folder found at the repo root (expected "engine" or "Engine").');
  process.exit(1);
}
const engineDir = engineRoot;
const engineDirName = engineDir.slice(root.length + 1);


/** Pick the engine entry file inside one engine folder (relative to the engine dir). */
function pickEngineFile(folder) {
  const jsDir = join(engineDir, folder, 'js');
  const topDir = join(engineDir, folder);
  const dir = existsSync(jsDir) ? jsDir : (existsSync(topDir) ? topDir : null);
  if (!dir) return null;
  const files = readdirSync(dir).filter((f) => /\.js$/i.test(f) && statSync(join(dir, f)).isFile());
  if (!files.length) return null;
  const preferred = files.find((f) => norm(f.replace(/\.js$/i, '')) === norm(folder));
  const index = files.find((f) => /^index\.js$/i.test(f));
  const chosen = preferred || index || (files.length === 1 ? files[0] : null);
  if (!chosen) return null;
  const sub = dir === jsDir ? 'js/' : '';
  return `${folder}/${sub}${chosen}`;
}

const engines = [];
for (const name of readdirSync(engineDir)) {
  if (name === 'js' || name === 'shared' || name.startsWith('.')) continue;
  const full = join(engineDir, name);
  if (!statSync(full).isDirectory()) continue;
  const file = pickEngineFile(name);
  if (!file) continue;
  const metadata = {
    HzzTrace: { name: 'HzzTrace', version: '1.0.0', description: 'Adaptive color-segmentation tracer with marching-squares contours, cubic Bézier fitting, shape/corner preservation, subpixel refinement and gradient detection.', capabilities: ['solid-color','linear-gradient','radial-gradient','multi-color','transparency','text','holes','corners'], defaults: { colors: 12, detail: 0.9, curveError: 1.4, cornerAngle: 62, alphaThreshold: 16, minArea: 6, maxDim: 1400, gradients: true, smooth: true } },
    RAYENRIKO: { name: 'RAYENRIKO', version: '1.0.0', description: 'Precision tracing with gradient analysis, micro-detail preservation and subpixel vector contours.', capabilities: ['color','gradient-analysis','micro-detail','subpixel','corner-preservation'], defaults: { colorCount: 48, detail: 0.9, minRegionArea: 1, detectGradients: true } },
    ClaudeTrace: { name: 'Claude Trace', version: '1.0.0', description: 'Precision SVG tracing with adaptive Bézier curves and image similarity checking.', capabilities: ['multi-color','gradients','sharp-corners','quality-check','micro-detail'], defaults: { cornerAngle: 34, tolerance: 0.6, lineTolerance: 0.45, detail: 0.35, colorStep: 7, bgTolerance: 4, minArea: 1.5, maxStops: 16 } },
    GeminiEngine: { name: 'Gemini Engine', version: '1.0.0', description: 'Micro-detail vector tracing with sharp-corner handling and multi-stop gradients.', capabilities: ['multi-color','linear-gradient','micro-detail','thin-strokes','corner-preservation','background-detection'], defaults: { cornerAngleThresholdDeg: 128, curveFitTolerance: 1.15, minComponentAreaPx: 4, thinLineMaxWidthPx: 8, backgroundDominanceRatio: 0.34, backgroundColorTol: 14, gradientVarianceThreshold: 420, maxGradientStops: 6, holeMinAreaPx: 6, targetSoftParts: 40, hardMaxParts: 220, strokeModeThreshold: 0.58, enableQualityLoop: true, svgPrecision: 2 } },
    RulsEngine: { name: 'Ruls Engine', version: '1.0.0', description: 'Ultra-precise vector tracing with detail preservation, gradients and geometry checks.', capabilities: ['multi-color','gradients','micro-detail','sharp-corners','quality-check','transparency'], defaults: { detail: 'high', minRegionArea: 1.5, simplifyTolerance: 0.6, curveError: 0.7, cornerAngle: 34, gradients: true, gradientStops: 6, bgTolerance: 18, holeMinArea: 1, alphaThreshold: 16 } },
  };
  engines.push({ id: name, name, file, ...(metadata[name] || {}) });
}
engines.sort((a, b) => a.name.localeCompare(b.name));

const manifest = {
  schema: 'studio-trace-engines/1',
  generated: new Date().toISOString(),
  engines,
};
writeFileSync(join(engineDir, 'engines.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`${engineDirName}/engines.json → ${engines.length} engine(s): ${engines.map((e) => e.name).join(', ') || '(none)'}`);
