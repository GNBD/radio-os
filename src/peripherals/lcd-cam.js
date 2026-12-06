// ESP32-S3 LCD_CAM (0x60041000) 8-bit 8080 parallel LCD + GDMA (0x6003F000).
//
// ATS-Mini V4 does not drive its ST7789/GC9307 over SPI: LovyanGFX programs
// LCD_CAM for i80 (8080-series) output and feeds pixel data through a GDMA
// descriptor chain.  This module models exactly the parts such a driver
// touches:
//
//   * LCD_CAM register bank (clock / cmd / ctrl / user / misc / afifo)
//   * the 8080 bus itself: RS(D/C), WR, CS, RD, RST and D0..D7
//   * GDMA IN channels: DMADESC chain walk, byte push, EOF interrupt/status
//
// Two ways data reaches the panel:
//   1. hardware path - LCD_CAM pulls the byte stream from GDMA and drives the
//      8080 bus (what LovyanGFX / esp_lcd_panel_io_i80 do);
//   2. software path - a driver toggles WR from GPIO (bit-banged 8080), which
//      is also how the sample firmware exercises the bus.
//
// Both end up in the same ST7789 model, so the emulator's screen shows what
// the firmware drew regardless of which route it took.

/** LCD_CAM register offsets (esp32s3/lcd_cam_struct.h). */
export const LCD_CAM = {
  LCD_CLOCK: 0x00,
  LCD_CMD: 0x04,
  LCD_CTRL: 0x08,
  LCD_CTRL1: 0x0c,
  LCD_CTRL2: 0x10,
  LCD_RGB_YUV: 0x14,
  LCD_USER: 0x18,
  LCD_MISC: 0x1c,
  LCD_AFIFO: 0x20,
  LCD_MEM: 0x60,
  LC_DMA_INT_ENA: 0x64,
  LC_DMA_INT_CLR: 0x68,
  LC_DMA_INT_RAW: 0x6c,
  LC_DMA_INT_ST: 0x70,
  LCD_CTRL_REG: 0x74,
};

/** GDMA per-channel register block (in channel n at n * 0x60). */
export const GDMA = {
  IN_CONF0: 0x00,
  IN_CONF1: 0x04,
  IN_INT_RAW: 0x08,
  IN_INT_ST: 0x0c,
  IN_INT_ENA: 0x10,
  IN_INT_CLR: 0x14,
  IN_LINK: 0x20,
  IN_PERI_SEL: 0x38,
  IN_CONF0_CH: 0x60,
  OUT_CONF0: 0x3c,
  OUT_LINK: 0x5c,
  OUT_INT_RAW: 0x44,
  OUT_INT_CLR: 0x50,
  OUT_CONF0_CH: 0x60,
};

const BIT = (n) => (1 << n) >>> 0;

export class LcdCam {
  /**
   * @param {object} opt
   * @param {object} opt.panel   ST7789 (or compatible) panel model
   * @param {object} opt.pins    {wr, rd, dc, cs, rst, bl, d0..d7}
   * @param {object} opt.bus     {read32, write32, read8} memory access for GDMA
   */
  constructor(opt = {}) {
    this.panel = opt.panel || null;
    this.pins = opt.pins || {};
    this.bus = opt.bus || null;
    this.regs = new Uint32Array(0x100 / 4);
    this.gdma = new Uint32Array(0x400 / 4);
    this.intRaw = 0;      // LCD_CAM DMA interrupt raw bits
    this.chInt = new Uint32Array(8);
    this.chIntEna = new Uint32Array(8);
    this.chIntClr = new Uint32Array(8);
    this.running = false;
    this.transfers = 0;   // completed LCD_CAM frames
    this.bytesSent = 0;   // bytes pushed to the panel by the hardware path
    this.descCount = 0;
    this.log = [];
    this.state = {
      dc: 0, cs: 1, wr: 1, rd: 1,
      data: 0,
      lastWriteSample: 0,
      bitBangBytes: 0,
      lastCmd: -1,
    };
    // pin -> role lookup
    this.roleByPin = new Map();
    for (const [role, pin] of Object.entries(this.pins)) {
      if (typeof pin === 'number' && pin >= 0) this.roleByPin.set(pin, role);
    }
  }

  // ---------------------------------------------------------------- GPIO
  /** Called by the SoC whenever a GPIO output level changes. */
  setPin(pin, level) {
    const role = this.roleByPin.get(pin);
    if (!role) return;
    const st = this.state;
    if (role === 'wr') {
      const prev = st.wr;
      st.wr = level;
      if (prev === 0 && level === 1) this._wrRising();
      return;
    }
    if (role === 'dc') { st.dc = level; if (this.panel) this.panel.setDC(level); return; }
    if (role === 'cs') { st.cs = level; if (this.panel) this.panel.setCS(level); this._csChanged(level); return; }
    if (role === 'rd') { st.rd = level; return; }
    if (role === 'rst') { st.rst = level; return; }
    if (role.startsWith('d')) {
      const bit = +role.slice(1);
      if (bit >= 0 && bit <= 7) {
        if (level) st.data |= BIT(bit);
        else st.data &= ~BIT(bit);
      }
    }
  }

  _csChanged(level) {
    // A CS edge ends an i80 command phase in bit-banged drivers.
    if (level === 1 && this.state.bitBangBytes) {
      this.transfers++;
      this.state.bitBangBytes = 0;
    }
  }

  /** software 8080 write: sample D0..D7 on the WR rising edge */
  _wrRising() {
    const st = this.state;
    if (st.cs !== 0) return; // only when the panel is selected
    st.lastWriteSample = st.data & 0xff;
    st.bitBangBytes++;
    if (this.panel) this.panel.writeByte(st.lastWriteSample);
  }

  // ------------------------------------------------------------ register IO
  read(off) {
    switch (off) {
      case LCD_CAM.LC_DMA_INT_RAW: return this.intRaw >>> 0;
      case LCD_CAM.LC_DMA_INT_ST: return (this.intRaw & this.regs[LCD_CAM.LC_DMA_INT_ENA >>> 2]) >>> 0;
      case LCD_CAM.LCD_USER: return this.regs[off >>> 2] & ~BIT(24); // start self-clears
      default: return this.regs[off >>> 2] >>> 0;
    }
  }

  write(off, v) {
    v >>>= 0;
    this.regs[off >>> 2] = v;
    if (off === LCD_CAM.LC_DMA_INT_CLR) {
      this.intRaw &= ~v;
      this.regs[LCD_CAM.LC_DMA_INT_CLR >>> 2] = 0;
      return;
    }
    if (off === LCD_CAM.LCD_USER) {
      // LCD_LCD_START (bit 24): run one 8080 transfer (command + DMA data).
      if (v & BIT(24)) this._startTransfer();
      if (v & BIT(25)) this.panel && (this.panel.ramwrActive = false); // LCD_RESET
      return;
    }
  }

  readGdma(off) {
    const ch = (off / GDMA.IN_CONF0_CH) | 0;
    const base = ch * GDMA.IN_CONF0_CH;
    const rel = off - base;
    if (rel === GDMA.IN_INT_RAW) return this.chInt[ch] >>> 0;
    if (rel === GDMA.IN_INT_ST) return (this.chInt[ch] & this.chIntEna[ch]) >>> 0;
    if (rel === GDMA.IN_INT_ENA) return this.chIntEna[ch] >>> 0;
    return this.gdma[off >>> 2] >>> 0;
  }

  writeGdma(off, v) {
    v >>>= 0;
    this.gdma[off >>> 2] = v;
    const ch = (off / GDMA.IN_CONF0_CH) | 0;
    const rel = off - ch * GDMA.IN_CONF0_CH;
    if (rel === GDMA.IN_INT_CLR) { this.chInt[ch] &= ~v; this.gdma[off >>> 2] = 0; return; }
    if (rel === GDMA.IN_INT_ENA) { this.chIntEna[ch] = v & 0x3f; return; }
    if (rel === GDMA.IN_LINK) {
      // A driver writes the first descriptor address, then starts the LCD.
      this.gdmaLink = v;
    }
  }

  // ------------------------------------------------------- 8080 transfer
  _startTransfer() {
    const cmdReg = this.regs[LCD_CAM.LCD_CMD >>> 2];
    const cmd = cmdReg & 0xff;
    const hasCmd = (cmdReg & BIT(31)) === 0; // LCD_CMD_UPDATE / CMD_VALUE valid
    const st = this.state;
    this.running = true;
    this.transfers++;
    if (this.panel) {
      if (hasCmd) {
        this.panel.setDC(0);
        this.panel.writeByte(cmd);
        this.state.lastCmd = cmd;
      }
      this.panel.setDC(1);
      this.panel.startCommand();
      this.panel.ramwrActive = true;
    }
    const sent = this._runGdma();
    this.bytesSent += sent;
    this.running = false;
    // Raised when the DMA descriptor chain ended with EOF.
    this.intRaw |= BIT(0) | BIT(1);
    this.chInt[0] |= 0x2 | 0x1; // in_suc_eof | in_done
  }

  /**
   * Walk the GDMA IN descriptor chain for channel 0 and push every byte to the
   * panel.  DMADESC layout (ESP32-S3): dw0 = size[11:0] | length[23:12] |
   * err_eof[28] ... owner[31]; dw1 = buffer address; dw2 = next descriptor.
   */
  _runGdma() {
    if (!this.bus || !this.gdmaLink) return 0;
    let desc = this.gdmaLink >>> 0;
    let guard = 0;
    let sent = 0;
    while (desc && guard++ < 4096) {
      const dw0 = this.bus.read32(desc) >>> 0;
      const buf = this.bus.read32(desc + 4) >>> 0;
      const next = this.bus.read32(desc + 8) >>> 0;
      const size = dw0 & 0xfff;
      const len = (dw0 >>> 12) & 0xfff;
      const n = size && size < len ? size : len;
      for (let i = 0; i < n; i++) {
        const b = this.bus.read8(buf + i) & 0xff;
        if (this.panel) this.panel.writeByte(b);
        sent++;
      }
      this.descCount++;
      const eof = (dw0 & BIT(28)) !== 0 || next === 0;
      // consumer bit: the DMA clears owner (bit 31) when the descriptor is done
      this.bus.write32(desc, dw0 & ~BIT(31));
      if (eof) break;
      desc = next >>> 0;
    }
    this.gdmaLink = 0;
    return sent;
  }

  stateJSON() {
    return {
      transfers: this.transfers,
      bytesSent: this.bytesSent,
      descCount: this.descCount,
      bitBangBytes: this.state.bitBangBytes,
      lastCmd: this.state.lastCmd,
      intRaw: this.intRaw,
    };
  }
}
