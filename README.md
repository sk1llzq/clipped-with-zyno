# Zyno

A tiny game clipper for Windows. Zyno keeps the last few seconds of your screen in memory. Press **F8** and it saves those seconds as an MP4 file.

The interface is barebones: one small window with a start/stop button, a save button, a clip length picker and a list of saved clips. It is flat and monochrome (black, grey, silver, white), with no gradients.

## What it does

- **Replay buffer** — records your primary screen with FFmpeg and keeps the last 15, 30, 60 or 120 seconds. Start and stop the buffer in the window.
- **Save clip** — press **F8** or the **Save clip** button. The clip goes to your Videos folder (`Videos\Zyno`) as an MP4 file.
- **Audio** — mixes system audio and microphone by default, with low delay.
- **Clips list** — the window shows saved clips. Click a clip to show it in File Explorer. **Open folder** opens the clips folder.
- **Tray + shortcut** — Zyno keeps running in the tray while it is open. The F8 shortcut works while you play. Closing the window quits Zyno.
- **Encoder** — uses a hardware encoder when your PC has one (NVENC, QSV, AMF) and falls back to CPU x264.

There are no settings screens. The defaults live in `electron/settings.js`.

## Run from source

```
npm install
npm start
```

`npm start` opens the Electron app. `npm run check` runs static checks. `npm test` runs the unit and capture tests.

## Build the Windows exe

```
npm run dist
```

This builds `dist\Zyno-Portable-1.2.0.exe`, a single portable exe. Double-click it to run Zyno. A ZIP of the unpacked app is also in `dist` (`Zyno-1.2.0-win-x64.zip`): extract it and run `Zyno.exe` if the single exe does not open.

## Files

- `electron/main.js` — window, tray, global shortcut, IPC.
- `electron/capture.js` — replay buffer and clip saving.
- `electron/ffmpeg.js` — FFmpeg arguments, devices and encoders.
- `electron/clips.js` — clips folder scan, thumbnails, media info.
- `electron/settings.js` — default settings and settings file.
- `src/index.html`, `src/styles.css`, `src/app.js`, `src/format.js` — the window.
- `scripts/` — checks and FFmpeg setup for Windows builds.
- `test/` — tests.
