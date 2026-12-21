import { icon, hydrateIcons, setIcon } from './icons.js';
import * as fmt from './format.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = fmt.escapeHtml;

const ENCODER_LABELS = {
  x264: 'CPU · x264',
  nvenc: 'NVIDIA NVENC',
  qsv: 'Intel Quick Sync',
  amf: 'AMD AMF',
  videotoolbox: 'Apple VideoToolbox',
  vaapi: 'VA-API',
};

const PREVIEW_COPY = {
  off: { icon: 'monitor-off', title: 'Preview is off', text: 'Turn it on to see what Zyno captures before you clip.', btn: 'Enable preview' },
  loading: { icon: 'monitor', title: 'Starting preview…', text: 'Reading your capture source. Preview is for your eyes only and is never added to clips.', btn: null },
  error: { icon: 'alert', title: 'Preview unavailable', text: '', btn: 'Try again' },
};

const state = {
  bridge: null,
  demo: false,
  initialized: false,
  settings: null,
  status: null,
  clips: [],
  devices: { microphones: [], systemAudio: [], warning: null, pulseUnavailable: false },
  sources: { screens: [], windows: [], windowsError: null },
  systemInfo: null,
  hotkeyOk: true,
  hotkeyError: null,
  view: 'library',
  busy: false,
  recordingShortcut: false,
  activeClip: null,
  confirmResolve: null,
  sliderTimers: {},
  savedTimer: null,
  ticker: null,
  toastSeq: 0,
  preview: {
    enabled: false,
    mode: 'off',
    source: 'live',
    running: false,
    busy: false,
    timer: null,
    token: 0,
    lastError: '',
  },
};

function platform() {
  return (state.systemInfo && state.systemInfo.platform) || 'win32';
}

function pretty(accel) {
  return fmt.prettyHotkey(accel, platform());
}

function normalizeDevices(devices) {
  const d = devices || {};
  return {
    microphones: Array.isArray(d.microphones) ? d.microphones : [],
    systemAudio: Array.isArray(d.systemAudio) ? d.systemAudio : [],
    screens: Array.isArray(d.screens) ? d.screens : [],
    warning: d.warning || null,
    pulseUnavailable: !!d.pulseUnavailable,
  };
}

function normalizeSources(sources) {
  const s = sources || {};
  return {
    screens: Array.isArray(s.screens) ? s.screens : [],
    windows: Array.isArray(s.windows) ? s.windows : [],
    windowsError: s.windowsError || null,
  };
}

/** Current capture target from settings, with safe defaults. */
function captureSettings() {
  const c = (state.settings && state.settings.capture) || {};
  return {
    mode: c.mode === 'window' ? 'window' : 'screen',
    screenId: c.screenId || 'primary',
    windowTitle: c.windowTitle || '',
    windowApp: c.windowApp || '',
  };
}

function currentScreen() {
  const cap = captureSettings();
  const screens = state.sources.screens || [];
  if (cap.screenId && cap.screenId !== 'primary') {
    const hit = screens.find((s) => String(s.id) === String(cap.screenId));
    if (hit) return hit;
  }
  return screens.find((s) => s.primary) || screens[0] || null;
}

function currentWindow() {
  const cap = captureSettings();
  const windows = state.sources.windows || [];
  const hit = windows.find((w) => w.title === cap.windowTitle);
  if (hit) return hit;
  return cap.windowTitle ? { title: cap.windowTitle, app: cap.windowApp || 'Window' } : null;
}

/** Short label for the capture target, for example "SCREEN · DISPLAY 1". */
function sourceLabel() {
  const cap = captureSettings();
  if (cap.mode === 'window') {
    const w = currentWindow();
    if (!w) return 'WINDOW · NONE';
    return `WINDOW · ${truncate(w.app || w.title, 22).toUpperCase()}`;
  }
  const s = currentScreen();
  if (!s) return 'SCREEN';
  const name = String(s.name || 'Display').replace(/\s*·\s*Primary/i, '');
  return `SCREEN · ${name.toUpperCase()}`;
}

/** Small stable hex tag for the current buffer session (visual flavor only). */
function shortHash(input) {
  let h = 0x811c9dc5;
  const text = String(input ?? '');
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function sessionHash() {
  const st = state.status || {};
  if (st.state !== 'buffering' || !st.startedAt) return null;
  return shortHash(`${st.startedAt}|${st.method || ''}|${st.encoder || ''}|${sourceLabel()}`).slice(0, 6);
}

function encoderShort(id) {
  if (!id || id === 'auto') return 'AUTO';
  return String(id).toUpperCase();
}

// Capture path shown next to the encoder while buffering. Handy on Windows to
// see whether the fast DXGI path or the GDI fallback started.
const METHOD_LABELS = {
  ddagrab: 'DXGI',
  gdigrab: 'GDI',
  'gdigrab-window': 'GDI WIN',
  x11grab: 'X11',
  avfoundation: 'AVF',
  test: 'TEST',
};

function methodShort(method) {
  return METHOD_LABELS[method] || '';
}

function fallbackSystemInfo() {
  return {
    platform: state.bridge && state.bridge.platform ? state.bridge.platform : 'win32',
    appVersion: '1.1.1',
    ffmpegOk: true,
    ffmpegVersion: '',
    ffmpegError: null,
    encoders: { available: [], preferred: 'x264', labels: {} },
    hasPulse: false,
    devicesWarning: null,
  };
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

function dismissToast(el) {
  if (!el || el.classList.contains('is-leaving')) return;
  el.classList.add('is-leaving');
  setTimeout(() => el.remove(), 180);
}

function showToast({ kind = 'info', title = 'Zyno', message = '', clip = null, action = null }) {
  const wrap = $('#toasts');
  if (!wrap) return;
  while (wrap.children.length >= 4) wrap.firstElementChild.remove();

  const el = document.createElement('div');
  el.className = `toast is-${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');

  const iconName = { success: 'check', error: 'alert', warning: 'alert', info: 'info' }[kind] || 'info';
  if (clip && clip.thumbUrl) {
    const img = document.createElement('img');
    img.className = 'toast-thumb';
    img.alt = '';
    img.src = clip.thumbUrl;
    el.appendChild(img);
  } else {
    const ico = document.createElement('span');
    ico.className = 'toast-icon';
    ico.innerHTML = icon(iconName, 15);
    el.appendChild(ico);
  }

  const body = document.createElement('div');
  body.className = 'toast-body';
  const t = document.createElement('div');
  t.className = 'toast-title';
  t.textContent = title;
  body.appendChild(t);
  if (message) {
    const m = document.createElement('div');
    m.className = 'toast-msg';
    m.textContent = message;
    body.appendChild(m);
  }
  if (action && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label || 'Open';
    btn.addEventListener('click', () => {
      try {
        action.onClick();
      } finally {
        dismissToast(el);
      }
    });
    body.appendChild(btn);
  }
  el.appendChild(body);

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Dismiss');
  close.innerHTML = icon('x', 14);
  close.addEventListener('click', () => dismissToast(el));
  el.appendChild(close);

  wrap.appendChild(el);
  const ttl = kind === 'error' ? 7500 : kind === 'success' ? 5600 : 4800;
  const timer = setTimeout(() => dismissToast(el), ttl);
  close.addEventListener('click', () => clearTimeout(timer));
  return el;
}

function showClipSavedToast(clip) {
  const folder = String(state.settings.storageDir).split(/[\\/]/).filter(Boolean).pop() || state.settings.storageDir;
  showToast({
    kind: 'success',
    title: 'Clip saved',
    message: `${fmt.formatDuration(clip.duration)} · ${fmt.formatBytes(clip.size)} · saved to ${folder}`,
    clip,
    action: { label: 'Open clip', onClick: () => openClip(clip.id) },
  });
}

// ---------------------------------------------------------------------------
// Settings helpers
// ---------------------------------------------------------------------------

function setSwitch(el, on) {
  if (el) el.setAttribute('aria-checked', on ? 'true' : 'false');
}

function setSegmented(container, attr, value) {
  if (!container) return;
  for (const btn of $$('button', container)) {
    btn.classList.toggle('is-active', String(btn.dataset[attr]) === String(value));
  }
}

function flashSaved() {
  const badge = $('#savedBadge');
  if (!badge) return;
  badge.classList.add('is-flash');
  const span = badge.querySelector('span:last-child');
  if (span) span.textContent = 'Saved';
  clearTimeout(state.savedTimer);
  state.savedTimer = setTimeout(() => {
    badge.classList.remove('is-flash');
    if (span) span.textContent = 'Saved automatically';
  }, 1300);
}

async function applySettings(patch, { flash = true } = {}) {
  let res;
  try {
    res = await state.bridge.updateSettings(patch);
  } catch (err) {
    showToast({ kind: 'error', title: 'Setting not saved', message: String((err && err.message) || err) });
    return { ok: false, error: String((err && err.message) || err) };
  }
  if (res && res.settings) state.settings = res.settings;
  if (res && res.status) {
    state.status = res.status;
    state.hotkeyOk = res.status.hotkeyOk !== false;
    state.hotkeyError = res.status.hotkeyError || null;
  }
  updateChrome();
  syncSettingsForm();
  if (res && res.ok) {
    if (flash) flashSaved();
  } else {
    showToast({ kind: 'error', title: 'Setting not changed', message: (res && res.error) || 'Could not save that setting.' });
  }
  return res;
}

function populateEncoderSelect() {
  const sel = $('#setEncoder');
  if (!sel || !state.settings) return;
  const info = (state.systemInfo && state.systemInfo.encoders) || { available: [], preferred: 'x264', labels: {} };
  const labelFor = (id) => (info.labels && info.labels[id]) || ENCODER_LABELS[id] || id;
  const current = state.settings.encoder;
  const options = [
    { value: 'auto', label: info.preferred && info.preferred !== 'x264' ? `Automatic · ${labelFor(info.preferred)}` : 'Automatic · CPU x264' },
    { value: 'x264', label: 'CPU · x264 (works everywhere)' },
  ];
  for (const id of info.available || []) {
    if (id !== 'x264') options.push({ value: id, label: labelFor(id) });
  }
  if (!options.some((o) => o.value === current)) {
    options.push({ value: current, label: `${labelFor(current)} (unavailable)` });
  }
  sel.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
  sel.value = current;
}

function syncEncoderInfo() {
  const el = $('#encoderInfo');
  if (!el || !state.settings) return;
  const info = (state.systemInfo && state.systemInfo.encoders) || { available: [], preferred: 'x264' };
  const labelFor = (id) => ENCODER_LABELS[id] || id;
  const chosen = state.settings.encoder;
  const available = info.available || [];
  el.classList.remove('is-warn');
  if (chosen !== 'auto' && chosen !== 'x264' && !available.includes(chosen)) {
    el.textContent = `${labelFor(chosen)} is not available on this PC, so Zyno will use CPU x264 instead.`;
    el.classList.add('is-warn');
  } else if (chosen === 'auto') {
    if (info.preferred && info.preferred !== 'x264') {
      const extra = available.length > 1 ? ` (also found: ${available.filter((e) => e !== info.preferred).map(labelFor).join(', ')})` : '';
      el.textContent = `Automatic is using ${labelFor(info.preferred)}. Hardware encoding keeps CPU load low while you play.${extra}`;
    } else {
      el.textContent = 'No hardware encoder was found. Zyno uses CPU x264, which works on every PC.';
    }
  } else if (chosen === 'x264') {
    el.textContent = 'CPU x264 works on every PC. It uses more CPU than hardware encoding, so try a lower preset if a game stutters.';
  } else {
    el.textContent = `${labelFor(chosen)} hardware encoding is ready. It keeps CPU load low while you play.`;
  }
}

function truncate(text, max = 58) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function fillDeviceSelect(select, list, current) {
  if (!select) return;
  const options = [{ id: 'auto', label: 'Automatic (first available)' }];
  for (const d of list) options.push({ id: d.id, label: truncate(d.label || d.id, 60) });
  if (current && current !== 'auto' && !list.some((d) => d.id === current)) {
    options.push({ id: current, label: `${truncate(current, 48)} (not found)` });
  }
  select.innerHTML = options.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
  select.value = current || 'auto';
}

function audioNoteInfo() {
  const si = state.systemInfo || {};
  const dev = state.devices;
  if (si.ffmpegOk === false) {
    return { cls: 'field-note is-error', text: 'FFmpeg is not available, so capture is off. Run npm install (and npm run setup:ffmpeg on Linux), then restart Zyno.' };
  }
  if (platform() === 'linux' && (dev.pulseUnavailable || si.hasPulse === false)) {
    return {
      cls: 'field-note is-warn',
      text: 'This FFmpeg build has no PulseAudio input. Run “npm run setup:ffmpeg”, then restart Zyno to capture system audio on Linux.',
    };
  }
  const sysEmpty = state.settings && state.settings.systemAudio.enabled && dev.systemAudio.length === 0;
  if (platform() === 'win32') {
    return {
      cls: sysEmpty ? 'field-note is-warn' : 'field-note',
      text: 'System audio needs a loopback device. If none is listed, turn on Stereo Mix in Windows sound settings or install VB-Audio Virtual Cable, then press Refresh devices.',
    };
  }
  if (platform() === 'darwin') {
    return {
      cls: sysEmpty ? 'field-note is-warn' : 'field-note',
      text: 'macOS does not share system sound by default. Install BlackHole (free), choose it as the system audio device, then press Refresh devices.',
    };
  }
  return {
    cls: sysEmpty ? 'field-note is-warn' : 'field-note',
    text: 'System audio uses your PulseAudio/PipeWire monitor source. If no device is listed, pick a monitor under System Sound settings, then press Refresh devices.',
  };
}

function syncAudioForm() {
  if (!state.settings) return;
  const s = state.settings;
  const sysOn = s.systemAudio.enabled;
  const micOn = s.mic.enabled;
  setSwitch($('#sysEnabled'), sysOn);
  setSwitch($('#micEnabled'), micOn);
  $('#sysBlock').classList.toggle('is-off', !sysOn);
  $('#micBlock').classList.toggle('is-off', !micOn);
  fillDeviceSelect($('#sysDevice'), state.devices.systemAudio, s.systemAudio.device);
  fillDeviceSelect($('#micDevice'), state.devices.microphones, s.mic.device);
  $('#sysDevice').disabled = !sysOn;
  $('#sysVolume').disabled = !sysOn;
  $('#micDevice').disabled = !micOn;
  $('#micVolume').disabled = !micOn;
  $('#sysVolume').value = String(s.systemAudio.volume);
  $('#micVolume').value = String(s.mic.volume);
  $('#sysVolumeVal').textContent = `${s.systemAudio.volume}%`;
  $('#micVolumeVal').textContent = `${s.mic.volume}%`;
  const note = audioNoteInfo();
  const el = $('#audioNote');
  el.className = note.cls;
  el.textContent = note.text;
}

function syncHotkeyForm() {
  if (!state.settings) return;
  $('#sideHotkey').textContent = pretty(state.settings.hotkey);
  $('#saveHotkey').textContent = pretty(state.settings.hotkey);
  if (state.recordingShortcut) return;
  $('#hotkeyDisplay').textContent = pretty(state.settings.hotkey);
  $('#hotkeyBtnLabel').textContent = 'Click, then press your keys';
  const hint = $('#hotkeyHint');
  if (!state.hotkeyOk) {
    hint.textContent = state.hotkeyError || `Could not register ${pretty(state.settings.hotkey)}. Pick another shortcut or use the Save clip button.`;
    hint.className = 'field-note is-error';
  } else {
    hint.textContent = 'Uses a global shortcut. Pick keys other apps do not use.';
    hint.className = 'field-note';
  }
}

function syncTechInfo() {
  const si = state.systemInfo || {};
  const info = si.encoders || {};
  const enc = (info.available && info.available.length ? info.available.map((e) => ENCODER_LABELS[e] || e).join(', ') : 'CPU x264 only');
  const ff = si.ffmpegVersion ? `FFmpeg ${String(si.ffmpegVersion).split(' ')[0]}` : 'FFmpeg';
  $('#techInfo').textContent = `Zyno ${si.appVersion || '1.1.1'} · ${ff} · Hardware encoders: ${enc}`;
  const banner = $('#ffmpegBanner');
  if (si.ffmpegOk === false) {
    banner.hidden = false;
    $('#ffmpegBannerText').textContent = `FFmpeg is not working: ${si.ffmpegError || 'binary not found'}. Run npm install and restart Zyno.`;
  } else {
    banner.hidden = true;
  }
}

function syncCaptureSourceForm() {
  if (!state.settings) return;
  const cap = captureSettings();
  const canWindow = platform() === 'win32';
  const seg = $('#captureModeSeg');
  if (seg) {
    setSegmented(seg, 'mode', cap.mode);
    for (const btn of $$('button', seg)) {
      if (btn.dataset.mode === 'window') {
        btn.disabled = !canWindow;
        btn.title = canWindow ? 'Record one window only' : 'Window capture works on Windows only';
      }
    }
  }
  const aside = $('#captureSourceAside');
  if (aside) aside.textContent = cap.mode === 'window' ? 'Window' : 'Screen';
  const sel = $('#captureSourceSelect');
  if (!sel) return;
  const note = $('#captureSourceNote');
  const screens = state.sources.screens || [];
  const windows = state.sources.windows || [];
  const options = [];
  let value = '';

  if (cap.mode === 'window' && canWindow) {
    for (const w of windows) options.push({ value: w.title, label: truncate(`${w.app} — ${w.title}`, 60) });
    value = cap.windowTitle;
    if (value && !windows.some((w) => w.title === value)) {
      options.push({ value, label: `${truncate(value, 46)} (not found)` });
    }
    if (!options.length) {
      options.push({ value: '', label: state.sources.windowsError ? 'Could not list windows — press Refresh' : 'No windows found — press Refresh' });
    }
    if (note) {
      const ready = options.some((o) => o.value);
      note.className = ready ? 'field-note' : 'field-note is-warn';
      note.textContent = ready
        ? 'Records only this window. Keep it open and visible. If the clip is black, pick Screen instead.'
        : 'Open the game or app you want to record, then press Refresh.';
    }
  } else {
    for (const s of screens) {
      const dims = s.width && s.height ? ` (${s.width}×${s.height})` : '';
      options.push({ value: String(s.id), label: truncate(`${s.name || 'Display'}${dims}`, 60) });
    }
    if (!options.length) options.push({ value: 'primary', label: 'Primary display' });
    const cur = currentScreen();
    value = cur ? String(cur.id) : options[0].value;
    if (cap.screenId && cap.screenId !== 'primary' && !screens.some((s) => String(s.id) === String(cap.screenId))) {
      options.push({ value: String(cap.screenId), label: `${truncate(cap.screenId, 22)} (not connected)` });
      value = String(cap.screenId);
    }
    if (note) {
      note.className = 'field-note';
      note.textContent = canWindow
        ? 'Records this whole screen. Pick Window to record one app only.'
        : 'Records this whole screen.';
    }
  }

  sel.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
  sel.value = value;
  sel.disabled = !options.some((o) => o.value);
}

async function refreshSources({ silent = false } = {}) {
  const btn = $('#refreshSourcesBtn');
  if (btn) btn.classList.add('is-spinning');
  try {
    const res = await state.bridge.listSources();
    if (res && res.sources) {
      state.sources = normalizeSources(res.sources);
    } else if (res && res.error && !silent) {
      showToast({ kind: 'warning', title: 'Could not refresh sources', message: res.error });
    }
  } catch (err) {
    if (!silent) showToast({ kind: 'warning', title: 'Could not refresh sources', message: String((err && err.message) || err) });
  } finally {
    if (btn) setTimeout(() => btn.classList.remove('is-spinning'), 300);
    syncCaptureSourceForm();
    updateChrome();
  }
  return state.sources;
}

async function setCaptureMode(mode) {
  if (mode !== 'screen' && mode !== 'window') return;
  const cap = captureSettings();
  if (cap.mode === mode) return;
  if (mode === 'window') {
    if (platform() !== 'win32') {
      showToast({ kind: 'info', title: 'Window capture', message: 'Window capture works on Windows only. Pick a screen instead.' });
      return;
    }
    if (!state.sources.windows.length) await refreshSources({ silent: true });
    if (!state.sources.windows.length) {
      syncCaptureSourceForm();
      showToast({
        kind: 'warning',
        title: 'No windows found',
        message: state.sources.windowsError || 'Open the game or app you want to record, then press Refresh and try again.',
      });
      return;
    }
    const pick = state.sources.windows.find((w) => w.title === cap.windowTitle) || state.sources.windows[0];
    await applySettings({ capture: { mode: 'window', windowTitle: pick.title, windowApp: pick.app } });
  } else {
    await applySettings({ capture: { mode: 'screen' } });
  }
  updateChrome();
}

async function setCaptureSource(value) {
  const cap = captureSettings();
  if (cap.mode === 'window') {
    const win = (state.sources.windows || []).find((w) => w.title === value);
    await applySettings({ capture: { windowTitle: value, windowApp: win ? win.app : '' } });
  } else {
    await applySettings({ capture: { screenId: value || 'primary' } });
  }
  updateChrome();
}

function syncSettingsForm() {
  if (!state.settings) return;
  const s = state.settings;
  syncCaptureSourceForm();
  $('#storagePath').textContent = s.storageDir;
  $('#storagePath').title = s.storageDir;
  setSegmented($('#setClipLengthSeg'), 'seconds', s.clipLength);
  setSegmented($('#setFpsSeg'), 'fps', s.fps);
  for (const btn of $$('#qualityGrid .quality-option')) {
    btn.classList.toggle('is-active', btn.dataset.quality === s.quality);
  }
  $('#setResolution').value = s.resolution;
  populateEncoderSelect();
  setSwitch($('#setCursor'), s.cursor);
  setSwitch($('#setTray'), s.closeToTray);
  syncEncoderInfo();
  syncAudioForm();
  syncHotkeyForm();
  syncTechInfo();
}

// ---------------------------------------------------------------------------
// Chrome (sidebar, stage, control card)
// ---------------------------------------------------------------------------

function deviceChipState(kind) {
  const s = state.settings;
  const cfg = kind === 'system' ? s.systemAudio : s.mic;
  const list = kind === 'system' ? state.devices.systemAudio : state.devices.microphones;
  const iconOn = kind === 'system' ? 'speaker' : 'mic';
  const iconOff = kind === 'system' ? 'speaker-off' : 'mic-off';
  if (!cfg.enabled) return { on: false, text: 'Off', icon: iconOff };
  let chosen = null;
  if (cfg.device && cfg.device !== 'auto') {
    chosen = list.find((d) => d.id === cfg.device) || null;
    if (!chosen) return { on: false, text: 'Selected device not found', icon: iconOff };
  } else {
    chosen = list[0] || null;
    if (!chosen) return { on: false, text: 'No device found', icon: iconOff };
  }
  return { on: true, text: `On · ${truncate(chosen.label || chosen.id, 34)}`, icon: iconOn };
}

function updateAudioChips() {
  const sys = deviceChipState('system');
  const mic = deviceChipState('mic');
  const chipSys = $('#chipSystem');
  const chipMic = $('#chipMic');
  chipSys.classList.toggle('is-on', sys.on);
  chipMic.classList.toggle('is-on', mic.on);
  setIcon($('#chipSystemIcon'), sys.icon);
  setIcon($('#chipMicIcon'), mic.icon);
  $('#chipSystemVal').textContent = sys.text;
  $('#chipMicVal').textContent = mic.text;
  chipSys.title = `${sys.text} — open audio settings`;
  chipMic.title = `${mic.text} — open audio settings`;
}

function updateStageTag() {
  const mode = state.preview.mode;
  const stage = $('#stage');
  stage.classList.toggle('has-preview', mode === 'live');
  stage.classList.toggle('is-error', mode === 'error');
  let text = 'PREVIEW OFF';
  if (mode === 'live') text = state.preview.source === 'buffer' ? 'BUFFER PREVIEW' : 'LIVE PREVIEW';
  else if (mode === 'error') text = 'PREVIEW ERROR';
  else if (mode === 'loading') text = 'STARTING PREVIEW';
  $('#stageTagText').textContent = text;
  $('#simChip').hidden = !(state.demo && mode === 'live');
}

function updateTimer() {
  const st = state.status || {};
  let clock = '00:00';
  let sideClock = '';
  if (st.state === 'buffering' && st.startedAt) {
    const elapsed = Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000));
    clock = fmt.formatClock(elapsed);
    sideClock = clock;
  } else if (st.state === 'starting') {
    clock = '···';
  }
  $('#sideTime').textContent = sideClock;
  $('#bufferTimer').textContent = clock;
}

function updateBufferDesc() {
  const s = state.settings;
  const st = state.status || {};
  const el = $('#bufferDesc');
  if (st.state === 'buffering') {
    const len = Number(s.clipLength) || 30;
    const elapsed = st.startedAt ? Math.floor((Date.now() - st.startedAt) / 1000) : 0;
    if (elapsed < len) {
      el.textContent = `Buffer filling — ${Math.max(0, elapsed)}s of ${fmt.formatLongSeconds(len)} ready. You can already save a clip.`;
    } else {
      el.textContent = `Holding the last ${fmt.formatLongSeconds(len)}. Press ${pretty(s.hotkey)} after a good moment.`;
    }
  } else if (st.state === 'starting') {
    el.textContent = 'Warming up the capture engine…';
  } else if (st.state === 'error') {
    el.textContent = 'Capture stopped. Fix the warning below, then start the buffer again.';
  } else {
    el.textContent = `Start the buffer to keep the last ${fmt.formatLongSeconds(s.clipLength)} ready.`;
  }
}

function updateCaptureWarning() {
  const st = state.status || {};
  const box = $('#captureWarning');
  const text = $('#captureWarningText');
  let message = '';
  let isError = false;
  if (st.error) {
    message = st.error;
    isError = true;
  } else if (st.warnings && st.warnings.length) {
    message = st.warnings.slice(0, 2).join(' ');
  } else if (state.hotkeyOk === false) {
    message = `Shortcut ${pretty(state.settings.hotkey)} is already in use. Change it in Settings or use the Save clip button.`;
  }
  box.hidden = !message;
  box.classList.toggle('is-error', isError);
  setIcon($('#captureWarningIcon'), 'alert');
  text.textContent = message;
}

function updateChrome() {
  if (!state.settings) return;
  const s = state.settings;
  const st = state.status || {};
  const buffering = st.state === 'buffering';
  const starting = st.state === 'starting';
  const error = st.state === 'error';
  const saving = !!st.saving;

  $('#tbPage').textContent = state.view === 'settings' ? 'Settings' : 'Clips';
  $('#navClipCount').textContent = String(state.clips.length);
  const ledgerIndex = $('#sideIndex');
  if (ledgerIndex) ledgerIndex.textContent = String(state.clips.length).padStart(3, '0');
  $('#clipCountLabel').textContent = `${state.clips.length} clip${state.clips.length === 1 ? '' : 's'} saved`;

  // Terminal ticker + capture target chip
  const encText = encoderShort(st.encoder || s.encoder);
  const methodText = buffering ? methodShort(st.method) : '';
  $('#tbFps').textContent = String(s.fps);
  $('#tbEnc').textContent = encText;
  $('#tbClips').textContent = String(state.clips.length);
  $('#controlEnc').textContent = methodText ? `${encText} · ${methodText}` : encText;
  const cap = captureSettings();
  const aside = $('#captureSourceAside');
  if (aside) aside.textContent = cap.mode === 'window' ? 'Window' : 'Screen';
  $('#stageTargetText').textContent = sourceLabel();
  setIcon($('#stageTargetIcon'), cap.mode === 'window' ? 'window' : 'monitor');
  const hash = sessionHash();
  const hashText = hash ? `0x${hash}` : '0x000000';
  $('#sideHash').textContent = hashText;
  $('#stageHash').textContent = hashText;

  // Sidebar status card
  const side = $('#sideStatus');
  side.classList.toggle('is-buffering', buffering);
  side.classList.toggle('is-starting', starting);
  side.classList.toggle('is-error', error);
  $('#sideState').textContent = buffering ? 'Buffering' : starting ? 'Starting…' : error ? 'Error' : 'Idle';
  $('#sideText').textContent = buffering
    ? `Holding the last ${fmt.formatLongSeconds(s.clipLength)}`
    : starting
      ? 'Warming up the capture engine'
      : error
        ? 'Capture stopped — check the warning'
        : 'Buffer is off';

  // Stage meta
  $('#stageMeta').textContent = `${s.fps} FPS · ${fmt.qualityLabel(s.quality)} · ${fmt.resolutionLabel(s.resolution)}`;

  // Buffer button
  const bb = $('#bufferBtn');
  bb.disabled = starting;
  bb.classList.toggle('is-start', !buffering && !starting);
  bb.classList.toggle('is-stop', buffering);
  setIcon($('#bufferBtnIcon'), buffering ? 'stop' : 'play');
  $('#bufferBtnLabel').textContent = starting ? 'Starting…' : buffering ? 'Stop buffer' : error ? 'Start buffer again' : 'Start buffer';

  // Save button
  const sb = $('#saveBtn');
  sb.disabled = !(buffering && !saving);
  sb.classList.toggle('is-saving', saving);
  $('#saveBtnLabel').textContent = saving ? 'Saving clip…' : 'Save clip';

  // State line
  $('#bufferState').textContent = buffering ? 'Buffering' : starting ? 'Starting' : error ? 'Stopped' : 'Idle';
  $('#bufferState').style.color = buffering ? 'var(--accent)' : error ? 'var(--white)' : 'var(--text)';

  // Clip length
  setSegmented($('#clipLengthSeg'), 'seconds', s.clipLength);
  $('#clipLengthHint').textContent = `last ${fmt.formatLongSeconds(s.clipLength)}`;

  updateAudioChips();
  updateCaptureWarning();
  updateTimer();
  updateBufferDesc();
  updateStageTag();
  syncHotkeyForm();

  if (state.clips.length === 0) renderClips();
}

// ---------------------------------------------------------------------------
// Clips library
// ---------------------------------------------------------------------------

function clipById(id) {
  return state.clips.find((c) => c.id === id) || null;
}

function emptyStateHtml() {
  const buffering = state.status && state.status.state === 'buffering';
  const key = pretty(state.settings.hotkey);
  if (buffering) {
    return `<div class="empty-state">
      <div class="empty-art">${icon('film', 28)}</div>
      <h3>Ready for the first clip</h3>
      <p>Press ${esc(key)} or hit “Save clip” after a good moment. Your clip will show up here right away.</p>
    </div>`;
  }
  return `<div class="empty-state">
    <div class="empty-art">${icon('film', 28)}</div>
    <h3>No clips yet</h3>
    <p>Start the buffer, play your game, then press ${esc(key)} after a good moment. Your saved clips will show up here.</p>
    <button type="button" class="btn primary" data-action="start-buffer">${icon('play', 15)}<span>Start buffer</span></button>
  </div>`;
}

function clipCardHtml(clip) {
  const title = fmt.formatClipTitle(clip);
  const dur = clip.duration != null ? fmt.formatDuration(clip.duration) : '--:--';
  const res = fmt.formatResolution(clip.width, clip.height);
  const meta = [dur, fmt.formatBytes(clip.size), res].filter(Boolean).join(' · ');
  const id = esc(clip.id);
  const hex = String(clip.id || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
  const hashTag = `0x${(hex.length >= 6 ? hex : shortHash(clip.id)).slice(0, 6)}`;
  const thumb = clip.thumbUrl
    ? `<img src="${esc(clip.thumbUrl)}" alt="" loading="lazy">`
    : `<span class="icon">${icon('film', 30)}</span>`;
  return `<article class="clip-card" data-id="${id}">
    <button type="button" class="clip-thumb${clip.thumbUrl ? '' : ' noimg'}" data-action="play" data-id="${id}" aria-label="Play ${esc(title)}" title="${esc(clip.name || title)}">
      ${thumb}
      <span class="clip-hash">${esc(hashTag)}</span>
      <span class="clip-dur">${esc(dur)}</span>
      <span class="clip-play">${icon('play', 18)}</span>
    </button>
    <div class="clip-body">
      <div class="clip-top">
        <button type="button" class="clip-title" data-action="play" data-id="${id}" title="Play clip">${esc(title)}</button>
        <div class="clip-tools">
          <button type="button" class="icon-btn" data-action="reveal" data-id="${id}" title="Show in folder" aria-label="Show in folder">${icon('folder', 16)}</button>
          <button type="button" class="icon-btn danger" data-action="delete" data-id="${id}" title="Delete clip" aria-label="Delete clip">${icon('trash', 16)}</button>
        </div>
      </div>
      <div class="clip-meta">${esc(meta)}</div>
      <div class="clip-when">${esc(fmt.timeAgo(clip.createdAt))}</div>
    </div>
  </article>`;
}

function renderClips() {
  const grid = $('#clipsGrid');
  if (!grid || !state.settings) return;
  if (!state.clips.length) {
    grid.innerHTML = emptyStateHtml();
    hydrateIcons(grid);
    return;
  }
  grid.innerHTML = state.clips.map(clipCardHtml).join('');
  hydrateIcons(grid);
}

async function refreshClips() {
  const btn = $('#refreshClipsBtn');
  btn.classList.add('is-spinning');
  try {
    const res = await state.bridge.listClips();
    if (res && res.ok) {
      state.clips = res.clips || [];
      updateChrome();
      renderClips();
    } else {
      showToast({ kind: 'error', title: 'Could not scan clips', message: (res && res.error) || 'Unknown error.' });
    }
  } catch (err) {
    showToast({ kind: 'error', title: 'Could not scan clips', message: String((err && err.message) || err) });
  } finally {
    setTimeout(() => btn.classList.remove('is-spinning'), 300);
  }
}

async function openStorageFolder() {
  try {
    const res = await state.bridge.openStorageFolder();
    if (!res || !res.ok) {
      showToast({ kind: 'warning', title: 'Open clips folder', message: (res && res.error) || 'Could not open the clips folder.' });
    }
  } catch (err) {
    showToast({ kind: 'warning', title: 'Open clips folder', message: String((err && err.message) || err) });
  }
}

async function revealClip(id) {
  try {
    const res = await state.bridge.revealClip(id);
    if (!res || !res.ok) {
      showToast({ kind: 'warning', title: 'Show in folder', message: (res && res.error) || 'Could not open the clips folder.' });
    }
  } catch (err) {
    showToast({ kind: 'warning', title: 'Show in folder', message: String((err && err.message) || err) });
  }
}

async function chooseStorageFolder() {
  try {
    const res = await state.bridge.chooseStorageFolder();
    if (!res || res.canceled) return;
    if (res.settings) state.settings = res.settings;
    if (res.status) state.status = res.status;
    if (!res.ok) {
      updateChrome();
      syncSettingsForm();
      showToast({ kind: 'warning', title: 'Clips folder', message: res.error || 'Could not use that folder.' });
      return;
    }
    updateChrome();
    syncSettingsForm();
    flashSaved();
    showToast({ kind: 'success', title: 'Clips folder changed', message: `New clips will be saved to ${state.settings.storageDir}` });
  } catch (err) {
    showToast({ kind: 'error', title: 'Clips folder', message: String((err && err.message) || err) });
  }
}

// ---------------------------------------------------------------------------
// Player + confirm dialogs
// ---------------------------------------------------------------------------

function openClip(id) {
  const clip = clipById(id);
  if (!clip) return;
  state.activeClip = clip;
  $('#playerTitle').textContent = fmt.formatClipTitle(clip);
  $('#playerMeta').textContent = [
    clip.duration != null ? fmt.formatDuration(clip.duration) : null,
    fmt.formatBytes(clip.size),
    fmt.formatResolution(clip.width, clip.height),
    fmt.formatFullDate(clip.createdAt),
  ]
    .filter(Boolean)
    .join(' · ');
  const video = $('#playerVideo');
  video.pause();
  if (clip.thumbUrl) video.poster = clip.thumbUrl;
  else video.removeAttribute('poster');
  video.src = clip.url;
  const dlg = $('#playerDialog');
  if (!dlg.open) dlg.showModal();
  const p = video.play();
  if (p && typeof p.catch === 'function') p.catch(() => {});
}

function closePlayer() {
  const dlg = $('#playerDialog');
  if (dlg.open) dlg.close();
}

function askConfirm({ title, message, okLabel = 'Delete' }) {
  return new Promise((resolve) => {
    if (state.confirmResolve) {
      const prev = state.confirmResolve;
      state.confirmResolve = null;
      prev(false);
    }
    state.confirmResolve = resolve;
    $('#confirmTitle').textContent = title;
    $('#confirmMessage').textContent = message;
    $('#confirmOkBtn').textContent = okLabel;
    const dlg = $('#confirmDialog');
    if (!dlg.open) dlg.showModal();
  });
}

function resolveConfirm(value) {
  const resolve = state.confirmResolve;
  state.confirmResolve = null;
  const dlg = $('#confirmDialog');
  if (dlg.open) dlg.close();
  if (resolve) resolve(value);
}

async function deleteClip(id) {
  const clip = clipById(id);
  if (!clip) return;
  const ok = await askConfirm({
    title: 'Delete this clip?',
    message: `“${fmt.formatClipTitle(clip)}” will be removed from your clips folder. This cannot be undone.`,
    okLabel: 'Delete clip',
  });
  if (!ok) return;
  try {
    const res = await state.bridge.deleteClip(id);
    if (!res || !res.ok) {
      showToast({ kind: 'error', title: 'Could not delete clip', message: (res && res.error) || 'Unknown error.' });
      return;
    }
  } catch (err) {
    showToast({ kind: 'error', title: 'Could not delete clip', message: String((err && err.message) || err) });
    return;
  }
  state.clips = state.clips.filter((c) => c.id !== id);
  if (state.activeClip && state.activeClip.id === id) closePlayer();
  updateChrome();
  renderClips();
  showToast({ kind: 'info', title: 'Clip deleted', message: `${fmt.formatClipTitle(clip)} was removed.` });
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

function syncPreviewSwitch() {
  const enabled = !!(state.settings && state.settings.preview.enabled);
  setSwitch($('#previewSwitch'), enabled);
}

function setPreviewMode(mode) {
  const p = state.preview;
  p.mode = mode;
  const stage = $('#stage');
  stage.classList.toggle('has-preview', mode === 'live');
  stage.classList.toggle('is-error', mode === 'error');
  const img = $('#previewImg');
  if (mode !== 'live') {
    img.hidden = true;
    img.removeAttribute('src');
  }
  const copy = PREVIEW_COPY[mode] || PREVIEW_COPY.off;
  setIcon($('#phIcon .icon'), copy.icon);
  $('#phTitle').textContent = copy.title;
  $('#phText').textContent = mode === 'error' ? p.lastError || 'Could not read your capture source.' : copy.text;
  const btn = $('#phBtn');
  btn.hidden = !copy.btn;
  if (copy.btn) btn.textContent = copy.btn;
  updateStageTag();
}

function previewDelay() {
  const st = (state.status && state.status.state) || 'idle';
  // While buffering a new frame comes from the buffer about once a second.
  if (st === 'buffering' || st === 'starting') return 900;
  // Idle window preview grabs thumbnails of every window, so it polls slower.
  return captureSettings().mode === 'window' ? 1100 : 420;
}

function schedulePreview(delay) {
  const p = state.preview;
  if (!p.running) return;
  if (p.timer) clearTimeout(p.timer);
  const token = p.token;
  p.timer = setTimeout(() => {
    if (token !== p.token) return;
    pollPreview();
  }, delay);
}

async function startPreview() {
  const p = state.preview;
  if (p.running) return;
  p.token += 1;
  p.running = true;
  p.enabled = true;
  p.busy = false;
  p.lastError = '';
  setPreviewMode('loading');
  schedulePreview(30);
}

async function pollPreview() {
  const p = state.preview;
  if (!p.running || p.busy) return;
  if (document.hidden) {
    schedulePreview(400);
    return;
  }
  p.busy = true;
  const token = p.token;
  try {
    const frame = await state.bridge.getPreviewFrame();
    if (token !== p.token || !p.running) return;
    if (!frame || !frame.ok || !frame.dataUrl) throw new Error((frame && frame.error) || 'The preview frame is empty.');
    p.lastError = '';
    p.source = frame.source || 'live';
    const img = $('#previewImg');
    if (p.mode !== 'live') {
      img.hidden = false;
      p.mode = 'live';
    }
    img.src = frame.dataUrl;
    updateStageTag();
  } catch (err) {
    if (token !== p.token) return;
    p.lastError = (err && err.message) || 'Preview failed.';
    p.running = false;
    p.enabled = false;
    if (p.timer) clearTimeout(p.timer);
    p.timer = null;
    setPreviewMode('error');
    return;
  } finally {
    p.busy = false;
  }
  if (token === p.token && p.running) schedulePreview(previewDelay());
}

function stopPreview() {
  const p = state.preview;
  p.token += 1;
  p.running = false;
  p.busy = false;
  p.enabled = false;
  if (p.timer) clearTimeout(p.timer);
  p.timer = null;
  setPreviewMode('off');
}

function togglePreview(on) {
  state.settings.preview.enabled = !!on;
  syncPreviewSwitch();
  if (on) {
    startPreview();
  } else {
    stopPreview();
  }
  state.bridge
    .updateSettings({ preview: { enabled: !!on } })
    .then((res) => {
      if (res && res.ok && res.settings) state.settings = res.settings;
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Buffer + hotkey recording
// ---------------------------------------------------------------------------

async function toggleBuffer() {
  const st = (state.status && state.status.state) || 'idle';
  if (st === 'starting') return;
  try {
    if (st === 'buffering') {
      const res = await state.bridge.stopBuffer();
      if (!res || !res.ok) showToast({ kind: 'error', title: 'Could not stop the buffer', message: (res && res.error) || 'Unknown error.' });
    } else {
      const res = await state.bridge.startBuffer();
      if (!res || !res.ok) showToast({ kind: 'error', title: 'Could not start the buffer', message: (res && res.error) || 'Unknown error.' });
    }
  } catch (err) {
    showToast({ kind: 'error', title: 'Capture error', message: String((err && err.message) || err) });
  }
}

async function saveClip() {
  const st = state.status || {};
  if (st.state !== 'buffering' || st.saving) return;
  state.status = { ...st, saving: true };
  updateChrome();
  try {
    const res = await state.bridge.saveClip();
    if (!res || !res.ok) {
      if (state.status) state.status.saving = false;
      updateChrome();
      showToast({ kind: 'error', title: 'Could not save clip', message: (res && res.error) || 'Unknown error.' });
    }
  } catch (err) {
    if (state.status) state.status.saving = false;
    updateChrome();
    showToast({ kind: 'error', title: 'Could not save clip', message: String((err && err.message) || err) });
  }
}

async function updateClipLength(seconds) {
  const len = Number(seconds);
  if (!Number.isFinite(len)) return;
  state.settings.clipLength = len;
  updateChrome();
  await applySettings({ clipLength: len });
}

async function refreshDevices() {
  const btn = $('#refreshDevicesBtn');
  btn.disabled = true;
  try {
    const res = await state.bridge.refreshDevices();
    if (res && res.ok) {
      state.devices = normalizeDevices(res.devices);
      updateChrome();
      syncSettingsForm();
      const count = state.devices.microphones.length + state.devices.systemAudio.length;
      showToast({
        kind: count ? 'success' : 'warning',
        title: 'Audio devices refreshed',
        message: count ? `${count} audio input${count === 1 ? '' : 's'} found.` : 'No audio inputs were found. Check the note below the audio settings.',
      });
    } else {
      showToast({ kind: 'error', title: 'Could not refresh devices', message: (res && res.error) || 'Unknown error.' });
    }
  } catch (err) {
    showToast({ kind: 'error', title: 'Could not refresh devices', message: String((err && err.message) || err) });
  } finally {
    btn.disabled = false;
  }
}

function startHotkeyRecording() {
  if (state.recordingShortcut) {
    stopHotkeyRecording();
    return;
  }
  state.recordingShortcut = true;
  $('#hotkeyBtn').classList.add('is-recording');
  $('#hotkeyDisplay').textContent = '…';
  $('#hotkeyBtnLabel').textContent = 'Press keys now · Esc to cancel';
  const hint = $('#hotkeyHint');
  hint.textContent = 'Hold Ctrl, Alt or Shift with a key, or press F1–F12.';
  hint.className = 'field-note';
}

function stopHotkeyRecording() {
  state.recordingShortcut = false;
  $('#hotkeyBtn').classList.remove('is-recording');
  syncHotkeyForm();
}

async function applyHotkey(accel) {
  state.recordingShortcut = false;
  $('#hotkeyBtn').classList.remove('is-recording');
  const res = await applySettings({ hotkey: accel }, { flash: true });
  if (res && !res.ok) {
    const hint = $('#hotkeyHint');
    hint.textContent = res.error || 'Could not use that shortcut.';
    hint.className = 'field-note is-error';
  }
}

function onRecordingKeydown(e) {
  if (!state.recordingShortcut) return;
  e.preventDefault();
  e.stopPropagation();
  const result = fmt.acceleratorFromEvent(e);
  if (!result) return; // only modifiers held
  if (result.cancel) {
    stopHotkeyRecording();
    return;
  }
  if (result.error) {
    const hint = $('#hotkeyHint');
    hint.textContent = result.error;
    hint.className = 'field-note is-error';
    return;
  }
  $('#hotkeyDisplay').textContent = pretty(result.accelerator);
  applyHotkey(result.accelerator);
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function switchView(view) {
  if (view !== 'library' && view !== 'settings') return;
  state.view = view;
  for (const btn of $$('.nav-item')) {
    btn.classList.toggle('is-active', btn.dataset.view === view);
  }
  $('#view-library').hidden = view !== 'library';
  $('#view-settings').hidden = view !== 'settings';
  $('#tbPage').textContent = view === 'settings' ? 'Settings' : 'Clips';
  $('#main').scrollTop = 0;
  if (view === 'settings') syncSettingsForm();
}

function goToAudio(kind) {
  switchView('settings');
  const target = kind === 'system' ? $('#sysBlock') : $('#micBlock');
  if (target) {
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('is-highlight');
    setTimeout(() => target.classList.remove('is-highlight'), 1400);
  }
}

// ---------------------------------------------------------------------------
// Bridge events
// ---------------------------------------------------------------------------

function handleEvent(ev) {
  if (!ev || !ev.type) return;
  switch (ev.type) {
    case 'status': {
      const prevState = state.status && state.status.state;
      state.status = ev.status;
      state.hotkeyOk = ev.status.hotkeyOk !== false;
      state.hotkeyError = ev.status.hotkeyError || null;
      updateChrome();
      if (state.recordingShortcut) {
        // keep the recording UI untouched
      } else {
        syncHotkeyForm();
      }
      if (prevState !== ev.status.state && state.view === 'settings') syncHotkeyForm();
      break;
    }
    case 'settings': {
      if (ev.settings) state.settings = ev.settings;
      updateChrome();
      syncSettingsForm();
      if (state.preview.running) pollPreview();
      break;
    }
    case 'sources': {
      state.sources = normalizeSources(ev.sources);
      syncCaptureSourceForm();
      updateChrome();
      if (state.preview.running) pollPreview();
      break;
    }
    case 'clips': {
      state.clips = ev.clips || [];
      updateChrome();
      renderClips();
      break;
    }
    case 'clip-saved': {
      const clip = ev.clip;
      if (!clip) break;
      if (!state.clips.some((c) => c.id === clip.id)) state.clips = [clip, ...state.clips];
      updateChrome();
      renderClips();
      showClipSavedToast(clip);
      break;
    }
    case 'devices': {
      state.devices = normalizeDevices(ev.devices);
      updateChrome();
      syncSettingsForm();
      break;
    }
    case 'system-info': {
      if (ev.systemInfo) {
        state.systemInfo = { ...state.systemInfo, ...ev.systemInfo };
        document.body.classList.toggle('platform-darwin', platform() === 'darwin');
        populateEncoderSelect();
        syncEncoderInfo();
        syncTechInfo();
        syncAudioForm();
      }
      break;
    }
    case 'toast': {
      showToast({ kind: ev.kind || 'info', title: ev.title || 'Zyno', message: ev.message || '' });
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Event bindings
// ---------------------------------------------------------------------------

function bindEvents() {
  for (const btn of $$('.nav-item')) {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  }

  $('#bufferBtn').addEventListener('click', toggleBuffer);
  $('#saveBtn').addEventListener('click', saveClip);

  $('#clipLengthSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-seconds]');
    if (btn) updateClipLength(Number(btn.dataset.seconds));
  });
  $('#setClipLengthSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-seconds]');
    if (btn) updateClipLength(Number(btn.dataset.seconds));
  });

  for (const chip of $$('.audio-chip')) {
    chip.addEventListener('click', () => goToAudio(chip.dataset.audio));
  }

  $('#previewSwitch').addEventListener('click', () => {
    togglePreview(!(state.settings && state.settings.preview.enabled));
  });
  $('#previewSwitchLabel').addEventListener('click', () => {
    togglePreview(!(state.settings && state.settings.preview.enabled));
  });
  $('#phBtn').addEventListener('click', () => {
    if (state.preview.mode === 'error') startPreview();
    else togglePreview(true);
  });
  $('#captureModeSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (btn && !btn.disabled) setCaptureMode(btn.dataset.mode);
  });
  $('#captureSourceSelect').addEventListener('change', (e) => setCaptureSource(e.target.value));
  $('#refreshSourcesBtn').addEventListener('click', async () => {
    await refreshSources();
    const cap = captureSettings();
    if (cap.mode === 'window' && state.sources.windows.length) {
      const has = state.sources.windows.some((w) => w.title === cap.windowTitle);
      if (!has) {
        const w = state.sources.windows[0];
        await applySettings({ capture: { windowTitle: w.title, windowApp: w.app } });
      }
    }
    updateChrome();
  });

  $('#openFolderBtn').addEventListener('click', openStorageFolder);
  $('#settingsOpenFolderBtn').addEventListener('click', openStorageFolder);
  $('#changeFolderBtn').addEventListener('click', chooseStorageFolder);
  $('#refreshClipsBtn').addEventListener('click', refreshClips);

  $('#clipsGrid').addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    if (action === 'start-buffer') toggleBuffer();
    else if (action === 'play') openClip(id);
    else if (action === 'reveal') revealClip(id);
    else if (action === 'delete') deleteClip(id);
  });

  // Settings: capture
  $('#setFpsSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-fps]');
    if (btn) applySettings({ fps: Number(btn.dataset.fps) });
  });
  $('#qualityGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-quality]');
    if (btn) applySettings({ quality: btn.dataset.quality });
  });
  $('#setResolution').addEventListener('change', (e) => applySettings({ resolution: e.target.value }));
  $('#setEncoder').addEventListener('change', (e) => applySettings({ encoder: e.target.value }));
  $('#setCursor').addEventListener('click', () => applySettings({ cursor: !state.settings.cursor }));
  $('#setTray').addEventListener('click', () => applySettings({ closeToTray: !state.settings.closeToTray }));

  // Settings: audio
  $('#sysEnabled').addEventListener('click', () => applySettings({ systemAudio: { enabled: !state.settings.systemAudio.enabled } }));
  $('#micEnabled').addEventListener('click', () => applySettings({ mic: { enabled: !state.settings.mic.enabled } }));
  $('#sysDevice').addEventListener('change', (e) => applySettings({ systemAudio: { device: e.target.value } }));
  $('#micDevice').addEventListener('change', (e) => applySettings({ mic: { device: e.target.value } }));

  const onVolume = (kind, value, valueEl) => {
    const vol = Math.max(0, Math.min(200, Number(value)));
    state.settings[kind].volume = vol;
    $(valueEl).textContent = `${vol}%`;
    clearTimeout(state.sliderTimers[kind]);
    state.sliderTimers[kind] = setTimeout(() => {
      applySettings({ [kind]: { volume: vol } });
    }, 320);
  };
  $('#sysVolume').addEventListener('input', (e) => onVolume('systemAudio', e.target.value, '#sysVolumeVal'));
  $('#micVolume').addEventListener('input', (e) => onVolume('mic', e.target.value, '#micVolumeVal'));
  $('#refreshDevicesBtn').addEventListener('click', refreshDevices);

  // Settings: shortcut
  $('#hotkeyBtn').addEventListener('click', startHotkeyRecording);
  $('#hotkeyResetBtn').addEventListener('click', () => {
    if (state.recordingShortcut) stopHotkeyRecording();
    applyHotkey('F8');
  });
  window.addEventListener('keydown', onRecordingKeydown, true);

  // Player dialog
  const player = $('#playerDialog');
  $('#playerCloseBtn').addEventListener('click', closePlayer);
  player.addEventListener('close', () => {
    const v = $('#playerVideo');
    v.pause();
    v.removeAttribute('src');
    v.removeAttribute('poster');
    try {
      v.load();
    } catch {
      // ignore
    }
    state.activeClip = null;
  });
  player.addEventListener('click', (e) => {
    if (e.target === player) closePlayer();
  });
  $('#playerRevealBtn').addEventListener('click', () => {
    if (state.activeClip) revealClip(state.activeClip.id);
  });
  $('#playerDeleteBtn').addEventListener('click', () => {
    if (state.activeClip) deleteClip(state.activeClip.id);
  });

  // Confirm dialog
  const confirm = $('#confirmDialog');
  $('#confirmOkBtn').addEventListener('click', () => resolveConfirm(true));
  $('#confirmCancelBtn').addEventListener('click', () => resolveConfirm(false));
  confirm.addEventListener('cancel', (e) => {
    e.preventDefault();
    resolveConfirm(false);
  });
  confirm.addEventListener('click', (e) => {
    if (e.target === confirm) resolveConfirm(false);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.preview.running) pollPreview();
  });
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function startTicker() {
  if (state.ticker) clearInterval(state.ticker);
  state.ticker = setInterval(() => {
    if (!state.settings) return;
    updateTimer();
    if (state.status && state.status.state === 'buffering') updateBufferDesc();
  }, 250);
}

async function init() {
  if (window.zyno && typeof window.zyno.getBootstrap === 'function') {
    state.bridge = window.zyno;
    state.demo = false;
  } else {
    const mod = await import('./demo.js');
    state.bridge = mod.createDemoBridge();
    state.demo = true;
  }
  document.body.classList.toggle('is-demo', state.demo);
  hydrateIcons(document);
  bindEvents();

  let boot;
  try {
    boot = await state.bridge.getBootstrap();
  } catch (err) {
    showToast({ kind: 'error', title: 'Zyno could not start', message: String((err && err.message) || err) });
    return;
  }

  state.settings = boot.settings;
  state.status = boot.status || { state: 'idle', saving: false, startedAt: null, error: null, warnings: [], hotkeyOk: true };
  state.clips = boot.clips || [];
  state.devices = normalizeDevices(boot.devices);
  state.sources = normalizeSources(boot.sources);
  state.systemInfo = { ...fallbackSystemInfo(), ...(boot.systemInfo || {}) };
  state.systemInfo.encoders = state.systemInfo.encoders || { available: [], preferred: 'x264', labels: {} };
  state.hotkeyOk = boot.hotkeyOk !== false && state.status.hotkeyOk !== false;
  state.hotkeyError = boot.hotkeyError || state.status.hotkeyError || null;

  document.body.classList.toggle('platform-darwin', platform() === 'darwin');
  if (state.demo) $('#demoBanner').hidden = false;

  state.bridge.onEvent(handleEvent);
  state.initialized = true;

  updateChrome();
  renderClips();
  syncSettingsForm();
  syncPreviewSwitch();

  if (state.settings.preview && state.settings.preview.enabled) startPreview();
  else setPreviewMode('off');

  startTicker();
}

init().catch((err) => {
  console.error('[zyno] init failed', err);
  const wrap = document.getElementById('toasts');
  if (wrap) {
    const el = document.createElement('div');
    el.className = 'toast is-error';
    el.innerHTML = `<span class="toast-icon">${icon('alert', 15)}</span><div class="toast-body"><div class="toast-title">Zyno could not load</div><div class="toast-msg"></div></div>`;
    el.querySelector('.toast-msg').textContent = String((err && err.message) || err);
    wrap.appendChild(el);
  }
});
