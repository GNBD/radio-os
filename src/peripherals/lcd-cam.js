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

/**
 * LCD_CAM register offsets (esp32s3/lcd_cam_struct.h, IDF v5.5).
 *
 * The block opens with the camera registers (CAM_CTRL 0x04, CAM_CTRL1 0x08,
 * CAM_RGB_YUV 0x0c), so the LCD registers sit one slot lower than a naive
 * "clock, cmd, ctrl, ..." layout suggests:
 *   0x00 LCD_CLOCK   0x10 LCD_RGB_YUV  0x14 LCD_USER   0x18 LCD_MISC
 *   0x1c LCD_CTRL    0x20 LCD_CTRL1    0x24 LCD_CTRL2  0x28 LCD_CMD_VAL
 *   0x64 INT_ENA     0x68 INT_RAW      0x6c INT_ST     0x70 INT_CLR
 * Stage 17 found the old map four bytes off (LCD_USER modelled at 0x18,
 * INT_RAW at 0x6c): the real firmware writes LCD_START to 0x14 and then polls
 * the TRANS_DONE status at 0x6c, so it spun forever on a transfer that never
 * started and an interrupt that never arrived.
 */
export const LCD_CAM = {
  LCD_CLOCK: 0x00,
  CAM_CTRL: 0x04,
  CAM_CTRL1: 0x08,
  CAM_RGB_YUV: 0x0c,
  LCD_RGB_YUV: 0x10,
  LCD_USER: 0x14,
  LCD_MISC: 0x18,
  LCD_CTRL: 0x1c,
  LCD_CTRL1: 0x20,
  LCD_CTRL2: 0x24,
  LCD_CMD_VAL: 0x28,
  LCD_DLY_MODE: 0x30,
  // peripheral interrupt set (lcd_cam_reg.h 0x64..0x70)
  LC_DMA_INT_ENA: 0x64,
  LC_DMA_INT_RAW: 0x68,
  LC_DMA_INT_ST: 0x6c,
  LC_DMA_INT_CLR: 0x70,
};

/** LCD_USER bits (lcd_cam_reg.h LCD_CAM_LCD_USER_REG). */
export const LCD_USER = {
  DOUT_CYCLELEN: 0x00001fff,
  ALWAYS_OUT_EN: 1 << 13,
  UPDATE: 1 << 20,   // "update LCD registers", clears itself
  BIT_ORDER: 1 << 21,
  BYTE_ORDER: 1 << 22,
  TWO_BYTE_EN: 1 << 23,
  DOUT: 1 << 24,
  DUMMY: 1 << 25,
  CMD: 1 << 26,
  START: 1 << 27,
  RESET: 1 << 28,
  CMD_2_CYCLE_EN: 1 << 31,
};

/** LC_DMA_INT_* bits. */
export const LCD_CAM_INT = {
  LCD_VSYNC: 1 << 0,
  LCD_TRANS_DONE: 1 << 1,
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
    this.gdmaLinkCh = new Uint32Array(8);
    this.gdmaChannel = 0;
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
      case LCD_CAM.LC_DMA_INT_ST:
        return (this.intRaw & this.regs[LCD_CAM.LC_DMA_INT_ENA >>> 2]) >>> 0;
      case LCD_CAM.LCD_USER:
        // LCD_START and LCD_UPDATE are cleared by hardware once the transfer
        // has been issued, so a read-back never shows them set.
        return (this.regs[off >>> 2] & ~(LCD_USER.START | LCD_USER.UPDATE)) >>> 0;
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
      // LCD_START (bit 27): run one 8080 transfer.  The phases come from the
      // bits the driver set in the same write: LCD_CMD sends LCD_CMD_VAL,
      // LCD_DOUT streams the GDMA descriptors, LCD_RESET resets the block.
      if (v & LCD_USER.RESET) {
        if (this.panel) this.panel.ramwrActive = false;
        this.intRaw = 0;
      }
      if (v & LCD_USER.START) this._startTransfer(v);
      // START and UPDATE are cleared by hardware after the transfer is issued.
      this.regs[off >>> 2] &= ~(LCD_USER.START | LCD_USER.UPDATE);
      return;
    }
  }

  readGdma(off) {
    const ch = (off / GDMA.IN_CONF0_CH) | 0;
    const rel = off - ch * GDMA.IN_CONF0_CH;
    if (rel === GDMA.IN_INT_RAW) return this.chInt[ch] >>> 0;
    if (rel === GDMA.IN_INT_ST) return (this.chInt[ch] & this.chIntEna[ch]) >>> 0;
    if (rel === GDMA.IN_INT_ENA) return this.chIntEna[ch] >>> 0;
    if (rel === GDMA.IN_LINK) {
      // PARK (bit 24) reads 1 when the descriptor FSM is idle.
      return ((this.gdma[off >>> 2] & 0xfffff) | (1 << 24)) >>> 0;
    }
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
      // INLINK_ADDR is only the 20 least significant bits of the descriptor
      // address (gdma_reg.h: "stores the 20 least significant bits"); the
      // upper bits are the internal-RAM window.  Taking the written value as
      // the address (0x2EB638) made the walk read zeros while the real
      // descriptor sat at 0x3FCEB638.  Each channel keeps its own link.
      this.gdmaLinkCh[ch] = (((v & 0xfffff) | 0x3fc00000) >>> 0);
      this.gdmaLink = this.gdmaLinkCh[ch];
      this.gdmaChannel = ch;
    }
  }

  // ------------------------------------------------------- 8080 transfer
  /**
   * One LCD_START: the command phase (LCD_CMD bit) sends LCD_CMD_VAL, the data
   * phase (LCD_DOUT bit) pulls the GDMA descriptor chain into the panel, and
   * TRANS_DONE is raised at the end — the bit esp_lcd/LovyanGFX poll at
   * LC_DMA_INT_ST (0x6c) bit 1.
   */
  _startTransfer(flags = 0) {
    const user = flags >>> 0;
    const cmdVal = this.regs[LCD_CAM.LCD_CMD_VAL >>> 2] >>> 0;
    // On the 8-bit bus the driver sends *every* byte through LCD_CMD_VAL with
    // LCD_CMD set, and carries the 8080 D/C level in LCD_MISC bit 30 (0 for a
    // command byte, 1 for a data byte).  Taking LCD_CMD to mean "this is a
    // command" turned every CASET/RASET argument and every panel-init parameter
    // into a command byte: the real firmware's init stream went out as
    // 13 b2 b 0b 0 33 33 ... with DC stuck low, so the panel stayed on its
    // reset window and each row was written against x1..319.
    const misc = this.regs[LCD_CAM.LCD_MISC >>> 2] >>> 0;
    // LCD_MISC bits 31/30/28 (lcd_cam_reg.h): CD_IDLE_EDGE, CD_CMD_SET,
    // CD_DATA_SET.  The 8080 D/C line is the idle level outside a phase, its
    // inverse during a phase whose *_SET bit is set, and the idle level during
    // a phase whose *_SET bit is clear.  The real driver programs
    // 0xC0000000 for a command byte (idle=1, cmd=1 -> DC 0) and 0x80000000 for
    // a data byte (DC 1), sending both through LCD_CMD_VAL with LCD_CMD set.
    const cdIdle = (misc >>> 31) & 1;
    const cdCmd = (misc >>> 30) & 1 ? (cdIdle ^ 1) : cdIdle;
    const cdData = (misc >>> 28) & 1 ? (cdIdle ^ 1) : cdIdle;
    const hasCmd = (user & LCD_USER.CMD) !== 0;
    const hasDout = (user & LCD_USER.DOUT) !== 0;
    const twoCycleCmd = (user & LCD_USER.CMD_2_CYCLE_EN) !== 0;
    const twoByte = (user & LCD_USER.TWO_BYTE_EN) !== 0;
    this.running = true;
    this.transfers++;
    if (this.panel) {
      if (hasCmd) {
        this.panel.setDC(cdCmd);
        // With LCD_CMD_2_CYCLE_EN the 8-bit bus clocks out two bytes: the ones
        // LovyanGFX's Bus_Parallel8 puts at LCD_CMD_VAL[7:0] and [23:16].
        //   writeData():  val = data | data << 8      -> byte0 = d0, [23:16] = d1
        //   writeBytes(): val = d0 | d1 << 16, then  -> d2, d3 before the DMA
        // Both layouts agree on [7:0] + [23:16].  Sending one byte per command
        // dropped the second CASET/RASET argument and, worse, three bytes
        // out of every four-byte DMA header in writeBytes(), which sheared the
        // whole frame one pixel to the left per row.
        this.panel.writeByte(cmdVal & 0xff);
        if (twoCycleCmd) this.panel.writeByte((cmdVal >>> 16) & 0xff);
        else if (twoByte) this.panel.writeByte((cmdVal >>> 8) & 0xff);
        this.state.lastCmd = cmdVal & 0xff;
      }
      if (hasDout) {
        this.panel.setDC(cdData);
        // A data phase always means pixels for the command just issued
        // (RAMWR/CASET-less streams); keep the panel in pixel mode.
        this.panel.ramwrActive = true;
      }
    }
    const sent = hasDout ? this._runGdma() : 0;
    this.bytesSent += sent;
    this.running = false;
    // The i80 transfer-done interrupt.  LCD_VSYNC belongs to RGB mode only.
    this.intRaw |= LCD_CAM_INT.LCD_TRANS_DONE;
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
    this.gdmaLinkCh[this.gdmaChannel] = 0;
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
