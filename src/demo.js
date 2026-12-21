// Browser-only simulation of the Zyno desktop bridge.
// It lets the interface be previewed without Electron. Real capture, audio and
// saving happen only in the desktop app.

import { deepMerge, uid } from './format.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SAMPLE_INFO = [
  { url: 'demo/clip-1.mp4', thumbUrl: 'demo/thumb-clip-1.jpg', duration: 8, width: 2560, height: 1440, size: 41_200_000 },
  { url: 'demo/clip-2.mp4', thumbUrl: 'demo/thumb-clip-2.jpg', duration: 10, width: 2560, height: 1440, size: 54_800_000 },
  { url: 'demo/clip-3.mp4', thumbUrl: 'demo/thumb-clip-3.jpg', duration: 6, width: 1920, height: 1080, size: 22_100_000 },
];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fileStamp(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}.${pad2(d.getMinutes())}.${pad2(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// Simulated live preview (flat 2D night-road scene)
// ---------------------------------------------------------------------------

let canvasCtx = null;

function drawFrame() {
  if (!canvasCtx) {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    canvasCtx = canvas.getContext('2d');
  }
  const ctx = canvasCtx;
  const W = 960;
  const H = 540;
  const t = performance.now() / 1000;

  // Sky + ground
  ctx.fillStyle = '#0a0a0a';
  ctx.fillRect(0, 0, W, 300);
  ctx.fillStyle = '#0e0e0e';
  ctx.fillRect(0, 300, W, 240);

  // Stars
  ctx.fillStyle = '#d6d6d6';
  for (let i = 0; i < 26; i += 1) {
    const x = (i * 197 + 31) % W;
    const y = (i * 83 + 17) % 220;
    const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 0.8 + i));
    ctx.globalAlpha = tw;
    ctx.fillRect(x, y, 2, 2);
  }
  ctx.globalAlpha = 1;

  // Sun
  ctx.fillStyle = '#e0e0e0';
  ctx.beginPath();
  ctx.arc(742, 112, 66, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#2a2a2a';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(742, 112, 88, 0, Math.PI * 2);
  ctx.stroke();

  // Skyline (static blocks)
  const buildings = [
    [0, 208, 92, 100, '#121212'], [86, 178, 70, 130, '#161616'], [150, 226, 90, 82, '#101010'],
    [238, 190, 64, 118, '#191919'], [296, 240, 100, 68, '#121212'], [386, 212, 58, 96, '#151515'],
    [620, 222, 74, 86, '#121212'], [688, 184, 54, 124, '#191919'], [800, 206, 86, 102, '#121212'],
    [880, 232, 90, 76, '#161616'],
  ];
  for (const [x, y, w, h, color] of buildings) {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  }
  // Lit windows
  ctx.fillStyle = '#e0e0e0';
  const wins = [[24, 228], [48, 252], [104, 200], [126, 224], [168, 250], [258, 212], [278, 240], [320, 264], [402, 232], [640, 244], [704, 206], [722, 236], [818, 228], [840, 256], [898, 252]];
  for (let i = 0; i < wins.length; i += 1) {
    if ((i + Math.floor(t * 0.6)) % 5 === 0) continue;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(wins[i][0], wins[i][1], 8, 6);
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#4a4a4a';
  ctx.fillRect(64, 228, 8, 6);
  ctx.fillRect(330, 244, 8, 6);
  ctx.fillRect(806, 206, 8, 6);

  // Road
  ctx.fillStyle = '#080808';
  ctx.beginPath();
  ctx.moveTo(345, 300);
  ctx.lineTo(615, 300);
  ctx.lineTo(960, 540);
  ctx.lineTo(0, 540);
  ctx.closePath();
  ctx.fill();

  // Road shoulders
  ctx.fillStyle = '#1c1c1c';
  ctx.beginPath();
  ctx.moveTo(345, 300);
  ctx.lineTo(365, 300);
  ctx.lineTo(96, 540);
  ctx.lineTo(0, 540);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(615, 300);
  ctx.lineTo(595, 300);
  ctx.lineTo(864, 540);
  ctx.lineTo(960, 540);
  ctx.closePath();
  ctx.fill();

  // Lime road edges
  ctx.fillStyle = '#e0e0e0';
  ctx.beginPath();
  ctx.moveTo(370, 300);
  ctx.lineTo(378, 300);
  ctx.lineTo(130, 540);
  ctx.lineTo(108, 540);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(590, 300);
  ctx.lineTo(582, 300);
  ctx.lineTo(830, 540);
  ctx.lineTo(852, 540);
  ctx.closePath();
  ctx.fill();

  // Scrolling lane dashes (perspective)
  for (let i = 0; i < 7; i += 1) {
    const p = (i / 7 + t * 0.52) % 1;
    const y = 300 + p * p * 240;
    const w = 4 + p * 24;
    const h = 3 + p * p * 34;
    ctx.fillStyle = '#ededed';
    ctx.fillRect(480 - w / 2, y, w, h);
  }

  // Oncoming obstacles
  for (let i = 0; i < 3; i += 1) {
    const p = (i / 3 + t * 0.32 + 0.25) % 1;
    const y = 296 + p * p * 210;
    const size = 8 + p * 64;
    const lane = i % 2 === 0 ? -1 : 1;
    const x = 480 + lane * (26 + p * 190) - size / 2;
    ctx.fillStyle = '#bdbdbd';
    ctx.fillRect(x, y, size, size * 0.7);
    ctx.fillStyle = '#767676';
    ctx.fillRect(x, y + size * 0.7, size, size * 0.22);
    ctx.fillStyle = '#151515';
    ctx.fillRect(x + size * 0.18, y + size * 0.16, size * 0.64, size * 0.22);
  }

  // Side marker posts
  for (let i = 0; i < 5; i += 1) {
    const p = (i / 5 + t * 0.52) % 1;
    const y = 302 + p * p * 226;
    const size = 3 + p * 18;
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(480 - (70 + p * 390), y, size, size * 2.4);
    ctx.fillRect(480 + (70 + p * 390) - size, y, size, size * 2.4);
  }

  // Player craft (third person, from behind)
  const bob = Math.sin(t * 5.5) * 2;
  const px = 480;
  const py = 452 + bob;
  ctx.fillStyle = '#030303';
  ctx.beginPath();
  ctx.ellipse(px, py + 42, 96, 14, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#e0e0e0';
  ctx.beginPath();
  ctx.moveTo(px - 82, py + 34);
  ctx.lineTo(px - 44, py - 40);
  ctx.lineTo(px + 44, py - 40);
  ctx.lineTo(px + 82, py + 34);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#a6a6a6';
  ctx.beginPath();
  ctx.moveTo(px - 82, py + 34);
  ctx.lineTo(px - 60, py + 34);
  ctx.lineTo(px - 34, py - 40);
  ctx.lineTo(px - 44, py - 40);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#0b0b0b';
  ctx.beginPath();
  ctx.moveTo(px - 30, py - 26);
  ctx.lineTo(px + 30, py - 26);
  ctx.lineTo(px + 40, py + 2);
  ctx.lineTo(px - 40, py + 2);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#bdbdbd';
  ctx.fillRect(px - 58, py + 18, 26, 9);
  ctx.fillRect(px + 32, py + 18, 26, 9);
  ctx.fillStyle = '#f2f2f2';
  ctx.fillRect(px - 5, py - 40, 10, 62);
  // exhaust flicker
  ctx.fillStyle = '#eaeaea';
  ctx.globalAlpha = 0.5 + 0.3 * Math.sin(t * 22);
  ctx.fillRect(px - 26, py + 40, 12, 8);
  ctx.fillRect(px + 14, py + 40, 12, 8);
  ctx.globalAlpha = 1;

  // Speed streaks
  ctx.fillStyle = '#e0e0e0';
  for (let i = 0; i < 4; i += 1) {
    const p = (i / 4 + t * 1.1) % 1;
    const y = 320 + p * 190;
    ctx.globalAlpha = 0.5 * (1 - p);
    ctx.fillRect(330 - p * 150, y, 40 + p * 60, 3);
    ctx.fillRect(630 + p * 90, y, 40 + p * 60, 3);
  }
  ctx.globalAlpha = 1;

  // HUD (kept clear of the app's own overlays: top-left tag, top-right chip,
  // bottom-left stage info bar)
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
  ctx.beginPath();
  ctx.roundRect(W - 258, 84, 164, 42, 12);
  ctx.fill();
  ctx.fillStyle = '#e0e0e0';
  ctx.font = '700 18px "JetBrains Mono", monospace';
  ctx.fillText('BLOCK 04821', W - 244, 106);

  // Kept above the app's bottom overlay bar (stage info + hash chip).
  ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
  ctx.beginPath();
  ctx.roundRect(W - 264, H - 122, 238, 56, 12);
  ctx.fill();
  ctx.fillStyle = '#f2f2f2';
  ctx.font = '700 24px "JetBrains Mono", monospace';
  ctx.fillText('GAS 14 GWEI', W - 246, H - 93);

  return canvasCtx.canvas.toDataURL('image/jpeg', 0.82);
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

export function createDemoBridge() {
  const listeners = new Set();
  const emit = (payload) => {
    for (const cb of [...listeners]) {
      try {
        cb(payload);
      } catch (err) {
        console.error(err);
      }
    }
  };

  const now = Date.now();
  let settings = {
    clipLength: 30,
    fps: 60,
    quality: 'high',
    resolution: 'source',
    encoder: 'auto',
    cursor: true,
    mic: { enabled: true, device: 'auto', volume: 100 },
    systemAudio: { enabled: true, device: 'auto', volume: 100 },
    storageDir: 'C:\\Users\\demo\\Videos\\Zyno',
    hotkey: 'F8',
    capture: { mode: 'screen', screenId: 'primary', windowTitle: '', windowApp: '' },
    preview: { enabled: false },
    closeToTray: false,
  };

  let status = {
    state: 'idle',
    saving: false,
    startedAt: null,
    error: null,
    warnings: [],
    encoder: null,
    encoderLabel: null,
    hotkey: settings.hotkey,
    hotkeyOk: true,
    hotkeyError: null,
  };

  let devices = {
    microphones: [{ id: 'demo-mic', label: 'USB Microphone (Demo)' }],
    systemAudio: [{ id: 'demo-system', label: 'Desktop audio · Speakers (Demo)' }],
    screens: [],
    warning: null,
    pulseUnavailable: false,
  };

  let sources = {
    screens: [
      { id: 'demo-screen', name: 'Display 1 · Primary', width: 2560, height: 1440, primary: true },
      { id: 'demo-screen-2', name: 'Display 2', width: 1920, height: 1080, primary: false },
    ],
    windows: [
      { id: 'Arena Runner — Simulated Game', title: 'Arena Runner — Simulated Game', app: 'ArenaRunner', pid: 4242 },
      { id: 'Zyno Demo Scene', title: 'Zyno Demo Scene', app: 'ZynoDemo', pid: 4243 },
      { id: 'Untitled — Notes', title: 'Untitled — Notes', app: 'Notepad', pid: 4244 },
    ],
    windowsError: null,
  };

  let clips = [
    { id: '7c3a91e2b4d0f601', name: 'Zyno 2026-12-20 17.42.10.mp4', size: SAMPLE_INFO[0].size, duration: SAMPLE_INFO[0].duration, width: SAMPLE_INFO[0].width, height: SAMPLE_INFO[0].height, hasAudio: true, createdAt: now - 14 * 60 * 1000, url: SAMPLE_INFO[0].url, thumbUrl: SAMPLE_INFO[0].thumbUrl },
    { id: 'a1e5c9d2f7b04318', name: 'Zyno 2026-12-20 15.20.04.mp4', size: SAMPLE_INFO[1].size, duration: SAMPLE_INFO[1].duration, width: SAMPLE_INFO[1].width, height: SAMPLE_INFO[1].height, hasAudio: true, createdAt: now - 2.6 * 3600 * 1000, url: SAMPLE_INFO[1].url, thumbUrl: SAMPLE_INFO[1].thumbUrl },
    { id: '4b8d02c6e9a1f735', name: 'Zyno 2026-12-19 22.08.51.mp4', size: SAMPLE_INFO[2].size, duration: SAMPLE_INFO[2].duration, width: SAMPLE_INFO[2].width, height: SAMPLE_INFO[2].height, hasAudio: true, createdAt: now - 26 * 3600 * 1000, url: SAMPLE_INFO[2].url, thumbUrl: SAMPLE_INFO[2].thumbUrl },
  ];

  const systemInfo = {
    platform: 'win32',
    appVersion: '1.1.2',
    ffmpegOk: true,
    ffmpegVersion: 'demo',
    ffmpegError: null,
    encoders: { available: [], preferred: 'x264', labels: {} },
    hasPulse: false,
    devicesWarning: null,
  };

  let saveCounter = 0;

  const clone = (value) => JSON.parse(JSON.stringify(value));

  return {
    isDemo: true,
    platform: 'win32',

    async getBootstrap() {
      return clone({
        settings,
        status,
        clips,
        devices,
        sources,
        systemInfo,
        hotkeyOk: true,
        hotkeyError: null,
      });
    },

    onEvent(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },

    async updateSettings(patch) {
      settings = deepMerge(settings, patch);
      status.hotkey = settings.hotkey;
      emit({ type: 'settings', settings: clone(settings) });
      emit({ type: 'status', status: clone(status) });
      return { ok: true, settings: clone(settings), status: clone(status) };
    },

    async startBuffer() {
      if (status.state === 'buffering' || status.state === 'starting') {
        return { ok: true, status: clone(status) };
      }
      status = { ...status, state: 'starting', error: null, warnings: [], startedAt: null, encoder: null, encoderLabel: null };
      emit({ type: 'status', status: clone(status) });
      await sleep(320);
      const warnings = [];
      if (settings.systemAudio.enabled && devices.systemAudio.length === 0) warnings.push('No system audio device was found.');
      if (settings.mic.enabled && devices.microphones.length === 0) warnings.push('No microphone was found.');
      status = { ...status, state: 'buffering', startedAt: Date.now(), warnings, encoder: 'x264', encoderLabel: 'CPU · x264', method: 'test' };
      emit({ type: 'status', status: clone(status) });
      return { ok: true, status: clone(status) };
    },

    async stopBuffer() {
      status = { ...status, state: 'idle', startedAt: null, error: null, warnings: [], saving: false, encoder: null, encoderLabel: null, method: null };
      emit({ type: 'status', status: clone(status) });
      return { ok: true, status: clone(status) };
    },

    async saveClip() {
      if (status.state !== 'buffering') {
        return { ok: false, error: 'Start the buffer before saving a clip.' };
      }
      status = { ...status, saving: true };
      emit({ type: 'status', status: clone(status) });
      await sleep(700);
      const sample = SAMPLE_INFO[saveCounter % SAMPLE_INFO.length];
      saveCounter += 1;
      const ts = Date.now();
      const clip = {
        id: uid('demo'),
        name: `Zyno ${fileStamp(ts)}.mp4`,
        size: sample.size,
        duration: Math.min(sample.duration, settings.clipLength),
        width: sample.width,
        height: sample.height,
        hasAudio: true,
        createdAt: ts,
        url: sample.url,
        thumbUrl: sample.thumbUrl,
        demo: true,
      };
      clips = [clip, ...clips];
      status = { ...status, saving: false };
      emit({ type: 'status', status: clone(status) });
      emit({ type: 'clip-saved', clip: clone(clip) });
      return { ok: true, clip: clone(clip) };
    },

    async chooseStorageFolder() {
      return { ok: false, canceled: false, error: 'Folder picking works in the desktop app. The browser demo keeps its simulated folder.' };
    },

    async openStorageFolder() {
      return { ok: false, error: 'Opening folders works in the desktop app.' };
    },

    async refreshDevices() {
      await sleep(250);
      emit({ type: 'devices', devices: clone(devices) });
      return { ok: true, devices: clone(devices) };
    },

    async listSources() {
      return { ok: true, sources: clone(sources) };
    },

    async getPreviewFrame() {
      try {
        const dataUrl = drawFrame();
        const source = status.state === 'buffering' ? 'buffer' : 'live';
        const name = settings.capture.mode === 'window' ? settings.capture.windowTitle || 'Simulated window' : 'Display 1 · Simulated';
        return { ok: true, source, name, dataUrl };
      } catch (err) {
        return { ok: false, error: String(err.message || err) };
      }
    },

    async listClips() {
      return { ok: true, clips: clone(clips) };
    },

    async revealClip() {
      return { ok: false, error: 'Showing files in the folder works in the desktop app.' };
    },

    async deleteClip(id) {
      const before = clips.length;
      clips = clips.filter((clip) => clip.id !== id);
      if (clips.length === before) return { ok: false, error: 'Clip not found.' };
      emit({ type: 'clips', clips: clone(clips) });
      return { ok: true };
    },
  };
}
