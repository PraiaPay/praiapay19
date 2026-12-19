import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcData = Buffer.concat([typeBuf, data]);
  const crc = crc32(crcData);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc, 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateIconPNG(size, isMaskable = false) {
  const width = size;
  const height = size;

  // Scanlines: (width * 4 + 1) * height
  const rawData = Buffer.alloc((width * 4 + 1) * height);
  const cx = width / 2;
  const cy = height / 2;
  const radius = size * (isMaskable ? 0.42 : 0.46);

  let offset = 0;
  for (let y = 0; y < height; y++) {
    rawData[offset++] = 0; // Filter byte 0 (None)
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);

      // Background: Ocean blue gradient #0284C7 to #0369A1
      const gradFactor = (x + y) / (width + height);
      let r = Math.round(2 + gradFactor * (3 - 2));
      let g = Math.round(132 - gradFactor * (132 - 105));
      let b = Math.round(199 - gradFactor * (199 - 161));
      let a = 255;

      // Draw beach umbrella icon in the center
      const iconDist = Math.hypot(dx, dy);
      const iconScale = size / 512;

      // Umbrella canopy: dome from -140 to 0 relative to center
      const domeY = dy / iconScale + 40;
      const domeX = dx / iconScale;

      if (domeY >= -100 && domeY <= 0 && Math.abs(domeX) <= 130) {
        const domeCurve = Math.sqrt(Math.max(0, 130 * 130 - domeX * domeX)) * 0.77;
        if (domeY >= -domeCurve) {
          // Yellow sun stripe on left/center, white on right
          if (domeX < 15 && domeX > -60) {
            r = 245; g = 158; b = 11; // Amber sun
          } else {
            r = 255; g = 255; b = 255; // White
          }
        }
      }

      // Umbrella pole
      if (domeY > 0 && domeY < 130 && Math.abs(domeX) <= 5) {
        r = 255; g = 255; b = 255;
      }

      // Wave at bottom
      const waveY = dy / iconScale - 110;
      const waveSin = Math.sin(domeX * 0.05) * 8;
      if (Math.abs(waveY - waveSin) < 5 && Math.abs(domeX) < 140) {
        r = 255; g = 255; b = 255; a = 230;
      }

      rawData[offset++] = r;
      rawData[offset++] = g;
      rawData[offset++] = b;
      rawData[offset++] = a;
    }
  }

  // Header chunk
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // Bit depth: 8
  ihdrData[9] = 6; // Color type: RGBA
  ihdrData[10] = 0; // Compression: Deflate
  ihdrData[11] = 0; // Filter: Adaptive
  ihdrData[12] = 0; // Interlace: None

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrChunk = createChunk('IHDR', ihdrData);
  const idatChunk = createChunk('IDAT', zlib.deflateSync(rawData));
  const iendChunk = createChunk('IEND', Buffer.alloc(0));

  return Buffer.concat([signature, ihdrChunk, idatChunk, iendChunk]);
}

const publicDir = path.resolve('public');
fs.writeFileSync(path.join(publicDir, 'pwa-192x192.png'), generateIconPNG(192));
fs.writeFileSync(path.join(publicDir, 'pwa-512x512.png'), generateIconPNG(512));
fs.writeFileSync(path.join(publicDir, 'pwa-maskable-512x512.png'), generateIconPNG(512, true));
fs.writeFileSync(path.join(publicDir, 'apple-touch-icon.png'), generateIconPNG(180));

console.log('Successfully generated PWA PNG icons!');
