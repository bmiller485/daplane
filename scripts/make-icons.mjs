/**
 * Renders the app icon to PNG at the sizes home screens want.
 *
 * Hand-rolled rasteriser + PNG encoder so the repo needs no image dependency:
 * the shapes are simple (rounded square, two rings, one plane polygon) and 4x
 * supersampling is enough to keep the edges clean.
 *
 *   node scripts/make-icons.mjs
 */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const SUPERSAMPLE = 4;

// Plane silhouette, top view, in a [-100, 100] box pointing "up" (-y).
const PLANE = [
  [0, -96], [10, -56], [10, -16], [96, 26], [96, 44], [10, 28], [10, 62],
  [38, 86], [38, 96], [0, 80], [-38, 96], [-38, 86], [-10, 62], [-10, 28],
  [-96, 44], [-96, 26], [-10, -16], [-10, -56],
];

const COLORS = {
  backdropTop: [22, 35, 59],
  backdropBottom: [7, 11, 20],
  accent: [77, 163, 255],
};

function renderIcon(size) {
  const scale = size / 512;
  const s = size * SUPERSAMPLE;
  const pixels = new Uint8Array(s * s * 4);

  const cx = s / 2;
  const cy = s / 2;
  const cornerRadius = 112 * scale * SUPERSAMPLE;
  const planeScale = 1.55 * scale * SUPERSAMPLE;
  const planeRotation = (38 * Math.PI) / 180;

  const rotated = PLANE.map(([x, y]) => {
    const rx = x * Math.cos(planeRotation) - y * Math.sin(planeRotation);
    const ry = x * Math.sin(planeRotation) + y * Math.cos(planeRotation);
    return [cx + rx * planeScale, cy + ry * planeScale];
  });

  for (let y = 0; y < s; y += 1) {
    for (let x = 0; x < s; x += 1) {
      const index = (y * s + x) * 4;

      if (!insideRoundedSquare(x, y, s, cornerRadius)) {
        pixels[index + 3] = 0;
        continue;
      }

      // Diagonal backdrop gradient.
      const t = (x / s + y / s) / 2;
      let [r, g, b] = mix(COLORS.backdropTop, COLORS.backdropBottom, t);

      // Two faint radar rings.
      const distance = Math.hypot(x - cx, y - cy);
      for (const [radius, width, alpha] of [
        [168 * scale * SUPERSAMPLE, 10 * scale * SUPERSAMPLE, 0.22],
        [104 * scale * SUPERSAMPLE, 8 * scale * SUPERSAMPLE, 0.14],
      ]) {
        if (Math.abs(distance - radius) < width / 2) {
          [r, g, b] = mix([r, g, b], COLORS.accent, alpha);
        }
      }

      if (pointInPolygon(x + 0.5, y + 0.5, rotated)) {
        [r, g, b] = COLORS.accent;
      }

      pixels[index] = r;
      pixels[index + 1] = g;
      pixels[index + 2] = b;
      pixels[index + 3] = 255;
    }
  }

  return downsample(pixels, s, size);
}

function insideRoundedSquare(x, y, size, radius) {
  const px = x + 0.5;
  const py = y + 0.5;
  const inX = Math.min(px, size - px);
  const inY = Math.min(py, size - py);
  if (inX >= radius || inY >= radius) return inX >= 0 && inY >= 0;
  return Math.hypot(radius - inX, radius - inY) <= radius;
}

function pointInPolygon(x, y, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function mix(a, b, t) {
  const clamped = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * clamped),
    Math.round(a[1] + (b[1] - a[1]) * clamped),
    Math.round(a[2] + (b[2] - a[2]) * clamped),
  ];
}

function downsample(pixels, from, to) {
  const factor = from / to;
  const out = new Uint8Array(to * to * 4);

  for (let y = 0; y < to; y += 1) {
    for (let x = 0; x < to; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < factor; sy += 1) {
        for (let sx = 0; sx < factor; sx += 1) {
          const index = ((y * factor + sy) * from + (x * factor + sx)) * 4;
          const alpha = pixels[index + 3] / 255;
          r += pixels[index] * alpha;
          g += pixels[index + 1] * alpha;
          b += pixels[index + 2] * alpha;
          a += alpha;
        }
      }
      const samples = factor * factor;
      const index = (y * to + x) * 4;
      out[index] = a > 0 ? Math.round(r / a) : 0;
      out[index + 1] = a > 0 ? Math.round(g / a) : 0;
      out[index + 2] = a > 0 ? Math.round(b / a) : 0;
      out[index + 3] = Math.round((a / samples) * 255);
    }
  }
  return out;
}

/* ------------------------------------------------------------- PNG encoding */

function encodePng(rgba, size) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/* ---------------------------------------------------------------------- Run */

mkdirSync(OUT_DIR, { recursive: true });
for (const size of [192, 512]) {
  const png = encodePng(renderIcon(size), size);
  const path = join(OUT_DIR, `icon-${size}.png`);
  writeFileSync(path, png);
  console.log(`wrote ${path} (${png.length} bytes)`);
}
