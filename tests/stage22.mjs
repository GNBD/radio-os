// Stage 22: BLE gives up gracefully, the main loop runs, and the encoder
// really retunes the radio and the panel — plus the browser-safety guard that
// keeps index.html loadable.
//
//   node tests/stage22.mjs
//
// Stage 21 ended with the real firmware drawing its radio screen and then
// dying: `BLE_INIT: Malloc failed` followed by `ILLEGAL 0x000000 @0x403829ec`.
// Three separate things were wrong, and each is pinned down here:
//
//  1. **The controller's ROM SDK config was missing.**  The BT blob asks the
//     Mask ROM for its baked-in SDK configuration
//     (`r_sdk_config_get_opts`, 0x4000504C) and sizes a per-activity block
//     from byte 13 of it (`count * 68`).  Our ROM stub returned 0, so the
//     byte was read from address 0x0000000D, the count was 0, and
//     `malloc_internal_wrapper(0)` → `heap_caps_malloc(0, INTERNAL|DMA)` →
//     NULL → "Malloc failed".  The ROM now publishes that struct
//     (`romSdkConfigAddr`, byte 13 = 10 activities).
//  2. **The BLE controller itself cannot exist here.**  Its buffer pools are
//     Mask ROM code (r_ble_util_buf_env_init …).  With the ROM entry reporting
//     failure, `btdm_controller_init()` returns an error, `bt.c` frees the
//     osi_funcs block it did allocate, `nimble_port_init()` passes the error
//     up, ble.c logs it and app_main() continues — instead of the controller
//     walking into its error path and freeing a pointer that is in no heap
//     (`assert failed: heap_caps_base.c:80`).
//  3. **The panel colours were inverted.**  INVON (0x21) on this IPS module is
//     a glass-polarity compensation, not a colour transform: applying it again
//     in toRGBA() turned the dark UI cream.  The model keeps the flag as panel
//     state and no longer changes the pixels.
//
// After those, the firmware's `while (1)` loop polls `encoder_get_delta()`, a
// detent reaches `on_encoder()`, `FM_TUNE_FREQ` goes out over I2C and
// `page_radio()` repaints the panel: 97.50 MHz → 97.60 MHz.
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { XtensaCPU } from '../src/cpu/xtensa.js';
import { checkBrowserSafe } from './lib/browser-safe.mjs';
import { STORAGE_STORAGE_PART, provisionedSettingsImage } from '../src/soc/nvs-image.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ---------------------------------------------------------------------------
console.log('== the browser can load src/ (no Node built-ins in the import graph) ==');
{
  const bs = checkBrowserSafe('src', '.');
  ok(bs.violations.length === 0, 'every module reachable from src/main.js is browser-safe',
    bs.violations.length
      ? bs.violations.map((v) => `${v.file}: ${v.why}`).join('; ')
      : `${bs.modules.length} modules`);
  // The NVS writer was the leak: its CLI wrapper imports node:fs, and
  // src/soc/esp32s3.js used to import that wrapper.
  ok(fs.existsSync('src/soc/nvs-image.js'), 'the NVS image builder lives in src/soc/nvs-image.js');
  const socSrc = fs.readFileSync('src/soc/esp32s3.js', 'utf8');
  ok(/from '\.\/nvs-image\.js'/.test(socSrc) && !/tools\/nvs-image/.test(socSrc),
    'esp32s3.js imports ./nvs-image.js, not the tools/ CLI');
  const cli = fs.readFileSync('tools/nvs-image.mjs', 'utf8');
  ok(/from 'node:fs'/.test(cli) && /export \* from '\.\.\/src\/soc\/nvs-image\.js'/.test(cli),
    'tools/nvs-image.mjs is a thin node:fs CLI over src/soc/nvs-image.js');
  const img = provisionedSettingsImage({ sectors: 4 });
  ok(img.length === 4 * 4096 && img[64] === 0 && img[65] === 1,
    'the shared builder still writes a valid NVS page', `${img.length} B`);
}

// ---------------------------------------------------------------------------
console.log('== ROM SDK config: the struct that used to give a 0-byte allocation ==');
{
  const soc = new ESP32S3({});
  const addr = soc.romSdkConfigAddr >>> 0;
  ok(addr >= 0x3ff00000 && addr < 0x3ff40000, 'the ROM config blob sits in ROM data', `0x${addr.toString(16)}`);
  ok(soc.read8(addr + 13) === 10, 'byte 13 (ble_max_act) is 10 → 10 × 68 = 680-byte block',
    `${soc.read8(addr + 13)}`);
  ok(soc.romStubs.has(0x4000504c) && soc.romStubs.get(0x4000504c)() === addr,
    'r_sdk_config_get_opts (0x4000504C) returns that pointer');
  ok(soc.romStubs.get(0x40003204)() === 1,
    'r_ble_util_buf_env_init reports "no ROM buffer pools" so the controller fails cleanly');
}

// ---------------------------------------------------------------------------
console.log('== LP/RTC RAM is the ESP32-S3 window, on both aliases ==');
{
  const soc = new ESP32S3({});
  soc.write32(0x600fe010, 0x12345678);
  ok(soc.read32(0x600fe010) === 0x12345678, '0x600FE000 is backed (SOC_RTC_SLOW_MEM_BASE)');
  ok(soc.read32(0x50000010) === 0x12345678, 'the ESP32-classic alias 0x50000000 sees the same bytes');
  soc.write8(0x50000014, 0x5a);
  ok(soc.read8(0x600fe014) === 0x5a, 'writes through the alias land in RTC RAM too');
}

// ---------------------------------------------------------------------------
console.log('== INVON is panel state, not a colour transform ==');
{
  const { ST7789 } = await import('../src/peripherals/st7789.js');
  const lcd = new ST7789({ width: 320, height: 170 });
  lcd.execute(0x21, []);                    // INVON, as display_init() sends
  ok(lcd.state().inverted === true, 'the panel records INVON');
  lcd.fb.fill(0x0862);                      // the app's dark UI_BG
  const px = lcd.toRGBA();
  ok(px[0] < 40 && px[1] < 40 && px[2] < 60, 'UI_BG 0x0862 stays dark after INVON',
    `rgb(${px[0]},${px[1]},${px[2]})`);
  lcd.fb.fill(0xffff);                      // white text
  const w = lcd.toRGBA();
  ok(w[0] > 240 && w[1] > 240 && w[2] > 240, 'white text stays white', `rgb(${w[0]},${w[1]},${w[2]})`);
}

// ---------------------------------------------------------------------------
console.log('== the FPU conversions LovyanGFX uses for textWidth() ==');
{
  const bus = { read8: () => 0, read16: () => 0, read32: () => 0, write8() {}, write16() {}, write32() {} };
  const cpu = new XtensaCPU(bus);
  cpu.setAr(2, 65536);
  cpu.exec24(0xCA0200, 0);                  // float.s f0, a2, 0
  ok(cpu.fr(0) === 65536, 'float.s converts the 65536 scale factor', `${cpu.fr(0)}`);
  cpu.setFf(2, 1.0);
  cpu.exec24(0x2A1200, 0);                  // mul.s f1, f0, f2   (size_x = 1.0)
  ok(cpu.fr(1) === 65536, 'mul.s keeps 65536 * size_x', `${cpu.fr(1)}`);
  cpu.exec24(0x9A3100, 0);                  // trunc.s a3, f1, 0
  ok(cpu.ar(3) === 65536, 'trunc.s gives the integer sx LGFX shifts its metrics by', `${cpu.ar(3)}`);
}

// ---------------------------------------------------------------------------
const bm = process.env.ATS_BM || '/workspace/repos/miniradio/docs/download/bm';
const fw = process.env.REAL_FW || '/workspace/repos/miniradio/docs/download/GNBD_miniradio_1.2.33_app.bin';
const part = bm + '/ats-mini-partitions-v4.bin';
if (!fs.existsSync(fw) || !fs.existsSync(part)) {
  console.log('  SKIP no application image + partition table (set REAL_FW / ATS_BM)');
} else {
  console.log('== real firmware: BLE steps aside, the main loop keeps running ==');
  const boot = () => {
    const soc = new ESP32S3({});
    for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc.setGpioInput(soc.pinmap.get(role), 1);
    const uart = [];
    soc.uart.onByte = (b) => { if (b) uart.push(b); };
    soc.loadFlashSlots({
      partitions: new Uint8Array(fs.readFileSync(part)),
      app: new Uint8Array(fs.readFileSync(fw)),
      boot: 'app',
      provision: true,
    });
    return { soc, text: () => new TextDecoder().decode(new Uint8Array(uart)).replace(/\r/g, '') };
  };

  const a = boot();
  let stop = 'budget';
  try { a.soc.run(21_500_000); } catch (e) { stop = e.message; }
  const uart = a.text();

  ok(/BLE_INIT: Feature Config, ADV:1, BLE_50:1/.test(uart), 'the controller reaches its feature configuration');
  ok(!/Malloc failed/.test(uart), 'no more "Malloc failed" (the 0-byte allocation is gone)');
  ok(/BLE_INIT: esp_bt_controller_init -9/.test(uart), 'the controller init fails with ESP_ERR_INVALID_STATE');
  ok(/ble: nimble_port_init failed 257/.test(uart), 'ble.c reports the failure and returns');
  ok(stop === 'budget', 'the run does not trap — the firmware keeps executing', stop);
  ok(/eibi: EIBI 97500 kHz/.test(uart), 'the main loop runs (EIBI refresh at the tuned frequency)');
  ok(a.soc.si4732.log.filter((c) => c.cmd === 'FM_RSQ_STATUS').length > 1,
    'the loop polls the radio (FM_RSQ_STATUS)');

  // ---- encoder: one detent clockwise retunes and repaints -----------------
  const s = a.soc;
  const A = s.pinmap.get('encoder.a');
  const B = s.pinmap.get('encoder.b');
  const freqBefore = s.si4732.state().freqMHz;
  const pxBefore = s.st7789.pixelsWritten;
  const fbBefore = Uint16Array.from(s.st7789.fb);
  // One detent is four edges a few microseconds apart; the firmware's encoder
  // task reads and clears the counter every 10 ms, so the four edges are
  // injected back to back and read before stepping the firmware.
  for (const [x, y] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
    s.setGpioInput(A, x); s.setGpioInput(B, y);
  }
  ok(s.pcnt.count[0] === 4, 'the EC11 detent lands in PCNT unit 0 as +4 pulses', `${s.pcnt.count[0]}`);
  // The main loop refreshes EIBI once a second; at the model's instruction rate
  // that is well past 4M instructions.
  s.run(8_000_000);

  const freqAfter = s.si4732.state().freqMHz;
  ok(Math.abs(freqAfter - (freqBefore + 0.1)) < 1e-6,
    `one detent steps FM 97.50 → 97.60 MHz`, `${freqBefore} → ${freqAfter}`);
  ok(s.si4732.log.some((c) => c.cmd === 'FM_TUNE_FREQ' && (c.args[1] << 8 | c.args[2]) === 9760),
    'FM_TUNE_FREQ for 9760 (97.60 MHz) reached the virtual SI4732');
  ok(s.st7789.pixelsWritten > pxBefore, 'page_radio() repaints the panel',
    `${pxBefore} → ${s.st7789.pixelsWritten} px`);
  let changed = 0;
  for (let i = 0; i < fbBefore.length; i++) if (fbBefore[i] !== s.st7789.fb[i]) changed++;
  ok(changed > 0, 'the framebuffer really changed (the frequency digits)', `${changed} pixels differ`);
  ok(/eibi: EIBI 97600 kHz/.test(a.text()), 'the firmware re-reads EIBI for the new frequency');
  ok(s.i2c.nacks === 0, 'the I2C bus stayed clean', `${s.i2c.transfers} transfers`);

  // ---- the panel keeps the app's colours -------------------------------
  {
    const px = s.st7789.toRGBA();
    // UI_BG 0x0862 occupies the majority of the frame; it must be dark.
    let dark = 0;
    for (let y = 0; y < 170; y++) {
      for (let x = 0; x < 320; x++) {
        const i = (y * 320 + x) * 4;
        if (px[i] < 40 && px[i + 1] < 40 && px[i + 2] < 60) dark++;
      }
    }
    ok(dark > 20000, 'most of the panel is the dark 0x0862 background', `${dark} px`);
    ok(s.st7789.state().inverted === true, 'INVON is still part of the panel state');
  }
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 22: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
