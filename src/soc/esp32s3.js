// ESP32-S3 SoC: memory map, flash/MMU, peripheral bus, Mask-ROM HLE.
//
// This is a stage-1 system model.  It executes real Xtensa LX7 code out of
// IRAM and flash-mapped IROM, provides the peripherals a display / radio
// firmware touches on the bus (UART0, GPIO, SPI2, I2C0) and tolerates writes to
// registers it does not model so that init code does not wedge.  Interrupts,
// timers, DMA and the RF PHY are not modelled (see README).

import { XtensaCPU, CpuTrap, SREG, PS_EXCM, PS_WOE } from '../cpu/xtensa.js';
// Browser-safe on purpose: `src/` is loaded directly by index.html, so this
// module must not reach into tools/ (whose CLI wrapper imports node:fs).
import { provisionedSettingsImage, STORAGE_STORAGE_PART } from './nvs-image.js';
import { ST7789 } from '../peripherals/st7789.js';
import { LcdCam } from '../peripherals/lcd-cam.js';
import { SI4732 } from '../peripherals/si4732.js';
import { Pcnt, PCNT_BASE } from '../peripherals/pcnt.js';
import { ShaAccel } from '../peripherals/sha.js';
import { RfFrontEnd } from '../peripherals/fe.js';
import { WifiMacPower } from '../peripherals/wifi-mac.js';
import { UsbSerialJtag, USB_SERIAL_JTAG_BASE } from '../peripherals/usb-serial-jtag.js';
import { VirtualWifi, VirtualBle } from '../peripherals/wireless.js';
import { PinMap } from '../peripherals/pinmap.js';
import { Adc } from '../peripherals/adc.js';
import { parseImage, parsePartitions, findAppPartition, classify } from './image.js';
import { ESP32S3_ROM, ESP32S3_ROM_BY_NAME } from '../chips/esp32s3/rom-table.js';
import { ESP32S3_CHIP, ESP32S3_MAP, ESP32S3_PERIPHERALS } from '../chips/esp32s3/profile.js';
import { BOARDS, DEFAULT_BOARD } from '../boards/ats-mini.js';
import { Md5Context } from './md5.js';
import { crc32le, crc32be } from './crc32.js';
import { makeSha } from './sha.js';

export { ESP32S3_MAP };

/** Address of the PHY ROM function table inside the ROM data area. */
export const PHY_ROMFUNCS = 0x3ff30000;
/** Number of words the app touches (the trace reaches offset 652 = entry 163). */
export const PHY_ROMFUNC_SLOTS = 256;
/** Stub address of table entry i: unused top of the ROM window, one per slot. */
export const PHY_ROMFUNC_STUB = (i) => 0x40050000 + i * 4;
const P = ESP32S3_PERIPHERALS;

/**
 * ESP32-S3 interrupt-matrix source numbers (ESP-IDF soc/esp32s3/interrupts.h).
 * The number is also the interrupt-matrix register row: source n lives at
 * 0x600C2000 + 4n for core 0 and 0x800 higher for core 1.
 */
export const INTR_SRC = {
  TG0_T0: 50,
  TG0_T1: 51,
  SYSTIMER_TARGET0: 57,
  SYSTIMER_TARGET1: 58,
  SYSTIMER_TARGET2: 59,
  FROM_CPU_INTR0: 79,
};
const FROM_CPU_INTR_SOURCE = INTR_SRC.FROM_CPU_INTR0;

/** Mask-ROM addresses (ESP32-S3, from ESP-IDF esp_rom/esp32s3/ld/*.ld). */
export const ROM_SYMBOLS = ESP32S3_ROM;

export class ESP32S3 {
  constructor(opts = {}) {
    this.opts = opts;
    this.flash = new Uint8Array(opts.flashSize || 16 * 1024 * 1024);
    this.flashUsed = 0;
    this.dram = new Uint8Array(ESP32S3_MAP.DRAM_SIZE);
    this.rtcSlow = new Uint8Array(ESP32S3_MAP.RTC_SLOW_SIZE);
    // ROM data area.  The Mask ROM publishes a layout table through
    // ets_rom_layout_p (a pointer in this area); ESP-IDF's heap init reads it to
    // learn where the ROM has reserved DRAM.  Without it the pointer is 0 and
    // the heap aborts on "Main I/D split line" style checks.
    this.romData = new Uint8Array(ESP32S3_MAP.ROM_DATA_SIZE);
    this._initRomData();

    // ---- chip + board profiles ------------------------------------------
    // The chip profile (src/chips/esp32s3/profile.js) says what the silicon
    // is; the board profile (src/boards/*.js) says which parts are soldered
    // around it.  This class never hard-codes a panel or a radio any more.
    this.chip = opts.chip || ESP32S3_CHIP;
    this.board = opts.board || BOARDS[opts.boardId] || DEFAULT_BOARD;
    this.pinmap = new PinMap(opts.pinPreset || this.board.pinPreset || 'v4');
    const parts = this._makeBoardParts(this.board);
    this.display = parts.display;
    this.st7789 = parts.display; // kept: the UI and tests name the panel
    this.si4732 = parts.radio;
    this.sha = new ShaAccel();
    // SAR ADCs (ADC1 GPIO 1..10, ADC2 GPIO 11..20) behind the SENS registers.
    // The inputs are whatever the board wires to the pad; a test can pin a level
    // or play a waveform with setAdcSample()/setAdcWave().
    this.adc = new Adc({ now: () => Math.round(this.clockCycles / this.cpuFreqMHz()) });
    this.fe = new RfFrontEnd();
    this.wifiMac = new WifiMacPower();
    // USB CDC console (0x60038000): the Arduino core with CDCOnBoot=cdc sends
    // every log line and `Serial.print` here instead of UART0.
    this.usbjtag = new UsbSerialJtag(this);
    this.wifi = parts.wifi;
    this.ble = parts.ble;
    this.lcdCam = this._makeLcdCam();

    this.uart = {
      bytes: [],
      lines: [],
      onByte: null,
      onLine: null,
      rxQueue: [],
    };
    this.events = [];
    this.stats = { unmappedReads: 0, unmappedWrites: 0, mmioWrites: 0 };

    this.gpio = { out: 0, out1: 0, enable: 0, enable1: 0, in: 0, in1: 0, func: new Map() };
    // Inputs driven from outside that let go again after a while (an encoder
    // switch press): { pin, value, at } with `at` in clock cycles.
    this.inputPulses = [];
    this.spiRegs = new Uint32Array(0x1000 / 4);
    this.spiLog = [];
    this.i2cRegs = new Uint32Array(0x1000 / 4);
    this.i2cData = [];
    this.i2cRead = [];
    this.i2cAddr7 = 0;
    // I2C0 as the new `i2c_master` driver sees it: FIFOs, interrupt bits and
    // one transfer per command it programs.
    this.i2c = { tx: [], rx: [], intrRaw: 0, intrEna: 0, cmdCount: 0, transfers: 0, nacks: 0 };
    // PCNT: the encoder is read through the pulse counter, not GPIO polling.
    this.pcnt = new Pcnt();
    // GPIO matrix input routing: signal index -> pin (0xFF = not routed).
    this.gpioMatrixIn = new Int16Array(128).fill(-1);
    this.gpioMatrixInv = new Uint8Array(128);
    this.gpioMatrixOut = new Int16Array(128).fill(-1);
    this.uartRegs = new Uint32Array(0x1000 / 4);
    this.plainRegs = new Uint32Array(0x100000 / 4); // catch-all MMIO register bank
    this.spiFlashRegs = new Uint32Array(0x1000 / 4); // SPI0/1 flash controller
    // Virtual W25Q128 status: SR1 (write protection / WIP+WEL) and SR2 (QE).
    // The driver sets the QE bit through WRSR and verifies it through RDSR,
    // so both bytes are state, not constants.
    this.flashSr = [0x00, 0x00];
    this.flashWel = 0;
    this.anaRegs = new Uint32Array(0x1000 / 4);
    this.stray = new Uint32Array(0x1000 / 4);
    this.sensRegs = new Uint32Array(0x1000 / 4); // SENS (SAR ADC) block

    this.mmio = new Map();
    this.romStubs = new Map();
    this._installMmio();    this._installRomStubs();

    // Cache MMU: 512 x 4B entries live in a real table the firmware can program
    // (0x600C5000).  The table is shared by the D-bus and I-bus windows: entry
    // (vaddr & 0x1FFFFFF) >> 16 is the same entry for 0x3C... and 0x42....
    this.mmuTable = new Uint32Array(ESP32S3_MAP.MMU_ENTRY_NUM);
    this.mmuTable.fill(ESP32S3_MAP.MMU_ENTRY_INVALID);
    this.psram = null; // 8 MB, allocated on first access
    this.extmemRegs = new Uint32Array(0x1000 / 4);
    this.extmemRegs[0x130 >>> 2] = 0x001001; // ICACHE/DCACHE FSM idle
    // Cache control: the bootloader leaves both caches enabled, and ESP-IDF's
    // mmu driver reads ENABLE back (EXTMEM_DCACHE_CTRL[0], EXTMEM_ICACHE_CTRL[0]).
    this.extmemRegs[0x000 >>> 2] = 0x000003; // DCACHE_CTRL: ENABLE | SIZE_MODE
    this.extmemRegs[0x060 >>> 2] = 0x000003; // ICACHE_CTRL: ENABLE | SIZE_MODE
    this.sysregs = new Uint32Array(0x1000 / 4);
    this.intrRegs = new Uint32Array(0x1000 / 4);
    // Rows the firmware has actually programmed (a 0 there is interrupt 0).
    this.intrProg = new Uint8Array(0x1000 / 4);
    this.pending = [0, 0]; // asserted CPU interrupt numbers, per core (bit mask)
    this.levelSrc = new Uint8Array(128);
    this.coreSrcLevel = new Map(); // per-core matrix source levels (cross-core IPI)
    this.systimer = {
      target: [0n, 0n, 0n],   // TARGETn: the value the firmware programs
      realTarget: [0n, 0n, 0n], // REAL_TARGET: what the comparator actually uses
      armed: [false, false, false],
      conf: [0, 0, 0], confReg: 0, intEna: 0, intRaw: 0,
      load: [0n, 0n], baseCycles: [0, 0], unitOp: [0, 0],
      // Earliest cycle at which each comparator can reach its target (see
      // _recomputeSystimerDeadlines); recomputed whenever a register changes.
      nextCycle: [Infinity, Infinity, Infinity],
      value: [0n, 0n], valueValid: [false, false], line: [false, false, false],
    };
    this.rtcRegs = new Uint32Array(0x1000 / 4);
    // Bootloader hand-off.  A real ESP-IDF 2nd stage bootloader leaves the XTAL
    // frequency in RTC_CNTL_STORE4 (two 16-bit copies, 40 MHz -> 0x00280028) so
    // the app does not have to guess it.  The RTC slow-clock calibration value
    // lives in STORE5.  Both are plain storage registers.
    this.rtcRegs[0x5c >>> 2] = 0;
    this.rtcRegs[0xc0 >>> 2] = 0x00280028;          // RTC_XTAL_FREQ_REG = 40 MHz
    this.rtcRegs[0xc4 >>> 2] = 3500000;             // RTC_SLOW_CLK_CAL_REG (Q13.19, 150 kHz)
    this.rtcEpoch = 0;                              // slow-clock ticks at reset
    this.rtcLatched = 0n;
    this.timg = {
      t0config: 0, t0counter: 0, t0alarmLo: 0, t0alarmHi: 0, t0loadLo: 0, t0loadHi: 0,
      t0base: 0, t0baseCycles: 0,
      t1config: 0, t1counter: 0, t1alarmLo: 0, t1alarmHi: 0, t1loadLo: 0, t1loadHi: 0,
      t1base: 0, t1baseCycles: 0,
      rtcCaliCfg: 0, rtcCaliValue: 0, rtcCaliReady: false, cali2: 0,
      intEna: 0, intClr: 0,
      misc: new Uint32Array(0x1000 / 4),
    };
    this.cpu = new XtensaCPU(this, opts.cpu || {});
    // ---- second core (APP CPU) -------------------------------------------
    // The S3 is dual core.  CPU1 is held in reset until the firmware enables
    // its clock, pulses SYSTEM_CORE_1_CONTROL_0.RESETING and hands it a boot
    // address through the ROM's ets_set_appcpu_boot_addr().  Both cores then
    // run interleaved against the same bus, like the two cores on silicon.
    this.cpu1 = new XtensaCPU(this, opts.cpu || {});
    this.cpu1.sregs[SREG.PRID] = 0x2000; // S3 PRID: bit 13 encodes the core
    this.cpu1.halted = true;
    this.cpu1Started = false;
    this.cpu1Trap = null;
    this.appcpuBootAddr = 0;
    this.core1Ctrl = 0;
    this.image = null;
    this.bootMode = 'idle';
    this.entry = 0;
    this.loadReport = null;

    // ---- which 64 KiB regions hold code that has been decoded -----------
    // A write to a region holding code has to drop the CPUs' decode caches:
    // IRAM is ordinary RAM, a PSRAM page can be written through the d-buss
    // window, and a flash page program (or an MMU remap) changes what an IROM
    // address reads.  Every other store -- stack, heap, peripherals -- falls
    // through on one array lookup, which is what keeps this cheap enough to sit
    // in the write path.
    this.codePageGen = new Int32Array(1 << 16);
    this.codeGen = 1;
  }

  /** Note that `addr` holds decoded code (called by the CPU decode cache). */
  markCode(addr) {
    this.codePageGen[(addr >>> 16) & 0xffff] = this.codeGen;
  }

  /** A store touches `addr`; drop the decode caches if it can change code. */
  codeTouched(addr, len = 1) {
    const g = this.codeGen;
    const p = (addr >>> 16) & 0xffff;
    if (this.codePageGen[p] === g) this.flushCode();
    else if (len > 1) {
      const q = ((addr + len - 1) >>> 16) & 0xffff;
      if (q !== p && this.codePageGen[q] === g) this.flushCode();
    }
  }

  /** Invalidate every cached decode on both cores (one integer, plus the map). */
  flushCode() {
    this.codeGen = (this.codeGen + 1) & 0x7fffffff;
    if (this.codeGen === 0) { this.codePageGen.fill(0); this.codeGen = 1; }
    if (this.cpu) this.cpu.flushDecode();
    if (this.cpu1) this.cpu1.flushDecode();
  }

  // =====================  application loading  ========================
  /**
   * Load a .bin into the SoC.
   * @param {Uint8Array} bytes file contents
   * @param {object} opt { mode: 'auto'|'merged'|'app', offset: flash offset for app images }
   */
  loadBinary(bytes, opt = {}) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const mode = opt.mode || 'auto';
    this.reset();
    this.flash.fill(0xff);
    this.mmuTable.fill(ESP32S3_MAP.MMU_ENTRY_INVALID);

    let report = { mode, images: [], partitions: null, warning: null };
    if (mode === 'app' || (mode === 'auto' && u8[0] === 0xe9 && !looksMerged(u8))) {
      const off = opt.offset ?? 0;
      this.flash.set(u8, off);
      report.images.push(this._loadAppImage(u8, 0, off, 'app'));
      this.bootMode = 'app';
    } else {
      // merged: bootloader at 0, partition table at 0x8000, app per table
      this.flash.set(u8, opt.offset || 0);
      this.flashUsed = u8.length;
      const parts = parsePartitions(u8, 0x8000);
      report.partitions = parts;
      const app = findAppPartition(parts);
      if (app) {
        const img = parseImage(u8, app.offset);
        report.images.push(this._loadAppImage(u8, app.offset, app.offset, app.label || app.typeName));
        report.selected = { label: app.label, offset: app.offset };
      } else if (u8[0] === 0xe9) {
        report.images.push(this._loadAppImage(u8, 0, 0, 'image@0'));
        report.warning = 'no partition table found; used image at offset 0';
      } else {
        throw new Error('no application image found in merged binary');
      }
      this.bootMode = 'merged';
    }
    const img = report.images[report.images.length - 1];
    this.entry = img.entry;
    this.cpu.reset(this.entry);
    // PS.WOE=1 is what the bootloader leaves for a windowed-ABI application;
    // its first instruction is ENTRY, which is undefined with WOE=0.
    this.cpu.setSreg(230, 0x00040000);
    this.cpu.setAr(1, 0x3fcf0000); // a reasonable initial stack (firmware sets its own)
    this.cpu.setAr(2, 0);
    this.loadReport = report;
    this.image = img;
    this.note(`loaded ${img.label}: entry 0x${img.entry.toString(16)}, ${img.segments.length} segments`);
    return report;
  }

  /**
   * Program the virtual 16 MB flash from independent slot files (stage 5).
   *
   * The real flashing flow writes a *bootloader* at 0x0, a *partition table*
   * at 0x8000 and the *application* at the offset the table gives (0x10000 on
   * the stock layout).  A factory "merged" image carries all three in one
   * file.  This entry point accepts either shape and reports what it placed:
   *
   *   slots = {
   *     merged?:     Uint8Array,          // factory image (bootloader+table+app)
   *     bootloader?: Uint8Array,          // second stage bootloader -> 0x0
   *     partitions?: Uint8Array,          // 0xC00 partition table  -> 0x8000
   *     app?:        Uint8Array,          // application image
   *     appOffset?:  number,              // override (default: table / 0x10000)
   *     extra?:      [{ offset, bytes }], // LittleFS / NVS / boot_app0 ...
   *     boot?:       'auto'|'bootloader'|'app'
   *     provision?:  true | { settings?: object }  // write the NVS contents a
   *                  device has after the first-boot wizard ("settings"
   *                  partition: namespace "miniradio", setup=1 + settings blob)
   *   }
   *
   * `boot: 'bootloader'` starts at the reset vector so the real bootloader runs
   * (its UART banner, flash reads, partition scan and MMU setup are emulated).
   * `boot: 'app'` seeds the state the bootloader would have produced (MMU pages
   * for IROM/DROM + RAM segments) and jumps straight at the app entry point.
   */
  loadFlashSlots(slots = {}) {
    this.reset();
    this.flash.fill(0xff);
    this.mmuTable.fill(ESP32S3_MAP.MMU_ENTRY_INVALID);
    this.flashUsed = 0;

    const u8 = (v) => (v ? (v instanceof Uint8Array ? v : new Uint8Array(v)) : null);
    const merged = u8(slots.merged);
    const bootloader = u8(slots.bootloader);
    const partitionsFile = u8(slots.partitions);
    const appBytes = u8(slots.app);
    const extra = Array.isArray(slots.extra) ? slots.extra : [];

    const report = {
      boot: 'app', slots: [], images: [], partitions: null,
      appOffset: null, selected: null, warning: null,
    };

    const put = (name, offset, bytes) => {
      if (!bytes || !bytes.length) return null;
      if (offset < 0 || offset + bytes.length > this.flash.length) {
        throw new Error(`${name}: ${bytes.length} B at 0x${offset.toString(16)} does not fit in ${this.flash.length / 1048576} MB flash`);
      }
      this.flash.set(bytes, offset);
      this.flashUsed = Math.max(this.flashUsed, offset + bytes.length);
      const rec = { name, offset, size: bytes.length };
      report.slots.push(rec);
      return rec;
    };

    // ---- 1. what did the user hand us? ------------------------------------
    // A single "app" file that is really a factory image still has to be split
    // the same way; looksMerged() recognises the 0xAA50 table at 0x8000.
    let tableBytes = partitionsFile;
    let factory = merged;
    if (!factory && appBytes && appBytes[0] === 0xe9 && !bootloader && looksMerged(appBytes)) {
      report.warning = 'application slot held a factory (merged) image — programmed as such';
      factory = appBytes;
    }

    if (factory) {
      const m = factory;
      put('factory (merged)', 0, m);
      report.partitions = parsePartitions(m, 0x8000);
      tableBytes = null;
      const app = findAppPartition(report.partitions);
      if (app) {
        report.appOffset = app.offset;
        report.selected = { label: app.label, offset: app.offset };
        if (m[app.offset] === 0xe9) {
          report.images.push(this._loadAppImage(m, app.offset, app.offset, app.label || app.typeName));
        } else {
          report.warning = `partition ${app.label} at 0x${app.offset.toString(16)} is not an ESP image`;
        }
      } else if (m[0] === 0xe9) {
        report.appOffset = 0;
        report.images.push(this._loadAppImage(m, 0, 0, 'image@0'));
        report.warning = 'no partition table found; used image at offset 0';
      } else {
        throw new Error('no application image found in the merged binary');
      }
    }

    const standalone = !factory;
    if (standalone) {
      if (bootloader) put('bootloader', 0x0, bootloader);
      if (tableBytes) {
        put('partition table', 0x8000, tableBytes);
        report.partitions = parsePartitions(tableBytes, 0);
      }
      if (appBytes) {
        const tableApp = report.partitions ? findAppPartition(report.partitions) : null;
        const off = slots.appOffset ?? (tableApp ? tableApp.offset : 0x10000);
        put('application', off, appBytes);
        report.appOffset = off;
        report.selected = { label: 'application', offset: off };
        if (appBytes[0] === 0xe9) {
          report.images.push(this._loadAppImage(appBytes, 0, off, 'app'));
        } else {
          report.warning = 'application slot does not start with an ESP image magic (0xE9)';
        }
      }
    }

    // A provisioned unit: the NVS "settings" partition holds what the firmware's
    // own storage layer reads (namespace "miniradio": `setup`=1 and the
    // 92-byte settings blob).  Without it `storage_load_setup_done()` finds
    // nothing and the firmware runs its first-boot wizard instead of the radio.
    if (slots.provision && report.partitions) {
      const part = report.partitions.entries.find((e) => e.label === STORAGE_STORAGE_PART);
      if (part) {
        const opts = slots.provision === true ? {} : slots.provision;
        const img = provisionedSettingsImage({ sectors: Math.floor(part.size / 4096), settings: opts.settings, blobFormat: opts.blobFormat });
        put(`NVS ${STORAGE_STORAGE_PART} (provisioned)`, part.offset, img);
        report.provisioned = { partition: STORAGE_STORAGE_PART, offset: part.offset, sectors: Math.floor(part.size / 4096) };
      }
    }

    for (const e of extra) {
      const bytes = u8(e && e.bytes);
      if (!bytes) continue;
      put(e.name || `data @0x${(e.offset >>> 0).toString(16)}`, e.offset >>> 0, bytes);
    }

    // ---- 2. where does the CPU start? ------------------------------------
    const wantsBootloader = slots.boot === 'bootloader'
      || (slots.boot !== 'app' && !!bootloader);
    if (slots.boot === 'app' || !wantsBootloader) {
      const img = report.images[report.images.length - 1];
      if (!img) throw new Error('no application image to boot');
      report.boot = 'app';
      this.bootMode = 'app';
      this.entry = img.entry;
      this.cpu.reset(this.entry);
      // The second-stage bootloader hands the application a PS with window
      // overflow enabled (PS.WOE=1): ENTRY/RETW are undefined without it, and
      // the app's first instruction is ENTRY.  Only this bit is set; INTLEVEL,
      // UM and EXCM are left at reset values exactly as the ROM leaves them.
      this.cpu.setSreg(230, 0x00040000);
      this.cpu.setAr(1, 0x3fcf0000);
      this.cpu.setAr(2, 0);
      this.image = img;
      this.loadReport = report;
      this.note(`app direct boot: entry 0x${img.entry.toString(16)} (${report.slots.length} slots programmed)`);
      return report;
    }

    // Reset vector: on silicon the Mask ROM reads the second-stage bootloader
    // header from flash 0x0, loads its segments into RAM and jumps to its
    // entry.  The bootloader image itself is real, so the emulator only does
    // the ROM's loader job here and then lets the bootloader run: it scans the
    // partition table, maps the app pages through the MMU and jumps to it.
    report.boot = 'bootloader';
    this.bootMode = 'bootloader';
    this.entry = 0;
    this.cpu.reset(0);
    this.cpu.setAr(1, 0x3fcf0000);
    this.cpu.setAr(2, 0);
    this.image = null;
    if (this.flash[0] === 0xe9) {
      const bl = this._loadBootloaderImage(this.flash, 0);
      if (bl) {
        report.bootloader = { entry: bl.entry, segments: bl.segments.length };
        this.entry = bl.entry;
        this.cpu.reset(bl.entry);
        this.cpu.setAr(1, 0x3fcf0000);
        this.cpu.setAr(2, 0);
      } else {
        report.warning = (report.warning ? report.warning + '; ' : '') + 'bootloader image could not be loaded';
      }
    } else {
      report.warning = (report.warning ? report.warning + '; ' : '') + 'flash 0x0 does not hold an ESP image — nothing to boot from';
    }
    this.loadReport = report;
    this.note(`bootloader boot from 0x${this.entry.toString(16)} (${report.slots.length} slots programmed)`);
    return report;
  }

  /** Load the second-stage bootloader image found at `flashOff` into RAM. */
  _loadBootloaderImage(flash, flashOff) {
    let img;
    try {
      img = parseImage(flash, flashOff);
    } catch (e) {
      return null;
    }
    let ok = true;
    for (const seg of img.segments) {
      const kind = classify(seg.addr);
      if (kind === 'DROM (flash, mmu)' || kind === 'IROM (flash, mmu)') {
        // Bootloader segments live in RAM; a flash-mapped segment would need a
        // ROM MMU setup we do not model, so report it instead of silently
        // dropping code.
        ok = false;
        continue;
      }
      for (let k = 0; k < seg.len; k++) this.write8((seg.addr + k) >>> 0, seg.data[k]);
    }
    return ok ? { entry: img.entry, segments: img.segments } : { entry: img.entry, segments: img.segments };
  }

  _loadAppImage(u8, fileOff, flashOff, label) {
    const img = parseImage(u8, fileOff);
    const out = { ...img, label, flashOff, segments: [] };
    for (const seg of img.segments) {
      const kind = classify(seg.addr);
      const rec = { addr: seg.addr, len: seg.len, kind, fileOff: seg.fileOff };
      if (kind === 'DROM (flash, mmu)' || kind === 'IROM (flash, mmu)') {
        // Program MMU entries exactly like the bootloader does: one 64 KiB
        // page per entry, value = physical page number, valid = bit14 clear.
        const pages = Math.ceil(((seg.addr & 0xffff) + seg.len) / 0x10000);
        const idx0 = (seg.addr & ESP32S3_MAP.MMU_VADDR_MASK) >> 16;
        const flashBase = flashOff + seg.fileOff;
        for (let i = 0; i < pages; i++) {
          const physPage = (flashBase >> 16) + i;
          const entry = physPage & ESP32S3_MAP.MMU_ENTRY_PAGE_MASK; // valid, flash
          this.mmuTable[idx0 + i] = entry;
        }
        rec.mappedPages = pages;
        rec.mmuFirstEntry = this.mmuTable[idx0] >>> 0;
      } else {
        // RAM segment: write through the bus so the D/I-bus alias and the
        // 32 KiB below the DIRAM alias are handled per byte.
        let ok = false;
        for (let k = 0; k < seg.len; k++) {
          const a = (seg.addr + k) >>> 0;
          if (this.sramOffset(a) < 0 && this.rtcSlowOffset(a) < 0) {
            ok = false;
            break;
          }
          this.write8(a, seg.data[k]);
          ok = true;
        }
        rec.loaded = ok;
      }
      out.segments.push(rec);
    }
    return out;
  }

  /**
   * Instantiate the parts a board profile names.  Only the drivers the chip
   * profile can drive are accepted here; everything else is a board error.
   */
  _makeBoardParts(board) {
    const parts = (board && board.parts) || {};
    const d = parts.display || {};
    const r = parts.radio || {};
    const w = parts.wireless || {};
    let display = null;
    if (d.driver === 'st7789') {
      if (d.bus === 'i80' && !this.chip.caps.parallelLcd) {
        throw new Error(`board ${board.id}: ${this.chip.id} has no parallel LCD`);
      }
      display = new ST7789({ width: d.width || 320, height: d.height || 170 });
    } else if (d.driver) {
      throw new Error(`unknown display driver: ${d.driver}`);
    }
    let radio = null;
    if (r.driver === 'si4732') radio = new SI4732(r);
    else if (r.driver) throw new Error(`unknown radio driver: ${r.driver}`);
    return {
      display,
      radio,
      wifi: w.wifi ? new VirtualWifi() : null,
      ble: w.ble ? new VirtualBle() : null,
    };
  }

  /** Which board/chip this SoC instance is running. */
  profile() {
    return {
      chip: { id: this.chip.id, name: this.chip.name, cores: this.chip.cores },
      board: { id: this.board.id, name: this.board.name },
    };
  }

  /** LCD_CAM + GDMA, wired to the panel and to the board's 8080 pins. */
  _makeLcdCam() {
    const l = this.pinmap.map.lcd || {};
    const pins = {
      wr: l.wr, rd: l.rd, dc: l.dc, cs: l.cs, rst: l.rst, bl: l.bl,
      d0: l.d0, d1: l.d1, d2: l.d2, d3: l.d3, d4: l.d4, d5: l.d5, d6: l.d6, d7: l.d7,
    };
    return new LcdCam({
      panel: this.st7789,
      pins,
      bus: {
        read8: (a) => this.read8(a),
        read32: (a) => this.read32(a),
        write32: (a, v) => this.write32(a, v),
      },
    });
  }

  addrToLocal(addr, len = 1) {
    const M = ESP32S3_MAP;
    const sr = this.sramOffset(addr);
    if (sr >= 0 && sr + len <= this.dram.length) return this.dram.subarray(sr);
    const rtc = this.rtcSlowOffset(addr);
    if (rtc >= 0 && rtc + len <= this.rtcSlow.length) return this.rtcSlow.subarray(rtc);
    return null;
  }

  /** Total CPU cycles executed by both cores: the clock the peripherals see. */
  get clockCycles() {
    return (this.cpu.cycles || 0) + ((this.cpu1 && this.cpu1.cycles) || 0);
  }

  /**
   * Start (or restart) CPU1 at the address the firmware installed through the
   * ROM boot-address call.  Silicon jumps there with a clean register file,
   * PS.WOE already set (the windowed-register override the ROM enables before
   * it hands control to the application CPU entry code) and interrupts
   * disabled; the entry code in the firmware raises its own stack.
   */
  startCpu1(addr, stackTop = 0x3fce8000) {
    this.cpu1.reset(addr >>> 0);
    this.cpu1.sregs[SREG.PRID] = 0x2000;
    // Without PS.WOE the core treats every windowed-register access as
    // untracked: no WindowOverflow is raised on a CALL into a live window, the
    // caller's a8 is overwritten in place, and the ENTRY that follows spills an
    // already-clobbered return address.  CPU1 then RETWs through a garbage a0.
    this.cpu1.sregs[SREG.PS] = PS_WOE;
    // Each core needs its own boot stack.  CPU0's boot stack sits at the top of
    // DRAM (0x3FCF0000) and its frames were being overwritten by CPU1's, which
    // spilled into .data and tripped a spinlock assert.  0x3FCE8000 is inside
    // the reserved DRAM gap between the static heap regions, below CPU0's.
    this.cpu1.setAr(1, stackTop >>> 0);
    this.cpu1.halted = false;
    this.cpu1Started = true;
    this.cpu1Trap = null;
    this.note(`CPU1 released, entry 0x${(addr >>> 0).toString(16)}`);
  }

  /** Fill the ROM data area with the layout table ESP-IDF's heap code reads. */
  _initRomData() {
    const D = ESP32S3_MAP;
    const layoutAddr = 0x3ff2f000;
    const put = (addr, v) => {
      const o = addr - D.ROM_DATA;
      if (o < 0 || o + 4 > this.romData.length) return;
      this.romData[o] = v & 0xff;
      this.romData[o + 1] = (v >>> 8) & 0xff;
      this.romData[o + 2] = (v >>> 16) & 0xff;
      this.romData[o + 3] = (v >>> 24) & 0xff;
    };
    // Bit 13 of the pointer value tells usual ROM code the table is present.
    put(0x3ff1fffc, layoutAddr); // ets_rom_layout_p
    // ets_rom_layout_t: { dram0_stack_shared_mem_start, dram0_rtos_reserved_start, ... }
    // The Mask ROM keeps its own .data/.bss at the top of DIRAM and IDF's heap
    // setup punches that range out of the heap (see memory_layout_utils.c:
    // `reserved[0] = [dram0_rtos_reserved_start, SOC_DIRAM_DRAM_HIGH)`).  The
    // range is real and small: 0x3FCEEE34..0x3FCF0000 on a chip reads back as
    // USB/UART/BT/coex/net80211/pp/PHY ROM data plus the Wi-Fi interface
    // tables at 0x3FCEF820..0x3FCEF958.  Publishing an *empty* reserved range
    // (both fields 0x3FCF0000) told the heap those tables were free memory, so
    // the first allocation that reached 0x3FCEF820 overwrote the COEX adapter
    // pointer that `libcoexist` stores at 0x3FCEF824 and Wi-Fi init jumped to 0
    // (stage 18).
    put(layoutAddr + 0, 0x3fce9710); // dram0_stack_shared_mem_start (ROM boot stacks)
    put(layoutAddr + 4, 0x3fceee34); // dram0_rtos_reserved_start (ROM data/bss)

    // ---- ROM SPI-flash legacy data -------------------------------------
    // `rom_spiflash_legacy_data` (0x3FCEFFE4) points at a struct whose first
    // member is `esp_rom_spiflash_chip_t g_rom_flashchip`.  The bootloader
    // reads the flash size from `g_rom_flashchip.chip_size` before it talks to
    // the chip, so without this it sees "flash chip size 0x0" and rejects
    // every partition entry.  The struct lives in the ROM data window (the
    // emulator owns it, no app code can overwrite it).
    const chipAddr = 0x3ff2e000;
    // The pointer itself lives in DRAM (where the ROM publishes it), so it is
    // written through the byte array, not the ROM data window.
    const ptrAt = 0x3fceffe4;
    const ptrOff = this.sramOffset(ptrAt);
    if (ptrOff >= 0) {
      this.dram[ptrOff] = chipAddr & 0xff;
      this.dram[ptrOff + 1] = (chipAddr >>> 8) & 0xff;
      this.dram[ptrOff + 2] = (chipAddr >>> 16) & 0xff;
      this.dram[ptrOff + 3] = (chipAddr >>> 24) & 0xff;
    }
    const chip = [
      0x001740ef,             // device_id (W25Q128)
      this.flash.length,      // chip_size in bytes (16 MB)
      0x10000,                // block_size 64 KiB
      0x1000,                 // sector_size 4 KiB
      0x100,                  // page_size 256 B
      0xffff,                 // status_mask
    ];
    chip.forEach((v, i) => put(chipAddr + i * 4, v >>> 0));
    this.romFlashChipAddr = chipAddr;

    // ---- PHY ROM function table ----------------------------------------
    // phy_get_romfuncs() hands out a table of ROM function pointers that the
    // app's PHY layer completes with its own functions and calls back through
    // (`l32i a4, a4, 152; callx8 a4` while it brings the radio up).  On silicon
    // every slot holds a ROM function; here each slot points at its own
    // address in the unused top of the ROM window, so a call is a no-op that
    // returns 0 and a trace names the exact slot that was used
    // (this.phyRomCalls).  The app overwrites the slots it needs before calling
    // them, so the table starts as a valid-but-empty table rather than zeros:
    // a zero slot is what turned the PHY init into `callx8 0`.
    for (let i = 0; i < PHY_ROMFUNC_SLOTS; i++) put(PHY_ROMFUNCS + i * 4, PHY_ROMFUNC_STUB(i));

    // ---- ROM "sdk config" blob (BT/PHY controller) ----------------------
    // The BT controller's ROM-compat layer asks the Mask ROM for its baked-in
    // SDK configuration and then sizes a per-activity block from it:
    //
    //     0x4203abcc  callx8 a10            ; r_sdk_config_get_opts (0x4000504c)
    //     0x4203abcf  l8ui a8, a10, 13      ; opts->ble_max_act
    //     0x4203abd2  slli a10, a8, 4
    //     0x4203abd5  add.n a10, a10, a8    ; a10 = count * 17
    //     0x4203abd7  slli a10, a10, 2      ; a10 = count * 68 bytes
    //     0x4203abda  callx8 a5             ; malloc_internal_wrapper(size)
    //
    // On silicon that pointer is the ROM's own .data, so the count is whatever
    // the ROM was built with.  A stub returning 0 made the caller read byte 13
    // of address 0x0000000D: the controller asked for a 0-byte allocation, the
    // IDF wrapper logs "Malloc failed" for the NULL it gets back, and the blob
    // dereferenced the NULL — the `ILLEGAL @0x403829ec` wall of stage 21.
    //
    // The blob below is that ROM data: a 64-byte struct whose only field this
    // boot path reads is byte 13, the number of BLE activities (ESP-IDF's own
    // BT_CTRL_BLE_MAX_ACT default is 10, and 10 x 68 = 680 bytes).  Everything
    // else stays 0, which is the conservative "feature off" value for the
    // ROM's optional knobs.
    const sdkCfg = 0x3ff2d000;
    this.romSdkConfigAddr = sdkCfg;
    put(sdkCfg + 0, 0x00000003);  // struct version 3 (ROM data revision)
    put(sdkCfg + 12, 10 << 8);    // byte 12 = 0, byte 13 = 10 (ble_max_act)
  }

  reset() {
    this.cpu.reset(0);
    if (this.cpu1) {
      this.cpu1.reset(0);
      this.cpu1.sregs[SREG.PRID] = 0x2000;
      this.cpu1.halted = true;
    }
    this.cpu1Started = false;
    this.cpu1Trap = null;
    this.appcpuBootAddr = 0;
    this.core1Ctrl = 0;
    this.st7789 = new ST7789({ width: 320, height: 170 });
    this.lcdCam = this._makeLcdCam(); // the panel object was just replaced
    this.gpio.out = 0; this.gpio.out1 = 0; this.gpio.enable = 0; this.gpio.enable1 = 0;
    this.i2cData = []; this.i2cRead = [];
    this.spiRegs.fill(0);
    this.spiFlashRegs.fill(0);
    this.flashSr = [0x00, 0x00];
    this.flashWel = 0;
    this.uartRegs.fill(0);
    this.i2cRegs.fill(0);
    this.i2c = { tx: [], rx: [], intrRaw: 0, intrEna: 0, cmdCount: 0, transfers: 0, nacks: 0 };
    this.pcnt = new Pcnt();
    this.inputPulses.length = 0;
    this.gpioMatrixIn.fill(-1);
    this.gpioMatrixInv.fill(0);
    this.bootMode = 'idle';
    this.image = null;
    this._irqNext = -Infinity; // look at the peripherals once after a reset
    this.flushCode(); // a reboot may bring different code to the same addresses
  }

  // =====================  memory bus  =================================
  read8(addr) {
    const M = ESP32S3_MAP;
    const sr = this.sramOffset(addr);
    if (sr >= 0) return this.dram[sr];
    if (addr >= M.DBUS_BASE && addr < M.DBUS_BASE + M.DBUS_SIZE) return this._extRead(addr, 0);
    if (addr >= M.IBUS_BASE && addr < M.IBUS_BASE + M.IBUS_SIZE) return this._extRead(addr, 1);
    if (addr >= M.ROM_BASE && addr < M.ROM_BASE + M.ROM_SIZE) return 0; // ROM code is HLE'd, data reads return 0
    { const r = this.rtcSlowOffset(addr); if (r >= 0) return this.rtcSlow[r]; }
    if (addr >= M.ROM_DATA && addr < M.ROM_DATA + M.ROM_DATA_SIZE) return this.romData[addr - M.ROM_DATA];
    // A byte read of a 32-bit peripheral register returns the addressed byte
    // lane of that register, not the low byte four times.  The flash driver
    // relies on this: spimem_flash_ll_get_buffer_data() copies the received
    // data with a plain byte-wise memcpy() from SPI_MEM_W0..W15, so reading
    // 0x60002058+1..+3 as "low byte again" turned every 4-byte word into one
    // repeated byte (f0 0f ff f7 -> f0 f0 f0 f0) and every littlefs tag, NVS
    // entry and CRC computed from a flash read came out corrupt.
    if (addr >= 0x60000000 && addr < 0x60100000) {
      const word = this._mmioRead(addr & ~3) >>> 0;
      return (word >>> (8 * (addr & 3))) & 0xff;
    }
    this.stats.unmappedReads++;
    return 0;
  }

  read16(addr) {
    if (addr >= 0x60000000 && addr < 0x60100000) {
      const word = this._mmioRead(addr & ~3) >>> 0;
      const lane = addr & 3;
      if (lane === 0) return word & 0xffff;
      if (lane === 2) return (word >>> 16) & 0xffff;
    }
    return this.read8(addr) | (this.read8(addr + 1) << 8);
  }

  read32(addr) {
    const M = ESP32S3_MAP;
    if ((addr & 3) === 0) {
      const sr = this.sramOffset(addr);
      if (sr >= 0 && sr + 4 <= this.dram.length) return readU32(this.dram, sr);
      // RTC RAM lives inside the peripheral window on this chip (0x600FE000),
      // so it has to be recognised before the MMIO fallback swallows it.
      const rtc = this.rtcSlowOffset(addr);
      if (rtc >= 0 && rtc + 4 <= this.rtcSlow.length) return readU32(this.rtcSlow, rtc);
      if (addr >= 0x60000000 && addr < 0x60100000) return this._mmioRead(addr) >>> 0;
    }
    return (this.read8(addr) | (this.read8(addr + 1) << 8) | (this.read8(addr + 2) << 16) | (this.read8(addr + 3) << 24)) >>> 0;
  }

  write8(addr, v) {
    const M = ESP32S3_MAP;
    v &= 0xff;
    // A store into a 64 KiB region that holds decoded code invalidates the
    // decode caches; any other store costs one array lookup.
    if (this.codePageGen[(addr >>> 16) & 0xffff] === this.codeGen) this.flushCode();
    const sr = this.sramOffset(addr);
    if (sr >= 0) { this.dram[sr] = v; return; }
    if (addr >= M.DBUS_BASE && addr < M.DBUS_BASE + M.DBUS_SIZE) { this._extWrite(addr, 0, v); return; }
    if (addr >= M.IBUS_BASE && addr < M.IBUS_BASE + M.IBUS_SIZE) { this._extWrite(addr, 1, v); return; }
    { const r = this.rtcSlowOffset(addr); if (r >= 0) { this.rtcSlow[r] = v; return; } }
    // ROM data area: the Mask ROM keeps its .data/.bss here, and the PHY ROM
    // function table that phy_get_romfuncs() hands out is written by the app.
    if (addr >= M.ROM_DATA && addr < M.ROM_DATA + M.ROM_DATA_SIZE) { this.romData[addr - M.ROM_DATA] = v; return; }
    // Byte writes land in the addressed lane of the 32-bit register (mask is
    // the byte mask, so blocks that ignore it still see a value with only that
    // lane set).
    if (addr >= 0x60000000 && addr < 0x60100000) {
      const lane = addr & 3;
      this._mmioWrite(addr & ~3, ((v & 0xff) << (8 * lane)) >>> 0, (0xff << (8 * lane)) >>> 0);
      return;
    }
    this.stats.unmappedWrites++;
  }

  write16(addr, v) {
    // MMIO registers are 32-bit; a 16-bit store writes two byte lanes.
    if (addr >= 0x60000000 && addr < 0x60100000) {
      const mask = (0xffff << ((addr & 3) * 8)) >>> 0;
      const cur = this._mmioRead(addr & ~3);
      this._mmioWrite(addr & ~3, (cur & ~mask) | ((v & 0xffff) << ((addr & 3) * 8)), mask);
      return;
    }
    this.write8(addr, v & 0xff);
    this.write8(addr + 1, (v >> 8) & 0xff);
  }

  write32(addr, v) {
    const M = ESP32S3_MAP;
    v >>>= 0;
    if (this.codePageGen[(addr >>> 16) & 0xffff] === this.codeGen) this.flushCode();
    if ((addr & 3) === 0) {
      const sr = this.sramOffset(addr);
      if (sr >= 0 && sr + 4 <= this.dram.length) { writeU32(this.dram, sr, v); return; }
      const rtc = this.rtcSlowOffset(addr);
      if (rtc >= 0 && rtc + 4 <= this.rtcSlow.length) { writeU32(this.rtcSlow, rtc, v); return; }
      if (addr >= 0x60000000 && addr < 0x60100000) { this._mmioWrite(addr, v, 0xffffffff); return; }
    }
    this.write8(addr, v & 0xff);
    this.write8(addr + 1, (v >>> 8) & 0xff);
    this.write8(addr + 2, (v >>> 16) & 0xff);
    this.write8(addr + 3, (v >>> 24) & 0xff);
  }


  /**
   * Map a D-bus / I-bus SRAM address onto the shared 512 KiB SRAM array.
   * On the ESP32-S3 the DRAM window 0x3FC88000 and the IRAM alias
   * 0x40378000 name the same bytes (SOC_I_D_OFFSET); the 32 KiB below
   * 0x40378000 (0x40370000..0x40377FFF) has no DRAM alias.
   */
  /**
   * RTC (LP) RAM offset, or -1.  The ESP32-S3 window is 0x600FE000
   * (SOC_RTC_SLOW_MEM_BASE) and the ESP32-classic alias 0x50000000 is kept
   * pointing at the same 8 KiB, so a profile written for either chip family
   * finds its RTC_DATA_ATTR variables.
   */
  rtcSlowOffset(addr) {
    const M = ESP32S3_MAP;
    if (addr >= M.RTC_SLOW && addr < M.RTC_SLOW + M.RTC_SLOW_SIZE) return addr - M.RTC_SLOW;
    if (addr >= M.RTC_SLOW_ALIAS && addr < M.RTC_SLOW_ALIAS + M.RTC_SLOW_SIZE) return addr - M.RTC_SLOW_ALIAS;
    return -1;
  }

  sramOffset(addr) {
    if (addr >= 0x3fc88000 && addr < 0x3fd00000) return addr - 0x3fc88000;
    if (addr >= 0x40378000 && addr < 0x403e0000) return addr - 0x40378000;
    if (addr >= 0x40370000 && addr < 0x40378000) return 0x78000 + (addr - 0x40370000);
    return -1;
  }

  _flashRead(addr, base, ibus) {
    const M = ESP32S3_MAP;
    const idx = ((addr - base) >> 16) & (M.MMU_ENTRY_NUM - 1);
    const entry = this.mmuTable[idx] >>> 0;
    if (entry & M.MMU_ENTRY_INVALID) return 0xff;
    const paddr = ((entry & M.MMU_ENTRY_PAGE_MASK) * M.MMU_PAGE_SIZE) + (addr & 0xffff);
    if (entry & M.MMU_ENTRY_PSRAM) {
      const p = this._psramView();
      return paddr < p.length ? p[paddr] : 0xff;
    }
    return paddr < this.flash.length ? this.flash[paddr] : 0xff;
  }

  /**
   * One byte of the 32 MB external window of a bus.
   *
   * The page under every 64 KiB slice comes from the cache MMU entry for that
   * slice, so a window address can name flash, PSRAM, or nothing at all.  This
   * is what the second-stage bootloader relies on: it clears all 512 d-bus
   * entries and maps only the last one (0x3DFF0000) to flash page 0 to parse
   * the app header, then rebuilds the table the way the app expects.
   */
  _extRead(addr, bus) {
    const M = ESP32S3_MAP;
    const base = bus ? M.IBUS_BASE : M.DBUS_BASE;
    const idx = ((addr - base) >> 16) & (M.MMU_ENTRY_NUM - 1);
    const entry = this.mmuTable[idx] >>> 0;
    if (entry & M.MMU_ENTRY_INVALID) return 0xff;
    const paddr = ((entry & M.MMU_ENTRY_PAGE_MASK) * M.MMU_PAGE_SIZE) + (addr & 0xffff);
    if (entry & M.MMU_ENTRY_PSRAM) {
      const p = this._psramView();
      return paddr < p.length ? p[paddr] : 0xff;
    }
    return paddr < this.flash.length ? this.flash[paddr] : 0xff;
  }

  /** Store through an external window; only PSRAM-backed pages are writable. */
  _extWrite(addr, bus, v) {
    const M = ESP32S3_MAP;
    if (this.codePageGen[(addr >>> 16) & 0xffff] === this.codeGen) this.flushCode();
    const base = bus ? M.IBUS_BASE : M.DBUS_BASE;
    const idx = ((addr - base) >> 16) & (M.MMU_ENTRY_NUM - 1);
    const entry = this.mmuTable[idx] >>> 0;
    if (entry & M.MMU_ENTRY_INVALID) return;
    if (!(entry & M.MMU_ENTRY_PSRAM)) return; // flash window is read-only
    const p = this._psramView();
    const paddr = ((entry & M.MMU_ENTRY_PAGE_MASK) * M.MMU_PAGE_SIZE) + (addr & 0xffff);
    if (paddr < p.length) p[paddr] = v & 0xff;
  }

  /** Is this address backed by something the firmware loaded (RAM/flash/ROM)? */
  isBacked(addr) {
    const M = ESP32S3_MAP;
    if (this.sramOffset(addr) >= 0) return true;
    if (this.rtcSlowOffset(addr) >= 0) return true;
    if (addr >= M.ROM_BASE && addr < M.ROM_BASE + M.ROM_SIZE) return true;
    if (addr >= M.DBUS_BASE && addr < M.DBUS_BASE + M.DBUS_SIZE) {
      const e = this.mmuTable[((addr - M.DBUS_BASE) >> 16) & (M.MMU_ENTRY_NUM - 1)] >>> 0;
      return !(e & M.MMU_ENTRY_INVALID);
    }
    if (addr >= M.IBUS_BASE && addr < M.IBUS_BASE + M.IBUS_SIZE) {
      const e = this.mmuTable[((addr - M.IBUS_BASE) >> 16) & (M.MMU_ENTRY_NUM - 1)] >>> 0;
      return !(e & M.MMU_ENTRY_INVALID);
    }
    return false;
  }

  /** Does this (virtual) address have a translation?  Used by SALTU probes. */
  isMapped(addr) {
    const M = ESP32S3_MAP;
    if (this.isBacked(addr)) return true;
    if (addr >= 0x60000000 && addr < 0x60100000) return true; // peripheral window
    return false;
  }

  _psramView() {
    if (!this.psram) this.psram = new Uint8Array(ESP32S3_MAP.PSRAM_SIZE);
    return this.psram;
  }

  _psramWrite(addr, v, ibus) {
    this._extWrite(addr, ibus ? 1 : 0, v);
  }

  /**
   * Store into a cached window (DROM 0x3C000000 / IROM 0x42000000).  PSRAM is
   * mapped into these same windows (esp_mmu_map with MMU_TARGET_PSRAM), so a
   * page whose MMU entry carries the PSRAM bit is writable RAM, while a flash
   * page stays read-only.
   */
  _flashWrite(addr, base, ibus, v) {
    const M = ESP32S3_MAP;
    const idx = ((addr - base) >> 16) & (M.MMU_ENTRY_NUM - 1);
    const entry = this.mmuTable[idx] >>> 0;
    if (entry & M.MMU_ENTRY_INVALID) return;
    if (!(entry & M.MMU_ENTRY_PSRAM)) return; // flash window is read-only
    const p = this._psramView();
    const paddr = ((entry & M.MMU_ENTRY_PAGE_MASK) * M.MMU_PAGE_SIZE) + (addr & 0xffff);
    if (paddr < p.length) p[paddr] = v & 0xff;
  }

  // =====================  MMIO dispatch  ==============================
  _installMmio() {
    this.mmio.set(P.UART0 >>> 12, {
      read: (o) => this._uartRead(0, o),
      write: (o, v) => this._uartWrite(0, o, v),
    });
    this.mmio.set(P.UART1 >>> 12, {
      read: (o) => this._uartRead(1, o),
      write: (o, v) => this._uartWrite(1, o, v),
    });
    // ---- SPI0/1 (0x60002000/0x60003000): the flash command engine ----------
    // The Mask ROM / second stage bootloader talks to the flash chip through
    // the SPI_MEM user command engine *before* any MMU mapping exists, so the
    // memory-mapped window cannot answer it.  A USR transaction with a MISO
    // phase is executed here against the virtual flash array and the received
    // bytes are left in SPI_MEM_W0..W15, exactly where the driver reads them.
    for (const base of [P.SPI1, P.SPI0]) {
      this.mmio.set(base >>> 12, {
        read: (o) => this.spiFlashRegs[o >>> 2] >>> 0,
        write: (o, v) => {
          // SPI_MEM_CMD is a bank of request bits, not a plain latch: the FSM
          // performs each requested operation and clears its bit when done.
          if (o === 0x000) { this._spiFlashCmdRegister(v >>> 0); return; }
          this.spiFlashRegs[o >>> 2] = v >>> 0;
        },
      });
    }
    this.mmio.set(P.GPIO >>> 12, {
      read: (o) => this._gpioRead(o),
      write: (o, v) => this._gpioWrite(o, v),
    });
    this.mmio.set(P.SPI2 >>> 12, {
      read: (o) => this.spiRegs[o >>> 2] >>> 0,
      write: (o, v) => this._spiWrite(o, v),
    });
    this.mmio.set(P.I2C0 >>> 12, {
      read: (o) => this._i2cReadReg(o),
      write: (o, v) => this._i2cWriteReg(o, v),
    });
    // PCNT (0x60017000): the EC11 encoder arrives as quadrature edges on two
    // GPIO-matrix input signals (see src/peripherals/pcnt.js).
    this.mmio.set(PCNT_BASE >>> 12, {
      read: (o) => this.pcnt.read(o),
      write: (o, v) => this.pcnt.write(o, v),
    });
    this.mmio.set(P.WIFI_CTRL >>> 12, {
      read: (o) => this._wirelessRead(o),
      write: (o, v) => this._wirelessWrite(o, v),
    });
    this.mmio.set(P.EXTMEM >>> 12, {
      read: (o) => this._extmemRead(o),
      write: (o, v) => this._extmemWrite(o, v),
    });
    this.mmio.set(P.MMU_TABLE >>> 12, {
      // Only entries 0..511 exist (0x600C5000..0x600C5FFC).  A read above
      // them is a reserved register, not an entry of a second bank.
      read: (o) => ((o >>> 2) < this.mmuTable.length ? this.mmuTable[o >>> 2] >>> 0 : 0),
      write: (o, v) => {
        if ((o >>> 2) < this.mmuTable.length) {
          // Remapping an entry changes what a 64 KiB window address reads, so a
          // cached decode of the old page must not survive it.
          this.mmuTable[o >>> 2] = v >>> 0;
          this.flushCode();
        }
      },
    });
    // Tag tables (ITAG/DTAG) - the cache reads them from hardware; treat as RAM.
    for (const tag of [0x600c6000, 0x600c7000, 0x600c8000, 0x600c9000]) {
      this.mmio.set(tag >>> 12, {
        read: (o) => this._tagRegs ? this._tagRegs[(tag - 0x600c6000 + o) >>> 2] >>> 0 : 0,
        write: (o, v) => {
          if (!this._tagRegs) this._tagRegs = new Uint32Array(0x4000 / 4);
          this._tagRegs[(tag - 0x600c6000 + o) >>> 2] = v >>> 0;
        },
      });
    }
    this.mmio.set(P.SYSREG >>> 12, {
      read: (o) => this._sysregRead(o),
      write: (o, v) => this._sysregWrite(o, v),
    });
    this.mmio.set(P.INTR >>> 12, {
      read: (o) => this._intrRead(o),
      write: (o, v) => {
        const idx = o >>> 2;
        this.intrRegs[idx] = v >>> 0;
        this.intrProg[idx] = 1;
        // A source whose level was already asserted before the firmware
        // programmed its row (esp_intr_alloc() runs after the first IPIs) must
        // still be delivered now that the row is real.
        const core = idx >= 0x200 ? 1 : 0;
        const src = idx & 0x1ff;
        this._reapplySource(core, src);
      },
    });
    // I2C_ANA_MST (0x6000E000): the analog I2C master used to program the PHY
    // and BBPLL.  There is no radio behind it here, so a command is complete as
    // soon as it is issued: the command word reads back idle (bit 26 set, BUSY
    // clear) and the status bits of the configuration registers read "ready".
    this.mmio.set(P.I2C_ANA_MST >>> 12, {
      read: (o) => {
        const v = this.anaRegs[(o >>> 2) & 0xff] >>> 0;
        if (o === 0x000) return ((v & ~(1 << 25)) | (1 << 26)) >>> 0;
        if (o === 0x050) {
          // I2C_MST_STATUS: bits [26:24] are the analog bus state machine's
          // state and the PHY waits for 7 (idle) after every calibration
          // transaction other than the one that started it.  Nothing moves on
          // this bus here, so it is always idle; without this the full PHY
          // calibration spins at 0x420e6c14 printing "pll_cal exceeds 2ms".
          return (((v & ~0x07000000) | 0x07000000) | (1 << 24)) >>> 0;
        }
        return (v | (1 << 24)) >>> 0; // done/ready bits stay asserted
      },
      write: (o, v) => { this.anaRegs[(o >>> 2) & 0xff] = v >>> 0; },
    });
    // tolerated register blocks (timers, RTC, IO_MUX, I2S, SPI3, I2C1, systimer)
    // RTC_CNTL: RTC time counters, clock/power config, scratch registers.
    this.mmio.set(P.RTC_CNTL >>> 12, {
      read: (o) => this._rtcCntlRead(o),
      write: (o, v) => this._rtcCntlWrite(o, v),
    });
    this.mmio.set(P.SYSTIMER >>> 12, {
      read: (o) => this._systimerRead(o),
      write: (o, v) => this._systimerWrite(o, v),
    });
    for (const base of [P.IO_MUX, P.TIMG1, P.I2S0, P.SPI3, P.I2C1]) {
      this.mmio.set(base >>> 12, {
        read: (o) => this.stray[o >>> 2] >>> 0,
        write: (o, v) => { this.stray[o >>> 2] = v >>> 0; },
      });
    }
    // LCD_CAM (8-bit 8080 parallel LCD) and its GDMA channel.
    this.mmio.set(P.LCD_CAM >>> 12, {
      read: (o) => this.lcdCam.read(o),
      write: (o, v) => this.lcdCam.write(o, v),
    });
    this.mmio.set(P.GDMA >>> 12, {
      read: (o) => this.lcdCam.readGdma(o),
      write: (o, v) => this.lcdCam.writeGdma(o, v),
    });
    // RNG (0x60035000): esp_random() polls RNG_DATA_REG (0x7c) until the word
    // changes, with a CCOUNT timeout that costs about a billion cycles in the
    // emulator.  A deterministic LCG keeps the boot moving and keeps runs
    // reproducible; the value is never 0 so the "valid" test passes at once.
    this.rngState = 0x2545f491;
    this.rngRegs = new Uint32Array(0x100 / 4);
    this.mmio.set(P.RNG >>> 12, {
      read: (o) => {
        if (o === 0x7c) {
          this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
          return this.rngState || 0x6d2b79f5;
        }
        return this.rngRegs[o >>> 2] >>> 0;
      },
      write: (o, v) => { this.rngRegs[o >>> 2] = v >>> 0; },
    });
    // SHA accelerator (0x6003B000).  esp_wifi_init() runs an HMAC inner-pad
    // block through it and aborts when every digest word reads 0 (see
    // src/peripherals/sha.js for the register map and the trace).
    this.mmio.set(P.SHA >>> 12, {
      read: (o) => this.sha.read(o),
      write: (o, v) => this.sha.write(o, v),
    });
    // USB Serial/JTAG (0x60038000): the USB-CDC console block, a terminal with
    // an always-attached host (see src/peripherals/usb-serial-jtag.js).
    this.mmio.set(USB_SERIAL_JTAG_BASE >>> 12, {
      read: (o) => this.usbjtag.read(o),
      write: (o, v) => this.usbjtag.write(o, v),
    });
    // Wi-Fi MAC / modem power (0x60033000): the clock-domain handshake the
    // PHY bring-up waits on after calibration (see src/peripherals/wifi-mac.js).
    this.mmio.set(P.WIFI_MAC >>> 12, {
      read: (o) => this.wifiMac.read(o),
      write: (o, v, mask) => this.wifiMac.write(o, v, mask),
    });
    // FE (0x60006000): the RF front-end the PHY calibrates through.  Only the
    // calibration-step status is real (see src/peripherals/fe.js); the gain and
    // code registers read back what the firmware wrote.
    this.mmio.set(P.FE >>> 12, {
      read: (o) => this.fe.read(o),
      write: (o, v, mask) => this.fe.write(o, v, mask),
    });
    // TIMG0: timer group with the RTC calibration block the clock init polls.
    this.mmio.set(P.TIMG0 >>> 12, {
      read: (o) => this._timgRead(o),
      write: (o, v) => this._timgWrite(o, v),
    });
    // SENS: the RTC SAR ADC block.  The firmware starts a software conversion
    // through SAR_MEASn_CTRL2 and then polls the DONE bit for the result; a
    // register bank that never reports DONE wedges the boot in that loop.
    //
    // SENS lives at 0x60008800, in the same 4 KiB page as RTC_CNTL (0x60008000)
    // and RTC_IO (0x60008400), so the page handler has to dispatch by offset:
    // the MMIO map is keyed by page and a second set() would replace RTC_CNTL.
    this.mmio.set(P.SENS >>> 12, {
      read: (o) => (o >= 0x800 ? this._sensRead(o - 0x800) : this._rtcCntlRead(o)),
      write: (o, v) => (o >= 0x800 ? this._sensWrite(o - 0x800, v) : this._rtcCntlWrite(o, v)),
    });
  }

  /**
   * SAR ADC (SENS) registers 0x0C (ADC1) and 0x30 (ADC2).
   *
   * Writing START_SAR (bit 17) with START_FORCE (bit 18) starts a one-shot
   * conversion in the RTC controller.  Silicon finishes it in a few ADC clock
   * cycles and raises DONE_SAR (bit 16) with the sample in bits 15:0; the model
   * completes it in the same write so a polling driver always sees the result.
   * The sample itself has no physical meaning here (the board's divider is not
   * modelled), so it returns mid-scale, which keeps battery-style scaling code
   * in a sane range.
   */
  _sensRead(o) {
    if (o === 0x0c || o === 0x30) return this.adc.read(o);
    return this.sensRegs[o >>> 2] >>> 0;
  }

  /** Pin a 12-bit level on an ADC pad, e.g. a microphone's DC offset. */
  setAdcSample(gpio, value) {
    return this.adc.setSample(gpio, value);
  }

  /** Play a waveform on an ADC pad: fn(microseconds) -> 12-bit level. */
  setAdcWave(gpio, fn) {
    return this.adc.setWave(gpio, fn);
  }

  _sensWrite(o, v) {
    v >>>= 0;
    const i = o >>> 2;
    this.sensRegs[i] = v;
    if (o === 0x0c || o === 0x30) {
      // SAR_MEASn_CTRL2: a software one-shot conversion (started by the driver
      // through this register) hands back the level on the selected pad.
      this.adc.write(o, v);
      this.sensRegs[i] = this.adc.read(o);
    }
    if (o === 0x50 && (v & (1 << 22))) {
      // SENS_SAR_TSENS_CTRL: bit 22 tsens_power_up, bit 23 power_up_force,
      // bit 24 tsens_dump_out start a conversion; bit 8 tsens_ready says the
      // 8-bit tsens_out code is valid.  The PHY reads the die temperature
      // while it builds its calibration table and spins at 0x420709c2 until
      // tsens_ready; here the sensor is instant and reports a mid-range code
      // (0x68, i.e. room temperature on this chip's curve).
      this.sensRegs[i] = (((v | (1 << 8)) & ~0xff) | 0x68) >>> 0;
    }
  }

  _mmioRead(addr) {
    const blk = this.mmio.get(addr >>> 12);
    if (!blk) {
      // Unmodelled block: behave like a bank of plain 32-bit config registers
      // (writes read back).  Status-only registers read 0 until modelled.
      return this.plainRegs[(addr - 0x60000000) >>> 2] >>> 0;
    }
    return blk.read(addr & 0xfff) >>> 0;
  }

  _mmioWrite(addr, v, mask) {
    const blk = this.mmio.get(addr >>> 12);
    if (!blk) {
      const i = (addr - 0x60000000) >>> 2;
      if (i >= 0 && i < this.plainRegs.length) {
        if (mask === 0xffffffff) {
          this.plainRegs[i] = v >>> 0;
        } else {
          // partial (byte/16-bit) write: merge the addressed lanes
          this.plainRegs[i] = ((this.plainRegs[i] & ~mask) | (v & mask)) >>> 0;
        }
      }
      return;
    }
    this.stats.mmioWrites++;
    blk.write(addr & 0xfff, v >>> 0, mask);
  }

  // =====================  UART0  ======================================
  _uartRead(ch, o) {
    const r = this.uartRegs;
    switch (o) {
      case 0x00: { // FIFO
        const b = this.uart.rxQueue.shift();
        return b === undefined ? 0 : b;
      }
      case 0x1c: { // STATUS: TXFIFO empty, RXFIFO count
        return (0 << 16) | (this.uart.rxQueue.length & 0xff);
      }
      default:
        return r[o >>> 2] >>> 0;
    }
  }

  _uartWrite(ch, o, v) {
    const r = this.uartRegs;
    if (ch !== 0) { r[o >>> 2] = v >>> 0; return; }
    switch (o) {
      case 0x00:
        this.uartTx(v & 0xff);
        return;
      case 0x10: // INT_CLR
        return;
      default:
        r[o >>> 2] = v >>> 0;
    }
  }

  uartTx(byte) {
    this.uart.bytes.push(byte);
    if (this.uart.bytes.length > 256 * 1024) this.uart.bytes.splice(0, 64 * 1024);
    if (this.uart.onByte) this.uart.onByte(byte);
    if (byte === 0x0a) {
      const line = new TextDecoder().decode(new Uint8Array(this.uart.bytes)).replace(/\r/g, '');
      const last = line.split('\n').slice(-2, -1)[0] || '';
      this.uart.lines.push(last);
      if (this.uart.lines.length > 500) this.uart.lines.shift();
      if (this.uart.onLine) this.uart.onLine(last);
    }
  }

  uartText() {
    return new TextDecoder().decode(new Uint8Array(this.uart.bytes));
  }

  // =====================  GPIO  =======================================
  _gpioRead(o) {
    switch (o) {
      case 0x04: return this.gpio.out >>> 0;
      case 0x10: return this.gpio.out1 >>> 0;
      case 0x20: return this.gpio.enable >>> 0;
      case 0x2c: return this.gpio.enable1 >>> 0;
      case 0x3c: return (this.gpio.out | (~this.gpio.enable & this.gpio.in)) >>> 0;
      case 0x40: return this.gpio.in1 >>> 0;
      default: return 0;
    }
  }

  _gpioWrite(o, v) {
    const g = this.gpio;
    switch (o) {
      case 0x04: g.out = v >>> 0; break;
      case 0x08: g.out |= v >>> 0; break;
      case 0x0c: g.out &= ~v; break;
      case 0x10: g.out1 = v >>> 0; break;
      case 0x14: g.out1 |= v >>> 0; break;
      case 0x18: g.out1 &= ~v; break;
      case 0x20: g.enable = v >>> 0; break;
      case 0x24: g.enable |= v >>> 0; break;
      case 0x28: g.enable &= ~v; break;
      case 0x2c: g.enable1 = v >>> 0; break;
      case 0x30: g.enable1 |= v >>> 0; break;
      case 0x34: g.enable1 &= ~v; break;
      case 0x38: break; // strap
      default:
        if (o >= 0x530 && o < 0x5b0) g.func.set((o - 0x530) >> 2, v >>> 0);
    }
    this._applyGpio();
  }

  gpioLevel(pin) {
    if (pin < 0) return 0;
    if (pin < 32) return ((this.gpio.out >>> pin) & 1);
    return ((this.gpio.out1 >>> (pin - 32)) & 1);
  }

  /**
   * Drive a pin from outside and let it go again after `ms` of emulated time.
   *
   * A press of the encoder switch has to be long enough for the firmware to see
   * it, and the firmware measures with the chip's clock: button_poll() debounces
   * for 30 ms and calls a press of 800 ms a long one.  The emulated core runs
   * many times faster than real time, so a wall-clock timer of 90 ms is a
   * fraction of an emulated millisecond and the switch looks untouched.  The
   * release is therefore scheduled in clock cycles, which is the clock the
   * firmware itself reads.
   */
  pulseGpioInput(pin, value, ms) {
    this.setGpioInput(pin, value);
    if (!(ms > 0) || pin < 0) return;
    const at = this.clockCycles + Math.round(ms * 1000 * this.cpuFreqMHz());
    this.inputPulses.push({ pin, value: value ? 0 : 1, at });
  }

  /** Release the pulses whose emulated time is up. */
  _applyInputPulses() {
    const q = this.inputPulses;
    if (q.length === 0) return;
    const now = this.clockCycles;
    let keep = 0;
    for (let i = 0; i < q.length; i++) {
      const p = q[i];
      if (p.at <= now) this.setGpioInput(p.pin, p.value);
      else q[keep++] = p;
    }
    q.length = keep;
  }

  setGpioInput(pin, val) {
    if (pin < 0) return;
    if (pin < 32) {
      this.gpio.in = val ? (this.gpio.in | (1 << pin)) : (this.gpio.in & ~(1 << pin));
    } else {
      const b = pin - 32;
      this.gpio.in1 = val ? (this.gpio.in1 | (1 << b)) : (this.gpio.in1 & ~(1 << b));
    }
    // Anything routed from this pin through the GPIO matrix sees the level
    // change: the PCNT channels are what the firmware's encoder depends on.
    const level = val ? 1 : 0;
    for (let sig = 0; sig < this.gpioMatrixIn.length; sig++) {
      if (this.gpioMatrixIn[sig] !== pin) continue;
      this.pcnt.signalChanged(sig, this.gpioMatrixInv[sig] ? (level ^ 1) : level);
    }
  }

  /** Level a pin is driven to from outside (the board's pull-ups/inputs). */
  gpioInputLevel(pin) {
    if (pin < 0) return 0;
    if (pin < 32) return (this.gpio.in >>> pin) & 1;
    return (this.gpio.in1 >>> (pin - 32)) & 1;
  }

  /** GPIO-matrix input routing (`gpio_matrix_in`), what the PCNT sees. */
  _gpioMatrixIn(gpio, signal, invert) {
    if (signal < 0 || signal >= this.gpioMatrixIn.length) return;
    this.gpioMatrixIn[signal] = gpio;
    this.gpioMatrixInv[signal] = invert ? 1 : 0;
    const raw = this.gpioInputLevel(gpio);
    this.pcnt.signalLevel[signal] = raw;
    this.pcnt.signalHigh[signal] = raw;
  }

  _applyGpio() {
    const dc = this.pinmap.get('lcd.dc');
    const cs = this.pinmap.get('lcd.cs');
    if (dc !== undefined) this.st7789.setDC(this.gpioLevel(dc));
    if (cs !== undefined) this.st7789.setCS(this.gpioLevel(cs));
    // parallel (i80) panels: feed the 8080 bus model as the pins move
    const lcdBus = this.pinmap.map.lcd && this.pinmap.map.lcd.bus;
    if (lcdBus === 'i80' && this.lcdCam) {
      const w = this.pinmap.get('lcd.wr');
      if (w !== undefined) this.lcdCam.setPin(w, this.gpioLevel(w));
      const r = this.pinmap.get('lcd.rd');
      if (r !== undefined) this.lcdCam.setPin(r, this.gpioLevel(r));
      for (const [key, pin] of Object.entries(this.pinmap.map.lcd)) {
        if (typeof pin !== 'number' || pin < 0) continue;
        if (['wr', 'rd', 'dc', 'cs'].includes(key)) continue;
        if (key === 'bl' || key === 'rst' || key === 'sclk' || key === 'mosi') continue;
        if (/^d[0-7]$/.test(key)) this.lcdCam.setPin(pin, this.gpioLevel(pin));
      }
    }
  }

  // =====================  SPI (ST7789)  ===============================
  _spiWrite(o, v) {
    v >>>= 0;
    const regs = this.spiRegs;
    if (o === 0x00 && (v & (1 << 24))) { // SPI_CMD.USR
      this._spiTransaction();
      regs[0] = 0;
      return;
    }
    if (o === 0x0c) { regs[o >>> 2] = v; return; } // clock
    if (o === 0x80 && (v & 0x80000000)) { regs[o >>> 2] = 0; return; } // USB/JTAG? ignore
    regs[o >>> 2] = v;
  }

  /**
   * SPI_MEM_CMD (0x60002000+0x00 / 0x60003000+0x00): the flash FSM's request
   * bits, each cleared by hardware once its operation has finished.
   *
   * This is why the driver never issues a USR transaction for the write
   * enable or for a sector erase: `spimem_flash_ll_set_write_protect(false)`
   * is `cmd.flash_wren = 1` and `spimem_flash_ll_erase_sector()` is
   * `dev->addr = sector; cmd.flash_se = 1` (hal/esp32s3/include/hal/
   * spimem_flash_ll.h).  Those bits make the controller send 0x06 / 0x20 on
   * its own, so an emulator that only looks at bit 18 (USR) sees an idle
   * engine and a flash chip that never gets erased — and the driver's
   * RDSR1 poll loop then reports ESP_ERR_TIMEOUT.
   *
   * Layout (soc/esp32s3/register/soc/spi_mem_struct.h):
   *   17 flash_pe  18 usr  19-21 hpm/res/dp  22 flash_ce  23 flash_be
   *   24 flash_se  25 flash_pp  26 flash_wrsr  27 flash_rdsr  28 flash_rdid
   *   29 flash_wrdi  30 flash_wren  31 flash_read
   */
  _spiFlashCmdRegister(v) {
    const regs = this.spiFlashRegs;
    const addr = regs[0x04 >>> 2] >>> 0;
    if (v & (1 << 18)) this._spiFlashCommand();
    if (v & (1 << 30)) this.flashWel = 1;              // WREN (0x06)
    if (v & (1 << 29)) this.flashWel = 0;              // WRDI (0x04)
    if (v & (1 << 24)) this._spiFlashErase(addr, 0x1000);       // SE (0x20)
    if (v & (1 << 23)) this._spiFlashErase(addr, 0x10000);      // BE (0xD8)
    if (v & (1 << 22)) this._spiFlashErase(0, this.flash.length); // CE (0xC7)
    if (v & (1 << 25)) this._spiFlashProgramPage();      // PP (0x02)
    if (v & (1 << 28)) {                                 // RDID (0x9F) -> RD_STATUS
      this._setFlashStatusReg(0x1840ef);                 // W25Q128: EF 40 18
    }
    if (v & (1 << 27)) this._setFlashStatusReg(this._flashStatus()); // RDSR1 (0x05)
    if (v & (1 << 26)) this.flashWel = 0;                // WRSR handled in the usr path
    // Every request bit self-clears when the FSM returns to idle; the
    // driver's spimem_flash_ll_cmd_is_done() reads cmd.val == 0.
    this.spiFlashRegs[0] = 0;
  }

  _setFlashStatusReg(status) {
    const i = 0x2c >>> 2;
    this.spiFlashRegs[i] = ((this.spiFlashRegs[i] & 0xffff0000) | (status & 0xffff)) >>> 0;
  }

  /**
   * Status register 1 as the chip reports it: bit0 WIP (always 0 here, the
   * model finishes an erase/program in the write that starts it), bit1 WEL.
   * The rest of SR1 and all of SR2 come from the last WRSR (0x01/0x31), so
   * the QE bit the driver sets for QIO mode reads back and verifies.
   */
  _flashStatus() {
    return ((this.flashSr[0] & ~0x03) | (this.flashWel ? 0x02 : 0)) & 0xff;
  }

  /** Erase `size` bytes of the virtual flash, the sector/block holding addr. */
  _spiFlashErase(addr, size) {
    const flash = this.flash;
    const from = (addr >>> 0) & ~(size - 1);
    if (from < flash.length) flash.fill(0xff, from, Math.min(from + size, flash.length));
    this.flushCode(); // the IROM window may show these bytes
    this.flashWel = 0; // the chip clears WEL when the erase completes
    this.flashOps = (this.flashOps || 0) + 1;
    this.lastFlashErase = { addr: from, size };
  }

  /**
   * Page program (0x02).  SPI_MEM_ADDR carries the flash address in bits
   * 23:0 and the byte count in bits 31:24 — spi_flash_hal_program_page()
   * stores `(address & 0xFFFFFF) | (length << 24)` there, because the PP
   * command has no separate length register.  NOR flash can only clear
   * bits, so the bytes are ANDed into the array.
   */
  _spiFlashProgramPage() {
    const regs = this.spiFlashRegs;
    const raw = regs[0x04 >>> 2] >>> 0;
    const addr = raw & 0xffffff;
    const bytes = Math.min(256, (raw >>> 24) & 0xff);
    const buf = this._flashDataBuf();
    for (let i = 0; i < bytes; i++) {
      const p = (addr + i) & (this.flash.length - 1);
      this.flash[p] = this.flash[p] & (buf[i] ?? 0xff);
    }
    this.flushCode();
    this.flashWel = 0;
    this.flashOps = (this.flashOps || 0) + 1;
    this.lastFlashProgram = { addr, bytes };
  }

  /** The 16-word data buffer SPI_MEM_W0..W15 as bytes, little-endian words. */
  _flashDataBuf() {
    const regs = this.spiFlashRegs;
    const out = new Uint8Array(64);
    for (let w = 0; w < 16; w++) {
      const v = regs[(0x58 >>> 2) + w] >>> 0;
      out[w * 4] = v & 0xff;
      out[w * 4 + 1] = (v >>> 8) & 0xff;
      out[w * 4 + 2] = (v >>> 16) & 0xff;
      out[w * 4 + 3] = (v >>> 24) & 0xff;
    }
    return out;
  }

  /**
   * Execute one SPI_MEM user command against the virtual flash.
   *
   * Registers used (ESP32-S3 SPI_MEM layout):
   *   0x04 ADDR       flash byte address (for PP: length in bits 31:24)
   *   0x18 USER       phase enables; bit27 usr_mosi, bit28 usr_miso
   *   0x20 USER2      bits 7:0 = command value (the part that matters here)
   *   0x24 MOSI_DLEN  transmit length in bits minus one (bits 9:0)
   *   0x28 MISO_DLEN  receive length in bits minus one (bits 9:0)
   *   0x58 W0..W15    data buffer, little-endian words: the first byte is in
   *                   bits 7:0, exactly where spimem_flash_ll_get_buffer_data()
   *                   expects it (that function memcpy()s data_buf)
   *
   * Only the commands a loader or esp_flash uses are recognised: JEDEC ID
   * (0x9F), SFDP (0x5A), RDID (0x4B unique id), the plain read commands, the
   * status register reads/writes and program/erase.  Anything else is
   * acknowledged and leaves the receive registers untouched (the flash
   * ignores it).
   */
  _spiFlashCommand() {
    const regs = this.spiFlashRegs;
    const cmd = regs[0x20 >>> 2] & 0xff;
    const addr = regs[0x04 >>> 2] >>> 0;
    const misoBits = (regs[0x28 >>> 2] & 0x3ff) + 1;
    const bytes = Math.min(64, Math.floor(misoBits / 8));
    // WREN/WRDI/RSTEN/EQIO-style commands have no MISO phase at all: accept
    // them (and remember the write-enable latch) instead of returning early.
    if (cmd === 0x06 || cmd === 0x04 || cmd === 0x66 || cmd === 0x99) {
      this.flashWel = cmd === 0x06 || cmd === 0x04 ? 1 : 0;
      this.flashWriteEnable = this.flashWel === 1;
      this.lastSpiFlash = { cmd, addr, bytes: 0, data: [] };
      return;
    }
    // Write-status-register commands are MOSI-only phases: WRSR (0x01) takes
    // one or two bytes (SR1, SR2 — the S3 sets ctrl.wrsr_2b for 16-bit) and
    // WRSR2 (0x31) one.  The driver writes the QE bit this way in QIO mode
    // and then reads it back to verify, so the bytes have to stick.
    if (cmd === 0x01 || cmd === 0x31) {
      const buf = this._flashDataBuf();
      const mosiBits = regs[0x24 >>> 2] & 0x3ff;
      const n = Math.min(2, Math.ceil((mosiBits + 1) / 8));
      if (cmd === 0x01) {
        this.flashSr[0] = buf[0] & ~0x01;            // WIP is model-owned
        if (n > 1) this.flashSr[1] = buf[1];
      } else {
        this.flashSr[1] = buf[0];
      }
      this.flashWel = 0;
      this.lastSpiFlash = { cmd, addr, bytes: 0, data: [] };
      return;
    }
    // Program/erase can also arrive as an ordinary user transaction (the
    // driver's common_command path): 0x02 page program, 0x20 sector erase,
    // 0xD8 block erase, 0xC7 chip erase, all with a 24-bit address and, for a
    // program, the data in the MOSI phase of the same transaction.
    const mosiBytes = (regs[0x18 >>> 2] & (1 << 27))
      ? Math.min(64, Math.ceil(((regs[0x24 >>> 2] & 0x3ff) + 1) / 8)) : 0;
    if (cmd === 0x02 && mosiBytes) {
      const buf = this._flashDataBuf();
      for (let i = 0; i < mosiBytes; i++) {
        const p = (addr + i) & (this.flash.length - 1);
        this.flash[p] = this.flash[p] & buf[i];
      }
      this.flushCode();
      this.flashWel = 0;
      this.flashOps = (this.flashOps || 0) + 1;
      this.lastFlashProgram = { addr, bytes: mosiBytes };
      this.lastSpiFlash = { cmd, addr, bytes: 0, data: [] };
      return;
    }
    if (cmd === 0x20 || cmd === 0xd8 || cmd === 0xc7) {
      this._spiFlashErase(addr, cmd === 0x20 ? 0x1000 : cmd === 0xd8 ? 0x10000 : this.flash.length);
      this.lastSpiFlash = { cmd, addr, bytes: 0, data: [] };
      return;
    }
    if (!bytes) { this.lastSpiFlash = { cmd, addr, bytes: 0, data: [] }; return; }
    const data = new Uint8Array(bytes);
    if (cmd === 0x9f) {
      // Winbond W25Q128: manufacturer 0xEF, type 0x40, capacity 0x18 (16 MB).
      data.set([0xef, 0x40, 0x18].slice(0, bytes));
    } else if (cmd === 0x05) {
      // RDSR1: WIP clear, WEL follows the write-enable latch.
      data.fill(0x00);
      data[0] = this._flashStatus();
    } else if (cmd === 0x35) {
      // RDSR2: the driver reads bit1 (QE) here to see quad mode.
      data.fill(0x00);
      data[0] = this.flashSr[1] & 0xff;
    } else if (cmd === 0x15) {
      // RDSR3: no suspend/ECC state.
      data.fill(0x00);
    } else if (cmd === 0x5a) {
      // SFDP: answer with a small but well-formed table so esp_flash's size
      // probe (JEDEC 1S-1S-1S basic flash parameter header) terminates.
      const sfdp = this._sfdpTable();
      for (let i = 0; i < bytes; i++) data[i] = sfdp[(addr + i) % sfdp.length];
    } else if (cmd === 0x03 || cmd === 0x0b || cmd === 0x3b || cmd === 0x6b
      || cmd === 0xeb || cmd === 0xbb || cmd === 0xe7 || cmd === 0x4b) {
      for (let i = 0; i < bytes; i++) data[i] = this.flash[(addr + i) & (this.flash.length - 1)];
    } else {
      return;
    }
    this.lastSpiFlash = { cmd, addr, bytes, data: Array.from(data) };
    // SPI_MEM_W0..W15 hold the received bytes as little-endian words: the
    // first byte shifted in lands in bits 7:0 of W0, which is exactly what
    // spimem_flash_ll_get_buffer_data()'s memcpy() of data_buf assumes.  (A
    // byte written into bits 31:24 instead makes RDSR1 answer 0xFF for a
    // ready chip and the driver polls until ESP_ERR_TIMEOUT.)
    for (let w = 0; w < Math.ceil(bytes / 4) && w < 16; w++) {
      let v = 0;
      for (let k = 0; k < 4; k++) {
        // Bytes beyond the phased-in length are not shifted out of the flash;
        // the driver masks them, and 0xFF matches an erased line.
        const b = data[w * 4 + k] ?? 0xff;
        v = (v | (b << (8 * k))) >>> 0;
      }
      regs[(0x58 >>> 2) + w] = v >>> 0;
    }
  }

  /**
   * Minimal SFDP (JESD216) table for the modelled W25Q128.
   *
   * esp_flash reads the 8-byte header first ("SFDP", minor, major, nph) and
   * then the first parameter header (id 0xFF00, 16 bytes of basic flash
   * parameters).  The density field is what `spi_flash_chip_generic` derives
   * the chip size from when it cannot use the JEDEC ID table.
   */
  _sfdpTable() {
    if (this._sfdp) return this._sfdp;
    const t = new Uint8Array(256);
    t.set([0x53, 0x46, 0x44, 0x50, 0x06, 0x01, 0x01, 0xff], 0); // "SFDP" v1.6, 1 header
    t.set([0x00, 0xff, 0x08, 0x01, 0x00, 0x01, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], 8);
    // BFPT[0] (offset 0x80): erase sizes; the 32-bit memory density field at
    // 0x84 is the chip size **in bits**, little-endian: 16 MB = 128 Mbit =
    // 0x08000000.  With the wrong value esp_flash falls back to 64 MB and warns
    // about accessing beyond the modelled 16 MB.
    t[0x80] = 0xff;
    t[0x81] = 0xff;
    t[0x82] = 0xff;
    t[0x83] = 0xff;
    t[0x84] = 0x00; // density = 0x08000000 bits (16 MB)
    t[0x85] = 0x00;
    t[0x86] = 0x00;
    t[0x87] = 0x08;
    this._sfdp = t;
    return t;
  }

  _spiTransaction() {
    const regs = this.spiRegs;
    const msDlen = regs[0x1c >>> 2] & 0x3ffff;   // SPI_MS_DATA_BITLEN (bit_num - 1)
    const mosiDlen = regs[0x24 >>> 2] & 0x1ff;
    let bits = msDlen ? msDlen + 1 : (mosiDlen ? mosiDlen + 1 : 8);
    const bytes = Math.min(64, Math.ceil(bits / 8));
    const user = regs[0x10 >>> 2];
    const mosi = (user & (1 << 27)) !== 0 || true; // assume MOSI unless explicitly disabled
    const buf = [];
    for (let i = 0; i < bytes; i++) {
      const w = regs[(0x98 >>> 2) + (i >> 2)] >>> 0;
      const b = (w >>> (24 - 8 * (i & 3))) & 0xff;
      buf.push(b);
    }
    this.spiLog.push({ bytes: buf.slice(), dc: this.st7789.dc });
    if (this.spiLog.length > 200) this.spiLog.shift();
    if (!mosi) return;
    for (const b of buf) this.st7789.writeByte(b);
    this.st7789.endTransaction();
  }

  // =====================  I2C0 (SI4732)  ==============================
  //
  // Two drivers use this block in this project's history: the legacy `i2c`
  // driver (a command list written in one go, polled) and the IDF v5.5
  // `i2c_master` driver the 1.2.33 firmware links.  The latter programs **one**
  // command, sets CTR.TRANS_START, and waits for an interrupt — so the model
  // has to look like the hardware in the parts it reads:
  //
  //   SR (0x08)      bus_busy always 0 (a transfer finishes inside the write),
  //                  rxfifo_cnt [13:8], txfifo_cnt [23:18]
  //   FIFO_CONF(0x18) tx/rx fifo reset bits are accepted; the FIFOs are arrays
  //   DATA (0x1c)    fifo_wdata / fifo_rdata: one byte per access
  //   INT_RAW (0x20) END_DETECT 3, ARBITRATION_LOST 5, ACK_ERR 6,
  //                  TRANS_COMPLETE 7, TIME_OUT 8, TRANS_START 9, NACK 10
  //   INT_CLR (0x24) write-1-to-clear; INT_ENA (0x28); INT_STATUS = RAW & ENA
  //   CTR (0x04)     bit 5 TRANS_START (self-clearing) starts the transfer
  //   COMD0.. (0x58) byte_num [7:0], ack_check/exp, op_code [13:11]
  //                  (0 restart, 1 write, 2 stop, 3 read, 4 end)
  //
  // A completed transfer raises TRANS_COMPLETE (and NACK when no device
  // answered) through the interrupt matrix, which is what makes
  // i2c_master_probe() and everything after it return instead of timing out.
  _i2cReadReg(o) {
    switch (o) {
      case 0x08: { // SR
        const rx = this.i2c.rx.length;
        return ((rx & 0x3f) << 8) >>> 0;
      }
      case 0x14: return 0;                       // STATUS: no stretch/state
      case 0x1c: // DATA
        return this.i2c.rx.length ? this.i2c.rx.shift() : 0xff;
      case 0x20: return this.i2c.intrRaw >>> 0;
      case 0x24: return 0;                       // INT_CLR is write-only
      case 0x28: return this.i2c.intrEna >>> 0;
      case 0x2c: return (this.i2c.intrRaw & this.i2c.intrEna) >>> 0;
      case 0x04: return this.i2cRegs[0x04 >>> 2] & ~(1 << 5); // TRANS_START self-clears
      default: return this.i2cRegs[o >>> 2] >>> 0;
    }
  }

  _i2cWriteReg(o, v) {
    v >>>= 0;
    const regs = this.i2cRegs;
    switch (o) {
      case 0x1c: // DATA: one TX byte into the FIFO
        this.i2c.tx.push(v & 0xff);
        return;
      case 0x10: // SLAVE_ADDR: also selects the legacy transfer style for good
        regs[0x10 >>> 2] = v;
        this.i2cAddr7 = (v >> 1) & 0x7f;
        this.i2c.legacyMode = true;
        return;
      case 0x18: // FIFO_CONF: honour the TX/RX FIFO reset bits
        if (v & (1 << 13)) this.i2c.rx.length = 0;
        if (v & (1 << 10)) this.i2c.tx.length = 0;
        regs[0x18 >>> 2] = v & ~((1 << 13) | (1 << 10));
        return;
      case 0x20: return;                          // INT_RAW is status
      case 0x24: // INT_CLR: write 1 to clear the raw bits
        this.i2c.intrRaw &= ~v;
        this._i2cRefreshIntr();
        return;
      case 0x28: // INT_ENA
        this.i2c.intrEna = v;
        this._i2cRefreshIntr();
        return;
      case 0x04: // CTR
        regs[0x04 >>> 2] = v;
        if (v & (1 << 5)) {
          regs[0x04 >>> 2] &= ~(1 << 5);
          this._i2cExecute();
        }
        return;
      default:
        regs[o >>> 2] = v;
        if (o >= 0x58 && o < 0x98) this.i2c.cmdCount = Math.max(this.i2c.cmdCount, ((o - 0x58) >>> 2) + 1);
    }
  }

  /** Drive the block's interrupt line from INT_STATUS (level, like the chip). */
  _i2cRefreshIntr() {
    const level = (this.i2c.intrRaw & this.i2c.intrEna) !== 0;
    // ETS_I2C_EXT0_INTR_SOURCE = 42 (soc/interrupts.h, ESP32-S3)
    this._setLevelSource(42, level);
  }

  i2cTarget() {
    // accept both 0x11 and 0x63 (address-strapping variants of the SI4732)
    const a = this.i2cAddr7;
    if (a === this.si4732.addr7 || a === 0x11 || a === 0x63) return this.si4732;
    return null;
  }

  /**
   * Run the command(s) the driver programmed, against the virtual SI4732.
   * One write to CTR.TRANS_START = one transfer = one TRANS_COMPLETE.
   */
  _i2cExecute() {
    const regs = this.i2cRegs;
    const n = Math.max(1, Math.min(16, this.i2c.cmdCount));
    this.i2c.cmdCount = 0;
    this.i2c.transfers = (this.i2c.transfers || 0) + 1;
    // Two protocols share this block: the legacy driver programs SLAVE_ADDR and
    // writes only data, while `i2c_master` writes the address byte itself.  A
    // programmed SLAVE_ADDR therefore means "legacy transfer, no address phase".
    const legacy = !!this.i2c.legacyMode;
    let dev = legacy ? this.i2cTarget() : null;
    let reading = false;
    let expectAddress = false;   // a RESTART puts the next WRITE byte in the address phase
    let nack = false;
    let started = false;

    for (let i = 0; i < n; i++) {
      const cmd = regs[(0x58 >>> 2) + i] >>> 0;
      const op = (cmd >>> 11) & 7;
      // The legacy driver leaves byte_num 0 on a one-byte write (the early
      // sample firmware does exactly this); treat it as one byte when the TX
      // FIFO holds data.
      const count = (cmd & 0xff) || (this.i2c.tx.length ? 1 : 0);
      if (op === 4) break;                    // END
      if (op === 6 || op === 0) {             // RESTART
        // The slave address is the first byte the driver writes after a
        // RESTART (`I2C_ADDRESS_TRANS_WRITE/READ(addr)` in its command list,
        // byte_num counts it).  bit0 says read (1) or write (0).
        if (legacy) {
          if (!dev) nack = true;
          else if (!started) { started = true; dev.start(true); }
          else { reading = true; dev.prepareRead(); }   // repeated start: read phase
          continue;
        }
        expectAddress = true;
        reading = false;
        continue;
      }
      if (op === 2) {                         // STOP
        if (dev) dev.stop();
        expectAddress = false;
        continue;
      }
      if (op === 1) {                         // WRITE count bytes from the TX FIFO
        for (let k = 0; k < count; k++) {
          const b = this.i2c.tx.length ? this.i2c.tx.shift() : 0xff;
          if (expectAddress) {
            expectAddress = false;
            this.i2cAddr7 = (b >> 1) & 0x7f;
            const target = this.i2cTarget();
            if (!target) {
              nack = true;
              dev = null;
              continue;
            }
            dev = target;
            reading = (b & 1) === 1;
            if (reading) dev.prepareRead(); else dev.start(true);
            continue;
          }
          if (dev) dev.writeByte(b);
        }
        continue;
      }
      if (op === 3) {                         // READ count bytes into the RX FIFO
        if (dev) {
          if (!reading) { reading = true; dev.prepareRead(); }
          for (let k = 0; k < count; k++) this.i2c.rx.push(dev.readByte());
        } else {
          for (let k = 0; k < count; k++) this.i2c.rx.push(0xff);
        }
        continue;
      }
    }
    this.i2c.tx.length = 0;

    let raw = 1 << 7;                          // TRANS_COMPLETE
    if (nack) {
      raw |= 1 << 10;                          // NACK
      this.i2c.nacks = (this.i2c.nacks || 0) + 1;
      this.events.push({ t: Date.now(), type: 'i2c', text: `no ACK from 0x${this.i2cAddr7.toString(16)}` });
    }
    this.i2c.intrRaw |= raw;
    this._i2cRefreshIntr();
  }

  // =====================  virtual wireless control block  =============
  _wirelessRead(o) {
    // 0x00 status: [7:0] wifi state, [15:8] ble state
    const wifi = this.wifi.enabled ? (this.wifi.ssid ? 2 : 1) : 0;
    const ble = this.ble.enabled ? (this.ble.advertising ? 2 : 1) : 0;
    if (o === 0x00) return (wifi | (ble << 8)) >>> 0;
    if (o === 0x04) return this.wifi.channel;
    return 0;
  }

  _wirelessWrite(o, v) {
    // 0x00: 1 = enable, 0 = disable (bit31 selects BLE)
    if (o === 0x00) {
      if (v & 0x80000000) this.ble.setAdvertising((v & 1) === 1);
      else this.wifi.setEnabled((v & 1) === 1);
    }
  }

  // =====================  cache controller (EXTMEM)  =================
  _extmemRead(o) {
    if (o === 0x130) return 0x001001; // ICACHE_STATE=1, DCACHE_STATE=1 (idle)
    return this.extmemRegs[o >>> 2] >>> 0;
  }

  _extmemWrite(o, v) {
    // Cache invalidate/writeback/sync registers self-clear once the operation
    // finishes; the emulated cache has no stale lines, so acknowledge at once.
    this.extmemRegs[o >>> 2] = v >>> 0;
  }

  // =====================  SYSTEM (clock / reset control)  =============
  _sysregRead(o) {
    if (o === 0x000) return this.core1Ctrl >>> 0;
    return this.sysregs[o >>> 2] >>> 0;
  }

  _sysregWrite(o, v) {
    v >>>= 0;
    this.sysregs[o >>> 2] = v;
    if (o === 0x000) {
      // SYSTEM_CORE_1_CONTROL_0: bit0 RUNSTALL, bit1 CLKGATE_EN, bit2 RESETING.
      // The kernel of the release is the 1->0 edge of RESETING with the core
      // clock on: that is the moment CPU1 starts fetching at its boot address.
      const prev = this.core1Ctrl >>> 0;
      this.core1Ctrl = v;
      const started = ((prev & 0x4) !== 0) && ((v & 0x4) === 0) && (v & 0x2) !== 0;
      if (started && !this.cpu1Started && this.appcpuBootAddr) {
        this.startCpu1(this.appcpuBootAddr);
      }
      return;
    }
    if (o >= 0x030 && o <= 0x03c && (o & 3) === 0) {
      // SYSTEM_CPU_INTR_FROM_CPU_0..3 (0x600C0030..3C): the cross-core IPI
      // mailboxes, one register per *target core*.
      //
      //   crosscore_int_ll_trigger_interrupt(core_id):
      //       WRITE_PERI_REG(SYSTEM_CPU_INTR_FROM_CPU_<core_id>, 1)
      //   crosscore_int_ll_clear_interrupt(core_id):
      //       WRITE_PERI_REG(SYSTEM_CPU_INTR_FROM_CPU_<core_id>, 0)
      //
      // so register n belongs to core n: it raises the interrupt *on that core
      // only*, and that core clears it by writing 0 back to the same register
      // (see components/esp_system/crosscore_int.c: esp_crosscore_isr() first
      // calls crosscore_int_ll_clear_interrupt(esp_cpu_get_core_id())).
      //
      // Stage 7 modelled this as one matrix source per register asserted on
      // *both* cores.  With FreeRTOS SMP that deadlocks the scheduler: a core
      // that pokes the other one raises the level in its own matrix too, its
      // ISR then clears the register of its own core id (a different source),
      // and the line never deasserts.  Interrupt 6 stayed pending forever and
      // `prvSelectHighestPriorityTaskSMP()` never handed the CPU to a task it
      // had just made ready.
      const core = (o - 0x030) >> 2;
      // The mailbox registers are one per source (SYSTEM_CPU_INTR_FROM_CPU_n
      // raises matrix source FROM_CPU_INTRn); both cores' matrices may map it,
      // and each core masks it through its own INTENABLE.
      this._setLevelSource(FROM_CPU_INTR_SOURCE + core, v !== 0);
    }
  }

  /**
   * Drive one interrupt-matrix source on a single core.  Peripheral sources
   * that are visible from both cores use `_setLevelSource`; this one is for the
   * cross-core mailboxes, where the register selects the receiving core.
   */  _reapplySource(core, src) {
    const idx = src + core * 0x200;
    if (!this.intrProg[idx]) return;
    const n = this.intrRegs[idx] & 0x1f;
    if (n >= 32) return;
    const asserted = (this.coreSrcLevel.get(core * 128 + src) || 0) === 1
      || (this.levelSrc[src] || 0) === 1;
    const bit = (1 << n) >>> 0;
    if (asserted) this.pending[core] = (this.pending[core] | bit) >>> 0;
    else this.pending[core] = (this.pending[core] & ~bit) >>> 0;
  }

  _raiseCoreSource(core, src, level) {
    const key = core * 128 + src;
    const now = level ? 1 : 0;
    if ((this.coreSrcLevel.get(key) || 0) === now) return;
    this.coreSrcLevel.set(key, now);
    const reg = this.intrRegs[src + core * 0x200] >>> 0;
    const n = reg & 0x1f;
    if (((this.intrProg[src + core * 0x200] || 0) === 0) || n >= 32) return;
    const bit = (1 << n) >>> 0;
    if (now) this.pending[core] = (this.pending[core] | bit) >>> 0;
    else this.pending[core] = (this.pending[core] & ~bit) >>> 0;
  }

  // =====================  interrupt matrix  ===========================
  _intrRead(o) {
    return this.intrRegs[o >>> 2] >>> 0;
  }

  // =====================  SYSTIMER  =====================================
  // Register map (SOC_SYSTIMER, ESP32-S3 TRM / systimer_struct.h):
  //   0x00 CONF, 0x04/0x08 UNITn_OP, 0x0C..0x18 UNITn_LOAD, 0x1C..0x30 TARGETn,
  //   0x34..0x3C TARGETn_CONF, 0x40..0x4C UNITn_VALUE, 0x50..0x58 COMPn_LOAD,
  //   0x5C/0x60 UNITn_LOAD(apply), 0x64 INT_ENA, 0x68 INT_RAW, 0x6C INT_CLR, 0x70 INT_ST.
  //
  // The S3 divides the APB clock by a fixed 5, so both counters tick at 16 MHz
  // whatever the CPU runs at (SOC_SYSTIMER_FIXED_DIVIDER).  A counter is *loaded*
  // by writing UNITn_LOAD and *applied* by writing UNITn_LOAD(apply)=1; the
  // hardware then free-runs from that value.  The previous model added
  // clockCycles/5 to the load value, so a load could never move the counter back
  // -- FreeRTOS's SYSTICK (port_systick.c) zeroes the counter on core 0 and
  // expects the first tick one period later; instead the counter came back as
  // hundreds of millions of ticks, SysTickIsrHandler's catch-up loop
  // (counter / period) ran for hundreds of thousands of iterations and both
  // cores were stuck in tick handling forever.
  systimerDiv() {
    return Math.max(1, Math.round(this.cpuFreqMHz() / 16));
  }

  /** 64-bit system timer count for unit 0/1, free-running from its last load. */
  systimerCount(unit) {
    const st = this.systimer;
    const elapsed = Math.floor((this.clockCycles - st.baseCycles[unit]) / this.systimerDiv());
    return (st.load[unit] + BigInt(elapsed > 0 ? elapsed : 0)) & 0xffffffffffffn;
  }

  /** UNITn_VALUE holds the snapshot taken by UNITn_OP.UPDATE (else the live count). */
  _systimerValue(unit) {
    const st = this.systimer;
    return st.valueValid[unit] ? st.value[unit] : this.systimerCount(unit);
  }

  _systimerRead(o) {
    const st = this.systimer;
    const lo = (n) => Number(n & 0xffffffffn) >>> 0;
    const hi = (n) => Number((n >> 32n) & 0xfffffn) >>> 0;
    switch (o) {
      case 0x00: return st.confReg >>> 0; // CONF reads back (the LL does RMW on it)
      case 0x04: case 0x08: { // UNITn_OP: UPDATE is write-only, VALUE_VALID is sticky
        const u = (o - 0x04) >> 2;
        return ((st.valueValid[u] ? (1 << 29) : 0) | (st.unitOp[u] & 0x1fffffff)) >>> 0;
      }
      case 0x0c: return hi(st.load[0]);
      case 0x10: return lo(st.load[0]);
      case 0x14: return hi(st.load[1]);
      case 0x18: return lo(st.load[1]);
      case 0x1c: return hi(st.target[0]);
      case 0x20: return lo(st.target[0]);
      case 0x24: return hi(st.target[1]);
      case 0x28: return lo(st.target[1]);
      case 0x2c: return hi(st.target[2]);
      case 0x30: return lo(st.target[2]);
      case 0x34: case 0x38: case 0x3c: return st.conf[(o - 0x34) >> 2] >>> 0;
      // UNITn_VALUE is HI then LO in the register file (systimer_struct.h):
      // 0x40/0x44 = unit 0 hi/lo, 0x48/0x4c = unit 1 hi/lo.  The opposite order
      // made systimer_hal_get_counter_value() assemble {hi = counter low word,
      // lo = offset} for the next load, which teleported the counter to ~1.76e11
      // ticks and put SysTickIsrHandler's catch-up loop into millions of ticks.
      case 0x40: return hi(this._systimerValue(0));
      case 0x44: return lo(this._systimerValue(0));
      case 0x48: return hi(this._systimerValue(1));
      case 0x4c: return lo(this._systimerValue(1));
      case 0x64: return st.intEna >>> 0;
      case 0x68: return st.intRaw >>> 0;
      case 0x70: return (st.intRaw & st.intEna) >>> 0;
      default: return st.misc ? st.misc[o >>> 2] >>> 0 : 0;
    }
  }

  _systimerWrite(o, v) {
    const st = this.systimer;
    v >>>= 0;
    // Any write can move a comparator's target, the counter's origin or its
    // load value, so the fast deadline table is rebuilt before it is trusted
    // again.  Writes are rare; the refresh path runs per instruction.
    this._sysNextDirty = true;
    this._irqNext = -Infinity;
    if (!st.misc) st.misc = new Uint32Array(0x1000 / 4);
    switch (o) {
      case 0x04: case 0x08: { // UNITn_OP: bit30 UPDATE = snapshot, bit29 W1C VALUE_VALID
        const u = (o - 0x04) >> 2;
        // UPDATE wins over the W1C VALUE_VALID bit: the LL sets bit 30 with a
        // read-modify-write, so the value it read back (bit 29 already set) is
        // written together with it.  Clearing valid there would make the
        // poll-for-VALUE_VALID loop in systimer_hal_get_counter_value spin
        // forever -- the snapshot itself is what makes the value valid.
        if (v & 0x40000000) {
          st.value[u] = this.systimerCount(u);
          st.valueValid[u] = true;
        } else if (v & 0x20000000) {
          st.valueValid[u] = false;
        }
        st.unitOp[u] = v & 0x1fffffff;
        break;
      }
      case 0x0c: st.load[0] = (st.load[0] & 0xffffffffn) | (BigInt(v & 0xfffff) << 32n); break;
      case 0x10: st.load[0] = (st.load[0] & 0xffffffff00000000n) | BigInt(v); break;
      case 0x14: st.load[1] = (st.load[1] & 0xffffffffn) | (BigInt(v & 0xfffff) << 32n); break;
      case 0x18: st.load[1] = (st.load[1] & 0xffffffff00000000n) | BigInt(v); break;
      case 0x1c: st.target[0] = (st.target[0] & 0xffffffffn) | (BigInt(v & 0xfffff) << 32n); break;
      case 0x20: st.target[0] = (st.target[0] & 0xffffffff00000000n) | BigInt(v); break;
      case 0x24: st.target[1] = (st.target[1] & 0xffffffffn) | (BigInt(v & 0xfffff) << 32n); break;
      case 0x28: st.target[1] = (st.target[1] & 0xffffffff00000000n) | BigInt(v); break;
      case 0x2c: st.target[2] = (st.target[2] & 0xffffffffn) | (BigInt(v & 0xfffff) << 32n); break;
      case 0x30: st.target[2] = (st.target[2] & 0xffffffff00000000n) | BigInt(v); break;
      case 0x34: case 0x38: case 0x3c: {
        const i = (o - 0x34) >> 2;
        st.conf[i] = v;
        // Changing the mode (one-shot <-> period) re-arms the comparator, which
        // is what port_systick.c relies on: it arms the alarm in one-shot mode
        // while setting the period, then selects period mode afterwards.
        if (st.confReg & (1 << (24 - i))) st.armed[i] = true;
        break;
      }
      case 0x50: case 0x54: case 0x58: { // COMPn_LOAD: apply TARGETn into REAL_TARGET and arm
        const i = (o - 0x50) >> 2;
        if (v & 1) { st.realTarget[i] = st.target[i]; st.armed[i] = true; }
        break;
      }
      case 0x5c: case 0x60: { // UNITn_LOAD: the counter takes the programmed value
        const u = (o - 0x5c) >> 2;
        if (v & 1) { st.baseCycles[u] = this.clockCycles; st.valueValid[u] = false; }
        break;
      }
      case 0x00: st.confReg = v; break; // CONF: work enables in bits 24..22, counter enables 30/29
      case 0x64: st.intEna = v; this._refreshInterrupts(); break;
      case 0x68: st.intRaw &= ~v; break; // INT_RAW is W1C
      case 0x6c: st.intRaw &= ~v; break; // INT_CLR
      default: st.misc[o >>> 2] = v;
    }
    if (o === 0x6c || o === 0x68) this._refreshInterrupts();
  }

  // =====================  interrupt controller  =========================
  /** CPU interrupt number mapped to a peripheral's matrix slot (or -1). */
  mappedIntr(regOffset) {
    // A row that the firmware has written is a real mapping even when the
    // value is 0: CPU interrupt 0 is a legitimate target, and IDF's
    // esp_intr_alloc() did hand it out on CPU1 (FROM_CPU_INTR1 -> interrupt 0).
    // Reading "0 means unmapped" kept that IPI from ever being delivered.
    const i = regOffset >>> 2;
    if (((this.intrProg[i] || 0) === 0)) return -1;
    const n = (this.intrRegs[i] >>> 0) & 0x1f;
    return n >= 32 ? -1 : n;
  }

  raisePeripheral(regOffset) {
    // The interrupt matrix has one row per core (core 1 sits 0x800 higher), so
    // a source reaches the core whose row maps it to a valid interrupt number.
    for (let core = 0; core < 2; core++) {
      const o = regOffset + core * 0x800;
      const reg = this.intrRegs[o >>> 2] >>> 0;
      const n = reg & 0x1f;
      if (reg === 0 || n >= 32) continue;
      this.pending[core] = (this.pending[core] | ((1 << n) >>> 0)) >>> 0;
    }
  }

  _refreshInterrupts() {
    // One direct read of the clock: the `clockCycles` getter adds both cores'
    // counters and is called several times per instruction from here.
    const cyc = this.cpu.cycles + (this.cpu1 ? this.cpu1.cycles : 0);
    // USB frames: the Serial/JTAG controller sees one SOF per 1 ms frame while
    // a host is attached, which is what `HWCDC::isPlugged()` reads.  Drive it
    // off the CPU clock so the cadence does not depend on how often the
    // interrupt model is refreshed.
    if (this.usbjtag) {
      const frame = Math.floor(cyc / 80000); // 1 ms at the board's 80 MHz CPU clock
      if (frame !== this._usbFrame) {
        const n = Math.min(8, frame - (this._usbFrame || 0));
        this._usbFrame = frame;
        for (let i = 0; i < n; i++) { if (!this.opts.noUsbTick) this.usbjtag.onTick(1, 1); }
      }
    }
    // SYSTIMER comparators, modeled the way the silicon works and the way
    // FreeRTOS's SYSTICK port uses them (port_systick.c, CONFIG_FREERTOS_SYSTICK_USES_SYSTIMER):
    //   * CONF bit (24-i) is the alarm's work enable (systimer_ll_enable_alarm),
    //   * COMPn_LOAD=1 copies TARGETn into REAL_TARGET and arms the comparator,
    //   * the alarm fires when the counter reaches REAL_TARGET,
    //   * in period mode REAL_TARGET advances by exactly one period per fire
    //     (the hardware does not skip ahead); one-shot comparators disarm until
    //     the next COMPn_LOAD.
    // The firmware never writes TARGET0/TARGET1 for the 1 ms SYSTICK: after the
    // counter is zeroed it arms period mode with target 0, so the first compare
    // is immediately true and the period then carries it forward -- that is
    // exactly what port_systick.c expects (it computes the tick count from the
    // counter, not from the target).
    const st = this.systimer;
    // `nextCycle[i]` is the first CPU cycle at which comparator i's counter can
    // reach REAL_TARGET.  Checking one number against the clock replaces three
    // 64-bit counter conversions per instruction; the exact comparison still
    // runs, with the same BigInt arithmetic as before, only when that cycle has
    // come.  Anything that reprograms the timer marks the table dirty, and a
    // threshold that turns out to be early just means the old comparison runs
    // -- it can never make the alarm fire later than the silicon would.
    //
    // The divider follows the CPU clock (80 MHz boot -> 240 MHz app), so a
    // change of frequency invalidates the whole table exactly like a register
    // write does.
    const div = this.systimerDiv();
    if (this._sysNextDirty || div !== this._sysNextDiv) this._recomputeSystimerDeadlines(div);
    for (let i = 0; i < 3; i++) {
      if (((st.confReg >>> (24 - i)) & 1) !== 0 && st.armed[i]) {
        if (cyc >= st.nextCycle[i]) {
          const conf = st.conf[i] >>> 0;
          const c = this.systimerCount((conf & 0x80000000) ? 1 : 0);
          if (c >= st.realTarget[i]) {
            st.intRaw |= (1 << i);
            const period = BigInt(conf & 0x03ffffff);
            if (period > 0n) {
              // Both modes move the target on by one period (the hardware does
              // not skip ahead, and an "absolute one-shot" with a period still
              // fires once per period); only a zero-period absolute one-shot
              // disarms.
              st.realTarget[i] = (st.realTarget[i] + period) & 0xffffffffffffn;
              st.nextCycle[i] += div * Number(period);
            } else {
              st.armed[i] = false; // absolute one-shot: fires once until re-armed
              st.nextCycle[i] = Infinity;
            }
          }
        }
      }
      // The interrupt line is (INT_RAW & INT_ENA): an edge is produced when it
      // rises, including when INT_ENA is enabled with a raw bit already set.
      const line = ((st.intRaw >>> i) & 1) === 1 && ((st.intEna >>> i) & 1) === 1;
      if (line && !st.line[i]) this.raisePeripheral(0xe4 + i * 4);
      st.line[i] = line;
    }

    // TIMG0 alarms are level interrupts and drive the FreeRTOS tick, so their
    // level has to follow the peripheral: assert while the raw status bit and
    // the block's INT_ENA bit are both set, deassert when the ISR clears it.
    const raw = this._timgRaw();
    const en = this.timg.intEna >>> 0;
    const l49 = (raw & 1) !== 0 && (en & 1) !== 0; // TG0_T0
    const l50 = (raw & 2) !== 0 && (en & 2) !== 0; // TG0_T1
    if (l49 !== this._lvl49 || l50 !== this._lvl50) {
      this._lvl49 = l49;
      this._lvl50 = l50;
      this._setLevelSource(49, l49);
      this._setLevelSource(50, l50);
    }

    // Nothing this refresh polls can change before `next`, so the whole sweep
    // can be skipped until then (checkInterrupts still tests the pending mask
    // every instruction, so an already-asserted interrupt is never delayed).
    // TIMG alarms are compared in 32-bit timer ticks that wrap, so their
    // deadline is not tracked in CPU cycles: while one is armed the sweep runs
    // every instruction, exactly as before.
    let next = Infinity;
    if (this.usbjtag) next = (this._usbFrame + 1) * 80000;
    for (let i = 0; i < 3; i++) {
      if (((st.confReg >>> (24 - i)) & 1) !== 0 && st.armed[i] && st.nextCycle[i] < next) {
        next = st.nextCycle[i];
      }
    }
    const tg = this.timg;
    if ((tg.t0config & 0x100) !== 0 || (tg.t1config & 0x100) !== 0) next = cyc;
    this._irqNext = next;
  }

  /**
   * Earliest cycle at which each SYSTIMER comparator can reach REAL_TARGET.
   * The counter is `load + floor((cycles - baseCycles) / divider)`, so the
   * comparator can fire once `cycles >= baseCycles + divider * (target - load)`;
   * a target already at or below the load value is true on the very next check
   * (-Infinity), and a difference too large for a double falls back to the
   * exact comparison every step (0), never to "never".
   */
  _recomputeSystimerDeadlines(div) {
    const st = this.systimer;
    for (let i = 0; i < 3; i++) {
      const conf = st.conf[i] >>> 0;
      const u = (conf & 0x80000000) ? 1 : 0;
      const delta = st.realTarget[i] - st.load[u];
      if (delta <= 0n) { st.nextCycle[i] = -Infinity; continue; }
      const d = Number(delta);
      st.nextCycle[i] = d > 4.5e15 ? -Infinity : st.baseCycles[u] + d * div;
    }
    this._sysNextDirty = false;
    this._sysNextDiv = div;
  }

  /**
   * Drive one interrupt-matrix source as a level: assert or release its mapped
   * CPU interrupt on both cores.  `src` is the ESP32-S3 peripheral interrupt
   * source number (interrupts.h), which is also the interrupt-matrix row.
   */
  _setLevelSource(src, level) {
    const now = level ? 1 : 0;
    const prev = this.levelSrc[src] || 0;
    if (now === prev) return;
    this.levelSrc[src] = now;
    for (let core = 0; core < 2; core++) {
      const idx = src + core * 0x200;
      const reg = this.intrRegs[idx] >>> 0;
      const n = reg & 0x1f;
      if (((this.intrProg[idx] || 0) === 0) || n >= 32) continue;
      if (now) this.pending[core] = (this.pending[core] | ((1 << n) >>> 0)) >>> 0;
      else this.pending[core] = (this.pending[core] & ~((1 << n) >>> 0)) >>> 0;
    }
  }

  interruptPending(cpu) {
    const core = this.coreOf(cpu);
    return (this.pending[core] & cpu.sregs[SREG.INTENABLE]) >>> 0;
  }

  /** 0 for CPU0, 1 for CPU1. */
  coreOf(cpu) {
    return cpu === this.cpu1 ? 1 : 0;
  }

  clearInterrupts(mask, cpu) {
    const core = this.coreOf(cpu || this.cpu);
    mask >>>= 0;
    this.pending[core] &= ~mask; this.pending[core] >>>= 0;
    // clear the peripheral raw bits that came from the systimer/timer groups
    const st = this.systimer;
    for (let i = 0; i < 3; i++) {
      const n = this.mappedIntr(0xe4 + i * 4);
      if (n >= 0 && (mask & (1 << n))) st.intRaw &= ~(1 << i);
    }
    if (this.timg) {
      const n0 = this.mappedIntr(0xc8);
      if (n0 >= 0 && (mask & (1 << n0))) this.timg.intClr |= 1;
      const n1 = this.mappedIntr(0xcc);
      if (n1 >= 0 && (mask & (1 << n1))) this.timg.intClr |= 2;
    }
  }

  /**
   * `waiti level` (and `wait`): the core retires nothing until an enabled
   * interrupt at or above @p level is pending.  Emulating the stall is what
   * lets an idle firmware run on: the virtual clock has to move for CCOMPARE0
   * (the FreeRTOS tick) and the systimer alarms to come due.  Time is advanced
   * in small steps so a timer that fires in the middle is honoured, and is
   * capped at one tick's worth of cycles so a core with nothing armed does not
   * silently jump the whole run.
   */
  waitForInterrupt(cpu, level) {
    const core = this.coreOf(cpu);
    const other = cpu === this.cpu ? this.cpu1 : this.cpu;
    const limit = this.tickCycles || 240000; // one 1 kHz tick at CPU speed
    let spent = 0;
    cpu.parked = true;
    try {
    while (spent < limit) {
      const step = 1000;
      // A parked core does not run ahead of the clock the busy core keeps:
      // while the other core executes, this one waits at that core's cycle
      // count instead of carrying virtual time forward by itself.  Otherwise
      // an idle core makes the clock pass tens of times faster than the
      // instructions the running core retires, and a firmware loop that paces
      // itself with esp_timer (the decoder's 8 kHz sampler) samples far too
      // slowly.  Both cores parked still advances time, so a sleep or a delay
      // fast-forwards as before.
      const otherBusy = other && !other.halted && !other.parked;
      if (otherBusy && cpu.cycles + step > other.cycles) {
        if (cpu.cycles < other.cycles) cpu.cycles = other.cycles;
        break;
      }
      cpu.cycles += step;
      spent += step;
      // These are the only interrupt sources whose state depends on time.
      this._refreshInterrupts();
      this._refreshCoreTimer(cpu);
      const mask = (this.pending[core] & (cpu.sregs[SREG.INTENABLE] >>> 0)) >>> 0;
      if (mask) return spent;
    }
    } finally { cpu.parked = false; }
    return spent;
  }

  checkInterrupts(cpu) {
    if (this.opts.noIrq) return null;
    if (cpu === this.cpu1 && (this.cpu1.halted || !this.cpu1Started)) return null;
    // Peripheral state that this model polls (the USB frame counter and the
    // SYSTIMER comparators) only changes on a cycle the refresh already
    // computed, so until then it is skipped and only the pending mask is
    // tested.
    const cyc = this.cpu.cycles + (this.cpu1 ? this.cpu1.cycles : 0);
    if (cyc >= this._irqNext) this._refreshInterrupts();
    this._refreshCoreTimer(cpu);
    const mask = (this.pending[this.coreOf(cpu)] & (cpu.sregs[SREG.INTENABLE] >>> 0)) >>> 0;
    if (!mask) return null;
    const ps = cpu.sregs[SREG.PS] >>> 0;
    if ((ps & 0xf) !== 0 || (ps & PS_EXCM)) return null;
    const n = 31 - Math.clz32(mask & -mask);
    cpu.takeInterrupt(1, n);
    return { pc: cpu.pc, text: `interrupt ${n}`, len: 0 };
  }

  /**
   * The Xtensa core's own CCOMPARE0/1/2 timers.  FreeRTOS takes its tick from
   * CCOMPARE0, so a compare match has to assert the core timer interrupt
   * (internal interrupt 6, level 1) the way the silicon does.  Bit 30 of a
   * CCOMPARE register is the timer's interrupt enable.
   */
  _refreshCoreTimer(cpu) {
    const core = this.coreOf(cpu);
    // One OR of the three compare registers answers "is any timer armed?"
    // (bit 30 is the interrupt enable), which is the usual answer in firmware
    // that takes its tick from SYSTIMER instead.
    if ((((cpu.sregs[SREG.CCOMPARE0] | cpu.sregs[SREG.CCOMPARE0 + 1] | cpu.sregs[SREG.CCOMPARE0 + 2]) >>> 0)
      & 0x40000000) === 0) {
      return;
    }
    const ccount = cpu.getSreg(SREG.CCOUNT) >>> 0;
    let armed = false;
    let assert = false;
    for (let i = 0; i < 3; i++) {
      const cmp = cpu.sregs[SREG.CCOMPARE0 + i] >>> 0;
      if (!(cmp & 0x40000000)) continue; // interrupt enable
      armed = true;
      const target = cmp & 0x3fffffff;
      if (((ccount - target) >>> 0) < 0x80000000) assert = true; // ccount >= target
    }
    // Only own interrupt 6 while a core timer is armed, so a matrix source that
    // happens to use the same CPU interrupt number is left alone.
    if (!armed) return;
    const key = core ? 'timerInt1' : 'timerInt0';
    if (assert) this.pending[core] = (this.pending[core] | (1 << 6)) >>> 0;
    else if (this[key]) this.pending[core] = (this.pending[core] & ~(1 << 6)) >>> 0;
    this[key] = assert;
  }

  // =====================  RTC_CNTL  ====================================
  /** RTC slow clock (150 kHz nominal) count since reset, 48 bits. */
  rtcSlowCount() {
    const ticks = Math.floor((this.clockCycles * 3) / 1600); // 150 kHz at 80 MHz
    return this.rtcEpoch + ticks;
  }

  _rtcCntlRead(o) {
    switch (o) {
      case 0x0c: return 0; // TIME_UPDATE is write-only; the update bit reads back 0
      case 0x10: return this.rtcLatched & 0xffffffff;
      case 0x14: return Math.floor(this.rtcLatched / 0x100000000) & 0xffff;
      case 0x18: return 0; // STATE0: reset cause 0 (power-on)
      default: return this.rtcRegs[o >>> 2] >>> 0;
    }
  }

  _rtcCntlWrite(o, v) {
    v >>>= 0;
    if (o === 0x0c) {
      // Latch the RTC timer into TIME_LOW0/TIME_HIGH0 (RTC_CNTL_TIME_UPDATE).
      if (v & 0x80000000) this.rtcLatched = this.rtcSlowCount();
      this.rtcRegs[0x0c >>> 2] = v & 0x7fffffff;
      return;
    }
    this.rtcRegs[o >>> 2] = v;
  }

  // =====================  TIMER GROUP 0  ==============================
  // Register map per ESP32-S3 TRM / timg_reg.h:
  //   0x00..0x20 T0   (config, lo, hi, update, alarmlo, alarmhi, loadlo, loadhi, load)
  //   0x24..0x44 T1
  //   0x48..0x64 WDT
  //   0x68 RTCCALICFG, 0x6C RTCCALICFG1 (value), 0x80 RTCCALICFG2 (timeout)
  //   0x70 INT_ENA_TIMERS, 0x74 INT_RAW, 0x78 INT_ST, 0x7C INT_CLR
  _timgRead(o) {
    const t = this.timg;
    switch (o) {
      case 0x00: return t.t0config >>> 0;
      case 0x04: return this._timgCounter(0) & 0xffffffff;
      case 0x08: return Math.floor(this._timgCounter(0) / 0x100000000) & 0xfffff;
      case 0x10: return t.t0alarmLo >>> 0;
      case 0x14: return t.t0alarmHi >>> 0;
      case 0x18: return t.t0loadLo >>> 0;
      case 0x1c: return t.t0loadHi >>> 0;
      case 0x24: return t.t1config >>> 0;
      case 0x28: return this._timgCounter(1) & 0xffffffff;
      case 0x2c: return Math.floor(this._timgCounter(1) / 0x100000000) & 0xfffff;
      case 0x34: return t.t1alarmLo >>> 0;
      case 0x38: return t.t1alarmHi >>> 0;
      case 0x3c: return t.t1loadLo >>> 0;
      case 0x40: return t.t1loadHi >>> 0;
      case 0x68: {
        // RTC calibration: the measurement completes as soon as it is started
        // (the real block counts XTAL cycles over N slow-clock cycles).
        const v = t.rtcCaliCfg >>> 0;
        return t.rtcCaliReady ? (v | (1 << 15)) : v;
      }
      case 0x6c: {
        // TIMG_RTC_CALI_VALUE occupies bits 31:7: reference (XTAL) cycles
        // counted over RTC_CALI_MAX slow-clock cycles.
        if (!t.rtcCaliReady) return 0;
        return ((t.rtcCaliValue & 0x1ffffff) << 7) | 1; // + CYCLING_DATA_VLD
      }
      case 0x70: return t.intEna >>> 0;
      case 0x74: return this._timgRaw() >>> 0;
      case 0x78: return (this._timgRaw() & t.intEna) >>> 0;
      case 0x80: return t.cali2 >>> 0; // TIMEOUT bit0 never sets: we measure at once
      default: return t.misc[o >>> 2] >>> 0;
    }
  }

  _timgWrite(o, v) {
    const t = this.timg;
    v >>>= 0;
    switch (o) {
      case 0x00: t.t0config = v; t.t0base = this._timgCounter(0); t.t0baseCycles = this.clockCycles; break;
      case 0x0c: break;                              // T0UPDATE: latch (we read live)
      case 0x10: t.t0alarmLo = v; break;
      case 0x14: t.t0alarmHi = v; break;
      case 0x18: t.t0loadLo = v; t.t0counter = v; t.t0base = 0; t.t0baseCycles = this.clockCycles; break;
      case 0x1c: t.t0loadHi = v; break;
      case 0x20: t.t0counter = t.t0loadLo >>> 0; t.t0base = 0; t.t0baseCycles = this.clockCycles; break;
      case 0x24: t.t1config = v; t.t1base = this._timgCounter(1); t.t1baseCycles = this.clockCycles; break;
      case 0x30: break;
      case 0x34: t.t1alarmLo = v; break;
      case 0x38: t.t1alarmHi = v; break;
      case 0x3c: t.t1loadLo = v; t.t1counter = v; t.t1base = 0; t.t1baseCycles = this.clockCycles; break;
      case 0x40: t.t1loadHi = v; break;
      case 0x44: t.t1counter = t.t1loadLo >>> 0; t.t1base = 0; t.t1baseCycles = this.clockCycles; break;
      case 0x68: {
        t.rtcCaliCfg = v;
        const start = (v & 0x80000000) !== 0 || (v & (1 << 16)); // START or START_CYCLING
        if (start) {
          const max = (v >>> 16) & 0x7fff;
          const sel = (v >>> 13) & 3;
          const slow = sel === 1 ? 32768 : sel === 2 ? 32768 : sel === 3 ? 8000000 / 256 : 150000;
          t.rtcCaliValue = max ? Math.round((max * this.xtalHz()) / slow) : 0;
          t.rtcCaliReady = true;
        }
        break;
      }
      case 0x70: t.intEna = v; break;
      case 0x74: break;                              // raw is derived
      case 0x7c: t.intClr = (t.intClr || 0) | v; break;
      case 0x80: t.cali2 = v & ~1; break;
      default: t.misc[o >>> 2] = v;
    }
    // A timer register write reprograms an alarm, a counter origin or the
    // interrupt enable: the next check has to look at the hardware again
    // instead of trusting the deadline it computed before.
    this._irqNext = -Infinity;
  }

  /** crystal frequency in Hz, from the bootloader's RTC_XTAL_FREQ_REG copy */
  xtalHz() {
    const reg = this.rtcRegs[0xc0 >>> 2] >>> 0;
    const lo = reg & 0xffff, hi = (reg >>> 16) & 0xffff;
    const mhz = lo === hi && lo ? lo : 40;
    return mhz * 1e6;
  }

  /** TIMG interrupt raw bits: T0 bit0, T1 bit1 (alarm reached). */
  _timgRaw() {
    const t = this.timg;
    const cfg0 = t.t0config >>> 0, cfg1 = t.t1config >>> 0;
    // Nothing can assert a raw bit while neither alarm is enabled.
    if ((cfg0 & 0x100) === 0 && (cfg1 & 0x100) === 0) return 0;
    const cyc = this.cpu.cycles + (this.cpu1 ? this.cpu1.cycles : 0);
    let raw = 0;
    if (cfg0 & 0x100) {
      const alarm0 = (t.t0alarmHi * 0x100000000) + (t.t0alarmLo >>> 0);
      if (alarm0 && this._timgCounterAt(0, cyc) >= alarm0) raw |= 1;
    }
    if (cfg1 & 0x100) {
      const alarm1 = (t.t1alarmHi * 0x100000000) + (t.t1alarmLo >>> 0);
      if (alarm1 && this._timgCounterAt(1, cyc) >= alarm1) raw |= 2;
    }
    return raw;
  }

  /** Free-running counter of TIMG0 timer 0/1, in timer ticks (APB-scaled). */
  _timgCounter(ch) {
    return this._timgCounterAt(ch, this.cpu.cycles + (this.cpu1 ? this.cpu1.cycles : 0));
  }

  _timgCounterAt(ch, cyc) {
    const t = this.timg;
    const cfg = (ch === 0 ? t.t0config : t.t1config) >>> 0;
    const base = ch === 0 ? t.t0counter : t.t1counter;
    if (!(cfg & 0x80000000)) return base >>> 0;
    // APB clock (80 MHz) divided by DIVIDER (bits 28:13).
    const div = ((cfg >>> 13) & 0xffff) || 1;
    const startCycles = (ch === 0 ? (t.t0baseCycles ?? 0) : (t.t1baseCycles ?? 0));
    const ticks = Math.floor((cyc - startCycles) * 80 / div); // 80 MHz APB
    return (base + ticks) >>> 0;
  }

  // =====================  Mask ROM HLE  ===============================
  _installRomStubs() {
    this.romStubs.set(0x400005d0, (cpu) => { // ets_printf
      const fmt = cpu.ar(2);
      const args = [cpu.ar(3), cpu.ar(4), cpu.ar(5), cpu.ar(6)];
      const s = this.readCString(fmt);
      const out = formatPrintf(s, args, (a) => this.readCString(a));
      this.lastPrint = { fmt: s, args: args.slice(), out };
      if (this.uartTrace) this.uartTrace.push(out);
      for (const ch of out) this.uartTx(ch.charCodeAt(0) & 0xff);
      return out.length;
    });
    // phy_get_romfuncs(): the PHY ROM function table.  The app-phy layer calls
    // this, then writes its own function pointers into the table (offsets up to
    // 652 in the trace) and calls one of them back: `l32i a5, a5, 516; callx8 a5`.
    // A stub that returned 0 left the caller dereferencing address 0x204 and
    // jumping to 0.  The table lives in ROM data (RAM on the chip too, which is
    // why the app can fill it) and the model starts it zeroed: every entry the
    // boot path uses is written by the app before it is called.
    this.romStubs.set(0x40005c58, () => PHY_ROMFUNCS); // phy_get_romfuncs
    // r_sdk_config_get_opts: the ROM's baked-in BT/PHY SDK configuration.
    // See _initRomData() for the layout and for the 0-byte allocation this
    // unblocks.  The ROM also exports set_*()/get_hl_derived_opts() variants;
    // only the plain getter is reached by this firmware's boot path.
    this.romStubs.set(0x4000504c, () => this.romSdkConfigAddr); // r_sdk_config_get_opts
    // ---- Bluetooth controller: not part of this model -------------------
    // The ESP32-S3 runs its BLE controller out of Mask ROM (r_ble_util_buf_*,
    // r_bt_bb_*, r_coex_*, btdm_controller_rom_data_init …).  Those entry
    // points are ROM code this interpreter does not have, so BLE cannot be
    // brought up here at all.  The one entry that decides the outcome is the
    // ROM buffer environment: r_ble_util_buf_env_init() has to hand the
    // controller its RX/ACL/ advertise buffer pools, and with no ROM there
    // are none to hand out.
    //
    // Reporting that as a failure is what keeps the *firmware* in charge:
    // btdm_controller_init() returns an error, bt.c frees the osi_funcs block
    // it did allocate and returns ESP_ERR_INVALID_STATE, nimble_port_init()
    // passes it up, ble.c logs "nimble_port_init failed" and returns, and
    // app_main() carries on into its while(1) loop (encoder, tuning, RDS, …).
    // Letting the stub return 0 instead made the controller believe its buffer
    // environment existed; it then walked on into its error path and freed a
    // pointer that is not in any heap, which trips
    // "assert failed: heap_caps_base.c:80 (heap != NULL)" — the panic that
    // used to end the boot.
    this.romStubs.set(0x40003204, () => 1); // r_ble_util_buf_env_init -> no ROM buffer pools
    this.phyRomCalls = new Map();
    for (let i = 0; i < PHY_ROMFUNC_SLOTS; i++) {
      this.romStubs.set(PHY_ROMFUNC_STUB(i), () => {
        this.phyRomCalls.set(i, (this.phyRomCalls.get(i) || 0) + 1);
        return 0;
      });
    }
    this.romStubs.set(0x40000648, (cpu) => { this.uartTx(cpu.ar(2) & 0xff); return 0; }); // uart_tx_one_char
    this.romStubs.set(0x40000654, (cpu) => { this.uartTx(cpu.ar(2) & 0xff); return 0; }); // uart_tx_one_char2
    // software_reset / software_reset_cpu: on silicon the core restarts from
    // the ROM.  Here the request is recorded, both cores stop, and `run()`
    // returns — the host (a test, the UI's RESET, or the stage-20 reboot
    // helper) decides how to bring the chip up again.  A stub that merely
    // returned 0 left esp_restart() spinning in its "should never return"
    // loop and the boot looked hung at the end of the setup wizard.
    for (const addr of [0x400006d8, 0x400006e4]) {
      this.romStubs.set(addr, () => {
        this.resetRequested = { pc: this.cpu.pc, fn: ROM_SYMBOLS[addr] || 'software_reset' };
        this.note(`reset requested (${this.resetRequested.fn})`);
        this.cpu.halted = true;
        if (this.cpu1) this.cpu1.halted = true;
        return 0;
      });
    }
    // crc32_le / crc32_be: the running-value CRC-32 the ROM exports.  NVS
    // stamps every page header and entry with crc32_le, so a stub that
    // returned 0 made the emulated NVS validate everything against 0 (see
    // src/soc/crc32.js for the trace).
    const crcBytes = (addr, n) => {
      const out = new Uint8Array(n >>> 0);
      for (let i = 0; i < out.length; i++) out[i] = this.read8((addr + i) >>> 0);
      return out;
    };
    // ---- libgcc soft-float (Mask ROM) -----------------------------------
    // The ROM exports the compiler's software float helpers, and the Xtensa
    // build calls them for everything the LX7 has no instruction for: the core
    // adds, subtracts and multiplies in hardware but cannot divide, so `a / b`
    // in C goes through __divsf3.  A ROM address with no stub answers 0, which
    // turned every firmware division into 0 -- tone_mag()'s `2*pi*f/8000`
    // included, so the CW decoder measured no tone at all.
    //
    // The arguments are already in the window the CALL rotated in (a2, a3 hold
    // the caller's a10, a11), which is exactly where the libgcc ABI puts them
    // for call8.  A single comes back in a2 and a double in a2:a3, so a stub
    // that returns a double hands back { lo, hi } (see beforeStep).
    const f32buf = new Float32Array(1);
    const u32buf = new Uint32Array(f32buf.buffer);
    const bitsF = (v) => { f32buf[0] = v; return u32buf[0] >>> 0; };
    const valF = (b) => { u32buf[0] = b >>> 0; return f32buf[0]; };
    const f64buf = new Float64Array(1);
    const u32pair = new Uint32Array(f64buf.buffer);
    const valD = (lo, hi) => { u32pair[0] = lo >>> 0; u32pair[1] = hi >>> 0; return f64buf[0]; };
    const pairD = (v) => { f64buf[0] = v; return { lo: u32pair[0], hi: u32pair[1] }; };
    const sf = (cpu, n) => valF(cpu.ar(n));
    const df = (cpu, n) => valD(cpu.ar(n), cpu.ar(n + 1));
    const sf3 = (addr, fn) => this.romStubs.set(addr, (cpu) => bitsF(fn(sf(cpu, 2), sf(cpu, 3))));
    const sf1 = (addr, fn) => this.romStubs.set(addr, (cpu) => bitsF(fn(sf(cpu, 2))));
    const df3 = (addr, fn) => this.romStubs.set(addr, (cpu) => pairD(fn(df(cpu, 2), df(cpu, 4))));
    const df1 = (addr, fn) => this.romStubs.set(addr, (cpu) => pairD(fn(df(cpu, 2))));
    sf3(0x40002190, (a, b) => a + b);                    // __addsf3
    sf3(0x40002508, (a, b) => a - b);                    // __subsf3
    sf3(0x4000243c, (a, b) => a * b);                    // __mulsf3
    sf3(0x40002274, (a, b) => a / b);                    // __divsf3
    sf1(0x40002490, (a) => -a);                          // __negsf2
    this.romStubs.set(0x40002340, (cpu) => bitsF(cpu.ar(2) | 0));   // __floatsisf
    this.romStubs.set(0x40002370, (cpu) => bitsF(cpu.ar(2) >>> 0)); // __floatunsisf
    this.romStubs.set(0x400022ec, (cpu) => (sf(cpu, 2) | 0) >>> 0);       // __fixsfsi
    this.romStubs.set(0x40002310, (cpu) => (sf(cpu, 2) >>> 0));           // __fixunssfsi
    df3(0x40002184, (a, b) => a + b);                    // __adddf3
    df3(0x400024fc, (a, b) => a - b);                    // __subdf3
    df3(0x40002418, (a, b) => a * b);                    // __muldf3
    df3(0x40002250, (a, b) => a / b);                    // __divdf3
    df1(0x40002478, (a) => -a);                          // __negdf2
    this.romStubs.set(0x40002334, (cpu) => pairD(cpu.ar(2) | 0));   // __floatsidf
    this.romStubs.set(0x40002364, (cpu) => pairD(cpu.ar(2) >>> 0)); // __floatunsidf
    this.romStubs.set(0x400022d4, (cpu) => (df(cpu, 2) | 0) >>> 0);       // __fixdfsi
    this.romStubs.set(0x400022f8, (cpu) => (df(cpu, 2) >>> 0));           // __fixunsdfsi
    this.romStubs.set(0x400022a4, (cpu) => pairD(sf(cpu, 2)));            // __extendsfdf2
    this.romStubs.set(0x4000252c, (cpu) => bitsF(df(cpu, 2)));            // __truncdfsf2
    // Comparisons answer 0 / 1 / -1 in a2 the way libgcc does; a NaN compares
    // as "unordered" (1), which is what sqrtf()'s guard tests for.
    const cmpf = (addr, fn) => this.romStubs.set(addr, (cpu) => {
      const a = sf(cpu, 2), b = sf(cpu, 3);
      return (fn(a, b) | 0) >>> 0;
    });
    cmpf(0x40002298, (a, b) => (a === b && a === a) ? 0 : 1);   // __eqsf2
    cmpf(0x400024b4, (a, b) => (a !== b || a !== a) ? 1 : 0);   // __nesf2
    cmpf(0x400023e8, (a, b) => a < b ? -1 : (a === b ? 0 : 1)); // __ltsf2
    cmpf(0x400023c4, (a, b) => a <= b ? -1 : (a === b ? 0 : 1));// __lesf2
    cmpf(0x400023ac, (a, b) => a > b ? 1 : (a === b ? 0 : -1)); // __gtsf2
    cmpf(0x40002394, (a, b) => a >= b ? 1 : (a === b ? 0 : -1));// __gesf2
    this.romStubs.set(0x40001c98, (cpu) => crc32le(crcBytes(cpu.ar(3), cpu.ar(4)), cpu.ar(2))); // crc32_le
    this.romStubs.set(0x40001ca4, (cpu) => crc32be(crcBytes(cpu.ar(3), cpu.ar(4)), cpu.ar(2))); // crc32_be
    this.romStubs.set(0x40000660, () => 0); // uart_rx_one_char
    this.romStubs.set(0x4000066c, () => 0); // uart_rx_one_char_block
    this.romStubs.set(0x40000600, (cpu) => { // ets_delay_us
      // A delay parks the calling core until the SoC clock has moved on.  It
      // must not add the delay to the clock itself: a core that polls
      // ets_delay_us(1) in a loop would otherwise run the system timer (and
      // every timeout in the firmware) hundreds of times faster than the work
      // the other core is doing.  The clock advances with executed
      // instructions; when both cores are parked, run() jumps to the wake time.
      const us = cpu.ar(2) >>> 0;
      if (us) cpu.cycles += Math.min(us, 100000) * this.cpuFreqMHz();
      return 0;
    });
    this.romStubs.set(0x40000720, (cpu) => { // ets_set_appcpu_boot_addr
      this.appcpuBootAddr = cpu.ar(2) >>> 0;
      // The firmware installs the boot address and then releases the core; on
      // this part the release is observed as "boot address known + clock on +
      // RESETING clear", so whichever of the two writes comes second starts
      // CPU1 at that address (see _sysregWrite for the RESETING edge).
      if (this.appcpuBootAddr && !this.cpu1Started && (this.core1Ctrl & 0x2) && !(this.core1Ctrl & 0x4)) {
        this.startCpu1(this.appcpuBootAddr);
      }
      return 0;
    });
    this.romStubs.set(0x40001b54, (cpu) => { // intr_matrix_set(core, source, intr_num)
      // One matrix row per source per core; core 1's rows start 0x800 in.
      const core = cpu.ar(2) >>> 0;
      const source = cpu.ar(3) >>> 0;
      const num = cpu.ar(4) >>> 0;
      const off = (source * 4 + (core ? 0x800 : 0)) >>> 0;
      if (off < 0x1000) {
        const idx = off >>> 2;
        this.intrRegs[idx] = num & 0x1f;
        this.intrProg[idx] = 1;
        this._reapplySource(core ? 1 : 0, source & 0x1ff);
      }
      return 0;
    });
    this.romStubs.set(0x4000186c, () => 0); // Cache_Disable_ICache
    this.romStubs.set(0x40001878, () => 0); // Cache_Enable_ICache
    this.romStubs.set(0x40001884, () => 0); // Cache_Disable_DCache
    this.romStubs.set(0x40001890, () => 0); // Cache_Enable_DCache
    this.romStubs.set(0x4000057c, () => 1); // rtc_get_reset_reason -> POWERON
    this.romStubs.set(0x40000aec, () => 0); // spi_flash_attach
    this.romStubs.set(0x40001b60, () => 0); // ets_intr_lock
    this.romStubs.set(0x40001b6c, () => 0); // ets_intr_unlock
    this.romStubs.set(0x40001ba8, (cpu) => { // xthal_memcpy(dst, src, n)
      const dst = cpu.ar(2), src = cpu.ar(3), n = cpu.ar(4);
      for (let i = 0; i < n; i++) this.write8(dst + i, this.read8(src + i));
      return dst;
    });
    // ---- libc ROM routines (arguments in a2,a3,a4) ----
    const bytes = (addr, n) => { const out = new Uint8Array(n); for (let i = 0; i < n; i++) out[i] = this.read8(addr + i); return out; };
    this.romStubs.set(0x400011e8, (cpu) => { // memset(dst, val, len)
      const dst = cpu.ar(2), val = cpu.ar(3) & 0xff, len = cpu.ar(4);
      for (let i = 0; i < len; i++) this.write8(dst + i, val);
      return dst;
    });
    this.romStubs.set(0x400011f4, (cpu) => { // memcpy(dst, src, len)
      const dst = cpu.ar(2), src = cpu.ar(3), len = cpu.ar(4);
      const tmp = bytes(src, len);
      for (let i = 0; i < len; i++) this.write8(dst + i, tmp[i]);
      return dst;
    });
    this.romStubs.set(0x40001200, (cpu) => { // memmove(dst, src, len)
      const dst = cpu.ar(2), src = cpu.ar(3), len = cpu.ar(4);
      const tmp = bytes(src, len);
      for (let i = 0; i < len; i++) this.write8(dst + i, tmp[i]);
      return dst;
    });
    this.romStubs.set(0x4000120c, (cpu) => { // memcmp
      const a = cpu.ar(2), b = cpu.ar(3), len = cpu.ar(4);
      for (let i = 0; i < len; i++) {
        const d = this.read8(a + i) - this.read8(b + i);
        if (d) return d | 0;
      }
      return 0;
    });
    this.romStubs.set(0x40001218, (cpu) => { // strcpy
      const dst = cpu.ar(2), src = cpu.ar(3);
      let i = 0;
      for (;;) { const b = this.read8(src + i); this.write8(dst + i, b); if (!b) break; i++; }
      return dst;
    });
    this.romStubs.set(0x40001224, (cpu) => { // strncpy
      const dst = cpu.ar(2), src = cpu.ar(3), n = cpu.ar(4);
      let i = 0;
      for (; i < n; i++) { const b = this.read8(src + i); this.write8(dst + i, b); if (!b) break; }
      for (; i < n; i++) this.write8(dst + i, 0);
      return dst;
    });
    this.romStubs.set(0x40001230, (cpu) => { // strcmp
      const a = cpu.ar(2), b = cpu.ar(3);
      for (let i = 0; i < 4096; i++) {
        const x = this.read8(a + i), y = this.read8(b + i);
        if (x !== y) return (x - y) | 0;
        if (!x) return 0;
      }
      return 0;
    });
    this.romStubs.set(0x4000123c, (cpu) => { // strncmp
      const a = cpu.ar(2), b = cpu.ar(3), n = cpu.ar(4);
      for (let i = 0; i < n; i++) {
        const x = this.read8(a + i), y = this.read8(b + i);
        if (x !== y) return (x - y) | 0;
        if (!x) return 0;
      }
      return 0;
    });
    this.romStubs.set(0x40001248, (cpu) => { // strlen
      const a = cpu.ar(2);
      let n = 0;
      while (this.read8(a + n) && n < 65536) n++;
      return n;
    });
    this.romStubs.set(0x40001260, (cpu) => { // bzero
      const dst = cpu.ar(2), len = cpu.ar(3);
      for (let i = 0; i < len; i++) this.write8(dst + i, 0);
      return dst;
    });
    this.romStubs.set(0x4000138c, (cpu) => { // strchr
      const a = cpu.ar(2), c = cpu.ar(3) & 0xff;
      for (let i = 0; i < 65536; i++) {
        const b = this.read8(a + i);
        if (b === c) return a + i;
        if (!b) return 0;
      }
      return 0;
    });
    this.romStubs.set(0x400013f8, (cpu) => { // strnlen
      const a = cpu.ar(2), max = cpu.ar(3);
      let n = 0;
      while (n < max && this.read8(a + n)) n++;
      return n;
    });
    this.romStubs.set(0x40001458, (cpu) => { const v = cpu.ar(2) | 0; return v < 0 ? -v : v; }); // abs
    this.romStubs.set(0x40000b70, (cpu) => { // spi_flash_read(addr, buf, len)
      const addr = cpu.ar(2), buf = cpu.ar(3), len = cpu.ar(4);
      for (let i = 0; i < len; i++) this.write8(buf + i, this.flash[(addr + i) & 0xffffff]);
      return 0;
    });

    this.romStubs.set(0x400014d0, (cpu) => { // atoi
      const s = this.readCString(cpu.ar(2));
      const n = parseInt(s, 10);
      return Number.isFinite(n) ? n : 0;
    });

    // ---- clock / cache / misc ROM helpers used during early boot ----
    this.romStubs.set(0x40001a40, () => this.cpuFreqMHz()); // ets_get_cpu_frequency
    // esp_rom_spiflash_config_param(device_id, chip_size, block_size,
    //   sector_size, page_size, status_mask): store the geometry where the
    //   bootloader and esp_flash read it (`g_rom_flashchip`).
    this.romStubs.set(0x40000a50, (cpu) => {
      const base = this.romFlashChipAddr;
      if (base) {
        for (let i = 0; i < 6; i++) {
          const v = cpu.ar(2 + i) >>> 0;
          this.write8(base + i * 4, v & 0xff);
          this.write8(base + i * 4 + 1, (v >>> 8) & 0xff);
          this.write8(base + i * 4 + 2, (v >>> 16) & 0xff);
          this.write8(base + i * 4 + 3, (v >>> 24) & 0xff);
        }
      }
      return 0;
    });
    // ---- ROM MD5 (MD5Init/MD5Update/MD5Final/md5_vector) ----------------
    // The bootloader checks the partition table with these; without them the
    // digest is garbage and a perfectly good table is rejected as corrupt.
    this._md5Contexts = new Map();
    const md5ctx = (addr) => {
      let c = this._md5Contexts.get(addr);
      if (!c) { c = new Md5Context(); this._md5Contexts.set(addr, c); }
      return c;
    };
    this.romStubs.set(0x40001c5c, (cpu) => { // MD5Init(ctx)
      this._md5Contexts.set(cpu.ar(2) >>> 0, new Md5Context());
      return 0;
    });
    this.romStubs.set(0x40001c68, (cpu) => { // MD5Update(ctx, data, len)
      const ctx = md5ctx(cpu.ar(2) >>> 0);
      const p = cpu.ar(3) >>> 0, n = cpu.ar(4) >>> 0;
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = this.read8((p + i) >>> 0);
      ctx.update(bytes);
      return 0;
    });
    this.romStubs.set(0x40001c74, (cpu) => { // MD5Final(digest, ctx)
      const digest = cpu.ar(2) >>> 0;
      const ctx = md5ctx(cpu.ar(3) >>> 0);
      const out = ctx.final();
      for (let i = 0; i < 16; i++) this.write8((digest + i) >>> 0, out[i]);
      this._md5Contexts.delete(cpu.ar(3) >>> 0);
      return 0;
    });
    this.romStubs.set(0x40001c50, (cpu) => { // md5_vector(nvec, msgs, lens, digest)
      const nvec = cpu.ar(2) >>> 0, msgs = cpu.ar(3) >>> 0, lens = cpu.ar(4) >>> 0;
      const digest = cpu.ar(5) >>> 0;
      const ctx = new Md5Context();
      for (let v = 0; v < nvec; v++) {
        const p = this.read32((msgs + v * 4) >>> 0);
        const n = this.read32((lens + v * 4) >>> 0);
        const bytes = new Uint8Array(n);
        for (let i = 0; i < n; i++) bytes[i] = this.read8((p + i) >>> 0);
        ctx.update(bytes);
      }
      const out = ctx.final();
      for (let i = 0; i < 16; i++) this.write8((digest + i) >>> 0, out[i]);
      return 0;
    });
    // ---- ROM SHA helpers (ets_sha_*) ------------------------------------
    // `esp_image_verify` hashes the app image with these; a zero digest makes
    // the bootloader reject a perfectly good image.
    this._shaContexts = new Map();
    const shaFor = (addr) => this._shaContexts.get(addr) || null;
    this.romStubs.set(0x40001cec, () => 0); // ets_sha_enable
    this.romStubs.set(0x40001cf8, () => 0); // ets_sha_disable
    this.romStubs.set(0x40001d10, (cpu) => { // ets_sha_init(ctx, type)
      const ctx = cpu.ar(2) >>> 0, type = cpu.ar(3) >>> 0;
      const s = makeSha(type);
      if (s) this._shaContexts.set(ctx, s);
      return 0;
    });
    this.romStubs.set(0x40001d28, (cpu) => { // ets_sha_starts(ctx, sha512_t)
      const ctx = cpu.ar(2) >>> 0;
      const type = this._shaTypes?.get(ctx) ?? 2;
      const cur = shaFor(ctx);
      const s = cur ? null : makeSha(type);
      if (s) this._shaContexts.set(ctx, s);
      return 0;
    });
    this.romStubs.set(0x40001d1c, (cpu) => { // ets_sha_process(ctx, one block)
      const ctx = shaFor(cpu.ar(2) >>> 0);
      const p = cpu.ar(3) >>> 0;
      if (ctx) {
        const bytes = new Uint8Array(64);
        for (let i = 0; i < 64; i++) bytes[i] = this.read8((p + i) >>> 0);
        ctx.update(bytes);
      }
      return 0;
    });
    this.romStubs.set(0x40001d34, (cpu) => { // ets_sha_update(ctx, input, bytes, update_ctx)
      const ctx = shaFor(cpu.ar(2) >>> 0);
      const p = cpu.ar(3) >>> 0, n = cpu.ar(4) >>> 0;
      if (ctx) {
        const bytes = new Uint8Array(n);
        for (let i = 0; i < n; i++) bytes[i] = this.read8((p + i) >>> 0);
        ctx.update(bytes);
      }
      return 0;
    });
    this.romStubs.set(0x40001d40, (cpu) => { // ets_sha_finish(ctx, output)
      const ctxAddr = cpu.ar(2) >>> 0;
      const out = cpu.ar(3) >>> 0;
      const ctx = shaFor(ctxAddr);
      if (ctx) {
        const d = ctx.final();
        for (let i = 0; i < d.length; i++) this.write8((out + i) >>> 0, d[i]);
        this._shaContexts.delete(ctxAddr);
      }
      return 0;
    });
    // ---- ROM SPI flash read/erase (bootloader image loading) -------------
    // `bootloader_flash_read` copies the app image through these ROM calls
    // whenever the range is not mmap-able; without them the buffer stays 0 and
    // every image looks corrupt.
    this.romStubs.set(0x40000a20, (cpu) => { // esp_rom_spiflash_read(src, dest, len)
      const src = cpu.ar(2) >>> 0, dest = cpu.ar(3) >>> 0, len = cpu.ar(4) | 0;
      for (let i = 0; i < len; i++) this.write8((dest + i) >>> 0, this.flash[(src + i) & (this.flash.length - 1)]);
      return 0;
    });
    this.romStubs.set(0x400009cc, (cpu) => { // _esp_rom_spiflash_read(src, dest, len)
      const src = cpu.ar(2) >>> 0, dest = cpu.ar(3) >>> 0, len = cpu.ar(4) | 0;
      for (let i = 0; i < len; i++) this.write8((dest + i) >>> 0, this.flash[(src + i) & (this.flash.length - 1)]);
      return 0;
    });
    this.romStubs.set(0x40000a14, (cpu) => { // esp_rom_spiflash_write(dest, src, len)
      const dest = cpu.ar(2) >>> 0, src = cpu.ar(3) >>> 0, len = cpu.ar(4) | 0;
      for (let i = 0; i < len; i++) this.flash[(dest + i) & (this.flash.length - 1)] = this.read8((src + i) >>> 0);
      return 0;
    });
    this.romStubs.set(0x40000a08, (cpu) => { // esp_rom_spiflash_erase_block(block)
      const base = ((cpu.ar(2) >>> 0) * 0x10000) & (this.flash.length - 1);
      this.flash.fill(0xff, base, base + 0x10000);
      return 0;
    });
    this.romStubs.set(0x400009fc, (cpu) => { // esp_rom_spiflash_erase_sector(sector)
      const base = ((cpu.ar(2) >>> 0) * 0x1000) & (this.flash.length - 1);
      this.flash.fill(0xff, base, base + 0x1000);
      return 0;
    });
    this.romStubs.set(0x40001c38, (cpu) => { // _xtos_set_intlevel(level)
      const old = cpu.sregs[SREG.PS] >>> 0;
      cpu.sregs[SREG.PS] = (old & ~0xf) | (cpu.ar(2) & 0xf);
      return old;
    });
    // ---- XTOS / XTHAL interrupt helpers ----------------------------------
    // The FreeRTOS Xtensa port (and the IDF startup code) enable and disable
    // CPU interrupts through the ROM's XTOS entry points.  Without these, an
    // INTENABLE write never happens, no interrupt is ever delivered and the
    // scheduler runs tasks with interrupts permanently off.
    this.romStubs.set(0x40001bfc, (cpu) => { // _xtos_ints_on(mask)
      cpu.sregs[SREG.INTENABLE] = ((cpu.sregs[SREG.INTENABLE] >>> 0) | (cpu.ar(2) >>> 0)) >>> 0;
      return 0;
    });
    this.romStubs.set(0x40001bf0, (cpu) => { // _xtos_ints_off(mask)
      cpu.sregs[SREG.INTENABLE] = ((cpu.sregs[SREG.INTENABLE] >>> 0) & ~(cpu.ar(2) >>> 0)) >>> 0;
      return 0;
    });
    this.romStubs.set(0x40001bcc, (cpu) => cpu.getSreg(SREG.CCOUNT) >>> 0); // xthal_get_ccount
    this.romStubs.set(0x40001bb4, (cpu) => { // xthal_get_ccompare(i)
      const i = (cpu.ar(2) >>> 0) & 3;
      return i < 3 ? (cpu.sregs[SREG.CCOMPARE0 + i] >>> 0) : 0;
    });
    this.romStubs.set(0x40001bc0, (cpu) => { // xthal_set_ccompare(i, value)
      const i = (cpu.ar(2) >>> 0) & 3;
      if (i < 3) cpu.sregs[SREG.CCOMPARE0 + i] = cpu.ar(3) >>> 0;
      return 0;
    });
    this.romStubs.set(0x40001bd8, (cpu) => this.interruptPending(cpu) >>> 0); // xthal_get_interrupt
    this.romStubs.set(0x40001be4, (cpu) => { // xthal_set_intclear(v)
      this.clearInterrupts(cpu.ar(2) >>> 0, cpu);
      return 0;
    });
    for (const a of [0x400018b4, 0x400018c0, 0x40001914, 0x40001a1c, 0x40001a28, 0x40000894, 0x4000069c]) {
      this.romStubs.set(a, () => 0);
    }

    // ---- more libc (ESP32-S3 ROM libc addresses) ----
    const str2 = (a, b) => {
      for (let i = 0; ; i++) {
        const x = this.read8(a + i), y = this.read8(b + i);
        if (x !== y) return (x - y) | 0;
        if (!x) return 0;
      }
    };
    this.romStubs.set(0x40001374, (cpu) => { // strcat
      const dst = cpu.ar(2);
      let i = 0;
      while (this.read8(dst + i)) i++;
      let j = 0;
      for (;;) { const b = this.read8(cpu.ar(3) + j); this.write8(dst + i + j, b); if (!b) break; j++; }
      return dst;
    });
    this.romStubs.set(0x40001404, (cpu) => { // strrchr
      const a = cpu.ar(2), c = cpu.ar(3) & 0xff;
      let last = 0;
      for (let i = 0; i < 65536; i++) {
        const b = this.read8(a + i);
        if (b === c) last = a + i;
        if (!b) break;
      }
      return last;
    });
    this.romStubs.set(0x40001254, (cpu) => { // strstr
      const hay = cpu.ar(2), needle = cpu.ar(3);
      const nlen = this.callStub(0x40001248, [needle]);
      if (nlen === 0) return hay;
      for (let i = 0; i < 65536; i++) {
        let k = 0;
        while (k < nlen && this.read8(hay + i + k) === this.read8(needle + k)) k++;
        if (k === nlen) return hay + i;
        if (!this.read8(hay + i)) break;
      }
      return 0;
    });
    this.romStubs.set(0x40001344, (cpu) => { // memchr
      const a = cpu.ar(2), c = cpu.ar(3) & 0xff, n = cpu.ar(4);
      for (let i = 0; i < n; i++) if (this.read8(a + i) === c) return a + i;
      return 0;
    });
    this.romStubs.set(0x40001350, (cpu) => { // memrchr
      const a = cpu.ar(2), c = cpu.ar(3) & 0xff, n = cpu.ar(4);
      for (let i = n - 1; i >= 0; i--) if (this.read8(a + i) === c) return a + i;
      return 0;
    });
    this.romStubs.set(0x400013bc, (cpu) => { // strlcpy
      const dst = cpu.ar(2), src = cpu.ar(3), size = cpu.ar(4);
      let i = 0;
      for (; i + 1 < size; i++) { const b = this.read8(src + i); this.write8(dst + i, b); if (!b) return i; }
      if (size) this.write8(dst + size - 1, 0);
      let n = i;
      while (this.read8(src + n)) n++;
      return n;
    });
    this.romStubs.set(0x400013e0, (cpu) => { // strncat
      const dst = cpu.ar(2), src = cpu.ar(3), n = cpu.ar(4);
      let i = 0;
      while (this.read8(dst + i)) i++;
      for (let k = 0; k < n; k++) { const b = this.read8(src + k); this.write8(dst + i + k, b); if (!b) { return dst; } }
      this.write8(dst + i + n, 0);
      return dst;
    });
    this.romStubs.set(0x40001398, (cpu) => { // strcspn
      const a = cpu.ar(2), rej = cpu.ar(3);
      for (let i = 0; ; i++) {
        const c = this.read8(a + i);
        if (!c) return i;
        for (let j = 0; ; j++) {
          const r = this.read8(rej + j);
          if (!r) break;
          if (r === c) return i;
        }
      }
    });
    this.romStubs.set(0x4000141c, (cpu) => { // strspn
      const a = cpu.ar(2), set = cpu.ar(3);
      for (let i = 0; ; i++) {
        const c = this.read8(a + i);
        if (!c) return i;
        let found = false;
        for (let j = 0; ; j++) {
          const r = this.read8(set + j);
          if (!r) break;
          if (r === c) { found = true; break; }
        }
        if (!found) return i;
      }
    });
    this.romStubs.set(0x40001410, (cpu) => { // strsep
      const pp = cpu.ar(2), delim = cpu.ar(3);
      const s = this.read32(pp);
      if (!s) return 0;
      let i = 0;
      for (;;) {
        const c = this.read8(s + i);
        if (!c) { this.write32(pp, 0); return s; }
        let hit = false;
        for (let j = 0; ; j++) { const d = this.read8(delim + j); if (!d) break; if (d === c) { hit = true; break; } }
        if (hit) { this.write8(s + i, 0); this.write32(pp, s + i + 1); return s; }
        i++;
      }
    });
    this.romStubs.set(0x40001464, (cpu) => { // div(int, int) -> a2=quot, a3=rem
      const a = cpu.ar(2) | 0, b = cpu.ar(3) | 0;
      const q = b === 0 ? 0 : (a / b) | 0;
      cpu.setAr(3, (a - q * b) >>> 0);
      return q >>> 0;
    });
    this.romStubs.set(0x4000147c, (cpu) => { // ldiv same layout
      const a = cpu.ar(2) | 0, b = cpu.ar(3) | 0;
      const q = b === 0 ? 0 : (a / b) | 0;
      cpu.setAr(3, (a - q * b) >>> 0);
      return q >>> 0;
    });
    this.romStubs.set(0x40001278, (cpu) => { // sbrk
      const inc = cpu.ar(2) | 0;
      if (this.brk === undefined) this.brk = 0x3fca0000;
      const old = this.brk;
      this.brk = (this.brk + inc + 7) & ~7;
      return old;
    });
    this.romStubs.set(0x400014b8, (cpu) => { // utoa
      const v = cpu.ar(2) >>> 0, buf = cpu.ar(3), base = cpu.ar(4) || 10;
      const s = v.toString(base);
      for (let i = 0; i < s.length; i++) this.write8(buf + i, s.charCodeAt(i));
      this.write8(buf + s.length, 0);
      return buf;
    });
    this.romStubs.set(0x400014c4, (cpu) => { // itoa
      const v = cpu.ar(2) | 0, buf = cpu.ar(3), base = cpu.ar(4) || 10;
      const s = v.toString(base);
      for (let i = 0; i < s.length; i++) this.write8(buf + i, s.charCodeAt(i));
      this.write8(buf + s.length, 0);
      return buf;
    });
    this.romStubs.set(0x40001494, (cpu) => { // rand_r
      const p = cpu.ar(2);
      let s = this.read32(p) >>> 0;
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      this.write32(p, s);
      return (s >>> 16) & 0x7fff;
    });
    this.romStubs.set(0x40001488, (cpu) => this._stubQsort(cpu)); // qsort
    this._installSetjmpStubs();
    this.str2 = str2;
    this._installLibgccStubs();
    this._installRegi2cStubs();
  }

  /**
   * setjmp()/longjmp() for the Xtensa windowed ABI (newlib `setjmp.S`).
   *
   * The pair does not copy registers into the jmp_buf the way other targets do.
   * setjmp() first flushes the register windows to the stack
   * (`movi a2, 0; syscall` — syscall 0 is the xtos "flush all windows" no-op)
   * and then copies two stack save areas plus the return address into the
   * buffer (where b = env, sp = setjmp's own frame base = caller sp - 16):
   *
   *   b+0 .. 15    the save area at [sp-16]  — setjmp's own spilled a0..a3
   *   b+16 .. 47   the caller's overflow area, only for CALL8/CALL12 windows
   *   b+48 .. 63   the save area at [sp]     — the caller's spilled a0..a3
   *   b+64         a0, the return address with the call window size in [31:30]
   *
   * longjmp() (linked at 0x420FD018 in the app image, the ROM copy lives at
   * 0x40001440) copies those areas back, invalidates every window but its own
   * (`wsr WINDOWSTART, 1 << WINDOWBASE`) and returns through a retw whose
   * window underflow reloads the caller's a0..a3 from the area it just wrote.
   *
   * The HLE below leaves exactly the bytes the window flush would have left, so
   * the *real* longjmp code performs the restore; only the ROM longjmp entry
   * (not used by ESP-IDF images, which link their own) needs the extra state.
   */
  _installSetjmpStubs() {
    this._jmpBufs = new Map();
    const JBLEN = 68;
    this.romStubs.set(0x4000144c, (cpu) => { // setjmp(env) -> 0
      const env = cpu.ar(2) >>> 0;
      const a0 = cpu.ar(0) >>> 0; // return address, call size in [31:30]
      const inc = (a0 >>> 30) & 3;
      const callerSp = (this.romCallerSp ?? cpu.ar(1)) >>> 0;
      const sp = (callerSp - 16) >>> 0;
      const cwb = (cpu.wb - inc) & 15;
      const creg = (i) => cpu.regs[(cwb * 4 + i) & 63] >>> 0;
      const put = (o, v) => this.write32((env + o) >>> 0, v >>> 0);
      put(0, a0);
      put(4, sp);
      put(8, cpu.regs[(cpu.wb * 4 + 2) & 63] >>> 0); // setjmp's a2 = env
      put(12, cpu.regs[(cpu.wb * 4 + 3) & 63] >>> 0);
      // the caller's register save area, which the flush spills at its own
      // frame base ([caller sp - 16]) and setjmp copies from [sp]
      put(48, creg(0)); put(52, creg(1)); put(56, creg(2)); put(60, creg(3));
      if (inc >= 2) {
        // CALL8/CALL12 also keep the 0..8 words of the register overflow area
        for (let k = 0; k < (inc - 1) * 4; k++) {
          put(16 + k * 4, this.read32((callerSp - inc * 16 + k * 4) >>> 0));
        }
      }
      put(64, a0);
      // Extra state for the ROM longjmp entry (the linked one reads only env).
      if (this._jmpBufs.size > 256) this._jmpBufs.clear(); // deep recursion guard
      this._jmpBufs.set(env, { wb: cwb, ws: cpu.ws >>> 0, ps: cpu.ps >>> 0, sp, inc, buf: new Uint32Array(JBLEN / 4) });
      const rec = this._jmpBufs.get(env);
      for (let i = 0; i < JBLEN / 4; i++) rec.buf[i] = this.read32((env + i * 4) >>> 0);
      return 0;
    });
    this.romStubs.set(0x40001440, (cpu) => { // longjmp(env, val)
      const env = cpu.ar(2) >>> 0;
      const val = cpu.ar(3) >>> 0;
      const rec = this._jmpBufs.get(env);
      if (!rec) return undefined;
      // Restore the caller's window exactly as the linked longjmp would leave
      // it: the window base/start of the setjmp caller, its a0..a3 out of the
      // buffer, and the process state (call size, WOE, interrupt level).
      const a0 = rec.buf[16]; // b+64: return address + call size
      cpu.wb = rec.wb;
      cpu.ws = (1 << rec.wb) & 0xffff;
      const set = (i, v) => { cpu.regs[(rec.wb * 4 + i) & 63] = v >>> 0; };
      set(0, a0); set(1, rec.buf[1]); set(2, val ? val : 1); set(3, rec.buf[3]);
      cpu.sregs[SREG.PS] = rec.ps >>> 0;
      cpu._updateBlkMask();
      // beforeStep picks this up instead of the ROM CALL's return address.
      // The two top bits of a RETW target come from the RETW's own PC, so the
      // restore lands in the same 1 GiB window as the ROM entry.
      this.stubJumpTo = (((cpu.pc & 0xc0000000) | (a0 & 0x3fffffff)) >>> 0);
      cpu.lastInsn = 'rom:longjmp';
      return undefined;
    });
  }

  /**
   * The ROM's internal I2C bus ("regi2c") that reaches the analog blocks
   * (BBPLL, BIAS, RTC, DIG_REG...) through blocks 0x61/0x66/0x6a/0x6d.  The
   * ROM owns the bit-banging; here the analog registers are a byte array.
   * Unwritten analog registers read as 0xFF, i.e. "every status bit is set":
   * on silicon those blocks power up with their enable/ready bits asserted and
   * calibration-complete bits that clear only when a calibration is started.
   */
  _installRegi2cStubs() {
    if (!this.regi2c) this.regi2c = new Map();
    const key = (blk, reg) => ((blk & 0xff) << 8) | (reg & 0xff);
    const rd = (blk, reg) => {
      const k = key(blk, reg);
      if (!this.regi2c.has(k)) this.regi2c.set(k, 0xff);
      return this.regi2c.get(k) & 0xff;
    };
    const wr = (blk, reg, v) => this.regi2c.set(key(blk, reg), v & 0xff);
    const field = (v, msb, lsb) => {
      const hi = Math.min(msb, 7), lo = Math.min(lsb, 7);
      if (hi < lo) return v & 0xff;
      const mask = (0xff >>> (7 - (hi - lo))) << lo;
      return (v & mask) >>> lo;
    };
    this.romStub('rom_i2c_readReg', (cpu) => rd(cpu.ar(2), cpu.ar(3)));
    this.romStub('rom_i2c_readReg_Mask', (cpu) => field(rd(cpu.ar(2), cpu.ar(4)), cpu.ar(5), cpu.ar(6)));
    this.romStub('rom_i2c_writeReg', (cpu) => { wr(cpu.ar(2), cpu.ar(3), cpu.ar(4)); return undefined; });
    this.romStub('rom_i2c_writeReg_Mask', (cpu) => {
      const blk = cpu.ar(2), reg = cpu.ar(4), msb = cpu.ar(5), lsb = cpu.ar(6), val = cpu.ar(7);
      const hi = Math.min(msb, 7), lo = Math.min(lsb, 7);
      const mask = hi < lo ? 0xff : ((0xff >>> (7 - (hi - lo))) << lo) & 0xff;
      const cur = rd(blk, reg);
      wr(blk, reg, (cur & ~mask) | ((val << lo) & mask));
      return undefined;
    });
    this._installOpiFlashStub();
  }

  /**
   * Virtual octal (OPI) PSRAM behind the ROM's flash-command executor.
   *
   * ATS-Mini V4 / ESP32-S3 boards carry an APS6408L 8 MB octal PSRAM on the
   * MSPI CS1 line.  ESP-IDF brings it up with esp_rom_opiflash_exec_cmd():
   * read/write the eight mode registers (MR0..MR8) and later read/write memory
   * during the timing tuning.  Only the registers the driver inspects are
   * modelled; the memory itself is the PSRAM array the MMU window points at.
   */
  _installOpiFlashStub() {
    const mr = new Uint8Array(16);
    mr[0x0] = 0x00; // MR0: latency/drive (overwritten by the driver)
    mr[0x1] = 0x0d; // MR1: vendor id 0x0D = AP Memory
    mr[0x2] = 0x83; // MR2: density 3 (64 Mbit / 8 MB), dev id 0, good die
    mr[0x3] = 0x40; // MR3: 3 V, slow refresh
    mr[0x4] = 0x00; // MR4
    mr[0x8] = 0x00; // MR8: burst length/type
    this.psramMr = mr;

    const fill = (cpu, base, bits, fn) => {
      const n = Math.ceil(bits / 8);
      for (let i = 0; i < n; i++) this.write8(base + i, fn(i));
    };

    // GPIO matrix input routing.  `driver/pulse_cnt` connects each PCNT
    // channel's edge/level GPIO with esp_rom_gpio_connect_in_signal(), i.e.
    // this ROM entry point.  Recording the (signal -> pin) mapping is what lets
    // the encoder's quadrature edges reach the pulse counter.
    this.romStub('gpio_matrix_in', (cpu) => {
      this._gpioMatrixIn(cpu.ar(2) & 0x3f, cpu.ar(3) & 0x7f, cpu.ar(4));
      return undefined;
    });
    this.romStub('gpio_matrix_out', (cpu) => {
      const gpio = cpu.ar(2) & 0x3f;
      const signal = cpu.ar(3) & 0xff;
      if (signal < this.gpioMatrixOut.length) this.gpioMatrixOut[signal] = gpio;
      return undefined;
    });

    this.romStub('esp_rom_opiflash_exec_cmd', (cpu) => {
      const sp = this.romCallerSp;
      const spiNum = cpu.ar(2);
      const mode = cpu.ar(3);
      const cmd = cpu.ar(4) >>> 0;
      const cmdBits = cpu.ar(5) | 0;
      const addr = cpu.ar(6) >>> 0;
      const addrBits = cpu.ar(7) | 0;
      const dummy = this.read32(sp) | 0;
      const mosi = this.read32(sp + 4);
      const mosiBits = this.read32(sp + 8) | 0;
      const miso = this.read32(sp + 12);
      const misoBits = this.read32(sp + 16) | 0;
      const csMask = this.read32(sp + 20) >>> 0;
      this.opiCmdCount = (this.opiCmdCount || 0) + 1;
      this.lastOpiCmd = { spiNum, mode, cmd, cmdBits, addr, addrBits, dummy, mosi, mosiBits, miso, misoBits, csMask };

      const psram = (csMask & 0x2) !== 0 && spiNum === 1;
      const cmdByte = cmd & 0xff;
      if (psram) {
        const p = this._psramView();
        // 0x40 = mode-register read, 0xC0 = mode-register write on xccela OPI;
        // 0x80 = memory write, 0x00 = memory read (used by the timing tuning).
        const regAccess = cmdByte === 0x40 || cmdByte === 0xc0;
        if (miso && misoBits) {
          fill(cpu, miso, misoBits, (i) => (regAccess ? mr[(addr + i) & 0xf] : p[(addr + i) % p.length]));
        }
        if (mosi && mosiBits) {
          for (let i = 0; i < Math.ceil(mosiBits / 8); i++) {
            const v = this.read8(mosi + i);
            if (regAccess) { const k = (addr + i) & 0xf; if (k !== 1) mr[k] = v; } // MR1 is read-only
            else p[(addr + i) % p.length] = v;
          }
        }
        return undefined;
      }
      // flash side of the same executor: serve from the flash image
      if (miso && misoBits) fill(cpu, miso, misoBits, (i) => this.flash[(addr + i) % this.flash.length]);
      return undefined;
    });
  }

  /**
   * libgcc software arithmetic living in the Mask ROM.  ESP-IDF links these at
   * fixed ROM addresses (esp32s3.rom.libgcc.ld), so a 64-bit divide in the
   * clock code is a `callx8` into 0x40002544 rather than inline code.
   * 64-bit arguments/returns use a2:a3 (low:high) per the windowed ABI.
   */
  _installLibgccStubs() {
    const u64 = (lo, hi) => (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
    const i64 = (lo, hi) => BigInt.asIntN(64, u64(lo, hi));
    const put = (cpu, v) => {
      const u = BigInt.asUintN(64, v);
      cpu.setAr(2, Number(u & 0xffffffffn) >>> 0);
      cpu.setAr(3, Number((u >> 32n) & 0xffffffffn) >>> 0);
    };
    // The shift count must be a BigInt: `bigint >> number` throws, and the ROM
    // stub wrapper swallows stub exceptions (see beforeStep), so the old
    // version returned 0 for every 64-bit shift.  That silently broke
    // `mask & (1ULL << gpio_num)` in ledc_channel_config: GPIO 38 read as an
    // invalid output pin and display_init() stopped at the backlight.
    const sh = (cpu, f) => { put(cpu, f(u64(cpu.ar(2), cpu.ar(3)), BigInt(cpu.ar(4) & 63))); return undefined; };
    this.stubErrors = 0;

    this.romStub('__udivdi3', (cpu) => {
      const b = u64(cpu.ar(4), cpu.ar(5));
      put(cpu, b === 0n ? 0n : u64(cpu.ar(2), cpu.ar(3)) / b);
      return undefined;
    });
    this.romStub('__umoddi3', (cpu) => {
      const b = u64(cpu.ar(4), cpu.ar(5));
      put(cpu, b === 0n ? 0n : u64(cpu.ar(2), cpu.ar(3)) % b);
      return undefined;
    });
    this.romStub('__divdi3', (cpu) => {
      const b = i64(cpu.ar(4), cpu.ar(5));
      put(cpu, b === 0n ? 0n : i64(cpu.ar(2), cpu.ar(3)) / b);
      return undefined;
    });
    this.romStub('__moddi3', (cpu) => {
      const b = i64(cpu.ar(4), cpu.ar(5));
      put(cpu, b === 0n ? 0n : i64(cpu.ar(2), cpu.ar(3)) % b);
      return undefined;
    });
    this.romStub('__udivmoddi4', (cpu) => {
      const a = u64(cpu.ar(2), cpu.ar(3));
      const b = u64(cpu.ar(4), cpu.ar(5));
      const q = b === 0n ? 0n : a / b;
      const r = b === 0n ? 0n : a % b;
      const remp = cpu.ar(6);
      if (remp) utility_w64(this, remp, r);
      put(cpu, q);
      return undefined;
    });
    this.romStub('__ashldi3', (cpu) => sh(cpu, (v, n) => v << n));
    this.romStub('__lshrdi3', (cpu) => sh(cpu, (v, n) => v >> n));
    this.romStub('__ashrdi3', (cpu) => sh(cpu, (v, n) => BigInt.asIntN(64, v) >> n));
    this.romStub('__muldi3', (cpu) => { put(cpu, u64(cpu.ar(2), cpu.ar(3)) * u64(cpu.ar(4), cpu.ar(5))); return undefined; });
    this.romStub('__negdi2', (cpu) => { put(cpu, -u64(cpu.ar(2), cpu.ar(3))); return undefined; });
    this.romStub('__ucmpdi2', (cpu) => {
      const a = u64(cpu.ar(2), cpu.ar(3)), b = u64(cpu.ar(4), cpu.ar(5));
      return a < b ? 0 : a === b ? 1 : 2;
    });
    this.romStub('__cmpdi2', (cpu) => {
      const a = i64(cpu.ar(2), cpu.ar(3)), b = i64(cpu.ar(4), cpu.ar(5));
      return a < b ? 0 : a === b ? 1 : 2;
    });
    // 32-bit integer helpers
    this.romStub('__mulsi3', (cpu) => Math.imul(cpu.ar(2) | 0, cpu.ar(3) | 0) >>> 0);
    this.romStub('__udivsi3', (cpu) => { const b = cpu.ar(3) >>> 0; return b === 0 ? 0 : Math.floor((cpu.ar(2) >>> 0) / b); });
    this.romStub('__umodsi3', (cpu) => { const b = cpu.ar(3) >>> 0; return b === 0 ? 0 : (cpu.ar(2) >>> 0) % b; });
    this.romStub('__divsi3', (cpu) => { const b = cpu.ar(3) | 0; const a = cpu.ar(2) | 0; return b === 0 ? 0 : ((a / b) | 0) >>> 0; });
    this.romStub('__modsi3', (cpu) => { const b = cpu.ar(3) | 0; const a = cpu.ar(2) | 0; return b === 0 ? 0 : (a % b) >>> 0; });
    this.romStub('__clzsi2', (cpu) => Math.clz32(cpu.ar(2)));
    this.romStub('__ctzsi2', (cpu) => { const v = cpu.ar(2) >>> 0; return v === 0 ? 32 : 31 - Math.clz32(v & -v); });
    this.romStub('__ffssi2', (cpu) => { const v = cpu.ar(2) >>> 0; return v === 0 ? 0 : 32 - Math.clz32(v & -v); });
    this.romStub('__popcountsi2', (cpu) => { let v = cpu.ar(2) >>> 0, n = 0; while (v) { v &= v - 1; n++; } return n; });
    this.romStub('__bswapsi2', (cpu) => { const v = cpu.ar(2) >>> 0; return (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24)) >>> 0; });
  }

  /** Register a Mask-ROM stub by its ESP-IDF symbol name. */
  romStub(name, fn) {
    const addr = ESP32S3_ROM_BY_NAME[name];
    if (addr === undefined) throw new Error(`unknown ROM symbol: ${name}`);
    this.romStubs.set(addr, fn);
    return addr;
  }

  /**
   * Call a guest function from inside an HLE stub (a callback the ROM would
   * have made the CPU run itself, e.g. the qsort comparator).  The caller's
   * architectural state is saved and restored around the call; execution stops
   * when control returns to a sentinel address.
   */
  callGuest(addr, args = [], maxInsns = 400000, onCpu = null) {
    const cpu = onCpu || this.cpu;
    const SENTINEL = 0x4005fff0;
    const saved = {
      pc: cpu.pc, wb: cpu.wb, ws: cpu.ws,
      sregs: cpu.sregs.slice(), regs: cpu.regs.slice(),
    };
    cpu.call(2, addr >>> 0, SENTINEL);
    // Windowed ABI: the callee's a2..a7 are the caller's a10..a15, and the
    // return value comes back in the same place (a10 of this frame).
    for (let i = 0; i < args.length; i++) cpu.setAr(10 + i, args[i] >>> 0);
    let n = 0;
    let result = 0;
    try {
      while (cpu.pc !== SENTINEL && n < maxInsns) { cpu.step(); n++; }
      result = cpu.ar(10) | 0;
    } finally {
      cpu.pc = saved.pc; cpu.wb = saved.wb; cpu.ws = saved.ws;
      cpu.sregs.set(saved.sregs);
      cpu.regs = saved.regs;
    }
    return result;
  }

  /** qsort(base, nmemb, size, cmp) with the comparator run on the emulated CPU. */
  _stubQsort(cpu) {
    const base = cpu.ar(2) >>> 0;
    const nmemb = cpu.ar(3) >>> 0;
    const size = cpu.ar(4) >>> 0;
    const cmp = cpu.ar(5) >>> 0;
    if (nmemb < 2 || size === 0) return undefined;
    const addrOf = (i) => (base + i * size) >>> 0;
    const swap = (i, j) => {
      const a = addrOf(i), b = addrOf(j);
      const tmp = [];
      for (let k = 0; k < size; k++) tmp.push(this.read8(a + k));
      for (let k = 0; k < size; k++) this.write8(a + k, this.read8(b + k));
      for (let k = 0; k < size; k++) this.write8(b + k, tmp[k]);
    };
    // Insertion sort: stable and cheap for the small tables the boot path sorts.
    for (let i = 1; i < nmemb; i++) {
      let j = i;
      while (j > 0 && this.callGuest(cmp, [addrOf(j - 1), addrOf(j)], 400000, cpu) > 0) {
        swap(j - 1, j);
        j--;
      }
    }
    return undefined;
  }
  /** call a ROM stub by address with positional args (a2..a5) */
  callStub(addr, args) {
    const cpu = this.cpu;
    const saved = [cpu.ar(2), cpu.ar(3), cpu.ar(4), cpu.ar(5)];
    cpu.setAr(2, args[0] >>> 0); cpu.setAr(3, (args[1] || 0) >>> 0);
    cpu.setAr(4, (args[2] || 0) >>> 0); cpu.setAr(5, (args[3] || 0) >>> 0);
    const stub = this.romStubs.get(addr);
    const ret = stub ? stub(cpu) : 0;
    for (let i = 0; i < 4; i++) cpu.setAr(2 + i, saved[i]);
    return ret >>> 0;
  }

  /** current CPU clock in MHz from SYSTEM_CPU_PER_CONF.CPUPERIOD_SEL */
  cpuFreqMHz() {
    const sel = this.sysregs[0x10 >>> 2] & 3;
    return sel === 2 ? 240 : sel === 1 ? 160 : 80;
  }

  readCString(addr) {
    let s = '';
    for (let i = 0; i < 4096; i++) {
      const b = this.read8(addr + i);
      if (b === 0) break;
      s += String.fromCharCode(b);
    }
    return s;
  }

  beforeStep(cpu) {
    const pc = cpu.pc;
    if (pc >= ESP32S3_MAP.ROM_BASE && pc < ESP32S3_MAP.ROM_BASE + ESP32S3_MAP.ROM_SIZE) {
      // Mask-ROM code is replaced by a host stub. CALLn stored the return
      // address in the callee's a0 slot and set PS.CALLINC; ROM routines have no
      // ENTRY instruction, so rotate the window here and pop it on return.
      const inc = cpu.callinc;
      // The window-overflow rule is enforced on the CALL itself (setAr in
      // call() throws when a8..a15 would land on a live window), so by the time
      // control reaches the ROM address the frame is guaranteed free — exactly
      // as after a successful ENTRY.
      // Stack arguments (7th onward) live at the *caller's* a1, which the
      // window rotation is about to hide from the stub.
      this.romCallerSp = cpu.ar(1);
      if (inc) cpu.windowEnter(inc);
      const stub = this.romStubs.get(pc);
      let ret;
      try {
        ret = stub ? stub(cpu) : 0;
      } catch (e) {
        // Count it: a stub that throws used to be indistinguishable from one
        // that returned 0, which hid the 64-bit shift bug for whole stages.
        this.stubErrors = (this.stubErrors || 0) + 1;
        this.lastStubError = { pc, name: ROM_SYMBOLS[pc] || 'unknown', message: e && e.message };
        ret = 0;
      }
      const ra = cpu.ar(0);
      if (ret !== undefined && ret !== null) {
        if (typeof ret === 'object' && ret.lo !== undefined) {
          // A double comes back in a2:a3 (lo, hi) -- the libgcc ABI for a
          // 64-bit float return.
          cpu.setAr(2, ret.lo >>> 0);
          cpu.setAr(3, ret.hi >>> 0);
        } else {
          cpu.setAr(2, ret >>> 0);
        }
      }
      if (inc) cpu.windowLeave(inc);
      // A stub may redirect control instead of returning to the caller
      // (the ROM longjmp entry restores a saved frame and jumps into it).
      const jumpTo = this.stubJumpTo;
      this.stubJumpTo = undefined;
      // CALLn stores only the low 30 bits plus the call size; the top two bits
      // of the return address come from the PC (the ROM call site region).
      // CALL0 stores the plain address.
      cpu.pc = jumpTo !== undefined ? jumpTo
        : (inc ? (((pc & 0xc0000000) | (ra & 0x3fffffff))) : ra) >>> 0;
      cpu.lastInsn = `rom:${ROM_SYMBOLS[pc] || '0x' + pc.toString(16)}`;
      cpu.insns++;
      cpu.cycles += 4;
      this.romCalls = (this.romCalls || 0) + 1;
      this.lastRomCall = { pc, name: ROM_SYMBOLS[pc] || 'unknown' };
      return { pc, text: cpu.lastInsn, len: 0 };
    }
    return null;
  }

  // =====================  execution  ==================================
  step(n = 1) {
    return this.cpu.run(n);
  }

  /**
   * Run both cores interleaved.  Each iteration retires one quantum on CPU0 and
   * one on CPU1, so `maxInsns` counts instructions *per core* and the
   * interleaving is identical whatever budget the caller asks for.  (Before
   * stage 16 CPU1's slice was `min(quantum, maxInsns - done)`, so a caller that
   * asked for 64 at a time never ran CPU1 at all -- the same image reached
   * 3,545 B of UART with 64K calls and 731 B with 64-instruction calls.)
   * A partial quantum left over between calls is carried in `_runDebt`, so
   * `run(32); run(32);` and `run(64)` execute the same thing.
   */
  run(maxInsns = 1_000_000) {
    const c0 = this.cpu;
    const c1 = this.cpu1;
    if (!c1) return c0.run(maxInsns);
    const quantum = 64;
    let target = (this._runDebt || 0) + maxInsns;
    let done = 0;
    let idleCpu0 = 0;
    while (done < target) {
      this._applyInputPulses();
      const q = Math.min(quantum, target - done);
      const a = c0.halted ? 0 : c0.run(q);
      if (c0.halted) idleCpu0 = 1;
      let b = 0;
      if (!c1.halted) {
        try {
          b = c1.run(q);
        } catch (e) {
          c1.halted = true;
          this.cpu1Trap = e.message || String(e);
          this.note(`CPU1 stopped: ${this.cpu1Trap}`);
        }
      } else if (idleCpu0) {
        break;
      }
      done += Math.max(a, b);
    }
    this._applyInputPulses();
    this._runDebt = Math.max(0, done - target);
    return done;
  }

  state() {
    const c = this.cpu;
    return {
      pc: c.pc,
      wb: c.wb,
      ws: c.ws,
      ps: c.ps,
      sar: c.getSreg(3),
      ar: c.windowRegs(),
      cycles: c.cycles,
      insns: c.insns,
      insn: c.lastInsn,
      insnPc: c.lastPc,
      halted: c.halted,
      haltReason: c.haltReason,
      lcd: this.st7789.state(),
      si4732: this.si4732.state(),
      uart: this.uartText().slice(-4000),
      wifi: this.wifi.state(),
      ble: this.ble.state(),
      pinmap: this.pinmap.toJSON(),
      stats: this.stats,
      image: this.loadReport,
    };
  }

  note(text) {
    this.events.push({ t: Date.now(), type: 'note', text });
    if (this.events.length > 200) this.events.shift();
  }
}

function looksMerged(u8) {
  // A merged flash image has a partition table at 0x8000 with at least two
  // consecutive, plausible 0xAA50 entries; an application image usually has
  // arbitrary bytes there.
  if (u8.length < 0x8200) return false;
  if (!(u8[0x8000] === 0xaa && u8[0x8001] === 0x50)) return false;
  let n = 0;
  for (let i = 0; i < 8; i++) {
    const o = 0x8000 + i * 32;
    if (!(u8[o] === 0xaa && u8[o + 1] === 0x50)) break;
    const size = (u8[o + 8] | (u8[o + 9] << 8) | (u8[o + 10] << 16) | (u8[o + 11] << 24)) >>> 0;
    const off = (u8[o + 4] | (u8[o + 5] << 8) | (u8[o + 6] << 16) | (u8[o + 7] << 24)) >>> 0;
    if (size === 0 || off >= u8.length) break;
    n++;
  }
  return n >= 2;
}

function readU32(u8, o) {
  return (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0;
}

function writeU32(u8, o, v) {
  u8[o] = v & 0xff;
  u8[o + 1] = (v >>> 8) & 0xff;
  u8[o + 2] = (v >>> 16) & 0xff;
  u8[o + 3] = (v >>> 24) & 0xff;
}

/** tiny printf for the ROM stub: %s %d %u %x %X %p %c %% */
function formatPrintf(fmt, args, readStr) {
  let out = '';
  let ai = 0;
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch !== '%') { out += ch; continue; }
    let spec = fmt[++i];
    let width = '';
    while (spec && /[0-9\-+l]/.test(spec)) { width += spec; spec = fmt[++i]; }
    if (!spec) break;
    const arg = () => (args[ai++] ?? 0) >>> 0;
    switch (spec) {
      case '%': out += '%'; break;
      case 'c': out += String.fromCharCode(arg() & 0xff); break;
      case 's': out += readStr(arg()); break;
      case 'd': case 'i': out += String((arg() | 0)); break;
      case 'u': out += String(arg()); break;
      case 'x': out += arg().toString(16); break;
      case 'X': out += arg().toString(16).toUpperCase(); break;
      case 'p': out += '0x' + arg().toString(16); break;
      default: out += '%' + spec;
    }
  }
  return out;
}

/** store a 64-bit value at a DRAM address (used by __udivmoddi4's remainder). */
function utility_w64(soc, addr, v) {
  const u = BigInt.asUintN(64, v);
  soc.write32(addr, Number(u & 0xffffffffn) >>> 0);
  soc.write32(addr + 4, Number((u >> 32n) & 0xffffffffn) >>> 0);
}
