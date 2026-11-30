/**
 * Generates crisp, supersampled PNG PWA icons (any, maskable with safe-zone margin,
 * and 180x180 apple-touch-icon) with zero external native dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function lerp(a, b, t) {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

function distToArc(px, py, cx, cy, r, startAngle, endAngle) {
  const dx = px - cx;
  const dy = py - cy;
  const angle = Math.atan2(dy, dx);
  const d = Math.hypot(dx, dy);
  if (angle >= startAngle && angle <= endAngle) {
    return Math.abs(d - r);
  }
  const x1 = cx + Math.cos(startAngle) * r;
  const y1 = cy + Math.sin(startAngle) * r;
  const x2 = cx + Math.cos(endAngle) * r;
  const y2 = cy + Math.sin(endAngle) * r;
  return Math.min(Math.hypot(px - x1, py - y1), Math.hypot(px - x2, py - y2));
}

function inBookPage(nx, ny, side) {
  // side: -1 left, +1 right. Coordinates in normalized [-1, 1] icon space.
  const x = side * nx; // positive toward outer edge
  if (x < 0.045 || x > 0.56) return false;
  const t = (x - 0.045) / (0.56 - 0.045); // 0 near spine, 1 at outer edge
  // Gentle curved book top & bottom edge
  const topY = 0.14 - Math.sin(t * Math.PI * 0.85) * 0.095;
  const botY = 0.52 - Math.sin(t * Math.PI * 0.85) * 0.085;
  return ny >= topY && ny <= botY;
}

function sampleIcon(u, v, { maskable, rounded }) {
  // u, v in [0, 1]
  // Background radial gradient (#1E293B center-top -> #0B1120 edges)
  const bgDist = Math.hypot(u - 0.5, v - 0.35) / 0.75;
  let r = lerp(30, 11, bgDist);
  let g = lerp(41, 17, bgDist);
  let b = lerp(59, 32, bgDist);
  let a = 255;

  if (rounded && !maskable) {
    // Soft squircle corner alpha
    const rad = 0.21;
    const qx = Math.abs(u - 0.5) - (0.5 - rad);
    const qy = Math.abs(v - 0.5) - (0.5 - rad);
    if (qx > 0 && qy > 0) {
      const cd = Math.hypot(qx, qy);
      if (cd > rad) {
        return [0, 0, 0, 0];
      }
    }
  }

  // Scale emblem inside safe zone (maskable uses 0.72 scale for generous ~15-20% padding)
  const scale = maskable ? 0.70 : 0.88;
  const nx = (u - 0.5) / (0.5 * scale);
  const ny = (v - 0.5) / (0.5 * scale);

  // Soundwave arcs centered at (0, -0.02)
  const arcCenterY = -0.02;
  const startA = -Math.PI * 0.76;
  const endA = -Math.PI * 0.24;

  const dOuter = distToArc(nx, ny, 0, arcCenterY, 0.44, startA, endA);
  const dInner = distToArc(nx, ny, 0, arcCenterY, 0.24, startA, endA);
  const dDot = Math.hypot(nx, ny - (-0.06));

  const goldT = Math.max(0, Math.min(1, (nx + 0.5) * 0.8 + (ny + 0.5) * 0.2));
  const gr = lerp(251, 217, goldT);
  const gg = lerp(191, 119, goldT);
  const gb = lerp(36, 6, goldT);

  if (dOuter <= 0.052 || dInner <= 0.052 || dDot <= 0.065) {
    return [gr, gg, gb, a];
  }

  // Left page (bright ivory #F8FAFC)
  if (inBookPage(nx, ny, -1)) {
    return [248, 250, 252, a];
  }
  // Right page (cool ivory #E2E8F0)
  if (inBookPage(nx, ny, 1)) {
    return [226, 232, 240, a];
  }

  // Book spine pill in gold
  if (Math.abs(nx) <= 0.032 && ny >= 0.12 && ny <= 0.54) {
    return [gr, gg, gb, a];
  }

  return [r, g, b, a];
}

function renderIcon(size, options) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 3; // 3x3 supersampling for clean anti-aliasing
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;
          const [r, g, b, a] = sampleIcon(u, v, options);
          sr += r;
          sg += g;
          sb += b;
          sa += a;
        }
      }
      const n = ss * ss;
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(sr / n);
      rgba[idx + 1] = Math.round(sg / n);
      rgba[idx + 2] = Math.round(sb / n);
      rgba[idx + 3] = Math.round(sa / n);
    }
  }
  return encodePNG(size, size, rgba);
}

fs.mkdirSync(PUBLIC_DIR, { recursive: true });

const targets = [
  { name: 'pwa-192x192.png', size: 192, maskable: false, rounded: true },
  { name: 'pwa-512x512.png', size: 512, maskable: false, rounded: true },
  { name: 'pwa-maskable-192x192.png', size: 192, maskable: true, rounded: false },
  { name: 'pwa-maskable-512x512.png', size: 512, maskable: true, rounded: false },
  { name: 'apple-touch-icon.png', size: 180, maskable: true, rounded: false },
];

for (const t of targets) {
  const buf = renderIcon(t.size, { maskable: t.maskable, rounded: t.rounded });
  fs.writeFileSync(path.join(PUBLIC_DIR, t.name), buf);
  console.log(`Generated public/${t.name} (${t.size}x${t.size}, ${buf.length} bytes)`);
}
