// Chip / board profile split.
//
//   node tests/profiles.mjs
//
// The SoC must not know which panel or radio a product carries: the chip
// profile says what the silicon is, the board profile says what is soldered
// around it.  This test pins that contract down.
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { ESP32S3_CHIP } from '../src/chips/esp32s3/profile.js';
import { BOARDS, ATS_MINI_V4 } from '../src/boards/ats-mini.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

console.log('== chip / board profiles ==');
ok(ESP32S3_CHIP.id === 'esp32s3' && ESP32S3_CHIP.cores === 2, 'chip profile describes the S3 (2 cores)');
ok(!('ST7789' in ESP32S3_CHIP) && !('si4732' in ESP32S3_CHIP), 'chip profile carries no board parts');

const v4 = new ESP32S3({});
ok(v4.board.id === 'ats-mini-v4', 'default board is the ATS-Mini V4', v4.board.name);
ok(v4.chip.id === 'esp32s3', 'default chip is the ESP32-S3');
ok(v4.st7789 && v4.st7789.width === 320 && v4.st7789.height === 170, 'board profile created the 320x170 panel');
ok(v4.si4732 && typeof v4.si4732.setFrequency === 'function', 'board profile created the SI4732');
ok(v4.pinmap.map.lcd.bus === 'i80', 'panel is wired as an 8-bit 8080 bus');
ok(v4.pinmap.map.encoder.a === 2 && v4.pinmap.map.encoder.b === 1, 'encoder pins come from the board profile');

const lily = new ESP32S3({ boardId: 'lilygo-t-embed' });
ok(lily.board.id === 'lilygo-t-embed', 'a second board can be selected by id');
ok(lily.pinmap.map.lcd.bus === 'spi', 'that board drives the same panel over SPI instead');
ok(Object.keys(BOARDS).includes('ats-mini-v4') && ATS_MINI_V4.chip === 'esp32s3', 'boards are registered with the chip they carry');

let threw = false;
try {
  new ESP32S3({ board: { id: 'bad', parts: { display: { driver: 'nope' } } } });
} catch (e) { threw = /unknown display driver/.test(e.message); }
ok(threw, 'an unknown display driver is rejected at construction');

console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
