// NVS partition image writer — pure ES module, browser-safe.
//
// This file has **no Node imports and no Buffer**: it is part of `src/`, which
// `index.html` loads as `<script type="module">` directly, so anything it
// touches must exist in a browser.  The CLI wrapper that writes a file lives in
// `tools/nvs-image.mjs` and owns the only `node:fs` in this feature.
//
// The firmware's settings live in the NVS partition labelled "settings"
// (128 KiB at 0xF9D000 in the ATS-Mini V4 partition table) — *not* in the
// partition labelled "nvs", which the Wi-Fi stack owns.  Up to stage 20 the
// `setup` key was written into "nvs", so the firmware's `storage_init()` always
// formatted an empty "settings" partition and
// `nvs_open_from_partition("settings", "miniradio", READONLY)` ended in
// ESP_ERR_NVS_NOT_FOUND — the first-boot wizard.  This builder therefore picks
// no partition label: it produces exactly the contents a device has after the
// wizard ran once.
//
//   const img = makeNvsImage({ sectors: 32, namespaces: [
//     { name: 'miniradio', entries: [
//       { key: 'setup', type: 'U8', value: 1 },
//       { key: 'settings', type: 'BLOB', value: settingsBlob(...) },
//     ] },
//   ] });
//
// Format (ESP-IDF v5.5, components/nvs_flash/src/nvs_page.cpp, nvs_types.cpp,
// nvs_item_hash_list.cpp):
//
//   page 4096 B
//   +0x00 header: state u32 (ACTIVE = 0xFFFFFFFE), seq u32, version u8 (0xFE),
//                 reserved[19] = 0xFF, crc32 u32
//                 crc32 = crc32_le(0xFFFFFFFF, bytes 4..27)
//   +0x20 entry state table: 2 bits per entry (126 entries), little-endian words
//                 EMPTY = 0b11, WRITTEN = 0b10
//   +0x40 entries, 32 B each:
//                 nsIndex u8, type u8, span u8, chunkIndex u8, crc32 u32,
//                 key[16], data[8]
//                 crc32 = crc32_le over (nsIndex..chunkIndex), key and data
//
//   Item types (ItemType): U8 0x01, I8 0x11, U16 0x02, I16 0x12, U32 0x04,
//   I32 0x14, U64 0x08, I64 0x18, SZ 0x21, BLOB_DATA 0x41, BLOB_IDX 0x48.
//
//   A namespace is an entry with nsIndex 0, type U8, key = name and value = the
//   index the namespace gets (1 for the first one).  Its item hash ignores the
//   value, so `nvs_open()` finds it exactly like a normal U8.
//
//   Values longer than 8 bytes are *variable length* items: the metadata entry
//   keeps type SZ/BLOB_DATA, span = 1 + ceil(size/32), 16-bit size and a data
//   crc32 in data[0..7]; the payload follows in `span-1` raw 32-byte entries
//   (no header, the tail padded with 0xFF).

export const NVS_PAGE_SIZE = 4096;
export const NVS_PAGE_ACTIVE = 0xfffffffe;
export const NVS_PAGE_FULL_CODE = 0xfffffffc;
export const NVS_VERSION = 0xfe;
export const NVS_ENTRY_COUNT = 126;
const ENTRY_WRITTEN = 0b10;
const ENTRY_SIZE = 32;

export const ITEM_TYPE = {
  U8: 0x01, I8: 0x11, U16: 0x02, I16: 0x12, U32: 0x04, I32: 0x14,
  U64: 0x08, I64: 0x18, SZ: 0x21, BLOB_DATA: 0x41, BLOB_IDX: 0x48,
  // Aliases kept from the first version of this tool.
  SZ_ALIAS: 0x21, BLOB: 0x41,
};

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

const utf8 = (s) => (typeof TextEncoder !== 'undefined'
  ? new TextEncoder().encode(String(s))
  : Uint8Array.from(unescape(encodeURIComponent(String(s))), (c) => c.charCodeAt(0)));

function keyBytes(key) {
  // Item::Item() fills the key with 0xFF and then strncpy()s the name, which
  // pads the rest of the 15-character field with **zeros** (and key[15] = 0).
  // The zeros are part of the item hash (crc32 over the full 16 bytes), so an
  // 0xFF-padded key is a different key to the firmware's hash list: the
  // namespace record is still found (Storage::init scans ns 0 by brute force)
  // but every keyed nvs_get_*() misses.  That was the stage-21 `nvs open` wall.
  const k = new Uint8Array(16);
  const enc = utf8(key);
  k.set(enc.subarray(0, Math.min(15, enc.length)), 0);
  k[15] = 0;
  return k;
}

function valueBytes(value, type) {
  const sizes = { U8: 1, I8: 1, U16: 2, I16: 2, U32: 4, I32: 4, U64: 8, I64: 8 };
  const size = sizes[type];
  const out = new Uint8Array(size);
  let n = BigInt(value | 0);
  for (let i = 0; i < size; i++) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

/** One 32-byte NVS item header (no payload entries). */
function makeEntryHeader(nsIndex, type, key, span, data8) {
  const e = new Uint8Array(ENTRY_SIZE).fill(0xff);
  e[0] = nsIndex;
  e[1] = type;
  e[2] = span;
  e[3] = 0xff;                 // chunkIndex = CHUNK_ANY
  e.set(keyBytes(key), 8);
  if (data8) e.set(data8.subarray(0, 8), 24);
  const c1 = crc32le(e.subarray(0, 4));
  const c2 = crc32le(e.subarray(8, 24), c1);
  const c3 = crc32le(e.subarray(24, 32), c2);
  writeU32(e, 4, c3);
  return e;
}

/**
 * Serialise one item into page bytes.  Returns { blocks: Uint8Array[], count,
 * span } where blocks[0] is the header entry and the rest are payload entries.
 */
function makeItem(nsIndex, spec) {
  const typeName = String(spec.type || 'U8').toUpperCase();
  if (typeName === 'BLOB' || typeName === 'BLOB_DATA' || typeName === 'SZ') {
    const type = typeName === 'SZ' ? ITEM_TYPE.SZ : ITEM_TYPE.BLOB_DATA;
    const raw = spec.value instanceof Uint8Array ? spec.value : Uint8Array.from(spec.value || []);
    const value = raw;
    if (value.length <= 8) {
      // A short variable-length value is still a varLength item (span 1):
      // dataSize + dataCrc32 sit in data[0..7] and the bytes follow inline.
      const data = new Uint8Array(8).fill(0xff);
      data[0] = value.length & 0xff;
      data[1] = (value.length >>> 8) & 0xff;
      writeU32(data, 4, crc32le(value));
      const head = makeEntryHeader(nsIndex, type, spec.key, 1, data);
      head.fill(0xff, 24, 32);
      head.set(value, 24);
      return { blocks: [head], count: 1, span: 1 };
    }
    if (value.length > 8 && spec.legacySpan) return makeSpanBlob(nsIndex, spec.key, value, type);
    return makeMultiPageBlob(nsIndex, spec.key, value, type);
  }
  const value = valueBytes(spec.value, typeName);
  return {
    blocks: [makeEntryHeader(nsIndex, ITEM_TYPE[typeName] ?? ITEM_TYPE.U8, spec.key, 1, value)],
    count: 1, span: 1,
  };
}

/**
 * The v1 (pre-BLOB_IDX) layout: one BLOB_DATA item whose span covers the whole
 * value.  ESP-IDF v5.5 still reads it ("check if the blob is stored with
 * earlier version format without index"), so a test can compare both.
 */
function makeSpanBlob(nsIndex, key, value, type) {
  const rounded = Math.ceil(value.length / ENTRY_SIZE) * ENTRY_SIZE;
  const span = 1 + rounded / ENTRY_SIZE;
  const data = new Uint8Array(8).fill(0xff);
  data[0] = value.length & 0xff;
  data[1] = (value.length >>> 8) & 0xff;
  writeU32(data, 4, crc32le(value));
  const head = makeEntryHeader(nsIndex, type, key, span, data);
  const blocks = [head];
  for (let off = 0; off < rounded; off += ENTRY_SIZE) {
    const chunk = new Uint8Array(ENTRY_SIZE).fill(0xff);
    chunk.set(value.subarray(off, Math.min(off + ENTRY_SIZE, value.length)), 0);
    blocks.push(chunk);
  }
  return { blocks, count: span, span };
}

/**
 * A value longer than 8 bytes, exactly as Storage::writeMultiPageBlob() lays it
 * out: one BLOB_DATA chunk item per page-sized slice (chunkIndex = chunkStart +
 * n), then a BLOB_IDX item carrying {dataSize, chunkCount, chunkStart}.
 * nvs_get_blob() resolves the BLOB_IDX and then reads the chunks.
 */
function makeMultiPageBlob(nsIndex, key, value, type) {
  const CHUNK_START = 0;                      // VerOffset::VER_0_OFFSET
  const maxChunk = 4000;                      // Page::CHUNK_MAX_SIZE (32 × 125)
  const blocks = [];
  let chunkCount = 0;
  for (let off = 0; off < value.length; off += maxChunk) {
    const slice = value.subarray(off, Math.min(off + maxChunk, value.length));
    const rounded = Math.ceil(slice.length / ENTRY_SIZE) * ENTRY_SIZE;
    const span = 1 + rounded / ENTRY_SIZE;
    const data = new Uint8Array(8).fill(0xff);
    data[0] = slice.length & 0xff;
    data[1] = (slice.length >>> 8) & 0xff;
    writeU32(data, 4, crc32le(slice));
    const head = makeEntryHeader(nsIndex, type, key, span, data);
    head[3] = (CHUNK_START + chunkCount) & 0xff;   // chunkIndex
    const c1 = crc32le(head.subarray(0, 4));
    writeU32(head, 4, crc32le(head.subarray(24, 32), crc32le(head.subarray(8, 24), c1)));
    blocks.push(head);
    for (let o = 0; o < rounded; o += ENTRY_SIZE) {
      const chunk = new Uint8Array(ENTRY_SIZE).fill(0xff);
      chunk.set(slice.subarray(o, Math.min(o + ENTRY_SIZE, slice.length)), 0);
      blocks.push(chunk);
    }
    chunkCount++;
  }
  // The index: dataSize u32, chunkCount u8, chunkStart u8, reserved u16 = 0xffff
  const idx = new Uint8Array(8).fill(0xff);
  writeU32(idx, 0, value.length);
  idx[4] = chunkCount;
  idx[5] = CHUNK_START;
  blocks.push(makeEntryHeader(nsIndex, ITEM_TYPE.BLOB_IDX, key, 1, idx));
  return { blocks, count: blocks.length, span: blocks.length };
}

/**
 * Build an NVS partition image.
 *
 *   makeNvsImage({ sectors: 32, namespaces: [{ name, entries: [...] }] })
 *   makeNvsImage({ sectors: 32, namespace: 'miniradio', entries: [...] })   // old form
 *
 * Entry types: U8/I8/U16/I16/U32/I32/U64/I64 (numbers), BLOB/SZ (bytes/string).
 */
export function makeNvsImage({ namespaces, namespace = 'miniradio', entries = [], sectors = 32, seq = 0 } = {}) {
  const nsList = namespaces || [{ name: namespace, entries }];
  const img = new Uint8Array(sectors * NVS_PAGE_SIZE).fill(0xff);
  const page = img.subarray(0, NVS_PAGE_SIZE);
  const header = page.subarray(0, 32);
  writeU32(header, 0, NVS_PAGE_ACTIVE);
  writeU32(header, 4, seq);
  header[8] = NVS_VERSION;
  header.fill(0xff, 9, 28);
  writeU32(header, 28, crc32le(header.subarray(4, 28)));

  const blocks = [];
  nsList.forEach((ns, i) => {
    const index = i + 1;
    blocks.push(...makeItem(0, { key: ns.name, type: 'U8', value: index }).blocks);
    for (const e of ns.entries || []) {
      // `nsIndex` overrides the namespace index an entry is filed under; it
      // exists so a test can prove which index the firmware actually uses.
      blocks.push(...makeItem(e.nsIndex ?? index, e).blocks);
    }
  });
  if (blocks.length > NVS_ENTRY_COUNT) throw new Error(`too many entries for one NVS page (${blocks.length})`);

  blocks.forEach((b, i) => page.set(b, 64 + i * ENTRY_SIZE));

  // Entry state table: 2 bits per entry, WRITTEN for every entry we used.
  const words = new Uint32Array(8).fill(0xffffffff);
  for (let i = 0; i < blocks.length; i++) {
    words[i >> 4] = (words[i >> 4] & ~(3 << ((i & 15) * 2))) | (ENTRY_WRITTEN << ((i & 15) * 2));
  }
  for (let w = 0; w < 8; w++) writeU32(page, 32 + w * 4, words[w]);
  return img;
}

/** Apply an image to an ESP32S3 SoC's flash at `offset`. */
export function flashNvsImage(soc, image, offset) {
  soc.flash.set(image, offset);
  return { offset, size: image.length };
}

// ---------------------------------------------------------------------------
// The firmware's own "storage_settings_t" (components/storage/include/storage.h)
// ---------------------------------------------------------------------------
export const STORAGE_MAGIC = 0x4d523033;     // 'MR03'
export const STORAGE_NS = 'miniradio';
export const STORAGE_STORAGE_PART = 'settings';

/** Default settings exactly as storage_settings_defaults() fills them. */
export function defaultSettings(over = {}) {
  const s = {
    magic: STORAGE_MAGIC, freq_hz: 97500000, band_index: 0, mode: 0,
    volume: 40, brightness: 100, flags: 0x01, deemphasis: 0, sleep_min: 0,
    bw: [0, 2, 1], step_idx: [-1, -1, -1], bfo_hz: 0,
    band_freq: new Array(16).fill(0), band_valid: 0, reserved: [0, 1],
    ...over,
  };
  return s;
}

/** Pack defaultSettings() into the 92-byte blob nvs_get_blob() expects. */
export function settingsBlob(s = defaultSettings()) {
  const b = new Uint8Array(92);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  dv.setUint32(0, s.magic >>> 0, true);
  dv.setUint32(4, s.freq_hz >>> 0, true);
  b[8] = s.band_index & 0xff;
  b[9] = s.mode & 0xff;
  b[10] = s.volume & 0xff;
  b[11] = s.brightness & 0xff;
  b[12] = s.flags & 0xff;
  b[13] = s.deemphasis & 0xff;
  b[14] = s.sleep_min & 0xff;
  for (let i = 0; i < 3; i++) b[15 + i] = s.bw[i] & 0xff;
  for (let i = 0; i < 3; i++) b[18 + i] = s.step_idx[i] & 0xff;
  dv.setInt16(22, s.bfo_hz | 0, true);
  for (let i = 0; i < 16; i++) dv.setUint32(24 + i * 4, s.band_freq[i] >>> 0, true);
  dv.setUint16(88, s.band_valid & 0xffff, true);
  b[90] = s.reserved[0] & 0xff;
  b[91] = s.reserved[1] & 0xff;
  return b;
}

/**
 * The NVS contents of a device that has been through the first-boot wizard once:
 * `setup`=1 and a settings blob in the "settings" partition.
 */
export function provisionedSettingsImage({ sectors = 32, settings = defaultSettings(), blobFormat = 'span' } = {}) {
  return makeNvsImage({
    sectors,
    namespaces: [{
      name: STORAGE_NS,
      entries: [
        { key: 'setup', type: 'U8', value: 1 },
        { key: 'settings', type: 'BLOB', value: settingsBlob(settings), legacySpan: blobFormat === 'span' },
      ],
    }],
  });
}
