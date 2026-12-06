// Render the emulated panel to an image file (PPM) after running the built-in
// sample firmware — handy for regression pictures without a browser.
//
//   node tools/frame-dump.mjs out.ppm [instructions]
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { buildSampleFirmware } from '../src/tools/firmware-gen.js';

const out = process.argv[2] || 'frame.ppm';
const budget = Number(process.argv[3] || 3_000_000);

const soc = new ESP32S3();
const built = buildSampleFirmware();
soc.loadBinary(built.image, { mode: 'app' });
let stop = 'budget';
try {
  soc.run(budget);
} catch (e) {
  stop = e.message;
}

const lcd = soc.st7789;
const W = lcd.width, H = lcd.height;
const head = Buffer.from(`P6\n${W} ${H}\n255\n`);
const body = Buffer.alloc(W * H * 3);
const rgba = lcd.toRGBA();
for (let i = 0; i < W * H; i++) {
  body[i * 3] = rgba[i * 4];
  body[i * 3 + 1] = rgba[i * 4 + 1];
  body[i * 3 + 2] = rgba[i * 4 + 2];
}
fs.writeFileSync(out, Buffer.concat([head, body]));
console.log(`wrote ${out} (${W}x${H}) after ${soc.cpu.insns} instructions, stop: ${stop}`);
console.log(`pixels=${lcd.pixelsWritten} displayOn=${lcd.displayOn} si4732=${soc.si4732.frequencyMHz.toFixed(2)}MHz`);
