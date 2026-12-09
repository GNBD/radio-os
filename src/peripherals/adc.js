// ESP32-S3 ADC: the RTC (SENS) one-shot converter and the pins it samples.
//
// The chip has two SAR converters behind the SENS register block:
//
//   ADC1  channels 0..9   GPIO 1..10
//   ADC2  channels 0..9   GPIO 11..20
//
// A software one-shot conversion is started by writing START_SAR in
// SAR_MEASn_CTRL2 (0x0C for ADC1, 0x30 for ADC2) and the driver polls DONE_SAR
// in the same register for the 12-bit result.  The channel comes from the pad
// bitmap in EN_PAD (bits 30:19), one bit per channel — the IDF one-shot driver
// sets exactly one.
//
// What the converter measures is whatever is wired to the pad, which an
// emulator cannot know, so the sample comes from this object:
//
//   adc.setSample(gpio, value)      a fixed 12-bit level for that pin
//   adc.setWave(gpio, fn)           fn(microseconds) -> 12-bit level, so a test
//                                   can play a tone into the input
//
// With nothing set the input sits at mid-scale, which keeps scaling code
// (battery, RSSI) in a sane range; `noise` adds a deterministic dither when a
// test wants a non-constant floor.

/** GPIO of ADC1 channel 0 (ADC1 covers GPIO 1..10). */
export const ADC1_GPIO_BASE = 1;
/** GPIO of ADC2 channel 0 (ADC2 covers GPIO 11..20). */
export const ADC2_GPIO_BASE = 11;

/** The pad bitmap sits at bits 30:19 of SAR_MEASn_CTRL2. */
export const SAR_EN_PAD_SHIFT = 19;

/** Register offsets inside SENS. */
export const SAR_MEAS1_CTRL2 = 0x0c;
export const SAR_MEAS2_CTRL2 = 0x30;
export const SAR_SLAVE_ADDR1 = 0x40;

const BIT_START_FORCE = 1 << 18;
const BIT_START_SAR = 1 << 17;
const BIT_DONE_SAR = 1 << 16;

/** 12-bit output, the width the IDF one-shot driver asks for by default. */
const FULL_SCALE = 0xfff;
const MID_SCALE = 0x800;

export class AdcUnit {
  constructor(opts = {}) {
    this.gpioBase = opts.gpioBase;
    this.name = opts.name;
    /** pin -> fixed sample */
    this.samples = new Map();
    /** pin -> fn(microseconds) -> sample */
    this.waves = new Map();
    this.timeUs = opts.now || (() => 0);
    this.conversions = 0;
    this.lastPin = -1;
    this.lastValue = 0;
    /** every conversion, newest last: { pin, value } (kept short) */
    this.log = [];
    this.noise = opts.noise === undefined ? 0 : opts.noise;
    this._rng = 0x1234567;
  }

  /** GPIO for a channel of this unit, or -1. */
  pinForChannel(ch) {
    if (ch < 0 || ch > 9) return -1;
    return this.gpioBase + ch;
  }

  channelForPin(pin) {
    const ch = pin - this.gpioBase;
    return ch >= 0 && ch <= 9 ? ch : -1;
  }

  setSample(pin, value) {
    this.samples.set(pin, clamp12(value));
    this.waves.delete(pin);
    return this;
  }

  /** fn(microseconds) -> 12-bit sample; called once per conversion. */
  setWave(pin, fn) {
    this.waves.set(pin, fn);
    return this;
  }

  clearInputs() {
    this.samples.clear();
    this.waves.clear();
    return this;
  }

  _noise() {
    if (!this.noise) return 0;
    // xorshift, so a run is repeatable
    let x = this._rng;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    this._rng = x;
    return (x % (this.noise * 2 + 1)) - this.noise;
  }

  /** One conversion on `pin`: the wired input, or mid-scale plus noise. */
  convert(pin) {
    let value;
    const wave = this.waves.get(pin);
    if (wave) value = clamp12(wave(this.timeUs()));
    else if (this.samples.has(pin)) value = clamp12(this.samples.get(pin));
    else value = clamp12(MID_SCALE + this._noise());
    this.conversions++;
    this.lastPin = pin;
    this.lastValue = value;
    this.log.push({ pin, value });
    if (this.log.length > 64) this.log.shift();
    return value;
  }

  state() {
    return {
      unit: this.name,
      conversions: this.conversions,
      lastPin: this.lastPin,
      lastValue: this.lastValue,
      inputs: [...this.samples.keys()].sort((a, b) => a - b),
      waves: [...this.waves.keys()].sort((a, b) => a - b),
    };
  }
}

/**
 * The SENS side: the two MEASn_CTRL2 registers and their start/done/data bits.
 * `read(offset)` / `write(offset, value)` take SENS offsets; anything else is
 * left to the SoC's plain register file.
 */
export class Adc {
  constructor(opts = {}) {
    const now = opts.now || (() => 0);
    this.adc1 = new AdcUnit({ gpioBase: ADC1_GPIO_BASE, name: 'ADC1', now, noise: opts.noise });
    this.adc2 = new AdcUnit({ gpioBase: ADC2_GPIO_BASE, name: 'ADC2', now, noise: opts.noise });
    this.regs = new Uint32Array(0x100);
    /** history of completed conversions, newest last */
    this.log = [];
  }

  unit(name) {
    return name === 2 || name === 'ADC2' ? this.adc2 : this.adc1;
  }

  /** Fix the level of a GPIO (1..20); returns false for a pin that is not an ADC pad. */
  setSample(gpio, value) {
    const u = gpio <= 10 ? this.adc1 : this.adc2;
    if (u.channelForPin(gpio) < 0) return false;
    u.setSample(gpio, value);
    return true;
  }

  /** Play a waveform on a GPIO: fn(microseconds) -> 12-bit level. */
  setWave(gpio, fn) {
    const u = gpio <= 10 ? this.adc1 : this.adc2;
    if (u.channelForPin(gpio) < 0) return false;
    u.setWave(gpio, fn);
    return true;
  }

  clearInputs() {
    this.adc1.clearInputs();
    this.adc2.clearInputs();
  }

  read(offset) {
    return this.regs[offset >>> 2] >>> 0;
  }

  /**
   * A write to SENS.  START_SAR with START_FORCE begins one conversion: silicon
   * finishes it in a few ADC clock cycles and sets DONE_SAR with the sample in
   * bits 15:0, so the model completes it in the same write and a polling driver
   * always finds the result.
   */
  write(offset, value) {
    const v = value >>> 0;
    const i = offset >>> 2;
    this.regs[i] = v;
    const unit = offset === SAR_MEAS1_CTRL2 ? this.adc1 : offset === SAR_MEAS2_CTRL2 ? this.adc2 : null;
    if (!unit) return;
    if (!(v & BIT_START_SAR)) return;
    const pad = (v >>> SAR_EN_PAD_SHIFT) & 0xfff;
    let ch = -1;
    for (let c = 0; c < 10; c++) if (pad & (1 << c)) { ch = c; break; }
    const pin = unit.pinForChannel(ch);
    const sample = unit.convert(pin);
    this.regs[i] = ((v | BIT_DONE_SAR) & 0xffff0000 | sample) >>> 0;
    this.log.push({ unit: unit.name, pin, value: sample });
    if (this.log.length > 256) this.log.shift();
  }

  state() {
    return { adc1: this.adc1.state(), adc2: this.adc2.state() };
  }
}

function clamp12(v) {
  const n = Math.round(Number(v) || 0);
  return n < 0 ? 0 : n > FULL_SCALE ? FULL_SCALE : n;
}
