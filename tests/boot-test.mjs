// End-to-end boot test.
//
//   node tests/boot-test.mjs [real-firmware.bin]
//
// Part 1 builds the sample firmware image and runs it on the emulated
// ESP32-S3: Xtensa LX7 executes the code, UART0 prints the boot log, the
// ST7789 framebuffer gets the splash bitmap and the SI4732 answers over I2C0.
//
// Part 2 (optional) loads a real ATS-Mini firmware .bin and reports how far the
// core gets — it is not expected to finish booting ESP-IDF in stage 1.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { buildSampleFirmware } from '../src/tools/firmware-gen.js';
import { parseImage, parsePartitions, describeImage } from '../src/soc/image.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

// ---------------------------------------------------------------- part 1
console.log('== sample firmware image ==');
const t0 = Date.now();
const built = buildSampleFirmware();
const image = built.image;
console.log(`  built ${image.length} bytes (code ${built.codeSize}, data ${built.dataSize}) in ${Date.now() - t0} ms`);
ok(image[0] === 0xe9, 'image magic is 0xE9 (ESP image)');
const img = parseImage(image, 0);
ok(img.segments.length === 2, 'two segments', `entry 0x${img.entry.toString(16)}`);
ok(img.checksumOk, 'image checksum verifies', `0x${img.storedChecksum.toString(16)}`);
ok(img.segments[0].addr === 0x40380000, 'segment 0 loads to IRAM 0x40380000');
ok(img.segments[1].addr === 0x3fcc0000, 'segment 1 loads to DRAM 0x3fcc0000');

console.log('== boot on the emulated ESP32-S3 ==');
const soc = new ESP32S3();
const report = soc.loadBinary(image, { mode: 'app' });
ok(report.images.length === 1, 'app image parsed by the loader');
ok(soc.entry === 0x40380000, 'entry point applied', `0x${soc.entry.toString(16)}`);

let steps = 0;
const t1 = Date.now();
let halt = null;
try {
  steps = soc.run(3_000_000);
} catch (e) {
  halt = e;
}
const elapsed = Date.now() - t1;

if (halt) {
  console.log(`  CPU stopped after ${steps} steps: ${halt.message}`);
  console.log(`  pc=0x${soc.cpu.pc.toString(16)} last="${soc.cpu.lastInsn}"`);
}

const uart = soc.uartText();
console.log('---- UART0 ----');
console.log(uart.trimEnd());
console.log('---------------');

ok(!halt, 'CPU ran without trapping', `${steps} instructions in ${elapsed} ms`);
ok(/ATS-MINI WEB EMULATOR/.test(uart), 'UART0 printed the boot banner');
ok(/ESP-ROM:esp32s3/.test(uart), 'UART0 printed the ROM line');
ok(/ST7789 320x170 init ok/.test(uart), 'UART0 reports LCD init');
ok(/SI4732 revision: 800d09/i.test(uart.replace(/\s+/g, ' ')), 'UART0 printed SI4732 GET_REV bytes', firstMatch(uart, /SI4732 revision: [^\r\n]*/));
ok(/RSSI [1-9]\d* dBuV/.test(uart), 'UART0 printed a non-zero tuned RSSI', firstMatch(uart, /RSSI [^\r\n]*/));
ok(/BOOT OK/.test(uart), 'UART0 printed BOOT OK');

const lcd = soc.st7789;
const stats = lcdStats(lcd);
ok(lcd.displayOn, 'ST7789 display is on');
ok(lcd.pixelsWritten >= 320 * 170, 'ST7789 received at least a full frame', `${lcd.pixelsWritten} pixels`);
ok(stats.distinctColors > 3, 'framebuffer has a real picture', `${stats.distinctColors} distinct colours`);
ok(stats.amber > 1000, 'title bar pixels present', `${stats.amber} amber pixels`);
ok(stats.green > 100, 'status text pixels present', `${stats.green} green pixels`);

const si = soc.si4732;
ok(si.powered, 'SI4732 reports POWER_UP');
ok(Math.abs(si.frequencyMHz - 98.9) < 0.05, 'SI4732 tuned to 98.9 MHz', `${si.frequencyMHz.toFixed(2)} MHz`);
ok(si.log.some((l) => l.cmd === 'GET_REV'), 'I2C0 carried GET_REV');
ok(si.log.some((l) => l.cmd === 'FM_TUNE_FREQ'), 'I2C0 carried FM_TUNE_FREQ');
ok(soc.stats.unmappedReads < 50, 'few unmapped MMIO reads', `${soc.stats.unmappedReads}`);

// deterministic frame digest for the README / regression
const digest = fnv1a(lcd.toRGBA());
console.log(`  framebuffer digest: ${digest}`);
console.log(`  cpu: ${soc.cpu.insns} instructions, ${soc.cpu.cycles} cycles`);

// ---------------------------------------------------------------- part 2
const fwPath = process.argv[2] || process.env.REAL_FW || path.join('tests', 'fixtures', 'app.bin');
console.log('\n== real firmware image (optional) ==');
if (fs.existsSync(fwPath)) {
  const bin = new Uint8Array(fs.readFileSync(fwPath));
  const soc2 = new ESP32S3();
  let r2 = null;
  try {
    r2 = soc2.loadBinary(bin, { mode: bin[0] === 0xe9 && !(bin[0x8000] === 0xaa) ? 'app' : 'merged' });
  } catch (e) {
    ok(false, `loader could not parse ${fwPath}`, e.message);
  }
  if (r2) {
    const im = r2.images[r2.images.length - 1];
    console.log(`  ${path.basename(fwPath)}: entry 0x${im.entry.toString(16)}, ${im.segments.length} segments, checksum ${im.checksumOk ? 'ok' : 'MISMATCH'}`);
    console.log('  ' + JSON.stringify(describeImage(im), null, 2).replace(/\n/g, '\n  '));
    console.log(`  checksum: ${im.hashAppended ? 'appended SHA-256 (XOR byte unused, as in ESP-IDF)' : 'XOR verified'}`);
    if (im.hashAppended && im.sha256) {
      const body = bin.subarray(0, im.segments[im.segments.length - 1].fileOff + im.segments[im.segments.length - 1].len);
      const digest = crypto.createHash('sha256').update(body).digest();
      const match = Buffer.from(im.sha256).equals(digest);
      console.log(`  appended SHA-256: ${match ? 'matches' : 'MISMATCH (image was patched after signing, e.g. by DBFM)'}`);
    }
    let stopReason = 'instruction budget reached';
    try {
      soc2.run(2_000_000);
    } catch (e) {
      stopReason = e.message;
    }
    console.log(`  executed ${soc2.cpu.insns} instructions, stopped: ${stopReason}`);
    console.log(`  pc=0x${soc2.cpu.pc.toString(16)} insn="${soc2.cpu.lastInsn}" romCalls=${soc2.romCalls || 0} lastRom=${soc2.lastRomCall ? soc2.lastRomCall.name : '-'}`);
    console.log(`  UART0 after real firmware run: ${JSON.stringify(soc2.uartText().slice(0, 300))}`);
    console.log('  NOTE: stage 1 does not boot ESP-IDF to completion — the core stops at the');
    console.log('        first instruction outside the implemented integer subset.');
    ok(soc2.cpu.insns > 0, 'real image starts executing on the core (boot to completion is out of stage-1 scope)', `${soc2.cpu.insns} instructions`);
    ok(im.segments.some((x) => x.kind && x.kind.includes('IROM')), 'real image IROM segment mapped through the MMU');
  }
} else {
  console.log(`  skipped: no firmware at ${fwPath} (pass one as an argument)`);
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);

function firstMatch(s, re) {
  const m = re.exec(s);
  return m ? m[0].trim() : '';
}

function lcdStats(lcd) {
  const counts = new Map();
  const c = lcd.rgb565toRGB;
  for (let i = 0; i < lcd.fb.length; i++) {
    const p = lcd.fb[i];
    counts.set(p, (counts.get(p) || 0) + 1);
  }
  return {
    distinctColors: counts.size,
    amber: counts.get(0xfd20) || 0,
    green: [...counts.entries()].filter(([k]) => (k & 0x07e0) === 0x07e0 && (k & 0x801f) === 0).reduce((a, [, v]) => a + v, 0),
    top: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5),
  };
}

function fnv1a(u8) {
  let h = 0x811c9dc5;
  for (let i = 0; i < u8.length; i++) {
    h ^= u8[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return '0x' + h.toString(16).padStart(8, '0');
}
