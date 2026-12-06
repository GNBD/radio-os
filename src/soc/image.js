// ESP32-S3 image / partition parsing.
//
// Image format (esptool / ESP-IDF `esp_image`):
//   header 24 bytes: 0xE9, segment count, spi mode, spi speed/size, entry(4),
//                    wp pin, 3 x drive, 11 bytes chip id/min rev/full rev/
//                    word count/... , 1 byte hash appended flag
//   optional extended header (16 bytes) when header bytes 8..11 == 0xEE
//   segments: addr(4) len(4) data(len)
//   checksum(1) = XOR of all data bytes, seed 0xEF
//   optional SHA-256 (32 bytes)
// Partition table: 0xC00 bytes of 32-byte entries at 0x8000.

export function parseImage(bytes, fileOff = 0) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const off = fileOff;
  if (u8[off] !== 0xe9) throw new Error(`not an ESP image (magic 0x${u8[off].toString(16)})`);
  const segCount = u8[off + 1];
  const spiMode = u8[off + 2];
  const spiSpeedSize = u8[off + 3];
  const entry = readU32(u8, off + 4);
  const wpPin = u8[off + 8];
  const hashAppended = (u8[off + 23] & 1) === 1;
  let p = off + 24;
  // extended header: 0xEE 0x00 then 14 bytes
  let chipId = null;
  if (u8[p] === 0xee && u8[p + 1] === 0x00) {
    chipId = (u8[p + 2] << 8) | u8[p + 3];
    p += 16;
  }
  const segments = [];
  let checksum = 0xef;
  for (let i = 0; i < segCount; i++) {
    const addr = readU32(u8, p);
    const len = readU32(u8, p + 4);
    p += 8;
    if (p + len > u8.length) throw new Error(`segment ${i} runs past end of file`);
    const data = u8.subarray(p, p + len);
    for (let k = 0; k < len; k++) checksum ^= data[k];
    segments.push({ index: i, addr, len, fileOff: p, data });
    p += len;
  }
  const storedChecksum = u8[p];
  p += 1;
  // ESP-IDF skips the simple XOR checksum when a SHA-256 is appended and the
  // checksum byte is left 0, so report that explicitly instead of "mismatch".
  const checksumOk = hashAppended ? true : storedChecksum === checksum;
  let sha256 = null;
  if (hashAppended && p + 32 <= u8.length) {
    sha256 = u8.subarray(p, p + 32);
    p += 32;
  }
  return {
    magic: 0xe9,
    segCount,
    spiMode,
    spiSpeedSize,
    entry,
    wpPin,
    chipId,
    hashAppended,
    segments,
    checksum,
    storedChecksum,
    checksumOk,
    sha256,
    headerEnd: p,
    size: p - off,
  };
}

const PART_TYPE = { 0: 'app', 1: 'data' };
const PART_SUBTYPE = {
  // App subtypes first (they are what an app partition uses), then the data
  // subtypes from ESP-IDF's esp_partition_subtype_t: OTA 0x00, PHY 0x01,
  // NVS 0x02, coredump 0x03, nvs_keys 0x04.  The ATS-Mini V4 table's "nvs" and
  // "settings" entries are subtype 0x02 — NVS — which is what nvs_flash_init()
  // and the firmware's own partition lookup expect.
  0x00: 'factory', 0x10: 'ota_0', 0x11: 'ota_1', 0x20: 'test',
  0x01: 'phy', 0x02: 'nvs', 0x03: 'coredump', 0x04: 'nvs_keys',
  0x81: 'fat', 0x82: 'spiffs', 0x83: 'littlefs',
};

export function parsePartitions(u8, at = 0x8000) {
  const entries = [];
  if (u8[at] !== 0xaa || u8[at + 1] !== 0x50) return { entries, found: false };
  for (let i = 0; i < 95; i++) {
    const o = at + i * 32;
    if (o + 32 > u8.length) break;
    if (u8[o] !== 0xaa || u8[o + 1] !== 0x50) break;
    const type = u8[o + 2];
    const subtype = u8[o + 3];
    const offset = readU32(u8, o + 4);
    const size = readU32(u8, o + 8);
    const label = new TextDecoder().decode(u8.subarray(o + 12, o + 28)).replace(/\0.*$/, '');
    entries.push({
      index: i, type, subtype, offset, size, label,
      typeName: PART_TYPE[type] || `0x${type.toString(16)}`,
      subtypeName: PART_SUBTYPE[subtype] || `0x${subtype.toString(16)}`,
    });
  }
  return { entries, found: entries.length > 0 };
}

/** Find the application partition (factory or ota_0) inside a merged flash dump. */
export function findAppPartition(partitions) {
  const apps = partitions.entries.filter((e) => e.type === 0);
  return apps.find((e) => e.subtype === 0x00) || apps.find((e) => e.subtype === 0x10) || apps[0] || null;
}

function readU32(u8, o) {
  return (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0;
}

export function describeImage(img) {
  return {
    entry: `0x${img.entry.toString(16)}`,
    segments: img.segments.map((s) => ({
      addr: `0x${s.addr.toString(16)}`,
      length: s.len,
      where: classify(s.addr),
    })),
    checksumOk: img.checksumOk,
    sha256: !!img.sha256,
    size: img.size,
  };
}

export function classify(addr) {
  if (addr >= 0x3c000000 && addr < 0x3c800000) return 'DROM (flash, mmu)';
  if (addr >= 0x42000000 && addr < 0x42800000) return 'IROM (flash, mmu)';
  if (addr >= 0x40370000 && addr < 0x403f0000) return 'IRAM';
  if (addr >= 0x3fc88000 && addr < 0x3fd08000) return 'DRAM';
  if (addr >= 0x40000000 && addr < 0x40060000) return 'ROM';
  return 'other';
}
