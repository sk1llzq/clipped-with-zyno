'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CLIP_LENGTHS = [15, 30, 60, 120];
const FPS_VALUES = [30, 60];
const QUALITIES = ['standard', 'high', 'ultra'];
const RESOLUTIONS = ['source', '1080p', '720p'];
const ENCODERS = ['auto', 'x264', 'nvenc', 'qsv', 'amf', 'videotoolbox', 'vaapi'];
const CAPTURE_MODES = ['screen', 'window'];

function defaultSettings(videosDir) {
  return {
    clipLength: 30,
    fps: 60,
    quality: 'high',
    resolution: 'source',
    encoder: 'auto',
    cursor: true,
    mic: { enabled: true, device: 'auto', volume: 100 },
    systemAudio: { enabled: true, device: 'auto', volume: 100 },
    storageDir: path.join(videosDir || '', 'Zyno'),
    hotkey: 'F8',
    // What the buffer records: a whole screen, or one window (Windows only).
    capture: { mode: 'screen', screenId: 'primary', windowTitle: '', windowApp: '' },
    // The live preview adds work while you play, so it starts off.
    preview: { enabled: false },
    closeToTray: false,
  };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (!isPlainObject(patch)) return out;
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

const ACCELERATOR_RE = /^((CommandOrControl|Command|Control|Ctrl|Alt|AltGr|Shift|Super|Meta)\+)*([A-Z0-9]|F([1-9]|1[0-9]|2[0-4])|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown)$/;

function isValidHotkey(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && ACCELERATOR_RE.test(value);
}

/** Merge a raw settings object onto defaults and enforce safe values. */
function normalizeSettings(raw, defaults) {
  const input = isPlainObject(raw) ? raw : {};
  const out = defaultSettingsFrom(defaults);

  // clipLength: allow the preset values plus any custom 5..300 (rounded to 5).
  const rawLen = Number(input.clipLength);
  if (Number.isFinite(rawLen)) {
    const rounded = Math.round(rawLen / 5) * 5;
    if (rounded >= 5 && rounded <= 300) out.clipLength = rounded;
    else if (CLIP_LENGTHS.includes(rawLen)) out.clipLength = rawLen;
  }

  if (FPS_VALUES.includes(Number(input.fps))) out.fps = Number(input.fps);
  if (QUALITIES.includes(input.quality)) out.quality = input.quality;
  if (RESOLUTIONS.includes(input.resolution)) out.resolution = input.resolution;
  if (ENCODERS.includes(input.encoder)) out.encoder = input.encoder;
  if (typeof input.cursor === 'boolean') out.cursor = input.cursor;
  if (typeof input.closeToTray === 'boolean') out.closeToTray = input.closeToTray;

  if (isPlainObject(input.mic)) {
    if (typeof input.mic.enabled === 'boolean') out.mic.enabled = input.mic.enabled;
    if (typeof input.mic.device === 'string' && input.mic.device.trim()) out.mic.device = input.mic.device.slice(0, 200);
    out.mic.volume = clampNumber(input.mic.volume, 0, 200, out.mic.volume);
  }
  if (isPlainObject(input.systemAudio)) {
    if (typeof input.systemAudio.enabled === 'boolean') out.systemAudio.enabled = input.systemAudio.enabled;
    if (typeof input.systemAudio.device === 'string' && input.systemAudio.device.trim()) {
      out.systemAudio.device = input.systemAudio.device.slice(0, 200);
    }
    out.systemAudio.volume = clampNumber(input.systemAudio.volume, 0, 200, out.systemAudio.volume);
  }

  if (typeof input.storageDir === 'string' && input.storageDir.trim()) out.storageDir = input.storageDir.trim();

  if (typeof input.hotkey === 'string' && isValidHotkey(input.hotkey)) out.hotkey = input.hotkey;

  if (isPlainObject(input.capture)) {
    if (CAPTURE_MODES.includes(input.capture.mode)) out.capture.mode = input.capture.mode;
    if (typeof input.capture.screenId === 'string' && input.capture.screenId.trim()) {
      out.capture.screenId = input.capture.screenId.trim().slice(0, 120);
    }
    if (typeof input.capture.windowTitle === 'string') out.capture.windowTitle = input.capture.windowTitle.slice(0, 400);
    if (typeof input.capture.windowApp === 'string') out.capture.windowApp = input.capture.windowApp.slice(0, 120);
  }
  // A window target with no window picked behaves like screen capture.
  if (out.capture.mode === 'window' && !out.capture.windowTitle) out.capture.mode = 'screen';

  if (isPlainObject(input.preview)) {
    if (typeof input.preview.enabled === 'boolean') out.preview.enabled = input.preview.enabled;
  }
  // Settings files from 1.0.x have no capture section and had the preview on
  // by default. The preview now starts off so the game stays smooth after an
  // update; the user can turn it on again in one click.
  if (!isPlainObject(input.capture)) out.preview.enabled = false;

  return out;
}

function defaultSettingsFrom(defaults) {
  const d = defaults || defaultSettings('');
  return {
    clipLength: d.clipLength,
    fps: d.fps,
    quality: d.quality,
    resolution: d.resolution,
    encoder: d.encoder,
    cursor: d.cursor,
    mic: { ...d.mic },
    systemAudio: { ...d.systemAudio },
    storageDir: d.storageDir,
    hotkey: d.hotkey,
    capture: { ...d.capture },
    preview: { ...d.preview },
    closeToTray: d.closeToTray,
  };
}

function loadSettings(file, videosDir) {
  const defaults = defaultSettings(videosDir);
  try {
    const text = fs.readFileSync(file, 'utf8');
    return normalizeSettings(JSON.parse(text), defaults);
  } catch {
    return defaults;
  }
}

function saveSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

module.exports = {
  CLIP_LENGTHS,
  FPS_VALUES,
  QUALITIES,
  RESOLUTIONS,
  ENCODERS,
  CAPTURE_MODES,
  defaultSettings,
  normalizeSettings,
  deepMerge,
  isValidHotkey,
  loadSettings,
  saveSettings,
};
