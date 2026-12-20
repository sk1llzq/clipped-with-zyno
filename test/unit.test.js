'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  resolveFfmpeg,
  buildCaptureArgs,
  buildEncoderArgs,
  planCaptureAttempts,
  parseFilterList,
  parseDshowDevices,
  parseAvfoundationDevices,
  parsePactlSources,
  formatFfmpegError,
  pickDevice,
} = require('../electron/ffmpeg');
const { normalizeSettings, deepMerge, isValidHotkey, defaultSettings } = require('../electron/settings');
const { parseM3u8, selectTrailingSegments } = require('../electron/capture');
const { parseMediaInfo, isZynoClipName, formatFileTimestamp } = require('../electron/clips');
const { parseWindowList, listWindows } = require('../electron/sources');

const baseSettings = () => ({
  ...defaultSettings('/home/user'),
  fps: 60,
  quality: 'high',
  resolution: 'source',
  clipLength: 30,
  cursor: true,
  mic: { enabled: true, device: 'Mic A', volume: 100 },
  systemAudio: { enabled: true, device: 'Stereo Mix', volume: 80 },
});

test('settings: defaults, merging and clamping', () => {
  const defaults = defaultSettings('/videos');
  assert.equal(defaults.clipLength, 30);
  assert.equal(defaults.fps, 60);
  assert.equal(defaults.storageDir, path.join('/videos', 'Zyno'));
  assert.deepEqual(defaults.capture, { mode: 'screen', screenId: 'primary', windowTitle: '', windowApp: '' });
  assert.equal(defaults.preview.enabled, false, 'preview starts off to keep the game smooth');

  const merged = deepMerge(defaults, { mic: { enabled: false }, clipLength: 60 });
  assert.equal(merged.clipLength, 60);
  assert.equal(merged.mic.enabled, false);
  assert.equal(merged.mic.volume, 100);
  assert.equal(defaults.clipLength, 30, 'defaults must not be mutated');

  const normalized = normalizeSettings(
    {
      clipLength: 999,
      fps: 144,
      quality: 'potato',
      resolution: '4k',
      encoder: 'magic',
      mic: { enabled: 'yes', device: '', volume: 500 },
      systemAudio: { enabled: true, device: 'Speakers', volume: -20 },
      storageDir: '  /tmp/clips  ',
      hotkey: 'Ctrl+Shift+K',
      capture: { mode: 'window', screenId: ' 42 ', windowTitle: 'Arena Runner', windowApp: 'ArenaRunner', extra: 'ignored' },
      preview: { enabled: true, sourceId: 'screen:1:0' },
      cursor: false,
      closeToTray: false,
    },
    defaults
  );
  assert.equal(normalized.clipLength, 30, 'out-of-range clip length falls back');
  assert.equal(normalized.fps, 60);
  assert.equal(normalized.quality, 'high');
  assert.equal(normalized.resolution, 'source');
  assert.equal(normalized.encoder, 'auto');
  assert.equal(normalized.mic.enabled, true);
  assert.equal(normalized.mic.device, 'auto');
  assert.equal(normalized.mic.volume, 200);
  assert.equal(normalized.systemAudio.volume, 0);
  assert.equal(normalized.systemAudio.device, 'Speakers');
  assert.equal(normalized.storageDir, '/tmp/clips');
  assert.equal(normalized.hotkey, 'Ctrl+Shift+K');
  assert.deepEqual(normalized.capture, { mode: 'window', screenId: '42', windowTitle: 'Arena Runner', windowApp: 'ArenaRunner' });
  assert.deepEqual(normalized.preview, { enabled: true });
  assert.equal(normalized.cursor, false);
  assert.equal(normalized.closeToTray, false);

  // A window target with no window title falls back to screen capture.
  const noWindow = normalizeSettings({ capture: { mode: 'window', windowTitle: '' } }, defaults);
  assert.equal(noWindow.capture.mode, 'screen');
  const badMode = normalizeSettings({ capture: { mode: 'monitor' } }, defaults);
  assert.equal(badMode.capture.mode, 'screen');
  // 1.0.x settings files have no capture section and had the preview on.
  // The preview starts off after the update so the game stays smooth.
  const oldPreview = normalizeSettings({ preview: { enabled: true, sourceId: 'screen:1:0' } }, defaults);
  assert.deepEqual(oldPreview.preview, { enabled: false }, 'preview starts off for settings from 1.0.x');
  const fresh = normalizeSettings({ capture: { mode: 'screen' }, preview: { enabled: true } }, defaults);
  assert.equal(fresh.preview.enabled, true, 'preview can be turned on once capture settings exist');

  assert.equal(isValidHotkey('F8'), true);
  assert.equal(isValidHotkey('CommandOrControl+Shift+K'), true);
  assert.equal(isValidHotkey('Ctrl+Alt+9'), true);
  assert.equal(isValidHotkey('NotAKey'), false);
  assert.equal(isValidHotkey('F8+'), false);
  assert.equal(isValidHotkey(''), false);
});

test('ffmpeg lookup prefers the FFmpeg packed inside the app resources', () => {
  const resDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zyno-resources-'));
  const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const expected = path.join(resDir, 'ffmpeg', binName);
  fs.mkdirSync(path.join(resDir, 'ffmpeg'), { recursive: true });
  fs.writeFileSync(expected, 'MZ-test');
  const hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'ZYNO_FFMPEG');
  const prevEnv = process.env.ZYNO_FFMPEG;
  delete process.env.ZYNO_FFMPEG;
  const prevResources = process.resourcesPath;
  Object.defineProperty(process, 'resourcesPath', { value: resDir, configurable: true, writable: true });
  try {
    assert.equal(resolveFfmpeg(), expected);
  } finally {
    if (hadEnv) process.env.ZYNO_FFMPEG = prevEnv;
    else delete process.env.ZYNO_FFMPEG;
    Object.defineProperty(process, 'resourcesPath', { value: prevResources, configurable: true, writable: true });
    fs.rmSync(resDir, { recursive: true, force: true });
  }
});

test('capture args: Windows desktop + two audio inputs', () => {
  const settings = baseSettings();
  const { args, hasMic, hasSystem, encoder } = buildCaptureArgs({
    settings,
    platform: 'win32',
    resolvedEncoder: 'x264',
    resolvedDevices: { mic: 'Mic A', system: 'Stereo Mix' },
    bufferDir: 'C:\\temp\\buf',
  });
  assert.equal(encoder, 'x264');
  assert.equal(hasMic, true);
  assert.equal(hasSystem, true);
  const cmd = args.join(' ');
  assert.match(cmd, /-f gdigrab -framerate 60 -draw_mouse 1 -i desktop/);
  assert.doesNotMatch(cmd, /-offset_x/, 'no region is added when the screen size is unknown');
  assert.match(cmd, /-f dshow -audio_buffer_size 50 -rtbufsize 16M -i audio=Mic A/);
  assert.match(cmd, /-f dshow -audio_buffer_size 50 -rtbufsize 16M -i audio=Stereo Mix/);
  assert.match(cmd, /volume=1\[mic\]/);
  assert.match(cmd, /volume=0\.8\[sys\]/);
  assert.match(cmd, /amix=inputs=2:duration=longest:dropout_transition=0:normalize=0\[aout\]/);
  assert.match(cmd, /-map 0:v:0 -map \[aout\]/);
  assert.match(cmd, /-c:v libx264 -preset veryfast -crf 18 -maxrate 40M -bufsize 80M/);
  assert.match(cmd, /-c:a aac -b:a 192k -ar 48000 -ac 2/);
  assert.match(cmd, /-f segment -segment_time 1 -segment_format mpegts -reset_timestamps 1/);
  assert.match(cmd, /-segment_list_type m3u8 -segment_list_flags \+live -segment_list_size 50/);
  assert.ok(args[args.length - 1].endsWith('seg_%06d.ts'));
});

test('capture args: Windows screen region and window capture', () => {
  const settings = baseSettings();
  settings.mic.enabled = false;
  settings.systemAudio.enabled = false;

  const region = buildCaptureArgs({
    settings,
    platform: 'win32',
    display: { x: 1920, y: 0, width: 2560, height: 1440, primary: false },
    resolvedEncoder: 'x264',
    resolvedDevices: { mic: null, system: null },
    bufferDir: 'C:\\temp\\buf',
    method: 'gdigrab',
  });
  assert.match(region.args.join(' '), /-f gdigrab -framerate 60 -draw_mouse 1 -offset_x 1920 -offset_y 0 -video_size 2560x1440 -i desktop/);

  settings.capture = { mode: 'window', screenId: 'primary', windowTitle: 'Arena Runner — Simulated Game', windowApp: 'ArenaRunner' };
  const win = buildCaptureArgs({
    settings,
    platform: 'win32',
    display: { x: 0, y: 0, width: 2560, height: 1440, primary: true },
    resolvedEncoder: 'x264',
    resolvedDevices: { mic: null, system: null },
    bufferDir: 'C:\\temp\\buf',
    method: 'gdigrab-window',
  });
  const winCmd = win.args.join(' ');
  assert.match(winCmd, /-f gdigrab -framerate 60 -draw_mouse 1 -i title=Arena Runner — Simulated Game/);
  assert.doesNotMatch(winCmd, /-offset_x/);
  assert.equal(win.method, 'gdigrab-window');

  settings.capture.windowTitle = '';
  assert.throws(
    () =>
      buildCaptureArgs({
        settings,
        platform: 'win32',
        display: null,
        resolvedEncoder: 'x264',
        resolvedDevices: { mic: null, system: null },
        bufferDir: 'C:\\temp\\buf',
        method: 'gdigrab-window',
      }),
    /Pick a window/
  );
});

test('capture args: Windows Desktop Duplication (ddagrab) downloads frames for software and QSV encoding', () => {
  const settings = baseSettings();
  settings.mic.enabled = false;
  settings.systemAudio.enabled = false;
  const x264 = buildCaptureArgs({
    settings,
    platform: 'win32',
    display: { x: 0, y: 0, width: 2560, height: 1440, primary: true },
    resolvedEncoder: 'x264',
    resolvedDevices: { mic: null, system: null },
    bufferDir: 'C:\\temp\\buf',
    method: 'ddagrab',
  });
  const cmd = x264.args.join(' ');
  assert.match(cmd, /-init_hw_device d3d11va -thread_queue_size 512 -f lavfi -i ddagrab=output_idx=0:framerate=60:draw_mouse=1/);
  assert.match(cmd, /-vf hwdownload,format=bgra,format=yuv420p -c:v libx264/);
  assert.equal(x264.method, 'ddagrab');

  settings.resolution = '1080p';
  const qsv = buildCaptureArgs({
    settings,
    platform: 'win32',
    display: { x: 0, y: 0, width: 2560, height: 1440, primary: true },
    resolvedEncoder: 'qsv',
    resolvedDevices: { mic: null, system: null },
    bufferDir: 'C:\\temp\\buf',
    method: 'ddagrab',
  });
  const qsvCmd = qsv.args.join(' ');
  assert.match(qsvCmd, /-vf hwdownload,format=bgra,scale=-2:'min\(ih,1080\)':flags=lanczos,format=nv12 -c:v h264_qsv/);
});

test('capture args: playlist size follows clip length and can be overridden', () => {
  const build = (clipLength, listSizeOverride) => {
    const settings = baseSettings();
    settings.clipLength = clipLength;
    settings.mic.enabled = false;
    settings.systemAudio.enabled = false;
    return buildCaptureArgs({
      settings,
      platform: 'linux',
      display: { display: ':0', width: 1280, height: 720 },
      resolvedEncoder: 'x264',
      resolvedDevices: { mic: null, system: null },
      bufferDir: '/tmp/buf',
      listSizeOverride,
    });
  };
  const flag = (result) => result.args[result.args.indexOf('-segment_list_size') + 1];
  assert.equal(flag(build(30)), '50');
  assert.equal(flag(build(15)), '40', 'playlist never drops below 40 entries');
  assert.equal(flag(build(120)), '140');
  assert.equal(flag(build(30, 6)), '6');
  assert.equal(build(30, 6).listSize, 6);
});

test('filter list parsing handles old and new FFmpeg flag columns', () => {
  const sample = [
    'Filters:',
    ' ... scale             V->V       Scale the input video size.',
    ' .. ddagrab            V->V       Grab the Windows desktop.',
    ' .S zscale             V->V       Apply resizing.',
    ' TS aap                AA->A      Apply Affine Projection.',
    ' ... hwdownload        V->V       Download a hardware frame.',
    ' ... overlay           VV->V      Overlay a video source.',
  ].join('\n');
  assert.deepEqual(parseFilterList(sample), ['scale', 'ddagrab', 'zscale', 'aap', 'hwdownload', 'overlay']);
});

test('window list helper is a safe no-op on non-Windows systems', async () => {
  if (process.platform === 'win32') return;
  assert.deepEqual(await listWindows(), { windows: [], error: null });
});

test('capture attempts: fast path first, then GDI, then CPU x264', () => {
  assert.deepEqual(
    planCaptureAttempts({ platform: 'win32', mode: 'screen', displayPrimary: true, hasDdagrab: true, encoder: 'nvenc' }),
    [
      { method: 'ddagrab', encoder: 'nvenc', encoderFallback: false, methodFallback: false },
      { method: 'gdigrab', encoder: 'nvenc', encoderFallback: false, methodFallback: true },
      { method: 'gdigrab', encoder: 'x264', encoderFallback: true, methodFallback: true },
    ]
  );
  assert.deepEqual(
    planCaptureAttempts({ platform: 'win32', mode: 'window', displayPrimary: true, hasDdagrab: true, encoder: 'x264' }),
    [{ method: 'gdigrab-window', encoder: 'x264', encoderFallback: false, methodFallback: false }]
  );
  assert.deepEqual(
    planCaptureAttempts({ platform: 'win32', mode: 'screen', displayPrimary: false, hasDdagrab: true, encoder: 'auto' }),
    [
      { method: 'gdigrab', encoder: 'auto', encoderFallback: false, methodFallback: false },
      { method: 'gdigrab', encoder: 'x264', encoderFallback: true, methodFallback: false },
    ]
  );
  assert.deepEqual(
    planCaptureAttempts({ platform: 'win32', mode: 'screen', displayPrimary: true, hasDdagrab: false, encoder: 'x264' }),
    [{ method: 'gdigrab', encoder: 'x264', encoderFallback: false, methodFallback: false }]
  );
  assert.deepEqual(
    planCaptureAttempts({ platform: 'linux', mode: 'screen', displayPrimary: true, hasDdagrab: false, encoder: 'vaapi' }),
    [
      { method: 'x11grab', encoder: 'vaapi', encoderFallback: false, methodFallback: false },
      { method: 'x11grab', encoder: 'x264', encoderFallback: true, methodFallback: false },
    ]
  );
  assert.deepEqual(
    planCaptureAttempts({ platform: 'darwin', mode: 'screen', displayPrimary: true, hasDdagrab: false, encoder: 'videotoolbox' }),
    [
      { method: 'avfoundation', encoder: 'videotoolbox', encoderFallback: false, methodFallback: false },
      { method: 'avfoundation', encoder: 'x264', encoderFallback: true, methodFallback: false },
    ]
  );
});

test('window list parsing: keeps useful windows, drops shell windows and duplicates', () => {
  const rows = [
    { pid: 10, app: 'Zyno', title: 'Zyno', hwnd: 1 },
    { pid: 11, app: 'explorer', title: 'Program Manager', hwnd: 2 },
    { pid: 12, app: 'chrome', title: 'YouTube — Google Chrome', hwnd: 3 },
    { pid: 13, app: 'chrome', title: 'YouTube — Google Chrome', hwnd: 4 },
    { pid: 14, app: 'ArenaRunner', title: '  Arena   Runner  ', hwnd: 5 },
    { pid: 15, app: 'TextInputHost', title: 'Windows Input Experience', hwnd: 6 },
    { pid: 16, app: 'notepad', title: '', hwnd: 7 },
    { pid: 17, app: 'discord', title: 'Discord', hwnd: 8 },
    { pid: 19, app: 'game', title: 'Owned by us', hwnd: 9 },
  ];
  const parsed = parseWindowList(rows, { excludePid: 19 });
  assert.deepEqual(parsed.map((w) => `${w.app}:${w.title}`), [
    'ArenaRunner:Arena Runner',
    'chrome:YouTube — Google Chrome',
    'discord:Discord',
  ]);
  assert.equal(parsed[0].id, 'Arena Runner');
  // PowerShell returns one object (not a list) when only one window is open.
  const single = parseWindowList({ pid: 21, app: 'Code', title: 'main.js — Visual Studio Code', hwnd: 1 });
  assert.equal(single.length, 1);
  assert.equal(single[0].title, 'main.js — Visual Studio Code');
  assert.deepEqual(parseWindowList(null), []);
});

test('capture args: Windows with system audio only maps a single audio chain', () => {
  const settings = baseSettings();
  settings.mic.enabled = false;
  const { args, hasMic, hasSystem } = buildCaptureArgs({
    settings,
    platform: 'win32',
    resolvedEncoder: 'x264',
    resolvedDevices: { mic: null, system: 'Stereo Mix' },
    bufferDir: 'C:\\temp\\buf',
  });
  assert.equal(hasMic, false);
  assert.equal(hasSystem, true);
  const cmd = args.join(' ');
  assert.doesNotMatch(cmd, /amix/);
  assert.match(cmd, /\[1:a\].*volume=0\.8\[aout\]/);
  assert.match(cmd, /-map \[aout\]/);
});

test('capture args: no audio and cursor off', () => {
  const settings = baseSettings();
  settings.cursor = false;
  settings.mic.enabled = false;
  settings.systemAudio.enabled = false;
  const { args } = buildCaptureArgs({
    settings,
    platform: 'win32',
    resolvedEncoder: 'x264',
    resolvedDevices: { mic: null, system: null },
    bufferDir: 'C:\\temp\\buf',
  });
  const cmd = args.join(' ');
  assert.match(cmd, /-draw_mouse 0/);
  assert.doesNotMatch(cmd, /-f dshow/);
  assert.doesNotMatch(cmd, /-c:a aac/);
  assert.doesNotMatch(cmd, /-filter_complex/);
  assert.match(cmd, /-map 0:v:0 -c:v libx264/);
});

test('capture args: Linux x11grab + pulse monitor + vaapi filter', () => {
  const settings = baseSettings();
  settings.resolution = '1080p';
  const { args } = buildCaptureArgs({
    settings,
    platform: 'linux',
    display: { width: 2560, height: 1440, display: ':0' },
    resolvedEncoder: 'vaapi',
    resolvedDevices: { mic: 'alsa_input.usb-mic', system: 'alsa_output.hdmi.monitor' },
    bufferDir: '/tmp/buf',
  });
  const cmd = args.join(' ');
  assert.match(cmd, /-vaapi_device \/dev\/dri\/renderD128/);
  assert.match(cmd, /-f x11grab -framerate 60 -draw_mouse 1 -video_size 2560x1440 -i :0\+0,0/);
  assert.match(cmd, /-f pulse -i alsa_input\.usb-mic/);
  assert.match(cmd, /-f pulse -i alsa_output\.hdmi\.monitor/);
  assert.match(cmd, /-vf scale=-2:'min\(ih,1080\)':flags=lanczos,format=nv12,hwupload/);
  assert.match(cmd, /-c:v h264_vaapi -rc_mode CQP -qp 21/);
});

test('capture args: Linux without a display throws a clear error', () => {
  const settings = baseSettings();
  assert.throws(
    () =>
      buildCaptureArgs({
        settings,
        platform: 'linux',
        display: null,
        resolvedEncoder: 'x264',
        resolvedDevices: { mic: null, system: null },
        bufferDir: '/tmp/buf',
        env: {},
      }),
    /No X11 display/
  );
});

test('capture args: macOS avfoundation screen + audio devices', () => {
  const settings = baseSettings();
  const { args } = buildCaptureArgs({
    settings,
    platform: 'darwin',
    display: { screenIndex: '2' },
    resolvedEncoder: 'videotoolbox',
    resolvedDevices: { mic: '0', system: '1' },
    bufferDir: '/tmp/buf',
  });
  const cmd = args.join(' ');
  assert.match(cmd, /-f avfoundation -framerate 60 -capture_cursor 1 -capture_mouse_clicks 0 -i 2:none/);
  assert.match(cmd, /-f avfoundation -i :0/);
  assert.match(cmd, /-f avfoundation -i :1/);
  assert.match(cmd, /-c:v h264_videotoolbox -realtime 1/);
});

test('encoder args: quality presets and hardware encoders', () => {
  const standard = buildEncoderArgs('x264', 'standard', 30).join(' ');
  assert.match(standard, /-preset superfast -crf 22 -maxrate 20M/);
  assert.match(standard, /-g 30 /);
  const ultra = buildEncoderArgs('x264', 'ultra', 60).join(' ');
  assert.match(ultra, /-preset fast -crf 15 -maxrate 80M/);
  assert.match(ultra, /-force_key_frames expr:gte\(t,n_forced\*1\)/);
  assert.match(buildEncoderArgs('nvenc', 'high', 60).join(' '), /-c:v h264_nvenc .* -rc vbr -cq 21 -b:v 0 -maxrate 40M/);
  assert.match(buildEncoderArgs('qsv', 'high', 60).join(' '), /-c:v h264_qsv .* -global_quality 21/);
  assert.match(buildEncoderArgs('amf', 'high', 60).join(' '), /-c:v h264_amf .* -rc cqp -qp_i 21/);
  assert.match(buildEncoderArgs('videotoolbox', 'high', 60).join(' '), /-c:v h264_videotoolbox .* -q:v 68/);
  assert.match(buildEncoderArgs('vaapi', 'high', 60).join(' '), /-c:v h264_vaapi -rc_mode CQP -qp 21/);
});

test('device parsing: DirectShow names are classified', () => {
  const text = `
[dshow @ 0x1] "Microphone (Realtek(R) Audio)" (audio)
[dshow @ 0x1]   Alternative name "@device_cm_{33D9A762}\\wave_{ABC}"
[dshow @ 0x1] "Stereo Mix (Realtek(R) Audio)" (audio)
[dshow @ 0x1] "CABLE Output (VB-Audio Virtual Cable)" (audio)
[dshow @ 0x1] "HD Webcam" (video)
`;
  const parsed = parseDshowDevices(text);
  assert.deepEqual(parsed.microphones.map((d) => d.id), ['Microphone (Realtek(R) Audio)']);
  assert.deepEqual(parsed.systemAudio.map((d) => d.id), ['Stereo Mix (Realtek(R) Audio)', 'CABLE Output (VB-Audio Virtual Cable)']);
});

test('device parsing: AVFoundation screens, mics and virtual system audio', () => {
  const text = `
[AVFoundation indev @ 0x7f] AVFoundation video devices:
[AVFoundation indev @ 0x7f] [0] FaceTime HD Camera
[AVFoundation indev @ 0x7f] [1] Capture screen 0
[AVFoundation indev @ 0x7f] [2] Capture screen 1
[AVFoundation indev @ 0x7f] AVFoundation audio devices:
[AVFoundation indev @ 0x7f] [0] MacBook Pro Microphone
[AVFoundation indev @ 0x7f] [1] BlackHole 2ch
`;
  const parsed = parseAvfoundationDevices(text);
  assert.deepEqual(parsed.screens.map((s) => s.id), ['1', '2']);
  assert.deepEqual(parsed.microphones.map((d) => d.id), ['0']);
  assert.deepEqual(parsed.systemAudio.map((d) => d.id), ['1']);
});

test('device parsing: PulseAudio/PipeWire sources split monitors from microphones', () => {
  const text = `Source #54
\tState: SUSPENDED
\tName: alsa_output.pci-0000_00_1f.3.analog-stereo.monitor
\tDescription: Monitor of Built-in Audio Analog Stereo
\tDriver: PipeWire
\tMonitor of Sink: alsa_output.pci-0000_00_1f.3.analog-stereo

Source #55
\tState: SUSPENDED
\tName: alsa_input.pci-0000_00_1f.3.analog-stereo
\tDescription: Built-in Audio Analog Stereo
\tDriver: PipeWire
\tMonitor of Sink: n/a
`;
  const parsed = parsePactlSources(text);
  assert.equal(parsed.microphones.length, 1);
  assert.equal(parsed.microphones[0].id, 'alsa_input.pci-0000_00_1f.3.analog-stereo');
  assert.equal(parsed.systemAudio.length, 1);
  assert.equal(parsed.systemAudio[0].id, 'alsa_output.pci-0000_00_1f.3.analog-stereo.monitor');
  assert.match(parsed.systemAudio[0].label, /Desktop audio · Built-in Audio Analog Stereo/);
});

test('device picking falls back to the first device', () => {
  const devices = {
    microphones: [{ id: 'mic-1', label: 'One' }, { id: 'mic-2', label: 'Two' }],
    systemAudio: [{ id: 'sys-1', label: 'Sys' }],
  };
  assert.equal(pickDevice('mic', 'auto', devices), 'mic-1');
  assert.equal(pickDevice('mic', 'mic-2', devices), 'mic-2');
  assert.equal(pickDevice('mic', 'missing', devices), 'mic-1');
  assert.equal(pickDevice('system', 'auto', { microphones: [], systemAudio: [] }), null);
});

test('engine hard stop removes the temp buffer folder', () => {
  const { CaptureEngine } = require('../electron/capture');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zyno-buffer-'));
  const bufferDir = path.join(root, 'buffer');
  fs.mkdirSync(bufferDir, { recursive: true });
  fs.writeFileSync(path.join(bufferDir, 'seg_000000.ts'), 'temp');
  const engine = new CaptureEngine({
    ffmpegPath: path.join(root, 'no-ffmpeg-here'),
    getSettings: () => defaultSettings(root),
    bufferDir,
    thumbDir: path.join(root, 'thumbs'),
    platform: 'linux',
  });
  engine.killNow();
  assert.equal(fs.existsSync(bufferDir), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('segment list parsing and trailing selection', () => {
  const m3u8 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXTINF:1.021333,
seg_000000.ts
#EXTINF:1.000000,
seg_000001.ts
#EXTINF:1.000000,
seg_000002.ts
#EXTINF:0.980000,
seg_000003.ts
#EXT-X-ENDLIST
`;
  const segments = parseM3u8(m3u8);
  assert.equal(segments.length, 4);
  assert.deepEqual(segments.map((s) => s.name), ['seg_000000.ts', 'seg_000001.ts', 'seg_000002.ts', 'seg_000003.ts']);

  const pick3 = selectTrailingSegments(segments, 3);
  assert.deepEqual(pick3.segments.map((s) => s.name), ['seg_000001.ts', 'seg_000002.ts', 'seg_000003.ts']);
  assert.ok(Math.abs(pick3.total - 2.98) < 0.001);

  const pickAll = selectTrailingSegments(segments, 30);
  assert.equal(pickAll.segments.length, 4);
  assert.ok(Math.abs(pickAll.total - 4.001333) < 0.001);

  const pickShort = selectTrailingSegments(segments, 1);
  assert.deepEqual(pickShort.segments.map((s) => s.name), ['seg_000003.ts']);
});

test('media info parsing and clip names', () => {
  const info = parseMediaInfo(`
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Duration: 00:00:30.07, start: 0.000000, bitrate: 8442 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 8240 kb/s, 60 fps, 60 tbr
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 192 kb/s
`);
  assert.equal(Math.round(info.duration * 100), 3007);
  assert.equal(info.width, 1920);
  assert.equal(info.height, 1080);
  assert.equal(info.hasAudio, true);

  assert.equal(isZynoClipName('Zyno 2026-12-20 17.45.12.mp4'), true);
  assert.equal(isZynoClipName('Zyno_2026-12-20.mp4'), true);
  assert.equal(isZynoClipName('holiday.mp4'), false);
  assert.equal(isZynoClipName('Zyno notes.txt'), false);
  assert.equal(formatFileTimestamp(new Date(2026, 11, 20, 9, 5, 7)), '2026-12-20 09.05.07');
});

test('ffmpeg error formatting picks the useful line', () => {
  const msg = formatFfmpegError(`[dshow @ 0x55] Could not find audio only device with name [Stereo Mix]
[dshow @ 0x55] dummydummy: No such file or directory`);
  assert.match(msg, /No such file or directory|Could not find audio only device/);
  assert.equal(formatFfmpegError(''), 'FFmpeg stopped unexpectedly.');
});

test('format helpers: clock, bytes, hotkeys', async () => {
  const fmt = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'format.js')).href);
  assert.equal(fmt.formatClock(75), '01:15');
  assert.equal(fmt.formatClock(3725), '1:02:05');
  assert.equal(fmt.formatDuration(30), '0:30');
  assert.equal(fmt.formatLongSeconds(30), '30 seconds');
  assert.equal(fmt.formatLongSeconds(120), '2 minutes');
  assert.equal(fmt.formatBytes(1024 * 1024 * 24.6), '24.6 MB');
  assert.equal(fmt.formatBytes(1024 * 1024 * 150), '150 MB');
  assert.equal(fmt.formatResolution(1920, 1080), '1920×1080');
  assert.equal(fmt.prettyHotkey('CommandOrControl+Shift+K', 'win32'), 'Ctrl + Shift + K');
  assert.equal(fmt.prettyHotkey('CommandOrControl+Shift+K', 'darwin'), 'Cmd + Shift + K');

  const make = (props) => ({ key: '', code: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...props });
  assert.equal(fmt.acceleratorFromEvent(make({ key: 'F8', code: 'F8' })).accelerator, 'F8');
  assert.equal(
    fmt.acceleratorFromEvent(make({ key: 'K', code: 'KeyK', ctrlKey: true, shiftKey: true })).accelerator,
    'CommandOrControl+Shift+K'
  );
  assert.equal(fmt.acceleratorFromEvent(make({ key: 'Control', code: 'ControlLeft', ctrlKey: true })), null);
  assert.equal(fmt.acceleratorFromEvent(make({ key: 'Escape', code: 'Escape' })).cancel, true);
  assert.match(fmt.acceleratorFromEvent(make({ key: 'a', code: 'KeyA' })).error, /Add Ctrl/);
  assert.match(fmt.acceleratorFromEvent(make({ key: 'F8', code: 'NumpadEnter' })).accelerator, /F8/);
});
