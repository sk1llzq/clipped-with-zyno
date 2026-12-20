# Zyno — game clipper

Zyno keeps the last few seconds of your screen in a small rolling buffer and
saves them as a high-quality MP4 the moment something good happens. It records your screen,
your microphone and system audio, and saves clips with one key press — no
editing, no re-encoding, no waiting.

- **Replay buffer** — pick 15 s, 30 s, 60 s or 2 min. Press `F8` (or your own shortcut) to save the last moments.
- **High quality** — H.264 in MP4, up to 60 FPS and native resolution. Standard, High and Ultra presets. Hardware encoders (NVIDIA, AMD, Intel, Apple) are used when your PC has one, with CPU x264 as the safe fallback.
- **Mic + system audio** — both are mixed into the clip. Each one has its own on/off switch, device picker and volume slider.
- **Live preview with an off switch** — a low-cost screen check. Turn it off to save even more resources.
- **Your clips folder** — change where clips are saved at any time. Zyno works only with its own `Zyno ...mp4` files in that folder.
- **Clip library** — play, show in folder or delete clips inside the app.
- **Flat, clean interface** — dark panels, lime accent, no gradients. Fonts are bundled, so it works offline.
- **Lightweight** — no framework, no bundler, no background services. One window, one FFmpeg process while the buffer runs, and nothing else.
- **Tray + global shortcut** — close the window and Zyno keeps running in the tray, so the shortcut still works while you play.

## Download the Windows app (.exe)

A prebuilt 64-bit Windows program is in the `dist/` folder:

| File | What it is |
| --- | --- |
| `dist/Zyno-Portable-1.0.0.exe` | Single-file app. Double-click it, no install. |
| `dist/Zyno-Setup-1.0.0.exe` | Installer, built with `npm run dist:setup` (Start menu and desktop shortcut). |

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
npm run dist        # single-file Zyno-Portable-1.0.0.exe (Windows or Linux)
npm run dist:setup  # Zyno-Setup-1.0.0.exe installer (Windows; Linux needs wine)
npm run dist:dir    # unpacked folder dist/win-unpacked/Zyno.exe
```

`npm run dist` downloads the Windows FFmpeg build into `vendor/ffmpeg-win/`
(about 29 MB, once), then builds the exe into `dist/`. The installer target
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

- **Fullscreen games** — borderless windowed mode works best. Exclusive fullscreen can hide the cursor or slow down desktop capture on Windows. Zyno uses desktop capture (DXGI not required), so it works with any game or app, including desktop and browser windows.
- **Hotkey** — `F8` by default. Change it in Settings → Shortcut & app. If another app already uses the key, Zyno tells you and keeps the old shortcut.
- **Where clips go** — by default `Videos/Zyno` (`~/Videos/Zyno` on Linux/macOS). Change it in Settings → Storage.
- **Preview** — preview frames are sent only to the Zyno window at a low frame rate. They are never written to disk or added to clips.
- **Disk use** — the replay buffer is a set of 1-second temp files in the app data folder (`buffer/`). They are trimmed to the clip length plus 30 seconds, removed when the buffer stops, and removed again when Zyno quits (or on the next start if Windows still had a file open).

## How it works

1. FFmpeg records the screen and audio into 1-second MPEG-TS segments in a temp folder.
2. **Save clip** takes the trailing segments that cover the clip length and joins them into an MP4 with stream copy (`-c copy -movflags +faststart`). Nothing is re-encoded, so quality is untouched and saving is fast.
3. Audio inputs are resampled to 48 kHz stereo, each one is scaled by its volume, then both are mixed with `amix` and encoded as AAC 192 kb/s.
4. A thumbnail is read from the new clip without ffprobe, and the clip appears in the library right away.

## Browser demo

Want to look at the interface without installing anything?

```bash
npm run web
```

Open `http://localhost:3000`. The browser demo simulates the bridge (fake
preview, sample clips, no real capture) and shows a **BROWSER DEMO** banner.
The real app is the desktop one.

## Tests and checks

```bash
npm run check   # syntax, flat design rule (no gradients), required assets
npm test        # unit tests + a real FFmpeg capture/save integration test
```

The integration test runs FFmpeg on a synthetic 640×360 test pattern with two
audio tones, saves a clip, checks the MP4 and thumbnail, then cleans up.

## Project layout

```
electron/          desktop app (main process, preload bridge, capture engine)
  main.js          window, tray, shortcut, media protocol, IPC
  preload.js       safe window.zyno bridge for the page
  capture.js       replay buffer engine (start, stop, save)
  ffmpeg.js        FFmpeg lookup, encoders, capture arguments, device parsing
  clips.js         clip scanning, media info, thumbnails
  settings.js      defaults, validation, save/load
src/               interface (plain HTML, CSS and ES modules)
  index.html       app shell
  styles.css       flat dark theme, no gradients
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
`settings.json`. Delete it to reset Zyno.
