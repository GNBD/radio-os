// Stage 12: byte/16-bit lanes of 32-bit peripheral registers.
//
// The blocker behind "LittleFS: Corrupted dir pair" and "NVS init failed" was
// not the flash model at all.  ESP-IDF's flash read path finishes with
// spimem_flash_ll_get_buffer_data(), which is a plain byte-wise memcpy() from
// the SPI_MEM_W0..W15 data registers:
//
//     memcpy(dst, &dev->data[0], read_len);
//
// An emulator whose *byte* read of an MMIO register returned the register's
// low byte for every address (0x60002058, +1, +2, +3 all the same byte)
// collapsed each 4-byte word into one repeated byte.  A 64-byte read of
// `02 00 00 00 f0 0f ff f7 ...` arrived in the guest as
// `02 02 02 02 f0 f0 f0 f0 ...`, so every littlefs tag, NVS page header and
// CRC computed from a flash read was garbage while the flash array itself was
// byte-perfect — exactly the "writes work, reads are corrupt" signature.
//
// These checks pin the bus behaviour: a 32-bit register is four addressable
// byte lanes and two addressable 16-bit lanes, for reads and for writes.
import { ESP32S3 } from '../src/soc/esp32s3.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

const SPI = 0x60002000;
const R = { CMD: 0x00, ADDR: 0x04, CTRL: 0x08, USER: 0x18, USER1: 0x1c, USER2: 0x20,
  MOSI_DLEN: 0x24, MISO_DLEN: 0x28, W0: 0x58 };
const fresh = () => { const soc = new ESP32S3({}); soc.flash.fill(0xff); return soc; };

/** One SPI_MEM user read transaction: command + address + MISO phase. */
function userRead(soc, cmd, addr, bytes) {
  const w = (o, v) => soc.write32(SPI + o, v >>> 0);
  w(R.USER, 0); w(R.CTRL, 0);
  w(R.USER, (1 << 31) | (1 << 30) | (1 << 28));
  w(R.USER1, ((24 - 1) << 26));
  w(R.USER2, (cmd & 0xffff) | ((8 - 1) << 16));
  w(R.ADDR, addr);
  w(R.MOSI_DLEN, 0);
  w(R.MISO_DLEN, bytes * 8 - 1);
  w(R.CMD, 1 << 18);
}

// ---- 1. a 32-bit register answers four byte lanes -------------------------
{
  const soc = fresh();
  const base = 0x60002000;
  soc.write32(base + 0x58, 0xf7ff0ff0);      // f0 0f ff f7 in memory order
  const b = [0, 1, 2, 3].map((i) => soc.read8(base + 0x58 + i));
  ok(b.join(',') === '240,15,255,247',
    'byte reads of SPI_MEM_W0 return its four lanes', b.join(','));

  soc.write32(base + 0x5c, 0x7474696c);
  ok(soc.read8(base + 0x5c + 3) === 0x74, 'lane 3 of W1 reads bit31:24',
    '0x' + soc.read8(base + 0x5c + 3).toString(16));
}

// ---- 2. 16-bit lanes -----------------------------------------------------
{
  const soc = fresh();
  soc.write32(0x60002058, 0x11223344);
  ok(soc.read16(0x60002058) === 0x3344, 'read16 lane 0 = bits15:0',
    '0x' + soc.read16(0x60002058).toString(16));
  ok(soc.read16(0x6000205a) === 0x1122, 'read16 lane 2 = bits31:16',
    '0x' + soc.read16(0x6000205a).toString(16));
}

// ---- 3. partial writes only touch their lanes ----------------------------
{
  const soc = fresh();
  const addr = 0x6000f000;                    // unmodelled block: plain regs
  soc.write32(addr, 0x11223344);
  soc.write8(addr + 1, 0xaa);
  ok(soc.read32(addr) === 0x1122aa44, 'byte write merges into its lane',
    '0x' + soc.read32(addr).toString(16));
  soc.write16(addr + 2, 0xbbcc);
  ok(soc.read32(addr) === 0xbbccaa44, '16-bit write merges into lanes 2-3',
    '0x' + soc.read32(addr).toString(16));
  ok(soc.read8(addr + 2) === 0xcc && soc.read8(addr + 3) === 0xbb,
    'the merged register reads back lane by lane');
}

// ---- 4. the IDF copy: 64 bytes of flash through a byte-wise memcpy -------
{
  const soc = fresh();
  const at = 0x0a00000;
  const want = new Uint8Array(64);
  for (let i = 0; i < 64; i++) want[i] = (i * 37 + 11) & 0xff;
  soc.flash.set(want, at);
  userRead(soc, 0xeb, at, 64);
  const got = new Uint8Array(64);
  for (let i = 0; i < 64; i++) got[i] = soc.read8(SPI + R.W0 + i);   // memcpy()
  let same = true;
  for (let i = 0; i < 64; i++) if (got[i] !== want[i]) same = false;
  ok(same, 'spimem_flash_ll_get_buffer_data() copy is byte-exact',
    same ? '' : `got ${[...got.slice(0, 8)].join(',')}`);
}

// ---- 5. a real littlefs superblock survives the same path ---------------
{
  const soc = fresh();
  const at = 0x0a00000;
  const sb = new Uint8Array([
    0x02, 0, 0, 0, 0xf0, 0x0f, 0xff, 0xf7, 0x6c, 0x69, 0x74, 0x74,
    0x6c, 0x65, 0x66, 0x73, 0x2f, 0xe0, 0x00, 0x10, 0x01, 0x00, 0x02, 0x00,
    0x00, 0x10, 0x00, 0x00, 0x95, 0x05, 0x00, 0x00, 0xff, 0x00, 0x00, 0x00,
    0xff, 0xff, 0xff, 0x7f, 0xfe, 0x03, 0x00, 0x00, 0x20, 0x00, 0x04, 0x11,
    0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x2e, 0x74, 0x78, 0x74, 0x20, 0x00, 0x00,
    0x09, 0x70, 0x1f, 0xfb,
  ]);
  soc.flash.set(sb, at);
  userRead(soc, 0xeb, at, 64);
  const got = new Uint8Array(64);
  for (let i = 0; i < 64; i++) got[i] = soc.read8(SPI + R.W0 + i);
  ok(got[4] === 0xf0 && got[5] === 0x0f && got[6] === 0xff && got[7] === 0xf7,
    'the superblock tag reaches the guest as f0 0f ff f7',
    [...got.slice(4, 8)].map((x) => x.toString(16).padStart(2, '0')).join(' '));
  const rev = got[0] | (got[1] << 8) | (got[2] << 16) | (got[3] << 24);
  ok(rev === 2, 'and so does the revision word', 'rev=' + rev);
}

console.log(`\nstage 12: ${pass} passed, ${fails.length} failed`);
if (fails.length) { console.log('failed:', fails.join(' | ')); process.exit(1); }
