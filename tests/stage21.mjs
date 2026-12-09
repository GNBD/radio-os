// Stage 21: NVS opens, the radio main screen is drawn, and the encoder is a
// pulse counter.
//
//   node tests/stage21.mjs
//
// Stage 20 wrote an NVS page into the partition labelled "nvs" and the real
// firmware still ran its first-boot wizard.  Two independent reasons, both
// pinned down here:
//
//  1. **The settings do not live in "nvs".**  `storage_init()` opens the
//     partition labelled "settings" (`esp_partition_find_first(DATA, NVS,
//     "settings")`) and every read goes through `nvs_open_from_partition
//     ("settings", "miniradio", …)`.  The "nvs" partition belongs to the Wi-Fi
//     stack.  `loadFlashSlots({ provision: true })` now writes the "settings"
//     partition.
//  2. **Item keys are zero-padded, not 0xFF-padded.**  `Page::findItem()` goes
//     through the per-page hash list, whose hash is
//     `crc32_le(nsIndex) → crc32_le(key[16]) → crc32_le(chunkIndex)`.  A key
//     padded with 0xFF is a *different* hash, and the namespace record still
//     looked fine because `Storage::init()` collects namespaces by brute force
//     (key == nullptr).  So `nvs_open()` succeeded while every `nvs_get_*()`
//     missed — the 48 ms `storage_load_settings()` failure of stage 20.
//
// With those two fixed the firmware reads `setup`=1 and its settings blob,
// skips `setup_mode()`, and reaches `page_radio()`:
//
//     storage: NVS initialized
//     storage: 설정 값 로드: freq=97500000 Hz band=0 mode=0 vol=40
//     si4732: init ok (addr=0x11, 100000 Hz)
//     main: start band=VHF mode=FM freq=97500000 Hz vol=40 patch=8840
//
// The SI4732 answers the IDF v5.5 `i2c_master` driver (interrupt-driven, one
// command per transfer — see `_i2cExecute()`), and the EC11 encoder is read the
// way the firmware reads it: two PCNT channels on the GPIO matrix
// (`src/peripherals/pcnt.js`).
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import {
  makeNvsImage, crc32le, settingsBlob, provisionedSettingsImage, ITEM_TYPE,
} from '../tools/nvs-image.mjs';
import { Pcnt, decodeSignal } from '../src/peripherals/pcnt.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ---------------------------------------------------------------------------
console.log('== NVS item keys are zero-padded (the nvs_open wall) ==');
{
  const img = makeNvsImage({ sectors: 5, entries: [{ key: 'setup', type: 'U8', value: 1 }] });
  const e = 64 + 1 * 32;
  ok(String.fromCharCode(...img.subarray(e + 8, e + 13)) === 'setup', 'key bytes hold "setup"');
  ok(img[e + 13] === 0x00 && img[e + 23] === 0x00, 'the rest of the 16-byte key field is zero',
    `0x${img[e + 13].toString(16)} … 0x${img[e + 23].toString(16)}`);

  // The firmware's hash (Item::calculateCrc32WithoutValue & 0xffffff):
  // crc32_le(nsIndex) → crc32_le(key[16]) → crc32_le(chunkIndex).
  const itemHash = (ns, key, chunk) => {
    const k = Buffer.alloc(16, 0);
    Buffer.from(key).copy(k, 0, 0, Math.min(15, key.length));
    let c = crc32le(Buffer.from([ns]));
    c = crc32le(k, c);
    c = crc32le(Buffer.from([chunk]), c);
    return c & 0xffffff;
  };
  const stored = crc32le(img.subarray(e + 3, e + 4),
    crc32le(img.subarray(e + 8, e + 24), crc32le(img.subarray(e, e + 1)))) & 0xffffff;
  ok(stored === itemHash(1, 'setup', 0xff), 'stored item hash equals the lookup item hash',
    `0x${stored.toString(16)}`);
  // A 0xFF-padded key (what stage 20 wrote) hashes differently — that was the bug.
  const ffPadded = Buffer.alloc(16, 0xff);
  Buffer.from('setup').copy(ffPadded, 0);
  ffPadded[5] = 0;
  const bad = crc32le(ffPadded, crc32le(Buffer.from([1]))) & 0xffffff;
  ok(bad !== stored, 'the 0xFF-padded key hashes to a different value', `0x${bad.toString(16)}`);

  ok(img[64] === 0 && img[65] === ITEM_TYPE.U8 && img[66] === 1, 'entry 0 is the namespace record (ns 0, U8, span 1)');
}

// ---------------------------------------------------------------------------
console.log('== provisioned "settings" partition (setup + settings blob) ==');
{
  const blob = Buffer.from(settingsBlob());
  ok(blob.length === 92, 'storage_settings_t is 92 bytes', `${blob.length} B`);
  ok(blob.readUInt32LE(0) === 0x4d523033, 'blob magic is "MR03"');
  ok(blob.readUInt32LE(4) === 97500000, 'default frequency is 97.50 MHz');
  ok(blob[10] === 40 && blob[11] === 100, 'defaults: volume 40, brightness 100');
  ok(blob[15] === 0 && blob[16] === 2 && blob[17] === 1, 'default bandwidth codes FM auto / AM 3 kHz / SSB 2.2 kHz');
  ok(blob[18] === 0xff && blob[19] === 0xff && blob[20] === 0xff, 'default step indices are -1');

  const img = provisionedSettingsImage({ sectors: 32 });
  const crc = (o) => (img[o] | (img[o + 1] << 8) | (img[o + 2] << 16) | (img[o + 3] << 24)) >>> 0;
  ok(crc(28) === crc32le(img.subarray(4, 28)), 'page header crc32 covers bytes 4..27');

  // Entry state table: 2 bits per entry, WRITTEN = 0b10.
  const state = (i) => {
    const wo = 32 + ((i >> 4) * 4);
    const word = (img[wo] | (img[wo + 1] << 8) | (img[wo + 2] << 16) | (img[wo + 3] << 24)) >>> 0;
    return (word >>> ((i & 15) * 2)) & 3;
  };
  ok(state(0) === 2 && state(1) === 2 && state(2) === 2, 'namespace, setup and the blob chunk are WRITTEN');
  ok(state(3) === 2 && state(4) === 2 && state(5) === 2, 'the chunk payload entries are WRITTEN too');
  ok(state(6) === 3, 'the entry after the blob is still EMPTY', `${state(6)}`);

  const head = 64 + 2 * 32;
  ok(img[head] === 1 && img[head + 1] === ITEM_TYPE.BLOB_DATA, 'entry 2 is the settings chunk (ns 1, BLOB_DATA)');
  ok(img[head + 2] === 4, 'its span covers 1 header + 3 payload entries', `span ${img[head + 2]}`);
  ok((img[head + 24] | (img[head + 25] << 8)) === 92, 'the chunk records the 92-byte length');
  const dataCrc = (img[head + 28] | (img[head + 29] << 8) | (img[head + 30] << 16) | (img[head + 31] << 24)) >>> 0;
  const payload = [];
  for (let i = 0; i < 92; i++) {
    const block = head + 32 * (1 + (i >> 5));
    payload.push(img[block + (i & 31)]);
  }
  ok(dataCrc === crc32le(Uint8Array.from(payload)), 'the payload crc32 matches the chunk bytes', `0x${dataCrc.toString(16)}`);
  ok(payload[0] === blob[0] && payload[1] === blob[1] && payload[2] === blob[2], 'the payload starts with the settings magic');
  ok(JSON.stringify(payload.slice(0, 92)) === JSON.stringify([...blob]), 'the payload is exactly the settings blob');
}

// ---------------------------------------------------------------------------
console.log('== PCNT: the EC11 encoder as the firmware configures it ==');
{
  const pcnt = new Pcnt();
  // Values the firmware's encoder_init() programs (conf0 0x46490450).
  pcnt.write(0x00, 0x46490450);
  pcnt.write(0x04, 0x00000000);
  pcnt.write(0x08, 0x80007fff);       // h_lim 0x7fff, l_lim 0x8000
  pcnt.write(0x60, 0x00000000);       // not paused

  // Channel 0: edge A, level B. Channel 1: edge B, level A.
  pcnt.signalLevel[33] = 1; pcnt.signalHigh[33] = 1;
  pcnt.signalLevel[34] = 1; pcnt.signalHigh[34] = 1;
  pcnt.signalLevel[35] = 1; pcnt.signalLevel[36] = 1;
  ok(decodeSignal(33).role === 'edge' && decodeSignal(35).role === 'level', 'signals 33/35 are channel 0 edge/level');

  // A full detent clockwise: (A,B) 11 → 01 → 00 → 10 → 11
  for (const [a, b] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
    pcnt.signalChanged(35, b); pcnt.signalChanged(33, a);
    pcnt.signalChanged(36, a); pcnt.signalChanged(34, b);
  }
  ok(pcnt.read(0x30) === 4, 'one detent clockwise counts +4 pulses (4X decoding)', `${pcnt.read(0x30)}`);
  for (const [a, b] of [[1, 0], [0, 0], [0, 1], [1, 1]]) {
    pcnt.signalChanged(36, a); pcnt.signalChanged(34, b);
    pcnt.signalChanged(35, b); pcnt.signalChanged(33, a);
  }
  ok(pcnt.read(0x30) === 0, 'one detent counter-clockwise brings it back to 0', `${pcnt.read(0x30)}`);

  // Two detents CCW then the CTRL reset bit.
  for (let d = 0; d < 2; d++) {
    for (const [a, b] of [[1, 0], [0, 0], [0, 1], [1, 1]]) {
      pcnt.signalChanged(36, a); pcnt.signalChanged(34, b);
      pcnt.signalChanged(35, b); pcnt.signalChanged(33, a);
    }
  }
  ok(pcnt.read(0x30) === ((-8) & 0xffff), 'two detents CCW count -8', `0x${pcnt.read(0x30).toString(16)}`);
  pcnt.write(0x60, 1 << 0);
  ok(pcnt.read(0x30) === 0, 'CTRL unit reset clears the counter');
  ok((pcnt.read(0x60) & 1) === 0, 'and the reset bit self-clears');

  // Paused units ignore edges.
  pcnt.write(0x60, 1 << 1);
  for (const [a, b] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
    pcnt.signalChanged(35, b); pcnt.signalChanged(33, a);
    pcnt.signalChanged(36, a); pcnt.signalChanged(34, b);
  }
  ok(pcnt.read(0x30) === 0, 'a paused unit does not count');
  pcnt.write(0x60, 0);

  // Limits saturate.
  pcnt.write(0x08, ((0xfff0 & 0xffff) << 16) | 0x0008);   // h_lim 8, l_lim -16
  for (let i = 0; i < 4; i++) {
    for (const [a, b] of [[0, 1], [0, 0], [1, 0], [1, 1]]) {
      pcnt.signalChanged(35, b); pcnt.signalChanged(33, a);
      pcnt.signalChanged(36, a); pcnt.signalChanged(34, b);
    }
  }
  ok(pcnt.read(0x30) === 8, 'count saturates at the high limit', `${pcnt.read(0x30)}`);
}

// ---------------------------------------------------------------------------
console.log('== I2C0 + virtual SI4732 through the i2c_master register protocol ==');
{
  const soc = new ESP32S3({});
  const radio = soc.si4732;
  // One transfer: RESTART, WRITE the address byte, WRITE the command, STOP.
  const transfer = (addrByte, payload) => {
    soc.write32(0x60013000 + 0x58, (6 << 11));                 // COMD0 = RESTART
    soc.write32(0x60013000 + 0x5c, (1 << 11) | (1 + payload.length)); // COMD1 = WRITE n
    soc.write32(0x60013000 + 0x60, (2 << 11));                 // COMD2 = STOP
    for (const b of [addrByte, ...payload]) soc.write32(0x60013000 + 0x1c, b);
    soc.i2c.cmdCount = 3;
    soc.write32(0x60013000 + 0x04, 1 << 5);                    // CTR.TRANS_START
  };
  const readBack = (addrByte, n) => {
    soc.write32(0x60013000 + 0x58, (6 << 11));
    soc.write32(0x60013000 + 0x5c, (1 << 11) | 1);
    soc.write32(0x60013000 + 0x60, (3 << 11) | n);
    soc.write32(0x60013000 + 0x64, (2 << 11));
    soc.write32(0x60013000 + 0x1c, addrByte);
    soc.i2c.cmdCount = 4;
    soc.write32(0x60013000 + 0x04, 1 << 5);
    const out = [];
    for (let i = 0; i < n; i++) out.push(soc.read32(0x60013000 + 0x1c) & 0xff);
    return out;
  };

  transfer(0x11 << 1, [0x01, 0x00]);        // POWER_UP, FM
  ok(radio.state().powered === true, 'POWER_UP reaches the virtual SI4732');
  const st = readBack((0x11 << 1) | 1, 1);
  ok((st[0] & 0x80) !== 0, 'the status byte reports CTS', `0x${st[0].toString(16)}`);
  ok((soc.read32(0x60013000 + 0x20) & (1 << 7)) !== 0, 'the transfer raises TRANS_COMPLETE (INT_RAW bit 7)');
  soc.write32(0x60013000 + 0x24, 1 << 7);   // INT_CLR
  ok((soc.read32(0x60013000 + 0x20) & (1 << 7)) === 0, 'INT_CLR clears it');

  transfer(0x11 << 1, [0x10]);              // GET_REV
  const rev = readBack((0x11 << 1) | 1, 9);
  ok((rev[0] & 0x80) !== 0, 'GET_REV answers');
  ok(rev[1] === radio.revision[0], 'the revision bytes come back', `0x${rev[1].toString(16)}`);

  transfer(0x11 << 1, [0x20, 0x00, 0x26, 0x16]); // FM_TUNE_FREQ 9750 (97.50 MHz)
  ok(Math.abs(radio.state().freqMHz - 97.5) < 1e-6, 'FM_TUNE_FREQ sets 97.50 MHz', `${radio.state().freqMHz}`);

  const before = soc.i2c.nacks;
  transfer(0x50 << 1, [0x01, 0x00]);        // an address nothing answers on
  ok(soc.i2c.nacks === before + 1, 'an absent address raises NACK');
  ok((soc.read32(0x60013000 + 0x20) & (1 << 10)) !== 0, 'NACK appears in INT_RAW bit 10');
}

// ---------------------------------------------------------------------------
console.log('== real firmware: settings read, radio screen, encoder (when the image is present) ==');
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
      const uart = [];
      soc.uart.onByte = (b) => { if (b) uart.push(b); };
      const report = soc.loadFlashSlots({
        partitions: new Uint8Array(fs.readFileSync(part)),
        app: new Uint8Array(fs.readFileSync(fw)),
        boot: 'app',
        provision: true,
      });
      return { soc, report, text: () => new TextDecoder().decode(new Uint8Array(uart)).replace(/\r/g, '') };
    };

    const a = boot();
    ok(a.report.provisioned && a.report.provisioned.partition === 'settings',
      'provisioning writes the "settings" partition', JSON.stringify(a.report.provisioned));
    let stop = 'budget';
    try { a.soc.run(21_500_000); } catch (e) { stop = e.message; }
    const uart = a.text();

    ok(/storage: NVS initialized/.test(uart), 'nvs_flash_init_partition("settings") succeeds');
    ok(/storage: .*freq=97500000 Hz band=0 mode=0 vol=40/.test(uart) || /storage:[\s\S]{0,60}freq=97500000/.test(uart),
      'storage_load_settings() reads our blob (freq/vol from the image)');
    ok(!/setup_mode|GNBD miniradio/.test(uart), 'setup_mode() is skipped (setup=1 was read)');
    ok(/si4732: init ok \(addr=0x11/.test(uart), 'SI4732 initialises over the i2c_master driver');
    ok(/main: start band=VHF mode=FM freq=97500000 Hz vol=40/.test(uart), 'the radio tunes to the stored frequency');
    ok(a.soc.i2c.nacks === 0, 'no NACK on the I2C bus', `${a.soc.i2c.transfers} transfers`);
    ok(a.soc.st7789.pixelsWritten > 200000, 'page_radio() paints the panel', `${a.soc.st7789.pixelsWritten} px`);
    ok(a.soc.st7789.displayOn === true, 'the panel is on');
    ok(Math.abs(a.soc.si4732.state().freqMHz - 97.5) < 1e-6, 'the virtual SI4732 sits on 97.50 MHz');
    ok(a.soc.si4732.log.some((c) => c.cmd === 'FM_TUNE_FREQ'), 'the FM tune command reached the chip');

    // The encoder: encoder_init() programmed PCNT unit 0 and routed the two
    // lines; one detent must be +4 pulses (the driver normalises to ±1).
    ok(a.soc.pcnt.conf0[0] >>> 0 === 0x46490450, 'PCNT unit 0 holds encoder_init()\'s channel config',
      '0x' + (a.soc.pcnt.conf0[0] >>> 0).toString(16));
    const routes = [...a.soc.gpioMatrixIn].map((p, i) => (p >= 0 ? `${i}->${p}` : null)).filter(Boolean);
    ok(routes.includes('33->2') && routes.includes('34->1'), 'GPIO matrix: channel 0 edge=A(2), channel 1 edge=B(1)',
      routes.join(' '));
    const A = a.soc.pinmap.get('encoder.a');
    const B = a.soc.pinmap.get('encoder.b');
    // The four edges of one detent arrive back to back, a few microseconds
    // apart, and the PCNT counts them as they land; the firmware's encoder
    // task reads and clears the counter every 10 ms, so the detent is injected
    // and read here without stepping the firmware in between.
    const detent = (cw) => {
      for (const [x, y] of (cw ? [[0, 1], [0, 0], [1, 0], [1, 1]] : [[1, 0], [0, 0], [0, 1], [1, 1]])) {
        a.soc.setGpioInput(A, x); a.soc.setGpioInput(B, y);
      }
    };
    detent(true);
    ok(a.soc.pcnt.count[0] === 4, 'one detent clockwise = +4 pulses', `${a.soc.pcnt.count[0]}`);
    detent(false);
    ok(a.soc.pcnt.count[0] === 0, 'and one back returns to 0');

    // Where the radio screen ends and stage 22 begins.  The BLE controller's
    // bring-up (and how far the firmware gets past it) is asserted in
    // tests/stage22.mjs; here only the ordering matters: the screen is up
    // before the controller is asked to start.
    ok(/BLE_INIT: Feature Config/.test(uart),
      'the firmware reaches the BLE phase after page_radio()', stop);
  }
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 21: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
