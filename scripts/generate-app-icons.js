// Generate native app icons from cue's established pinwheel mark without a
// platform GUI or a native image dependency. Run with: npm run icons
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const outputDirectory = path.join(__dirname, '..', 'build-resources');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  name.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return chunk;
}

function encodePng(width, height, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (width * 4 + 1);
    rows[rowOffset] = 0;
    pixels.copy(rows, rowOffset + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function mix(a, b, amount) {
  return a + (b - a) * Math.max(0, Math.min(1, amount));
}

function composite(base, color, alpha) {
  const sourceAlpha = Math.max(0, Math.min(1, alpha));
  const outputAlpha = sourceAlpha + base[3] * (1 - sourceAlpha);
  if (!outputAlpha) return [0, 0, 0, 0];
  return [
    (color[0] * sourceAlpha + base[0] * base[3] * (1 - sourceAlpha)) / outputAlpha,
    (color[1] * sourceAlpha + base[1] * base[3] * (1 - sourceAlpha)) / outputAlpha,
    (color[2] * sourceAlpha + base[2] * base[3] * (1 - sourceAlpha)) / outputAlpha,
    outputAlpha,
  ];
}

function insideRoundedSquare(x, y) {
  const left = 28;
  const top = 28;
  const right = 996;
  const bottom = 996;
  const radius = 230;
  if (x < left || x > right || y < top || y > bottom) return false;
  const cornerX = Math.max(left + radius, Math.min(x, right - radius));
  const cornerY = Math.max(top + radius, Math.min(y, bottom - radius));
  return Math.hypot(x - cornerX, y - cornerY) <= radius;
}

function insideTriangle(x, y, [a, b, c]) {
  const sign = (p1, p2, p3) => (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1]);
  const point = [x, y];
  const d1 = sign(point, a, b);
  const d2 = sign(point, b, c);
  const d3 = sign(point, c, a);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

const blades = [
  { points: [[512, 512], [336, 390], [512, 298]], alpha: 1 },
  { points: [[512, 512], [634, 336], [726, 512]], alpha: 0.78 },
  { points: [[512, 512], [688, 634], [512, 726]], alpha: 0.56 },
  { points: [[512, 512], [390, 688], [298, 512]], alpha: 0.9 },
];

function sampleIcon(x, y) {
  if (!insideRoundedSquare(x, y)) return [0, 0, 0, 0];
  const diagonal = (x + y) / 2048;
  let color = [mix(18, 11, diagonal), mix(26, 16, diagonal), mix(49, 32, diagonal), 1];
  const centerDistance = Math.hypot(x - 512, y - 512);
  if (centerDistance < 410) color = composite(color, [92, 143, 255], 0.17 * (1 - centerDistance / 410));
  if (centerDistance >= 292 && centerDistance <= 334) {
    const ringT = Math.max(0, Math.min(1, (x + y - 520) / 1030));
    color = composite(color, [mix(168, 159, ringT), mix(201, 130, ringT), 255], 1);
  }
  for (const blade of blades) {
    if (insideTriangle(x, y, blade.points)) color = composite(color, [247, 250, 255], blade.alpha);
  }
  if (Math.hypot(x - 792, y - 250) <= 25) color = composite(color, [217, 232, 255], 0.9);
  return color;
}

function renderIcon(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const samples = size <= 32 ? 5 : size <= 128 ? 4 : 3;
  const scale = 1024 / size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const total = [0, 0, 0, 0];
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const value = sampleIcon((x + (sx + 0.5) / samples) * scale, (y + (sy + 0.5) / samples) * scale);
          for (let channel = 0; channel < 4; channel += 1) total[channel] += value[channel];
        }
      }
      const offset = (y * size + x) * 4;
      const divisor = samples * samples;
      pixels[offset] = Math.round(total[0] / divisor);
      pixels[offset + 1] = Math.round(total[1] / divisor);
      pixels[offset + 2] = Math.round(total[2] / divisor);
      pixels[offset + 3] = Math.round(total[3] / divisor * 255);
    }
  }
  return encodePng(size, size, pixels);
}

function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + images.length * 16;
  const entries = images.map(({ size, png }) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size === 256 ? 0 : size, 0);
    entry.writeUInt8(size === 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map(({ png }) => png)]);
}

fs.mkdirSync(outputDirectory, { recursive: true });
const png = renderIcon(512);
fs.writeFileSync(path.join(outputDirectory, 'icon.png'), png);
const images = [16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: renderIcon(size) }));
fs.writeFileSync(path.join(outputDirectory, 'icon.ico'), buildIco(images));
console.log('Generated build-resources/icon.png and build-resources/icon.ico');
