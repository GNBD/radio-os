// Stage 20: the PHY calibration wall, the Wi-Fi MAC power handshake, real
// CRC-32 in the ROM, and an NVS partition writer.
//
//   node tests/stage20.mjs
//
// Stage 19 left the real firmware (`GNBD_miniradio_1.2.33_app.bin`) spinning at
// 0x420E8027 on FE+0x174 bit 16 (`pll_cal exceeds 2ms!!!`).  This stage models
// the two handshakes that wall was made of and pins them down here:
//
//  1. RF front-end (FE, 0x60006000): the PHY writes a calibration word to
//     FE+0x140/FE+0x144 and then waits for bit 16 of FE+0x174.  The block now
//     completes the requested step inside the write (there is no RF here), so
//     the full calibration runs and `phy_init` returns.
//  2. Wi-Fi MAC / modem power (0x60033000): register 0x60033D14 has the
//     driver-owned request (bit 1) and the hardware-owned acknowledge (bit 0).
//     The SoC's catch-all bank mirrored bit 1 but never raised bit 0, so the
//     AP bring-up spun at 0x420BB016 right after calibration.
//  3. `crc32_le` / `crc32_be` (ROM 0x40001C98/0x40001CA4) were missing, so
//     every checksum the firmware computed was 0 — NVS validated its pages
//     against 0 and a settings image with real checksums was rejected.
//  4. tools/nvs-image.mjs writes a real NVS page (namespace + keys) so a
//     provisioned device can be booted; the format is checked byte by byte
//     against what the firmware itself writes.
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { RfFrontEnd, FE_CAL_DONE, FE_GAIN_APPLY, FE_CTRL_CAL_EN } from '../src/peripherals/fe.js';
import { WifiMacPower, MAC_PWR_CTRL, MAC_PWR_ACK, MAC_PWR_REQUEST } from '../src/peripherals/wifi-mac.js';
import { crc32le, crc32be } from '../src/soc/crc32.js';
import { makeNvsImage, NVS_PAGE_SIZE } from '../tools/nvs-image.mjs';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// --------------------------------------------------------------- FE block
console.log('== RF front-end (0x60006000) ==');
{
  const fe = new RfFrontEnd();
  ok(fe.read(0x174) === 0, 'before calibration FE+0x174 has no status bits');
  fe.write(0x144, 0x00100ffc, 0xffffffff);          // attenuation sweep step
  ok((fe.read(0x174) & FE_CAL_DONE) !== 0, 'applying a gain word completes the step (bit 16)');
  ok((fe.write(0x144, 0x00100fff, 0xffffffff), fe.stateJSON().calSteps === 2), 'the sweep counts steps');

  const fe2 = new RfFrontEnd();
  fe2.write(0x140, FE_CTRL_CAL_EN, 0xffffffff);
  ok((fe2.read(0x174) & FE_CAL_DONE) !== 0, 'the calibration-enable word also raises bit 16');
  const fe3 = new RfFrontEnd();
  fe3.write(0x144, 0x00000001, 0xffffffff);          // no apply bit
  ok((fe3.read(0x174) & FE_CAL_DONE) === 0, 'a word without bit 20 does not claim a finished step');
  ok((fe3.read(0x140) === 0), 'the status is layered on top of the register, not stored in it');
  ok(fe3.read(0x144) === 0x00000001, 'control registers read back what was written');

  // The SoC exposes the same model through the bus.
  const soc = new ESP32S3({});
  ok(soc.read32(0x60006174) === 0, 'FE+0x174 starts clear on the SoC bus');
  soc.write32(0x60006144, 0x00100000 | FE_GAIN_APPLY);
  ok((soc.read32(0x60006174) & FE_CAL_DONE) !== 0, 'and the bus write completes the calibration step');
}

// ------------------------------------------------- Wi-Fi MAC power domain
console.log('== Wi-Fi MAC / modem power (0x60033000) ==');
{
  const mac = new WifiMacPower();
  ok(mac.read(MAC_PWR_CTRL) === 0, '0x60033D14 starts at 0');
  mac.write(MAC_PWR_CTRL, MAC_PWR_REQUEST, 0xffffffff);
  ok((mac.read(MAC_PWR_CTRL) & MAC_PWR_ACK) !== 0, 'the request bit is acknowledged (bit 0)');
  ok(mac.stateJSON().requests === 1, 'the handshake is counted');

  const soc = new ESP32S3({});
  ok((soc.read32(0x60033d14) & MAC_PWR_ACK) === 0, 'the SoC does not acknowledge before it is asked');
  soc.write32(0x60033d14, 0x2);
  ok((soc.read32(0x60033d14) & 0x3) === 0x3, 'request + acknowledge after the driver asks');
  soc.write32(0x600330d8, 0x40);
  ok(soc.read32(0x600330d8) === 0x40, 'other registers in the block read back');
}

// ------------------------------------------------------------ ROM CRC-32
console.log('== ROM crc32_le / crc32_be ==');
{
  const s = Buffer.from('123456789', 'ascii');
  // Reflected CRC-32 without the final inversion: zlib's 0xCBF43926, inverted.
  // (The same value the firmware itself writes into an NVS page header — see
  // the page dump cross-check below.)
  ok(crc32le(s) === 0x340bc6d9, 'crc32_le("123456789") = 0x340BC6D9', '0x' + crc32le(s).toString(16));
  // Non-reflected CRC-32/BZIP2 without the final inversion (0x0376E6E7).
  ok(crc32be(s) === 0x0376e6e7, 'crc32_be("123456789") = 0x0376E6E7', '0x' + crc32be(s).toString(16));
  ok(crc32le([]) === 0xffffffff, 'empty input returns the initial value');

  // The stubs the firmware actually calls, with a fake windowed call.
  const soc = new ESP32S3({});
  const buf = 0x3fce0000;
  for (let i = 0; i < s.length; i++) soc.write8(buf + i, s[i]);
  const call = (addr) => {
    const regs = { 2: 0xffffffff, 3: buf, 4: s.length };
    return soc.romStubs.get(addr)({ ar: (i) => regs[i] ?? 0 }) >>> 0;
  };
  ok(call(0x40001c98) === 0x340bc6d9, 'ROM 0x40001C98 reaches the same crc32_le', '0x' + call(0x40001c98).toString(16));
  ok(call(0x40001ca4) === 0x0376e6e7, 'ROM 0x40001CA4 reaches the same crc32_be', '0x' + call(0x40001ca4).toString(16));
}

// ------------------------------------------------------- reset is visible
console.log('== software reset ==');
{
  const soc = new ESP32S3({});
  soc.cpu.pc = 0x40380000;
  soc.romStubs.get(0x400006d8)(soc.cpu);   // software_reset
  ok(soc.resetRequested && soc.resetRequested.fn === 'software_reset', 'esp_restart() is recorded');
  ok(soc.cpu.halted === true && soc.cpu1.halted === true, 'and both cores stop instead of running on');
}

// ---------------------------------------------------------- NVS image
console.log('== NVS partition image (tools/nvs-image.mjs) ==');
{
  const img = makeNvsImage({ sectors: 5, entries: [{ key: 'setup', type: 'U8', value: 1 }] });
  ok(img.length === 5 * NVS_PAGE_SIZE, 'image covers the 5-sector "nvs" partition', `${img.length} B`);
  ok(img[0] === 0xfe && img[1] === 0xff && img[2] === 0xff && img[3] === 0xff, 'page state is ACTIVE (0xFFFFFFFE)');
  ok(img[8] === 0xfe, 'page version is 0xFE');
  const storedCrc = (img[28] | (img[29] << 8) | (img[30] << 16) | (img[31] << 24)) >>> 0;
  ok(storedCrc === crc32le(img.subarray(4, 28)), 'header crc32 covers bytes 4..27', '0x' + storedCrc.toString(16));
  // Entry state table: 2 bits per entry, WRITTEN = 0b10 for the two entries.
  ok(img[32] === 0xfa, 'entry-state table marks entries 0 and 1 written', '0x' + img[32].toString(16));
  ok(img[64] === 0x00 && img[65] === 0x01 && img[66] === 0x01, 'entry 0 is the namespace record (ns 0, type U8, span 1)');
  ok(img[72] === 0x6d && img[80] === 0x6f, 'namespace name is "miniradio"');
  ok(img[64 + 24] === 0x01, 'namespace index 1');
  ok(img[96] === 0x01 && img[97] === 0x01, 'entry 1 belongs to namespace 1');
  ok(String.fromCharCode(...img.subarray(104, 109)) === 'setup', 'entry 1 key is "setup"');
  ok(img[96 + 24] === 0x01, 'value is 1');
  const entCrc = (img[96 + 4] | (img[96 + 5] << 8) | (img[96 + 6] << 16) | (img[96 + 7] << 24)) >>> 0;
  ok(entCrc === crc32le(img.subarray(96 + 24, 96 + 32), crc32le(img.subarray(96 + 8, 96 + 24), crc32le(img.subarray(96, 96 + 4)))),
    'entry crc32 covers header + key + value');
}

// ------------------------------------------------------- real firmware
console.log('== real firmware (only when the image is present) ==');
{
  const bm = process.env.ATS_BM || '/workspace/repos/miniradio/docs/download/bm';
  const fw = process.env.REAL_FW || '/workspace/repos/miniradio/docs/download/GNBD_miniradio_1.2.33_app.bin';
  const part = bm + '/ats-mini-partitions-v4.bin';
  if (!fs.existsSync(fw) || !fs.existsSync(part)) {
    console.log('  SKIP no application image + partition table (set REAL_FW / ATS_BM)');
  } else {
    const boot = () => {
      const soc = new ESP32S3({});
      for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc.setGpioInput(soc.pinmap.get(role), 1);
      soc.loadFlashSlots({ partitions: new Uint8Array(fs.readFileSync(part)),
        app: new Uint8Array(fs.readFileSync(fw)), boot: 'app' });
      return soc;
    };

    // (a) The calibration wall is gone: phy_init saves its calibration table
    //     and the AP bring-up starts (the MAC power handshake completes).
    const soc = boot();
    let stop = 'budget';
    try { soc.run(26_000_000); } catch (e) { stop = e.message; }
    const uart = soc.uartText();
    ok(/phy_init: phy_version/.test(uart), 'esp_phy_init() starts');
    ok(/falling back to full calibration/.test(uart), 'the full calibration path runs');
    ok(/Saving new calibration data/.test(uart), 'the calibration completes and is saved', stop);
    ok(/wifi:mode : sta .* softAP/.test(uart), 'the Wi-Fi AP bring-up passes the MAC power handshake');
    ok(/wifi:enable tsf/.test(uart), 'the MAC reports TSF running');
    ok(!/illegal instruction/.test(stop), 'no trap while calibrating');
    ok(soc.st7789.fb[0] === 0x0862, 'the panel holds the app background (splash cleared before setup)');

    // (b) Our NVS image is adopted by the firmware's own nvs_flash: the
    //     namespace entry survives, NVS allocates the next index (2) to the
    //     Wi-Fi stack's namespace, and the page gains its entries.
    const soc2 = boot();
    soc2.flash.set(makeNvsImage({ sectors: 5, entries: [{ key: 'setup', type: 'U8', value: 1 }] }), 0x9000);
    let stop2 = 'budget';
    try { soc2.run(14_000_000); } catch (e) { stop2 = e.message; }
    const key = String.fromCharCode(...soc2.flash.subarray(0x9000 + 64 + 8, 0x9000 + 64 + 17));
    ok(key === 'miniradio', 'the firmware keeps our namespace record', key);
    ok(soc2.flash[0x9000 + 64 + 24] === 1, 'and its namespace index');
    const table = soc2.flash.subarray(0x9000 + 32, 0x9000 + 40);
    let written = 0;
    for (let i = 0; i < 8 * 16; i++) {
      const word = (table[(i >> 4) * 4] | (table[(i >> 4) * 4 + 1] << 8) | (table[(i >> 4) * 4 + 2] << 16) | (table[(i >> 4) * 4 + 3] << 24)) >>> 0;
      if (((word >>> ((i & 15) * 2)) & 3) === 2) written++;
    }
    ok(written >= 3, 'NVS appends its own namespaces to our page', `${written} written entries`);
    const ns2 = String.fromCharCode(...soc2.flash.subarray(0x9000 + 64 + 64 + 8, 0x9000 + 64 + 64 + 12));
    ok(ns2 === 'misc', 'the first namespace the firmware creates lands after ours', ns2);
    ok(!/illegal instruction/.test(stop2), 'no trap while NVS runs');
  }
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 20: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
