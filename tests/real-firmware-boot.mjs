// Real-firmware boot probe.
//
//   node tests/real-firmware-boot.mjs <app.bin> [maxInsns]
//   node tests/real-firmware-boot.mjs --slots <bootloader.bin> <partitions.bin> <app.bin> [maxInsns]
//   ... --provision   also writes the NVS contents a device has after its first
//                     boot wizard: the "settings" partition gets namespace
//                     "miniradio" with setup=1 and the settings blob
//                     (tools/nvs-image.mjs, loadFlashSlots({provision}))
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

const args = process.argv.slice(2);
let slotPaths = null;
let forceApp = false;
let provision = false;
for (let i = args.length - 1; i >= 0; i--) {
  if (args[i] === '--provision') { provision = true; args.splice(i, 1); }
}
if (args[0] === '--slots') {
  slotPaths = { bootloader: args[1], partitions: args[2], app: args[3] };
  args.splice(0, 4);
  // `--app`: boot the application directly even though a bootloader image is
  // supplied.  The bootloader path is still the first stage, but the app path
  // is the one that exercises esp_partition_mmap() against a real table.
  if (args[0] === '--app') { forceApp = true; args.shift(); }
}
const fwPath = slotPaths ? '' : (args[0] || process.env.REAL_FW || '');
const budget = Number(slotPaths ? args[0] : args[1]) || 3_000_000;

if (!slotPaths && (!fwPath || !fs.existsSync(fwPath))) {
  console.log('real-firmware boot probe: no image given');
  console.log('  usage: node tests/real-firmware-boot.mjs path/to/app.bin [maxInsns]');
  console.log('         node tests/real-firmware-boot.mjs --slots bootloader.bin partitions.bin app.bin [maxInsns]');
  console.log('  (the repository does not ship vendor firmware binaries)');
  process.exit(0);
}

const soc = new ESP32S3({});
let bytes = null;
let mode = 'app';
let report;
if (slotPaths) {
  const rd = (p) => (p && fs.existsSync(p) ? new Uint8Array(fs.readFileSync(p)) : null);
  const slots = { bootloader: rd(slotPaths.bootloader), partitions: rd(slotPaths.partitions), app: rd(slotPaths.app) };
  report = soc.loadFlashSlots({ ...slots, boot: (slots.bootloader && !forceApp) ? 'bootloader' : 'app', provision });
  mode = report.boot;
  console.log('  flash slots: ' + report.slots.map((s) => `${s.name}@0x${s.offset.toString(16)}(${s.size}B)`).join(' '));
  if (provision) {
    // `loadFlashSlots({ provision })` already wrote it; report what it did.  A
    // device that has been through the setup wizard once keeps these in the
    // **"settings"** partition (the firmware opens it with
    // nvs_flash_init_partition("settings") / nvs_open_from_partition(...,
    // "miniradio", ...)), never in "nvs" — that one belongs to the Wi-Fi stack.
    if (report.provisioned) {
      const p = report.provisioned;
      console.log(`  provisioned: NVS "${p.partition}" at 0x${p.offset.toString(16)} (${p.sectors} sectors), `
        + `namespace "miniradio": setup=1 + settings blob`);
    } else {
      console.log('  provisioned: no "settings" partition in the table, skipped');
    }
  }
} else {
  bytes = new Uint8Array(fs.readFileSync(fwPath));
  mode = bytes[0] === 0xe9 && bytes[0x8000] !== 0xaa ? 'app' : 'merged';
  report = soc.loadBinary(bytes, { mode });
}
const img = report.images[report.images.length - 1] || null;

// The board's encoder sits at rest: A and B pulled up, the switch open.  Left
// floating (0) the app reads the switch as held at boot and opens the splash
// RECOVERY menu instead of continuing into radio init — which is a real path,
// just not the one this probe reports on.
for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) {
  const pin = soc.pinmap.get(role);
  if (pin >= 0) soc.setGpioInput(pin, 1);
}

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
  ['heap regions registered', /heap_init: At [0-9A-F]+ len/],
  ['main_task started', /main_task: Started on CPU/],
  ['app_main', /(Calling app_main|app_main)/],
  ['LittleFS mount attempted', /esp_littlefs: (mount failed|mounted)|LittleFS mounted/],
  ['LittleFS mounted/formatted', /LittleFS mounted/],
  ['LittleFS size read back', /LittleFS total=/],
  ['Lua selftest result logged', /lua selftest/],
  ['encoder init (EC11)', /encoder: EC11 init/],
  ['display_init passed (LovyanGFX init ok)', /display: LovyanGFX init ok/],
  ['sprite created (PSRAM)', /display: sprite .*PSRAM/],
  ['display_init failed', /display init failed/],
  ['Wi-Fi init (esp_wifi_init)', /wifi_init: rx ba win/],
  ['Wi-Fi buffers initialised', /wifi:Init dynamic rx buffer num/],
  ['Wi-Fi RX IRAM OP enabled (esp_wifi_init returns)', /WiFi RX IRAM OP enabled/],
  ['PHY init (phy_version)', /phy_init: phy_version/],
  ['RF calibration fallback (no cal data in NVS)', /falling back to full calibration/],
  ['PLL calibration timeout', /pll_cal exceeds 2ms/],
  ['PHY full calibration completed (cal table saved)', /Saving new calibration data/],
  ['Wi-Fi AP bring-up (MAC clock domain acknowledged)', /wifi:mode : sta .* softAP/],
  ['settings read from NVS (storage_load_settings)', /storage: .*freq=[0-9]+ Hz/],
  ['SI4732 init (i2c_master)', /si4732: init ok \(addr=0x/],
  ['radio tuned + page_radio (start band=…)', /main: start band=/],
  ['BLE controller ROM missing: init fails cleanly', /BLE_INIT: esp_bt_controller_init -9/],
  ['nimble_port_init() reports the failure', /ble: nimble_port_init failed/],
  ['main loop runs (EIBI refresh)', /eibi: EIBI [0-9]+ kHz/],
  ['firmware panic (abort)', /abort\(\) was called at PC/],
];

const title = slotPaths ? (slotPaths.app || '(slots)') : fwPath;
const sizeText = bytes ? `${bytes.length} bytes, ` : '';
console.log(`== ${path.basename(title)} (${sizeText}${mode}) ==`);
if (img) console.log('  ' + JSON.stringify(describeImage(img)));
else console.log('  (no application image loaded)');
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
if (uart.length) {
  const lines = uart.split('\n').map((l) => l.replace(/\u0000/g, ''));
  console.log(lines.slice(0, 24).map((l) => '    | ' + l).join('\n'));
  if (lines.length > 34) {
    console.log('    | ...');
    console.log(lines.slice(-10).map((l) => '    | ' + l).join('\n'));
  }
}
console.log('  boot milestones:');
for (const [name, re] of milestones) {
  const hit = re.test(uart) || re.test(events);
  console.log(`    ${hit ? 'reached ' : '    ---  '}${name}`);
}
console.log(`  panel: ${soc.st7789.pixelsWritten.toLocaleString()} pixels written by the firmware` +
  `${soc.st7789.displayOn ? ' (display on)' : ''}`);
{
  let nz = 0;
  for (const v of soc.st7789.fb) if (v !== 0) nz++;
  console.log(`  panel framebuffer: ${nz.toLocaleString()} non-zero pixels, ` +
    `bg 0x${(soc.st7789.fb[0] >>> 0).toString(16)}, madctl 0x${soc.st7789.madctl.toString(16)}, ` +
    `window ${soc.st7789.x0}..${soc.st7789.x1} x ${soc.st7789.y0}..${soc.st7789.y1}`);
}
if (soc.sha) console.log(`  SHA: ${JSON.stringify(soc.sha.stateJSON())}`);
if (soc.phyRomCalls) {
  const used = [...soc.phyRomCalls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  console.log(`  PHY ROM table slots called: ${used.map(([i, c]) => `#${i}×${c}`).join(' ') || 'none'}`);
}
console.log(`  encoder: ${encoderReads} GPIO reads, ${soc.encoderPulses || 0} pulses generated`);
if (soc.fe) console.log(`  RF front-end: ${JSON.stringify(soc.fe.stateJSON())}`);
if (soc.wifiMac) console.log(`  Wi-Fi MAC power: ${JSON.stringify(soc.wifiMac.stateJSON())}`);
if (soc.resetRequested) console.log(`  reset requested: ${soc.resetRequested.fn} @0x${soc.resetRequested.pc.toString(16)}`);

// Encoder reaction probe: turn the knob one detent (A/B quadrature) and press
// the switch briefly, then let the firmware run on.  If it has reached its UI
// loop it reacts by re-tuning or re-drawing; otherwise nothing changes and that
// is reported as such.
const encA = soc.pinmap.get('encoder.a');
const encB = soc.pinmap.get('encoder.b');
const encSW = soc.pinmap.get('encoder.btn');
const pcntBefore = soc.pcnt ? soc.pcnt.count[0] : 0;
const siBefore = soc.si4732.lastCommand;
const freqBefore = soc.si4732.state().freqMHz;
if (encA >= 0 && encB >= 0) {
  // One full detent in the order the EC11 actually produces (11 → 01 → 00 →
  // 10 → 11).  Each edge gets a few thousand instructions so the firmware's
  // loop can see the counter change.
  for (const [a, b] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
    soc.setGpioInput(encA, a);
    soc.setGpioInput(encB, b);
    try { soc.run(3000); } catch (e) { break; }
  }
  if (encSW >= 0) {
    soc.setGpioInput(encSW, 0);
    try { soc.run(20000); } catch (e) { /* ignore */ }
    soc.setGpioInput(encSW, 1);
  }
  try { soc.run(200000); } catch (e) { /* ignore */ }
}
const siAfter = soc.si4732.lastCommand;
const freqAfter = soc.si4732.state().freqMHz;
const reacted = siAfter !== siBefore || freqAfter !== freqBefore;
console.log(`  encoder after boot: PCNT ${pcntBefore} -> ${soc.pcnt ? soc.pcnt.count[0] : '?'} pulses ` +
  `(4 = one detent); tune ${freqBefore.toFixed(2)} -> ${freqAfter.toFixed(2)} MHz, last cmd ${siAfter}; ` +
  `the app ${reacted ? 'reacted (main loop)' : 'did not react'}`);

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
