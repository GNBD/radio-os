// ESP32-S3 SoC: memory map, flash/MMU, peripheral bus, Mask-ROM HLE.
//
// This is a stage-1 system model.  It executes real Xtensa LX7 code out of
// IRAM and flash-mapped IROM, provides the peripherals a display / radio
// firmware touches on the bus (UART0, GPIO, SPI2, I2C0) and tolerates writes to
// registers it does not model so that init code does not wedge.  Interrupts,
// timers, DMA and the RF PHY are not modelled (see README).

import { XtensaCPU, CpuTrap } from '../cpu/xtensa.js';
import { ST7789 } from '../peripherals/st7789.js';
import { SI4732 } from '../peripherals/si4732.js';
import { VirtualWifi, VirtualBle } from '../peripherals/wireless.js';
import { PinMap } from '../peripherals/pinmap.js';
import { parseImage, parsePartitions, findAppPartition, classify } from './image.js';

export const ESP32S3_MAP = {
  DROM_BASE: 0x3c000000,
  DROM_SIZE: 0x800000,
  IROM_BASE: 0x42000000,
  IROM_SIZE: 0x800000,
  DRAM_BASE: 0x3fc88000,
  DRAM_SIZE: 0x80000, // 512 KiB internal SRAM
  IRAM_BASE: 0x40370000,
  ROM_BASE: 0x40000000,
  ROM_SIZE: 0x60000,
  RTC_SLOW: 0x50000000,
  RTC_SLOW_SIZE: 0x2000,
};

const P = {
  UART0: 0x60000000,
  UART1: 0x60010000,
  GPIO: 0x60004000,
  RTC_CNTL: 0x60008000,
  IO_MUX: 0x60009000,
  I2C0: 0x60013000,
  I2C1: 0x60027000,
  SPI2: 0x60024000,
  SPI3: 0x60025000,
  SYSTIMER: 0x60023000,
  TIMG0: 0x6001f000,
  TIMG1: 0x60020000,
  I2S0: 0x6001d000,
  WIFI_CTRL: 0x600a0000, // virtual control block documented in README
};

/** Mask-ROM addresses (ESP32-S3, from ESP-IDF esp_rom/esp32s3/ld/esp32s3.rom.ld). */
export const ROM_SYMBOLS = {
  0x400005d0: 'ets_printf',
  0x40000600: 'ets_delay_us',
  0x40000648: 'uart_tx_one_char',
  0x40000654: 'uart_tx_one_char2',
  0x40000660: 'uart_rx_one_char',
  0x4000066c: 'uart_rx_one_char_block',
  0x4000186c: 'Cache_Disable_ICache',
  0x40001878: 'Cache_Enable_ICache',
  0x40001b60: 'ets_intr_lock',
  0x40001b6c: 'ets_intr_unlock',
  0x40001ba8: 'xthal_memcpy',
  0x400014d0: 'atoi',
  // libc, from ESP-IDF components/esp_rom/esp32s3/ld/esp32s3.rom.libc.ld
  0x400011e8: 'memset',
  0x400011f4: 'memcpy',
  0x40001200: 'memmove',
  0x4000120c: 'memcmp',
  0x40001218: 'strcpy',
  0x40001224: 'strncpy',
  0x40001230: 'strcmp',
  0x4000123c: 'strncmp',
  0x40001248: 'strlen',
  0x40001260: 'bzero',
  0x4000138c: 'strchr',
  0x400013f8: 'strnlen',
  0x40001458: 'abs',
  0x40000b70: 'spi_flash_read',
  0x4000057c: 'rtc_get_reset_reason',
  0x40001884: 'Cache_Disable_DCache',
  0x40001890: 'Cache_Enable_DCache',
  0x40000aec: 'spi_flash_attach',
};

export class ESP32S3 {
  constructor(opts = {}) {
    this.opts = opts;
    this.flash = new Uint8Array(opts.flashSize || 16 * 1024 * 1024);
    this.flashUsed = 0;
    this.dram = new Uint8Array(ESP32S3_MAP.DRAM_SIZE);
    this.rtcSlow = new Uint8Array(ESP32S3_MAP.RTC_SLOW_SIZE);

    this.st7789 = new ST7789({ width: 320, height: 170 });
    this.si4732 = new SI4732();
    this.wifi = new VirtualWifi();
    this.ble = new VirtualBle();
    this.pinmap = new PinMap(opts.pinPreset || 'v3');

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
    this.spiRegs = new Uint32Array(0x1000 / 4);
    this.spiLog = [];
    this.i2cRegs = new Uint32Array(0x1000 / 4);
    this.i2cData = [];
    this.i2cRead = [];
    this.i2cAddr7 = 0;
    this.uartRegs = new Uint32Array(0x1000 / 4);
    this.stray = new Uint32Array(0x1000 / 4);

    this.mmio = new Map();
    this.romStubs = new Map();
    this._installMmio();
    this._installRomStubs();

    this.mmu = { drom: new Map(), irom: new Map() }; // page index -> flash byte offset
    this.cpu = new XtensaCPU(this, opts.cpu || {});
    this.image = null;
    this.bootMode = 'idle';
    this.entry = 0;
    this.loadReport = null;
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
    this.mmu.drom.clear();
    this.mmu.irom.clear();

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
    this.cpu.setAr(1, 0x3fcf0000); // a reasonable initial stack (firmware sets its own)
    this.cpu.setAr(2, 0);
    this.loadReport = report;
    this.image = img;
    this.note(`loaded ${img.label}: entry 0x${img.entry.toString(16)}, ${img.segments.length} segments`);
    return report;
  }

  _loadAppImage(u8, fileOff, flashOff, label) {
    const img = parseImage(u8, fileOff);
    const out = { ...img, label, flashOff, segments: [] };
    for (const seg of img.segments) {
      const kind = classify(seg.addr);
      const rec = { addr: seg.addr, len: seg.len, kind, fileOff: seg.fileOff };
      if (kind === 'DROM (flash, mmu)' || kind === 'IROM (flash, mmu)') {
        // map 64 KiB pages from flash to the virtual range
        const pages = Math.ceil(seg.len / 0x10000);
        const map = kind.startsWith('DROM') ? this.mmu.drom : this.mmu.irom;
        const basePage = kind.startsWith('DROM')
          ? (seg.addr - ESP32S3_MAP.DROM_BASE) >> 16
          : (seg.addr - ESP32S3_MAP.IROM_BASE) >> 16;
        const flashBase = (flashOff + seg.fileOff) & ~0xffff;
        for (let i = 0; i < pages; i++) map.set(basePage + i, flashBase + i * 0x10000);
        rec.mappedPages = pages;
      } else {
        const dst = this.addrToLocal(seg.addr, seg.len);
        if (dst) dst.set(seg.data);
        rec.loaded = !!dst;
      }
      out.segments.push(rec);
    }
    return out;
  }

  addrToLocal(addr, len = 1) {
    const M = ESP32S3_MAP;
    if (addr >= M.DRAM_BASE && addr + len <= M.DRAM_BASE + M.DRAM_SIZE) {
      return this.dram.subarray(addr - M.DRAM_BASE);
    }
    if (addr >= M.IRAM_BASE && addr + len <= M.IRAM_BASE + M.DRAM_SIZE) {
      return this.dram.subarray(addr - M.IRAM_BASE);
    }
    if (addr >= M.RTC_SLOW && addr + len <= M.RTC_SLOW + M.RTC_SLOW_SIZE) {
      return this.rtcSlow.subarray(addr - M.RTC_SLOW);
    }
    return null;
  }

  reset() {
    this.cpu.reset(0);
    this.st7789 = new ST7789({ width: 320, height: 170 });
    this.gpio.out = 0; this.gpio.out1 = 0; this.gpio.enable = 0; this.gpio.enable1 = 0;
    this.i2cData = []; this.i2cRead = [];
    this.spiRegs.fill(0);
    this.uartRegs.fill(0);
    this.i2cRegs.fill(0);
    this.bootMode = 'idle';
    this.image = null;
  }

  // =====================  memory bus  =================================
  read8(addr) {
    const M = ESP32S3_MAP;
    if (addr >= M.DRAM_BASE && addr < M.DRAM_BASE + M.DRAM_SIZE) return this.dram[addr - M.DRAM_BASE];
    if (addr >= M.IRAM_BASE && addr < M.IRAM_BASE + M.DRAM_SIZE) return this.dram[addr - M.IRAM_BASE];
    if (addr >= M.DROM_BASE && addr < M.DROM_BASE + M.DROM_SIZE) return this._flashRead(addr, M.DROM_BASE, this.mmu.drom);
    if (addr >= M.IROM_BASE && addr < M.IROM_BASE + M.IROM_SIZE) return this._flashRead(addr, M.IROM_BASE, this.mmu.irom);
    if (addr >= M.ROM_BASE && addr < M.ROM_BASE + M.ROM_SIZE) return 0; // ROM code is HLE'd, data reads return 0
    if (addr >= M.RTC_SLOW && addr < M.RTC_SLOW + M.RTC_SLOW_SIZE) return this.rtcSlow[addr - M.RTC_SLOW];
    if (addr >= 0x60000000 && addr < 0x60100000) return this._mmioRead(addr) & 0xff;
    this.stats.unmappedReads++;
    return 0;
  }

  read16(addr) {
    return this.read8(addr) | (this.read8(addr + 1) << 8);
  }

  read32(addr) {
    const M = ESP32S3_MAP;
    if ((addr & 3) === 0) {
      if (addr >= M.DRAM_BASE && addr + 4 <= M.DRAM_BASE + M.DRAM_SIZE) return readU32(this.dram, addr - M.DRAM_BASE);
      if (addr >= M.IRAM_BASE && addr + 4 <= M.IRAM_BASE + M.DRAM_SIZE) return readU32(this.dram, addr - M.IRAM_BASE);
      if (addr >= 0x60000000 && addr < 0x60100000) return this._mmioRead(addr) >>> 0;
    }
    return (this.read8(addr) | (this.read8(addr + 1) << 8) | (this.read8(addr + 2) << 16) | (this.read8(addr + 3) << 24)) >>> 0;
  }

  write8(addr, v) {
    const M = ESP32S3_MAP;
    v &= 0xff;
    if (addr >= M.DRAM_BASE && addr < M.DRAM_BASE + M.DRAM_SIZE) { this.dram[addr - M.DRAM_BASE] = v; return; }
    if (addr >= M.IRAM_BASE && addr < M.IRAM_BASE + M.DRAM_SIZE) { this.dram[addr - M.IRAM_BASE] = v; return; }
    if (addr >= M.RTC_SLOW && addr < M.RTC_SLOW + M.RTC_SLOW_SIZE) { this.rtcSlow[addr - M.RTC_SLOW] = v; return; }
    if (addr >= 0x60000000 && addr < 0x60100000) { this._mmioWrite(addr, v, 0xff); return; }
    if (addr >= M.DROM_BASE && addr < M.DROM_BASE + M.DROM_SIZE) return; // flash window is read-only
    if (addr >= M.IROM_BASE && addr < M.IROM_BASE + M.IROM_SIZE) return;
    this.stats.unmappedWrites++;
  }

  write16(addr, v) {
    // MMIO registers are 32-bit; merge through a read-modify-write
    if (addr >= 0x60000000 && addr < 0x60100000) {
      const mask = 0xffff << ((addr & 3) * 8);
      const cur = this._mmioRead(addr & ~3);
      this._mmioWrite(addr & ~3, (cur & ~mask) | ((v & 0xffff) << ((addr & 3) * 8)), 0xffffffff);
      return;
    }
    this.write8(addr, v & 0xff);
    this.write8(addr + 1, (v >> 8) & 0xff);
  }

  write32(addr, v) {
    const M = ESP32S3_MAP;
    v >>>= 0;
    if ((addr & 3) === 0) {
      if (addr >= M.DRAM_BASE && addr + 4 <= M.DRAM_BASE + M.DRAM_SIZE) { writeU32(this.dram, addr - M.DRAM_BASE, v); return; }
      if (addr >= M.IRAM_BASE && addr + 4 <= M.IRAM_BASE + M.DRAM_SIZE) { writeU32(this.dram, addr - M.IRAM_BASE, v); return; }
      if (addr >= 0x60000000 && addr < 0x60100000) { this._mmioWrite(addr, v, 0xffffffff); return; }
    }
    this.write8(addr, v & 0xff);
    this.write8(addr + 1, (v >>> 8) & 0xff);
    this.write8(addr + 2, (v >>> 16) & 0xff);
    this.write8(addr + 3, (v >>> 24) & 0xff);
  }

  _flashRead(addr, base, map) {
    const page = (addr - base) >> 16;
    const off = map.get(page);
    if (off === undefined) return 0xff;
    const idx = off + (addr & 0xffff);
    return idx < this.flash.length ? this.flash[idx] : 0xff;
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
    this.mmio.set(P.WIFI_CTRL >>> 12, {
      read: (o) => this._wirelessRead(o),
      write: (o, v) => this._wirelessWrite(o, v),
    });
    // tolerated register blocks (timers, RTC, IO_MUX, I2S, SPI3, I2C1, systimer)
    for (const base of [P.RTC_CNTL, P.IO_MUX, P.SYSTIMER, P.TIMG0, P.TIMG1, P.I2S0, P.SPI3, P.I2C1]) {
      this.mmio.set(base >>> 12, {
        read: (o) => this.stray[o >>> 2] >>> 0,
        write: (o, v) => { this.stray[o >>> 2] = v >>> 0; },
      });
    }
  }

  _mmioRead(addr) {
    const blk = this.mmio.get(addr >>> 12);
    if (!blk) {
      this.stats.unmappedReads++;
      return 0;
    }
    return blk.read(addr & 0xfff) >>> 0;
  }

  _mmioWrite(addr, v, mask) {
    const blk = this.mmio.get(addr >>> 12);
    if (!blk) {
      this.stats.unmappedWrites++;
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

  setGpioInput(pin, val) {
    if (pin < 0) return;
    if (pin < 32) {
      this.gpio.in = val ? (this.gpio.in | (1 << pin)) : (this.gpio.in & ~(1 << pin));
    } else {
      const b = pin - 32;
      this.gpio.in1 = val ? (this.gpio.in1 | (1 << b)) : (this.gpio.in1 & ~(1 << b));
    }
  }

  _applyGpio() {
    const dc = this.pinmap.get('lcd.dc');
    const cs = this.pinmap.get('lcd.cs');
    if (dc !== undefined) this.st7789.setDC(this.gpioLevel(dc));
    if (cs !== undefined) this.st7789.setCS(this.gpioLevel(cs));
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
  _i2cReadReg(o) {
    if (o === 0x1c) { // DATA
      return this.i2cRead.length ? this.i2cRead.shift() : 0;
    }
    if (o === 0x04) return this.i2cRegs[0x04 >>> 2] & ~(1 << 5); // TRANS_START self-clearing
    if (o === 0x14) return 0; // FIFO status
    return this.i2cRegs[o >>> 2] >>> 0;
  }

  _i2cWriteReg(o, v) {
    v >>>= 0;
    const regs = this.i2cRegs;
    if (o === 0x1c) { // DATA
      this.i2cData.push(v & 0xff);
      return;
    }
    if (o === 0x10) { // SLAVE_ADDR
      regs[0x10 >>> 2] = v;
      const raw = (v >> 1) & 0x7f;
      this.i2cAddr7 = raw;
      return;
    }
    if (o === 0x04) {
      regs[0x04 >>> 2] = v;
      if (v & (1 << 5)) this._i2cExecute();
      return;
    }
    if (o >= 0x58 && o < 0x58 + 16 * 4) { regs[o >>> 2] = v; return; }
    regs[o >>> 2] = v;
  }

  i2cTarget() {
    // accept both 0x11 and 0x63 (address-strapping variants of the SI4732)
    const a = this.i2cAddr7;
    if (a === this.si4732.addr7 || a === 0x11 || a === 0x63) return this.si4732;
    return null;
  }

  _i2cExecute() {
    const regs = this.i2cRegs;
    const dev = this.i2cTarget();
    let acked = true;
    let reading = false;
    if (!dev) {
      // no device at this address: fail the transaction
      this.events.push({ t: Date.now(), type: 'i2c', text: `no ACK from 0x${this.i2cAddr7.toString(16)}` });
    }
    for (let i = 0; i < 16; i++) {
      const cmd = regs[(0x58 >>> 2) + i] >>> 0;
      const op = (cmd >> 11) & 7;
      if (op === 4) break; // END
      if (op === 0) { // RSTART
        reading = true;
        if (dev) dev.prepareRead();
        continue;
      }
      if (op === 2) { // STOP
        if (dev) dev.stop();
        reading = false;
        continue;
      }
      const count = (cmd & 0xff) || 1;   // byte_num field
      if (op === 1) { // WRITE n bytes from the data FIFO
        for (let k = 0; k < count && this.i2cData.length; k++) {
          const b = this.i2cData.shift();
          if (dev && !reading) dev.writeByte(b);
        }
        continue;
      }
      if (op === 3) { // READ n bytes
        if (dev) {
          if (!reading) { reading = true; dev.prepareRead(); }
          for (let k = 0; k < count; k++) this.i2cRead.push(dev.readByte());
        } else {
          for (let k = 0; k < count; k++) this.i2cRead.push(0xff);
        }
        continue;
      }
      if (op === 6) { // RSTART variant (see TRM: 6 = RSTART on some parts)
        reading = true;
        if (dev) dev.prepareRead();
      }
    }
    regs[0x04 >>> 2] &= ~(1 << 5);
    regs[0x20 >>> 2] |= acked ? 0 : (1 << 4);
    this.i2cData.length = 0;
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

  // =====================  Mask ROM HLE  ===============================
  _installRomStubs() {
    this.romStubs.set(0x400005d0, (cpu) => { // ets_printf
      const fmt = cpu.ar(2);
      const args = [cpu.ar(3), cpu.ar(4), cpu.ar(5), cpu.ar(6)];
      const s = this.readCString(fmt);
      const out = formatPrintf(s, args, (a) => this.readCString(a));
      for (const ch of out) this.uartTx(ch.charCodeAt(0) & 0xff);
      return out.length;
    });
    this.romStubs.set(0x40000648, (cpu) => { this.uartTx(cpu.ar(2) & 0xff); return 0; }); // uart_tx_one_char
    this.romStubs.set(0x40000654, (cpu) => { this.uartTx(cpu.ar(2) & 0xff); return 0; }); // uart_tx_one_char2
    this.romStubs.set(0x40000660, () => 0); // uart_rx_one_char
    this.romStubs.set(0x4000066c, () => 0); // uart_rx_one_char_block
    this.romStubs.set(0x40000600, () => 0); // ets_delay_us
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
      if (inc) {
        cpu.wb = (cpu.wb + inc) & 0xf;
        cpu.ws |= (1 << cpu.wb) & 0xffff;
      }
      const stub = this.romStubs.get(pc);
      let ret;
      try {
        ret = stub ? stub(cpu) : 0;
      } catch (e) {
        ret = 0;
      }
      const ra = cpu.ar(0);
      cpu.setAr(2, (ret === null || ret === undefined ? 0 : ret) >>> 0);
      if (inc) cpu.wb = (cpu.wb - inc) & 0xf;
      cpu.pc = ra >>> 0;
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

  run(maxInsns = 1_000_000) {
    return this.cpu.run(maxInsns);
  }

  state() {
    const c = this.cpu;
    return {
      pc: c.pc,
      wb: c.wb,
      ws: c.ws,
      ps: c.ps,
      sar: c.getSreg(3),
      ar: Array.from(c.regs),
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
