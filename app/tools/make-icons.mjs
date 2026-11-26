// Generates the PWA icons (icon-192.png, icon-512.png, maskable-512.png)
// with no external dependencies: a tiny PNG encoder on top of node:zlib.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '..', 'web');

// ---------------------------------------------------------------- PNG encode

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ------------------------------------------------------------------- drawing

// Filament spool on a rounded dark square. Everything in fractions of the
// canvas size; `scale` < 1 shrinks the drawing (for the maskable safe zone).
function draw(size, scale = 1) {
  const bg = [16, 21, 28]; // #10151c
  const ring = [245, 158, 11]; // #f59e0b – filament
  const core = [203, 213, 225]; // #cbd5e1 – spool core
  const hole = [16, 21, 28];

  const corner = 0.22;
  const rOuter = 0.40;
  const rInner = 0.21;
  const rCore = 0.155;
  const rHole = 0.075;

  const px = new Uint8ClampedArray(size * size * 4);
  const c = size / 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - c) / size;
      const dy = (y + 0.5 - c) / size;

      // rounded-square background, transparent outside
      const qx = Math.max(Math.abs(dx) - (0.5 - corner), 0);
      const qy = Math.max(Math.abs(dy) - (0.5 - corner), 0);
      if (qx * qx + qy * qy > corner * corner) continue;

      let col = bg;
      const d = Math.hypot(dx, dy) / scale;
      if (d < rHole) col = hole;
      else if (d < rCore) col = core;
      else if (d < rOuter) col = ring;
      // small gap between core and ring stays background -> looks like a spool

      const i = (y * size + x) * 4;
      px[i] = col[0];
      px[i + 1] = col[1];
      px[i + 2] = col[2];
      px[i + 3] = 255;
    }
  }
  return px;
}

// 4x supersample then box-downsample for smooth edges.
function render(size, scale = 1) {
  const ss = size * 4;
  const big = draw(ss, scale);
  const out = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < 4; j++) {
        for (let i = 0; i < 4; i++) {
          const k = ((y * 4 + j) * ss + (x * 4 + i)) * 4;
          r += big[k];
          g += big[k + 1];
          b += big[k + 2];
          a += big[k + 3];
        }
      }
      const n = 16;
      const o = (y * size + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = a / n;
    }
  }
  return out;
}

// ------------------------------------------------------------------------

const targets = [
  ['icon-192.png', 192, 1],
  ['icon-512.png', 512, 1],
  ['maskable-512.png', 512, 0.82], // extra padding for the maskable safe zone
];

for (const [name, size, scale] of targets) {
  const png = encodePNG(size, render(size, scale));
  const file = path.join(outDir, name);
  writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}
