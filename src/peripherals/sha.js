// ESP32-S3 SHA accelerator (0x6003B000).
//
// The Wi-Fi blob built into the real firmware does not hash in software: the
// first thing `esp_wifi_init()` does past the COEX setup is run one 64-byte
// block through the SHA engine (an HMAC inner-pad block: sixteen 0x36363636
// words in SHA_TEXT) and then read the digest back from SHA_H to prove the
// engine produced something.  A register bank that only latched the writes
// answered 0 for every digest word and the blob called abort() at 0x420bcf3e
// ("all five words are zero").
//
// Register map (esp32s3/soc/hwcrypto_reg.h, IDF v5.5):
//
//   0x00 SHA_MODE        0x04 SHA_T_STRING   0x08 SHA_T_LENGTH
//   0x0c SHA_BLOCK_NUM   0x10 SHA_START      0x14 SHA_CONTINUE
//   0x18 SHA_BUSY        0x1c SHA_DMA_START  0x20 SHA_DMA_CONTINUE
//   0x24 SHA_CLEAR_IRQ   0x28 SHA_INT_ENA
//   0x40 SHA_H    (16 words, the working state / digest)
//   0x80 SHA_TEXT (32 words, the 64- or 128-byte block being hashed)
//
// Semantics implemented here follow hal/sha_ll.h: a write to SHA_START hashes
// one block starting from the algorithm's initial hash value ("no initial hash
// in HW"), a write to SHA_CONTINUE hashes one block starting from the state in
// SHA_H, and both finish before the next instruction (SHA_BUSY always reads 0).
// SHA_TEXT words are the little-endian words the driver stores, which is what
// the hardware expects; the block itself is the big-endian message.
//
// SHA-384/512 (128-byte block, 64-bit words) are accepted and the block counter
// advances, but the state is left alone — nothing in the boot path has needed
// them yet, and pretending to compute them would hide a real gap.

export const SHA = {
  MODE: 0x00,
  T_STRING: 0x04,
  T_LENGTH: 0x08,
  BLOCK_NUM: 0x0c,
  START: 0x10,
  CONTINUE: 0x14,
  BUSY: 0x18,
  DMA_START: 0x1c,
  DMA_CONTINUE: 0x20,
  CLEAR_IRQ: 0x24,
  INT_ENA: 0x28,
  H_BASE: 0x40,
  TEXT_BASE: 0x80,
};

/** SHA_TYPE enum (esp32s3/rom/sha.h). */
export const SHA_MODE = {
  SHA1: 0, SHA2_224: 1, SHA2_256: 2, SHA2_384: 3,
  SHA2_512: 4, SHA2_512224: 5, SHA2_512256: 6, SHA2_512T: 7,
};

const IV_SHA1 = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
const IV_SHA224 = [0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939,
  0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4];
const IV_SHA256 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

const K256 = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
const bswap = (x) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | ((x >>> 24) & 0xff)) >>> 0;

export class ShaAccel {
  constructor() {
    this.regs = new Uint32Array(0x100 / 4);
    this.state = new Uint32Array(16);
    this.text = new Uint32Array(32);
    this.blocks = 0;      // blocks hashed since reset (diagnostics)
    this.unsupported = 0; // 384/512 blocks accepted but not computed
  }

  mode() { return this.regs[SHA.MODE >>> 2] & 7; }
  digestWords() {
    const m = this.mode();
    if (m === SHA_MODE.SHA1) return 5;
    if (m <= SHA_MODE.SHA2_256) return 8; // 224 / 256
    return 16;                            // 384 / 512 family
  }

  read(off) {
    if (off === SHA.BUSY) return 0; // a block finishes inside the write
    if (off >= SHA.H_BASE && off < SHA.H_BASE + 0x40) {
      return this.state[(off - SHA.H_BASE) >>> 2] >>> 0;
    }
    if (off >= SHA.TEXT_BASE && off < SHA.TEXT_BASE + 0x80) {
      return this.text[(off - SHA.TEXT_BASE) >>> 2] >>> 0;
    }
    return this.regs[off >>> 2] >>> 0;
  }

  write(off, v) {
    v >>>= 0;
    if (off >= SHA.H_BASE && off < SHA.H_BASE + 0x40) {
      this.state[(off - SHA.H_BASE) >>> 2] = v;
      return;
    }
    if (off >= SHA.TEXT_BASE && off < SHA.TEXT_BASE + 0x80) {
      this.text[(off - SHA.TEXT_BASE) >>> 2] = v;
      return;
    }
    this.regs[off >>> 2] = v;
    if (off === SHA.START) {
      this._loadIV();
      this._block();
    } else if (off === SHA.CONTINUE) {
      this._block();
    } else if (off === SHA.DMA_START) {
      this._loadIV();
      this._blockDma();
    } else if (off === SHA.DMA_CONTINUE) {
      this._blockDma();
    }
  }

  _loadIV() {
    const m = this.mode();
    const iv = m === SHA_MODE.SHA1 ? IV_SHA1 : m === SHA_MODE.SHA2_224 ? IV_SHA224 : IV_SHA256;
    this.state.fill(0);
    for (let i = 0; i < iv.length; i++) this.state[i] = iv[i];
  }

  /** Hash one block from SHA_TEXT into SHA_H. */
  _block() {
    const m = this.mode();
    if (m === SHA_MODE.SHA1) this._sha1Block();
    else if (m <= SHA_MODE.SHA2_256) this._sha256Block();
    else { this.unsupported++; this.blocks++; }
  }

  _blockDma() {
    // The DMA path needs GDMA's SHA channel; the boot path has not used it in
    // this project yet, so a DMA start only advances the counter.  Report it
    // honestly instead of fabricating a digest.
    this.unsupported++;
    this.blocks++;
  }

  _sha1Block() {
    const w = new Uint32Array(80);
    for (let i = 0; i < 16; i++) w[i] = bswap(this.text[i]);
    for (let i = 16; i < 80; i++) {
      const x = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]) >>> 0;
      w[i] = ((x << 1) | (x >>> 31)) >>> 0;
    }
    let [a, b, c, d, e] = this.state;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
    }
    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.blocks++;
  }

  _sha256Block() {
    const w = new Uint32Array(64);
    for (let i = 0; i < 16; i++) w[i] = bswap(this.text[i]);
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.state;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const add = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) this.state[i] = (this.state[i] + add[i]) >>> 0;
    this.blocks++;
  }

  stateJSON() {
    return {
      mode: this.mode(),
      blocks: this.blocks,
      unsupported: this.unsupported,
      digest: Array.from(this.state.slice(0, this.digestWords()), (x) => x.toString(16).padStart(8, '0')).join(' '),
    };
  }
}
