// ATS-Mini pin map (real ATS-Mini V4 board) plus the custom "block 2" map.
//
// The pin numbers below come from the ATS-Mini hardware documentation
// (docs/source/hardware.md pinout table, esp32-si4732/ats-mini) and from the
// firmware's own pin definitions (main/Common.h in GNBD/ats-mini and
// main/board.h in GNBD/miniradio):
//
//   IO5  LCD_RES     IO6  LCD_CS      IO7  LCD_DC(RS)   IO8  LCD_WR
//   IO9  LCD_RD      IO38 LCD_BL
//   IO39..42, IO45..48  LCD_D0..D7 (8-bit 8080 parallel bus)
//   IO15 RADIO_EN (SI4732 LDO)        IO16 SI4732 RESET
//   IO17 I2C SCL     IO18 I2C SDA     IO11..IO14 spare on stock V4
//   IO3  AUDIO_MUTE  IO10 AMP_EN      IO4  VBAT_ADC (ADC1_CH3)
//   IO2  ENC_A       IO1  ENC_B       IO21 ENC_SW
//
// The ST7789/GC9307 panel on a real V4 is *not* on SPI: LovyanGFX drives it
// through the LCD_CAM peripheral as an 8-bit 8080 bus (WR clock, RD, RS=DC,
// CS, RST + D0..D7).  The emulator's panel model is fed from the pin map, so
// the V4 preset keeps those pins (and a `lcd.bus` marker) instead of the SPI
// pins used by the LilyGO T-Embed shield variant.
//
// "V4B audio tap": stock V4 leaves IO11..IO14 unconnected; the popular V4B
// audio-tap mod wires the receiver's audio into IO11 (ADC1_CH0) so the
// firmware can sample it.  The V4 preset exposes that as `audio.micAdc = 11`
// with `audio.tap: 'v4b'` so the emulator can inject audio there.

export const ATS_PRESETS = {
  v4: {
    name: 'ATS-Mini V4 (real board)',
    lcd: {
      bus: 'i80', // 8-bit 8080 parallel (LCD_CAM)
      wr: 8, rd: 9, dc: 7, cs: 6, rst: 5, bl: 38,
      d0: 39, d1: 40, d2: 41, d3: 42, d4: 45, d5: 46, d6: 47, d7: 48,
      // kept for drivers/panels that are wired for SPI (LilyGO variant)
      sclk: 12, mosi: 11,
    },
    i2c: { sda: 18, scl: 17, addr: 0x11, reset: 16 },
    power: { radioEn: 15, ampEn: 10, mute: 3, vbatAdc: 4 },
    encoder: { a: 2, b: 1, btn: 21 },
    audio: { mode: 'analog', tap: 'v4b', micAdc: 11, bck: -1, ws: -1, din: -1 },
  },
  lilygo: {
    name: 'LilyGO T-Embed SI4732 (SPI panel)',
    lcd: { bus: 'spi', sclk: 12, mosi: 11, dc: 13, cs: 10, rst: 9, bl: 15 },
    i2c: { sda: 18, scl: 8, addr: 0x11, reset: 16 },
    power: { radioEn: 46, ampEn: -1, mute: 17, vbatAdc: 4 },
    encoder: { a: 2, b: 1, btn: 0 },
    audio: { mode: 'analog', tap: null, micAdc: -1, bck: -1, ws: -1, din: -1 },
  },
  custom: {
    name: 'Custom (block 2)',
    lcd: { bus: 'spi', sclk: 12, mosi: 11, dc: 9, cs: 10, rst: 14, bl: 46 },
    i2c: { sda: 2, scl: 3, addr: 0x11, reset: 16 },
    power: { radioEn: 15, ampEn: 10, mute: 3, vbatAdc: 4 },
    encoder: { a: 4, b: 5, btn: 6 },
    audio: { mode: 'adc', micAdc: 11, bck: 12, ws: 13, din: 14, gain: 24 },
  },
};

export const DEFAULT_PRESET = 'v4';

export const PIN_ROLES = [
  ['lcd.sclk', 'LCD SCLK'], ['lcd.mosi', 'LCD MOSI'], ['lcd.dc', 'LCD D/C (RS)'],
  ['lcd.cs', 'LCD CS'], ['lcd.rst', 'LCD RST'], ['lcd.bl', 'LCD BL'],
  ['lcd.wr', 'LCD WR'], ['lcd.rd', 'LCD RD'],
  ['lcd.d0', 'LCD D0'], ['lcd.d1', 'LCD D1'], ['lcd.d2', 'LCD D2'], ['lcd.d3', 'LCD D3'],
  ['lcd.d4', 'LCD D4'], ['lcd.d5', 'LCD D5'], ['lcd.d6', 'LCD D6'], ['lcd.d7', 'LCD D7'],
  ['i2c.sda', 'SI4732 SDA'], ['i2c.scl', 'SI4732 SCL'], ['i2c.reset', 'SI4732 RESET'],
  ['power.radioEn', 'RADIO_EN (LDO)'], ['power.ampEn', 'AMP_EN'], ['power.mute', 'AUDIO_MUTE'],
  ['power.vbatAdc', 'VBAT ADC'],
  ['encoder.a', 'Encoder A'], ['encoder.b', 'Encoder B'], ['encoder.btn', 'Encoder SW'],
  ['audio.micAdc', 'Audio tap (ADC)'], ['audio.bck', 'I2S BCK'], ['audio.ws', 'I2S WS'],
  ['audio.din', 'I2S DIN'],
];

const NON_PIN_KEYS = new Set(['addr', 'mode', 'bus', 'tap', 'gain']);

export class PinMap {
  constructor(preset = DEFAULT_PRESET) {
    this.preset = ATS_PRESETS[preset] ? preset : DEFAULT_PRESET;
    this.map = clone(ATS_PRESETS[this.preset]);
  }

  setPreset(name) {
    if (!ATS_PRESETS[name]) throw new Error('unknown preset: ' + name);
    this.preset = name;
    this.map = clone(ATS_PRESETS[name]);
    return this;
  }

  /** path like "i2c.sda" */
  get(path) {
    const [a, b] = path.split('.');
    if (!this.map[a]) return undefined;
    return this.map[a][b];
  }

  set(path, value) {
    const [a, b] = path.split('.');
    if (!this.map[a]) throw new Error('unknown pin group: ' + a);
    this.map[a][b] = value | 0;
    this.preset = 'custom';
    return this;
  }

  setAudioMode(mode) {
    if (!['adc', 'i2s', 'analog', 'none'].includes(mode)) throw new Error('bad audio mode');
    this.map.audio.mode = mode;
    this.preset = 'custom';
  }

  /** GPIO numbers of the 8-bit parallel LCD data bus (empty for SPI panels). */
  lcdDataPins() {
    const l = this.map.lcd;
    if (l.bus !== 'i80') return [];
    return [l.d0, l.d1, l.d2, l.d3, l.d4, l.d5, l.d6, l.d7];
  }

  gpioFor(role) {
    for (const [group, cfg] of Object.entries(this.map)) {
      if (typeof cfg !== 'object') continue;
      for (const [k, v] of Object.entries(cfg)) {
        if (`${group}.${k}` === role) return v;
      }
    }
    return undefined;
  }

  /** role of a GPIO pin, e.g. 7 -> "lcd.dc" (first match) */
  roleOf(pin) {
    for (const [group, cfg] of Object.entries(this.map)) {
      if (typeof cfg !== 'object') continue;
      for (const [k, v] of Object.entries(cfg)) {
        if (NON_PIN_KEYS.has(k)) continue;
        if (v === pin) return `${group}.${k}`;
      }
    }
    return null;
  }

  toJSON() {
    return { preset: this.preset, map: clone(this.map) };
  }

  /**
   * A pin map from its JSON form.  A missing or unknown preset means "this
   * board's map" — the same default `new PinMap()` uses — so `fromJSON({})`
   * is the ATS-Mini V4 map and never the Custom preset: the encoder, the panel
   * and the radio have to sit on the pins the board profile wires them to, or
   * every key press lands on a GPIO nothing reads.
   */
  static fromJSON(obj) {
    const o = obj || {};
    const preset = o.preset && ATS_PRESETS[o.preset] ? o.preset : DEFAULT_PRESET;
    const p = new PinMap(preset);
    if (o.map) p.map = clone(o.map);
    if (o.preset && ATS_PRESETS[o.preset]) p.preset = o.preset;
    return p;
  }
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}
