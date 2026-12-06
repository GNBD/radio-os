// Virtual Silicon Labs SI4732 AM/FM/SW receiver.
//
// It speaks the real command set over I2C (7-bit address 0x11 by default, 0x63
// for boards that strapped the address pin), including the CTS/ERR status byte
// that every command returns.  The tuner state (band, frequency, RSSI/SNR) is
// what the emulator's audio synthesiser plays and what the UI panel shows.

export const SI47XX = {
  POWER_UP: 0x01,
  GET_REV: 0x10,
  POWER_DOWN: 0x11,
  SET_PROPERTY: 0x12,
  GET_PROPERTY: 0x13,
  GET_INT_STATUS: 0x14,
  FM_TUNE_FREQ: 0x20,
  FM_SEEK_START: 0x21,
  FM_TUNE_STATUS: 0x22,
  FM_RSQ_STATUS: 0x23,
  FM_RDS_STATUS: 0x24,
  AM_TUNE_FREQ: 0x40,
  AM_SEEK_START: 0x41,
  AM_TUNE_STATUS: 0x42,
  AM_RSQ_STATUS: 0x43,
  GET_FREQ: 0x50,
  SET_AM_AGC_OVERRIDE: 0x52,
};

// Number of argument bytes each command takes after the command byte.
const ARG_LEN = {
  0x01: 1, 0x10: 0, 0x11: 0, 0x12: 5, 0x13: 3, 0x14: 3,
  0x20: 3, 0x21: 1, 0x22: 1, 0x23: 1, 0x24: 1,
  0x40: 2, 0x41: 1, 0x42: 1, 0x43: 1, 0x50: 0, 0x52: 2,
};

export class SI4732 {
  constructor(opts = {}) {
    this.addr7 = opts.address ?? 0x11;
    this.reset();
    this.log = [];
  }

  reset() {
    this.powered = false;
    this.func = 'FM';        // FM | AM | SW | LSB | USB
    this.freqKHz = 100000 / 1000; // 100.0 MHz expressed in kHz? see setFreq
    this.freq = 10000;       // FM: 10 kHz units; AM: 1 kHz units
    this.volume = 40;
    this.rssi = 45;
    this.snr = 30;
    this.mute = false;
    this.properties = new Map();
    this.pending = [];
    this.rxQueue = [];
    this.cmd = -1;
    this.args = [];
    this.inTransaction = false;
    this.statusCTS = true;
    this.lastCommand = 'IDLE';
    this.revision = [0x0d, 0x09, 0x00, 0x00, 0x32, 0x03, 0x01, 0x00]; // PN, major, minor, build, chiprev, ...
  }

  get frequencyMHz() {
    if (this.func === 'FM') return this.freq / 100;
    return this.freq / 1000;
  }

  setFrequency(mhz) {
    if (this.func === 'FM') this.freq = Math.round(mhz * 100);
    else this.freq = Math.round(mhz * 1000);
    this.updateSignal();
  }

  updateSignal() {
    // Deterministic pseudo-signal so the UI/audio follow tuning.
    const f = this.frequencyMHz;
    const base = this.func === 'FM'
      ? 62 - 40 * Math.abs(Math.sin(f * 1.7))
      : 48 - 30 * Math.abs(Math.sin(f * 0.11));
    this.rssi = Math.max(2, Math.min(63, Math.round(base)));
    this.snr = Math.max(0, Math.min(63, Math.round(this.rssi * 0.62)));
  }

  // ---- I2C slave interface --------------------------------------------
  start(write) {
    this.inTransaction = true;
    this.writeMode = write;
    this.cmd = -1;
    this.args = [];
    this.rxQueue = [];
  }

  writeByte(b) {
    b &= 0xff;
    if (this.cmd === -1) {
      this.cmd = b;
      this.args = [];
      this.lastCommand = cmdName(b);
      const need = ARG_LEN[b] ?? 0;
      if (need === 0) {
        this.execute(b, []);
        this.cmd = -1;
        this.args = [];
      }
      return true;
    }
    this.args.push(b);
    const need = ARG_LEN[this.cmd] ?? 0;
    if (this.args.length >= need) {
      this.execute(this.cmd, this.args);
      this.cmd = -1;
      this.args = [];
    }
    return true;
  }

  /** Called on a repeated start for a read phase: queue the response. */
  prepareRead() {
    if (this.pending.length) {
      this.rxQueue = this.pending.slice();
      this.pending = [];
    }
    if (this.rxQueue.length === 0) {
      this.rxQueue.push(0x80); // CTS, no data
    }
  }

  readByte() {
    if (this.rxQueue.length === 0) return 0x00;
    const b = this.rxQueue.shift();
    return b;
  }

  stop() {
    this.inTransaction = false;
    this.cmd = -1;
    this.args = [];
  }

  // ---- command execution ----------------------------------------------
  execute(cmd, args) {
    switch (cmd) {
      case SI47XX.POWER_UP: {
        this.powered = true;
        const funcByte = args[0] & 0x0f;
        this.func = ['FM', 'AM', 'FM', 'SW', 'LSB', 'USB'][funcByte] || 'FM';
        this.statusCTS = true;
        break;
      }
      case SI47XX.POWER_DOWN: this.powered = false; break;
      case SI47XX.GET_REV: {
        this.pending = [0x80, ...this.revision];
        break;
      }
      case SI47XX.SET_PROPERTY: {
        // args: 0x00 propHi propLo valHi valLo
        const prop = (args[1] << 8) | args[2];
        const val = (args[3] << 8) | args[4];
        this.properties.set(prop, val);
        break;
      }
      case SI47XX.GET_PROPERTY: {
        const prop = (args[1] << 8) | args[2];
        const val = this.properties.get(prop) ?? 0;
        this.pending = [0x80, prop >> 8, prop & 0xff, val >> 8, val & 0xff];
        break;
      }
      case SI47XX.GET_INT_STATUS: this.pending = [0x80, 0x00, 0x00]; break;
      case SI47XX.FM_TUNE_FREQ: {
        this.func = 'FM';
        this.freq = ((args[1] << 8) | args[2]) & 0xffff;
        this.updateSignal();
        break;
      }
      case SI47XX.AM_TUNE_FREQ: {
        // args: 0x00 freqHi freqLo (kHz)
        this.func = this.func === 'FM' ? 'AM' : this.func;
        this.freq = ((args[0] << 8) | args[1]) & 0xffff;
        this.updateSignal();
        break;
      }
      case SI47XX.FM_TUNE_STATUS: {
        this.pending = [0x80, 0x01, 0x00, this.freq >> 8, this.freq & 0xff, this.rssi, this.snr, 0, 0, 0, 0, 0];
        break;
      }
      case SI47XX.FM_RSQ_STATUS: {
        this.pending = [0x80, 0x01, 0x00, this.rssi, this.snr, this.rssi, 0x10, 0x00, 0, 0, 0, 0];
        break;
      }
      case SI47XX.AM_TUNE_STATUS:
      case SI47XX.AM_RSQ_STATUS: {
        this.pending = [0x80, 0x01, 0x00, this.freq >> 8, this.freq & 0xff, this.rssi, this.snr, 0, 0, 0, 0, 0];
        break;
      }
      case SI47XX.GET_FREQ: {
        this.pending = [0x80, this.freq >> 8, this.freq & 0xff];
        break;
      }
      case SI47XX.FM_SEEK_START:
      case SI47XX.AM_SEEK_START: {
        this.freq += this.func === 'FM' ? 20 : 100;
        this.updateSignal();
        break;
      }
      default:
        this.unknownCommands = (this.unknownCommands || 0) + 1;
    }
    this.log.push({ cmd: cmdName(cmd), args: [...args] });
    if (this.log.length > 100) this.log.shift();
  }

  /** Render the queued response (called when the master starts reading). */
  fillRead() {
    if (this.pending.length) {
      this.rxQueue = this.pending.slice();
      this.pending = [];
    }
    if (this.rxQueue.length === 0) this.rxQueue.push(0x80);
  }

  state() {
    return {
      powered: this.powered,
      func: this.func,
      freqMHz: this.frequencyMHz,
      rssi: this.rssi,
      snr: this.snr,
      volume: this.volume,
      lastCommand: this.lastCommand,
      properties: this.properties.size,
      unknown: this.unknownCommands || 0,
    };
  }
}

function cmdName(c) {
  for (const [k, v] of Object.entries(SI47XX)) if (v === c) return k;
  return '0x' + c.toString(16);
}
