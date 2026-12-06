// Board profiles: the parts a vendored ESP32 product puts around the chip.
//
// A board profile never contains chip register addresses.  It names the display
// and radio drivers the SoC should instantiate, the pin map those parts use, and
// any board-level extras (audio tap, power pins).  Adding a new ATS-Mini
// revision, or a completely different radio, is a matter of adding an entry
// here.

import { ATS_PRESETS } from '../peripherals/pinmap.js';

export const ATS_MINI_V4 = {
  id: 'ats-mini-v4',
  name: 'ATS-Mini V4 (ESP32-S3-WROOM-1 N16R8, ST7789 8-bit 8080, SI4732)',
  chip: 'esp32s3',
  /** Parts the SoC instantiates.  `driver` selects a device model. */
  parts: {
    display: {
      driver: 'st7789',
      width: 320,
      height: 170,
      bus: 'i80', // driven through LCD_CAM by the real firmware
    },
    radio: {
      driver: 'si4732',
      bus: 'i2c0',
      address: 0x11,
      resetGpio: 16,
      enableGpio: 15,
    },
    wireless: { wifi: true, ble: true }, // virtual radios, see wireless.js
  },
  /** Pin map preset (src/peripherals/pinmap.js). */
  pinmap: ATS_PRESETS.v4,
  pinPreset: 'v4',
  /** Board extras the UI may expose. */
  presets: ATS_PRESETS,
};

export const LILYGO_T_EMBED = {
  id: 'lilygo-t-embed',
  name: 'LilyGO T-Embed SI4732 (SPI panel)',
  chip: 'esp32s3',
  parts: {
    display: { driver: 'st7789', width: 320, height: 170, bus: 'spi' },
    radio: { driver: 'si4732', bus: 'i2c0', address: 0x11, resetGpio: 16, enableGpio: 46 },
    wireless: { wifi: true, ble: true },
  },
  pinmap: ATS_PRESETS.lilygo,
  pinPreset: 'lilygo',
  presets: ATS_PRESETS,
};

export const BOARDS = {
  'ats-mini-v4': ATS_MINI_V4,
  'lilygo-t-embed': LILYGO_T_EMBED,
};

export const DEFAULT_BOARD = ATS_MINI_V4;

export default BOARDS;
