// MD5, as the ESP32-S3 Mask ROM's MD5Init/MD5Update/MD5Final provide it.
//
// The second-stage bootloader verifies the partition table with these three
// ROM calls (their context lives in the caller's RAM), so a faithful emulator
// has to produce the real digest.  The implementation is the classic
// RFC 1321 one, kept small and dependency-free so it also runs in the browser.

const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const K = new Uint32Array(64);
for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

/** One 64-byte block through the compression function. */
function block(state, buf, off) {
  const M = new Uint32Array(16);
  for (let i = 0; i < 16; i++) {
    const o = off + i * 4;
    M[i] = (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16) | (buf[o + 3] << 24)) >>> 0;
  }
  let a = state[0], b = state[1], c = state[2], d = state[3];
  for (let i = 0; i < 64; i++) {
    let f, g;
    if (i < 16) { f = (b & c) | (~b & d); g = i; }
    else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
    else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
    else { f = c ^ (b | ~d); g = (7 * i) & 15; }
    const tmp = d;
    d = c;
    c = b;
    const sum = (a + (f >>> 0) + K[i] + M[g]) >>> 0;
    b = (b + (((sum << S[i]) | (sum >>> (32 - S[i]))) >>> 0)) >>> 0;
    a = tmp;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
}

/** In-memory MD5 context matching the ROM's MD5_CTX layout. */
export class Md5Context {
  constructor() {
    this.state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
    this.buf = new Uint8Array(64);
    this.bufLen = 0;
    this.total = 0; // bytes
  }

  update(bytes) {
    let i = 0;
    this.total += bytes.length;
    if (this.bufLen) {
      const need = 64 - this.bufLen;
      const take = Math.min(need, bytes.length);
      this.buf.set(bytes.subarray(0, take), this.bufLen);
      this.bufLen += take;
      i = take;
      if (this.bufLen === 64) { block(this.state, this.buf, 0); this.bufLen = 0; }
    }
    for (; i + 64 <= bytes.length; i += 64) block(this.state, bytes, i);
    if (i < bytes.length) {
      this.buf.set(bytes.subarray(i), 0);
      this.bufLen = bytes.length - i;
    }
  }

  final() {
    const bitsLo = (this.total * 8) >>> 0;
    const bitsHi = Math.floor(this.total / 0x20000000) >>> 0;
    const pad = new Uint8Array(((this.bufLen < 56 ? 56 : 120) - this.bufLen) + 8);
    pad[0] = 0x80;
    for (let i = 0; i < 4; i++) {
      pad[pad.length - 8 + i] = (bitsLo >>> (8 * i)) & 0xff;
      pad[pad.length - 4 + i] = (bitsHi >>> (8 * i)) & 0xff;
    }
    const total = this.total;
    this.update(pad); // pads to a block boundary
    this.total = total; // padding is not part of the message length
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) {
      out[i * 4] = this.state[i] & 0xff;
      out[i * 4 + 1] = (this.state[i] >>> 8) & 0xff;
      out[i * 4 + 2] = (this.state[i] >>> 16) & 0xff;
      out[i * 4 + 3] = (this.state[i] >>> 24) & 0xff;
    }
    return out;
  }
}

/** Convenience for tests/tools. */
export function md5(bytes) {
  const c = new Md5Context();
  c.update(bytes);
  return c.final();
}
