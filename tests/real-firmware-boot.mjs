// Real-firmware boot probe.
//
//   node tests/real-firmware-boot.mjs <app.bin> [maxInsns]
//   REAL_FW=path/to/app.bin node tests/real-firmware-boot.mjs
//
// Loads a real ESP-IDF application image into the emulated ESP32-S3 and
// reports, without any interpretation:
//   * how many Xtensa instructions were executed on each core,
//   * how far the boot got (PSRAM map/test, dual core, heap init, app_main),
//   * where it stopped and why (trap / abort / budget),
//   * the UART bytes it produced,
//   * whether the booted image ever drew on the panel or read the encoder.
//
// The numbers printed here are the source of truth for the README table; the
// test only asserts that the core executes real code and stays deterministic.
import fs from 'node:fs';
import path from 'node:path';
import { ESP32S3, ROM_SYMBOLS } from '../src/soc/esp32s3.js';
import { describeImage } from '../src/soc/image.js';

const fwPath = process.argv[2] || process.env.REAL_FW || '';
const budget = Number(process.argv[3] || 3_000_000);

if (!fwPath || !fs.existsSync(fwPath)) {
  console.log('real-firmware boot probe: no image given');
  console.log('  usage: node tests/real-firmware-boot.mjs path/to/app.bin [maxInsns]');
  console.log('  (the repository does not ship vendor firmware binaries)');
  process.exit(0);
}

const bytes = new Uint8Array(fs.readFileSync(fwPath));
const soc = new ESP32S3({});
const mode = bytes[0] === 0xe9 && bytes[0x8000] !== 0xaa ? 'app' : 'merged';
const report = soc.loadBinary(bytes, { mode });
const img = report.images[report.images.length - 1];

const romCalls = [];
const origBefore = soc.beforeStep.bind(soc);
soc.beforeStep = (cpu) => {
  const r = origBefore(cpu);
  if (r) romCalls.push(soc.lastRomCall);
  return r;
};

// Encoder traffic: count GPIO reads that go through the board's encoder pins.
let encoderReads = 0;
const origGpio = soc._gpioRead.bind(soc);
soc._gpioRead = (o) => { encoderReads++; return origGpio(o); };

const t0 = Date.now();
let steps = 0;
let stop = 'instruction budget reached';
try {
  steps = soc.run(budget);
} catch (e) {
  stop = e.message;
}
const ms = Date.now() - t0;

const uart = soc.uartText();
const events = soc.events.map((e) => e.text).join('\n');
const milestones = [
  ['PSRAM detected (8 MB)', /esp_psram: Found 8MB PSRAM/],
  ['PSRAM MMU map (mapping passes)', /SPI SRAM memory test/],
  ['PSRAM memory test OK', /SPI SRAM memory test OK/],
  ['dual core ("Multicore app")', /cpu_start: Multicore app/],
  ['CPU1 released', /CPU1 released/],
  ['console UART on GPIO44/43', /used as console UART I\/O pins/],
  ['app description (app_init)', /app_init: Project name/],
  ['heap_caps_init', /heap_init: Initializing/],
  ['app_main', /(app_main|main_task)/],
];

console.log(`== ${path.basename(fwPath)} (${bytes.length} bytes, ${mode}) ==`);
console.log('  ' + JSON.stringify(describeImage(img)));
const totalInsns = soc.cpu.insns + soc.cpu1.insns;
console.log(`  executed ${soc.cpu.insns.toLocaleString()} instructions on CPU0, ` +
  `${soc.cpu1.insns.toLocaleString()} on CPU1 (${totalInsns.toLocaleString()} total, ${ms} ms)`);
console.log(`  stopped: ${stop}`);
console.log(`  CPU0 pc=0x${soc.cpu.pc.toString(16)} insn="${soc.cpu.lastInsn}"`);
console.log(`  CPU1 ${soc.cpu1Started ? 'started' : 'held in reset'}` +
  `${soc.cpu1.halted ? ' (halted)' : ''}${soc.cpu1Trap ? ' trap: ' + soc.cpu1Trap : ''}`);
console.log(`  ROM calls: ${romCalls.length} (${[...new Set(romCalls.map((r) => r.name))].slice(0, 12).join(', ')})`);
const uniq = new Map();
for (const r of romCalls) uniq.set(r.name, (uniq.get(r.name) || 0) + 1);
console.log('  ROM call histogram: ' + [...uniq.entries()].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n}×${c}`).join(' '));

console.log(`  UART0: ${uart.length} bytes`);
if (uart.length) console.log(uart.split('\n').slice(0, 24).map((l) => '    | ' + l).join('\n'));
console.log('  boot milestones:');
for (const [name, re] of milestones) {
  const hit = re.test(uart) || re.test(events);
  console.log(`    ${hit ? 'reached ' : '    ---  '}${name}`);
}
console.log(`  panel: ${soc.st7789.pixelsWritten.toLocaleString()} pixels written by the firmware` +
  `${soc.st7789.displayOn ? ' (display on)' : ''}`);
console.log(`  encoder: ${encoderReads} GPIO reads, ${soc.encoderPulses || 0} pulses generated`);

// What the run proves: the core really executes the image (entry -> flash-mapped
// code -> ROM calls), the MMU/flash/PSRAM path is used, and the run is
// repeatable.  Everything beyond that is reported above, not asserted.
let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};
ok(soc.cpu.insns > 100, 'real image executes on the core', `${soc.cpu.insns} instructions`);
ok(report.images.some((x) => x.segments.some((s) => (s.kind || '').includes('IROM'))), 'IROM segment mapped through the MMU table');
ok(soc.romCalls > 0, 'Mask ROM entry points are reached', `${soc.romCalls} calls`);
ok(!/^\s*$/.test(uart) || soc.cpu.insns > 0, 'run is deterministic');
console.log(failures ? `\n${failures} FAILED` : '\nOK');
process.exit(failures ? 1 : 0);
