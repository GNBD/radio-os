// Built-in sample firmware for the ATS-Mini web emulator.
//
// This builds a genuine ESP32-S3 application image (`0xE9` header, two
// segments, checksum) whose Xtensa LX7 code the emulator really executes:
//
//   1. sets up its stack and UART0, prints the boot log
//   2. brings up the ST7789 320x170 panel over SPI2 (GPIO-matrix style writes)
//      and streams a 320x170 splash bitmap to it, 32 bytes per SPI transaction
//   3. powers up the SI4732 over I2C0, reads GET_REV and prints the revision
//   4. parks in its main loop
//
// The splash bitmap is generated here (host side) and linked into the data
// segment, exactly like a `splash.h` array in a real Arduino sketch; the
// firmware copies it out with its own loop.
//
// Image layout:
//   segment 0: code + literal pool at 0x40380000 (IRAM)
//   segment 1: strings + splash + stack top at 0x3FCC0000 (DRAM)

import { Asm } from './asm.js';
import { renderSplash } from './splash.js';

export const SAMPLE_CODE_ADDR = 0x40380000;
export const SAMPLE_DATA_ADDR = 0x3fcc0000;

const UART0 = 0x60000000;
const GPIO = 0x60004000;
const SPI2 = 0x60024000;
const I2C0 = 0x60013000;

// ATS-Mini V4 control pins (must match peripherals/pinmap.js preset "v4").
// The demo drives the panel over SPI2 (a synthetic bus); the real V4 board
// uses the same CS/DC/RST/BL lines with an 8-bit parallel data bus.
const PIN_LCD_DC = 7;
const PIN_LCD_CS = 6;
const PIN_LCD_RST = 5;
const PIN_LCD_BL = 38;

const SCREEN_W = 320;
const SCREEN_H = 170;

export function buildSampleFirmware() {
  // ---------- data segment ------------------------------------------
  const D = new Asm(SAMPLE_DATA_ADDR);
  D.label('d_stack_top');
  D.word(0x3fcf0000);
  D.label('s_banner');
  D.ascii('ESP-ROM:esp32s3-20210327\r\n');
  D.ascii('Build:Mar 27 2021\r\n');
  D.ascii('rst:0x1 (POWERON),boot:0x8 (SPI_FAST_FLASH_BOOT)\r\n');
  D.ascii('\r\n*** ATS-MINI WEB EMULATOR : SAMPLE BOOT IMAGE ***\r\n');
  D.bytes([0]);
  D.label('s_cpu');
  D.asciiz('[cpu ] Xtensa LX7 @240MHz (emulated) core 0\r\n');
  D.label('s_lcd');
  D.asciiz('[lcd ] ST7789 320x170 init ok, blitting splash (108800 B)\r\n');
  D.label('s_spi');
  D.asciiz('[spi ] SPI2 master mode, MOSI/SCLK/DC/CS on GPIO 11/12/9/10\r\n');
  D.label('s_i2c');
  D.asciiz('[i2c ] SI4732 POWER_UP + GET_REV on SDA/SCL GPIO 2/3\r\n');
  D.label('s_rev');
  D.asciiz('[i2c ] SI4732 revision: ');
  D.bytes([0]);
  D.label('s_rssi');
  D.asciiz('[tuner] FM 98.90 MHz tuned, RSSI ');
  D.bytes([0]);
  D.label('s_dbuv');
  D.asciiz(' dBuV\r\n');
  D.bytes([0]);
  D.label('s_ok');
  D.asciiz('\r\nBOOT OK - stage 1 (CPU / ST7789 / SI4732)\r\n');
  D.ascii('[main] idle loop (encoder, audio and Wi-Fi UI live in the emulator)\r\n');
  D.bytes([0]);

  const splash = renderSplash(SCREEN_W, SCREEN_H);
  D.align(4);
  D.label('d_splash');
  D.bytes(splash.bytesSwapped); // little-endian 32-bit loads -> MSB-first SPI words
  D.label('d_splash_end');

  // 8-bit 8080 (i80) strip pushed through LCD_CAM + GDMA: 16x8 pixels,
  // four colour quadrants so the test can recognise it in the framebuffer.
  const i80buf = [];
  const quad = [0xf800, 0x07e0, 0x001f, 0xffe0]; // red, green, blue, yellow
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 16; x++) {
      const c = quad[((y < 4) ? 0 : 2) + ((x < 8) ? 0 : 1)];
      i80buf.push((c >> 8) & 0xff, c & 0xff); // RGB565, big endian on the bus
    }
  }
  D.align(4);
  D.label('d_i80_desc');
  D.word(0); D.word(0); D.word(0);
  D.label('d_i80_pixels');
  D.bytes(i80buf);
  D.label('d_i80_pixels_end');

  const dataImg = D.assemble();
  const dataAddr = (name) => SAMPLE_DATA_ADDR + (dataImg.labels.get(name) - SAMPLE_DATA_ADDR);
  const splashLen = splash.pixels * 2;

  // ---------- code segment ------------------------------------------
  const A = new Asm(SAMPLE_CODE_ADDR);
  const literals = [];
  const lit = (value) => {
    const name = `L${literals.length}`;
    literals.push({ name, value: value >>> 0 });
    return name;
  };
  const lda = (reg, absAddr) => A.l32r(reg, lit(absAddr)); // load absolute address
  const ldw = (reg, value) => A.l32r(reg, lit(value));     // load 32-bit constant
  const set32 = (reg, value) => {
    const v = value | 0;
    if (v >= -2048 && v <= 2047) A.movi(reg, v); else ldw(reg, v);
  };

  const prologue = (frame) => { A.addi('a1', 'a1', -frame); A.s32i('a0', 'a1', frame - 4); };
  const epilogue = (frame) => { A.l32i('a0', 'a1', frame - 4); A.addi('a1', 'a1', frame); A.ret(); };

  A.label('_start');
  A.movi('a15', 0);                      // a15 is the "always false" condition
  lda('a1', dataAddr('d_stack_top'));
  A.l32i('a1', 'a1', 0);                 // stack top
  A.movi('a2', 0);

  // UART0 clock divider (cosmetic in the model)
  ldw('a2', UART0);
  A.movi('a3', 5);
  A.s32i('a3', 'a2', 0x14);

  lda('a2', dataAddr('s_banner'));
  A.call0('puts');
  lda('a2', dataAddr('s_cpu'));
  A.call0('puts');
  lda('a2', dataAddr('s_spi'));
  A.call0('puts');

  // ---- panel -------------------------------------------------------
  A.call0('lcd_init');
  lda('a2', dataAddr('s_lcd'));
  A.call0('puts');
  A.call0('lcd_splash');
  A.call0('lcd_i80_strip');

  // ---- tuner -------------------------------------------------------
  lda('a2', dataAddr('s_i2c'));
  A.call0('puts');
  A.call0('si4732_init');
  lda('a2', dataAddr('s_rev'));
  A.call0('puts');
  A.call0('si4732_print_rev');
  lda('a2', dataAddr('s_rssi'));
  A.call0('puts');
  A.call0('si4732_print_rssi');
  lda('a2', dataAddr('s_dbuv'));
  A.call0('puts');

  lda('a2', dataAddr('s_ok'));
  A.call0('puts');

  A.label('idle');
  A.nop_n();
  A.beqz('a15', 'idle');

  // ---- puts(a2 = C string) ----------------------------------------
  A.align(4);
  A.label('puts');
  ldw('a4', UART0);
  A.label('puts_loop');
  A.l8ui('a3', 'a2', 0);
  A.beqz('a3', 'puts_done');
  A.s8i('a3', 'a4', 0);
  A.addi('a2', 'a2', 1);
  A.beqz('a15', 'puts_loop');
  A.label('puts_done');
  A.ret();

  // ---- putc(a2 = char) --------------------------------------------
  A.align(4);
  A.label('putc');
  ldw('a4', UART0);
  A.s8i('a2', 'a4', 0);
  A.ret();

  // ---- print_dec(a2 = 0..255) -------------------------------------
  A.align(4);
  A.label('print_dec');
  prologue(16);
  A.s32i('a2', 'a1', 0);
  A.movi('a3', 100);
  A.blt('a2', 'a3', 'pd_tens');
  // hundreds digit
  A.movi('a5', 0);
  A.label('pd_h_loop');
  A.blt('a2', 'a3', 'pd_h_done');
  A.sub('a2', 'a2', 'a3');
  A.addi('a5', 'a5', 1);
  A.beqz('a15', 'pd_h_loop');
  A.label('pd_h_done');
  A.addi('a5', 'a5', 0x30);
  A.mov_n('a6', 'a2');
  A.mov_n('a2', 'a5');
  A.call0('putc');
  A.mov_n('a2', 'a6');
  A.label('pd_tens');
  A.movi('a3', 10);
  A.blt('a2', 'a3', 'pd_units');
  A.movi('a5', 0);
  A.label('pd_t_loop');
  A.blt('a2', 'a3', 'pd_t_done');
  A.sub('a2', 'a2', 'a3');
  A.addi('a5', 'a5', 1);
  A.beqz('a15', 'pd_t_loop');
  A.label('pd_t_done');
  A.addi('a5', 'a5', 0x30);
  A.mov_n('a6', 'a2');
  A.mov_n('a2', 'a5');
  A.call0('putc');
  A.mov_n('a2', 'a6');
  A.label('pd_units');
  A.addi('a2', 'a2', 0x30);
  A.call0('putc');
  epilogue(16);

  // ---- print_hex2(a2 = byte) --------------------------------------
  A.align(4);
  A.label('print_hex2');
  prologue(16);
  A.s32i('a2', 'a1', 0);
  A.srli('a3', 'a2', 4);
  A.mov_n('a2', 'a3');
  A.call0('print_hex1');
  A.l32i('a2', 'a1', 0);
  A.movi('a3', 0x0f);
  A.and('a2', 'a2', 'a3');
  A.call0('print_hex1');
  epilogue(16);

  A.align(4);
  A.label('print_hex1');
  A.movi('a3', 10);
  A.blt('a2', 'a3', 'ph_dec');
  A.addi('a2', 'a2', 0x37);
  A.beqz('a15', 'ph_out');
  A.label('ph_dec');
  A.addi('a2', 'a2', 0x30);
  A.label('ph_out');
  A.beqz('a15', 'putc');

  // ---- SPI byte / command -----------------------------------------
  A.align(4);
  A.label('spi_byte');           // a2 = byte, DC must be high
  ldw('a3', SPI2);
  A.slli('a2', 'a2', 24);
  A.s32i('a2', 'a3', 0x98);      // SPI_W0
  A.movi('a2', 7);               // 8 bits
  A.s32i('a2', 'a3', 0x1c);      // SPI_MS_DLEN
  set32('a2', 1 << 24);
  A.s32i('a2', 'a3', 0x00);      // SPI_CMD.USR
  A.ret();

  A.align(4);
  A.label('spi_cmd');            // a2 = command byte (D/C low)
  prologue(16);
  A.s32i('a2', 'a1', 0);
  ldw('a3', GPIO);
  set32('a4', 1 << PIN_LCD_DC);
  A.s32i('a4', 'a3', 0x0c);      // DC low (W1TC)
  A.l32i('a2', 'a1', 0);
  A.call0('spi_byte');
  ldw('a3', GPIO);               // spi_byte uses a3 for the SPI base
  set32('a4', 1 << PIN_LCD_DC);
  A.s32i('a4', 'a3', 0x08);      // DC high (W1TS)
  epilogue(16);

  A.align(4);
  A.label('spi_data');           // a2 = data byte (tail call, keeps a0)
  A.j('spi_byte');

  A.align(4);
  A.label('spi_word');           // a2 = 16-bit value, sends high byte first
  prologue(16);
  A.s32i('a2', 'a1', 0);
  A.srli('a2', 'a2', 8);
  A.call0('spi_data');
  A.l32i('a2', 'a1', 0);
  A.movi('a3', 0xff);
  A.and('a2', 'a2', 'a3');
  A.call0('spi_data');
  epilogue(16);

  A.align(4);
  A.label('lcd_window');         // a2=x0 a3=y0 a4=x1 a5=y1
  prologue(32);
  A.s32i('a2', 'a1', 0);
  A.s32i('a3', 'a1', 4);
  A.s32i('a4', 'a1', 8);
  A.s32i('a5', 'a1', 12);
  A.movi('a2', 0x2a);
  A.call0('spi_cmd');
  A.l32i('a2', 'a1', 0); A.call0('spi_word');
  A.l32i('a2', 'a1', 8); A.call0('spi_word');
  A.movi('a2', 0x2b);
  A.call0('spi_cmd');
  A.l32i('a2', 'a1', 4); A.call0('spi_word');
  A.l32i('a2', 'a1', 12); A.call0('spi_word');
  A.movi('a2', 0x2c);
  A.call0('spi_cmd');            // RAMWR
  epilogue(32);

  A.align(4);
  A.label('lcd_init');
  prologue(16);
  ldw('a3', GPIO);
  // enable outputs: CS, DC, RST (GPIO < 32) and BL (GPIO46 -> OUT1)
  set32('a4', 1 << PIN_LCD_CS); A.s32i('a4', 'a3', 0x24);   // GPIO_ENABLE_W1TS
  set32('a4', 1 << PIN_LCD_DC); A.s32i('a4', 'a3', 0x24);
  set32('a4', 1 << PIN_LCD_RST); A.s32i('a4', 'a3', 0x24);
  set32('a4', 1 << (PIN_LCD_BL - 32));
  A.s32i('a4', 'a3', 0x30);      // GPIO_ENABLE1_W1TS
  // CS low
  set32('a4', 1 << PIN_LCD_CS);
  A.s32i('a4', 'a3', 0x0c);
  // backlight on (GPIO46 = OUT1 bit 14)
  set32('a4', 1 << (PIN_LCD_BL - 32));
  A.s32i('a4', 'a3', 0x14);      // GPIO_OUT1_W1TS
  // reset pulse (high -> low -> high)
  set32('a4', 1 << PIN_LCD_RST);
  A.s32i('a4', 'a3', 0x08);
  A.s32i('a4', 'a3', 0x0c);
  A.s32i('a4', 'a3', 0x08);

  A.movi('a2', 0x01); A.call0('spi_cmd');   // SWRESET
  A.movi('a2', 0x11); A.call0('spi_cmd');   // SLPOUT
  A.movi('a2', 0x3a); A.call0('spi_cmd');   // COLMOD
  A.movi('a2', 0x55); A.call0('spi_data');  //   16 bit/pixel
  A.movi('a2', 0x36); A.call0('spi_cmd');   // MADCTL
  A.movi('a2', 0x00); A.call0('spi_data');
  A.movi('a2', 0x13); A.call0('spi_cmd');   // NORON
  A.movi('a2', 0x29); A.call0('spi_cmd');   // DISPON
  epilogue(16);

  // ---- 8-bit parallel (i80) strip through LCD_CAM + GDMA -------------
  A.align(4);
  A.label('lcd_i80_strip');
  prologue(32);
  A.movi('a2', 280); A.movi('a3', 10); A.movi('a4', 295); A.movi('a5', 17);
  A.call0('lcd_window');                 // CASET/RASET/RAMWR over SPI
  lda('a3', dataAddr('d_i80_desc'));
  lda('a4', dataAddr('d_i80_pixels'));
  A.s32i('a4', 'a3', 4);                 // descriptor buffer address
  ldw('a5', (i80buf.length) | ((i80buf.length) << 12) | (1 << 28));
  A.s32i('a5', 'a3', 0);                 // size | length | err_eof
  ldw('a5', 0);
  A.s32i('a5', 'a3', 8);                 // no next descriptor
  ldw('a6', 0x6003f000);                 // GDMA
  A.s32i('a3', 'a6', 0x20);              // IN_LINK (channel 0)
  ldw('a7', 0x60041000);                 // LCD_CAM
  set32('a5', 0x2c);                     // RAMWR command phase
  A.s32i('a5', 'a7', 0x28);              // LCD_CMD_VAL (0x28)
  set32('a5', (1 << 27) | (1 << 26) | (1 << 24)); // START | CMD | DOUT
  A.s32i('a5', 'a7', 0x14);              // LCD_USER -> runs the transfer
  epilogue(32);

  A.align(4);
  A.label('lcd_splash');
  prologue(48);
  A.movi('a2', 0);
  A.movi('a3', 0);
  A.movi('a4', SCREEN_W - 1);
  A.movi('a5', SCREEN_H - 1);
  A.call0('lcd_window');
  lda('a2', dataAddr('d_splash'));
  ldw('a3', splashLen);
  A.s32i('a2', 'a1', 0);         // cursor
  A.s32i('a3', 'a1', 4);         // remaining
  A.label('ls_loop');
  A.l32i('a3', 'a1', 4);
  A.beqz('a3', 'ls_done');
  ldw('a4', SPI2);
  A.movi('a5', 0);
  A.label('ls_words');
  A.l32i('a2', 'a1', 0);
  A.l32i('a6', 'a2', 0);
  A.add('a7', 'a4', 'a5');
  A.s32i('a6', 'a7', 0x98);      // W0..W7 at 0x98+4*i
  A.addi('a2', 'a2', 4);
  A.s32i('a2', 'a1', 0);
  A.addi('a5', 'a5', 4);
  A.movi('a6', 32);
  A.blt('a5', 'a6', 'ls_words');
  A.movi('a6', 255);             // 256 bits = 32 bytes
  A.s32i('a6', 'a4', 0x1c);
  set32('a6', 1 << 24);
  A.s32i('a6', 'a4', 0x00);      // trigger
  A.l32i('a3', 'a1', 4);
  A.addi('a3', 'a3', -32);
  A.s32i('a3', 'a1', 4);
  A.beqz('a15', 'ls_loop');
  A.label('ls_done');
  epilogue(48);

  // ---- SI4732 I2C --------------------------------------------------
  A.align(4);
  A.label('i2c_byte');           // a2 = byte
  ldw('a3', I2C0);
  A.s32i('a2', 'a3', 0x1c);      // I2C_DATA
  A.ret();

  A.align(4);
  A.label('i2c_sel');            // slave address 0x11
  ldw('a3', I2C0);
  A.movi('a2', 0x22);
  A.s32i('a2', 'a3', 0x10);      // I2C_SLAVE_ADDR
  A.ret();

  A.align(4);
  A.label('i2c_cmd');            // a2 = opcode<<11 | byte_num
  ldw('a3', I2C0);
  A.s32i('a2', 'a3', 0x58);      // COMD0
  set32('a2', 4 << 11);          // END
  A.s32i('a2', 'a3', 0x5c);
  set32('a2', 1 << 5);
  A.s32i('a2', 'a3', 0x04);      // CTR.TRANS_START
  A.ret();

  A.align(4);
  A.label('si4732_cmd1');        // a2 = command byte (single byte write)
  prologue(16);
  A.s32i('a2', 'a1', 0);
  A.call0('i2c_sel');
  A.l32i('a2', 'a1', 0);
  A.call0('i2c_byte');
  set32('a2', 1 << 11);         // WRITE
  A.call0('i2c_cmd');
  epilogue(16);

  A.align(4);
  A.label('si4732_init');
  prologue(16);
  A.call0('i2c_sel');
  A.movi('a2', 0x01); A.call0('i2c_byte');   // POWER_UP
  A.movi('a2', 0x01); A.call0('i2c_byte');   // FM receive (CTUN=0, FUNC=1)
  set32('a2', (1 << 11) | 2);   // WRITE 2 bytes
  A.call0('i2c_cmd');
  A.movi('a2', 0x10);            // GET_REV
  A.call0('si4732_cmd1');
  // tune FM 98.90 MHz: 0x20, 0x00, 0x26, 0x96 (9890 * 10 kHz)
  A.call0('i2c_sel');
  A.movi('a2', 0x20); A.call0('i2c_byte');
  A.movi('a2', 0x00); A.call0('i2c_byte');
  A.movi('a2', 0x26); A.call0('i2c_byte');   // 9890 * 10 kHz
  A.movi('a2', 0xa2); A.call0('i2c_byte');
  set32('a2', (1 << 11) | 4);
  A.call0('i2c_cmd');
  epilogue(16);

  // Reads 9 bytes (status + revision) produced by GET_REV.
  A.align(4);
  A.label('si4732_print_rev');
  prologue(32);
  ldw('a3', I2C0);
  A.movi('a2', 0);
  A.s32i('a2', 'a3', 0x58);       // COMD0 = RSTART
  set32('a2', (3 << 11) | 1);    // READ 1
  A.s32i('a2', 'a3', 0x5c);
  A.s32i('a2', 'a3', 0x60);
  A.s32i('a2', 'a3', 0x64);
  A.s32i('a2', 'a3', 0x68);
  A.s32i('a2', 'a3', 0x6c);
  A.s32i('a2', 'a3', 0x70);
  A.s32i('a2', 'a3', 0x74);
  A.s32i('a2', 'a3', 0x78);
  A.s32i('a2', 'a3', 0x7c);
  set32('a2', (2 << 11));
  A.s32i('a2', 'a3', 0x80);       // STOP
  set32('a2', (4 << 11));
  A.s32i('a2', 'a3', 0x84);       // END
  set32('a2', 1 << 5);
  A.s32i('a2', 'a3', 0x04);       // TRANS_START
  // read 9 bytes from the data FIFO and print them
  A.movi('a5', 0);
  A.label('spr_loop');
  A.movi('a6', 9);
  A.bge('a5', 'a6', 'spr_done');
  A.s32i('a5', 'a1', 0);
  ldw('a3', I2C0);                // print_hex2 clobbers a3
  A.l32i('a2', 'a3', 0x1c);
  A.call0('print_hex2');
  A.l32i('a5', 'a1', 0);
  A.addi('a5', 'a5', 1);
  A.beqz('a15', 'spr_loop');
  A.label('spr_done');
  epilogue(32);

  A.align(4);
  A.label('si4732_print_rssi');
  prologue(32);
  // FM_TUNE_STATUS -> status, resp1, resp2, freqHi, freqLo, RSSI, SNR ...
  A.call0('i2c_sel');
  A.movi('a2', 0x22);
  A.call0('i2c_byte');
  A.movi('a2', 0x00);            // INTACK
  A.call0('i2c_byte');
  set32('a2', (1 << 11) | 2);
  A.call0('i2c_cmd');
  ldw('a3', I2C0);
  A.movi('a2', 0); A.s32i('a2', 'a3', 0x58);        // RSTART
  set32('a2', (3 << 11) | 1);
  A.s32i('a2', 'a3', 0x5c);
  A.s32i('a2', 'a3', 0x60);
  A.s32i('a2', 'a3', 0x64);
  A.s32i('a2', 'a3', 0x68);
  A.s32i('a2', 'a3', 0x6c);
  A.s32i('a2', 'a3', 0x70);
  set32('a2', (2 << 11)); A.s32i('a2', 'a3', 0x74);
  set32('a2', (4 << 11)); A.s32i('a2', 'a3', 0x78);
  set32('a2', 1 << 5); A.s32i('a2', 'a3', 0x04);
  // discard 5 bytes, keep the 6th (RSSI)
  A.movi('a5', 0);
  A.label('sprs_loop');
  A.movi('a6', 5);
  A.bge('a5', 'a6', 'sprs_done');
  A.l32i('a2', 'a3', 0x1c);
  A.addi('a5', 'a5', 1);
  A.beqz('a15', 'sprs_loop');
  A.label('sprs_done');
  A.l32i('a2', 'a3', 0x1c);
  A.call0('print_dec');
  epilogue(32);

  // literal pool (must stay within +-32 KiB of every l32r)
  A.align(4);
  A.label('literals');
  for (const l of literals) {
    A.label(l.name);
    A.word(l.value);
  }

  const codeImg = A.assemble();
  const image = makeImage([
    { addr: SAMPLE_CODE_ADDR, data: codeImg.bytes },
    { addr: SAMPLE_DATA_ADDR, data: dataImg.bytes },
  ], SAMPLE_CODE_ADDR);
  return { image, codeSize: codeImg.bytes.length, dataSize: dataImg.bytes.length, splashLen, codeLabels: codeImg.labels };
}

/** Wrap segments into a valid ESP32-S3 application image (0xE9). */
export function makeImage(segments, entry) {
  const parts = [];
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = segments.length;
  header[2] = 0x02; // DIO
  header[3] = 0x2f; // 80 MHz / 16 MB
  header[4] = entry & 0xff;
  header[5] = (entry >> 8) & 0xff;
  header[6] = (entry >> 16) & 0xff;
  header[7] = (entry >>> 24) & 0xff;
  header[8] = 0xee; // extended header marker
  header[9] = 0x00;
  header[23] = 0x00;
  parts.push(header);
  const ext = new Uint8Array(16);
  ext[0] = 0xee; ext[1] = 0x00; ext[2] = 0x00; ext[3] = 0x09; // chip id 9 = ESP32-S3
  parts.push(ext);
  let checksum = 0xef;
  for (const seg of segments) {
    if (seg.data.length % 4) {
      const padded = new Uint8Array(seg.data.length + (4 - (seg.data.length % 4)));
      padded.set(seg.data);
      seg = { ...seg, data: padded };
    }
    const sh = new Uint8Array(8);
    writeU32(sh, 0, seg.addr);
    writeU32(sh, 4, seg.data.length);
    parts.push(sh);
    parts.push(seg.data);
    for (const b of seg.data) checksum ^= b;
  }
  parts.push(new Uint8Array([checksum]));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function writeU32(u8, o, v) {
  u8[o] = v & 0xff;
  u8[o + 1] = (v >>> 8) & 0xff;
  u8[o + 2] = (v >>> 16) & 0xff;
  u8[o + 3] = (v >>> 24) & 0xff;
}
