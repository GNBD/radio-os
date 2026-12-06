// ESP32-S3 chip profile.
//
// Everything on this page is a property of the *chip*: no board knowledge
// (which panel, which radio, which pin drives what) may appear here.  A board
// profile (src/boards/*.js) picks one of these and declares the parts it
// solders around it; the SoC then instantiates those parts.
//
// Keeping the split this way is what lets another ESP32 product be modelled by
// adding a chip profile, and another ATS-Mini revision by adding a board.

export const ESP32S3_MAP = {
  DROM_BASE: 0x3c000000,
  DROM_SIZE: 0x800000,
  IROM_BASE: 0x42000000,
  IROM_SIZE: 0x800000,
  PSRAM_BASE: 0x3c800000, // D-bus PSRAM window (8 MB module)
  PSRAM_IBASE: 0x42800000,
  PSRAM_SIZE: 0x800000,
  DRAM_BASE: 0x3fc88000,
  DRAM_SIZE: 0x80000, // 512 KiB internal SRAM
  IRAM_BASE: 0x40370000,
  ROM_BASE: 0x40000000,
  ROM_SIZE: 0x60000,
  ROM_DATA: 0x3ff00000, // ROM data area (ets_rom_layout_p and friends)
  ROM_DATA_SIZE: 0x40000,
  RTC_SLOW: 0x50000000,
  RTC_SLOW_SIZE: 0x2000,
  MMU_ENTRY_NUM: 512, // per bus (D-bus entries 0..511, I-bus 512..1023)
  MMU_PAGE_SIZE: 0x10000,
  MMU_ENTRY_INVALID: 1 << 14,
  MMU_ENTRY_PSRAM: 1 << 15,
  MMU_ENTRY_PAGE_MASK: 0x3fff,
  MMU_DBUS_OFFSET: 0,
  MMU_IBUS_OFFSET: 512,
};

/** Peripheral register blocks (addresses are the chip's, not the board's). */
export const ESP32S3_PERIPHERALS = {
  UART0: 0x60000000,
  UART1: 0x60010000,
  SPI1: 0x60002000, // SPI0/1 flash + cache controller registers
  SPI0: 0x60003000,
  GPIO: 0x60004000,
  RTC_CNTL: 0x60008000,
  IO_MUX: 0x60009000,
  I2C_ANA_MST: 0x6000e000, // analog I2C master (PHY / BBPLL registers)
  I2C0: 0x60013000,
  I2C1: 0x60027000,
  SPI2: 0x60024000,
  SPI3: 0x60025000,
  SYSTIMER: 0x60023000,
  TIMG0: 0x6001f000,
  TIMG1: 0x60020000,
  I2S0: 0x6001d000,
  EFUSE: 0x60007000,
  SENS: 0x60008800,
  RTC_IO: 0x60008400,
  SYSREG: 0x600c0000, // SYSTEM (clock/reset control)
  INTR: 0x600c2000, // interrupt matrix
  EXTMEM: 0x600c4000, // cache controller + MMU table
  MMU_TABLE: 0x600c5000,
  GDMA: 0x6003f000,
  LCD_CAM: 0x60041000,
  WIFI_CTRL: 0x600a0000, // virtual control block documented in README
};

export const ESP32S3_CHIP = {
  id: 'esp32s3',
  name: 'ESP32-S3 (Xtensa LX7, dual core)',
  cores: 2,
  /** PRID bit 13 carries the core id on this chip. */
  pridCore1: 0x2000,
  map: ESP32S3_MAP,
  peripherals: ESP32S3_PERIPHERALS,
  /** Peripherals the chip can attach to a board part. */
  caps: {
    parallelLcd: true, // LCD_CAM 8/16-bit 8080
    i2c: 2,
    gpioMatrix: true,
    externalRam: true, // OPI/quad PSRAM through the MMU
  },
};

export default ESP32S3_CHIP;
