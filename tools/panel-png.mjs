// Dump the emulated ST7789 panel to a PNG.
//
//   node tools/panel-png.mjs out.png [maxInsns] [--provision]
//
// Boots a real firmware image when ATS_SLOTS / REAL_FW point at one; otherwise
// renders whatever the SoC's panel currently holds for a caller that imports
// `panelToPng()`.  The encoder pins rest at their pull-ups (the board's idle
// state) unless the caller sets them.
import fs from 'node:fs';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

/** Encode an RGBA image as PNG (8-bit RGB, no interlace). */
export function encodePng(rgba, width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      raw[o++] = rgba[i]; raw[o++] = rgba[i + 1]; raw[o++] = rgba[i + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Write the panel of a booted SoC to `path`; returns {width, height, pixels}. */
export function panelToPng(soc, path) {
  const lcd = soc.st7789;
  const png = encodePng(lcd.toRGBA(), lcd.width, lcd.height);
  fs.writeFileSync(path, png);
  return { width: lcd.width, height: lcd.height, pixels: lcd.pixelsWritten, path };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  //   node tools/panel-png.mjs out.png [budget] [--slots bl partitions app]
  //        [--provision] [--detents N] [--dir cw|ccw]
  const argv = process.argv.slice(2);
  const out = argv[0] || 'panel.png';
  let budget = 3_000_000;
  let slots = null;
  let provision = false;
  let detents = 0;
  let dir = 'cw';
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slots') { slots = { bootloader: argv[++i], partitions: argv[++i], app: argv[++i] }; }
    else if (a === '--provision') provision = true;
    else if (a === '--detents') detents = Number(argv[++i]);
    else if (a === '--dir') dir = argv[++i];
    else if (!Number.isNaN(Number(a))) budget = Number(a);
  }
  const { ESP32S3 } = await import('../src/soc/esp32s3.js');
  const fs = await import('node:fs');
  const soc = new ESP32S3({});
  if (slots) {
    const rd = (f) => new Uint8Array(fs.readFileSync(f));
    for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc.setGpioInput(soc.pinmap.get(role), 1);
    soc.loadFlashSlots({
      bootloader: slots.bootloader ? rd(slots.bootloader) : undefined,
      partitions: rd(slots.partitions),
      app: rd(slots.app),
      boot: 'app',
      provision,
    });
  } else {
    const { buildSampleFirmware } = await import('../src/tools/firmware-gen.js');
    soc.loadBinary(buildSampleFirmware().image, { mode: 'app' });
  }
  const A = soc.pinmap.get('encoder.a');
  const B = soc.pinmap.get('encoder.b');
  let stop = 'budget';
  try { soc.run(budget); } catch (e) { stop = e.message; }
  // Optional: turn the knob `detents` times (4 quadrature edges per detent).
  const cw = [[0, 1], [0, 0], [1, 0], [1, 1]];
  const ccw = [[1, 0], [0, 0], [0, 1], [1, 1]];
  for (let d = 0; d < detents; d++) {
    for (const [a, b] of (dir === 'ccw' ? ccw : cw)) {
      soc.setGpioInput(A, a); soc.setGpioInput(B, b);
      try { soc.run(4000); } catch (e) { break; }
    }
  }
  // Let the firmware's main loop poll the encoder and redraw before the
  // snapshot: the knob only reaches the screen after the next loop pass
  // (on_encoder() -> radio_apply() -> page_radio()).
  if (detents) {
    for (const [a, b] of [[1, 1], [1, 1]]) { soc.setGpioInput(A, a); soc.setGpioInput(B, b); }
    try { soc.run(2_000_000); } catch (e) { /* budget/trap: render what we have */ }
  }
  const r = panelToPng(soc, out);
  console.log(`wrote ${out} (${r.width}x${r.height}, ${r.pixels} pixels drawn), stop: ${stop}`);
  console.log(`  si4732: ${JSON.stringify(soc.si4732.state())}`);
  console.log(`  pcnt: ${JSON.stringify(soc.pcnt.stateJSON())}`);
  console.log(`  i2c: ${soc.i2c.transfers} transfers, ${soc.i2c.nacks} nacks`);
}
