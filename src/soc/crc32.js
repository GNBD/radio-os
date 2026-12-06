// CRC-32 helpers shared by the ROM HLE (and the tests).
//
// ESP32-S3 Mask ROM exports `crc32_le` (0x40001C98) and `crc32_be`
// (0x40001CA4).  They take the running value as an argument and do *not*
// invert before or after, so a caller that wants the usual "CRC32" passes
// 0xFFFFFFFF as the initial value.
//
// The NVS driver (`components/nvs_flash`) is the loudest user: page headers,
// the namespace entry and every key/value entry carry a crc32_le computed this
// way, and `nvs_flash_init()` treats a mismatching page as corrupt and
// reformats it.  Before these two stubs existed the ROM answered 0, so every
// checksum the firmware *wrote* was 0 and every checksum it *checked* was 0 as
// well: the emulated NVS worked by accident, and a settings image built with
// real checksums (tools/nvs-image.mjs) was rejected.

const LE_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

const BE_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? ((c << 1) ^ 0x04c11db7) >>> 0 : (c << 1) >>> 0;
    t[i] = c >>> 0;
  }
  return t;
})();

/** Reflected (ISO-HDLC) CRC-32, as esp_rom_crc32_le() computes it. */
export function crc32le(bytes, crc = 0xffffffff) {
  let c = crc >>> 0;
  for (const b of bytes) c = LE_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

/** Non-reflected CRC-32, as esp_rom_crc32_be() computes it. */
export function crc32be(bytes, crc = 0xffffffff) {
  let c = crc >>> 0;
  for (const b of bytes) c = ((c << 8) ^ BE_TABLE[((c >>> 24) ^ b) & 0xff]) >>> 0;
  return c >>> 0;
}
