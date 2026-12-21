'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, globalShortcut, Tray, Menu, nativeImage, Notification, screen, protocol } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');

const { resolveFfmpeg, getCapabilities } = require('./ffmpeg');
const { CaptureEngine } = require('./capture');
const {
  defaultSettings,
  normalizeSettings,
  deepMerge,
  loadSettings,
  saveSettings,
} = require('./settings');
const { scanClips } = require('./clips');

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
let bootReady = null;

let clipsList = [];
const clipsCache = new Map();

let hotkeyOk = true;
let hotkeyError = null;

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
  let width = 560;
  let height = 680;
  let minWidth = 480;
  let minHeight = 500;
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
  win.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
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
    ffmpegError: caps ? caps.error || null : null,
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
      if (!caps) caps = getCapabilities(ffmpegPath);
      ensureEngine();
      await refreshClips();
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
    startWarmUp().catch(() => {});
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
      systemInfo: buildSystemInfo(),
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

  ipcMain.handle('storage:open', async () => {
    try {
      await fsp.mkdir(settings.storageDir, { recursive: true });
      const err = await shell.openPath(settings.storageDir);
      return { ok: !err, error: err || null };
    } catch (err) {
      return { ok: false, error: err.message };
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

}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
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

  await fsp.mkdir(thumbDir, { recursive: true }).catch(() => {});

  registerMediaProtocol();
  registerIpc();

  // Register the global shortcut before showing the window.
  const ok = tryRegisterHotkey(settings.hotkey);
  if (!ok) {
    console.warn('[zyno] Hotkey could not be registered:', hotkeyError);
  }

  // Show the window first. Everything slow (the FFmpeg probe and the clip
  // scan) runs after the window is on screen.
  createWindow();
  createTray();

  armWarmUp();
}

process.on('uncaughtException', (err) => {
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

function startPrimary() {
  app.on('second-instance', () => {
    showWindow();
  });

  app.whenReady().then(boot).catch((err) => {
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

if (app.requestSingleInstanceLock()) {
  startPrimary();
} else {
  app.quit();
}
