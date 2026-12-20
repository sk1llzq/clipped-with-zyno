#!/usr/bin/env node
/**
 * Zyno FFmpeg setup.
 *
 * Linux: installs a full FFmpeg build into vendor/ffmpeg/ffmpeg so screen
 * capture, PulseAudio/PipeWire desktop audio and hardware encoders work.
 * Windows and macOS use the bundled ffmpeg-static build.
 *
 * Usage: node scripts/setup-ffmpeg.mjs [--force] [--strict]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_DIR = path.join(ROOT, 'vendor', 'ffmpeg');
const DEST = path.join(VENDOR_DIR, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const DOWNLOAD_URL =
  'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz';

const force = process.argv.includes('--force');
const strict = process.argv.includes('--strict');

function log(msg) {
  console.log(`[zyno] ${msg}`);
}

function hasPulse(bin) {
  if (!bin || !fs.existsSync(bin)) return false;
  const res = spawnSync(bin, ['-hide_banner', '-devices'], { encoding: 'utf8', timeout: 8000 });
  return res.status === 0 && /^\s*DE?\s+pulse\b/m.test(res.stdout || '');
}

function findSystemFfmpeg() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'ffmpeg');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

function finish(code) {
  process.exit(strict ? code : 0);
}

async function download(url, file) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(file);
  let received = 0;
  let nextLog = 0.25;
  for await (const chunk of res.body) {
    received += chunk.length;
    if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
    if (total && received / total >= nextLog) {
      log(`Downloading FFmpeg… ${Math.round((received / total) * 100)}%`);
      nextLog += 0.25;
    }
  }
  await new Promise((resolve, reject) => {
    out.end(() => resolve());
    out.on('error', reject);
  });
  return received;
}

async function main() {
  if (process.platform !== 'linux') {
    log('Windows/macOS use the bundled FFmpeg. No extra setup is needed.');
    finish(0);
    return;
  }

  if (fs.existsSync(DEST) && !force) {
    if (hasPulse(DEST)) {
      log('Full FFmpeg with PulseAudio audio is already installed.');
      finish(0);
      return;
    }
    log('Installed vendor FFmpeg has no PulseAudio support. Replacing it.');
  }

  if (!force && !fs.existsSync(DEST)) {
    const system = findSystemFfmpeg();
    if (system && hasPulse(system)) {
      log(`Found a system FFmpeg with PulseAudio support at ${system}. Skipping download.`);
      finish(0);
      return;
    }
  }

  log('Zyno needs a full FFmpeg build on Linux for system audio and hardware encoding (about 65 MB download).');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zyno-ffmpeg-'));
  const archive = path.join(tmpDir, 'ffmpeg.tar.xz');
  try {
    await download(DOWNLOAD_URL, archive);
    log('Extracting…');
    const tar = spawnSync('tar', ['-xJf', archive, '-C', tmpDir], { encoding: 'utf8', timeout: 180000 });
    if (tar.error || tar.status !== 0) {
      throw new Error('Could not extract the archive (is "tar" with xz support installed?).');
    }
    let extracted = null;
    for (const entry of fs.readdirSync(tmpDir)) {
      const candidate = path.join(tmpDir, entry, 'bin', 'ffmpeg');
      if (fs.existsSync(candidate)) {
        extracted = candidate;
        break;
      }
    }
    if (!extracted) throw new Error('The downloaded archive did not contain an ffmpeg binary.');

    fs.mkdirSync(VENDOR_DIR, { recursive: true });
    const tmpDest = DEST + '.tmp';
    fs.copyFileSync(extracted, tmpDest);
    fs.chmodSync(tmpDest, 0o755);
    if (!hasPulse(tmpDest)) throw new Error('The downloaded FFmpeg build has no PulseAudio support.');
    fs.renameSync(tmpDest, DEST);
    log('FFmpeg installed. Screen capture, system audio, mic and hardware encoders are ready.');
    finish(0);
  } catch (err) {
    log(`Automatic FFmpeg setup did not finish: ${err.message}`);
    log('You can retry later with: npm run setup:ffmpeg');
    log('Or install your system FFmpeg (with PulseAudio) and make sure it is on PATH.');
    finish(1);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main();
