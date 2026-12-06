// ATS-Mini pin map, including the custom pin map of "block 2".
//
// ATS-Mini V3 / V4 presets use the wiring of the real board.  The custom map
// exists so a user can rewire the LCD, the SI4732 I2C bus, the rotary encoder
// and the block-2 audio input (GPIO11 ADC microphone or the three-wire I2S
// input on GPIO12/13/14) and have the emulator's peripherals follow those pins
// instead of the preset ones.

export const ATS_PRESETS = {
  v3: {
    name: 'ATS-Mini V3',
    lcd: { sclk: 12, mosi: 11, dc: 9, cs: 10, rst: 14, bl: 46 },
    i2c: { sda: 2, scl: 3, addr: 0x11 },
    encoder: { a: 4, b: 5, btn: 6 },
    audio: { mode: 'i2s', bck: 15, ws: 16, din: 17, micAdc: -1 },
  },
  v4: {
    name: 'ATS-Mini V4',
    lcd: { sclk: 12, mosi: 11, dc: 9, cs: 10, rst: 14, bl: 47 },
    i2c: { sda: 8, scl: 18, addr: 0x11 },
    encoder: { a: 4, b: 5, btn: 6 },
    audio: { mode: 'i2s', bck: 15, ws: 16, din: 17, micAdc: -1 },
  },
  custom: {
    name: 'Custom (block 2)',
    lcd: { sclk: 12, mosi: 11, dc: 9, cs: 10, rst: 14, bl: 46 },
    i2c: { sda: 2, scl: 3, addr: 0x11 },
    encoder: { a: 4, b: 5, btn: 6 },
    audio: { mode: 'adc', micAdc: 11, bck: 12, ws: 13, din: 14, gain: 24 },
  },
};

export const PIN_ROLES = [
  ['lcd.sclk', 'LCD SCLK'], ['lcd.mosi', 'LCD MOSI'], ['lcd.dc', 'LCD D/C'],
  ['lcd.cs', 'LCD CS'], ['lcd.rst', 'LCD RST'], ['lcd.bl', 'LCD BL'],
  ['i2c.sda', 'SI4732 SDA'], ['i2c.scl', 'SI4732 SCL'],
  ['encoder.a', 'Encoder A'], ['encoder.b', 'Encoder B'], ['encoder.btn', 'Encoder BTN'],
  ['audio.micAdc', 'Mic ADC (block 2)'], ['audio.bck', 'I2S BCK'], ['audio.ws', 'I2S WS'],
  ['audio.din', 'I2S DIN'],
];

export class PinMap {
  constructor(preset = 'v3') {
    this.preset = preset;
    this.map = clone(ATS_PRESETS[preset] || ATS_PRESETS.v3);
    this.preset = ATS_PRESETS[preset] ? preset : 'v3';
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
    if (!['adc', 'i2s', 'none'].includes(mode)) throw new Error('bad audio mode');
    this.map.audio.mode = mode;
    this.preset = 'custom';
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

  /** role of a GPIO pin, e.g. 11 -> "lcd.mosi" (first match) */
  roleOf(pin) {
    for (const [group, cfg] of Object.entries(this.map)) {
      if (typeof cfg !== 'object') continue;
      for (const [k, v] of Object.entries(cfg)) {
        if (v === pin && k !== 'addr' && k !== 'mode' && k !== 'gain') return `${group}.${k}`;
      }
    }
    return null;
  }

  toJSON() {
    return { preset: this.preset, map: clone(this.map) };
  }

  static fromJSON(obj) {
    const p = new PinMap(obj.preset || 'custom');
    p.map = clone(obj.map);
    p.preset = obj.preset || 'custom';
    return p;
  }
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}
