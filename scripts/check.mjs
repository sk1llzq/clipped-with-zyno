#!/usr/bin/env node
/**
 * Fast static checks: JS syntax, design rule (no gradients) and required files.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  'electron/main.js',
  'electron/preload.js',
  'electron/ffmpeg.js',
  'electron/capture.js',
  'electron/clips.js',
  'electron/settings.js',
  'electron/sources.js',
  'src/app.js',
  'src/demo.js',
  'src/format.js',
  'src/icons.js',
  'scripts/dev-server.mjs',
  'scripts/check.mjs',
  'scripts/setup-ffmpeg.mjs',
  'scripts/fetch-ffmpeg-win.mjs',
  'scripts/make-icons.mjs',
  'scripts/make-demo-assets.mjs',
  'test/unit.test.js',
  'test/capture.test.js',
];

let failed = 0;

for (const rel of files) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    console.error(`missing: ${rel}`);
    failed += 1;
    continue;
  }
  const res = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.error(`syntax error in ${rel}:\n${res.stderr || res.stdout}`);
    failed += 1;
  }
}

// Design rule: flat interface, no gradients anywhere in the UI.
const uiFiles = ['src/styles.css', 'src/index.html', 'src/app.js', 'src/icons.js', 'src/demo.js'];
for (const rel of uiFiles) {
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  if (/gradient\s*\(/i.test(text) || /<linearGradient|<radialGradient/i.test(text)) {
    console.error(`gradient found in ${rel} (the interface must stay flat)`);
    failed += 1;
  }
}

// Every asset referenced by the renderer must exist.
const required = [
  'src/fonts/space-grotesk.woff2',
  'src/fonts/jetbrains-mono.woff2',
  'src/demo/clip-1.mp4',
  'src/demo/clip-2.mp4',
  'src/demo/clip-3.mp4',
  'src/demo/thumb-clip-1.jpg',
  'src/demo/thumb-clip-2.jpg',
  'src/demo/thumb-clip-3.jpg',
  'assets/icon.png',
  'assets/tray.png',
];
for (const rel of required) {
  if (!fs.existsSync(path.join(ROOT, rel))) {
    console.error(`missing asset: ${rel}`);
    failed += 1;
  }
}

// Every element id the page script looks up must exist in the HTML shell.
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const appText = fs.readFileSync(path.join(ROOT, 'src/app.js'), 'utf8');
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const wantedIds = new Set([...appText.matchAll(/\$\('#([A-Za-z0-9_-]+)/g)].map((m) => m[1]));
const missingIds = [...wantedIds].filter((id) => !htmlIds.has(id));
if (missingIds.length) {
  console.error(`ids used by src/app.js but missing in src/index.html: ${missingIds.join(', ')}`);
  failed += 1;
}

if (failed) {
  console.error(`\ncheck failed: ${failed} problem(s)`);
  process.exit(1);
}
console.log(`check passed: ${files.length} files, ${wantedIds.size} page ids present, flat design rule OK, assets present.`);

