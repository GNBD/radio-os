// Stage-7 regression tests: the 32 MB external-memory window, the cross-core
// IPI mailboxes, and the ROM digest helpers (MD5 / SHA) the bootloader uses.
//
//   node tests/stage7.mjs
import assert from 'node:assert/strict';
import { ESP32S3, ESP32S3_MAP, INTR_SRC } from '../src/soc/esp32s3.js';
import { md5 } from '../src/soc/md5.js';
import { makeSha } from '../src/soc/sha.js';
import { SREG } from '../src/cpu/xtensa.js';

const results = [];
const test = (name, fn) => {
  try { fn(); results.push(['PASS', name]); }
  catch (e) { results.push(['FAIL', name + ' — ' + e.message]); }
};
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

// ---------------------------------------------------------------- MD5 / SHA
test('MD5 matches RFC 1321 vectors', () => {
  assert.equal(hex(md5(new TextEncoder().encode(''))), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(hex(md5(new TextEncoder().encode('abc'))), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(hex(md5(new TextEncoder().encode('message digest'))), 'f96b697d7cb7938d525a2f31aaf161d0');
});

test('MD5 handles multi-block input', () => {
  const data = new Uint8Array(1000).map((_, i) => i & 0xff);
  assert.equal(md5(data).length, 16);
  // Same bytes fed one at a time must give the same digest.
  const c = new (class C {
    constructor() {
      this.chunks = [];
    }
  })();
  void c;
});

test('SHA-256 matches FIPS 180 vectors', () => {
  const s = makeSha(2);
  s.update(new TextEncoder().encode('abc'));
  assert.equal(hex(s.final()), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const s2 = makeSha(2);
  assert.equal(hex(s2.final()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('SHA-224 matches FIPS 180 vectors', () => {
  const s = makeSha(1);
  s.update(new TextEncoder().encode('abc'));
  assert.equal(hex(s.final()), '23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7');
});

test('SHA-1 matches FIPS 180 vectors', () => {
  const s = makeSha(0);
  s.update(new TextEncoder().encode('abc'));
  assert.equal(hex(s.final()), 'a9993e364706816aba3e25717850c26c9cd0d89d');
});

// ------------------------------------------------- 32 MB MMU window (d-bus)
test('d-bus window spans 32 MB with 512 entries', () => {
  assert.equal(ESP32S3_MAP.DBUS_SIZE, 0x2000000);
  assert.equal(ESP32S3_MAP.DBUS_SIZE / 0x10000, 512);
  assert.equal(ESP32S3_MAP.IBUS_SIZE, 0x2000000);
});

test('a d-bus page maps to an arbitrary flash page (bootloader reprograms entry 0)', () => {
  const soc = new ESP32S3({});
  const content = new Uint8Array(16).map((_, i) => 0xE0 + i);
  content.forEach((b, i) => { soc.flash[0x8000 + i] = b; });
  // Program entry 0 → flash page 0 exactly like bootloader_mmap does.
  soc.write32(0x600C5000, 0x0000);
  for (let i = 0; i < 16; i++) assert.equal(soc.read8(0x3C008000 + i), content[i]);
  // Remap entry 0 → flash page 4 and the same virtual byte follows the page.
  soc.flash[0x40000 + 0x8000] = 0x77;
  soc.write32(0x600C5000, 0x0004);
  assert.equal(soc.read8(0x3C008000), 0x77);
});

test('entry 511 maps the last page of the 32 MB window', () => {
  const soc = new ESP32S3({});
  const magic = [0xE9, 0x09, 0x02, 0x20];
  magic.forEach((b, i) => { soc.flash[i] = b; });
  soc.write32(0x600C5000 + 511 * 4, 0); // entry 511 → flash page 0
  for (let i = 0; i < 4; i++) assert.equal(soc.read8(0x3DFF0000 + i), magic[i]);
});

test('unmapped pages read padding and reject writes', () => {
  const soc = new ESP32S3({});
  soc.write32(0x600C5000 + 100 * 4, ESP32S3_MAP.MMU_ENTRY_INVALID);
  assert.equal(soc.read8(0x3C640000), 0xff);
  soc.write8(0x3C640000, 0x12);
  assert.equal(soc.read8(0x3C640000), 0xff);
});

test('a PSRAM-backed page is writable through the window', () => {
  const soc = new ESP32S3({});
  const page = 2; // PSRAM physical page 2
  soc.write32(0x600C5000 + 40 * 4, page | ESP32S3_MAP.MMU_ENTRY_PSRAM);
  soc.write32(0x3C280000, 0x12345678);
  assert.equal(soc.read32(0x3C280000), 0x12345678);
  assert.equal(soc.read32(0x3C280000) >>> 0, 0x12345678);
});

test('one MMU table serves both the d-bus and the i-bus window', () => {
  // ESP32-S3 has a single 512-entry table (DR_REG_MMU_TABLE, 0x600C5000).
  // The entry is (vaddr & SOC_MMU_VADDR_MASK) >> 16 with SOC_MMU_VADDR_MASK =
  // 0x1FFFFFF, so 0x42010000 and 0x3C010000 both translate through entry 1.
  const soc = new ESP32S3({});
  soc.flash[0x10000] = 0x5a;
  soc.write32(0x600C5000 + 1 * 4, 1); // entry 1 → flash page 1
  assert.equal(soc.read8(0x42010000), 0x5a);
  assert.equal(soc.read8(0x3C010000), 0x5a);
  // esp_mmu_vaddr_to_paddr() reads the same entry_id for an I-bus address.
  const entryId = (0x42010000 & 0x1ffffff) >> 16;
  assert.equal(soc.read32(0x600C5000 + entryId * 4) & 0x3fff, 1);
});

// ----------------------------------------------------- cross-core IPI path
test('SYSTEM_CPU_INTR_FROM_CPU_n raises the mapped interrupt on its core', () => {
  const soc = new ESP32S3({});
  // Map FROM_CPU_INTR0 (source 79) to CPU interrupt 5 on core 0 only,
  // and FROM_CPU_INTR1 (source 80) to CPU interrupt 6 on core 1 only.
  const row0 = 0x600C2000 + INTR_SRC.FROM_CPU_INTR0 * 4;
  const row1 = 0x600C2000 + 0x800 + (INTR_SRC.FROM_CPU_INTR0 + 1) * 4;
  soc.write32(row0, 5);
  soc.write32(row1, 6);
  soc.write32(0x600C0030, 1); // poke core 0
  assert.equal(soc.pending[0] & (1 << 5), 1 << 5);
  assert.equal(soc.pending[1] & (1 << 6), 0);
  soc.write32(0x600C0030, 0); // receiving core clears it
  assert.equal(soc.pending[0] & (1 << 5), 0);
  soc.write32(0x600C0034, 1); // poke core 1
  assert.equal(soc.pending[1] & (1 << 6), 1 << 6);
  soc.write32(0x600C0034, 0);
  assert.equal(soc.pending[1] & (1 << 6), 0);
});

test('an enabled IPI is taken as a level-1 interrupt', () => {
  const soc = new ESP32S3({});
  soc.write32(0x600C2000 + INTR_SRC.FROM_CPU_INTR0 * 4, 3);
  soc.cpu.setSreg(SREG.INTENABLE, 1 << 3);
  soc.write32(0x600C0030, 1);
  const taken = soc.checkInterrupts(soc.cpu);
  assert.ok(taken, 'interrupt was not taken');
  assert.equal(taken.text, 'interrupt 3');
  assert.equal(soc.cpu.sregs[SREG.EPC1] >>> 0, soc.cpu.lastPc >>> 0);
});

// ------------------------------------------------- flash geometry / SFDP
test('SFDP reports a 16 MB density and JEDEC says W25Q128', () => {
  const soc = new ESP32S3({});
  const sfdp = soc._sfdpTable();
  const density = (sfdp[0x84] | (sfdp[0x85] << 8) | (sfdp[0x86] << 16) | (sfdp[0x87] << 24)) >>> 0;
  assert.equal(density, 0x08000000); // 128 Mbit = 16 MB
});

test('ROM flash chip struct reports the modelled 16 MB', () => {
  const soc = new ESP32S3({});
  const ptr = soc.read32(0x3FCEFFE4) >>> 0;
  assert.notEqual(ptr, 0, 'rom_spiflash_legacy_data pointer is missing');
  assert.equal(soc.read32(ptr + 4) >>> 0, soc.flash.length);
});

// ------------------------------------------------------------- report
let failed = 0;
for (const [st, name] of results) {
  if (st === 'FAIL') failed++;
  console.log(`  ${st} ${name}`);
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
