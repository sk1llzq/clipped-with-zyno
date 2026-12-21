# Zyno — game clipper

Zyno keeps the last few seconds of your screen or game window in a small
rolling buffer and saves them as a high-quality MP4 the moment something good
happens. It records video, your microphone and system audio, and saves clips
with one key press — no editing, no re-encoding, no waiting.

- **Pick what to capture** — record a whole screen (any monitor) or one window (Windows). The choice sits right above **Start buffer** on the Clips screen.
- **Fast screen capture** — on Windows, Zyno uses Desktop Duplication (DXGI) for the primary screen, then falls back to GDI if that is not available. Hardware encoders (NVIDIA, AMD, Intel, Apple) are used when your PC has one, with CPU x264 as the safe fallback.
- **Audio in step with video** — Windows audio devices use a 50 ms buffer instead of the 500 ms default, so sound stays aligned with the picture.
- **Replay buffer** — pick 15 s, 30 s, 60 s or 2 min. Press `F8` (or your own shortcut) to save the last moments.
- **High quality** — H.264 in MP4, up to 60 FPS and native resolution. Standard, High and Ultra presets.
- **Mic + system audio** — both are mixed into the clip. Each one has its own on/off switch, device picker and volume slider.
- **Live preview with an off switch** — off by default. While the buffer runs, preview frames come from the buffer itself, so the preview costs almost nothing. It never goes into clips.
- **Your clips folder** — change where clips are saved at any time. Zyno works only with its own `Zyno ...mp4` files in that folder.
- **Clip library** — play, show in folder or delete clips inside the app.
- **Monochrome terminal look** — pure black, grey, silver and white. Sharp corners, hairline borders, monospace data tags, candlestick art and no gradients. Fonts are bundled, so it works offline.
- **Lightweight** — no framework, no bundler, no background services. One window, one FFmpeg process while the buffer runs, and nothing else.
- **Tray + global shortcut** — Zyno lives in the tray and the shortcut works while you play. By default closing the window quits Zyno; turn on **Close to tray** in Settings to keep it running hidden.

## What is new in 1.1.2

- **A hidden old Zyno no longer blocks a new start** — if an older Zyno is still running in the background and does not show its window, the new copy ends it and opens a fresh window on its own.
- **The startup log starts at once** — Zyno writes `%APPDATA%\Zyno\zyno-startup.log` from the first line of the process, so a start that fails early still leaves a trace.
- **Closing the window quits Zyno by default** — the **Close to tray** switch in Settings still turns the old behaviour on.
- **ZIP download** — `dist/Zyno-1.1.2-win-x64.zip` holds the unpacked app. Extract it and run `Zyno.exe` if the single-file exe does not open.
- If Zyno still does not open, open `%APPDATA%\Zyno` in File Explorer and send the last lines of `zyno-startup.log`. If that file does not exist, Windows blocked the exe before Zyno could run (check Windows Security → Protection history).

### From 1.1.1

- **Startup fix** — the window now opens right away. FFmpeg checks used to run before the window existed and could hold it back for many seconds, which looked like nothing happened. They now run after the window is on screen.

- Screen and window picker (Clips screen → **Capture source**), with a refresh button for the window list.
- Primary-screen capture on Windows now uses Desktop Duplication, which is much lighter than the old GDI grab. Zyno falls back to GDI on its own, and also falls back to CPU x264 if a hardware encoder fails to start.
- Audio delay fix: DirectShow audio inputs use `-audio_buffer_size 50` (the default is about 500 ms) with a small 16 MB device buffer.
- The live preview no longer grabs all screens 7 times a second. It starts off (also after updating from 1.0.x), reads frames from the buffer while recording, and uses a slow snapshot when the buffer is off.
- Buffer playlist is capped and old temp segments are cleaned from disk, so long sessions stay small. Saving a clip stays fast and ends at the moment you press the key, even after the playlist is full.
- While the buffer runs, the tag next to the encoder shows the capture path: `DXGI` (Desktop Duplication), `GDI`, `GDI WIN` (window), `X11` or `AVF`.
- New monochrome crypto-terminal interface: black, grey, silver and white only. Ticker bar, ledger card with session hash and vault index, hex clip tags, candle-feed art, sharp corners and restyled mono demo scenes.

## Download the Windows app (.exe)

A prebuilt 64-bit Windows program is in the `dist/` folder:

| File | What it is |
| --- | --- |
| `dist/Zyno-Portable-1.1.2.exe` | Single-file app. Double-click it, no install. |
| `dist/Zyno-Setup-1.1.2.exe` | Installer, built with `npm run dist:setup` (Start menu and desktop shortcut). |
| `dist/Zyno-1.1.2-win-x64.zip` | Unpacked app folder. Extract it, then run `Zyno.exe`. |

FFmpeg is inside the exe, so nothing else needs to be installed.

The exe is not code-signed yet. On first launch Windows SmartScreen may ask you
to confirm (**More info → Run anyway**).

## Run from source

Needs Node.js 20 or newer.

```bash
npm install
npm start
```

`npm install` also runs `scripts/setup-ffmpeg.mjs`:

- **Windows / macOS** — the bundled FFmpeg (`ffmpeg-static`) is used. No extra step.
- **Linux** — the script downloads a full FFmpeg build into `vendor/ffmpeg/` so PulseAudio/PipeWire desktop audio and hardware encoders work. Run `npm run setup:ffmpeg` to retry at any time.

### Build the .exe yourself

```bash
npm run dist        # single-file Zyno-Portable-1.1.2.exe (Windows or Linux)
npm run dist:setup  # Zyno-Setup-1.1.2.exe installer (Windows; Linux needs wine)
npm run dist:dir    # unpacked folder dist/win-unpacked/Zyno.exe
```

`npm run dist` downloads the Windows FFmpeg build into `vendor/ffmpeg-win/`
(about 81 MB, once), then builds the exe into `dist/`. The installer target
needs wine when it runs on Linux, because it builds the uninstaller with it.
On a Linux machine with little memory, set
`ELECTRON_BUILDER_COMPRESSION_LEVEL=5` before `npm run dist` if packing runs
out of memory.

## System audio setup

Zyno captures game sound through a loopback device that FFmpeg can read:

- **Windows** — turn on **Stereo Mix** in Windows sound settings (Sound Control Panel → Recording → right-click → Show Disabled Devices), or install **VB-Audio Virtual Cable** (free) and route game sound to it. Then press **Refresh devices** in Zyno Settings.
- **macOS** — install **BlackHole** (free), route system sound to it, then pick it under System audio in Zyno Settings. Allow Screen Recording for Zyno when macOS asks.
- **Linux** — works with PulseAudio or PipeWire through `pactl`. Zyno lists your monitor sources ("Desktop audio · …") automatically. Screen capture needs an X11/Xorg session; Wayland is not supported yet.

The microphone works on all three systems with no extra tools.

## Good to know

- **Screen vs window** — **Screen** records one monitor. On Windows the primary screen uses Desktop Duplication (DXGI); other monitors and all **Window** captures use GDI. Window capture follows one window, so keep it open and not minimized. The window list shows the main window of each open app; if a window is missing, use **Screen**.
- **Some games show black in window mode** — that happens when a game draws with hardware acceleration and GDI cannot read it. Use **Screen** capture, or set the game to borderless windowed mode.
- **Fullscreen games** — borderless windowed mode works best. Exclusive fullscreen can hide the cursor or slow down capture on Windows.
- **If it feels laggy** — use a hardware encoder (Settings → Encoder → Automatic), try 30 FPS, or set Resolution to 1080p or 720p. The Capture source picker helps too: record one window or one monitor instead of everything.
- **Buffer restarts** — changing the capture source, frame rate, quality, resolution, encoder or audio settings restarts a running buffer. The seconds recorded before the change are dropped.
- **Hotkey** — `F8` by default. Change it in Settings → Shortcut & app. If another app already uses the key, Zyno tells you and keeps the old shortcut.
- **Where clips go** — by default `Videos/Zyno` (`~/Videos/Zyno` on Linux/macOS). Change it in Settings → Vault.
- **Preview** — off by default. While the buffer runs, Zyno reads one JPEG frame from the newest buffer segment about once a second; while the buffer is off it takes a slow screen or window snapshot. Preview frames are never written to disk or added to clips.
- **Disk use** — the replay buffer is a set of 1-second temp files in the app data folder (`buffer/`). They are trimmed to the clip length plus about 30 seconds, removed when the buffer stops, and removed again when Zyno quits (or on the next start if Windows still had a file open).
- **Window does not show** — Zyno writes a startup log to `%APPDATA%\Zyno\zyno-startup.log` on Windows (`~/.config/Zyno/` on Linux, `~/Library/Application Support/Zyno/` on macOS). If a hidden Zyno is already running and does not answer, the new start ends it and opens a new window. If the log does not exist, Windows blocked the exe (Windows Security → Protection history); unpack the ZIP and run `Zyno.exe` instead.

## How it works

1. FFmpeg records the chosen screen or window and the audio into 1-second MPEG-TS segments in a temp folder. The playlist only keeps the last `clip length + 20` entries (at least 40); older segment files are deleted from disk.
2. **Save clip** waits for the segment that is recording to finish (it detects the new entry by name, not by playlist length), takes the trailing segments that cover the clip length and joins them into an MP4 with stream copy (`-c copy -movflags +faststart`). Nothing is re-encoded, so quality is untouched and saving is fast.
3. Audio inputs are resampled to 48 kHz stereo, each one is scaled by its volume, then both are mixed with `amix` and encoded as AAC 192 kb/s.
4. A thumbnail is read from the new clip without ffprobe, and the clip appears in the library right away.
5. When a capture does not start, the engine tries the next plan: fast screen capture, then GDI, then CPU x264. It only reports an error when every plan fails.

## Browser demo

Want to look at the interface without installing anything?

```bash
npm run web
```

Open `http://localhost:3000`. The browser demo simulates the bridge (fake
preview, sample clips, simulated screen and window lists, no real capture) and
shows a **BROWSER DEMO** banner. The real app is the desktop one.

## Tests and checks

```bash
npm run check   # syntax, flat design rule (no gradients), required assets
npm test        # unit tests + a real FFmpeg capture/save integration test
```

The integration test runs FFmpeg on a synthetic 640×360 test pattern with two
audio tones, saves a clip, checks the MP4, thumbnail and buffer preview frame,
then cleans up.

## Project layout

```
electron/          desktop app (main process, preload bridge, capture engine)
  main.js          window, tray, shortcut, media protocol, IPC, source lists
  preload.js       safe window.zyno bridge for the page
  capture.js       replay buffer engine (start, fallback, stop, save, preview frame)
  ffmpeg.js        FFmpeg lookup, encoders, capture arguments, device parsing
  sources.js       window list (PowerShell on Windows, async) and its parser
  clips.js         clip scanning, media info, thumbnails, helper processes
  settings.js      defaults, validation, save/load
src/               interface (plain HTML, CSS and ES modules)
  index.html       app shell
  styles.css       monochrome terminal theme, no gradients
  app.js           views, settings form, preview, player, dialogs
  demo.js          simulated bridge for the browser demo
  format.js        formatting and hotkey helpers
  icons.js         inline SVG icons
  fonts/           bundled Space Grotesk + JetBrains Mono
  demo/            sample clips for the browser demo
assets/            app and tray icons
scripts/           dev server, FFmpeg setup, icon/demo generators, checks
test/              unit and integration tests
vendor/            downloaded FFmpeg builds (not in git)
dist/              built .exe files (not in git)
```

## Settings file

Zyno stores settings in the app data folder (`%APPDATA%\Zyno` on Windows,
`~/.config/Zyno` on Linux, `~/Library/Application Support/Zyno` on macOS) as
`settings.json`. Delete it to reset Zyno. A saved capture source looks like
this:

```json
"capture": { "mode": "screen", "screenId": "primary", "windowTitle": "", "windowApp": "" }
```

Set `mode` to `window` and `windowTitle` to an exact window title to record one
window.
