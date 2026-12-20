#!/usr/bin/env node
/**
 * Download the Windows FFmpeg build that is packed into the Zyno .exe.
 * It is stored in vendor/ffmpeg-win/ffmpeg.exe (ignored by git) and copied
 * into the app's resources by electron-builder.
 *
 * Usage: node scripts/fetch-ffmpeg-win.mjs [--force]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'vendor', 'ffmpeg-win');
const DEST = path.join(OUT_DIR, 'ffmpeg.exe');
const URL = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-win32-x64.gz';

const force = process.argv.includes('--force');

function log(msg) {
  console.log(`[zyno] ${msg}`);
}

function looksLikeExe(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(2);
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    return head.toString('ascii') === 'MZ';
  } catch {
    return false;
  }
}

async function main() {
  if (!force && fs.existsSync(DEST) && looksLikeExe(DEST)) {
    log('Windows FFmpeg is already in vendor/ffmpeg-win/ffmpeg.exe.');
    return;
  }

  log('Downloading Windows FFmpeg (about 29 MB)…');
  const res = await fetch(URL, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
  const gz = Buffer.from(await res.arrayBuffer());

  log('Unpacking…');
  const exe = gunzipSync(gz);
  if (exe.length < 1024 || exe.subarray(0, 2).toString('ascii') !== 'MZ') {
    throw new Error('The downloaded file is not a Windows program.');
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmp = path.join(os.tmpdir(), `zyno-ffmpeg-win-${process.pid}.exe`);
  fs.writeFileSync(tmp, exe);
  fs.copyFileSync(tmp, DEST + '.tmp');
  fs.renameSync(DEST + '.tmp', DEST);
  fs.rmSync(tmp, { force: true });
  log(`Windows FFmpeg is ready (${(exe.length / 1048576).toFixed(1)} MB).`);
}

main().catch((err) => {
  console.error(`[zyno] Could not get the Windows FFmpeg build: ${err.message}`);
  process.exit(1);
});
