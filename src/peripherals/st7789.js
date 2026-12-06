// ST7789 320x170 RGB565 TFT model.
//
// It is fed the way the real panel is: a byte stream over SPI whose D/C line
// distinguishes commands from data.  Only the command subset a typical
// ESP32-S3 LCD driver uses is needed (init, window, RAMWR); unknown commands
// are accepted and ignored so a firmware's init sequence never wedges.
export class ST7789 {
  constructor(opts = {}) {
    this.width = opts.width || 320;
    this.height = opts.height || 170;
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

  mapXY(x, y) {
    const mv = this.madctl & 0x20;
    const mx = this.madctl & 0x40;
    const my = this.madctl & 0x80;
    let px = x, py = y;
    if (mv) {
      const w = this.width;
      px = y;
      py = w - 1 - x;
      // swapped axes: only valid for square-ish handling; ATS-Mini uses MV=0
    }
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
        if (this.x1 >= this.width) this.x1 = this.width - 1;
        this.cx = this.x0;
        break;
      case 0x2b: // RASET
        this.y0 = ((args[0] << 8) | args[1]) & 0xffff;
        this.y1 = ((args[2] << 8) | args[3]) & 0xffff;
        if (this.y1 >= this.height) this.y1 = this.height - 1;
        this.cy = this.y0;
        break;
      case 0x2c: // RAMWR
        this.ramwrActive = true;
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

  /** RGBA buffer for <canvas> */
  toRGBA() {
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    for (let i = 0; i < this.fb.length; i++) {
      let p = this.fb[i];
      if (this.inverted) p = (~p) & 0xffff;
      const r = ((p >> 11) & 0x1f) * 255 / 31;
      const g = ((p >> 5) & 0x3f) * 255 / 63;
      const b = (p & 0x1f) * 255 / 31;
      out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = 255;
    }
    return out;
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
      lastCommand: this.lastCommand,
      window: [this.x0, this.y0, this.x1, this.y1],
      unknown: [...this.unknownCommands.keys()],
    };
  }
}

const ARGS = {
  0x01: 0, 0x10: 0, 0x11: 0, 0x13: 0, 0x20: 0, 0x21: 0, 0x22: 0, 0x26: 1, 0x28: 0, 0x29: 0,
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
