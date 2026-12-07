// Stage 19: a normal splash on the real panel, the Wi-Fi abort in the real
// firmware, and what the web UI does with keys and .bin files.
//
//   node tests/stage19.mjs
//
// Four things are pinned down here, each of them found by running the real
// firmware (`GNBD_miniradio_1.2.33_app.bin`) and the frozen traces in
// tests/real-firmware-boot.mjs:
//
//  1. The 8080 bus protocol LovyanGFX's Bus_Parallel8 actually uses: every byte
//     (command or data) goes through LCD_CMD_VAL with LCD_CMD set, the 8080 D/C
//     level comes from LCD_MISC bits 31/30/28, a 2-cycle command carries its
//     second byte at LCD_CMD_VAL[23:16], and a pixel burst carries four header
//     bytes before the DMA payload.  Getting any of those wrong sheared the
//     frame one pixel per row and turned CASET/RASET arguments into commands.
//  2. The ST7789 window/offset model for this module (170x320, offset 35,
//     rotation 3 = MV|MY): a 320x170 flush lands as a 320x170 picture.
//  3. The SHA accelerator: the Wi-Fi blob hashes one 64-byte block at
//     esp_wifi_init() time and calls abort() when every digest word reads 0.
//  4. The PHY ROM function table and the small periphery the PHY init polls
//     (analog-I2C status, temperature sensor) — plus what the real firmware
//     does after esp_wifi_init() returns.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { ST7789 } from '../src/peripherals/st7789.js';
import { LcdCam } from '../src/peripherals/lcd-cam.js';
import { ShaAccel, SHA, SHA_MODE } from '../src/peripherals/sha.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ------------------------------------------------------------------ bus shim
class TinyBus {
  constructor(size = 0x10000) {
    this.mem = new Uint8Array(size);
    this.mmio = new Map();
    this.interruptPending = () => 0;
    this.isBacked = (a) => this._o(a) < this.mem.length;
  }
  // GDMA's IN_LINK restores the internal-RAM window (0x3FC00000) on top of the
  // 20 bits it stores, so the shim maps that window onto its own array.
  _o(a) { return a >= 0x3fc00000 ? a - 0x3fc00000 : a; }
  read8(a) { return this.mem[this._o(a)] ?? 0; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[this._o(a)] = v & 0xff; }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
}

/**
 * Drive the LCD_CAM exactly the way Bus_Parallel8.cpp does.
 *   writeCommand(b):  lcd_misc = CD_IDLE_EDGE | CD_CMD_SET ; cmd_val = b
 *                     LCD_USER = CMD | UPDATE | START
 *   writeData16(w):   lcd_misc = CD_IDLE_EDGE ; cmd_val = w | w<<8
 *                     LCD_USER = CMD | CMD_2_CYCLE | UPDATE | START
 *   writeBytes(hdr4): two 2-cycle transfers, the second one with DOUT|DMA
 */
function lcdDriver(lcd) {
  const USER = (extra) => (extra | (1 << 26) | (1 << 20) | (1 << 27)); // CMD|UPDATE|START
  return {
    command(b) {
      lcd.write(0x18, 0xC0000000);           // CD_IDLE(1) | CD_CMD_SET(1) -> DC 0
      lcd.write(0x28, b & 0xff);
      lcd.write(0x14, USER(0));
    },
    /** one data byte: writeData(data, 8) -> single cycle, value in [7:0] */
    data1(b) {
      lcd.write(0x18, 0x80000000);           // CD_IDLE(1) -> DC 1
      lcd.write(0x28, b & 0xff);
      lcd.write(0x14, USER(0));
    },
    data2(b0, b1) {
      lcd.write(0x18, 0x80000000);           // CD_IDLE(1) -> DC 1
      lcd.write(0x28, ((b0 & 0xff) | ((b1 & 0xff) << 16)) >>> 0);
      lcd.write(0x14, USER(1 << 31));        // CMD_2_CYCLE_EN
    },
    /** first four bytes of a pixel burst: two 2-cycle command phases */
    burstHeader(b0, b1, b2, b3) {
      lcd.write(0x18, 0x80000000);           // data (DC 1)
      lcd.write(0x28, ((b0 & 0xff) | ((b1 & 0xff) << 16)) >>> 0);
      lcd.write(0x14, USER(1 << 31));
      lcd.write(0x28, ((b2 & 0xff) | ((b3 & 0xff) << 16)) >>> 0);
      lcd.write(0x14, USER((1 << 31) | (1 << 24)));  // + DOUT (no DMA link set)
    },
  };
}

function capturePanel() {
  const panel = new ST7789({ width: 320, height: 170 });
  const bytes = [];
  const orig = panel.writeByte.bind(panel);
  panel.writeByte = (b) => { bytes.push({ dc: panel.dc, b: b & 0xff }); return orig(b); };
  return { panel, bytes };
}

// ------------------------------------------------------- 8080 bus protocol
console.log('== Bus_Parallel8 byte stream on an 8-bit 8080 bus ==');
{
  const { panel, bytes } = capturePanel();
  const lcd = new LcdCam({ panel, bus: new TinyBus() });
  const drv = lcdDriver(lcd);

  drv.command(0x2a);                 // CASET
  drv.data2(0x00, 0x00);             // xs = 0
  drv.data2(0x01, 0x3f);             // xe = 319
  drv.command(0x2b);                 // RASET
  drv.data2(0x00, 0x23);             // ys = 35
  drv.data2(0x00, 0xcc);             // ye = 204
  drv.command(0x36);                 // MADCTL
  drv.data1(0xa0);                   // MV | MY

  const stream = bytes.map((x) => `${x.dc ? 'D' : 'C'}${x.b.toString(16)}`).join(' ');
  ok(stream === 'C2a D0 D0 D1 D3f C2b D0 D23 D0 Dcc C36 Da0',
    'commands and arguments reach the panel with the right D/C level', stream);
  ok(panel.x0 === 0 && panel.x1 === 319, 'CASET window is x0..319', `${panel.x0}..${panel.x1}`);
  ok(panel.y0 === 35 && panel.y1 === 204, 'RASET window is 35..204 (module offset)', `${panel.y0}..${panel.y1}`);
  ok(panel.madctl === 0xa0, 'MADCTL is MV|MY (0xA0)', panel.madctl.toString(16));

  // A pixel burst: four header bytes, then the DMA payload.
  const bus = new TinyBus();
  const buf = 0x2000;
  const desc = 0x3000;
  const pixels = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88];
  bus.mem.set(pixels, buf);
  const dw0 = (pixels.length & 0xfff) | ((pixels.length & 0xfff) << 12) | (1 << 31) | (1 << 28);
  bus.write32(desc, dw0 >>> 0);
  bus.write32(desc + 4, buf);
  bus.write32(desc + 8, 0);

  const { panel: p2 } = capturePanel();
  const lcd2 = new LcdCam({ panel: p2, bus });
  const drv2 = lcdDriver(lcd2);
  drv2.command(0x2c);                 // RAMWR
  // The real driver writes 0x6003F080, i.e. GDMA channel 1's IN_LINK (0x60+0x20).
  lcd2.writeGdma(0x080, (((desc & 0xfffff) | 0x3fc00000) >>> 0));
  drv2.burstHeader(0x08, 0x62, 0xf0, 0x0f);   // 4 header bytes, then the DMA payload
  ok(lcd2.bytesSent === pixels.length, 'the DMA payload came out of the descriptor chain', `${lcd2.bytesSent} bytes`);
  ok(p2.fb[0] === 0x0862, 'first pixel is RGB565 0x0862', p2.fb[0].toString(16));
  ok(p2.fb[1] === 0xf00f, 'second pixel is the header pair 0xF00F', p2.fb[1].toString(16));
  ok(p2.fb[2] === 0x1122 && p2.fb[3] === 0x3344 && p2.fb[4] === 0x5566,
    'the DMA payload continues the line (0x1122 0x3344 0x5566)',
    [p2.fb[2], p2.fb[3], p2.fb[4]].map((v) => v.toString(16)).join(' '));
  ok(p2.pixelsWritten === 6, 'six pixels landed: 4 header bytes + 8 DMA bytes', String(p2.pixelsWritten));
}

// ------------------------------------------------- window / offset model
console.log('== 320x170 flush lands as a 320x170 picture ==');
{
  const { panel } = capturePanel();
  const lcd = new LcdCam({ panel, bus: new TinyBus() });
  const drv = lcdDriver(lcd);
  drv.command(0x36); drv.data1(0xa0);
  drv.command(0x2a); drv.data2(0, 0); drv.data2(0x01, 0x3f);
  drv.command(0x2b); drv.data2(0, 35); drv.data2(0, 204);
  drv.command(0x2c);
  const W = 320, H = 170;
  let written = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const px = ((y & 31) << 11) | ((x & 63) << 5) | ((x + y) & 31);
      panel.writeByte((px >> 8) & 0xff);
      panel.writeByte(px & 0xff);
      written++;
    }
  }
  ok(panel.pixelsWritten === W * H, 'every pixel of the frame was stored', `${panel.pixelsWritten}`);
  // A pixel at (0,0) must land at framebuffer (0,0), not shifted by the offset.
  ok(panel.fb[0] === (((0 & 31) << 11) | ((0 & 63) << 5) | (0 & 31)), 'pixel (0,0) is at (0,0)', panel.fb[0].toString(16));
  const last = panel.fb[(H - 1) * W + (W - 1)];
  const want = ((((H - 1) & 31) << 11) | (((W - 1) & 63) << 5) | (((W - 1) + (H - 1)) & 31));
  ok(last === want, 'pixel (319,169) is at the bottom-right corner', `${last.toString(16)} vs ${want.toString(16)}`);
  // Rows are not sheared: row y+1 starts exactly where row y ended.
  let shear = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x += 7) {
    const want2 = (((y & 31) << 11) | ((x & 63) << 5) | ((x + y) & 31));
    if (panel.fb[y * W + x] !== want2) shear++;
  }
  ok(shear === 0, 'no row is shifted by a whole pixel', `${shear} mismatches`);
}

// ------------------------------------------------------- SHA accelerator
// The hardware hashes the block it is given and never pads: the driver (or the
// blob) supplies the final block with 0x80 and the bit length in it.  So the
// reference here is a message short enough that OpenSSL's padding still fits in
// one block — then one START block must equal OpenSSL's digest of that message.
function shaBlock(msgLen, lenBits) {
  const b = Buffer.alloc(64);
  for (let i = 0; i < msgLen; i++) b[i] = (i * 7 + 3) & 0xff;
  b[msgLen] = 0x80;
  b.writeUInt32BE(Math.floor(lenBits / 0x100000000) >>> 0, 56);
  b.writeUInt32BE(lenBits >>> 0, 60);
  return b;
}
console.log('== SHA accelerator (one 64-byte block) ==');
{
  const block = shaBlock(48, 48 * 8);
  const msg = block.subarray(0, 48);
  const words = [];
  for (let i = 0; i < 16; i++) words.push(block.readUInt32LE(i * 4));

  const sha = new ShaAccel();
  sha.write(SHA.MODE, SHA_MODE.SHA1);
  for (let i = 0; i < 16; i++) sha.write(SHA.TEXT_BASE + i * 4, words[i]);
  sha.write(SHA.START, 1);
  const got1 = Buffer.alloc(20);
  for (let i = 0; i < 5; i++) got1.writeUInt32BE(sha.read(SHA.H_BASE + i * 4) >>> 0, i * 4);
  ok(got1.equals(crypto.createHash('sha1').update(msg).digest()),
    'SHA-1 of a padded block matches OpenSSL', got1.toString('hex'));

  const sha256 = new ShaAccel();
  sha256.write(SHA.MODE, SHA_MODE.SHA2_256);
  for (let i = 0; i < 16; i++) sha256.write(SHA.TEXT_BASE + i * 4, words[i]);
  sha256.write(SHA.START, 1);
  const got256 = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) got256.writeUInt32BE(sha256.read(SHA.H_BASE + i * 4) >>> 0, i * 4);
  ok(got256.equals(crypto.createHash('sha256').update(msg).digest()),
    'SHA-256 of a padded block matches OpenSSL', got256.toString('hex'));

  // SHA_BUSY reads 0 straight after START: the block retires inside the write,
  // which is what the driver's `while (busy)` loop expects.
  ok(sha.read(SHA.BUSY) === 0, 'SHA_BUSY is clear after START');

  // CONTINUE chains a second block from the state in H: a 96-byte message is
  // two blocks (64 data + 32 data and the padding).
  const msg2 = Buffer.alloc(96);
  for (let i = 0; i < 96; i++) msg2[i] = (i * 11 + 5) & 0xff;
  const b1 = Buffer.from(msg2.subarray(0, 64));
  const b2 = Buffer.alloc(64);
  msg2.copy(b2, 0, 64);
  b2[96 - 64] = 0x80;
  b2.writeUInt32BE(96 * 8, 60);

  const chain = new ShaAccel();
  chain.write(SHA.MODE, SHA_MODE.SHA1);
  for (let i = 0; i < 16; i++) chain.write(SHA.TEXT_BASE + i * 4, b1.readUInt32LE(i * 4));
  chain.write(SHA.START, 1);
  for (let i = 0; i < 16; i++) chain.write(SHA.TEXT_BASE + i * 4, b2.readUInt32LE(i * 4));
  chain.write(SHA.CONTINUE, 1);
  const got2 = Buffer.alloc(20);
  for (let i = 0; i < 5; i++) got2.writeUInt32BE(chain.read(SHA.H_BASE + i * 4) >>> 0, i * 4);
  ok(got2.equals(crypto.createHash('sha1').update(msg2).digest()),
    'CONTINUE hashes the next block from the running state', got2.toString('hex'));

  // The Wi-Fi blob's actual use: 64 bytes of 0x36 (HMAC inner pad), mode 0.
  const pad = new ShaAccel();
  pad.write(SHA.MODE, 0);
  for (let i = 0; i < 16; i++) pad.write(SHA.TEXT_BASE + i * 4, 0x36363636);
  pad.write(SHA.START, 1);
  const padDigest = [0, 4, 8, 12, 16].map((o) => pad.read(SHA.H_BASE + o));
  ok(padDigest.some((w) => w !== 0), 'the Wi-Fi inner-pad block leaves a non-zero digest',
    padDigest.map((w) => w.toString(16)).join(' '));
}

// --------------------------------------------- PHY ROM table and periphery
console.log('== PHY ROM table · analog I2C status · temperature sensor ==');
{
  const soc = new ESP32S3({});
  const table = soc.romStubs.get(0x40005c58);
  ok(typeof table === 'function', 'phy_get_romfuncs() is a ROM stub');
  const ptr = table({ ar: () => 0 }) >>> 0;
  ok(ptr >= 0x3ff00000 && ptr < 0x3ff40000, 'the table lives in the ROM data area', `0x${ptr.toString(16)}`);
  ok(soc.read32(ptr) !== 0, 'entry 0 is a callable address, not a null pointer', `0x${soc.read32(ptr).toString(16)}`);
  ok(soc.read32(ptr + 152 * 4) !== 0, 'the entry the PHY calls (offset 152) is non-null');
  const entry = soc.read32(ptr + 152 * 4) >>> 0;
  ok(entry >= 0x40000000 && entry < 0x40060000, 'and it points into the ROM window', `0x${entry.toString(16)}`);

  // I2C_ANA_MST status: bits [26:24] read 7 (idle), which is what the PHY waits
  // for after every analog transaction.
  const status = soc.read32(0x6000e050) >>> 0;
  ok(((status >>> 24) & 7) === 7, 'analog I2C master reports idle (7)', `0x${status.toString(16)}`);

  // Temperature sensor: power-up makes tsens_ready (bit 8) and the code valid.
  soc.write32(0x60008850, 1 << 22);
  const tsens = soc.read32(0x60008850) >>> 0;
  ok((tsens & (1 << 8)) !== 0, 'SENS_SAR_TSENS_CTRL reports tsens_ready', `0x${tsens.toString(16)}`);
  ok((tsens & 0xff) > 0, 'and a non-zero temperature code', String(tsens & 0xff));
}

// ------------------------------------------------------- real firmware
console.log('== real firmware (only when the image is present) ==');
{
  const bm = process.env.ATS_BM || '/workspace/repos/miniradio/docs/download/bm';
  const fw = process.env.REAL_FW || '/workspace/repos/miniradio/docs/download/GNBD_miniradio_1.2.33_app.bin';
  const part = bm + '/ats-mini-partitions-v4.bin';
  if (!fs.existsSync(fw) || !fs.existsSync(part)) {
    console.log('  SKIP no application image + partition table (set REAL_FW / ATS_BM)');
  } else {
    const soc = new ESP32S3({});
    // The encoder switch is read at boot: held low it opens the recovery menu
    // instead of continuing into radio init.
    for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc.setGpioInput(soc.pinmap.get(role), 1);
    soc.loadFlashSlots({ partitions: new Uint8Array(fs.readFileSync(part)),
      app: new Uint8Array(fs.readFileSync(fw)), boot: 'app' });
    let stop = 'budget';
    try { soc.run(12_000_000); } catch (e) { stop = e.message; }
    const uart = soc.uartText();
    ok(/display: LovyanGFX init ok/.test(uart), 'display_init() passes');
    ok(/sprite 320x170/.test(uart), 'the PSRAM sprite is created');
    ok(soc.st7789.pixelsWritten >= 320 * 170, 'the panel received a full frame',
      `${soc.st7789.pixelsWritten} pixels`);
    let nz = 0;
    for (const v of soc.st7789.fb) if (v !== 0) nz++;
    ok(nz === 320 * 170, 'the whole frame is written (no stripes left over)', `${nz} non-zero pixels`);
    ok(soc.st7789.fb[0] === 0x0862, 'background is the app\'s UI_BG 0x0862', soc.st7789.fb[0].toString(16));
    ok(!/illegal instruction/.test(stop), 'the sprite draw did not trap', stop);

    // Talk past the SHA check: esp_wifi_init() must return and the PHY start.
    let stop2 = 'budget';
    try { soc.run(26_500_000); } catch (e) { stop2 = e.message; }
    const uart2 = soc.uartText();
    ok(/wifi_init: WiFi RX IRAM OP enabled/.test(uart2), 'esp_wifi_init() returns');
    ok(/phy_init: phy_version/.test(uart2), 'esp_phy_init() starts', stop2);
    ok(!/abort\(\) was called/.test(uart2), 'no abort() from the Wi-Fi blob');
  }
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 19: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
