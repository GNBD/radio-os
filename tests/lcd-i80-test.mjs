// 8-bit parallel (i80) LCD path: LCD_CAM + GDMA -> ST7789 framebuffer.
//
//   node tests/lcd-i80-test.mjs
//
// The sample firmware programs the ESP32-S3 LCD_CAM peripheral for an 8080
// 8-bit bus and hands it a GDMA descriptor chain, the way LovyanGFX and
// esp_lcd_panel_io_i80 drive the ATS-Mini V4 panel.  This test runs that
// firmware on the emulated SoC and checks, without interpretation, that
//   * the CPU reached the LCD_CAM registers (LCD_CMD_VAL 0x28 / LCD_USER 0x14),
//   * the GDMA channel consumed the descriptor and transferred every byte,
//   * those bytes landed in the framebuffer at the programmed window,
//   * and the SPI2 path used by the splash still works next to it.
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { buildSampleFirmware } from '../src/tools/firmware-gen.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

const built = buildSampleFirmware();
const soc = new ESP32S3();
soc.loadBinary(built.image, { mode: 'app' });
let stepErr = null;
try { soc.run(3_000_000); } catch (e) { stepErr = e; }

console.log('== LCD_CAM / GDMA (8-bit 8080 parallel panel) ==');
ok(!stepErr, 'firmware runs without trapping', stepErr ? stepErr.message : `${soc.cpu.insns} instructions`);

const cam = soc.lcdCam.stateJSON();
ok(cam.transfers >= 1, 'LCD_CAM issued a parallel transfer', `${cam.transfers} transfer(s)`);
ok(cam.descCount >= 1, 'GDMA walked the descriptor chain', `${cam.descCount} descriptor(s)`);
ok(cam.bytesSent === 256, 'all 256 strip bytes left the DMA', `${cam.bytesSent} bytes`);
ok(cam.lastCmd === 0x2c, 'command phase carried RAMWR (0x2C)', `0x${cam.lastCmd.toString(16)}`);
ok((cam.intRaw & 2) !== 0, 'LCD_TRANS_DONE (bit 1) is raised when the DMA chain ends');

// The strip is 16x8 at (280,10): red | green over blue | yellow.
const px = (x, y) => soc.st7789.pixel(x, y);
const colors = { red: 0xf800, green: 0x07e0, blue: 0x001f, yellow: 0xffe0 };
let bad = 0;
for (let y = 0; y < 8; y++) {
  for (let x = 0; x < 16; x++) {
    const want = ((y < 4) ? (x < 8 ? colors.red : colors.green) : (x < 8 ? colors.blue : colors.yellow));
    if (px(280 + x, 10 + y) !== want) bad++;
  }
}
ok(bad === 0, 'framebuffer holds the 16x8 GDMA strip at (280,10)', `${bad} mismatched pixels`);

// The same panel was already filled over SPI2 by the splash blit.
const total = soc.st7789.pixelsWritten;
ok(total > 320 * 170, 'SPI2 splash and i80 strip share one panel model', `${total} pixels written`);

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
