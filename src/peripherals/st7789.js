// ST7789 320x170 RGB565 TFT model.
//
// It is fed the way the real panel is: a byte stream over SPI whose D/C line
// distinguishes commands from data.  Only the command subset a typical
// ESP32-S3 LCD driver uses is needed (init, window, RAMWR); unknown commands
// are accepted and ignored so a firmware's init sequence never wedges.
// Convert an RGB565 framebuffer to the RGBA bytes a canvas wants.
//
// The UI needs the same conversion whether the panel lives on this thread or in
// the Worker, so both call this one function; `y0..y1` limits the work to the
// rows that actually changed.
export function rgb565ToRGBA(fb, width, out, y0 = 0, y1 = (fb.length / width) - 1) {
  const buf = out || new Uint8ClampedArray(fb.length * 4);
  const from = Math.max(0, y0 * width);
  const to = Math.min(fb.length, (y1 + 1) * width);
  for (let i = from; i < to; i++) {
    const p = fb[i];
    buf[i * 4] = ((p >> 11) & 0x1f) * 255 / 31;
    buf[i * 4 + 1] = ((p >> 5) & 0x3f) * 255 / 63;
    buf[i * 4 + 2] = (p & 0x1f) * 255 / 31;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

export class ST7789 {
  constructor(opts = {}) {
    this.width = opts.width || 320;
    this.height = opts.height || 170;
    // ST7789 die memory is 240x320; the module's visible window is 170 wide at
    // a fixed 35-column offset (see display.cpp: LCD_PANEL_WIDTH/OFFSET_X).
    this.memWidth = opts.memWidth || 240;
    this.memHeight = opts.memHeight || 320;
    this.panelOffset = opts.panelOffset === undefined ? 35 : opts.panelOffset;
    this.fb = new Uint16Array(this.width * this.height);
    this.dc = 0; // 0 = command, 1 = data
    this.cs = 1;
    this.cmd = -1;
    this.argBuf = [];
    this.argsNeeded = 0;
    this.x0 = 0; this.x1 = this.width - 1;
    this.y0 = 0; this.y1 = this.height - 1;
    this.cx = 0; this.cy = 0;
    this.madctl = 0;
    this.inverted = false;
    this.displayOn = false;
    this.sleep = true;
    this.pixelLo = -1;
    this.pixelsWritten = 0;
    // Frame instrumentation: one RAMWR = one window transfer.  `windowPixels`
    // is the area the firmware addressed (what the panel actually had to take),
    // so a partial update shows up as a small window instead of a full screen.
    this.ramwrCount = 0;
    this.windowPixels = 0;
    this.commands = []; // log of commands for the UI
    this.unknownCommands = new Map();
    this.ramwrActive = false;
    this.lastCommand = '';
  }

  setCS(level) {
    if (this.cs === 1 && level === 0) {
      this.cmd = -1;
      this.argBuf = [];
    }
    this.cs = level;
  }

  setDC(level) {
    if (level !== this.dc) {
      if (level === 0) {
        this.cmd = -1;
        this.argBuf = [];
      }
      this.dc = level;
    }
  }

  /** Feed one byte of the SPI stream. */
  writeByte(b) {
    b &= 0xff;
    if (this.dc === 0) {
      if (this.cmd === -1) {
        this.cmd = b;
        this.argBuf = [];
        this.argsNeeded = ARGS[b] ?? 0;
        this.commands.push(b);
        if (this.commands.length > 64) this.commands.shift();
        this.lastCommand = CMD_NAMES[b] || `0x${b.toString(16)}`;
        if (this.argsNeeded === 0) this.execute(b, []);
        return;
      }
    }
    // data phase (or command arguments)
    if (this.cmd !== -1 && this.argBuf.length < this.argsNeeded) {
      this.argBuf.push(b);
      if (this.argBuf.length === this.argsNeeded) {
        this.execute(this.cmd, this.argBuf);
        this.argBuf = [];
        this.cmd = -1;
      }
      return;
    }
    if (this.ramwrActive) {
      this.pushPixel(b);
      return;
    }
    // stray data byte
  }

  pushPixel(b) {
    if (this.pixelLo < 0) {
      this.pixelLo = b;
      return;
    }
    const px = ((this.pixelLo << 8) | b) & 0xffff;
    this.pixelLo = -1;
    const { x, y } = this.mapXY(this.cx, this.cy);
    if (x >= 0 && x < this.width && y >= 0 && y < this.height) {
      this.fb[y * this.width + x] = px;
      this.pixelsWritten++;
    }
    this.cx++;
    if (this.cx > this.x1) {
      this.cx = this.x0;
      this.cy++;
      if (this.cy > this.y1) this.cy = this.y0; // wrap like the panel
    }
  }

  /**
   * Address -> visible pixel.
   *
   * The ATS-Mini panel is a 170x320 ST7789 module mounted landscape
   * (display.cpp: panel_width = 170, offset_x = 35; board.h: GAP_X 0, GAP_Y 35)
   * and the app drives it in rotation 3, MADCTL = MV|MY (0xA0).  In that
   * orientation the driver addresses the long axis with CASET (0..319) and the
   * short one with RASET (35..204): the 35 columns the module hides are the
   * RASET offset.  So the address space is 320 x 240 and the picture starts at
   * address row 35.
   *
   * MY in that MADCTL is the module's own mounting mirror — rotation 3 is the
   * calibrated orientation (getMadCtl() in display.cpp), so applying it again
   * would turn the picture upside down (the splash came out bottom-up until
   * this was left alone).  MX is applied because only rotations 1 and 2 use it.
   */
  mapXY(x, y) {
    const mv = this.madctl & 0x20;
    const mx = this.madctl & 0x40;
    const my = this.madctl & 0x80;
    if (mv) {
      let px = x;
      const py = y - this.panelOffset;
      if (mx) px = this.width - 1 - px;
      return { x: px, y: py };
    }
    // MV=0 is the orientation the built-in sample firmware and the LCD tests
    // use: they address the visible 320x170 area directly (CASET 0..319,
    // RASET 0..169), so the address *is* the pixel and MX/MY mirror it.
    let px = x;
    let py = y;
    if (mx) px = this.width - 1 - px;
    if (my) py = this.height - 1 - py;
    return { x: px, y: py };
  }

  execute(cmd, args) {
    switch (cmd) {
      case 0x01: // SWRESET
        this.fb.fill(0);
        this.sleep = true;
        this.displayOn = false;
        this.madctl = 0;
        break;
      case 0x11: // SLPOUT
      case 0x13: // NORON
        this.sleep = false;
        break;
      case 0x20: this.inverted = false; break; // INVOFF
      case 0x21: this.inverted = true; break; // INVON
      case 0x28: this.displayOn = false; break; // DISPOFF
      case 0x29: this.displayOn = true; break; // DISPON
      case 0x2a: // CASET
        this.x0 = ((args[0] << 8) | args[1]) & 0xffff;
        this.x1 = ((args[2] << 8) | args[3]) & 0xffff;
        if (this.x1 >= this.memHeight) this.x1 = this.memHeight - 1;
        this.cx = this.x0;
        break;
      case 0x2b: // RASET
        this.y0 = ((args[0] << 8) | args[1]) & 0xffff;
        this.y1 = ((args[2] << 8) | args[3]) & 0xffff;
        if (this.y1 >= this.memHeight) this.y1 = this.memHeight - 1;
        this.cy = this.y0;
        break;
      case 0x2c: // RAMWR
        this.ramwrActive = true;
        this.ramwrCount++;
        this.windowPixels += (this.x1 - this.x0 + 1) * (this.y1 - this.y0 + 1);
        this.cx = this.x0;
        this.cy = this.y0;
        this.pixelLo = -1;
        break;
      case 0x36: this.madctl = args[0] | 0; break; // MADCTL
      case 0x3a: break; // COLMOD (RGB565 assumed)
      case 0x33: break; // VSCRDEF
      case 0x37: break; // VSCSAD
      default:
        this.unknownCommands.set(cmd, (this.unknownCommands.get(cmd) || 0) + 1);
    }
  }

  /** Called between transactions: RAMWR data phase ends when a new command comes. */
  endTransaction() {
    // keep ramwrActive: the panel keeps accepting pixels until the next command
  }

  startCommand() {
    this.ramwrActive = false;
  }

  rgb565toRGB(p) {
    const r = ((p >> 11) & 0x1f) * 255 / 31;
    const g = ((p >> 5) & 0x3f) * 255 / 63;
    const b = (p & 0x1f) * 255 / 31;
    return [r | 0, g | 0, b | 0];
  }

  /**
   * RGBA buffer for <canvas>.
   *
   * INVON (0x21) is *not* applied here.  The ATS-Mini V4 panel is an IPS
   * ST7789 module whose init sends INVON as a fixed polarity compensation for
   * the glass — it is part of the calibrated default state of that module, not
   * a per-frame colour transform.  So the RGB565 words the firmware pushes are
   * already the colours the user sees on the device (the app clears to the
   * dark 0x0862 background and draws white/cyan text straight into RAMWR).
   * Inverting them again in the model turned the dark UI cream and its text
   * black — the same class of mistake as applying MADCTL's MY a second time.
   * The flag is still tracked (`state().inverted`) because it says which
   * command the firmware sent, but it does not change the pixel values.
   */
  toRGBA() {
    return rgb565ToRGBA(this.fb, this.width);
  }

  pixel(x, y) {
    return this.fb[y * this.width + x];
  }

  state() {
    return {
      width: this.width,
      height: this.height,
      displayOn: this.displayOn,
      sleep: this.sleep,
      madctl: this.madctl,
      inverted: this.inverted,
      pixels: this.pixelsWritten,
      ramwr: this.ramwrCount,
      windowPixels: this.windowPixels,
      lastCommand: this.lastCommand,
      window: [this.x0, this.y0, this.x1, this.y1],
      unknown: [...this.unknownCommands.keys()],
    };
  }
}

const ARGS = { 0x01: 0, 0x10: 0, 0x11: 0, 0x13: 0, 0x20: 0, 0x21: 0, 0x22: 0, 0x26: 1, 0x28: 0, 0x29: 0,
  0x2a: 4, 0x2b: 4, 0x2c: 0, 0x33: 6, 0x34: 0, 0x35: 1, 0x36: 1, 0x37: 2, 0x38: 0, 0x39: 0,
  0x3a: 1, 0x3c: 1, 0x3d: 1, 0x3e: 1, 0x44: 2, 0x45: 2, 0x51: 1, 0x52: 1, 0x53: 1, 0xb0: 2,
  0xb1: 4, 0xb2: 4, 0xb3: 4, 0xb4: 1, 0xb5: 4, 0xb6: 2, 0xb7: 1, 0xb8: 4, 0xb9: 2, 0xba: 1,
  0xbb: 1, 0xbc: 1, 0xbd: 1, 0xbe: 1, 0xbf: 2, 0xc0: 1, 0xc1: 2, 0xc2: 1, 0xc3: 2, 0xc4: 1,
  0xc5: 2, 0xc6: 1, 0xc7: 1, 0xc8: 4, 0xca: 1, 0xcb: 1, 0xcc: 1, 0xd0: 3, 0xd1: 2, 0xd2: 1,
  0xd6: 2, 0xd7: 2, 0xe0: 14, 0xe1: 14, 0xe4: 1, 0xe7: 1, 0xee: 2,
};

const CMD_NAMES = {
  0x01: 'SWRESET', 0x10: 'SLPIN', 0x11: 'SLPOUT', 0x13: 'NORON', 0x20: 'INVOFF',
  0x21: 'INVON', 0x28: 'DISPOFF', 0x29: 'DISPON', 0x2a: 'CASET', 0x2b: 'RASET',
  0x2c: 'RAMWR', 0x33: 'VSCRDEF', 0x36: 'MADCTL', 0x37: 'VSCSAD', 0x3a: 'COLMOD',
  0xb0: 'RAMCTRL', 0xb2: 'PORCTRL', 0xb7: 'GCTRL', 0xbb: 'VCOMS', 0xc0: 'LCMCTRL',
  0xc2: 'VDVVRHEN', 0xc3: 'VRHS', 0xc4: 'VDVS', 0xc6: 'FRCTRL2', 0xd0: 'PWCTRL1',
  0xe0: 'PVGAMCTRL', 0xe1: 'NVGAMCTRL',
};
