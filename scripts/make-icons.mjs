#!/usr/bin/env node
/**
 * Draws the Zyno app/tray icons as PNG files with no image dependencies.
 * Brand mark: lime rounded tile with a bold cut-out Z.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'assets');

// 40x40 design space
const Z_POINTS = [
  [11, 10.5], [29, 10.5], [29, 14.8], [19.4, 24.6], [29, 24.6],
  [29, 29.5], [11, 29.5], [11, 25.2], [20.6, 15.4], [11, 15.4],
];

function pointInPolygon(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inRoundedRect(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function mix(a, b, t) {
  return Math.round(a + (b - a) * t);
}

function renderIcon(size) {
  const SS = 4;
  const scale = 40 / size;
  const tile = [200, 242, 78]; // #c8f24e
  const ink = [13, 16, 10]; // #0d100a
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const u = ((px + (sx + 0.5) / SS) / size) * 40;
          const v = ((py + (sy + 0.5) / SS) / size) * 40;
          if (!inRoundedRect(u, v, 40, 10.2)) continue;
          const isInk = pointInPolygon(u, v, Z_POINTS);
          const c = isInk ? ink : tile;
          r += c[0];
          g += c[1];
          b += c[2];
          a += 1;
        }
      }
      const n = SS * SS;
      const idx = (py * size + px) * 4;
      if (a === 0) {
        pixels[idx] = 0; pixels[idx + 1] = 0; pixels[idx + 2] = 0; pixels[idx + 3] = 0;
      } else {
        // Composite on straight alpha: colors are only averaged over covered samples.
        pixels[idx] = Math.round(r / a);
        pixels[idx + 1] = Math.round(g / a);
        pixels[idx + 2] = Math.round(b / a);
        pixels[idx + 3] = Math.round((a / n) * 255);
      }
      void scale;
      void mix;
    }
  }
  return pixels;
}

// ---- Minimal PNG encoder (RGBA, 8-bit, filter 0) ----
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const [file, size] of [['icon.png', 512], ['tray.png', 32], ['tray@2x.png', 64]]) {
  const png = encodePng(size, size, renderIcon(size));
  fs.writeFileSync(path.join(OUT_DIR, file), png);
  console.log(`wrote assets/${file} (${size}x${size}, ${png.length} bytes)`);
}
