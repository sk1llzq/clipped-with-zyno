'use strict';

/**
 * FFmpeg helpers for Zyno.
 * This file is plain Node (no Electron imports) so it can be unit-tested.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const VAAPI_DEVICE = process.env.ZYNO_VAAPI_DEVICE || '/dev/dri/renderD128';

const ENCODER_LABELS = {
  x264: 'CPU · x264',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel Quick Sync',
  amf: 'AMD AMF',
  videotoolbox: 'Apple VideoToolbox',
  vaapi: 'VA-API',
};

const HARDWARE_CANDIDATES = {
  win32: ['nvenc', 'qsv', 'amf'],
  darwin: ['videotoolbox'],
  linux: ['nvenc', 'vaapi', 'qsv', 'amf'],
};

/**
 * Quality profiles. CRF/CQ/QP values are lower = better.
 * Bitrate ceilings keep fast-moving game scenes from exploding in size.
 */
const QUALITY_PROFILES = {
  standard: {
    label: 'Standard',
    x264: { preset: 'superfast', crf: 22, maxrate: '20M', bufsize: '40M' },
    nvenc: { preset: 'p3', cq: 25, maxrate: '20M', bufsize: '40M' },
    qsv: { preset: 'veryfast', quality: 24, maxrate: '20M', bufsize: '40M' },
    amf: { quality: 'speed', qp: 24 },
    videotoolbox: { quality: 55, maxrate: '20M', bufsize: '40M' },
    vaapi: { qp: 24 },
  },
  high: {
    label: 'High',
    x264: { preset: 'veryfast', crf: 18, maxrate: '40M', bufsize: '80M' },
    nvenc: { preset: 'p4', cq: 21, maxrate: '40M', bufsize: '80M' },
    qsv: { preset: 'medium', quality: 21, maxrate: '40M', bufsize: '80M' },
    amf: { quality: 'balanced', qp: 21 },
    videotoolbox: { quality: 68, maxrate: '40M', bufsize: '80M' },
    vaapi: { qp: 21 },
  },
  ultra: {
    label: 'Ultra',
    x264: { preset: 'fast', crf: 15, maxrate: '80M', bufsize: '160M' },
    nvenc: { preset: 'p5', cq: 18, maxrate: '80M', bufsize: '160M' },
    qsv: { preset: 'slow', quality: 17, maxrate: '80M', bufsize: '160M' },
    amf: { quality: 'quality', qp: 17 },
    videotoolbox: { quality: 82, maxrate: '80M', bufsize: '160M' },
    vaapi: { qp: 17 },
  },
};

const RESOLUTION_FILTERS = {
  source: null,
  '1080p': "scale=-2:'min(ih,1080)':flags=lanczos",
  '720p': "scale=-2:'min(ih,720)':flags=lanczos",
};

const capsCache = new Map();
const encoderCache = new Map();

/**
 * Find an FFmpeg binary.
 * Order: override, packaged app resources (Windows exe), full build in vendor/,
 * system PATH, ffmpeg-static.
 */
function resolveFfmpeg() {
  const vendorName = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';
  const vendor = path.join(__dirname, '..', 'vendor', 'ffmpeg', vendorName);
  const candidates = [];

  if (process.env.ZYNO_FFMPEG) candidates.push(process.env.ZYNO_FFMPEG);
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, 'ffmpeg', vendorName);
    if (fs.existsSync(packaged)) candidates.push(packaged);
  }
  if (fs.existsSync(vendor)) candidates.push(vendor);

  if (process.platform !== 'linux') {
    const bundled = ffmpegStaticPath();
    if (bundled) candidates.push(bundled);
  }

  const system = findOnPath(IS_WIN ? 'ffmpeg.exe' : 'ffmpeg');
  if (system) candidates.push(system);

  const bundled = ffmpegStaticPath();
  if (bundled) candidates.push(bundled);

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return candidates.find(Boolean) || 'ffmpeg';
}

function ffmpegStaticPath() {
  try {
    let p = require('ffmpeg-static');
    if (typeof p !== 'string' || !p) return null;
    if (p.includes('app.asar')) p = p.replace('app.asar', 'app.asar.unpacked');
    return p;
  } catch {
    return null;
  }
}

function findOnPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore unreadable PATH entries
    }
  }
  return null;
}

function runSync(bin, args, timeout = 8000) {
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

/**
 * Filter names from `ffmpeg -filters` output. Older builds print a 3-letter
 * flag column (` ... scale V->V`) and newer ones print 2 (` .. scale V->V`).
 */
function parseFilterList(text) {
  const names = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*[.TSCB]{2,4}\s+(\S+)\s+[VASN|]{1,4}->/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Read version, encoders and input devices from an FFmpeg binary. Cached. */
function getCapabilities(ffmpegPath) {
  if (capsCache.has(ffmpegPath)) return capsCache.get(ffmpegPath);

  const versionRun = runSync(ffmpegPath, ['-hide_banner', '-version']);
  if (!versionRun.ok) {
    const caps = {
      ok: false,
      path: ffmpegPath,
      version: null,
      encoders: [],
      devices: [],
      compiledHardware: [],
      hasPulse: false,
      hasX11Grab: false,
      hasGdigrab: false,
      hasDshow: false,
      hasAvfoundation: false,
      hasLavfi: false,
      hasDdagrab: false,
      error: versionRun.error ? String(versionRun.error.message || versionRun.error) : 'FFmpeg could not be started.',
    };
    capsCache.set(ffmpegPath, caps);
    return caps;
  }

  const versionLine = (versionRun.stdout || versionRun.stderr).split(/\r?\n/)[0] || '';
  const version = versionLine.replace(/^ffmpeg version\s+/i, '').trim();
  const encRun = runSync(ffmpegPath, ['-hide_banner', '-encoders']);
  const devRun = runSync(ffmpegPath, ['-hide_banner', '-devices']);
  const filterRun = runSync(ffmpegPath, ['-hide_banner', '-filters']);

  const encoders = [];
  for (const line of (encRun.stdout + '\n' + encRun.stderr).split(/\r?\n/)) {
    const m = /^\s*[VAS][.A-Z]{5}\s+(\S+)/.exec(line);
    if (m) encoders.push(m[1]);
  }
  const devices = [];
  for (const line of (devRun.stdout + '\n' + devRun.stderr).split(/\r?\n/)) {
    const m = /^\s*DE?\s+(\S+)/.exec(line);
    if (m) devices.push(m[1]);
  }

  const encoderSet = new Set(encoders);
  const deviceSet = new Set(devices);
  const filterSet = new Set(parseFilterList(filterRun.stdout + '\n' + filterRun.stderr));
  const preferredPlatform = process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux' ? process.platform : 'linux';
  const compiledHardware = (HARDWARE_CANDIDATES[preferredPlatform] || []).filter((id) => encoderSet.has('h264_' + id));

  const caps = {
    ok: true,
    path: ffmpegPath,
    version,
    encoders,
    devices,
    compiledHardware,
    hasPulse: deviceSet.has('pulse'),
    hasX11Grab: deviceSet.has('x11grab'),
    hasGdigrab: deviceSet.has('gdigrab'),
    hasDshow: deviceSet.has('dshow'),
    hasAvfoundation: deviceSet.has('avfoundation'),
    hasLavfi: deviceSet.has('lavfi'),
    hasDdagrab: filterSet.has('ddagrab'), // Windows-only filter; absent in Linux and macOS builds
  };
  capsCache.set(ffmpegPath, caps);
  return caps;
}

/** Probe one hardware encoder with a tiny synthetic encode. */
function probeEncoder(ffmpegPath, encoder) {
  const base = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=0.4'];
  const tail = ['-f', 'null', '-'];
  let args;
  switch (encoder) {
    case 'nvenc':
      args = [...base, '-c:v', 'h264_nvenc', '-preset', 'p4', ...tail];
      break;
    case 'qsv':
      args = [...base, '-c:v', 'h264_qsv', '-preset', 'veryfast', ...tail];
      break;
    case 'amf':
      args = [...base, '-c:v', 'h264_amf', ...tail];
      break;
    case 'videotoolbox':
      args = [...base, '-c:v', 'h264_videotoolbox', '-allow_sw', '0', ...tail];
      break;
    case 'vaapi':
      try {
        if (!fs.existsSync(VAAPI_DEVICE)) return false;
      } catch {
        return false;
      }
      args = ['-hide_banner', '-loglevel', 'error', '-vaapi_device', VAAPI_DEVICE, ...base, '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', ...tail];
      break;
    default:
      return false;
  }
  const res = runSync(ffmpegPath, args, 6000);
  return res.ok;
}

/** Detect which hardware encoders actually work on this machine. Cached per binary. */
function detectEncoders(ffmpegPath) {
  if (encoderCache.has(ffmpegPath)) return encoderCache.get(ffmpegPath);
  const caps = getCapabilities(ffmpegPath);
  const promise = (async () => {
    if (!caps.ok) {
      return { available: [], preferred: 'x264', labels: ENCODER_LABELS };
    }
    const available = [];
    for (const encoder of caps.compiledHardware) {
      if (probeEncoder(ffmpegPath, encoder)) available.push(encoder);
    }
    return { available, preferred: available[0] || 'x264', labels: ENCODER_LABELS };
  })();
  encoderCache.set(ffmpegPath, promise);
  return promise;
}

function encoderLabel(id) {
  return ENCODER_LABELS[id] || ENCODER_LABELS.x264;
}

/**
 * Pick the encoder to use for a session.
 * Returns { encoder, label, fellBack, requested }.
 */
async function resolveEncoder(ffmpegPath, requested = 'auto') {
  const info = await detectEncoders(ffmpegPath);
  if (requested === 'auto') {
    return { encoder: info.preferred, label: encoderLabel(info.preferred), fellBack: false, requested };
  }
  if (requested === 'x264') {
    return { encoder: 'x264', label: encoderLabel('x264'), fellBack: false, requested };
  }
  if (info.available.includes(requested)) {
    return { encoder: requested, label: encoderLabel(requested), fellBack: false, requested };
  }
  return { encoder: 'x264', label: encoderLabel('x264'), fellBack: true, requested };
}

/** Encoder arguments for the replay-buffer MPEG-TS stream. */
function buildEncoderArgs(encoder, qualityKey, fps) {
  const profile = QUALITY_PROFILES[qualityKey] || QUALITY_PROFILES.high;
  const gop = Math.max(1, Math.round(fps));
  const forceKey = ['-force_key_frames', 'expr:gte(t,n_forced*1)'];

  switch (encoder) {
    case 'nvenc': {
      const p = profile.nvenc;
      return [
        '-c:v', 'h264_nvenc', '-preset', p.preset, '-tune', 'hq', '-rc', 'vbr', '-cq', String(p.cq),
        '-b:v', '0', '-maxrate', p.maxrate, '-bufsize', p.bufsize,
        '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', String(gop), ...forceKey,
      ];
    }
    case 'qsv': {
      const p = profile.qsv;
      return [
        '-c:v', 'h264_qsv', '-preset', p.preset, '-global_quality', String(p.quality), '-look_ahead', '0',
        '-maxrate', p.maxrate, '-bufsize', p.bufsize,
        '-pix_fmt', 'nv12', '-profile:v', 'high', '-g', String(gop), ...forceKey,
      ];
    }
    case 'amf': {
      const p = profile.amf;
      return [
        '-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', p.quality, '-rc', 'cqp',
        '-qp_i', String(p.qp), '-qp_p', String(p.qp), '-qp_b', String(p.qp),
        '-pix_fmt', 'nv12', '-profile:v', 'high', '-g', String(gop), ...forceKey,
      ];
    }
    case 'videotoolbox': {
      const p = profile.videotoolbox;
      return [
        '-c:v', 'h264_videotoolbox', '-realtime', '1', '-allow_sw', '1', '-q:v', String(p.quality),
        '-maxrate', p.maxrate, '-bufsize', p.bufsize,
        '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', String(gop), ...forceKey,
      ];
    }
    case 'vaapi': {
      const p = profile.vaapi;
      return [
        '-c:v', 'h264_vaapi', '-rc_mode', 'CQP', '-qp', String(p.qp),
        '-profile:v', 'high', '-g', String(gop), ...forceKey,
      ];
    }
    case 'x264':
    default: {
      const p = profile.x264;
      return [
        '-c:v', 'libx264', '-preset', p.preset, '-crf', String(p.crf), '-maxrate', p.maxrate, '-bufsize', p.bufsize,
        '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-g', String(gop), '-keyint_min', String(gop), ...forceKey,
      ];
    }
  }
}

function volumeExpr(volume) {
  const v = Math.max(0, Math.min(200, Number(volume)));
  return (Number.isFinite(v) ? v : 100) / 100;
}

/**
 * Build the full FFmpeg argument list for the replay buffer.
 *
 * resolvedDevices: { mic: deviceId|null, system: deviceId|null }
 * testSource: optional { video: lavfiString, mic?: lavfiString, system?: lavfiString } for tests.
 */
function buildCaptureArgs({
  settings,
  platform = process.platform,
  display = null,
  resolvedEncoder = 'x264',
  resolvedDevices = { mic: null, system: null },
  testSource = null,
  bufferDir,
  method = null,
  listSizeOverride = null,
  env = process.env,
}) {
  if (!bufferDir) throw new Error('bufferDir is required');

  const fps = Number(settings.fps) === 30 ? 30 : 60;
  const quality = QUALITY_PROFILES[settings.quality] ? settings.quality : 'high';
  const wantsCursor = settings.cursor !== false;
  const capture = settings.capture || {};
  const captureMode = capture.mode === 'window' ? 'window' : 'screen';
  const advancedInputs = [];

  let videoMethod = method;
  if (!videoMethod) {
    if (testSource) videoMethod = 'test';
    else if (platform === 'win32') videoMethod = captureMode === 'window' ? 'gdigrab-window' : 'gdigrab';
    else if (platform === 'darwin') videoMethod = 'avfoundation';
    else videoMethod = 'x11grab';
  }
  if (platform !== 'win32' && (videoMethod === 'ddagrab' || videoMethod === 'gdigrab-window' || videoMethod === 'gdigrab')) {
    videoMethod = platform === 'darwin' ? 'avfoundation' : 'x11grab';
  }

  const inputs = []; // { kind: 'video'|'mic'|'system', args: string[] }
  const threadQueue = testSource ? [] : ['-thread_queue_size', '512'];

  // ---- Video input ----
  if (testSource) {
    const expr = testSource.video || 'testsrc2=size=1280x720:rate=30';
    inputs.push({ kind: 'video', args: ['-re', '-f', 'lavfi', '-i', expr] });
  } else if (platform === 'win32' && videoMethod === 'ddagrab') {
    // Desktop Duplication: fast GPU screen grab of the primary display.
    inputs.push({
      kind: 'video',
      args: [
        '-init_hw_device', 'd3d11va',
        ...threadQueue, '-f', 'lavfi',
        '-i', `ddagrab=output_idx=0:framerate=${fps}:draw_mouse=${wantsCursor ? '1' : '0'}`,
      ],
    });
  } else if (platform === 'win32' && videoMethod === 'gdigrab-window') {
    const title = String(capture.windowTitle || '').trim();
    if (!title) throw new Error('Pick a window to capture first, or switch the capture source to Screen.');
    inputs.push({
      kind: 'video',
      args: [...threadQueue, '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', wantsCursor ? '1' : '0', '-i', `title=${title}`],
    });
  } else if (platform === 'win32') {
    // GDI grab of one screen region (or the whole desktop when the size is unknown).
    const videoArgs = [...threadQueue, '-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', wantsCursor ? '1' : '0'];
    if (display && display.width && display.height) {
      videoArgs.push('-offset_x', String(Math.round(display.x || 0)), '-offset_y', String(Math.round(display.y || 0)));
      videoArgs.push('-video_size', `${Math.round(display.width)}x${Math.round(display.height)}`);
    }
    videoArgs.push('-i', 'desktop');
    inputs.push({ kind: 'video', args: videoArgs });
  } else if (platform === 'darwin') {
    const screenIndex = display && display.screenIndex != null ? display.screenIndex : 1;
    inputs.push({
      kind: 'video',
      args: [
        ...threadQueue, '-f', 'avfoundation', '-framerate', String(fps),
        '-capture_cursor', wantsCursor ? '1' : '0', '-capture_mouse_clicks', '0',
        '-i', `${screenIndex}:none`,
      ],
    });
  } else {
    const displayName = (display && display.display) || env.DISPLAY;
    if (!displayName) {
      throw new Error('No X11 display found. On Linux, log in with an X11/Xorg session to capture the screen.');
    }
    const videoArgs = [...threadQueue, '-f', 'x11grab', '-framerate', String(fps), '-draw_mouse', wantsCursor ? '1' : '0'];
    if (display && display.width && display.height) {
      videoArgs.push('-video_size', `${Math.round(display.width)}x${Math.round(display.height)}`);
    }
    const x = display && Number.isFinite(Number(display.x)) ? Math.round(display.x) : 0;
    const y = display && Number.isFinite(Number(display.y)) ? Math.round(display.y) : 0;
    videoArgs.push('-i', `${displayName}+${x},${y}`);
    inputs.push({ kind: 'video', args: videoArgs });
  }

  // ---- Audio inputs ----
  const audioKinds = [];
  if (testSource) {
    if (resolvedDevices.mic) {
      const micExpr = typeof testSource.mic === 'string' ? testSource.mic : 'sine=frequency=440:sample_rate=48000';
      inputs.push({ kind: 'mic', args: ['-re', '-f', 'lavfi', '-i', micExpr] });
      audioKinds.push('mic');
    }
    if (resolvedDevices.system) {
      const sysExpr = typeof testSource.system === 'string' ? testSource.system : 'sine=frequency=660:sample_rate=48000';
      inputs.push({ kind: 'system', args: ['-re', '-f', 'lavfi', '-i', sysExpr] });
      audioKinds.push('system');
    }
  } else {
    for (const kind of ['mic', 'system']) {
      const id = resolvedDevices[kind];
      if (!id) continue;
      let args;
      if (platform === 'win32') {
        // A small device buffer (50 ms instead of the 500 ms default) keeps audio in step with video.
        args = ['-thread_queue_size', '512', '-f', 'dshow', '-audio_buffer_size', '50', '-rtbufsize', '16M', '-i', `audio=${id}`];
      } else if (platform === 'darwin') {
        args = ['-thread_queue_size', '512', '-f', 'avfoundation', '-i', `:${id}`];
      } else {
        args = ['-thread_queue_size', '512', '-f', 'pulse', '-i', String(id)];
      }
      inputs.push({ kind, args });
      audioKinds.push(kind);
    }
  }

  // ---- Filters ----
  const filters = [];
  const sizeFilter = RESOLUTION_FILTERS[settings.resolution] || null;
  const vfParts = [];
  if (videoMethod === 'ddagrab') vfParts.push('hwdownload', 'format=bgra');
  if (sizeFilter) vfParts.push(sizeFilter);
  if (videoMethod === 'ddagrab' && resolvedEncoder !== 'vaapi') {
    vfParts.push(resolvedEncoder === 'qsv' || resolvedEncoder === 'amf' ? 'format=nv12' : 'format=yuv420p');
  }
  if (resolvedEncoder === 'vaapi') vfParts.push('format=nv12', 'hwupload');
  const vf = vfParts.length ? vfParts.join(',') : null;

  const micIndex = inputs.findIndex((i) => i.kind === 'mic');
  const sysIndex = inputs.findIndex((i) => i.kind === 'system');
  const both = audioKinds.length === 2;

  if (micIndex >= 0) {
    const label = both ? 'mic' : 'aout';
    const gain = volumeExpr(settings.mic.volume);
    filters.push(
      `[${micIndex}:a]aresample=async=1:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,volume=${gain}[${label}]`
    );
  }
  if (sysIndex >= 0) {
    const label = both ? 'sys' : 'aout';
    const gain = volumeExpr(settings.systemAudio.volume);
    filters.push(
      `[${sysIndex}:a]aresample=async=1:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,volume=${gain}[${label}]`
    );
  }
  if (both) {
    filters.push('[mic][sys]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout]');
  }

  // ---- Assemble ----
  const args = ['-hide_banner', '-loglevel', 'warning', '-nostats'];
  if (resolvedEncoder === 'vaapi' && !testSource) {
    advancedInputs.push('-vaapi_device', VAAPI_DEVICE);
  }
  args.push(...advancedInputs);
  for (const input of inputs) args.push(...input.args);

  args.push('-map', '0:v:0');
  if (audioKinds.length) {
    args.push('-map', '[aout]');
    if (filters.length) args.push('-filter_complex', filters.join(';'));
  }
  if (vf) args.push('-vf', vf);

  args.push(...buildEncoderArgs(resolvedEncoder, quality, fps));

  if (audioKinds.length) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  }

  const listPath = path.join(bufferDir, 'segments.m3u8');
  const outPattern = path.join(bufferDir, 'seg_%06d.ts');
  // Keep the playlist short: it only needs enough entries for the longest clip.
  const listSize =
    Number(listSizeOverride) >= 2
      ? Math.round(Number(listSizeOverride))
      : Math.max(40, Math.round(Number(settings.clipLength) || 30) + 20);
  args.push(
    '-f', 'segment',
    '-segment_time', '1',
    '-segment_format', 'mpegts',
    '-reset_timestamps', '1',
    '-segment_list', listPath,
    '-segment_list_type', 'm3u8',
    '-segment_list_flags', '+live',
    '-segment_list_size', String(listSize),
    outPattern
  );

  return {
    args,
    listPath,
    outPattern,
    hasAudio: audioKinds.length > 0,
    hasMic: micIndex >= 0,
    hasSystem: sysIndex >= 0,
    encoder: resolvedEncoder,
    fps,
    quality,
    method: videoMethod,
    listSize,
  };
}

/**
 * List the ways to start a capture, best first. The engine tries each one and
 * stops at the first that runs, so the app still works when a fast path is not
 * available on this PC.
 */
function planCaptureAttempts({ platform = process.platform, mode = 'screen', displayPrimary = true, hasDdagrab = false, encoder = 'x264' } = {}) {
  const methods = [];
  if (platform === 'win32') {
    if (mode !== 'window' && hasDdagrab && displayPrimary) methods.push('ddagrab');
    methods.push(mode === 'window' ? 'gdigrab-window' : 'gdigrab');
  } else if (platform === 'darwin') {
    methods.push('avfoundation');
  } else {
    methods.push('x11grab');
  }
  const attempts = [];
  const best = methods[0];
  for (const method of methods) {
    attempts.push({ method, encoder, encoderFallback: false, methodFallback: method !== best });
  }
  if (encoder !== 'x264') {
    const last = methods[methods.length - 1];
    attempts.push({ method: last, encoder: 'x264', encoderFallback: true, methodFallback: last !== best });
  }
  return attempts;
}

// ---------------------------------------------------------------------------
// Device discovery
// ---------------------------------------------------------------------------

const SYSTEM_AUDIO_RE = /(stereo mix|what u hear|wave out|loopback|virtual-audio-capturer|vb-audio|cable output|voicemeeter|virtual cable|screen-capture-recorder|blackhole|soundflower|existential audio|aggregator)/i;

function parseDshowDevices(text) {
  const seen = new Set();
  const microphones = [];
  const systemAudio = [];
  const re = /"([^"]+)"\s*\((audio|video)\)/g;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1].trim();
    if (!name || m[2] !== 'audio' || seen.has(name)) continue;
    // Alternative names are raw device paths; skip them.
    if (/^@device_/i.test(name) || /^\\\\\?\\/i.test(name)) continue;
    seen.add(name);
    if (SYSTEM_AUDIO_RE.test(name)) systemAudio.push({ id: name, label: name });
    else microphones.push({ id: name, label: name });
  }
  return { microphones, systemAudio };
}

function parseAvfoundationDevices(text) {
  const lines = text.split(/\r?\n/);
  const videos = [];
  const audios = [];
  const micList = [];
  const systemList = [];
  let mode = null;
  for (const raw of lines) {
    const line = raw.replace(/^\[[^\]]*\]\s*/, '').trim();
    if (/AVFoundation video devices:/i.test(line)) {
      mode = 'video';
      continue;
    }
    if (/AVFoundation audio devices:/i.test(line)) {
      mode = 'audio';
      continue;
    }
    const m = /^\[(\d+)\]\s+(.+)$/.exec(line);
    if (!m) continue;
    if (mode === 'video') videos.push({ id: m[1], label: m[2].trim() });
    else if (mode === 'audio') {
      audios.push({ id: m[1], label: m[2].trim() });
      if (SYSTEM_AUDIO_RE.test(m[2])) systemList.push({ id: m[1], label: m[2].trim() });
      else micList.push({ id: m[1], label: m[2].trim() });
    }
  }
  const screens = videos.filter((v) => /capture screen/i.test(v.label));
  return { microphones: micList, systemAudio: systemList, screens: screens.length ? screens : videos };
}

function parsePactlSources(text) {
  const microphones = [];
  const systemAudio = [];
  const blocks = text.split(/\r?\n(?=Source #\d+)/);
  for (const block of blocks) {
    const name = /\n\s*Name:\s*(.+)/.exec(block);
    if (!name) continue;
    const id = name[1].trim();
    const descMatch = /\n\s*Description:\s*(.+)/.exec(block);
    const desc = descMatch ? descMatch[1].trim() : id;
    const monitorMatch = /Monitor of Sink:\s*(.+)/.exec(block);
    const monitorOf = monitorMatch ? monitorMatch[1].trim() : 'n/a';
    const isMonitor = monitorOf && monitorOf !== 'n/a';
    if (isMonitor) {
      const clean = desc.replace(/^Monitor of\s+/i, '');
      systemAudio.push({ id, label: `Desktop audio · ${clean}` });
    } else {
      microphones.push({ id, label: desc });
    }
  }
  return { microphones, systemAudio };
}

/** Parse a list of input audio devices for the given platform. */
async function listDevices(ffmpegPath, platform = process.platform, caps = getCapabilities(ffmpegPath)) {
  try {
    if (platform === 'win32') {
      if (!caps.ok || !caps.hasDshow) {
        return { microphones: [], systemAudio: [], warning: 'This FFmpeg build has no DirectShow support, so audio devices cannot be listed.' };
      }
      const res = runSync(ffmpegPath, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], 6000);
      const parsed = parseDshowDevices(res.stdout + '\n' + res.stderr);
      return { ...parsed };
    }
    if (platform === 'darwin') {
      if (!caps.ok || !caps.hasAvfoundation) {
        return { microphones: [], systemAudio: [], screens: [], warning: 'This FFmpeg build has no AVFoundation support, so devices cannot be listed.' };
      }
      const res = runSync(ffmpegPath, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], 6000);
      const parsed = parseAvfoundationDevices(res.stdout + '\n' + res.stderr);
      return { microphones: parsed.microphones, systemAudio: parsed.systemAudio, screens: parsed.screens };
    }
    // Linux / other: PulseAudio or PipeWire (via pulse compatibility).
    if (!caps.ok || !caps.hasPulse) {
      return {
        microphones: [],
        systemAudio: [],
        pulseUnavailable: true,
        warning: 'This FFmpeg build has no PulseAudio input. Run "npm run setup:ffmpeg" to install the full Linux build for system audio.',
      };
    }
    const pactl = findOnPath('pactl');
    if (pactl) {
      const res = runSync(pactl, ['list', 'sources'], 5000);
      if (res.ok) {
        const parsed = parsePactlSources(res.stdout + '\n' + res.stderr);
        if (parsed.microphones.length || parsed.systemAudio.length) return parsed;
      }
    }
    return {
      microphones: [{ id: 'default', label: 'Default microphone' }],
      systemAudio: [],
      warning: 'Could not list audio sources with pactl. The default microphone will still work.',
    };
  } catch (err) {
    return { microphones: [], systemAudio: [], warning: `Could not list audio devices: ${err.message}` };
  }
}

/** Select the device id to use for a kind, falling back to the first available device. */
function pickDevice(kind, wanted, devices) {
  const list = (kind === 'system' ? devices.systemAudio : devices.microphones) || [];
  if (!list.length) return null;
  if (wanted && wanted !== 'auto') {
    const exact = list.find((d) => d.id === wanted);
    if (exact) return exact.id;
  }
  return list[0].id;
}

/** Turn FFmpeg stderr into one useful sentence. */
function formatFfmpegError(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\[[^\]]+@\s*0x[0-9a-f]+\]\s*/i, '').trim())
    .filter(Boolean)
    .filter((l) => !/^(ffmpeg version|built with|configuration:|lib(av|sw|postproc)|Input #0|Output #0|Stream mapping|Press \[q\])/i.test(l));
  if (!lines.length) return 'FFmpeg stopped unexpectedly.';
  const preferred = [...lines].reverse().find((l) =>
    /(error|invalid|no such|could not|cannot|failed|unable|permission|not found|unknown|busy|denied|unsupported)/i.test(l)
  );
  const line = preferred || lines[lines.length - 1];
  // The last line is often the most specific one ("No such device or address").
  const last = lines[lines.length - 1];
  if (last && last !== line && last.length < 160 && /(no such|permission|denied|busy|error|failed)/i.test(last)) return last;
  return line.length > 220 ? line.slice(0, 217) + '…' : line;
}

module.exports = {
  ENCODER_LABELS,
  QUALITY_PROFILES,
  VAAPI_DEVICE,
  resolveFfmpeg,
  getCapabilities,
  detectEncoders,
  resolveEncoder,
  encoderLabel,
  buildEncoderArgs,
  buildCaptureArgs,
  planCaptureAttempts,
  parseFilterList,
  listDevices,
  pickDevice,
  parseDshowDevices,
  parseAvfoundationDevices,
  parsePactlSources,
  formatFfmpegError,
  volumeExpr,
};
