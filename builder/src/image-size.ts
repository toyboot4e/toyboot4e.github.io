import { readFileSync } from "node:fs";

export type Size = { width: number; height: number };

const ascii = (b: Buffer, at: number, s: string): boolean => b.toString("latin1", at, at + s.length) === s;

// 14-bit dimension fields
const D14 = 16_384;

function webpSize(b: Buffer): Size | null {
  if (ascii(b, 12, "VP8X")) {
    return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  }
  if (ascii(b, 12, "VP8L")) {
    const bits = b.readUInt32LE(21);
    return { width: (bits % D14) + 1, height: (Math.floor(bits / D14) % D14) + 1 };
  }
  if (ascii(b, 12, "VP8 ")) {
    return { width: b.readUInt16LE(26) % D14, height: b.readUInt16LE(28) % D14 };
  }
  return null;
}

function jpegSize(b: Buffer): Size | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      return null;
    }
    const marker = b[i + 1] ?? 0;
    // SOF0..SOF15, minus DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

// Pixel size from the file header (webp / png / gif / jpeg), or null when the
// file is missing or not one of those.
export function imageSize(path: string): Size | null {
  let b: Buffer;
  try {
    b = readFileSync(path);
  } catch {
    return null;
  }
  if (b.length < 30) {
    return null;
  }
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) {
    return webpSize(b);
  }
  if (ascii(b, 1, "PNG")) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (ascii(b, 0, "GIF")) {
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    return jpegSize(b);
  }
  return null;
}
