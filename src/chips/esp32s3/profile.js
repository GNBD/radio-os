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
  // External-memory windows as the silicon has them: each bus sees a 32 MB
  // window split into 512 x 64 KiB pages, and every page is translated by the
  // cache MMU to a flash page or (bit 15) a PSRAM page.  The page under a
  // window is *not* fixed: the second-stage bootloader reprograms entries
  // (it maps entry 511 to flash page 0 while it parses the app header), so a
  // model that pins DROM to the first 8 MB of flash reads the wrong bytes.
  DBUS_BASE: 0x3c000000,
  DBUS_SIZE: 0x2000000,
  IBUS_BASE: 0x42000000,
  IBUS_SIZE: 0x2000000,
  DROM_BASE: 0x3c000000, // historical alias of DBUS_BASE (loaders, tests)
  DROM_SIZE: 0x2000000,
  IROM_BASE: 0x42000000, // historical alias of IBUS_BASE
  IROM_SIZE: 0x2000000,
  PSRAM_BASE: 0x3c800000, // where esp_psram maps the 8 MB module (d-bus)
  PSRAM_IBASE: 0x42800000,
  PSRAM_SIZE: 0x800000, // physical PSRAM (APS6408L, 8 MB)
  DRAM_BASE: 0x3fc88000,
  DRAM_SIZE: 0x80000, // 512 KiB internal SRAM
  IRAM_BASE: 0x40370000,
  ROM_BASE: 0x40000000,
  ROM_SIZE: 0x60000,
  ROM_DATA: 0x3ff00000, // ROM data area (ets_rom_layout_p and friends)
  ROM_DATA_SIZE: 0x40000,
  // RTC (LP) RAM.  On the ESP32-S3 the 8 KiB "slow" RTC memory sits in the
  // peripheral window at 0x600FE000 (SOC_RTC_SLOW_MEM_BASE), not at the
  // ESP32-classic 0x50000000: the real firmware's own image carries an
  // RTC_DATA_ATTR segment at 0x600FE000, and heap_caps_init() registers the
  // leftover of that window as an RTC heap region ("At 600FE060 len 1F88" in the
  // boot log).  0x50000000 stays as the alias ESP32 code expects.
  RTC_SLOW: 0x600fe000,
  RTC_SLOW_SIZE: 0x2000,
  RTC_SLOW_ALIAS: 0x50000000,
  // One MMU table, shared by both buses.  The S3 has no per-bus table: entry
  // (vaddr & 0x1FFFFFF) >> 16 translates the 64 KiB page at the same linear
  // offset of the D-bus (0x3C000000) and I-bus (0x42000000) windows alike
  // (components/soc/esp32s3/include/soc/ext_mem_defs.h: SOC_MMU_VADDR_MASK is
  // 0x1FFFFFF for both).  That is also what ESP-IDF's own MMU HAL reads and
  // writes (mmu_ll_read_entry -> DR_REG_MMU_TABLE + entry_id*4), so a model with
  // separate I/D banks makes esp_mmu_vaddr_to_paddr() see unmapped pages for
  // code that is executing.
  MMU_ENTRY_NUM: 512,
  MMU_VADDR_MASK: 0x1ffffff,
  MMU_PAGE_SIZE: 0x10000,
  MMU_ENTRY_INVALID: 1 << 14,
  MMU_ENTRY_PSRAM: 1 << 15,
  MMU_ENTRY_PAGE_MASK: 0x3fff, // physical page number in the 1 GiB paddr space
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
  FE: 0x60006000, // RF front-end (AGC codes, calibration control/status)
  WIFI_MAC: 0x60033000, // Wi-Fi MAC + modem power/clock handshake
  EFUSE: 0x60007000,
  SENS: 0x60008800,
  RTC_IO: 0x60008400,
  SYSREG: 0x600c0000, // SYSTEM (clock/reset control)
  INTR: 0x600c2000, // interrupt matrix
  EXTMEM: 0x600c4000, // cache controller + MMU table
  MMU_TABLE: 0x600c5000,
  GDMA: 0x6003f000,
  RNG: 0x60035000, // hardware entropy source (RNG_DATA_REG at +0x7c)
  AES: 0x6003a000,
  SHA: 0x6003b000, // SHA-1/224/256 accelerator (Wi-Fi blob hashes one block at init)
  LCD_CAM: 0x60041000,
  USB_SERIAL_JTAG: 0x60038000, // USB CDC console (CDCOnBoot=cdc / USBMode=hwcdc)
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
