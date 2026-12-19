/** Tiny dependency-free PNG encoder (8-bit RGB, no interlace) used for screenshots. */
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Encodes RGB pixels (length = width * height * 3) as PNG. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  if (rgb.length !== width * height * 3) throw new Error('pixel buffer size mismatch');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Converts little-endian RGB565 (Hyper-V thumbnail format) to RGB888. */
export function rgb565ToRgb(src: Uint8Array): Uint8Array {
  const out = new Uint8Array((src.length / 2) * 3);
  for (let i = 0, o = 0; i + 1 < src.length; i += 2, o += 3) {
    const v = (src[i] ?? 0) | ((src[i + 1] ?? 0) << 8);
    const r = (v >> 11) & 0x1f;
    const g = (v >> 5) & 0x3f;
    const b = v & 0x1f;
    out[o] = (r << 3) | (r >> 2);
    out[o + 1] = (g << 2) | (g >> 4);
    out[o + 2] = (b << 3) | (b >> 2);
  }
  return out;
}

/**
 * Renders a simple synthetic desktop: background, a taskbar, a window whose title bar
 * colour encodes `seed`, and a cursor marker at the last click.
 */
export function renderDesktop(opts: {
  width?: number;
  height?: number;
  seed?: number;
  cursor?: { x: number; y: number } | null;
  windowOpen?: boolean;
}): Buffer {
  const w = opts.width ?? 320;
  const h = opts.height ?? 200;
  const px = new Uint8Array(w * h * 3);
  const set = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
  };
  const rect = (x0: number, y0: number, x1: number, y1: number, c: [number, number, number]) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) set(x, y, c[0], c[1], c[2]);
  };
  rect(0, 0, w, h, [24, 24, 27]);
  rect(0, h - 14, w, h, [9, 9, 11]);
  if (opts.windowOpen !== false) {
    const s = (opts.seed ?? 0) >>> 0;
    rect(Math.floor(w * 0.12), Math.floor(h * 0.12), Math.floor(w * 0.88), Math.floor(h * 0.8), [250, 250, 250]);
    rect(Math.floor(w * 0.12), Math.floor(h * 0.12), Math.floor(w * 0.88), Math.floor(h * 0.12) + 10, [
      60 + (s % 160),
      60 + ((s >> 8) % 160),
      60 + ((s >> 16) % 160),
    ]);
  }
  if (opts.cursor) {
    const { x, y } = opts.cursor;
    const cx = Math.round((x / 1920) * w);
    const cy = Math.round((y / 1080) * h);
    for (let d = -3; d <= 3; d++) {
      set(cx + d, cy, 239, 68, 68);
      set(cx, cy + d, 239, 68, 68);
    }
  }
  return encodePng(w, h, px);
}
