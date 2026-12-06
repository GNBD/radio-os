// Stage 10: the cache MMU is ONE 512-entry table shared by both bus windows.
//
// Running the real GNBD_miniradio_1.2.33 image with its partition table loaded
// used to stop with
//
//     E (30) mmap: esp_mmu_vaddr_to_paddr(812): vaddr isn't mapped
//
// from ESP-IDF's own MMU HAL.  The HAL reads entry
// (vaddr & SOC_MMU_VADDR_MASK) >> 16 from DR_REG_MMU_TABLE (0x600C5000), with
// SOC_MMU_VADDR_MASK = 0x1FFFFFF for both the d-bus (0x3C000000) and i-bus
// (0x42000000) windows (components/soc/esp32s3/include/soc/ext_mem_defs.h).
// The emulator kept a separate 512-entry bank for the i-bus at 0x600C5800, so
// the HAL looked at the d-bus bank, found the page that was executing the code
// marked invalid, and LittleFS' esp_partition_mmap path aborted.
//
// These checks pin the silicon's arrangement: one table, one entry id per
// linear offset, both windows translating through it.
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { ESP32S3_MAP } from '../src/chips/esp32s3/profile.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

const M = ESP32S3_MAP;
const entryId = (vaddr) => (vaddr & M.MMU_VADDR_MASK) >>> 16;

// ---- one table, 512 entries, no phantom second bank ----------------------
{
  const soc = new ESP32S3({});
  ok(soc.mmuTable.length === 512, 'the MMU table has 512 entries, not two 512-entry banks',
    `${soc.mmuTable.length}`);
  ok(M.MMU_VADDR_MASK === 0x1ffffff, 'SOC_MMU_VADDR_MASK covers the full 32 MB window', '0x1ffffff');
  // 0x600C5800 is past the table (0x600C5000 + 512*4 = 0x600C5800) and must not
  // alias a second bank.
  soc.write32(0x600C5000, 0x00000011);
  ok(soc.read32(0x600C5800) === 0, 'a read past entry 511 is reserved, not an i-bus entry');
}

// ---- the two windows share the translation ------------------------------
{
  const soc = new ESP32S3({});
  soc.flash.fill(0);
  soc.flash[0x010000] = 0x90;   // flash page 1, byte 0
  soc.flash[0x010123] = 0x5a;
  soc.write32(0x600C5000 + entryId(0x3C010000) * 4, 1); // entry 1 -> flash page 1
  ok(soc.read8(0x3C010000) === 0x90, 'd-bus window reads the mapped flash page');
  ok(soc.read8(0x42010000) === 0x90, 'i-bus window reads the same page through the same entry');
  ok(soc.read8(0x3C010123) === soc.read8(0x42010123), 'both windows agree byte for byte');
  ok(entryId(0x3C010000) === entryId(0x42010000), 'same linear offset -> same entry id',
    `${entryId(0x3C010000)}`);
}

// ---- an executing i-bus page resolves like esp_mmu_vaddr_to_paddr --------
{
  const soc = new ESP32S3({});
  const vaddr = 0x420BBF10;              // a code address inside the real app's IROM
  const idx = entryId(vaddr);
  const entry = 0x0042 | 0;              // flash page 0x42, valid, flash target
  soc.write32(0x600C5000 + idx * 4, entry);
  const raw = soc.read32(0x600C5000 + idx * 4) >>> 0;
  const mapped = (raw & (1 << 14)) === 0;
  const paddr = ((raw & M.MMU_ENTRY_PAGE_MASK) * M.MMU_PAGE_SIZE) + (vaddr & 0xffff);
  ok(mapped, 'a page that is executing resolves as mapped through DR_REG_MMU_TABLE');
  ok(paddr === 0x42BF10, 'entry 0x42 page + offset yields the flash paddr',
    `0x${paddr.toString(16)}`);
  ok(idx === 11, 'entry id is (vaddr & 0x1FFFFFF) >> 16 (0x420BBF10 -> 11)', `${idx}`);
}

// ---- the app image loader seeds both segments in the same table ----------
{
  const soc = new ESP32S3({});
  // A minimal ESP image: header + one DROM segment + one IROM segment.
  // The loader maps a segment's 64 KiB pages from its file offset and keeps
  // the page offset from the vaddr, so the file offset must carry the same low
  // 16 bits as the load address (the linker guarantees this in a real image:
  // here 0x20 for both segments).
  const drom = new Uint8Array(0xfff8).fill(0x11);
  const irom = new Uint8Array(0x10000).fill(0x33);
  const header = 24;
  const buf = new Uint8Array(header + 8 + drom.length + 8 + irom.length);
  buf[0] = 0xe9; buf[1] = 2;
  const dv = new DataView(buf.buffer);
  dv.setUint32(4, 0, true);
  dv.setUint32(8, 0, true);
  dv.setUint16(12, 1, true);           // chip id
  buf[23] = 1;
  dv.setUint32(header, 0x3C110020, true);
  dv.setUint32(header + 4, drom.length, true);
  buf.set(drom, header + 8);
  dv.setUint32(header + 8 + drom.length, 0x42000020, true);
  dv.setUint32(header + 8 + drom.length + 4, irom.length, true);
  buf.set(irom, header + 16 + drom.length);
  const soc2 = soc;
  const rep = soc2.loadFlashSlots({ app: buf, boot: 'app' });
  const dromEntry = entryId(0x3C110020);
  const iromEntry = entryId(0x42000020);
  ok(dromEntry !== iromEntry, 'the app image places DROM and IROM in different entries',
    `${dromEntry} vs ${iromEntry}`);
  ok((soc2.mmuTable[dromEntry] & M.MMU_ENTRY_INVALID) === 0, 'DROM pages are mapped');
  ok((soc2.mmuTable[iromEntry] & M.MMU_ENTRY_INVALID) === 0, 'IROM pages are mapped');
  // IROM page 0 at 0x42000020 is also visible at 0x3C000020 in the d-bus window.
  ok(soc2.read8(0x42000020) === 0x33 && soc2.read8(0x3C000020) === 0x33,
    'the executing IROM page is readable through both windows');
  ok(rep.images[0].segments.length === 2, 'both flash-backed segments were loaded');
}

console.log(`\nstage 10: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
