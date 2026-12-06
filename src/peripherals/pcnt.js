// ESP32-S3 PCNT (pulse counter) — the piece the miniradio encoder is read
// through.
//
// `components/encoder/encoder.c` in the firmware is the IDF rotary encoder
// example: one unit, two channels, 4X decoding on the EC11's A/B lines, a 1 µs
// glitch filter, and `pcnt_unit_get_count()` in the main loop.  So the model
// has to do what the hardware does and nothing more:
//
//   * a channel has an *edge* input and a *level* input.  On every edge of the
//     edge input the counter moves by the configured edge action (increase /
//     decrease / keep); when the level input is low the action can be negated
//     (level action INVERSE).
//   * two channels wired to the two quadrature lines (A as the edge of channel
//     0 with B as its level, and B as the edge of channel 1 with A as its
//     level) therefore count +4/-4 per detent — exactly 4X decoding.
//   * the counter is a signed 16-bit value that saturates at the unit's
//     high/low limits; `pcnt_unit_get_count()` reads it through the CNT
//     register, so the register file is the interface.
//
// Register map (IDF v5.5 `soc/pcnt_reg.h`, DR_REG_PCNT_BASE = 0x60017000):
//   0x00/0x04/0x08 CONF0/CONF1/CONF2 of unit 0, next unit at +0x0C
//   0x30..0x3C CNT of units 0..3
//   0x40 INT_RAW, 0x44 INT_ST, 0x48 INT_ENA, 0x4C INT_CLR
//   0x60 CTRL: bit 2u = counter reset (R/W, self-clearing), bit 2u+1 = pause
//
// CONF0 (from `pcnt_reg.h`, unit 0):
//   filter_thres[9:0] filter_en[10] thr_zero_en[11] thr_h_lim_en[12]
//   thr_l_lim_en[13] thr_thres0_en[14] thr_thres1_en[15]
//   ch0_neg[17:16] ch0_pos[19:18] ch0_hctrl[21:20] ch0_lctrl[23:22]
//   ch1_neg[25:24] ch1_pos[27:26] ch1_hctrl[29:28] ch1_lctrl[31:30]
// CONF2: cnt_h_lim[15:0] cnt_l_lim[31:16]
//
// GPIO routing: the driver calls esp_rom_gpio_connect_in_signal() (ROM
// `gpio_matrix_in`), which the SoC records, so the block is told which pin sits
// on PCNT_SIG_CHn (33..48, see `gpio_sig_map.h`) and which on PCNT_CTRL_CHn.

export const PCNT_BASE = 0x60017000;
export const PCNT_UNITS = 4;
export const PCNT_SIG = { CH0: 33, CTRL0: 35, PER_UNIT: 4 };  // CHn = 33 + unit*4 + 2*ch

export const EDGE_KEEP = 0;
export const EDGE_INCREASE = 1;
export const EDGE_DECREASE = 2;
export const LEVEL_KEEP = 0;
export const LEVEL_INVERSE = 1;

/** (unit, channel, role) for a GPIO-matrix input signal index, or null. */
export function decodeSignal(idx) {
  if (idx < 33 || idx > 48) return null;
  const rel = idx - 33;
  const unit = rel >> 2;
  const k = rel & 3;
  const channel = k & 1;
  const role = k < 2 ? 'edge' : 'level';
  return { unit, channel, role };
}

export class Pcnt {
  constructor() {
    this.conf0 = new Uint32Array(PCNT_UNITS);
    this.conf1 = new Uint32Array(PCNT_UNITS);
    this.conf2 = new Uint32Array(PCNT_UNITS);
    this.count = new Int32Array(PCNT_UNITS);
    this.ctrl = 0;
    this.intRaw = 0;
    this.intEna = 0;
    this.intClr = 0;
    // level of every GPIO-matrix signal we were told about, per signal index
    this.signalLevel = new Uint8Array(128);
    this.signalHigh = new Uint8Array(128);      // was it already high?
    this.edges = 0;                             // decoded edge count (for tests)
    this.detents = [];                          // unit -> running signed count
  }

  stateJSON() {
    return {
      conf0: [...this.conf0].map((v) => '0x' + (v >>> 0).toString(16)),
      count: [...this.count],
      ctrl: '0x' + (this.ctrl >>> 0).toString(16),
      edges: this.edges,
    };
  }

  /** A GPIO pin that is routed to a PCNT input signal changed level. */
  signalChanged(idx, level) {
    const sig = decodeSignal(idx);
    if (!sig) return;
    const high = level ? 1 : 0;
    this.signalLevel[idx] = high;
    if (sig.role !== 'edge') return;
    const was = this.signalHigh[idx];
    this.signalHigh[idx] = high;
    if (was === high) return;
    this._edge(sig.unit, sig.channel, high === 1);
  }

  /** Feed a pin level for both channels it is routed to (helper for tests). */
  _edge(unit, channel, rising) {
    if (unit < 0 || unit >= PCNT_UNITS) return;
    const conf0 = this.conf0[unit] >>> 0;
    const pos = (conf0 >>> (18 + channel * 8)) & 3;
    const neg = (conf0 >>> (16 + channel * 8)) & 3;
    const hctrl = (conf0 >>> (20 + channel * 8)) & 3;
    const lctrl = (conf0 >>> (22 + channel * 8)) & 3;
    const action = rising ? pos : neg;
    // PCNT_SIG_CHn = base + 2n, PCNT_CTRL_CHn = base + 2 + n: the level input
    // of channel n is CTRL channel n (the driver wires the other quadrature
    // line there).
    const levelIdx = PCNT_SIG.CH0 + unit * PCNT_SIG.PER_UNIT + 2 + channel;
    const levelHigh = this.signalLevel[levelIdx] ? 1 : 0;
    const lvlAction = levelHigh ? hctrl : lctrl;
    let delta = 0;
    if (action === EDGE_INCREASE) delta = 1;
    else if (action === EDGE_DECREASE) delta = -1;
    if (delta && lvlAction === LEVEL_INVERSE) delta = -delta;
    if (this.ctrl & (2 << (unit * 2))) return;           // paused
    if (!delta) return;
    this.edges++;
    this._add(unit, delta);
  }

  _add(unit, delta) {
    const conf2 = this.conf2[unit] >>> 0;
    const hi = (conf2 & 0xffff) << 16 >> 16;
    const lo = (conf2 >>> 16) << 16 >> 16;
    let v = this.count[unit] + delta;
    if (v > hi) v = hi;
    if (v < lo) v = lo;
    this.count[unit] = v;
  }

  read(o) {
    if (o < 0x30) {
      const unit = o / 12 | 0;
      const r = o % 12;
      if (unit >= PCNT_UNITS) return 0;
      if (r === 0) return this.conf0[unit] >>> 0;
      if (r === 4) return this.conf1[unit] >>> 0;
      if (r === 8) return this.conf2[unit] >>> 0;
      return 0;
    }
    if (o >= 0x30 && o < 0x40) return (this.count[(o - 0x30) >> 2] & 0xffff) >>> 0;
    if (o === 0x40) return this.intRaw >>> 0;
    if (o === 0x44) return (this.intRaw & this.intEna) >>> 0;
    if (o === 0x48) return this.intEna >>> 0;
    if (o === 0x4c) return 0;
    if (o === 0x60) return this.ctrl >>> 0;
    return 0;
  }

  write(o, v) {
    v >>>= 0;
    if (o < 0x30) {
      const unit = o / 12 | 0;
      const r = o % 12;
      if (unit >= PCNT_UNITS) return;
      if (r === 0) { this.conf0[unit] = v; return; }
      if (r === 4) { this.conf1[unit] = v; return; }
      if (r === 8) { this.conf2[unit] = v; return; }
      return;
    }
    if (o >= 0x30 && o < 0x40) { this.count[(o - 0x30) >> 2] = (v << 16) >> 16; return; }
    if (o === 0x40) { this.intRaw = v; return; }
    if (o === 0x48) { this.intEna = v; return; }
    if (o === 0x4c) { this.intRaw &= ~v; return; }
    if (o === 0x60) {
      // bits 2u / 2u+1: reset / pause.  Reset clears the counter immediately.
      for (let u = 0; u < PCNT_UNITS; u++) {
        if (v & (1 << (2 * u))) this.count[u] = 0;
      }
      this.ctrl = v & ~0x55;    // the reset bits are self-clearing
      return;
    }
  }
}
