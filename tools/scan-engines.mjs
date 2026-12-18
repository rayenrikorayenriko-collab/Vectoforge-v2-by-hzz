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
  if (name === 'js' || name.startsWith('.')) continue;
  const full = join(engineDir, name);
  if (!statSync(full).isDirectory()) continue;
  const file = pickEngineFile(name);
  if (!file) continue;
  engines.push({ id: name, name, file });
}
engines.sort((a, b) => a.name.localeCompare(b.name));

const manifest = {
  schema: 'studio-trace-engines/1',
  generated: new Date().toISOString(),
  engines,
};
writeFileSync(join(engineDir, 'engines.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`${engineDirName}/engines.json → ${engines.length} engine(s): ${engines.map((e) => e.name).join(', ') || '(none)'}`);
