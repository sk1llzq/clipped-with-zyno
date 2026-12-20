// Small formatting + keyboard helpers shared by the app and the browser demo.

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function pad2(n) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

/** 75 -> "01:15", 3725 -> "1:02:05" */
export function formatClock(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(sec)}`;
  return `${pad2(m)}:${pad2(sec)}`;
}

/** 30 -> "0:30", 125 -> "2:05" */
export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(sec)}`;
  return `${m}:${pad2(sec)}`;
}

export function formatLongSeconds(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s >= 3600) return `${Math.round(s / 360) / 10} hours`;
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const rest = s % 60;
    return rest ? `${m}m ${rest}s` : `${m} minute${m === 1 ? '' : 's'}`;
  }
  return `${s} second${s === 1 ? '' : 's'}`;
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) {
    const mb = b / (1024 * 1024);
    return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
  }
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatResolution(w, h) {
  if (!w || !h) return '';
  return `${w}×${h}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatClipTitle(clip) {
  const ts = Number(clip?.createdAt) || Date.now();
  const d = new Date(ts);
  return `Clip · ${MONTHS[d.getMonth()]} ${d.getDate()}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatFullDate(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} at ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function timeAgo(ts, now = Date.now()) {
  const diff = Math.max(0, now - Number(ts || now));
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${Math.max(1, min)} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`;
  const day = Math.floor(hr / 24);
  if (day === 1) return 'yesterday';
  if (day < 7) return `${day} days ago`;
  const d = new Date(Number(ts));
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** Show "F8" as "Ctrl + Shift + K". */
export function prettyHotkey(accel, platform = 'win32') {
  if (!accel) return '';
  const isMac = platform === 'darwin';
  return String(accel)
    .replace(/CommandOrControl/g, isMac ? 'Cmd' : 'Ctrl')
    .replace(/Command/g, 'Cmd')
    .replace(/Control/g, 'Ctrl')
    .replace(/\+/g, ' + ');
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS']);
const NAMED_KEYS = {
  ' ': 'Space',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
};

/**
 * Convert a keydown event into an Electron accelerator.
 * Returns { accelerator } on success, { error } when the keys cannot be used,
 * or null while only modifiers are held.
 */
export function acceleratorFromEvent(e) {
  if (e.key === 'Escape') return { cancel: true };
  if (MODIFIER_KEYS.has(e.key)) return null;

  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');

  let key = null;
  if (/^Key[A-Z]$/.test(e.code || '')) key = e.code.slice(3);
  else if (/^Digit[0-9]$/.test(e.code || '')) key = e.code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key || '')) key = e.key;
  else if (NAMED_KEYS[e.key]) key = NAMED_KEYS[e.key];
  else if (/^[a-zA-Z0-9]$/.test(e.key || '')) key = e.key.toUpperCase();

  if (!key) return { error: 'That key is not supported. Use letters, numbers, F1–F12 or arrows.' };

  const isFunctionKey = /^F\d+$/.test(key);
  const isNavKey = ['Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown', 'Insert'].includes(key);
  if (!mods.length && !isFunctionKey && !isNavKey) {
    return { error: 'Add Ctrl, Alt or Shift, or use a key like F8.' };
  }
  return { accelerator: [...mods, key].join('+') };
}

export function qualityLabel(key) {
  return { standard: 'Standard', high: 'High quality', ultra: 'Ultra quality' }[key] || 'High quality';
}

export function resolutionLabel(key) {
  return { source: 'Source', '1080p': '1080p', '720p': '720p' }[key] || 'Source';
}

export function deepMerge(base, patch) {
  const out = { ...(base || {}) };
  if (!patch || typeof patch !== 'object') return out;
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object') {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
