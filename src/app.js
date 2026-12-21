import { formatClock, formatBytes, formatDuration, timeAgo, prettyHotkey } from './format.js';

const $ = (selector) => document.querySelector(selector);

let bridge = null;

const state = {
  settings: null,
  status: null,
  clips: [],
  systemInfo: null,
  note: '',
  busy: false,
};

function setMessage(text) {
  state.note = text || '';
  render();
}

function errorText(err, fallback) {
  return (err && err.message) || fallback;
}

function activeState() {
  const st = state.status || { state: 'idle' };
  return st.state === 'buffering' || st.state === 'starting';
}

function renderStatus() {
  const st = state.status || { state: 'idle', warnings: [] };
  const settings = state.settings || { clipLength: 30, hotkey: 'F8' };
  const len = settings.clipLength || 30;
  const active = activeState();

  const labels = { idle: 'Off', starting: 'Starting', buffering: 'Buffering', error: 'Stopped' };
  $('#state').textContent = st.state === 'buffering' && st.saving ? 'Saving' : labels[st.state] || 'Off';
  $('#dot').classList.toggle('on', active);

  if (st.state === 'buffering' && st.startedAt) {
    $('#time').textContent = formatClock((Date.now() - st.startedAt) / 1000);
  } else {
    $('#time').textContent = '';
  }

  let msg = state.note;
  if (!msg) {
    if (st.state === 'error' && st.error) msg = st.error;
    else if (st.warnings && st.warnings.length) msg = st.warnings.join(' ');
    else if (active) msg = `Press Save clip or ${prettyHotkey(settings.hotkey || 'F8')} to keep the last ${len} seconds.`;
    else msg = `Start the buffer to keep the last ${len} seconds ready.`;
  }
  $('#msg').textContent = msg;

  const bufferBtn = $('#bufferBtn');
  bufferBtn.textContent = active ? 'Stop buffer' : 'Start buffer';
  bufferBtn.disabled = state.busy || st.state === 'starting';

  const saveBtn = $('#saveBtn');
  saveBtn.disabled = state.busy || st.state !== 'buffering' || !!st.saving;

  $('#hotkey').textContent = prettyHotkey(settings.hotkey || 'F8');

  for (const button of document.querySelectorAll('#lenSeg button')) {
    button.classList.toggle('on', Number(button.dataset.seconds) === len);
  }
}

function renderClips() {
  const list = $('#clipsList');
  list.textContent = '';
  $('#count').textContent = String(state.clips.length);

  if (!state.clips.length) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = 'No clips yet.';
    list.append(empty);
    return;
  }

  for (const clip of state.clips) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'clip';
    button.title = 'Show in folder';

    const name = document.createElement('span');
    name.className = 'clip-name';
    name.textContent = clip.name || 'Clip';

    const parts = [timeAgo(clip.createdAt)];
    if (clip.duration) parts.push(formatDuration(clip.duration));
    if (clip.size) parts.push(formatBytes(clip.size));
    const meta = document.createElement('span');
    meta.className = 'clip-meta';
    meta.textContent = parts.join(' · ');

    button.append(name, meta);
    button.addEventListener('click', () => revealClip(clip.id));
    item.append(button);
    list.append(item);
  }
}

function render() {
  renderStatus();
  renderClips();
  const info = state.systemInfo;
  $('#ver').textContent = info && info.appVersion ? `v${info.appVersion}` : '';
}

async function toggleBuffer() {
  if (state.busy) return;
  state.busy = true;
  state.note = '';
  render();
  try {
    const res = activeState() ? await bridge.stopBuffer() : await bridge.startBuffer();
    if (res && res.status) state.status = res.status;
    if (!res || !res.ok) state.note = (res && res.error) || 'Could not change the buffer.';
  } catch (err) {
    state.note = errorText(err, 'Could not change the buffer.');
  } finally {
    state.busy = false;
    render();
  }
}

async function saveClip() {
  if (state.busy) return;
  state.busy = true;
  state.note = '';
  render();
  try {
    const res = await bridge.saveClip();
    if (res && res.ok) state.note = 'Clip saved.';
    else state.note = (res && res.error) || 'Could not save the clip.';
  } catch (err) {
    state.note = errorText(err, 'Could not save the clip.');
  } finally {
    state.busy = false;
    render();
  }
}

async function revealClip(id) {
  try {
    const res = await bridge.revealClip(id);
    if (!res || !res.ok) setMessage((res && res.error) || 'Could not show the clip.');
  } catch (err) {
    setMessage(errorText(err, 'Could not show the clip.'));
  }
}

async function openFolder() {
  try {
    const res = await bridge.openStorageFolder();
    if (!res || !res.ok) setMessage((res && res.error) || 'Could not open the clips folder.');
  } catch (err) {
    setMessage(errorText(err, 'Could not open the clips folder.'));
  }
}

async function setClipLength(seconds) {
  if (!state.settings || state.settings.clipLength === seconds) return;
  try {
    const res = await bridge.updateSettings({ clipLength: seconds });
    if (res && res.ok) {
      state.settings = res.settings;
      state.note = '';
    } else {
      state.note = (res && res.error) || 'Could not change the clip length.';
    }
  } catch (err) {
    state.note = errorText(err, 'Could not change the clip length.');
  }
  render();
}

async function reloadClips() {
  try {
    const res = await bridge.listClips();
    if (res && res.ok) state.clips = res.clips || [];
  } catch {
    // the list stays as it was
  }
  render();
}

function handleEvent(event) {
  if (!event || !event.type) return;
  if (event.type === 'status') {
    state.status = event.status;
    state.note = '';
    render();
  } else if (event.type === 'settings') {
    state.settings = event.settings;
    render();
  } else if (event.type === 'clips') {
    state.clips = event.clips || [];
    render();
  } else if (event.type === 'clip-saved') {
    state.note = 'Clip saved.';
    reloadClips();
  } else if (event.type === 'toast') {
    setMessage(event.message || event.title || '');
  }
}

function wire() {
  $('#bufferBtn').addEventListener('click', toggleBuffer);
  $('#saveBtn').addEventListener('click', saveClip);
  $('#openFolderBtn').addEventListener('click', openFolder);
  for (const button of document.querySelectorAll('#lenSeg button')) {
    button.addEventListener('click', () => setClipLength(Number(button.dataset.seconds)));
  }
}

async function init() {
  if (!window.zyno) {
    setMessage('Run Zyno as a desktop app.');
    return;
  }
  bridge = window.zyno;
  bridge.onEvent(handleEvent);
  wire();
  try {
    const boot = await bridge.getBootstrap();
    state.settings = boot.settings;
    state.status = boot.status;
    state.clips = boot.clips || [];
    state.systemInfo = boot.systemInfo;
  } catch (err) {
    state.note = errorText(err, 'Could not load Zyno.');
  }
  render();
}

setInterval(() => {
  const st = state.status;
  if (st && st.state === 'buffering' && st.startedAt) {
    $('#time').textContent = formatClock((Date.now() - st.startedAt) / 1000);
  }
}, 500);

init();
