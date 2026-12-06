// SHA-1 / SHA-256 as the ESP32-S3 ROM's SHA helpers (ets_sha_*) compute them.
//
// The second-stage bootloader verifies an application image with
// `ets_sha_init/starts/update/finish`: those ROM routines drive the SHA
// peripheral and keep the running state in the caller's SHA_CTX.  The emulator
// keeps the same running state in JavaScript and produces the real digest, so
// image verification (and therefore booting an app through the bootloader)
// works instead of failing on a zero hash.

function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }

/** SHA-256 / SHA-224 core. */
export class Sha256 {
  constructor(type) { // type: 'sha256' | 'sha224'
    this.type = type;
    this.h = new Uint32Array(type === 'sha224'
      ? [0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4]
      : [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    this.buf = new Uint8Array(64);
    this.len = 0;
    this.total = 0;
    this.k = null;
  }

  static K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  block(words) {
    const w = new Uint32Array(64);
    for (let i = 0; i < 16; i++) w[i] = words[i];
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + Sha256.K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    this.h[0] = (this.h[0] + a) >>> 0; this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0; this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0; this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0; this.h[7] = (this.h[7] + h) >>> 0;
  }

  update(bytes) {
    this.total += bytes.length;
    let i = 0;
    if (this.len) {
      const take = Math.min(64 - this.len, bytes.length);
      this.buf.set(bytes.subarray(0, take), this.len);
      this.len += take; i = take;
      if (this.len === 64) { this._blockBytes(this.buf, 0); this.len = 0; }
    }
    for (; i + 64 <= bytes.length; i += 64) this._blockBytes(bytes, i);
    if (i < bytes.length) { this.buf.set(bytes.subarray(i), 0); this.len = bytes.length - i; }
  }

  _blockBytes(b, off) {
    const words = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const o = off + i * 4;
      words[i] = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    }
    this.block(words);
  }

  final() {
    const total = this.total;
    const pad = new Uint8Array(((this.len < 56 ? 56 : 120) - this.len) + 8);
    pad[0] = 0x80;
    const bitsHi = Math.floor(total / 0x20000000) >>> 0;
    const bitsLo = (total * 8) >>> 0;
    const n = pad.length;
    pad[n - 8] = (bitsHi >>> 24) & 0xff; pad[n - 7] = (bitsHi >>> 16) & 0xff;
    pad[n - 6] = (bitsHi >>> 8) & 0xff; pad[n - 5] = bitsHi & 0xff;
    pad[n - 4] = (bitsLo >>> 24) & 0xff; pad[n - 3] = (bitsLo >>> 16) & 0xff;
    pad[n - 2] = (bitsLo >>> 8) & 0xff; pad[n - 1] = bitsLo & 0xff;
    this.update(pad);
    this.total = total;
    const words = this.type === 'sha224' ? 7 : 8;
    const out = new Uint8Array(words * 4);
    for (let i = 0; i < words; i++) {
      out[i * 4] = (this.h[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (this.h[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (this.h[i] >>> 8) & 0xff;
      out[i * 4 + 3] = this.h[i] & 0xff;
    }
    return out;
  }
}

/** SHA-1 core (the ROM's SHA_TYPE 0, used by some secure-boot paths). */
export class Sha1 {
  constructor() {
    this.h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
    this.buf = new Uint8Array(64);
    this.len = 0;
    this.total = 0;
  }

  block(words) {
    const w = new Uint32Array(80);
    for (let i = 0; i < 16; i++) w[i] = words[i];
    for (let i = 16; i < 80; i++) {
      const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((v << 1) | (v >>> 31)) >>> 0;
    }
    let [a, b, c, d, e] = this.h;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (((a << 5) | (a >>> 27)) + (f >>> 0) + e + k + w[i]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
    }
    this.h[0] = (this.h[0] + a) >>> 0; this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0; this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
  }

  update(bytes) {
    this.total += bytes.length;
    const words = new Uint32Array(16);
    let i = 0;
    if (this.len) {
      const take = Math.min(64 - this.len, bytes.length);
      this.buf.set(bytes.subarray(0, take), this.len);
      this.len += take; i = take;
      if (this.len === 64) { this._blockBytes(this.buf, 0); this.len = 0; }
    }
    for (; i + 64 <= bytes.length; i += 64) this._blockBytes(bytes, i);
    if (i < bytes.length) { this.buf.set(bytes.subarray(i), 0); this.len = bytes.length - i; }
    void words;
  }

  _blockBytes(b, off) {
    const words = new Uint32Array(16);
    for (let i = 0; i < 16; i++) {
      const o = off + i * 4;
      words[i] = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    }
    this.block(words);
  }

  final() {
    const total = this.total;
    const pad = new Uint8Array(((this.len < 56 ? 56 : 120) - this.len) + 8);
    pad[0] = 0x80;
    const bitsHi = Math.floor(total / 0x20000000) >>> 0;
    const bitsLo = (total * 8) >>> 0;
    const n = pad.length;
    pad[n - 8] = (bitsHi >>> 24) & 0xff; pad[n - 7] = (bitsHi >>> 16) & 0xff;
    pad[n - 6] = (bitsHi >>> 8) & 0xff; pad[n - 5] = bitsHi & 0xff;
    pad[n - 4] = (bitsLo >>> 24) & 0xff; pad[n - 3] = (bitsLo >>> 16) & 0xff;
    pad[n - 2] = (bitsLo >>> 8) & 0xff; pad[n - 1] = bitsLo & 0xff;
    this.update(pad);
    this.total = total;
    const out = new Uint8Array(20);
    for (let i = 0; i < 5; i++) {
      out[i * 4] = (this.h[i] >>> 24) & 0xff;
      out[i * 4 + 1] = (this.h[i] >>> 16) & 0xff;
      out[i * 4 + 2] = (this.h[i] >>> 8) & 0xff;
      out[i * 4 + 3] = this.h[i] & 0xff;
    }
    return out;
  }
}

export const SHA_TYPE = { SHA1: 0, SHA2_224: 1, SHA2_256: 2 };

/** Build a digest object for a ROM SHA_TYPE (null when unsupported). */
export function makeSha(type) {
  if (type === 0) return new Sha1();
  if (type === 1) return new Sha256('sha224');
  if (type === 2) return new Sha256('sha256');
  return null; // SHA-384/512 are not needed by this firmware
}
