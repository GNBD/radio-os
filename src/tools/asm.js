// Minimal Xtensa LX7 assembler.
//
// It covers the subset of the ISA the ATS-Mini web emulator needs to build its
// built-in test firmware (the same encodings the CPU core decodes, verified
// against LLVM's MC encoding tests in tests/encoding-corpus.json).
//
// Usage:
//   const a = new Asm(0x40380000);
//   a.label('start');
//   a.movi('a2', 0x10);
//   a.beqz('a2', 'start');
//   const {bytes, labels} = a.assemble();

const s8 = (v) => (v << 24) >> 24;

export const B4CONST = [-1, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256];
export const B4CONSTU = [32768, 65536, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256];

export const REG = (r) => {
  if (typeof r === 'number') return r & 0xf;
  const m = /^a(\d+)$/.exec(String(r));
  if (!m) throw new Error('bad register: ' + r);
  const n = Number(m[1]);
  if (n < 0 || n > 15) throw new Error('register out of range: ' + r);
  return n;
};

export class Asm {
  constructor(base = 0x40380000) {
    this.base = base >>> 0;
    this.items = []; // {kind:'ins', w, len} | {kind:'word'} | {kind:'bytes'} | {kind:'label'}
    this.labels = new Map();
    this.cur = 0; // byte offset cursor
  }

  // ---- low level -------------------------------------------------------
  label(name) {
    this.items.push({ kind: 'label', name, off: this.cur });
    this.labels.set(name, this.base + this.cur);
    return this;
  }

  align(n = 4) {
    const pad = (n - ((this.base + this.cur) % n)) % n;
    if (pad) this.items.push({ kind: 'bytes', off: this.cur, bytes: new Uint8Array(pad) });
    this.cur += pad;
    return this;
  }

  emit16(w) {
    this.items.push({ kind: 'ins', off: this.cur, w: w & 0xffff, len: 2 });
    this.cur += 2;
    return this;
  }

  emit24(w) {
    this.items.push({ kind: 'ins', off: this.cur, w: w & 0xffffff, len: 3 });
    this.cur += 3;
    return this;
  }

  word(v) {
    this.items.push({ kind: 'ins', off: this.cur, w: v >>> 0, len: 4, raw: true });
    this.cur += 4;
    return this;
  }

  bytes(arr) {
    this.items.push({ kind: 'bytes', off: this.cur, bytes: Uint8Array.from(arr) });
    this.cur += arr.length;
    return this;
  }

  ascii(str) {
    const arr = [];
    for (const ch of str) arr.push(ch.charCodeAt(0) & 0xff);
    return this.bytes(arr);
  }

  asciiz(str) {
    this.ascii(str);
    return this.bytes([0]);
  }

  here() { return this.base + this.cur; }

  // ---- 16-bit ----------------------------------------------------------
  mov_n(t, s) { return this.emit16(0x0d | (REG(t) << 4) | (REG(s) << 8)); }
  add_n(r, s, t) { return this.emit16(0x0a | (REG(t) << 4) | (REG(s) << 8) | (REG(r) << 12)); }
  addi_n(t, s, imm) {
    const i = imm === -1 ? 0 : imm;
    if (i < 0 || i > 15) throw new Error('addi.n imm out of range');
    return this.emit16(0x0b | (i << 4) | (REG(s) << 8) | (REG(t) << 12));
  }
  movi_n(t, imm) {
    if (imm < -32 || imm > 95) throw new Error('movi.n imm out of range');
    const v = imm & 0x7f;
    return this.emit16(0x0c | ((v & 0xf) << 12) | (REG(t) << 8) | (((v >> 4) & 7) << 4));
  }
  l32i_n(t, s, off) {
    if (off % 4 || off < 0 || off > 60) throw new Error('l32i.n offset');
    return this.emit16(0x08 | (REG(t) << 4) | (REG(s) << 8) | ((off / 4) << 12));
  }
  s32i_n(t, s, off) {
    if (off % 4 || off < 0 || off > 60) throw new Error('s32i.n offset');
    return this.emit16(0x09 | (REG(t) << 4) | (REG(s) << 8) | ((off / 4) << 12));
  }
  nop_n() { return this.emit16(0xf03d); }
  ret_n() { return this.emit16(0xf00d); }
  beqz_n(s, target) {
    const off = this.cur;
    const w = 0x0c | (1 << 7) | (REG(s) << 8);
    this.items.push({ kind: 'ins', off, w, len: 2, fixup: { type: 'beq6', target, pc: this.base + this.cur } });
    this.cur += 2;
    return this;
  }
  bnez_n(s, target) {
    const off = this.cur;
    const w = 0x0c | (1 << 7) | (1 << 6) | (REG(s) << 8);
    this.items.push({ kind: 'ins', off, w, len: 2, fixup: { type: 'beq6', target, pc: this.base + this.cur } });
    this.cur += 2;
    return this;
  }

  // ---- 24-bit: ALU -----------------------------------------------------
  _rrr(t, s, r, op1, op2) {
    return this.emit24((op2 << 20) | (op1 << 16) | (REG(r) << 12) | (REG(s) << 8) | (REG(t) << 4));
  }
  add(r, s, t) { return this._rrr(t, s, r, 0, 8); }
  sub(r, s, t) { return this._rrr(t, s, r, 0, 0xc); }
  and(r, s, t) { return this._rrr(t, s, r, 0, 1); }
  or(r, s, t) { return this._rrr(t, s, r, 0, 2); }
  xor(r, s, t) { return this._rrr(t, s, r, 0, 3); }
  addx2(r, s, t) { return this._rrr(t, s, r, 0, 9); }
  addx4(r, s, t) { return this._rrr(t, s, r, 0, 0xa); }
  addx8(r, s, t) { return this._rrr(t, s, r, 0, 0xb); }
  neg(r, t) { return this._rrr(t, 0, r, 0, 6); }
  abs(r, t) { return this._rrr(t, 1, r, 0, 6); }
  sll(r, s) { return this._rrr(0, s, r, 1, 0xa); }
  srl(r, t) { return this._rrr(t, 0, r, 1, 9); }
  sra(r, t) { return this._rrr(t, 0, r, 1, 0xb); }
  slli(r, s, sa) {
    // The 5-bit shift amount is stored inverted in {op2[0], t}: imm5 = 32 - sa
    // (so sa=13 -> op2=1,t=3; sa=16 -> op2=1,t=0; sa=31 -> op2=0,t=1).
    if (sa < 0 || sa > 31) throw new Error('slli');
    const imm5 = (32 - sa) & 31;
    const op2 = (imm5 >> 4) & 1;
    return this.emit24((op2 << 20) | (1 << 16) | (REG(r) << 12) | (REG(s) << 8) | ((imm5 & 0xf) << 4));
  }
  srli(r, t, sa) {
    if (sa < 0 || sa > 31) throw new Error('srli');
    const op2 = 4 | ((sa >> 4) & 1);
    return this.emit24((op2 << 20) | (1 << 16) | (REG(r) << 12) | ((sa & 0xf) << 8) | (REG(t) << 4));
  }
  srai(r, t, sa) {
    if (sa < 0 || sa > 31) throw new Error('srai');
    return this.emit24(((((sa >> 4) & 1) << 20) | (2 << 20)) | (1 << 16) | (REG(r) << 12) | ((sa & 0xf) << 8) | (REG(t) << 4));
  }
  ssai(imm) {
    return this.emit24((4 << 20) | (REG(4) << 12) | ((imm & 0xf) << 8) | (((imm >> 4) & 1) << 4));
  }
  ssl(s) { return this.emit24((4 << 20) | (REG(1) << 12) | (REG(s) << 8)); }
  ssr(s) { return this.emit24((4 << 20) | (REG(0) << 12) | (REG(s) << 8)); }
  ssa8l(s) { return this.emit24((4 << 20) | (REG(2) << 12) | (REG(s) << 8)); }
  extui(r, t, imm1, width) {
    if (width < 1 || width > 16 || imm1 < 0 || imm1 > 31) throw new Error('extui range');
    return this.emit24((((width - 1) & 0xf) << 20) | ((4 | ((imm1 >> 4) & 1)) << 16) |
      (REG(r) << 12) | ((imm1 & 0xf) << 8) | (REG(t) << 4));
  }

  // ---- 24-bit: immediate ----------------------------------------------
  movi(t, imm) {
    if (imm < -2048 || imm > 2047) throw new Error('movi out of range: ' + imm);
    const v = imm & 0xfff;
    return this.emit24(0x02 | (REG(t) << 4) | ((v >> 8) << 8) | (0xa << 12) | ((v & 0xff) << 16));
  }
  addi(t, s, imm) {
    if (imm < -128 || imm > 127) throw new Error('addi out of range');
    return this.emit24(0x02 | (REG(t) << 4) | (REG(s) << 8) | (0xc << 12) | ((imm & 0xff) << 16));
  }
  addmi(t, s, imm) {
    if (imm % 256 || imm < -32768 || imm > 32512) throw new Error('addmi out of range');
    return this.emit24(0x02 | (REG(t) << 4) | (REG(s) << 8) | (0xd << 12) | (((imm / 256) & 0xff) << 16));
  }

  // ---- 24-bit: memory --------------------------------------------------
  // The RRI8 offset field is unsigned (0..255 units, scaled by the access
  // size), the same range the CPU decodes: a struct field at +196 is one
  // instruction.  `unit` is already divided by the scale by each wrapper.
  _ls(t, s, r, unit) {
    if (unit < 0 || unit > 255) throw new Error('load/store offset out of range: ' + unit);
    return this.emit24(0x02 | (REG(t) << 4) | (REG(s) << 8) | (r << 12) | ((unit & 0xff) << 16));
  }
  l8ui(t, s, off = 0) { return this._ls(t, s, 0x0, off); }
  l16ui(t, s, off = 0) { return this._ls(t, s, 0x1, off / 2); }
  l16si(t, s, off = 0) { return this._ls(t, s, 0x9, off / 2); }
  l32i(t, s, off = 0) { return this._ls(t, s, 0x2, off / 4); }
  s8i(t, s, off = 0) { return this._ls(t, s, 0x4, off); }
  s16i(t, s, off = 0) { return this._ls(t, s, 0x5, off / 2); }
  s32i(t, s, off = 0) { return this._ls(t, s, 0x6, off / 4); }

  /** l32r t, label|address (literal must be within +-32KB) */
  l32r(t, target) {
    const off = this.cur;
    this.items.push({ kind: 'ins', off, w: 0x01 | (REG(t) << 4), len: 3, fixup: { type: 'l32r', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }

  // ---- 24-bit: branches ------------------------------------------------
  _br(cond, s, t, target) {
    const off = this.cur;
    const w = 0x07 | (REG(t) << 4) | (REG(s) << 8) | (cond << 12);
    this.items.push({ kind: 'ins', off, w, len: 3, fixup: { type: 'beq8', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }
  beq(s, t, target) { return this._br(1, s, t, target); }
  bne(s, t, target) { return this._br(9, s, t, target); }
  blt(s, t, target) { return this._br(2, s, t, target); }
  bge(s, t, target) { return this._br(0xa, s, t, target); }
  bltu(s, t, target) { return this._br(3, s, t, target); }
  bgeu(s, t, target) { return this._br(0xb, s, t, target); }
  ball(s, t, target) { return this._br(4, s, t, target); }
  bany(s, t, target) { return this._br(8, s, t, target); }
  bnall(s, t, target) { return this._br(0xc, s, t, target); }
  bnone(s, t, target) { return this._br(0, s, t, target); }
  bbc(s, t, target) { return this._br(5, s, t, target); }
  bbs(s, t, target) { return this._br(0xd, s, t, target); }
  _bbit(isSet, s, bit, target) {
    const off = this.cur;
    const r = (isSet ? 0xe : 0x6) | ((bit >> 4) & 1);
    const w = 0x07 | ((bit & 0xf) << 4) | (REG(s) << 8) | (r << 12);
    this.items.push({ kind: 'ins', off, w, len: 3, fixup: { type: 'beq8', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }
  bbci(s, bit, target) { return this._bbit(false, s, bit, target); }
  bbsi(s, bit, target) { return this._bbit(true, s, bit, target); }

  _bri(op, s, imm, target) {
    let idx = -1;
    for (let i = 0; i < 16; i++) {
      const table = (op === 0xb || op === 0xf) ? B4CONSTU : B4CONST;
      if ((table[i] >>> 0) === ((imm | 0) >>> 0)) { idx = i; break; }
    }
    if (idx < 0) throw new Error('branch immediate not encodable (b4const): ' + imm);
    const off = this.cur;
    const w = 0x06 | (op << 4) | (REG(s) << 8) | (idx << 12);
    this.items.push({ kind: 'ins', off, w, len: 3, fixup: { type: 'beq8', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }
  beqi(s, imm, target) { return this._bri(2, s, imm, target); }
  bnei(s, imm, target) { return this._bri(6, s, imm, target); }
  blti(s, imm, target) { return this._bri(0xa, s, imm, target); }
  bgei(s, imm, target) { return this._bri(0xe, s, imm, target); }
  bltui(s, imm, target) { return this._bri(0xb, s, imm, target); }
  bgeui(s, imm, target) { return this._bri(0xf, s, imm, target); }

  _brz(m, s, target) {
    const off = this.cur;
    const w = 0x06 | (1 << 4) | (m << 6) | (REG(s) << 8);
    this.items.push({ kind: 'ins', off, w, len: 3, fixup: { type: 'beq12', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }
  beqz(s, target) { return this._brz(0, s, target); }
  bnez(s, target) { return this._brz(1, s, target); }
  bltz(s, target) { return this._brz(2, s, target); }
  bgez(s, target) { return this._brz(3, s, target); }

  j(target) {
    const off = this.cur;
    this.items.push({ kind: 'ins', off, w: 0x06, len: 3, fixup: { type: 'jump18', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }

  _loop(r, s, target) {
    const off = this.cur;
    const w = 0x06 | (7 << 4) | (REG(s) << 8) | (r << 12);
    this.items.push({ kind: 'ins', off, w, len: 3, fixup: { type: 'beq8', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }
  loop(s, target) { return this._loop(8, s, target); }
  loopnez(s, target) { return this._loop(9, s, target); }
  loopgtz(s, target) { return this._loop(0xa, s, target); }

  call0(target) {
    const off = this.cur;
    this.items.push({ kind: 'ins', off, w: 0x05, len: 3, fixup: { type: 'call', target, pc: this.base + this.cur } });
    this.cur += 3;
    return this;
  }

  callx0(s) { return this.emit24(0x00 | (3 << 6) | (REG(s) << 8)); }
  callx4(s) { return this.emit24(0x10 | (3 << 6) | (REG(s) << 8)); }
  callx8(s) { return this.emit24(0x20 | (3 << 6) | (REG(s) << 8)); }
  callx12(s) { return this.emit24(0x30 | (3 << 6) | (REG(s) << 8)); }
  retw() { return this.emit24(0x000090); }
  ret() { return this.emit24(0x000080); }
  jx(s) { return this.emit24(0x00 | (2 << 6) | (2 << 4) | (REG(s) << 8)); }
  nop() { return this.emit24(0xf02000); }
  isync() { return this.emit24(0x002000); }
  memw() { return this.emit24(0x0020c0); }

  // ---- control / windowed ----
  entry(s, frame) {
    if (frame % 8) throw new Error('entry frame must be a multiple of 8');
    const v = (frame / 8) & 0xfff;
    return this.emit24(0x06 | (3 << 4) | (REG(s) << 8) | (v << 12));
  }
  movsp(t, s) { return this.emit24((1 << 12) | (REG(s) << 8) | (REG(t) << 4)); }
  rotw(imm) { return this.emit24((4 << 20) | (8 << 12) | ((imm & 0xf) << 4)); }

  // ---- special registers ----------------------------------------------
  rsr(t, sr) { return this.emit24((3 << 16) | ((SR_NUM(sr) & 0xff) << 8) | (REG(t) << 4)); }
  wsr(t, sr) { return this.emit24((1 << 20) | (3 << 16) | ((SR_NUM(sr) & 0xff) << 8) | (REG(t) << 4)); }
  xsr(t, sr) { return this.emit24((6 << 20) | (1 << 16) | ((SR_NUM(sr) & 0xff) << 8) | (REG(t) << 4)); }

  // ---- assemble --------------------------------------------------------
  assemble() {
    const size = this.cur;
    const out = new Uint8Array(size);
    const labels = new Map(this.labels);
    const fixups = [];
    for (const it of this.items) {
      if (it.kind === 'bytes') out.set(it.bytes, it.off);
      else if (it.kind === 'label') { /* nothing */ }
      else if (it.raw) {
        const o = it.off;
        out[o] = it.w & 0xff; out[o + 1] = (it.w >> 8) & 0xff;
        out[o + 2] = (it.w >> 16) & 0xff; out[o + 3] = (it.w >>> 24) & 0xff;
      } else {
        const o = it.off;
        out[o] = it.w & 0xff;
        out[o + 1] = (it.w >> 8) & 0xff;
        if (it.len === 3) out[o + 2] = (it.w >> 16) & 0xff;
        if (it.fixup) fixups.push({ ...it.fixup, off: it.off, w: it.w, len: it.len });
      }
    }
    // Resolve fixups (labels resolve to absolute addresses).
    for (const f of fixups) {
      const target = typeof f.target === 'string'
        ? (labels.has(f.target) ? labels.get(f.target) : (() => { throw new Error('unknown label: ' + f.target); })())
        : (f.target >>> 0);
      const pc = f.pc;
      const o = f.off;
      if (f.type === 'l32r') {
        const base = ((pc + 3) & ~3) >>> 0;
        const delta = (target - base) | 0;
        if (delta % 4) throw new Error(`l32r target must be 4-byte aligned (from 0x${pc.toString(16)})`);
        const imm = delta >> 2;
        if (imm < -32768 || imm > 32767) throw new Error(`l32r target out of range from 0x${pc.toString(16)}`);
        const w = f.w | ((imm & 0xffff) << 8);
        out[o] = w & 0xff; out[o + 1] = (w >> 8) & 0xff; out[o + 2] = (w >> 16) & 0xff;
      } else if (f.type === 'beq8') {
        const off = (target - (pc + 4)) | 0;
        if (off < -128 || off > 127) throw new Error(`branch out of range from 0x${pc.toString(16)} (${off})`);
        out[o + 2] = off & 0xff;
      } else if (f.type === 'beq12') {
        const off = (target - (pc + 4)) | 0;
        if (off < -2048 || off > 2047) throw new Error(`branch12 out of range from 0x${pc.toString(16)} (${off})`);
        const v = off & 0xfff;
        out[o + 1] = (out[o + 1] & 0x0f) | ((v & 0xf) << 4);
        out[o + 2] = (v >> 4) & 0xff;
      } else if (f.type === 'beq6') {
        const off = (target - (pc + 4)) | 0;
        if (off < 0 || off > 63) throw new Error(`branch6 out of range from 0x${pc.toString(16)} (${off})`);
        const w = f.w | ((off & 3) << 4) | (((off >> 2) & 0xf) << 12);
        out[o] = w & 0xff; out[o + 1] = (w >> 8) & 0xff;
      } else if (f.type === 'jump18') {
        // J carries an 18-bit *byte* displacement (verified with the Xtensa
        // disassembler), unlike CALL whose field is scaled by 4.
        const off = (target - (((pc & ~3) + 4) >>> 0)) | 0;
        if (off < -(1 << 17) || off >= (1 << 17)) throw new Error(`jump out of range from 0x${pc.toString(16)}`);
        const w = (f.w | ((off & 0x3ffff) << 6)) >>> 0;
        out[o] = w & 0xff; out[o + 1] = (w >> 8) & 0xff; out[o + 2] = (w >> 16) & 0xff;
      } else if (f.type === 'call') {
        const off = (target - (((pc & ~3) + 4) >>> 0)) | 0;
        const q = off >> 2;
        if (off % 4 || q < -(1 << 17) || q >= (1 << 17)) throw new Error(`call out of range from 0x${pc.toString(16)}`);
        const w = (f.w | ((q & 0x3ffff) << 6)) >>> 0;
        out[o] = w & 0xff; out[o + 1] = (w >> 8) & 0xff; out[o + 2] = (w >> 16) & 0xff;
      }
    }
    return { bytes: out, labels, base: this.base };
  }
}

export const SR_NAMES = {
  lbeg: 0, lend: 1, lcount: 2, sar: 3, br: 4, litbase: 5,
  windowbase: 72, windowstart: 73, ps: 230, prid: 235, ccount: 234,
  excsave1: 209, epc1: 177, exccause: 232, excvaddr: 238, vecbase: 231,
  intenable: 228, interrupt: 226, intclear: 227,
};
const SR_NUM = (sr) => (typeof sr === 'number' ? sr : (SR_NAMES[String(sr)] ?? (() => { throw new Error('unknown special register: ' + sr); })()));

/** Convenience: encode a single instruction name+operands to bytes (for tests). */
export function assembleOne(name, ...args) {
  const a = new Asm(0x4000);
  const fn = a[name];
  if (typeof fn !== 'function') throw new Error('unknown instruction: ' + name);
  fn.apply(a, args);
  return Array.from(a.assemble().bytes);
}
