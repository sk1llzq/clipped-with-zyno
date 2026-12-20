'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.mov', '.webm']);

function clipId(filePath) {
  return crypto.createHash('sha1').update(path.resolve(filePath)).digest('hex').slice(0, 16);
}

function isZynoClipName(name) {
  return /^Zyno[ _-]/i.test(name) && VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase());
}

/** "Zyno 2026-12-20 17.45.12.mp4" */
function formatFileTimestamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}.${p(date.getMinutes())}.${p(date.getSeconds())}`;
}

async function uniqueClipPath(dir, date = new Date()) {
  const base = `Zyno ${formatFileTimestamp(date)}`;
  let candidate = path.join(dir, `${base}.mp4`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${n}).mp4`);
    n += 1;
  }
  return candidate;
}

function parseMediaInfo(text) {
  const info = { duration: null, width: null, height: null, hasAudio: false, videoCodec: null, audioCodec: null };
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (dur) info.duration = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);
  const v = /Stream #\d+:\d+[^\n]*Video:\s*([^\n]+)/.exec(text);
  if (v) {
    const line = v[1];
    info.videoCodec = line.split(/[\s,(]/)[0] || null;
    const size = /,\s*(\d{2,5})x(\d{2,5})/.exec(line);
    if (size) {
      info.width = Number(size[1]);
      info.height = Number(size[2]);
    }
  }
  const a = /Stream #\d+:\d+[^\n]*Audio:\s*([^\n]+)/.exec(text);
  if (a) {
    info.hasAudio = true;
    info.audioCodec = a[1].split(/[\s,(]/)[0] || null;
  }
  return info;
}

function runCapture(bin, args, timeout = 30000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: String(err.message || err), code: -1 });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve({ ok: false, stdout, stderr: stderr + '\nTimed out', code: -1 });
      }
    }, timeout);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: String(err.message || err), code: -1 });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr, code });
    });
  });
}

/** Run a short FFmpeg job and collect binary stdout (for example one JPEG frame). */
function runCaptureBuffer(bin, args, timeout = 8000, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, stdout: Buffer.alloc(0), stderr: String(err.message || err), code: -1 });
      return;
    }
    const chunks = [];
    let size = 0;
    let stderr = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish({ ok: false, stdout: Buffer.concat(chunks), stderr: stderr + '\nTimed out', code: -1 });
    }, timeout);
    child.stdout.on('data', (d) => {
      if (size >= maxBytes) return;
      const room = maxBytes - size;
      const part = d.length > room ? d.subarray(0, room) : d;
      chunks.push(part);
      size += part.length;
    });
    child.stderr.on('data', (d) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', (err) => {
      finish({ ok: false, stdout: Buffer.concat(chunks), stderr: String(err.message || err), code: -1 });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0 && size > 0, stdout: Buffer.concat(chunks), stderr, code });
    });
  });
}

/** Read duration/resolution/codecs without ffprobe (uses ffmpeg's info banner). */
async function probeMedia(ffmpegPath, file) {
  const res = await runCapture(ffmpegPath, ['-hide_banner', '-i', file], 15000);
  return parseMediaInfo(res.stderr + '\n' + res.stdout);
}

// Media info never changes for a file of the same size and time, so keep it
// between scans. A folder with 100 clips then scans without 100 FFmpeg calls.
const probeCache = new Map();

async function probeMediaCached(ffmpegPath, file, stat) {
  const key = `${file}|${stat.size}|${Math.round(stat.mtimeMs)}`;
  const hit = probeCache.get(key);
  if (hit) return hit;
  const info = await probeMedia(ffmpegPath, file);
  if (probeCache.size >= 500) probeCache.clear();
  probeCache.set(key, info);
  return info;
}

async function createThumbnail(ffmpegPath, videoPath, thumbPath, atSeconds = 0.4) {
  try {
    await fsp.mkdir(path.dirname(thumbPath), { recursive: true });
    const res = await runCapture(
      ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', String(atSeconds), '-i', videoPath,
        '-frames:v', '1', '-vf', 'scale=640:-2:flags=lanczos', '-q:v', '4', thumbPath,
      ],
      20000
    );
    if (res.ok && fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) return true;
    // Very short clip: retry at 0.
    if (atSeconds > 0) return createThumbnail(ffmpegPath, videoPath, thumbPath, 0);
    return false;
  } catch {
    return false;
  }
}

function thumbPathFor(thumbDir, id) {
  return path.join(thumbDir, `${id}.jpg`);
}

async function statSafe(file) {
  try {
    return await fsp.stat(file);
  } catch {
    return null;
  }
}

/**
 * Scan the clips folder for Zyno clips and return metadata sorted newest first.
 * Thumbnails are generated lazily into thumbDir.
 */
async function scanClips({ ffmpegPath, storageDir, thumbDir }) {
  let entries;
  try {
    entries = await fsp.readdir(storageDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = entries.filter((e) => e.isFile() && isZynoClipName(e.name)).map((e) => path.join(storageDir, e.name));
  const clips = [];
  const queue = [...files];
  const concurrency = 3;

  async function worker() {
    while (queue.length) {
      const file = queue.shift();
      const st = await statSafe(file);
      if (!st) continue;
      const id = clipId(file);
      const thumbPath = thumbPathFor(thumbDir, id);
      const thumbStat = await statSafe(thumbPath);
      if (!thumbStat || thumbStat.mtimeMs < st.mtimeMs) {
        await createThumbnail(ffmpegPath, file, thumbPath);
      }
      const info = await probeMediaCached(ffmpegPath, file, st);
      const hasThumb = !!(await statSafe(thumbPath));
      clips.push({
        id,
        name: path.basename(file),
        path: file,
        thumbPath: hasThumb ? thumbPath : null,
        size: st.size,
        duration: info.duration,
        width: info.width,
        height: info.height,
        hasAudio: info.hasAudio,
        createdAt: Math.round(st.mtimeMs),
        savedAt: Math.round(st.mtimeMs),
      });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  clips.sort((a, b) => b.createdAt - a.createdAt);
  return clips;
}

/** Delete a clip file and its thumbnail. */
async function removeClipFiles(clip, thumbDir) {
  const errors = [];
  try {
    await fsp.unlink(clip.path);
  } catch (err) {
    if (err.code !== 'ENOENT') errors.push(err.message);
  }
  if (clip.thumbPath) {
    try {
      await fsp.unlink(clip.thumbPath);
    } catch {
      // ignore missing thumbnail
    }
  } else {
    try {
      await fsp.unlink(thumbPathFor(thumbDir, clip.id));
    } catch {
      // ignore
    }
  }
  if (errors.length) throw new Error(errors[0]);
}

module.exports = {
  VIDEO_EXTENSIONS,
  clipId,
  isZynoClipName,
  formatFileTimestamp,
  uniqueClipPath,
  parseMediaInfo,
  probeMedia,
  createThumbnail,
  thumbPathFor,
  scanClips,
  removeClipFiles,
  runCapture,
  runCaptureBuffer,
};
