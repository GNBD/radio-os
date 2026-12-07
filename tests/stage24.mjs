// Stage 24: the Arduino/DBFM firmware comes up — USB-CDC console, the
// cross-core mailbox the scheduler needs, and the recovery boot screen.
//
//   node tests/stage24.mjs
//
// `ats-mini-recovery-4.3.6.bin` (DBFM, the dual-boot firmware manager) is an
// Arduino-ESP32 3.3.12 / ESP-IDF 5.5.5 image built with
// `CDCOnBoot=cdc,USBMode=hwcdc`: its `Serial` is the USB Serial/JTAG controller
// at 0x60038000, so before that block existed the sketch printed nothing at all
// (`UART0: 0 bytes`) and the boot never left the second core's idle loop.
//
// Three things had to be true for it to boot:
//
//   1. the USB Serial/JTAG block answers as a terminal with a host attached
//      (IN endpoint free, WR_DONE flush raises SERIAL_IN_EMPTY, INT_CLR acks),
//   2. a matrix row programmed with the value 0 means "CPU interrupt 0", not
//      "unmapped" — esp_intr_alloc() did hand interrupt 0 to CPU1's
//      FROM_CPU_INTR1 handler, and the old `reg === 0` test dropped every one
//      of those IPIs,
//   3. the ROM `intr_matrix_set()` stub records that it programmed a row, so a
//      level asserted before the row existed is delivered once it does.
//
// With those, the Arduino `loopTask` (pinned to core 1 by ARDUINO_RUNNING_CORE)
// finally gets scheduled, setup() runs, and the firmware paints its 320x170
// boot screen: "DBFM", "Current slot: App0", "v4.3.6 (DES)".
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { UsbSerialJtag, USB_SERIAL_JTAG_BASE, USB_SERIAL_JTAG_INTR_SOURCE } from '../src/peripherals/usb-serial-jtag.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ---------------------------------------------------------------- USB CDC
console.log('== USB Serial/JTAG console (0x60038000) ==');
{
  const soc = new ESP32S3({});
  const u = soc.usbjtag;
  ok(u instanceof UsbSerialJtag, 'the board exposes the USB Serial/JTAG block');
  ok(USB_SERIAL_JTAG_BASE === 0x60038000, 'block base', `0x${USB_SERIAL_JTAG_BASE.toString(16)}`);
  ok(USB_SERIAL_JTAG_INTR_SOURCE === 96, 'interrupt source is 96 on the ESP32-S3', String(USB_SERIAL_JTAG_INTR_SOURCE));

  // Before anything is enabled the IN endpoint is free: HWCDC writes bytes.
  ok((u.read(0x04) & 0x2) !== 0, 'EP1_CONF reports the IN endpoint free');

  soc.write32(0x60038000, 0x48);           // EP1: 'H'
  soc.write32(0x60038000, 0x69);           // EP1: 'i'
  ok(u.text() === 'Hi', 'EP1 writes reach the console', JSON.stringify(u.text()));

  // The driver arms SERIAL_IN_EMPTY (bit 3) and flushes with WR_DONE.
  soc.write32(0x60038010, 0x8);            // INT_ENA
  ok((u.read(0x08) & 0x8) === 0, 'no SERIAL_IN_EMPTY before a flush');
  soc.write32(0x60038004, 0x1);            // EP1_CONF.WR_DONE
  ok((u.read(0x08) & 0x8) !== 0, 'WR_DONE raises SERIAL_IN_EMPTY (INT_RAW)');
  ok((u.read(0x0c) & 0x8) !== 0, 'INT_ST follows INT_ENA');
  const stated = soc.intrProg[USB_SERIAL_JTAG_INTR_SOURCE];
  if (stated) ok((soc.pending[0] & (1 << (soc.intrRegs[USB_SERIAL_JTAG_INTR_SOURCE] & 0x1f))) !== 0, 'and the matrix line is asserted');
  soc.write32(0x60038014, 0x8);            // INT_CLR
  ok((u.read(0x08) & 0x8) === 0, 'writing INT_CLR acks the packet');
  ok(u.stateJSON().flushes === 1, 'the flush is counted', JSON.stringify(u.stateJSON()));
}

// --------------------------------------------------- interrupt matrix + IPI
console.log('== interrupt matrix: a programmed 0 is CPU interrupt 0 ==');
{
  const soc = new ESP32S3({});
  ok(soc.mappedIntr(79 * 4) === -1, 'an untouched row is unmapped');
  soc.write32(0x600c2000 + 79 * 4, 0);     // intr_matrix_set(core 0, source 79, 0)
  ok(soc.mappedIntr(79 * 4) === 0, 'a row written as 0 maps to interrupt 0');
  soc.write32(0x600c2000 + 80 * 4, 6);
  ok(soc.mappedIntr(80 * 4) === 6, 'a row written as 6 maps to interrupt 6');

  // A level asserted before the row is programmed still lands when it is.
  const soc2 = new ESP32S3({});
  soc2.write32(0x600c0030, 1);             // FROM_CPU_INTR0 raised
  ok(soc2.levelSrc[79] === 1, 'the mailbox records the level');
  soc2.write32(0x600c2000 + 79 * 4, 0);    // esp_intr_alloc() programs the row
  ok((soc2.pending[0] & 1) !== 0, 'the pending IPI is delivered when the row appears');

  // Clearing the mailbox drops it again.
  soc2.write32(0x600c0030, 0);
  ok((soc2.pending[0] & 1) === 0, 'writing 0 to the mailbox clears the pending bit');
  ok(soc2.levelSrc[79] === 0, 'and the level');
}

// ------------------------------------------------------- the real firmware
console.log('== real firmware: DBFM recovery boot screen ==');
{
  const app = process.env.DBFM_FW || 'samples/ats-mini-recovery-4.3.6.bin';
  const bl = 'samples/ats-mini-bootloader-v4.bin';
  const pt = 'samples/ats-mini-partitions-v4.bin';
  if (!fs.existsSync(app) || !fs.existsSync(bl) || !fs.existsSync(pt)) {
    console.log('  SKIP no recovery image / bootloader / partition table in samples/');
  } else {
    const rd = (p) => new Uint8Array(fs.readFileSync(p));
    const soc = new ESP32S3({});
    for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc.setGpioInput(soc.pinmap.get(role), 1);
    soc.loadFlashSlots({ bootloader: rd(bl), partitions: rd(pt), app: rd(app), boot: 'app' });

    let stop = 'budget';
    try { soc.run(12_000_000); } catch (e) { stop = e.message; }
    const uart = soc.uartText();
    const usb = soc.usbjtag.text();

    // The ESP-IDF side still logs on UART0 …
    ok(/esp_ota_ops: Running firmware is factory/.test(uart), 'the app runs past esp_ota_ops', `UART ${uart.length} B`);
    // … while the sketch's Serial is the USB-CDC console.
    ok(usb.length > 100, 'the USB-CDC console received the sketch log', `${usb.length} B`);
    ok(/=== RECOVERY BOOT \(reset reason \d+\) ===/.test(usb), 'setup() runs (RECOVERY BOOT banner)');
    ok(/active boot slot: App0/.test(usb), 'the boot slot is read from the partition table');
    ok(/self check: bootloader crc/.test(usb), 'the flash self check ran');
    ok(/self check: pass in \d+ ms/.test(usb), 'and passed');
    ok(/step: 1s encoder check/.test(usb), 'it reached the encoder check');

    // The panel holds the boot screen the firmware drew.
    const lcd = soc.st7789;
    let nz = 0;
    for (const v of lcd.fb) if (v !== 0) nz++;
    ok(lcd.displayOn === true, 'the display was switched on');
    ok(lcd.madctl === 0xa0, 'rotation 3 (MV|MY) as the sketch sets it', `0x${lcd.madctl.toString(16)}`);
    ok(lcd.x0 === 0 && lcd.x1 === 319 && lcd.y0 === 35 && lcd.y1 === 204, 'the window is the 320x170 module window',
      `${lcd.x0}..${lcd.x1} x ${lcd.y0}..${lcd.y1}`);
    ok(lcd.pixelsWritten >= 320 * 170, 'at least one full frame was pushed', `${lcd.pixelsWritten} px`);
    ok(nz === 320 * 170, 'the whole 320x170 frame is drawn', `${nz} non-zero px`);
    ok(!/illegal instruction/.test(stop), 'the boot did not trap', stop);

    // Determinism: the same images give the same screen.
    const soc2 = new ESP32S3({});
    for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc2.setGpioInput(soc2.pinmap.get(role), 1);
    soc2.loadFlashSlots({ bootloader: rd(bl), partitions: rd(pt), app: rd(app), boot: 'app' });
    try { soc2.run(12_000_000); } catch (e) { /* budget */ }
    let same = soc2.st7789.fb.length === lcd.fb.length;
    for (let i = 0; same && i < lcd.fb.length; i++) if (soc2.st7789.fb[i] !== lcd.fb[i]) same = false;
    ok(same, 'the same images produce the same frame');
  }
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 24: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
