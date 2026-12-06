// RF front-end (FE) register block, 0x60006000.
//
// The PHY blob programs the RF front-end through this block: AGC gain codes,
// the calibration command words and the status it polls back.  Before this
// module existed the block was answered by the SoC's catch-all MMIO bank,
// which mirrors writes: every control field worked, but the one *status* the
// full PHY calibration waits for never asserted, so `phy_init` spun at
// 0x420E8027 with "pll_cal exceeds 2ms!!!" for ever.
//
// The calibration walk (trace of GNBD_miniradio_1.2.33_app.bin) is:
//
//   0x420E7F8F  read  FE+0x140                  (live control bits, rewritten)
//   0x420E7FA9  write FE+0x140 <- 0x04000000    (calibration enable)
//   0x420E7FB4  read  FE+0x144                  (gain/attenuation word)
//   0x420E7FC4  write FE+0x144 <- 0x00100000    (bit20 = step enable)
//   0x420E7FD7  write FE+0x144 <- 0x00100FFC    (attenuation code 0xFFC)
//   0x420E7FE5  write FE+0x144 <- 0x00100FFD
//   0x420E7FFA  write FE+0x144 <- 0x00100FFF    (sweep ends)
//   0x420E8029  read  FE+0x174, bnone mask 0x10000 -> loop while bit16 clear
//
// Bit 16 of FE+0x174 is the front-end's "calibration step complete" flag.  On
// silicon the RF hardware raises it when the requested calibration has run;
// here there is no RF, so the block finishes the requested step inside the
// write that starts it, exactly as the SHA accelerator and the SAR ADC do in
// this model.  Everything else in the window is a plain 32-bit register: the
// firmware reads back what it wrote (gain table seeds at +0xE0..+0xF4 and the
// code/status words at +0xC8/+0xCC depend on it).

/** FE+0x174: front-end calibration step complete. */
export const FE_CAL_DONE = 1 << 16;
/** FE+0x140: calibration enable. */
export const FE_CTRL_CAL_EN = 1 << 26;
/** FE+0x144 bit 20: apply the attenuation/gain word in bits [11:0]. */
export const FE_GAIN_APPLY = 1 << 20;

export class RfFrontEnd {
  constructor() {
    this.regs = new Uint32Array(0x400 / 4);
    this.calStarted = false;
    this.calSteps = 0;
  }

  /** Register file with the calibration-done status layered on top. */
  read(o) {
    const v = this.regs[(o >>> 2) & (this.regs.length - 1)] >>> 0;
    if (o === 0x174) return (v | (this.calStarted ? FE_CAL_DONE : 0)) >>> 0;
    return v;
  }

  write(o, v, mask) {
    const i = (o >>> 2) & (this.regs.length - 1);
    if (mask === 0xffffffff) this.regs[i] = v >>> 0;
    else this.regs[i] = ((this.regs[i] & ~mask) | (v & mask)) >>> 0;
    // Starting a calibration step completes it at once (see the header).
    if (o === 0x140 && (this.regs[i] & FE_CTRL_CAL_EN)) this.calStarted = true;
    if (o === 0x144 && (this.regs[i] & FE_GAIN_APPLY)) {
      this.calStarted = true;
      this.calSteps++;
    }
  }

  stateJSON() {
    return { calStarted: this.calStarted, calSteps: this.calSteps, status174: this.read(0x174) >>> 0 };
  }
}
