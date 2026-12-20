'use strict';

/**
 * Zyno replay-buffer engine.
 *
 * FFmpeg records the screen + mixed audio continuously into 1-second MPEG-TS
 * segments. A clip save concatenates the last N seconds into a ready-to-share
 * MP4 without re-encoding, so quality stays untouched and saving is fast.
 *
 * Plain Node only (no Electron imports) so it can be integration-tested.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  buildCaptureArgs,
  planCaptureAttempts,
  resolveEncoder,
  encoderLabel,
  pickDevice,
  listDevices,
  getCapabilities,
  formatFfmpegError,
} = require('./ffmpeg');
const {
  uniqueClipPath,
  probeMedia,
  createThumbnail,
  thumbPathFor,
  clipId,
  runCapture,
  runCaptureBuffer,
} = require('./clips');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parse an FFmpeg HLS-style segment list (m3u8) into [{name, duration}]. */
function parseM3u8(text) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const value = parseFloat(line.slice('#EXTINF:'.length));
      pending = Number.isFinite(value) ? value : 0;
    } else if (!line.startsWith('#')) {
      if (pending !== null) {
        segments.push({ name: path.basename(line), duration: pending });
        pending = null;
      }
    }
  }
  return segments;
}

/**
 * Pick segments from the end until they cover `seconds` of footage.
 * Segments always start on a keyframe, so cutting on a boundary keeps the
 * clip clean and lets us copy the streams without re-encoding.
 */
function selectTrailingSegments(segments, seconds) {
  const target = Math.max(0.5, Number(seconds) || 1);
  const picked = [];
  let total = 0;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    picked.unshift(segments[i]);
    total += Math.max(0, Number(segments[i].duration) || 0);
    if (total >= target - 0.15) break;
  }
  return { segments: picked, total };
}

function formatConcatPath(filePath) {
  return filePath.replace(/'/g, "'\\''");
}

class CaptureEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.ffmpegPath
   * @param {() => object} opts.getSettings
   * @param {string} opts.bufferDir
   * @param {string} opts.thumbDir
   * @param {string} [opts.platform]
   * @param {object|(() => object)} [opts.display]  {width,height,display,screenIndex}
   * @param {() => Promise<object>} [opts.getDevices]
   * @param {object} [opts.testSource]  {video, mic, system} lavfi sources for tests
   * @param {number} [opts.listSize]  override the playlist size (tests only)
   */
  constructor(opts) {
    super();
    this.ffmpegPath = opts.ffmpegPath;
    this.getSettings = opts.getSettings;
    this.bufferDir = opts.bufferDir;
    this.thumbDir = opts.thumbDir;
    this.platform = opts.platform || process.platform;
    this.display = opts.display || null;
    this.testSource = opts.testSource || null;
    this.listSizeOverride = opts.listSize || null;
    this.caps = getCapabilities(this.ffmpegPath);
    this.getDevicesFn =
      opts.getDevices ||
      (async () => listDevices(this.ffmpegPath, this.platform, this.caps));

    this.state = 'idle';
    this.error = null;
    this.warnings = [];
    this.startedAt = null;
    this.saving = false;
    this._encoder = null;
    this._proc = null;
    this._probe = null; // FFmpeg child that is still proving it can capture
    this._method = null;
    this._stderr = '';
    this._stopping = false;
    this._cleanupTimer = null;
    this._queue = Promise.resolve();
    this._listPath = path.join(this.bufferDir, 'segments.m3u8');
  }

  getStatus() {
    return {
      state: this.state,
      saving: this.saving,
      startedAt: this.startedAt,
      error: this.error,
      warnings: [...this.warnings],
      encoder: this._encoder ? this._encoder.encoder : null,
      encoderLabel: this._encoder ? this._encoder.label : null,
      method: this._method || null,
    };
  }

  isActive() {
    return this.state === 'buffering' || this.state === 'starting';
  }

  _setState(state, patch = {}) {
    if (state) this.state = state;
    Object.assign(this, patch);
    this.emit('status', this.getStatus());
  }

  _enqueue(fn) {
    const next = this._queue.then(fn);
    this._queue = next.catch(() => {});
    return next;
  }

  start() {
    return this._enqueue(() => this._start());
  }

  stop() {
    return this._enqueue(() => this._stop());
  }

  saveClip(options = {}) {
    return this._enqueue(() => this._save(options));
  }

  /** Synchronous hard stop, used when the app quits. Removes the temp buffer. */
  killNow() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    const child = this._proc || this._probe;
    this._proc = null;
    this._probe = null;
    this._method = null;
    this._stopping = true;
    if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (this.bufferDir) {
      try {
        fs.rmSync(this.bufferDir, { recursive: true, force: true });
      } catch {
        // The next start clears the buffer folder again if a file was still locked.
      }
    }
  }

  _resolveDisplay() {
    let d = this.display;
    if (typeof d === 'function') {
      try {
        d = d();
      } catch {
        d = null;
      }
    }
    if (!d) return null;
    return { ...d, display: d.display || process.env.DISPLAY };
  }

  async _start() {
    if (this._proc && (this.state === 'buffering' || this.state === 'starting')) {
      return this.getStatus();
    }
    if (!this.caps.ok) {
      const msg = `FFmpeg is not working: ${this.caps.error || 'binary not found'}`;
      this._setState('error', { error: msg, warnings: [], startedAt: null });
      throw new Error(msg);
    }

    this._setState('starting', { error: null, warnings: [], startedAt: null });
    this._stopping = false;
    this._stderr = '';

    try {
      await fsp.rm(this.bufferDir, { recursive: true, force: true });
      await fsp.mkdir(this.bufferDir, { recursive: true });
    } catch (err) {
      const msg = `Could not prepare the buffer folder: ${err.message}`;
      this._setState('error', { error: msg });
      throw new Error(msg);
    }

    const settings = this.getSettings();
    const warnings = [];
    let resolvedDevices = { mic: null, system: null };

    try {
      if (this.testSource) {
        resolvedDevices = {
          mic: this.testSource.mic ? 'test-mic' : null,
          system: this.testSource.system ? 'test-system' : null,
        };
      } else {
        let devices = { microphones: [], systemAudio: [] };
        try {
          devices = (await this.getDevicesFn()) || devices;
        } catch (err) {
          warnings.push(`Could not list audio devices: ${err.message}`);
        }

        if (settings.mic.enabled) {
          resolvedDevices.mic = pickDevice('mic', settings.mic.device, devices);
          if (!resolvedDevices.mic) {
            warnings.push('No microphone was found. Mic audio is off for this session.');
          }
        }
        if (settings.systemAudio.enabled) {
          resolvedDevices.system = pickDevice('system', settings.systemAudio.device, devices);
          if (!resolvedDevices.system) {
            warnings.push(this._systemAudioWarning(devices));
          }
        }
        if (resolvedDevices.mic && resolvedDevices.mic === resolvedDevices.system) {
          resolvedDevices.system = null;
          warnings.push('The microphone and system audio use the same device. System audio is off for this session.');
        }
      }
    } catch (err) {
      warnings.push(`Audio setup problem: ${err.message}`);
    }

    // Encoder selection (falls back to CPU x264 with a visible warning).
    let encoderInfo = { encoder: 'x264', label: encoderLabel('x264'), fellBack: false, requested: settings.encoder };
    try {
      encoderInfo = await resolveEncoder(this.ffmpegPath, settings.encoder);
    } catch {
      // keep x264 fallback
    }
    this._encoder = encoderInfo;
    if (encoderInfo.fellBack) {
      warnings.push(`${encoderLabel(encoderInfo.requested)} is not available on this PC. Using CPU x264 instead.`);
    }

    const capture = settings.capture || {};
    const captureMode = capture.mode === 'window' ? 'window' : 'screen';
    const display = this._resolveDisplay();
    const attempts = this.testSource
      ? [{ method: 'test', encoder: encoderInfo.encoder, encoderFallback: false, methodFallback: false }]
      : planCaptureAttempts({
          platform: this.platform,
          mode: captureMode,
          displayPrimary: !display || display.primary !== false,
          hasDdagrab: !!this.caps.hasDdagrab,
          encoder: encoderInfo.encoder,
        });

    let started = null;
    let lastError = '';
    for (const attempt of attempts) {
      if (this._stopping) break;
      let built;
      try {
        built = buildCaptureArgs({
          settings,
          platform: this.platform,
          display,
          resolvedEncoder: attempt.encoder,
          resolvedDevices,
          testSource: this.testSource,
          bufferDir: this.bufferDir,
          method: attempt.method,
          listSizeOverride: this.listSizeOverride,
        });
      } catch (err) {
        const msg = err.message || 'Could not build the capture command.';
        this._setState('error', { error: msg, warnings, startedAt: null });
        throw new Error(msg);
      }

      // Each attempt starts with an empty buffer folder so old segments never mix in.
      try {
        await fsp.rm(this.bufferDir, { recursive: true, force: true });
        await fsp.mkdir(this.bufferDir, { recursive: true });
      } catch (err) {
        const msg = `Could not prepare the buffer folder: ${err.message}`;
        this._setState('error', { error: msg, warnings, startedAt: null });
        throw new Error(msg);
      }

      this._stderr = '';
      this._listPath = built.listPath;

      let child;
      try {
        child = spawn(this.ffmpegPath, built.args, {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        const msg = `FFmpeg could not start: ${err.message}`;
        this._setState('error', { error: msg, warnings, startedAt: null });
        throw new Error(msg);
      }
      // Track the probing child so killNow() can stop it while it is starting.
      this._probe = child;
      this._collectStderr(child);

      // Wait until FFmpeg fails or the first segment shows up in the playlist.
      const early = await this._waitStartup(child, built.listPath);
      this._probe = null;
      if (this._stopping) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        break;
      }
      if (!early.exited) {
        started = { child, built, attempt };
        break;
      }

      lastError = formatFfmpegError(this._stderr);
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }

    if (this._stopping) {
      // The app is closing: do not report an error for a capture we stopped.
      this._method = null;
      this._probe = null;
      throw new Error('Capture was stopped.');
    }

    if (!started) {
      const msg = lastError || 'FFmpeg stopped during startup.';
      this._method = null;
      if (this.state !== 'error') this._setState('error', { error: msg, warnings, startedAt: null });
      throw new Error(msg);
    }

    const { child, built, attempt } = started;
    this._proc = child;
    this._method = built.method;
    this._attach(child);

    if (attempt.encoderFallback) {
      this._encoder = { encoder: 'x264', label: encoderLabel('x264'), fellBack: false, requested: settings.encoder };
      warnings.push(`${encoderLabel(encoderInfo.encoder)} could not start on this PC. Using CPU x264 instead.`);
    }
    if (attempt.methodFallback) {
      warnings.push(
        'Fast screen capture (Desktop Duplication) is not available here, so Zyno uses the older GDI capture. If clips look choppy, try 30 FPS or the 1080p limit in Settings.'
      );
    }

    this.warnings = warnings;
    this._setState('buffering', { startedAt: Date.now(), error: null, warnings });
    this._cleanupTimer = setInterval(() => {
      this._cleanupBuffer().catch(() => {});
    }, 2500);
    if (this._cleanupTimer.unref) this._cleanupTimer.unref();
    return this.getStatus();
  }

  _systemAudioWarning(devices) {
    if (this.platform === 'win32') {
      return 'No system audio device was found. Turn on Stereo Mix in Windows sound settings or install VB-Audio Virtual Cable, then pick it in Settings.';
    }
    if (this.platform === 'darwin') {
      return 'No system audio device was found. Install BlackHole (free) and choose it in Settings to capture system sound on macOS.';
    }
    if (devices && devices.pulseUnavailable) {
      return 'System audio needs the full FFmpeg build. Run "npm run setup:ffmpeg" and restart Zyno.';
    }
    return 'No desktop audio (monitor) source was found. Pick a system audio device in Settings.';
  }

  _collectStderr(child) {
    if (child.stdin) child.stdin.on('error', () => {});
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString().replace(/\x1b\[[0-9;]*m/g, '');
        this._stderr = (this._stderr + text).slice(-24000);
      });
    }
  }

  /**
   * Wait until FFmpeg either fails or proves it is capturing (first segment
   * listed). This lets the engine try the next fallback when a fast path fails.
   */
  _waitStartup(child, listPath) {
    return new Promise((resolve) => {
      let settled = false;
      let checking = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timer);
        child.removeListener('exit', onGone);
        child.removeListener('error', onGone);
        resolve(value);
      };
      const onGone = () => finish({ exited: true });
      child.once('exit', onGone);
      child.once('error', onGone);
      const poll = setInterval(async () => {
        if (settled || checking) return;
        checking = true;
        try {
          const text = await fsp.readFile(listPath, 'utf8');
          if (text.includes('.ts')) finish({ exited: false });
        } catch {
          // no list yet
        } finally {
          checking = false;
        }
      }, 120);
      if (poll.unref) poll.unref();
      // If FFmpeg is still alive after this long, accept it and let it finish opening devices.
      const timer = setTimeout(() => finish({ exited: false }), 4500);
      if (timer.unref) timer.unref();
    });
  }

  _attach(child) {
    child.on('error', (err) => {
      if (this._proc !== child) return;
      this._proc = null;
      this._method = null;
      this._clearCleanup();
      if (this._stopping) {
        this._setState('idle', { startedAt: null, warnings: [], error: null });
        return;
      }
      const msg = `FFmpeg could not start: ${err.message}`;
      this._setState('error', { error: msg, startedAt: null });
    });
    child.on('exit', (code) => {
      if (this._proc !== child) return;
      this._proc = null;
      this._method = null;
      this._clearCleanup();
      if (this._stopping) {
        this._setState('idle', { startedAt: null, warnings: [], error: null });
        return;
      }
      const detail = formatFfmpegError(this._stderr);
      const msg = code === 0 ? 'Capture stopped unexpectedly.' : detail || `Capture stopped unexpectedly (code ${code ?? 'unknown'}).`;
      this._setState('error', { error: msg, startedAt: null });
    });
  }

  _clearCleanup() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  async _stop() {
    this._clearCleanup();
    this._stopping = true;
    const child = this._proc;

    if (child) {
      const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
      try {
        child.stdin.write('q\n');
      } catch {
        // stdin may already be closed
      }
      const result = await Promise.race([exited, delay(1600).then(() => false)]);
      if (!result) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        await Promise.race([exited, delay(800)]);
      }
    }

    if (this._proc) this._proc = null;
    this._method = null;
    this._stopping = false;
    this.saving = false;
    this._setState('idle', { startedAt: null, warnings: [], error: null });
    try {
      await fsp.rm(this.bufferDir, { recursive: true, force: true });
    } catch {
      // buffer cleanup is best-effort
    }
    return this.getStatus();
  }

  async _readSegments() {
    try {
      const text = await fsp.readFile(this._listPath, 'utf8');
      return parseM3u8(text);
    } catch {
      return [];
    }
  }

  /**
   * Grab one JPEG frame from the newest finished buffer segment.
   * This powers the preview while buffering at almost no extra cost, and it
   * shows exactly what the buffer records (including window capture).
   */
  async getPreviewFrame() {
    if (this.state !== 'buffering' || !this._proc) return null;
    const segments = await this._readSegments();
    if (!segments.length) return null;
    // Newest segment first; fall back to the one before it if reading fails.
    const picks = segments.slice(-2).reverse();
    for (const seg of picks) {
      const file = path.join(this.bufferDir, seg.name);
      const res = await runCaptureBuffer(
        this.ffmpegPath,
        ['-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=960:-2:flags=bilinear', '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', '-'],
        6000
      );
      if (res.ok && res.stdout && res.stdout.length > 64) return { jpeg: res.stdout, name: seg.name };
      if (this.state !== 'buffering' || !this._proc) return null;
    }
    return null;
  }

  async _cleanupBuffer() {
    const settings = this.getSettings();
    // Keep a little more than the longest clip so a slow save never misses data.
    const keepCount = Math.max(40, Math.round(Number(settings.clipLength) || 30) + 30);
    let names;
    try {
      names = await fsp.readdir(this.bufferDir);
    } catch {
      return;
    }
    const segments = names.filter((name) => /^seg_\d+\.ts$/.test(name)).sort();
    if (segments.length <= keepCount) return;
    const old = segments.slice(0, segments.length - keepCount);
    for (const name of old) {
      try {
        await fsp.unlink(path.join(this.bufferDir, name));
      } catch {
        // The file is still open or already gone; the next pass tries again.
      }
    }
  }

  async _save({ seconds, outputDir, thumbDir } = {}) {
    const settings = this.getSettings();
    if (this.state !== 'buffering' || !this._proc) {
      if (this.state === 'error') throw new Error('Capture is stopped. Fix the error and start the buffer again.');
      throw new Error('Start the buffer before saving a clip.');
    }

    const target = Math.max(1, Math.min(300, Number(seconds) || Number(settings.clipLength) || 30));
    const outDir = outputDir || settings.storageDir;
    const tDir = thumbDir || this.thumbDir;

    this.saving = true;
    this.emit('status', this.getStatus());
    let concatList = null;
    try {
      // Wait for the segment that is currently recording to finish, so the
      // clip ends at the moment the hotkey was pressed. Compare the newest
      // entry by name: once the playlist is full its length never changes.
      const newestOf = (segs) => (segs.length ? segs[segs.length - 1].name : '');
      const beforeNewest = newestOf(await this._readSegments());
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        if (!this._proc) throw new Error('Capture stopped while saving the clip.');
        const now = await this._readSegments();
        const newest = newestOf(now);
        if (newest && newest !== beforeNewest) break;
        await delay(90);
      }

      const all = await this._readSegments();
      if (!all.length) throw new Error('The buffer is still starting. Try again in a second.');

      const { segments, total } = selectTrailingSegments(all, target);
      if (!segments.length || total < 0.35) {
        throw new Error('The buffer is still filling. Try again in a moment.');
      }

      const files = [];
      for (const seg of segments) {
        const file = path.join(this.bufferDir, seg.name);
        try {
          const stat = await fsp.stat(file);
          if (stat.size > 0) files.push(file);
        } catch {
          // skip a segment that was cleaned up
        }
      }
      if (!files.length) throw new Error('No video data was found in the buffer yet. Try again in a second.');

      await fsp.mkdir(outDir, { recursive: true });
      const outPath = await uniqueClipPath(outDir, new Date());

      concatList = path.join(this.bufferDir, `concat-${Date.now()}.txt`);
      const listText = files.map((f) => `file '${formatConcatPath(f)}'`).join('\n') + '\n';
      await fsp.writeFile(concatList, listText, 'utf8');

      const res = await runCapture(
        this.ffmpegPath,
        [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-f', 'concat', '-safe', '0', '-i', concatList,
          '-map', '0', '-c', 'copy', '-movflags', '+faststart', '-avoid_negative_ts', 'make_zero',
          outPath,
        ],
        45000
      );
      if (!res.ok) {
        try {
          await fsp.unlink(outPath);
        } catch {
          // ignore
        }
        const detail = formatFfmpegError(res.stderr);
        throw new Error(`Could not save the clip${detail ? `: ${detail}` : '.'}`);
      }

      const info = await probeMedia(this.ffmpegPath, outPath);
      const stat = await fsp.stat(outPath);
      const id = clipId(outPath);
      const thumbPath = thumbPathFor(tDir, id);
      const duration = info.duration || total;
      await createThumbnail(this.ffmpegPath, outPath, thumbPath, Math.min(0.4, Math.max(0.05, duration / 3)));
      let finalThumb = null;
      try {
        if ((await fsp.stat(thumbPath)).size > 0) finalThumb = thumbPath;
      } catch {
        finalThumb = null;
      }

      const clip = {
        id,
        name: path.basename(outPath),
        path: outPath,
        thumbPath: finalThumb,
        size: stat.size,
        duration,
        width: info.width,
        height: info.height,
        hasAudio: info.hasAudio,
        createdAt: Date.now(),
        savedAt: Date.now(),
      };
      this.emit('clip', clip);
      return clip;
    } catch (err) {
      if (err && err.code === 'EACCES') throw new Error('Could not write to the clips folder. Pick another folder in Settings.');
      throw err;
    } finally {
      if (concatList) {
        try {
          await fsp.unlink(concatList);
        } catch {
          // ignore
        }
      }
      this.saving = false;
      this.emit('status', this.getStatus());
    }
  }
}

module.exports = {
  CaptureEngine,
  parseM3u8,
  selectTrailingSegments,
  formatConcatPath,
};
