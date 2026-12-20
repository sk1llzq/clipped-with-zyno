#!/usr/bin/env node
/**
 * Builds the browser-demo thumbnails and tiny sample clips from the flat SVG
 * scenes in scripts/demo-scenes. Requires FFmpeg (uses vendor or ffmpeg-static).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'src', 'demo');
const SCENES = path.join(ROOT, 'scripts', 'demo-scenes');

function ffmpegPath() {
  const vendor = path.join(ROOT, 'vendor', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (fs.existsSync(vendor)) return vendor;
  return require('ffmpeg-static');
}

const FF = ffmpegPath();

const CLIPS = [
  { id: 'clip-1', scene: 'rooftop.svg', seconds: 8 },
  { id: 'clip-2', scene: 'racer.svg', seconds: 10 },
  { id: 'clip-3', scene: 'arena.svg', seconds: 6 },
];

function run(args) {
  const res = spawnSync(FF, args, { encoding: 'utf8', timeout: 120000 });
  if (res.status !== 0) {
    console.error(res.stderr);
    throw new Error(`ffmpeg failed (${res.status})`);
  }
}

fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zyno-demo-'));

try {
  for (const clip of CLIPS) {
    const svg = path.join(SCENES, clip.scene);
    const png = path.join(tmp, `${clip.id}.png`);
    run(['-hide_banner', '-loglevel', 'error', '-y', '-i', svg, '-frames:v', '1', '-vf', 'scale=1280:720', png]);

    const thumb = path.join(OUT, `thumb-${clip.id}.jpg`);
    run(['-hide_banner', '-loglevel', 'error', '-y', '-i', png, '-frames:v', '1', '-vf', 'scale=640:360:flags=lanczos', '-q:v', '4', thumb]);

    const video = path.join(OUT, `${clip.id}.mp4`);
    const frames = clip.seconds * 30;
    const zoom = `zoompan=z='min(zoom+0.00028,1.075)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1280x720:fps=30,format=yuv420p`;
    run([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-loop', '1', '-framerate', '30', '-i', png,
      '-frames:v', String(frames),
      '-vf', zoom,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-movflags', '+faststart', '-an',
      video,
    ]);
    const size = fs.statSync(video).size;
    console.log(`${clip.id}: ${clip.seconds}s, ${(size / 1024).toFixed(0)} KB video`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
