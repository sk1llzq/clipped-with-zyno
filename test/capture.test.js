'use strict';

/**
 * Integration test for the replay-buffer engine using real FFmpeg and a
 * synthetic screen + two synthetic audio sources (mic + system).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { CaptureEngine } = require('../electron/capture');
const { resolveFfmpeg, getCapabilities } = require('../electron/ffmpeg');
const { defaultSettings } = require('../electron/settings');
const { probeMedia, isZynoClipName, scanClips } = require('../electron/clips');

const ffmpegPath = resolveFfmpeg();
const caps = getCapabilities(ffmpegPath);
const hasLavfi = caps.ok && caps.hasLavfi;

test('replay buffer records, mixes audio and saves keyframe-clean MP4 clips', { skip: !hasLavfi ? 'FFmpeg lavfi input unavailable' : false, timeout: 60000 }, async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zyno-test-'));
  const bufferDir = path.join(tmp, 'buffer');
  const thumbDir = path.join(tmp, 'thumbs');
  const clipsDir = path.join(tmp, 'clips');

  const settings = {
    ...defaultSettings(tmp),
    clipLength: 30,
    fps: 30,
    quality: 'standard',
    resolution: 'source',
    encoder: 'x264',
    mic: { enabled: true, device: 'auto', volume: 90 },
    systemAudio: { enabled: true, device: 'auto', volume: 70 },
    storageDir: clipsDir,
  };

  const engine = new CaptureEngine({
    ffmpegPath,
    getSettings: () => settings,
    bufferDir,
    thumbDir,
    platform: 'linux',
    testSource: { video: 'testsrc2=size=640x360:rate=30', mic: true, system: true },
  });

  const statuses = [];
  engine.on('status', (s) => statuses.push(s.state + (s.saving ? '+saving' : '')));
  const emittedClips = [];
  engine.on('clip', (c) => emittedClips.push(c));

  await assert.rejects(() => engine.saveClip({ seconds: 3 }), /Start the buffer/);

  try {
    const started = await engine.start();
    assert.equal(started.state, 'buffering');
    assert.equal(started.encoder, 'x264');
    assert.equal(started.warnings.length, 0);
    assert.equal(started.error, null);

    // Record roughly six seconds of footage with both audio inputs mixed.
    await new Promise((r) => setTimeout(r, 6200));

    const clip = await engine.saveClip({ seconds: 3 });
    assert.equal(clip.path.startsWith(clipsDir), true);
    assert.equal(isZynoClipName(clip.name), true);
    assert.equal(emittedClips.length, 1);
    assert.ok(clip.size > 20_000, 'clip should contain real video data');
    assert.ok(clip.duration >= 2.5 && clip.duration <= 4.5, `expected about 3s, got ${clip.duration}`);
    assert.equal(clip.width, 640);
    assert.equal(clip.height, 360);
    assert.equal(clip.hasAudio, true, 'mixed audio stream must be present');
    assert.ok(clip.thumbPath && fs.existsSync(clip.thumbPath), 'thumbnail must exist');

    const info = await probeMedia(ffmpegPath, clip.path);
    assert.equal(info.hasAudio, true);
    assert.equal(info.width, 640);
    assert.equal(info.height, 360);

    // The live preview grabs one JPEG frame from the newest buffer segment.
    const frame = await engine.getPreviewFrame();
    assert.ok(frame && frame.jpeg && frame.jpeg.length > 500, 'preview frame should be a JPEG');
    assert.equal(frame.jpeg[0], 0xff);
    assert.equal(frame.jpeg[1], 0xd8);
    assert.match(frame.name, /^seg_\d+\.ts$/);

    // Asking for more than is buffered returns everything available so far.
    const shortClip = await engine.saveClip({ seconds: 30 });
    assert.ok(shortClip.duration >= clip.duration - 0.5, 'second clip should cover at least as much footage');
    assert.notEqual(shortClip.path, clip.path, 'clips must get unique names');

    const stopped = await engine.stop();
    assert.equal(stopped.state, 'idle');
    assert.equal(await engine.getPreviewFrame(), null, 'no preview frames while the buffer is off');
    assert.equal(fs.existsSync(bufferDir), false, 'temporary buffer is removed on stop');

    const bank = await scanClips({ ffmpegPath, storageDir: clipsDir, thumbDir });
    assert.equal(bank.length, 2);
    assert.ok(bank.every((c) => c.duration > 0 && c.width === 640 && c.thumbPath));
    assert.ok(statuses.includes('buffering+saving'), 'saving state is reported');
    assert.ok(statuses.includes('buffering'), 'saving state is cleared afterwards');

    // Deleting a clip removes the file.
    await fsp.unlink(clip.path);
    assert.equal(fs.existsSync(clip.path), false);
  } finally {
    engine.killNow();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('save clip stays fast and on time after the buffer playlist is full', { skip: !hasLavfi ? 'FFmpeg lavfi input unavailable' : false, timeout: 60000 }, async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zyno-test-full-'));
  const bufferDir = path.join(tmp, 'buffer');
  const thumbDir = path.join(tmp, 'thumbs');
  const clipsDir = path.join(tmp, 'clips');
  const settings = {
    ...defaultSettings(tmp),
    clipLength: 30,
    fps: 30,
    quality: 'standard',
    resolution: 'source',
    encoder: 'x264',
    mic: { enabled: false, device: 'auto', volume: 100 },
    systemAudio: { enabled: false, device: 'auto', volume: 100 },
    storageDir: clipsDir,
  };
  const engine = new CaptureEngine({
    ffmpegPath,
    getSettings: () => settings,
    bufferDir,
    thumbDir,
    platform: 'linux',
    testSource: { video: 'testsrc2=size=640x360:rate=30', mic: false, system: false },
    listSize: 6, // small playlist so the test reaches the full state in a few seconds
  });
  try {
    await engine.start();
    // Wait until the playlist stops growing (listSize entries).
    let count = 0;
    for (let i = 0; i < 80; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      const text = await fsp.readFile(path.join(bufferDir, 'segments.m3u8'), 'utf8').catch(() => '');
      count = (text.match(/\.ts/g) || []).length;
      if (count >= 6) break;
    }
    assert.equal(count, 6, 'playlist should be full');
    await new Promise((r) => setTimeout(r, 1400)); // let the newest entry roll over

    const before = Date.now();
    const clip = await engine.saveClip({ seconds: 3 });
    const elapsed = Date.now() - before;
    assert.ok(elapsed < 2500, `save waited ${elapsed} ms; a full playlist must not delay saving`);
    assert.ok(clip.duration >= 2.4 && clip.duration <= 4.6, `clip should end near the key press, got ${clip.duration}s`);
  } finally {
    engine.killNow();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('engine start reports a clear error when the capture source fails', { skip: !hasLavfi ? 'FFmpeg lavfi input unavailable' : false, timeout: 20000 }, async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zyno-test-bad-'));
  const settings = { ...defaultSettings(tmp), fps: 30, quality: 'standard', encoder: 'x264' };
  const engine = new CaptureEngine({
    ffmpegPath,
    getSettings: () => settings,
    bufferDir: path.join(tmp, 'buffer'),
    thumbDir: path.join(tmp, 'thumbs'),
    platform: 'linux',
    testSource: { video: 'definitely_not_a_real_filter=1', mic: false, system: false },
  });
  try {
    await assert.rejects(() => engine.start(), /Filter not found|Error|filter/i);
    assert.equal(engine.getStatus().state, 'error');
    assert.ok(engine.getStatus().error);
  } finally {
    engine.killNow();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
