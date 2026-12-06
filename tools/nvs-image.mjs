// Minimal NVS partition image writer.
//
// The firmware's settings live in an NVS partition (label "settings", 128 KiB
// at 0xF9D000 in the ATS-Mini V4 partition table).  Flashing only the
// partition *table* leaves that area blank, so every boot is a factory-fresh
// device: `storage_load_setup_done()` finds no key and the firmware runs its
// first-boot setup wizard instead of the radio UI.
//
// This tool writes one valid NVS page holding a namespace and a few keys, so a
// test (or the browser) can boot the same real image as a *provisioned* unit —
// exactly the flash contents a device has after somebody has been through the
// wizard once.  Nothing in the firmware is patched; it reads this through its
// ordinary nvs_get_*() calls.
//
// Format (ESP-IDF v5.5, components/nvs_flash/src/nvs_page.hpp, nvs_types.hpp):
//   page 4096 B
//   +0x00 header: state u32, seq u32, version u8, reserved[19] = 0xFF, crc32 u32
//                 crc32 = crc32_le(0xFFFFFFFF, bytes 4..27)
//   +0x20 entry state table: 2 bits per entry, 126 entries, little-endian words
//                 EMPTY = 0b11, WRITTEN = 0b10
//   +0x40 entries, 32 B each:
//                 nsIndex u8, type u8, span u8, chunkIndex u8, crc32 u32,
//                 key[16], value[8]
//                 crc32 = crc32_le over (nsIndex..chunkIndex), key and value
//   The namespace entry is nsIndex 0 with an empty key; its value byte is the
//   namespace index stored in the keys' nsIndex field (1 for the first one).
import fs from 'node:fs';

export const NVS_PAGE_SIZE = 4096;
export const NVS_PAGE_ACTIVE = 0xfffffffe;
export const NVS_VERSION = 0xfe;
export const NVS_ENTRY_COUNT = 126;
const ENTRY_WRITTEN = 0b10;
const ENTRY_EMPTY = 0b11;

export const ITEM_TYPE = { U8: 0x01, I8: 0x02, U16: 0x03, I16: 0x04, U32: 0x05, I32: 0x06, U64: 0x07, I64: 0x08, SZ: 0x21, BLOB: 0x41 };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** crc32_le as esp_rom_crc32_le() computes it (no final inversion). */
export function crc32le(bytes, crc = 0xffffffff) {
  let c = crc >>> 0;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function writeU32(buf, off, v) {
  buf[off] = v & 0xff; buf[off + 1] = (v >>> 8) & 0xff;
  buf[off + 2] = (v >>> 16) & 0xff; buf[off + 3] = (v >>> 24) & 0xff;
}

/** Build one 32-byte NVS entry. */
function makeEntry(nsIndex, type, key, value) {
  const e = new Uint8Array(32).fill(0xff);
  e[0] = nsIndex;
  e[1] = type;
  e[2] = 1;        // span
  e[3] = 0xff;     // chunkIndex: CHUNK_ANY
  const keyBytes = Buffer.alloc(16, 0xff);
  Buffer.from(key, 'utf8').copy(keyBytes, 0, 0, Math.min(15, key.length));
  keyBytes[Math.min(15, key.length)] = 0;
  keyBytes.copy(e, 8);
  e.fill(0xff, 24, 32);
  Buffer.from(value).copy(e, 24, 0, Math.min(8, value.length));
  const crc = crc32le(e.subarray(0, 4));
  const c2 = crc32le(keyBytes, crc);
  const c3 = crc32le(e.subarray(24, 32), c2);
  writeU32(e, 4, c3);
  return e;
}

/**
 * Build an NVS partition image.
 *   makeNvsImage({ namespace: 'miniradio', entries: [{ key: 'setup', type: 'U8', value: 1 }] })
 * Values: U8/I8 → 1 byte, U16/I16 → 2, U32/I32 → 4, U64/I64 → 8 (little-endian).
 */
export function makeNvsImage({ namespace = 'miniradio', entries = [], sectors = 32, seq = 0 } = {}) {
  const img = new Uint8Array(sectors * NVS_PAGE_SIZE).fill(0xff);
  const page = img.subarray(0, NVS_PAGE_SIZE);
  const header = page.subarray(0, 32);
  writeU32(header, 0, NVS_PAGE_ACTIVE);
  writeU32(header, 4, seq);
  header[8] = NVS_VERSION;
  header.fill(0xff, 9, 28);
  writeU32(header, 28, crc32le(header.subarray(4, 28)));

  const items = [makeEntry(0, ITEM_TYPE.U8, namespace, [1])];
  const sizes = { U8: 1, I8: 1, U16: 2, I16: 2, U32: 4, I32: 4, U64: 8, I64: 8 };
  for (const e of entries) {
    const size = sizes[e.type] || 1;
    const v = new Uint8Array(size);
    let n = BigInt(e.value | 0);
    for (let i = 0; i < size; i++) { v[i] = Number(n & 0xffn); n >>= 8n; }
    items.push(makeEntry(1, ITEM_TYPE[e.type] || ITEM_TYPE.U8, e.key, v));
  }
  if (items.length > NVS_ENTRY_COUNT) throw new Error('too many entries for one NVS page');

  items.forEach((it, i) => page.set(it, 64 + i * 32));

  // Entry state table: 2 bits per entry, WRITTEN for the entries we used.
  const words = new Uint32Array(8).fill(0xffffffff);
  for (let i = 0; i < items.length; i++) {
    words[i >> 4] = (words[i >> 4] & ~(3 << ((i & 15) * 2))) | (ENTRY_WRITTEN << ((i & 15) * 2));
  }
  for (let w = 0; w < 8; w++) writeU32(page, 32 + w * 4, words[w]);
  return img;
}

/** Apply an image to an ESP32S3 SoC's flash at `offset`. */
export function flashNvsImage(soc, image, offset) {
  soc.flash.set(image, offset);
  // Keep the flash-view bookkeeping honest if the SoC was loaded from a merged
  // image (the array is the source of truth for reads).
  return { offset, size: image.length };
}

// CLI: node tools/nvs-image.mjs out.bin [offsetHex]
if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2] || 'settings-nvs.bin';
  const image = makeNvsImage({ entries: [{ key: 'setup', type: 'U8', value: 1 }] });
  fs.writeFileSync(out, image);
  console.log(`wrote ${out} (${image.length} bytes): namespace "miniradio", key "setup"=1`);
}
