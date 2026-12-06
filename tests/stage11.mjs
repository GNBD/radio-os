// Stage 11: the SPI0/1 flash command engine, as the ESP-IDF driver drives it.
//
// Up to stage 10 the virtual flash answered only "user transactions": a USR
// command with a MISO phase was executed and the bytes were left in
// SPI_MEM_W0..W15.  That is enough for the bootloader, but not for IDF's
// esp_flash driver, which drives the controller's *hardware* command bits:
//
//   spimem_flash_ll_set_write_protect(false)  ->  cmd.flash_wren = 1   (0x06)
//   spimem_flash_ll_erase_sector()            ->  cmd.flash_se   = 1   (0x20)
//   spimem_flash_ll_program_page()            ->  cmd.flash_pp   = 1   (0x02)
//   spimem_flash_ll_erase_block()             ->  cmd.flash_be   = 1   (0xD8)
//
// (components/hal/esp32s3/include/hal/spimem_flash_ll.h).  An emulator that
// ignores those bits never erases anything, and the sector erase then fails
// as `failed to erase addr 00000000, size 00001000, err 263`
// (ESP_ERR_TIMEOUT): the driver polls RDSR1 20,004 times, reads a "busy"
// status and gives up before 0x20 is ever put on the bus.
//
// Two smaller details matter just as much:
//   * SPI_MEM_W0..W15 hold received bytes as little-endian words — byte 0 in
//     bits 7:0.  spimem_flash_ll_get_buffer_data() memcpy()s data_buf, so a
//     byte placed in bits 31:24 makes RDSR1 answer 0xFF on a ready chip and
//     produces exactly the 20,004-poll timeout above.
//   * spi_flash_hal_program_page() passes the page-program length in
//     SPI_MEM_ADDR[31:24] (`(address & 0xFFFFFF) | (length << 24)`), so the
//     address register is not only an address.
//
// These checks pin that behaviour, and finish by round-tripping a byte-exact
// littlefs superblock through the same register path.
import { ESP32S3 } from '../src/soc/esp32s3.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

const SPI = 0x60002000;
const R = {
  CMD: 0x00, ADDR: 0x04, CTRL: 0x08, USER: 0x18, USER1: 0x1c, USER2: 0x20,
  MOSI_DLEN: 0x24, MISO_DLEN: 0x28, RD_STATUS: 0x2c, W0: 0x58,
};
const CMD_BIT = { PE: 17, USR: 18, CE: 22, BE: 23, SE: 24, PP: 25, WRSR: 26, RDSR: 27, RDID: 28, WRDI: 29, WREN: 30, READ: 31 };

const fresh = () => {
  const soc = new ESP32S3({});
  soc.flash.fill(0xff);
  return soc;
};

/** One SPI_MEM user transaction: command + optional address + data phases. */
function userCmd(soc, { cmd, addr = 0, addrBits = 24, misoBytes = 0, mosi = null, dummy = 0 }) {
  const w = (o, v) => soc.write32(SPI + o, v >>> 0);
  // Reset the phases the way spi_flash_ll_reset() does.
  w(R.USER, 0);
  w(R.CTRL, 0);
  let user = 0;
  if (cmd !== null) user |= (1 << 31);                  // usr_command
  if (addrBits) user |= (1 << 30);                      // usr_addr
  if (dummy) user |= (1 << 29);                         // usr_dummy
  if (misoBytes) user |= (1 << 28);                     // usr_miso
  if (mosi) user |= (1 << 27);                          // usr_mosi
  w(R.USER, user);
  w(R.USER1, ((addrBits ? addrBits - 1 : 0) << 26) | (dummy ? dummy - 1 : 0));
  if (cmd !== null) w(R.USER2, ((cmd & 0xffff) | (8 - 1) << 16));
  w(R.ADDR, addr);
  w(R.MOSI_DLEN, mosi ? mosi.length * 8 - 1 : 0);
  w(R.MISO_DLEN, misoBytes ? misoBytes * 8 - 1 : 0);
  if (mosi) {
    for (let w4 = 0; w4 < Math.ceil(mosi.length / 4); w4++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v = (v | ((mosi[w4 * 4 + k] ?? 0xff) << (8 * k))) >>> 0;
      w(R.W0 + w4 * 4, v);
    }
  }
  w(R.CMD, (1 << CMD_BIT.USR));                          // spi_flash_ll_user_start
  const out = new Uint8Array(misoBytes);
  for (let i = 0; i < misoBytes; i++) {
    out[i] = (soc.read32(SPI + R.W0 + (i >> 2) * 4) >>> (8 * (i & 3))) & 0xff;
  }
  return out;
}

const rdsr1 = (soc) => userCmd(soc, { cmd: 0x05, addrBits: 0, misoBytes: 1 })[0];
const cmdReg = (soc) => soc.read32(SPI + R.CMD) >>> 0;

// ---- 1. WREN / WEL, and the byte position of a received byte -------------
{
  const soc = fresh();
  ok(rdsr1(soc) === 0x00, 'RDSR1 on an idle chip reads 0x00 in the first received byte',
    `0x${rdsr1(soc).toString(16)}`);
  ok((soc.read32(SPI + R.W0) & 0xff) === 0x00,
    'the received status byte lands in bits 7:0 of SPI_MEM_W0 (little-endian words)',
    `W0=0x${(soc.read32(SPI + R.W0) >>> 0).toString(16).padStart(8, '0')}`);

  soc.write32(SPI + R.CMD, (1 << CMD_BIT.WREN));          // spimem_flash_ll_set_write_protect(false)
  ok(rdsr1(soc) === 0x02, 'WREN request (cmd.flash_wren) sets WEL, reported through RDSR1');
  ok(cmdReg(soc) === 0, 'the request bit self-clears: cmd.val reads 0 (spimem_flash_ll_cmd_is_done)');
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.WRDI));
  ok(rdsr1(soc) === 0x00, 'WRDI request (cmd.flash_wrdi) clears WEL');
}

// ---- 2. sector / block / chip erase through cmd.flash_se|be|ce -----------
{
  const soc = fresh();
  for (let i = 0; i < 0x2000; i++) soc.flash[0x1000 + i] = 0x5a;
  soc.write32(SPI + R.ADDR, 0x1800);                      // inside the sector
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.WREN));
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.SE));
  ok(soc.flash[0x1000] === 0xff && soc.flash[0x1fff] === 0xff,
    'cmd.flash_se erases the whole 4 KiB sector that holds SPI_MEM_ADDR');
  ok(soc.flash[0x0fff] === 0xff && soc.flash[0x2000] === 0x5a,
    'a sector erase leaves the neighbouring sectors untouched');
  ok(rdsr1(soc) === 0x00, 'the erase clears WEL, so the driver\'s post-erase status poll sees idle');
  ok(cmdReg(soc) === 0, 'the erase request bit self-clears');

  soc.flash[0x10000] = 0x11;
  soc.flash[0x1bfff] = 0x22;
  soc.write32(SPI + R.ADDR, 0x10000);
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.BE));
  ok(soc.flash[0x10000] === 0xff && soc.flash[0x1bfff] === 0xff,
    'cmd.flash_be erases the 64 KiB block');

  soc.flash[0x300000] = 0x33;
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.CE));
  ok(soc.flash[0x300000] === 0xff, 'cmd.flash_ce erases the chip');
}

// ---- 3. page program: length in ADDR[31:24], NOR bit-clearing ------------
{
  const soc = fresh();
  const page = new Uint8Array(64).map((_, i) => (i * 7 + 3) & 0xff);
  soc.flash[0x2000] = 0x00;   // a cleared bit must stay cleared (flash can only clear)
  soc.flash[0x2001] = 0xff;
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.WREN));
  for (let w4 = 0; w4 < 16; w4++) {
    let v = 0;
    for (let k = 0; k < 4; k++) v = (v | (page[w4 * 4 + k] << (8 * k))) >>> 0;
    soc.write32(SPI + R.W0 + w4 * 4, v);
  }
  soc.write32(SPI + R.ADDR, (0x2000 & 0xffffff) | (64 << 24)); // spi_flash_hal_program_page()
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.PP));
  ok(soc.flash[0x2000] === 0x00, 'page program ANDs into the array (a 0 bit cannot be set back to 1)');
  let same = true;
  for (let i = 1; i < 64; i++) if (soc.flash[0x2000 + i] !== page[i]) same = false;
  ok(same, 'the 64 bytes from the data buffer are programmed at SPI_MEM_ADDR[23:0]');
  ok(soc.flash[0x2000 + 64] === 0xff, 'the length in ADDR[31:24] bounds the program, nothing spills');
  ok(rdsr1(soc) === 0x00, 'page program clears WEL');
}

// ---- 4. page program / erase as ordinary user transactions --------------
{
  const soc = fresh();
  const data = [0x01, 0x02, 0x03, 0x04, 0xa5, 0x5a];
  userCmd(soc, { cmd: 0x02, addr: 0x4000, mosi: data });
  const back = Array.from(userCmd(soc, { cmd: 0x6b, addr: 0x4000, dummy: 8, misoBytes: data.length }));
  ok(back.join(',') === data.join(','), 'MOSI-only 0x02 (common_command) programs; a 0x6B read returns it',
    back.map((b) => b.toString(16)).join(' '));
  userCmd(soc, { cmd: 0x20, addr: 0x4000, addrBits: 24 });
  const erased = Array.from(userCmd(soc, { cmd: 0x6b, addr: 0x4000, dummy: 8, misoBytes: 4 }));
  ok(erased.every((b) => b === 0xff), '0x20 as a user transaction erases the sector');
}

// ---- 5. WRSR sets the QE bit the QIO bring-up verifies -------------------
{
  const soc = fresh();
  const srBefore = Array.from(userCmd(soc, { cmd: 0x35, addrBits: 0, misoBytes: 1 }))[0]
    | (Array.from(userCmd(soc, { cmd: 0x05, addrBits: 0, misoBytes: 1 }))[0] << 8);
  ok((srBefore & 0x200) === 0, 'a fresh chip reports QE (SR2 bit1) clear', `sr=0x${srBefore.toString(16)}`);

  soc.write32(SPI + R.CMD, (1 << CMD_BIT.WREN));
  userCmd(soc, { cmd: 0x01, addrBits: 0, mosi: [0x00, 0x02] }); // spi_flash_common_write_status_16b_wrsr
  const sr2 = Array.from(userCmd(soc, { cmd: 0x35, addrBits: 0, misoBytes: 1 }))[0];
  const sr1 = Array.from(userCmd(soc, { cmd: 0x05, addrBits: 0, misoBytes: 1 }))[0];
  ok((sr2 & 0x02) !== 0, 'WRSR (0x01, two bytes) sets QE in SR2', `SR2=0x${sr2.toString(16)}`);
  ok(sr1 === 0x00, 'and SR1 keeps the WEL bit clear after the write completes',
    `SR1=0x${sr1.toString(16)}`);
}

// ---- 6. JEDEC ID / SFDP still answer the way the probe expects ----------
{
  const soc = fresh();
  const id = Array.from(userCmd(soc, { cmd: 0x9f, addrBits: 0, misoBytes: 3 }));
  ok(id.join(',') === '239,64,24', 'JEDEC ID is EF 40 18 (W25Q128, 16 MB)', id.join(' '));
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.RDID));
  // SPI_MEM_RD_STATUS is 16 bits wide, so the top ID byte is truncated there
  // (the driver uses the 0x9F user command, not this shortcut, for the ID).
  const statusReg = soc.read32(SPI + R.RD_STATUS) & 0xffff;
  ok(statusReg === 0x40ef, 'cmd.flash_rdid leaves the low 16 ID bits in SPI_MEM_RD_STATUS',
    `0x${statusReg.toString(16)}`);
}

// ---- 7. a byte-exact littlefs superblock survives the round trip --------
// This is the block littlefs writes for a 4096-byte / 1429-block volume with
// prog_size 128 (produced by littlefs-python and mounted by the real device).
// The CRC at the end is littlefs' own CRC-32, so a correct flash model must
// return the block unchanged *and* leave the CRC valid.
const LFS_SUPERBLOCK = new Uint8Array([
  0x03, 0x00, 0x00, 0x00, 0xf0, 0x0f, 0xff, 0xf7,
  0x6c, 0x69, 0x74, 0x74, 0x6c, 0x65, 0x66, 0x73,
  0x2f, 0xe0, 0x00, 0x10, 0x01, 0x00, 0x02, 0x00,
  0x00, 0x10, 0x00, 0x00, 0x95, 0x05, 0x00, 0x00,
  0xff, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x7f,
  0xfe, 0x03, 0x00, 0x00, 0x7f, 0xef, 0xfc, 0x10,
  0x80, 0x00, 0x00, 0x00, 0xb3, 0xab, 0xd2, 0x9a,
  0x0f, 0xf0, 0x00, 0x4c, 0xa9, 0xed, 0x48, 0x15,
]);

/** littlefs' CRC-32 (lfs_util.c): reflected, init 0xffffffff, no final xor. */
const LFS_RTABLE = [
  0x00000000, 0x1db71064, 0x3b6e20c8, 0x26d930ac,
  0x76dc4190, 0x6b6b51f4, 0x4db26158, 0x5005713c,
  0xedb88320, 0xf00f9344, 0xd6d6a3e8, 0xcb61b38c,
  0x9b64c2b0, 0x86d3d2d4, 0xa00ae278, 0xbdbdf21c,
];
const lfsCrc = (bytes) => {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc = (((crc >>> 4) ^ LFS_RTABLE[(crc ^ b) & 0xf]) >>> 0);
    crc = (((crc >>> 4) ^ LFS_RTABLE[(crc ^ (b >> 4)) & 0xf]) >>> 0);
  }
  return crc >>> 0;
};

{
  const stored = (LFS_SUPERBLOCK[60] | (LFS_SUPERBLOCK[61] << 8)
    | (LFS_SUPERBLOCK[62] << 16) | (LFS_SUPERBLOCK[63] << 24)) >>> 0;
  ok(lfsCrc(LFS_SUPERBLOCK.subarray(0, 60)) === stored,
    'the fixture is a real littlefs commit: its CRC-32 covers the 60 bytes before it',
    `0x${stored.toString(16)}`);

  const soc = fresh();
  const base = 0xa00000;
  // exactly what the driver does: WREN, program 64-byte pages, verify by read
  soc.write32(SPI + R.CMD, (1 << CMD_BIT.WREN));
  for (let off = 0; off < 128; off += 64) {
    const chunk = new Uint8Array(64).fill(0xff);
    chunk.set(LFS_SUPERBLOCK.subarray(off, Math.min(off + 64, LFS_SUPERBLOCK.length)));
    for (let w4 = 0; w4 < 16; w4++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v = (v | (chunk[w4 * 4 + k] << (8 * k))) >>> 0;
      soc.write32(SPI + R.W0 + w4 * 4, v);
    }
    soc.write32(SPI + R.ADDR, (base + off) | (64 << 24));
    soc.write32(SPI + R.CMD, (1 << CMD_BIT.PP));
  }
  const read64 = Array.from(userCmd(soc, { cmd: 0xeb, addr: base, dummy: 24, misoBytes: 64 }));
  ok(read64.join(',') === Array.from(LFS_SUPERBLOCK).join(','),
    'the superblock reads back byte for byte through a QIO 0xEB read');
  ok(lfsCrc(Uint8Array.from(read64.slice(0, 60))) === stored,
    'and its CRC still validates after the write, so a filesystem format can commit');
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  - ' + f); process.exit(1); }
