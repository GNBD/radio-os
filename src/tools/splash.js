// Host-side renderer for the sample firmware's splash bitmap.
//
// Produces the 320x170 RGB565 image the sample .bin blits to the ST7789.  The
// bytes are stored 4-at-a-time in reverse order so that a little-endian 32-bit
// load from the data segment yields the MSB-first word the SPI peripheral
// shifts out (the same byte-swap a real ESP-IDF SPI driver does).

const W = 320;
const H = 170;

const C = {
  bg0: 0x0841,       // deep navy
  bg1: 0x10a3,
  panel: 0x18e6,
  amber: 0xfd20,
  white: 0xffff,
  grey: 0x8410,
  green: 0x07e0,
  cyan: 0x07ff,
  red: 0xf800,
  yellow: 0xffe0,
  blue: 0x033f,
  dim: 0x4208,
};

const FONT = {
  ' ': [0, 0, 0, 0, 0], 'A': [0x7e, 0x11, 0x11, 0x11, 0x7e], 'B': [0x7f, 0x49, 0x49, 0x49, 0x36],
  'C': [0x3e, 0x41, 0x41, 0x41, 0x22], 'D': [0x7f, 0x41, 0x41, 0x41, 0x3e], 'E': [0x7f, 0x49, 0x49, 0x49, 0x41],
  'F': [0x7f, 0x09, 0x09, 0x09, 0x01], 'G': [0x3e, 0x41, 0x49, 0x49, 0x7a], 'H': [0x7f, 0x08, 0x08, 0x08, 0x7f],
  'I': [0x00, 0x41, 0x7f, 0x41, 0x00], 'J': [0x20, 0x40, 0x41, 0x3f, 0x01], 'K': [0x7f, 0x08, 0x14, 0x22, 0x41],
  'L': [0x7f, 0x40, 0x40, 0x40, 0x40], 'M': [0x7f, 0x02, 0x0c, 0x02, 0x7f], 'N': [0x7f, 0x04, 0x08, 0x10, 0x7f],
  'O': [0x3e, 0x41, 0x41, 0x41, 0x3e], 'P': [0x7f, 0x09, 0x09, 0x09, 0x06], 'Q': [0x3e, 0x41, 0x51, 0x21, 0x5e],
  'R': [0x7f, 0x09, 0x19, 0x29, 0x46], 'S': [0x46, 0x49, 0x49, 0x49, 0x31], 'T': [0x01, 0x01, 0x7f, 0x01, 0x01],
  'U': [0x3f, 0x40, 0x40, 0x40, 0x3f], 'V': [0x1f, 0x20, 0x40, 0x20, 0x1f], 'W': [0x7f, 0x20, 0x18, 0x20, 0x7f],
  'X': [0x63, 0x14, 0x08, 0x14, 0x63], 'Y': [0x03, 0x04, 0x78, 0x04, 0x03], 'Z': [0x61, 0x51, 0x49, 0x45, 0x43],
  '0': [0x3e, 0x51, 0x49, 0x45, 0x3e], '1': [0x00, 0x42, 0x7f, 0x40, 0x00], '2': [0x62, 0x51, 0x49, 0x49, 0x46],
  '3': [0x22, 0x41, 0x49, 0x49, 0x36], '4': [0x18, 0x14, 0x12, 0x7f, 0x10], '5': [0x27, 0x49, 0x49, 0x49, 0x31],
  '6': [0x3c, 0x4a, 0x49, 0x49, 0x30], '7': [0x01, 0x71, 0x09, 0x05, 0x03], '8': [0x36, 0x49, 0x49, 0x49, 0x36],
  '9': [0x06, 0x49, 0x49, 0x29, 0x1e], '-': [0x08, 0x08, 0x08, 0x08, 0x08], '.': [0x00, 0x60, 0x60, 0x00, 0x00],
  ':': [0x00, 0x36, 0x36, 0x00, 0x00], '/': [0x20, 0x10, 0x08, 0x04, 0x02], '>': [0x41, 0x22, 0x14, 0x08, 0x00],
  '[': [0x7f, 0x41, 0x41, 0x00, 0x00], ']': [0x00, 0x41, 0x41, 0x7f, 0x00],
  '+': [0x08, 0x08, 0x3e, 0x08, 0x08], '!': [0x00, 0x00, 0x5f, 0x00, 0x00],
};

export function renderSplash(width = W, height = H) {
  const fb = new Uint16Array(width * height);
  const px = (x, y, c) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    fb[y * width + x] = c;
  };
  const fill = (x0, y0, w, h, c) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) px(x, y, c);
  };
  const text = (x, y, str, c, scale = 1) => {
    let cx = x;
    for (const ch of str.toUpperCase()) {
      const glyph = FONT[ch] || FONT[' '];
      for (let col = 0; col < 5; col++) {
        for (let row = 0; row < 7; row++) {
          if ((glyph[col] >> row) & 1) fill(cx + col * scale, y + row * scale, scale, scale, c);
        }
      }
      cx += 6 * scale;
    }
  };
  const textWidth = (str, scale = 1) => str.length * 6 * scale;

  // background gradient
  for (let y = 0; y < height; y++) {
    const t = y / height;
    const c = mix(C.bg0, C.bg1, t);
    for (let x = 0; x < width; x++) px(x, y, c);
  }

  // header
  fill(0, 0, width, 26, C.amber);
  fill(0, 26, width, 1, C.dim);
  text(8, 6, 'ATS-MINI', 0x0000, 2);
  text(width - textWidth('WEB EMULATOR', 1) - 8, 9, 'WEB EMULATOR', 0x0000, 1);

  // signal bars
  const bars = [C.red, 0xfc00, C.yellow, C.green, C.cyan, 0x001f, 0xf81f];
  bars.forEach((c, i) => fill(8 + i * 44, 34, 40, 10, c));

  // info panel
  fill(8, 50, width - 16, 86, C.panel);
  for (let x = 8; x < width - 8; x++) { px(x, 50, C.dim); px(x, 135, C.dim); }
  for (let y = 50; y < 136; y++) { px(8, y, C.dim); px(width - 9, y, C.dim); }

  const rows = [
    [C.green, 'CPU', 'XTENSA LX7 RUNNING'],
    [C.cyan, 'LCD', 'ST7789 320X170 OK'],
    [C.yellow, 'SDR', 'SI4732 I2C OK'],
    [C.amber, 'RADIO', 'FM 98.90 MHZ'],
    [C.grey, 'NET', 'WIFI + BLE VIRTUAL'],
  ];
  rows.forEach(([c, tag, label], i) => {
    const y = 56 + i * 13;
    fill(16, y + 2, 4, 8, c);
    text(26, y + 1, tag, c, 1);
    text(62, y + 1, label, C.white, 1);
  });

  // footer / boot status
  fill(0, 142, width, 28, 0x0000);
  fill(0, 142, width, 2, C.green);
  text(8, 149, 'BOOT OK', C.green, 2);
  text(120, 152, 'STAGE 1 / CPU + LCD + SI4732', C.grey, 1);

  // progress bar (full)
  fill(14, 124, 292, 5, C.dim);
  fill(14, 124, 292, 5, C.green);

  // border
  for (let x = 0; x < width; x++) { px(x, 0, C.dim); px(x, height - 1, C.dim); }
  for (let y = 0; y < height; y++) { px(0, y, C.dim); px(width - 1, y, C.dim); }

  // pixel bytes, big-endian RGB565 per pixel
  const bytes = new Uint8Array(wb(width * height) * 2);
  for (let i = 0; i < fb.length; i++) {
    bytes[i * 2] = (fb[i] >> 8) & 0xff;
    bytes[i * 2 + 1] = fb[i] & 0xff;
  }
  // reverse each 4-byte group so LE word loads shift bytes out MSB first
  const swapped = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 4) {
    swapped[i] = bytes[i + 3];
    swapped[i + 1] = bytes[i + 2];
    swapped[i + 2] = bytes[i + 1];
    swapped[i + 3] = bytes[i];
  }
  return { pixels: fb.length, fb, bytes, bytesSwapped: swapped, width, height };
}

function wb(n) { return n; }

function mix(a, b, t) {
  const ar = (a >> 11) & 0x1f, ag = (a >> 5) & 0x3f, ab = a & 0x1f;
  const br = (b >> 11) & 0x1f, bg = (b >> 5) & 0x3f, bb = b & 0x1f;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return (r << 11) | (g << 5) | bl;
}
