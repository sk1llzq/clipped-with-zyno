'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, globalShortcut, Tray, Menu, nativeImage, Notification, desktopCapturer, screen, protocol } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');

const {
  resolveFfmpeg,
  getCapabilities,
  detectEncoders,
  listDevices,
  ENCODER_LABELS,
} = require('./ffmpeg');
const { CaptureEngine } = require('./capture');
const {
  defaultSettings,
  normalizeSettings,
  deepMerge,
  loadSettings,
  saveSettings,
} = require('./settings');
const { scanClips, removeClipFiles, isZynoClipName } = require('./clips');
const { listWindows } = require('./sources');

const APP_NAME = 'Zyno';
const IS_MAC = process.platform === 'darwin';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'zyno',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let win = null;
let tray = null;
let trayIcon = null;
let engine = null;
let isQuitting = false;
let restartTimer = null;

let settingsFile = '';
let thumbDir = '';
let bufferDir = '';
let iconPath = '';
let trayIconPath = '';
let defaults = null;
let settings = null;

let ffmpegPath = '';
let caps = null;
let deviceCache = { microphones: [], systemAudio: [] };
let sourceCache = { screens: [], windows: [], windowsError: null };
let encoderInfo = { available: [], preferred: 'x264', labels: ENCODER_LABELS };
let bootReady = null;

let clipsList = [];
const clipsCache = new Map();

let hotkeyOk = true;
let hotkeyError = null;

// ---------------------------------------------------------------------------
// Startup log (helps when the window does not appear on a user's PC)
// ---------------------------------------------------------------------------

let logFile = '';

function initLog() {
  if (logFile) return;
  try {
    let dir = '';
    try {
      dir = app.getPath('userData');
    } catch {
      dir = '';
    }
    if (!dir) dir = path.join(process.env.APPDATA || os.tmpdir(), APP_NAME);
    fs.mkdirSync(dir, { recursive: true });
    logFile = path.join(dir, 'zyno-startup.log');
    try {
      if (fs.statSync(logFile).size > 512 * 1024) fs.writeFileSync(logFile, '');
    } catch {
      // first run
    }
  } catch {
    logFile = '';
  }
}

function logLine(message) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    // logging must never stop the app
  }
}

// The running copy writes this file when a new start asks it to show its
// window. A new copy waits for it, so it can tell a live Zyno from an old,
// hidden one that does not answer.
function ackFilePath() {
  if (!logFile) initLog();
  if (!logFile) return '';
  return path.join(path.dirname(logFile), 'instance-ack');
}

function writeAckTime() {
  try {
    const file = ackFilePath();
    if (file) fs.writeFileSync(file, String(Date.now()));
  } catch {
    // the handshake is optional
  }
}

function readAckTime() {
  try {
    const file = ackFilePath();
    if (!file) return 0;
    return Number(fs.readFileSync(file, 'utf8')) || 0;
  } catch {
    return 0;
  }
}

// Log from the first line of the process, so a start that dies early still
// leaves a trace on disk.
initLog();
logLine(`process start: pid=${process.pid} exe=${process.execPath} argv=${process.argv.slice(1).join(' ')}`);

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function mediaUrl(filePath) {
  return `zyno://local/?p=${encodeURIComponent(filePath)}`;
}

function withUrls(clip) {
  return {
    ...clip,
    url: mediaUrl(clip.path),
    thumbUrl: clip.thumbPath ? mediaUrl(clip.thumbPath) : null,
  };
}

function prettyHotkey(accel) {
  if (!accel) return '';
  return String(accel)
    .replace(/CommandOrControl/g, IS_MAC ? 'Cmd' : 'Ctrl')
    .replace(/Command/g, 'Cmd')
    .replace(/Control/g, 'Ctrl')
    .replace(/\+/g, ' + ');
}

function broadcastEvent(type, payload = {}) {
  if (win && !win.isDestroyed()) {
    try {
      win.webContents.send('zyno:event', { type, ...payload });
    } catch {
      // window is going away
    }
  }
}

function getFullStatus() {
  const base = engine
    ? engine.getStatus()
    : { state: 'idle', saving: false, startedAt: null, error: null, warnings: [], encoder: null, encoderLabel: null, method: null };
  return { ...base, hotkey: settings ? settings.hotkey : 'F8', hotkeyOk, hotkeyError };
}

function notify(title, body) {
  try {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: iconPath, silent: false });
    n.on('click', () => showWindow());
    n.show();
  } catch {
    // notifications are optional
  }
}

function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const a = path.resolve(child);
  const b = path.resolve(parent);
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const na = norm(a);
  const nb = norm(b);
  return na === nb || na.startsWith(nb + path.sep);
}

// ---------------------------------------------------------------------------
// Local media protocol (supports Range requests so video seeking works)
// ---------------------------------------------------------------------------

const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

function registerMediaProtocol() {
  protocol.handle('zyno', async (request) => {
    try {
      const url = new URL(request.url);
      const raw = url.searchParams.get('p');
      if (!raw) return new Response('Bad request', { status: 400 });
      const filePath = path.resolve(raw);
      const allowed = isPathInside(filePath, settings.storageDir) || isPathInside(filePath, thumbDir);
      if (!allowed) return new Response('Forbidden', { status: 403 });
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) return new Response('Not found', { status: 404 });

      const type = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      const headers = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      };
      const rangeHeader = request.headers.get('range');
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (m) {
          let start = m[1] === '' ? null : Number(m[1]);
          let end = m[2] === '' ? null : Number(m[2]);
          if (start === null && end === null) {
            return new Response('Range Not Satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
          }
          if (start === null) {
            start = Math.max(0, stat.size - end);
            end = stat.size - 1;
          } else if (end === null || end >= stat.size) {
            end = stat.size - 1;
          }
          if (start > end || start >= stat.size) {
            return new Response('Range Not Satisfiable', { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
          }
          const stream = fs.createReadStream(filePath, { start, end });
          return new Response(Readable.toWeb(stream), {
            status: 206,
            headers: {
              ...headers,
              'Content-Length': String(end - start + 1),
              'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            },
          });
        }
      }
      if (request.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(stat.size) } });
      }
      const stream = fs.createReadStream(filePath);
      return new Response(Readable.toWeb(stream), {
        status: 200,
        headers: { ...headers, 'Content-Length': String(stat.size) },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
}

// ---------------------------------------------------------------------------
// Clips & devices
// ---------------------------------------------------------------------------

let clipsRefreshToken = 0;

async function refreshClips() {
  const token = (clipsRefreshToken += 1);
  try {
    await fsp.mkdir(settings.storageDir, { recursive: true });
  } catch {
    // permission errors are reported when saving
  }
  const found = await scanClips({ ffmpegPath, storageDir: settings.storageDir, thumbDir });
  if (token !== clipsRefreshToken) return clipsList; // a newer scan finished first
  clipsList = found;
  clipsCache.clear();
  for (const clip of clipsList) clipsCache.set(clip.id, clip);
  broadcastEvent('clips', { clips: clipsList.map(withUrls) });
  return clipsList;
}

/** Screens (Electron displays) and open windows (Windows) for the capture picker. */
async function refreshSources() {
  const screens = [];
  try {
    if (process.platform === 'darwin') {
      // macOS screen capture uses AVFoundation device indexes from FFmpeg.
      for (const s of deviceCache.screens || []) {
        screens.push({ id: String(s.id), name: s.label || `Screen ${s.id}`, width: null, height: null, primary: screens.length === 0 });
      }
    }
    if (!screens.length) {
      const primary = screen.getPrimaryDisplay();
      const displays = screen.getAllDisplays();
      displays.forEach((d, i) => {
        const bounds = d.bounds || { width: d.size.width, height: d.size.height };
        const scale = Number(d.scaleFactor) || 1;
        screens.push({
          id: String(d.id),
          name: `Display ${i + 1}${d.id === primary.id ? ' · Primary' : ''}`,
          width: Math.round(bounds.width * scale),
          height: Math.round(bounds.height * scale),
          primary: d.id === primary.id,
        });
      });
    }
  } catch {
    // the display list is optional; keep what we have
  }
  if (!screens.length) screens.push({ id: 'primary', name: 'Primary display', width: null, height: null, primary: true });

  let windows = [];
  let windowsError = null;
  if (process.platform === 'win32') {
    try {
      const res = await listWindows({ excludePid: process.pid });
      windows = res.windows || [];
      windowsError = res.error || null;
    } catch (err) {
      windowsError = String((err && err.message) || err);
    }
  }
  sourceCache = { screens, windows, windowsError };
  broadcastEvent('sources', { sources: sourceCache });
  return sourceCache;
}

/** What the capture engine needs to know about the chosen screen. */
function engineDisplayInfo() {
  const capture = (settings && settings.capture) || {};
  const wanted = capture.screenId;
  if (process.platform === 'darwin') {
    const index = /^\d+$/.test(String(wanted || '')) ? String(wanted) : '1';
    return { display: process.env.DISPLAY || null, screenIndex: index, primary: true };
  }
  try {
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    let chosen = primary;
    if (wanted && wanted !== 'primary') {
      chosen = displays.find((d) => String(d.id) === String(wanted)) || primary;
    }
    const bounds = chosen.bounds || { x: 0, y: 0, width: chosen.size.width, height: chosen.size.height };
    const scale = Number(chosen.scaleFactor) || 1;
    return {
      id: String(chosen.id),
      primary: String(chosen.id) === String(primary.id),
      x: Math.round((bounds.x || 0) * scale),
      y: Math.round((bounds.y || 0) * scale),
      width: Math.round((bounds.width || 0) * scale),
      height: Math.round((bounds.height || 0) * scale),
      display: process.env.DISPLAY || null,
    };
  } catch {
    return { primary: true, display: process.env.DISPLAY || null };
  }
}

async function refreshDevices() {
  try {
    const result = await listDevices(ffmpegPath, process.platform, caps || undefined);
    deviceCache = {
      microphones: result.microphones || [],
      systemAudio: result.systemAudio || [],
      screens: result.screens || [],
      warning: result.warning || null,
      pulseUnavailable: !!result.pulseUnavailable,
    };
  } catch (err) {
    deviceCache = { microphones: [], systemAudio: [], screens: [], warning: err.message || 'Could not list devices.' };
  }
  broadcastEvent('devices', { devices: deviceCache });
  // macOS screen names come from the AVFoundation device list.
  if (process.platform === 'darwin') {
    try {
      await refreshSources();
    } catch {
      // ignore
    }
  }
  return deviceCache;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function persistSettings() {
  try {
    saveSettings(settingsFile, settings);
  } catch (err) {
    console.error('[zyno] Could not save settings:', err.message);
  }
}

// Clip length is read when a clip is saved, so changing it must not restart the
// buffer (that would throw away the seconds already recorded).
const CAPTURE_KEYS = ['fps', 'quality', 'resolution', 'encoder', 'cursor', 'mic', 'systemAudio', 'capture'];

function scheduleCaptureRestart() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (!engine || !engine.isActive()) return;
    engine
      .stop()
      .then(() => engine.start())
      .catch(() => {
        // engine already emitted its error state
      });
  }, 250);
  if (restartTimer.unref) restartTimer.unref();
}

async function applySettingsPatch(patch) {
  const prev = settings;
  let merged;
  try {
    merged = deepMerge(prev, patch && typeof patch === 'object' ? patch : {});
  } catch {
    merged = prev;
  }
  const next = normalizeSettings(merged, defaults);

  const storageChanged = next.storageDir !== prev.storageDir;
  if (storageChanged) {
    try {
      await fsp.mkdir(next.storageDir, { recursive: true });
      await fsp.access(next.storageDir, fs.constants.W_OK);
      const probe = path.join(next.storageDir, `.zyno-write-test-${process.pid}`);
      await fsp.writeFile(probe, 'ok');
      await fsp.unlink(probe);
    } catch (err) {
      return {
        ok: false,
        error: `Cannot write to that folder. Pick another one. (${err.code || err.message})`,
        settings: prev,
        status: getFullStatus(),
      };
    }
  }

  const hotkeyChanged = next.hotkey !== prev.hotkey;
  if (hotkeyChanged) {
    const registered = tryRegisterHotkey(next.hotkey);
    if (!registered) {
      const error = `Could not use ${prettyHotkey(next.hotkey)}. Another app may already use it.`;
      const previousOk = tryRegisterHotkey(prev.hotkey);
      if (previousOk) {
        hotkeyOk = true;
        hotkeyError = null;
      } else {
        hotkeyOk = false;
        hotkeyError = `Could not register ${prettyHotkey(prev.hotkey)}. Change the shortcut in Settings.`;
      }
      return { ok: false, error, settings: prev, status: getFullStatus() };
    }
  }

  settings = next;
  persistSettings();

  const captureChanged = CAPTURE_KEYS.some((key) => JSON.stringify(prev[key]) !== JSON.stringify(settings[key]));
  broadcastEvent('settings', { settings });
  if (storageChanged) refreshClips().catch(() => {});
  if (captureChanged) scheduleCaptureRestart();
  broadcastEvent('status', { status: getFullStatus() });
  updateTray();
  return { ok: true, settings, status: getFullStatus() };
}

// ---------------------------------------------------------------------------
// Hotkey
// ---------------------------------------------------------------------------

function onHotkeyPressed() {
  requestSaveFromHotkey();
}

function tryRegisterHotkey(accel) {
  try {
    globalShortcut.unregisterAll();
    const ok = globalShortcut.register(accel, onHotkeyPressed);
    if (ok) {
      hotkeyOk = true;
      hotkeyError = null;
    } else {
      hotkeyOk = false;
      hotkeyError = `Could not register ${prettyHotkey(accel)}. Another app may already use it.`;
    }
    return ok;
  } catch (err) {
    hotkeyOk = false;
    hotkeyError = `Could not register ${prettyHotkey(accel)}: ${err.message}`;
    return false;
  }
}

async function requestSaveFromHotkey() {
  const eng = ensureEngine();
  const st = eng.getStatus();
  if (st.state !== 'buffering') {
    const message =
      st.state === 'error'
        ? 'Capture is stopped. Open Zyno to fix the error.'
        : 'The replay buffer is off. Open Zyno and start the buffer first.';
    if (win && !win.isDestroyed() && win.isVisible()) {
      broadcastEvent('toast', { kind: 'warning', title: 'Buffer is off', message });
    } else {
      // Do not steal focus during a game; the notification is enough.
      notify('Zyno — replay buffer is off', message);
    }
    return;
  }
  try {
    await eng.saveClip({});
  } catch (err) {
    const message = (err && err.message) || 'Could not save the clip.';
    if (win && !win.isDestroyed() && win.isVisible()) {
      broadcastEvent('toast', { kind: 'error', title: 'Could not save clip', message });
    } else {
      notify('Zyno — clip not saved', message);
    }
  }
}

// ---------------------------------------------------------------------------
// Window & tray
// ---------------------------------------------------------------------------

function createWindow() {
  if (win && !win.isDestroyed()) return win;
  // Fit small laptop screens (for example 1366×768) without opening under the taskbar.
  let width = 1280;
  let height = 840;
  let minWidth = 1024;
  let minHeight = 700;
  try {
    const area = screen.getPrimaryDisplay().workAreaSize;
    width = Math.min(width, area.width);
    height = Math.min(height, area.height);
    minWidth = Math.min(minWidth, area.width);
    minHeight = Math.min(minHeight, area.height);
  } catch {
    // keep the default size
  }
  const windowOptions = {
    width,
    height,
    minWidth,
    minHeight,
    show: true,
    title: APP_NAME,
    backgroundColor: '#060606',
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
    },
  };
  if (IS_MAC) {
    windowOptions.titleBarStyle = 'hiddenInset';
    windowOptions.trafficLightPosition = { x: 18, y: 13 };
  } else {
    windowOptions.titleBarStyle = 'hidden';
    windowOptions.titleBarOverlay = { color: '#060606', symbolColor: '#979797', height: 40 };
  }

  win = new BrowserWindow(windowOptions);
  logLine('window created');
  win.once('ready-to-show', () => logLine('page ready'));
  win.webContents.on('did-fail-load', (_event, code, desc, url) => logLine(`page failed to load: ${code} ${desc} ${url}`));
  win.loadFile(path.join(__dirname, '..', 'src', 'index.html')).catch((err) => {
    logLine(`loadFile failed: ${(err && err.stack) || err}`);
  });
  win.on('close', (event) => {
    if (!isQuitting && settings && settings.closeToTray && tray) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  // Keep external navigation out of the app window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  return win;
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  if (tray) return;
  try {
    let image = nativeImage.createFromPath(trayIconPath);
    if (image.isEmpty()) return;
    const size = process.platform === 'win32' ? 16 : 22;
    image = image.resize({ width: size, height: size, quality: 'best' });
    trayIcon = image;
    tray = new Tray(trayIcon);
    tray.setToolTip('Zyno — Game clipper');
    tray.on('click', () => {
      if (win && win.isVisible()) win.hide();
      else showWindow();
    });
    updateTray();
  } catch (err) {
    tray = null;
    console.error('[zyno] Tray is not available:', err.message);
  }
}

async function toggleBufferFromTray() {
  try {
    const eng = ensureEngine();
    if (eng.isActive()) await eng.stop();
    else await eng.start();
  } catch {
    // status event reports the error
  }
}

function updateTray() {
  if (!tray) return;
  try {
    const st = engine ? engine.getStatus() : { state: 'idle' };
    const active = st.state === 'buffering' || st.state === 'starting';
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Zyno', click: () => showWindow() },
        { type: 'separator' },
        {
          label: `Save clip (${prettyHotkey(settings.hotkey)})`,
          enabled: st.state === 'buffering',
          click: () => requestSaveFromHotkey(),
        },
        { label: active ? 'Stop buffer' : 'Start buffer', click: () => toggleBufferFromTray() },
        { label: 'Open clips folder', click: () => shell.openPath(settings.storageDir).catch(() => {}) },
        { type: 'separator' },
        {
          label: 'Quit Zyno',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ])
    );
  } catch {
    // ignore tray menu failures
  }
}

// ---------------------------------------------------------------------------
// Boot helpers & IPC
// ---------------------------------------------------------------------------

function buildSystemInfo() {
  return {
    platform: process.platform,
    appVersion: app.getVersion(),
    ffmpegOk: !!(caps && caps.ok),
    ffmpegVersion: caps ? caps.version : null,
    ffmpegError: caps ? caps.error || null : null,
    encoders: encoderInfo,
    hasPulse: !!(caps && caps.hasPulse),
    devicesWarning: deviceCache.warning || null,
    defaultClipLengths: [15, 30, 60, 120],
  };
}

/**
 * Create the capture engine lazily. Its constructor probes FFmpeg, which can
 * take seconds on a cold start, so it must never run before the window is up.
 */
function ensureEngine() {
  if (engine) return engine;
  engine = new CaptureEngine({
    ffmpegPath,
    getSettings: () => settings,
    bufferDir,
    thumbDir,
    display: () => engineDisplayInfo(),
  });

  engine.on('status', (status) => {
    broadcastEvent('status', { status: getFullStatus() });
    updateTray();
  });

  engine.on('clip', (clip) => {
    clipsCache.set(clip.id, clip);
    clipsList = [clip, ...clipsList.filter((c) => c.id !== clip.id)];
    const full = withUrls(clip);
    broadcastEvent('clip-saved', { clip: full });
    const focused = win && !win.isDestroyed() && win.isFocused() && win.isVisible();
    if (!focused) {
      const seconds = clip.duration ? `${Math.round(clip.duration)}s ` : '';
      notify('Clip saved', `${seconds}clip saved to ${settings.storageDir}`);
    }
    updateTray();
  });

  return engine;
}

/** List devices, scan clips and probe encoders once; cached for the whole run. */
function startWarmUp() {
  if (!bootReady) {
    bootReady = (async () => {
      if (!caps) {
        caps = getCapabilities(ffmpegPath);
        logLine(`ffmpeg probe ok=${caps.ok} version=${caps.version || 'none'}${caps.error ? ' error=' + caps.error : ''}`);
      }
      ensureEngine();
      await Promise.all([refreshDevices(), refreshClips()]);
      await refreshSources().catch(() => {});
      try {
        encoderInfo = await detectEncoders(ffmpegPath);
      } catch {
        encoderInfo = { available: [], preferred: 'x264', labels: ENCODER_LABELS };
      }
      logLine('warm-up done');
    })();
  }
  return bootReady;
}

let warmUpArmed = false;

/** Start warm-up only after the window has painted, so start-up feels instant. */
function armWarmUp() {
  if (warmUpArmed) return;
  warmUpArmed = true;
  let started = false;
  const begin = () => {
    if (started) return;
    started = true;
    startWarmUp()
      .then(() => broadcastEvent('system-info', { systemInfo: buildSystemInfo() }))
      .catch((err) => logLine(`warm-up failed: ${(err && err.stack) || err}`));
  };
  if (win && !win.isDestroyed()) {
    win.once('ready-to-show', () => setTimeout(begin, 150));
    win.webContents.once('did-finish-load', () => setTimeout(begin, 400));
  }
  const timer = setTimeout(begin, 2000);
  if (timer.unref) timer.unref();
}

function registerIpc() {
  ipcMain.handle('app:bootstrap', async () => {
    await startWarmUp();
    return {
      settings,
      status: getFullStatus(),
      clips: clipsList.map(withUrls),
      devices: deviceCache,
      sources: sourceCache,
      systemInfo: buildSystemInfo(),
      hotkeyOk,
      hotkeyError,
    };
  });

  ipcMain.handle('settings:update', async (_event, patch) => applySettingsPatch(patch));

  ipcMain.handle('capture:start', async () => {
    try {
      await ensureEngine().start();
      return { ok: true, status: getFullStatus() };
    } catch (err) {
      return { ok: false, error: err.message || 'Could not start the buffer.', status: getFullStatus() };
    }
  });

  ipcMain.handle('capture:stop', async () => {
    try {
      await ensureEngine().stop();
      return { ok: true, status: getFullStatus() };
    } catch (err) {
      return { ok: false, error: err.message || 'Could not stop the buffer.', status: getFullStatus() };
    }
  });

  ipcMain.handle('capture:save', async () => {
    try {
      const clip = await ensureEngine().saveClip({});
      return { ok: true, clip: withUrls(clip) };
    } catch (err) {
      return { ok: false, error: err.message || 'Could not save the clip.' };
    }
  });

  ipcMain.handle('storage:choose', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose where Zyno saves clips',
      defaultPath: settings.storageDir,
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Use this folder',
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { ok: true, canceled: true, settings };
    }
    const result = await applySettingsPatch({ storageDir: res.filePaths[0] });
    return { ...result, canceled: false };
  });

  ipcMain.handle('storage:open', async () => {
    try {
      await fsp.mkdir(settings.storageDir, { recursive: true });
      const err = await shell.openPath(settings.storageDir);
      return { ok: !err, error: err || null };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('devices:refresh', async () => {
    const devices = await refreshDevices();
    return { ok: true, devices };
  });

  ipcMain.handle('sources:list', async () => {
    try {
      const sources = await refreshSources();
      return { ok: true, sources };
    } catch (err) {
      return { ok: false, error: err.message || 'Could not list screens and windows.', sources: sourceCache };
    }
  });

  // One preview frame of what Zyno captures. While the buffer runs, the frame
  // comes from the buffer itself (almost free). Otherwise it is a screen or
  // window snapshot from Electron.
  ipcMain.handle('preview:frame', async () => {
    try {
      if (engine) {
        const st = engine.getStatus();
        if (st.state === 'buffering') {
          const frame = await engine.getPreviewFrame();
          if (frame && frame.jpeg) {
            return { ok: true, source: 'buffer', name: 'Buffer', dataUrl: `data:image/jpeg;base64,${frame.jpeg.toString('base64')}` };
          }
        }
      }
      const cap = (settings && settings.capture) || {};
      const windowMode = cap.mode === 'window' && process.platform === 'win32';
      if (windowMode) {
        const wanted = String(cap.windowTitle || '');
        if (!wanted) return { ok: false, error: 'Pick a window first, or switch the capture source to Screen.' };
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 960, height: 540 }, fetchWindowIcons: false });
        const src = sources.find((s) => s.name === wanted);
        if (!src) return { ok: false, error: 'Could not find the window. Keep it open and visible, then try again.' };
        const jpg = src.thumbnail.toJPEG(72);
        if (!jpg || !jpg.length) return { ok: false, error: 'The window preview is empty. Keep the window visible and try again.' };
        return { ok: true, source: 'live', name: src.name || wanted, dataUrl: `data:image/jpeg;base64,${jpg.toString('base64')}` };
      }
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 960, height: 540 }, fetchWindowIcons: false });
      if (!sources.length) return { ok: false, error: 'No screen was found for preview.' };
      let src = null;
      if (cap.screenId && cap.screenId !== 'primary') {
        src = sources.find((s) => String(s.display_id) === String(cap.screenId)) || null;
      } else {
        let primaryId = '';
        try {
          primaryId = String(screen.getPrimaryDisplay().id);
        } catch {
          primaryId = '';
        }
        src = sources.find((s) => String(s.display_id) === primaryId) || null;
      }
      if (!src) src = sources[0];
      const jpg = src.thumbnail.toJPEG(72);
      if (!jpg || !jpg.length) return { ok: false, error: 'The screen preview is empty. Check screen recording permission.' };
      return { ok: true, source: 'live', name: src.name || 'Screen', dataUrl: `data:image/jpeg;base64,${jpg.toString('base64')}` };
    } catch (err) {
      return { ok: false, error: err.message || 'Could not read the screen for preview.' };
    }
  });

  ipcMain.handle('clips:list', async () => {
    const clips = await refreshClips();
    return { ok: true, clips: clips.map(withUrls) };
  });

  ipcMain.handle('clips:reveal', async (_event, id) => {
    const clip = clipsCache.get(id);
    if (!clip) return { ok: false, error: 'Clip not found.' };
    if (!isPathInside(clip.path, settings.storageDir)) return { ok: false, error: 'Clip is outside the clips folder.' };
    try {
      shell.showItemInFolder(clip.path);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('clips:delete', async (_event, id) => {
    const clip = clipsCache.get(id);
    if (!clip) return { ok: false, error: 'Clip not found.' };
    if (!isZynoClipName(clip.name) || !isPathInside(clip.path, settings.storageDir)) {
      return { ok: false, error: 'This file cannot be deleted from Zyno.' };
    }
    try {
      await removeClipFiles(clip, thumbDir);
      clipsCache.delete(id);
      clipsList = clipsList.filter((c) => c.id !== id);
      broadcastEvent('clips', { clips: clipsList.map(withUrls) });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Could not delete the clip: ${err.message}` };
    }
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  initLog();
  logLine(`boot start: Zyno ${app.getVersion()} on ${process.platform} (Electron ${process.versions.electron})`);
  if (process.platform === 'win32') app.setAppUserModelId('com.zyno.clipper');

  const root = path.join(__dirname, '..');
  iconPath = path.join(root, 'assets', 'icon.png');
  trayIconPath = path.join(root, 'assets', 'tray.png');

  const userData = app.getPath('userData');
  settingsFile = path.join(userData, 'settings.json');
  thumbDir = path.join(userData, 'thumbnails');
  bufferDir = path.join(userData, 'buffer');

  defaults = defaultSettings(app.getPath('videos'));
  settings = loadSettings(settingsFile, app.getPath('videos'));
  persistSettings();

  // Finding FFmpeg is a few file checks. Probing it is slow and waits for warm-up.
  ffmpegPath = resolveFfmpeg();
  caps = null;
  logLine(`userData=${userData} ffmpeg=${ffmpegPath}`);

  await fsp.mkdir(thumbDir, { recursive: true }).catch(() => {});

  registerMediaProtocol();
  registerIpc();

  // Register the global shortcut before showing the window.
  const ok = tryRegisterHotkey(settings.hotkey);
  if (!ok) {
    console.warn('[zyno] Hotkey could not be registered:', hotkeyError);
  }

  // Show the window first. Everything slow (FFmpeg probes, device and clip
  // scans, the window list) runs after the window is on screen.
  createWindow();
  createTray();
  logLine('boot ready, window shown');

  // Keep the screen list fresh when monitors are plugged in or rearranged.
  try {
    const onDisplayChange = () => {
      refreshSources().catch(() => {});
    };
    screen.on('display-added', onDisplayChange);
    screen.on('display-removed', onDisplayChange);
    screen.on('display-metrics-changed', onDisplayChange);
  } catch {
    // display events are optional
  }

  armWarmUp();
}

process.on('uncaughtException', (err) => {
  initLog();
  logLine(`uncaught exception: ${(err && err.stack) || err}`);
  if (app.isReady()) {
    try {
      dialog.showErrorBox('Zyno hit an error', String((err && err.message) || err));
    } catch {
      // ignore
    }
  } else {
    app.exit(1);
  }
});

process.on('unhandledRejection', (reason) => {
  initLog();
  logLine(`unhandled rejection: ${(reason && reason.stack) || reason}`);
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAck(askedAt, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (readAckTime() >= askedAt) return true;
    await sleep(120);
  }
  return readAckTime() >= askedAt;
}

/** Close old Zyno processes (not this one) that cannot show their window. */
function killOtherInstances() {
  if (process.platform !== 'win32') return;
  try {
    const res = spawnSync('taskkill', ['/F', '/IM', 'Zyno.exe', '/FI', `PID ne ${process.pid}`], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const out = `${res.stdout || ''} ${res.stderr || ''}`.replace(/\s+/g, ' ').trim();
    logLine(`taskkill status=${res.status} ${out}`);
  } catch (err) {
    logLine(`taskkill failed: ${(err && err.message) || err}`);
  }
}

/** A second start: ask the running Zyno to show itself; if it cannot, replace it. */
async function handleSecondLaunch() {
  initLog();
  logLine('another Zyno is already running; asking it to show its window');
  const askedAt = Date.now() - 100;
  const answered = await waitForAck(askedAt, 1500);
  if (answered) {
    logLine('the running Zyno answered; closing this copy');
    app.quit();
    return;
  }
  logLine('the running Zyno did not answer; closing it and opening a new window');
  killOtherInstances();
  await sleep(600);
  const lockAgain = app.requestSingleInstanceLock();
  logLine(`lock after closing the old instance: ${lockAgain}`);
  startPrimary();
}

function startPrimary() {
  app.on('second-instance', () => {
    logLine('second instance launched; showing the window');
    writeAckTime();
    showWindow();
  });

  app.whenReady().then(boot).catch((err) => {
    logLine(`boot failed: ${(err && err.stack) || err}`);
    console.error('[zyno] Boot failed:', err);
    dialog.showErrorBox('Zyno could not start', String((err && err.stack) || err));
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else {
      showWindow();
    }
  });

  app.on('window-all-closed', () => {
    // With "close to tray" enabled the window is only hidden, so this fires
    // only when the user really closes Zyno or tray support is missing.
    if (!IS_MAC) app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  });

  app.on('will-quit', () => {
    try {
      globalShortcut.unregisterAll();
    } catch {
      // ignore
    }
    if (engine) engine.killNow();
    if (tray) {
      try {
        tray.destroy();
      } catch {
        // ignore
      }
      tray = null;
    }
  });
}

const gotLock = app.requestSingleInstanceLock();
logLine(`single instance lock: ${gotLock}`);
if (gotLock) {
  startPrimary();
} else {
  handleSecondLaunch().catch((err) => {
    logLine(`second launch handling failed: ${(err && err.stack) || err}`);
    app.quit();
  });
}
