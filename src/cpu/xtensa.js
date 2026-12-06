// Xtensa LX7 CPU core (interpreter).
//
// Scope: the integer instruction set used by ESP32-S3 firmware for normal code:
// ALU, shifts, loads/stores, branches, calls (windowed ABI), loop, RSR/WSR/XSR,
// narrow (16-bit code density) forms and the sync/NOP/ILL specials.
// Floating point, MAC16 and the ESP32-S3 vector ("ee.*") extensions are not
// implemented: the core stops with an IllegalInstruction trap on the first one
// it meets, which the UI reports honestly.
//
// Encodings follow the Xtensa ISA and were checked against LLVM's
// llvm/test/MC/Xtensa encoding tests (see tests/encoding-corpus.json).

export const PS_INTLEVEL = 0x0000000f;
export const PS_EXCM = 0x00000010;
export const PS_UM = 0x00000020;
export const PS_CALLINC = 0x00030000;
export const PS_CALLINC_SHIFT = 16;
export const PS_WOE = 0x00040000;

// Special register numbers (Xtensa ISA / ESP32-S3).
export const SREG = {
  LBEG: 0,
  LEND: 1,
  LCOUNT: 2,
  SAR: 3,
  BR: 4,
  LITBASE: 5,
  SCOMPARE1: 12,
  ACCLO: 16,
  ACCHI: 17,
  M0: 32, M1: 33, M2: 34, M3: 35,
  PTEVADDR: 83,
  MMID: 89,
  IBREAKENABLE: 96,
  CACHEATTR: 98,
  ATOMCTL: 99,
  DDR: 104,
  IBREAKA0: 128, IBREAKA1: 129,
  EPC1: 177, EPC2: 178, EPC3: 179, EPC4: 180, EPC5: 181, EPC6: 182, EPC7: 183,
  DEPC: 192,
  EPS2: 194, EPS3: 195, EPS4: 196, EPS5: 197, EPS6: 198, EPS7: 199,
  EXCSAVE1: 209, EXCSAVE2: 210, EXCSAVE3: 211, EXCSAVE4: 212,
  EXCSAVE5: 213, EXCSAVE6: 214, EXCSAVE7: 215,
  CPENABLE: 224,
  INTERRUPT: 226,
  INTCLEAR: 227,
  INTENABLE: 228,
  PS: 230,
  VECBASE: 231,
  EXCCAUSE: 232,
  DEBUGCAUSE: 233,
  CCOUNT: 234,
  PRID: 235,
  ICOUNT: 236,
  ICOUNTLEVEL: 237,
  EXCVADDR: 238,
  CCOMPARE0: 240, CCOMPARE1: 241, CCOMPARE2: 242,
  MISC0: 244,
  WINDOWBASE: 72,
  WINDOWSTART: 73,
  CONFIGID0: 0,
  MEMCTL: 97,
};

export const SREG_NAMES = (() => {
  const m = {};
  for (const [k, v] of Object.entries(SREG)) if (m[v] === undefined) m[v] = k.toLowerCase();
  return m;
})();

export class CpuTrap extends Error {
  constructor(kind, message, info = {}) {
    super(message);
    this.name = 'CpuTrap';
    this.kind = kind; // 'illegal' | 'memory' | 'rom' | 'unsupported' | 'halt'
    this.info = info;
  }
}

const s8 = (v) => (v << 24) >> 24;
const s12 = (v) => (v << 20) >> 20;
const s18 = (v) => (v << 14) >> 14;
const s16 = (v) => (v << 16) >> 16;

export class XtensaCPU {
  /**
   * @param {object} bus read8/read16/read32/write8/write16/write32
   * @param {object} [opts] { trace:boolean }
   */
  constructor(bus, opts = {}) {
    this.bus = bus;
    this.regs = new Uint32Array(64); // physical AR file
    this.pc = 0;
    this.wb = 0; // WINDOWBASE, in units of 4 physical registers
    this.ws = 0; // WINDOWSTART (16 bits)
    this.sregs = new Uint32Array(256);
    this.sregs[SREG.PS] = 0;
    this.sregs[SREG.SAR] = 0;
    this.sregs[SREG.LBEG] = 0;
    this.sregs[SREG.LEND] = 0;
    this.sregs[SREG.LCOUNT] = 0;
    this.sregs[SREG.PRID] = 0; // ESP32-S3 PRID
    this.cycles = 0;
    this.insns = 0;
    this.halted = false;
    this.haltReason = '';
    this.lastInsn = '';
    this.lastPc = 0;
    this.trace = opts.trace ? [] : null;
    this.onMemFault = null;
    this.extraSregs = new Map();
    this.wbStack = []; // call increments of the live windowed frames
    this.maxTrace = opts.maxTrace || 4096;
  }

  reset(entry = 0) {
    this.regs.fill(0);
    this.pc = entry >>> 0;
    this.wb = 0;
    this.ws = 0x0001;
    this.sregs.fill(0);
    this.sregs[SREG.PS] = 0;
    this.sregs[SREG.PRID] = 0;
    this.cycles = 0;
    this.insns = 0;
    this.halted = false;
    this.haltReason = '';
    this.lastInsn = '';
    this.extraSregs.clear();
  }

  // ---- windowed register access ----------------------------------------
  ar(i) {
    return this.regs[(this.wb * 4 + i) & 63];
  }

  setAr(i, v) {
    this.regs[(this.wb * 4 + i) & 63] = v >>> 0;
  }

  /** physical index of windowed register i in the current window */
  phys(i) {
    return (this.wb * 4 + i) & 63;
  }

  getSreg(n) {
    if (n < 256) return this.sregs[n] >>> 0;
    return this.extraSregs.get(n) >>> 0;
  }

  setSreg(n, v) {
    v = v >>> 0;
    if (n < 256) this.sregs[n] = v;
    else this.extraSregs.set(n, v);
  }

  get ps() { return this.sregs[SREG.PS] >>> 0; }
  get callinc() { return (this.sregs[SREG.PS] >>> PS_CALLINC_SHIFT) & 3; }

  // ---- memory ----------------------------------------------------------
  read8(a) { return this.bus.read8(a >>> 0); }
  read16(a) { return this.bus.read16(a >>> 0); }
  read32(a) { return this.bus.read32(a >>> 0); }
  write8(a, v) { this.bus.write8(a >>> 0, v & 0xff); }
  write16(a, v) { this.bus.write16(a >>> 0, v & 0xffff); }
  write32(a, v) { this.bus.write32(a >>> 0, v >>> 0); }

  // ---- run loop --------------------------------------------------------
  run(maxInsns = 1e6) {
    let n = 0;
    while (!this.halted && n < maxInsns) {
      this.step();
      n++;
    }
    return n;
  }

  /**
   * Execute one instruction.
   * Returns a small description object; throws CpuTrap when execution cannot
   * continue (the trap is also recorded in haltReason before rethrowing).
   */
  step() {
    if (this.halted) return null;
    if (this.bus.beforeStep) {
      const handled = this.bus.beforeStep(this);
      if (handled) return handled;
    }
    // LOOP end-of-body check happens on instruction fetch at LEND.
    if (this.pc === this.sregs[SREG.LEND] && this.sregs[SREG.LCOUNT] !== 0) {
      const lc = (this.sregs[SREG.LCOUNT] - 1) >>> 0;
      this.sregs[SREG.LCOUNT] = lc;
      if (lc !== 0) {
        this.pc = this.sregs[SREG.LBEG] >>> 0;
      }
    }

    const pc = this.pc;
    this.lastPc = pc;
    let b0;
    try {
      b0 = this.bus.read8(pc);
    } catch (e) {
      this.halted = true;
      this.haltReason = `fetch fault @0x${pc.toString(16)}`;
      throw new CpuTrap('memory', this.haltReason, { pc });
    }
    const nib0 = b0 & 0xf;
    const is16 = nib0 >= 8 && nib0 <= 0xd;
    let len = 3;
    let W = 0;
    if (is16) {
      len = 2;
      W = b0 | (this.bus.read8(pc + 1) << 8);
    } else {
      W = b0 | (this.bus.read8(pc + 1) << 8) | (this.bus.read8(pc + 2) << 16);
    }

    this.pc = (pc + len) >>> 0;
    this.insns++;
    let cycles = 1;
    try {
      cycles = is16 ? this.exec16(W, pc) : this.exec24(W, pc);
    } catch (e) {
      this.halted = true;
      if (e instanceof CpuTrap) {
        e.info = e.info || {};
        if (e.info.pc === undefined) e.info.pc = pc;
        if (e.info.insn === undefined) e.info.insn = W;
        if (!this.haltReason) this.haltReason = e.message;
        throw e;
      }
      this.haltReason = `${e.message} @0x${pc.toString(16)}`;
      throw e;
    }
    this.cycles += cycles || 1;
    if (this.trace) {
      this.trace.push({ pc, w: W, len, text: this.lastInsn });
      if (this.trace.length > this.maxTrace) this.trace.shift();
    }
    return { pc, text: this.lastInsn, len };
  }

  // ---- helpers ---------------------------------------------------------
  regName(i) { return 'a' + i; }

  branchTarget(pc, off) { return (pc + 4 + off) >>> 0; }

  call(inc, target, retAddr) {
    // CALLn: save the return address in the register that becomes the callee's
    // a0 (caller slot 4*inc) and remember the window rotation for the frame.
    const incN = inc; // 0..3
    if (incN === 0) {
      this.setAr(0, retAddr >>> 0);
    } else {
      this.regs[(this.wb * 4 + incN * 4) & 63] = retAddr >>> 0;
      this.wbStack.push(incN);
    }
    this.sregs[SREG.PS] = (this.sregs[SREG.PS] & ~PS_CALLINC) | (incN << PS_CALLINC_SHIFT);
    this.pc = target >>> 0;
  }

  retw() {
    const a0 = this.ar(0);
    const inc = this.wbStack.length ? this.wbStack.pop() : this.callinc;
    this.pc = a0 >>> 0;
    this.wb = (this.wb - inc) & 0xf;
    this.ws &= ~(1 << this.wb) & 0xffff;
  }

  entry(s, frame) {
    const inc = this.callinc;
    const callerSp = this.ar(s & 0xf);
    const dst = (this.wb * 4 + ((inc << 2) | (s & 3))) & 63;
    this.regs[dst] = (callerSp - frame) >>> 0;
    this.wb = (this.wb + inc) & 0xf;
    this.ws |= (1 << this.wb) & 0xffff;
  }

  illegal(W, pc) {
    this.lastInsn = `ILLEGAL 0x${(W >>> 0).toString(16).padStart(6, '0')}`;
    throw new CpuTrap('illegal', `illegal instruction 0x${(W >>> 0).toString(16).padStart(6, '0')} @0x${pc.toString(16)}`, { pc, insn: W });
  }

  // ============================================================
  //  16-bit (code density) instructions
  // ============================================================
  exec16(W, pc) {
    const op0 = W & 0xf;
    const t = (W >> 4) & 0xf;
    const s = (W >> 8) & 0xf;
    const r = (W >> 12) & 0xf;
    switch (op0) {
      case 0x8: { // L32I.N t, s, r*4
        const addr = (this.ar(s) + (r << 2)) >>> 0;
        const v = this.read32(addr);
        this.setAr(t, v);
        this.lastInsn = `l32i.n a${t}, a${s}, ${r * 4}`;
        return 1;
      }
      case 0x9: { // S32I.N
        const addr = (this.ar(s) + (r << 2)) >>> 0;
        this.write32(addr, this.ar(t));
        this.lastInsn = `s32i.n a${t}, a${s}, ${r * 4}`;
        return 1;
      }
      case 0xa: { // ADD.N r, s, t
        this.setAr(r, (this.ar(s) + this.ar(t)) >>> 0);
        this.lastInsn = `add.n a${r}, a${s}, a${t}`;
        return 1;
      }
      case 0xb: { // ADDI.N t, s, imm4 (-1 when 0)
        const imm = t === 0 ? -1 : t;
        this.setAr(r, (this.ar(s) + imm) >>> 0);
        this.lastInsn = `addi.n a${r}, a${s}, ${imm}`;
        return 1;
      }
      case 0xc: {
        if ((W >> 7) & 1) { // RI6: BEQZ.N / BNEZ.N
          const imm6 = (((W >> 4) & 3) << 4) | ((W >> 12) & 0xf);
          const isBnez = (W >> 6) & 1;
          const v = this.ar(s);
          const taken = isBnez ? v !== 0 : v === 0;
          if (taken) this.pc = (pc + 4 + imm6) >>> 0;
          this.lastInsn = `${isBnez ? 'bnez.n' : 'beqz.n'} a${s}, .${imm6 >= 0 ? '+' : ''}${imm6}`;
          return 1;
        }
        // RI7: MOVI.N s, imm7
        const imm7 = (((W >> 4) & 7) << 4) | ((W >> 12) & 0xf);
        const val = (imm7 << 25) >> 25;
        this.setAr(s, val >>> 0);
        this.lastInsn = `movi.n a${s}, ${val}`;
        return 1;
      }
      case 0xd: {
        // MOV.N / RET.N / NOP.N / ILL.N / BREAK.N, selected by r field
        if (r === 0) {
          this.setAr(t, this.ar(s));
          this.lastInsn = `mov.n a${t}, a${s}`;
          return 1;
        }
        if (r === 0xf) {
          const sub = t; // bits 7:4
          if (sub === 0) { // RET.N
            this.pc = this.ar(0);
            this.lastInsn = 'ret.n';
            return 1;
          }
          if (sub === 3) {
            this.lastInsn = 'nop.n';
            return 1;
          }
          if (sub === 6) return this.illegal(W | (0x60000), pc); // ILL.N
          if (sub === 2) { // BREAK.N imm (r=0xF, t=2, s=imm)
            this.lastInsn = `break.n ${s}`;
            throw new CpuTrap('halt', `break.n ${s} @0x${pc.toString(16)}`, { pc, insn: W });
          }
        }
        this.illegal(W | (0xd0000), pc);
        return 0;
      }
      default:
        return this.illegal(W | (0xe0000), pc);
    }
  }

  // ============================================================
  //  24-bit instructions
  // ============================================================
  exec24(W, pc) {
    const op0 = W & 0xf;
    const t = (W >> 4) & 0xf;
    const s = (W >> 8) & 0xf;
    const r = (W >> 12) & 0xf;
    const op1 = (W >> 16) & 0xf;
    const op2 = (W >> 20) & 0xf;
    const imm8 = (W >>> 16) & 0xff;

    switch (op0) {
      case 0x0:
        return this.exec24_op0(W, pc, { t, s, r, op1, op2 });
      case 0x1: { // L32R: PC-relative literal, immediate in 4-byte units
        const imm16 = (W >>> 8) & 0xffff;
        const base = ((pc + 3) & ~3) >>> 0;
        const addr = (base + (s16(imm16) << 2)) >>> 0;
        this.setAr(t, this.read32(addr));
        this.lastInsn = `l32r a${t}, 0x${addr.toString(16)}`;
        return 1;
      }
      case 0x2: { // RRI8: loads, stores, immediate ALU
        const off = s8(imm8);
        switch (r) {
          case 0x0: { // L8UI
            const a = (this.ar(s) + off) >>> 0;
            this.setAr(t, this.read8(a));
            this.lastInsn = `l8ui a${t}, a${s}, ${off}`;
            return 1;
          }
          case 0x1: { // L16UI
            const a = (this.ar(s) + (off << 1)) >>> 0;
            this.setAr(t, this.read16(a));
            this.lastInsn = `l16ui a${t}, a${s}, ${off * 2}`;
            return 1;
          }
          case 0x2: { // L32I
            const a = (this.ar(s) + (off << 2)) >>> 0;
            this.setAr(t, this.read32(a));
            this.lastInsn = `l32i a${t}, a${s}, ${off * 4}`;
            return 1;
          }
          case 0x9: { // L16SI
            const a = (this.ar(s) + (off << 1)) >>> 0;
            this.setAr(t, (this.read16(a) << 16) >> 16);
            this.lastInsn = `l16si a${t}, a${s}, ${off * 2}`;
            return 1;
          }
          case 0x4: { // S8I
            const a = (this.ar(s) + off) >>> 0;
            this.write8(a, this.ar(t));
            this.lastInsn = `s8i a${t}, a${s}, ${off}`;
            return 1;
          }
          case 0x5: { // S16I
            const a = (this.ar(s) + (off << 1)) >>> 0;
            this.write16(a, this.ar(t));
            this.lastInsn = `s16i a${t}, a${s}, ${off * 2}`;
            return 1;
          }
          case 0x6: { // S32I
            const a = (this.ar(s) + (off << 2)) >>> 0;
            this.write32(a, this.ar(t));
            this.lastInsn = `s32i a${t}, a${s}, ${off * 4}`;
            return 1;
          }
          case 0xc: { // ADDI
            this.setAr(t, (this.ar(s) + off) >>> 0);
            this.lastInsn = `addi a${t}, a${s}, ${off}`;
            return 1;
          }
          case 0xd: { // ADDMI
            this.setAr(t, (this.ar(s) + (off << 8)) >>> 0);
            this.lastInsn = `addmi a${t}, a${s}, ${off * 256}`;
            return 1;
          }
          case 0xa: { // MOVI t, imm12
            const imm12 = s12((s << 8) | imm8);
            this.setAr(t, imm12 >>> 0);
            this.lastInsn = `movi a${t}, ${imm12}`;
            return 1;
          }
          default:
            return this.illegal(W, pc);
        }
      }
      case 0x5: { // CALLn
        const inc = (W >> 4) & 3;
        const off = s18(W >> 6) << 2;
        const target = (((pc & ~3) + 4 + off) >>> 0);
        this.lastInsn = `call${inc * 4} 0x${target.toString(16)}`;
        this.call(inc, target, (pc + 3) >>> 0);
        return 3;
      }
      case 0x6:
        return this.exec24_op6(W, pc, { t, s, r, op1, op2, imm8 });
      case 0x7: {
        // BRI8: register branches and bit-test branches
        const off = s8(imm8);
        const target = this.branchTarget(pc, off);
        const sv = this.ar(s);
        const tv = this.ar(t);
        if ((r & 0xe) === 0x6 || (r & 0xe) === 0xe) {
          // BBCI / BBSI: bit index = {r[0], t[3:0]}
          const bit = ((r & 1) << 4) | t;
          const one = (sv >>> bit) & 1;
          const take = (r & 0xe) === 0x6 ? one === 0 : one === 1;
          if (take) this.pc = target;
          this.lastInsn = `${(r & 0xe) === 0x6 ? 'bbci' : 'bbsi'} a${s}, ${bit}, 0x${target.toString(16)}`;
          return 2;
        }
        let take = false;
        let name = 'b?';
        switch (r) {
          case 0x0: name = 'bnone'; take = (sv & tv) === 0; break;
          case 0x1: name = 'beq'; take = sv === tv; break;
          case 0x2: name = 'blt'; take = (sv | 0) < (tv | 0); break;
          case 0x3: name = 'bltu'; take = sv < tv; break;
          case 0x4: name = 'ball'; take = (sv & tv) === tv; break;
          case 0x5: name = 'bbc'; take = ((sv >>> (tv & 31)) & 1) === 0; break;
          case 0x8: name = 'bany'; take = (sv & tv) !== 0; break;
          case 0x9: name = 'bne'; take = sv !== tv; break;
          case 0xa: name = 'bge'; take = (sv | 0) >= (tv | 0); break;
          case 0xb: name = 'bgeu'; take = sv >= tv; break;
          case 0xc: name = 'bnall'; take = (sv & tv) !== tv; break;
          case 0xd: name = 'bbs'; take = ((sv >>> (tv & 31)) & 1) === 1; break;
          default:
            return this.illegal(W, pc);
        }
        if (take) this.pc = target;
        this.lastInsn = `${name} a${s}, a${t}, 0x${target.toString(16)}`;
        return 2;
      }
      case 0xf: { // NOP family with op0=0xF? (rare) - treat as illegal
        if (W === 0x0020f0) { this.lastInsn = 'nop'; return 1; }
        return this.illegal(W, pc);
      }
      default:
        return this.illegal(W, pc);
    }
  }

  exec24_op0(W, pc, f) {
    const { t, s, r, op1, op2 } = f;
    // ---- CALLX / RET / RETW / JX / special zero-op1 group ----
    if (op1 === 0 && op2 === 0) {
      const m = (W >> 6) & 3;
      const n = (W >> 4) & 3;
      const sv = this.ar(s);
      if (W === 0) return this.illegal(W, pc); // ILL
      // sync / memory-order / nop group: r == 2, s == 0, op selected by t
      if (r === 2 && s === 0) {
        const key = t;
        if (key === 0) { this.lastInsn = 'isync'; return 1; }
        if (key === 1) { this.lastInsn = 'rsync'; return 1; }
        if (key === 2) { this.lastInsn = 'esync'; return 1; }
        if (key === 3) { this.lastInsn = 'dsync'; return 1; }
        if (key === 12) { this.lastInsn = 'memw'; return 1; }
        if (key === 13) { this.lastInsn = 'extw'; return 1; }
        if (key === 15) { this.lastInsn = 'nop'; return 1; }
      }
      if (r === 0) {
        if (m === 2 && n === 0) { // RET
          this.pc = this.ar(0);
          this.lastInsn = 'ret';
          return 2;
        }
        if (m === 2 && n === 1) { // RETW
          this.lastInsn = 'retw';
          this.retw();
          return 2;
        }
        if (m === 2 && n === 2) { // JX
          this.pc = sv;
          this.lastInsn = `jx a${s}`;
          return 2;
        }
        if (m === 3) { // CALLX0/4/8/12
          const inc = n;
          this.lastInsn = `callx${inc * 4} a${s}`;
          this.call(inc, sv, (pc + 3) >>> 0);
          return 3;
        }
      }
      if (r === 4 && op1 === 0 && op2 === 0) { // BREAK s, t
        this.lastInsn = `break ${s}, ${t}`;
        throw new CpuTrap('halt', `break ${s},${t} @0x${pc.toString(16)}`, { pc, insn: W });
      }
      if (r === 1 && op1 === 0 && op2 === 0) { // MOVSP t, s
        this.setAr(t, this.ar(s));
        this.lastInsn = `movsp a${t}, a${s}`;
        return 1;
      }
      return this.illegal(W, pc);
    }

    // ---- RSR / WSR / XSR ----
    if (op1 === 3 && (op2 === 0 || op2 === 1)) {
      const sr = (W >> 8) & 0xff;
      if (op2 === 0) { // RSR
        this.setAr(t, this.getSreg(sr));
        this.lastInsn = `rsr a${t}, ${SREG_NAMES[sr] || sr}`;
        return 1;
      }
      this.setSreg(sr, this.ar(t)); // WSR
      this.lastInsn = `wsr a${t}, ${SREG_NAMES[sr] || sr}`;
      return 1;
    }
    if (op1 === 1 && op2 === 6) { // XSR
      const sr = (W >> 8) & 0xff;
      const old = this.getSreg(sr);
      this.setSreg(sr, this.ar(t));
      this.setAr(t, old);
      this.lastInsn = `xsr a${t}, ${SREG_NAMES[sr] || sr}`;
      return 1;
    }

    const sv = this.ar(s);
    const tv = this.ar(t);

    // ---- plain RRR ALU ----
    if (op1 === 0) {
      switch (op2) {
        case 1: this.setAr(r, sv & tv); this.lastInsn = `and a${r}, a${s}, a${t}`; return 1;
        case 2: this.setAr(r, sv | tv); this.lastInsn = `or a${r}, a${s}, a${t}`; return 1;
        case 3: this.setAr(r, sv ^ tv); this.lastInsn = `xor a${r}, a${s}, a${t}`; return 1;
        case 8: this.setAr(r, (sv + tv) >>> 0); this.lastInsn = `add a${r}, a${s}, a${t}`; return 1;
        case 9: this.setAr(r, ((sv << 1) + tv) >>> 0); this.lastInsn = `addx2 a${r}, a${s}, a${t}`; return 1;
        case 0xa: this.setAr(r, ((sv << 2) + tv) >>> 0); this.lastInsn = `addx4 a${r}, a${s}, a${t}`; return 1;
        case 0xb: this.setAr(r, ((sv << 3) + tv) >>> 0); this.lastInsn = `addx8 a${r}, a${s}, a${t}`; return 1;
        case 0xc: this.setAr(r, (sv - tv) >>> 0); this.lastInsn = `sub a${r}, a${s}, a${t}`; return 1;
        case 0xd: this.setAr(r, (tv - (sv << 1)) >>> 0); this.lastInsn = `subx2 a${r}, a${s}, a${t}`; return 1;
        case 0xe: this.setAr(r, (tv - (sv << 2)) >>> 0); this.lastInsn = `subx4 a${r}, a${s}, a${t}`; return 1;
        case 0xf: this.setAr(r, (tv - (sv << 3)) >>> 0); this.lastInsn = `subx8 a${r}, a${s}, a${t}`; return 1;
        case 4: { // SSL / SSR / SSA8L / SSAI
          if (r === 1) { this.sregs[SREG.SAR] = sv & 31; this.lastInsn = `ssl a${s}`; return 1; }
          if (r === 0) { this.sregs[SREG.SAR] = (32 - (sv & 31)) & 31; this.lastInsn = `ssr a${s}`; return 1; }
          if (r === 2) { this.sregs[SREG.SAR] = (sv & 3) << 3; this.lastInsn = `ssa8l a${s}`; return 1; }
          if (r === 4) {
            const imm = (sv & 0xf) | ((tv & 1) << 4);
            this.sregs[SREG.SAR] = imm & 31;
            this.lastInsn = `ssai ${imm}`;
            return 1;
          }
          if (r === 8) { // ROTW imm4
            const imm = (t << 28) >> 28;
            this.wb = (this.wb + imm) & 0xf;
            this.lastInsn = `rotw ${imm}`;
            return 1;
          }
          return this.illegal(W, pc);
        }
        case 6: { // NEG / ABS
          if (s === 0) { this.setAr(r, (-tv) >>> 0); this.lastInsn = `neg a${r}, a${t}`; return 1; }
          if (s === 1) { const v = tv | 0; this.setAr(r, (v < 0 ? -v : v) >>> 0); this.lastInsn = `abs a${r}, a${t}`; return 1; }
          return this.illegal(W, pc);
        }
        default:
          return this.illegal(W, pc);
      }
    }

    if (op1 === 1) {
      const sar = this.sregs[SREG.SAR] & 31;
      const sa4 = ((op2 & 1) << 4);
      switch (op2) {
        case 0x0:
        case 0x1: { // SLLI r, s, sa (sa = t | op2bit4)
          const sa = sa4 | t;
          this.setAr(r, sa >= 32 ? 0 : (sv << sa) >>> 0);
          this.lastInsn = `slli a${r}, a${s}, ${sa}`;
          return 1;
        }
        case 0x2:
        case 0x3: { // SRAI r, t, sa
          const sa = sa4 | s;
          this.setAr(r, (tv | 0) >> Math.min(sa, 31));
          this.lastInsn = `srai a${r}, a${t}, ${sa}`;
          return 1;
        }
        case 0x4:
        case 0x5: { // SRLI r, t, sa
          const sa = s;
          this.setAr(r, sa >= 32 ? 0 : tv >>> sa);
          this.lastInsn = `srli a${r}, a${t}, ${sa}`;
          return 1;
        }
        case 0x8: { // SRC r, s, t (funnel shift)
          const val = sar === 0 ? tv : ((tv >>> sar) | (sv << (32 - sar))) >>> 0;
          this.setAr(r, sar === 0 ? tv : val);
          this.lastInsn = `src a${r}, a${s}, a${t}`;
          return 1;
        }
        case 0x9: this.setAr(r, sar >= 32 ? 0 : tv >>> sar); this.lastInsn = `srl a${r}, a${t}`; return 1;
        case 0xa: this.setAr(r, sar >= 32 ? 0 : (sv << sar) >>> 0); this.lastInsn = `sll a${r}, a${s}`; return 1;
        case 0xb: this.setAr(r, (tv | 0) >> Math.min(sar, 31)); this.lastInsn = `sra a${r}, a${t}`; return 1;
        default:
          return this.illegal(W, pc);
      }
    }

    if (op1 === 3) { // conditional moves
      switch (op2) {
        case 8: if (tv === 0) this.setAr(r, sv); this.lastInsn = `moveqz a${r}, a${s}, a${t}`; return 1;
        case 9: if (tv !== 0) this.setAr(r, sv); this.lastInsn = `movnez a${r}, a${s}, a${t}`; return 1;
        case 0xa: if ((tv | 0) < 0) this.setAr(r, sv); this.lastInsn = `movltz a${r}, a${s}, a${t}`; return 1;
        case 0xb: if ((tv | 0) >= 0) this.setAr(r, sv); this.lastInsn = `movgez a${r}, a${s}, a${t}`; return 1;
        default: return this.illegal(W, pc);
      }
    }

    if ((op1 & 0xe) === 4) { // EXTUI r, t, imm1, width
      const imm1 = s | ((op1 & 1) << 4);
      const width = op2 + 1;
      const mask = width >= 32 ? 0xffffffff : ((1 << width) - 1);
      this.setAr(r, (tv >>> imm1) & mask);
      this.lastInsn = `extui a${r}, a${t}, ${imm1}, ${width}`;
      return 1;
    }

    return this.illegal(W, pc);
  }

  exec24_op6(W, pc, f) {
    const { t, s, r, op1, op2, imm8 } = f;
    const m = (W >> 6) & 3;
    const n = (W >> 4) & 3;

    // J (n = 0): the whole 18-bit offset lives in bits 23:6
    if (n === 0) {
      const off = s18(W >> 6) << 2;
      const target = (((pc & ~3) + 4 + off) >>> 0);
      this.pc = target;
      this.lastInsn = `j 0x${target.toString(16)}`;
      return 2;
    }

    const imm12 = s12(W >> 12);
    const target12 = this.branchTarget(pc, imm12);
    const sv = this.ar(s);

    // BRI12 conditional branches: n = 1, m selects the condition
    if (n === 1) {
      let take = false, name = 'b?';
      if (m === 0) { name = 'beqz'; take = sv === 0; }
      else if (m === 1) { name = 'bnez'; take = sv !== 0; }
      else if (m === 2) { name = 'bltz'; take = (sv | 0) < 0; }
      else { name = 'bgez'; take = (sv | 0) >= 0; }
      if (take) this.pc = target12;
      this.lastInsn = `${name} a${s}, 0x${target12.toString(16)}`;
      return 2;
    }

    // ENTRY (n = 3, m = 0)
    if (n === 3 && m === 0) {
      const frame = imm12 << 3;
      this.lastInsn = `entry a${s}, ${frame}`;
      this.entry(s, frame);
      return 2;
    }

    // LOOP family (t = 7, r = 8/9/A)
    if (t === 7) {
      const count = sv | 0;
      const off = s8(imm8);
      const target = this.branchTarget(pc, off);
      let enter;
      let name;
      if (r === 8) { name = 'loop'; enter = count !== 0; }
      else if (r === 9) { name = 'loopnez'; enter = count > 0; }
      else if (r === 0xa) { name = 'loopgtz'; enter = count < 0; }
      else return this.illegal(W, pc);
      this.sregs[SREG.LCOUNT] = (count - 1) >>> 0;
      this.sregs[SREG.LBEG] = (pc + 3) >>> 0;
      this.sregs[SREG.LEND] = target;
      if (enter) this.pc = target;
      this.lastInsn = `${name} a${s}, 0x${target.toString(16)}`;
      return 2;
    }

    // Immediate branches: t = operation, r = b4const index, s = register
    if (t === 2 || t === 6 || t === 0xa || t === 0xe || t === 0xb || t === 0xf) {
      const b4 = B4CONST[r & 0xf];
      const b4u = B4CONSTU[r & 0xf];
      const off = s8(imm8);
      const target = this.branchTarget(pc, off);
      let take = false, name = 'b?';
      if (t === 2) { name = 'beqi'; take = sv === (b4 >>> 0); }
      else if (t === 6) { name = 'bnei'; take = sv !== (b4 >>> 0); }
      else if (t === 0xa) { name = 'blti'; take = (sv | 0) < (b4 | 0); }
      else if (t === 0xe) { name = 'bgei'; take = (sv | 0) >= (b4 | 0); }
      else if (t === 0xb) { name = 'bltui'; take = sv < (b4u >>> 0); }
      else { name = 'bgeui'; take = sv >= (b4u >>> 0); }
      if (take) this.pc = target;
      this.lastInsn = `${name} a${s}, (b4:${r}), 0x${target.toString(16)}`;
      return 2;
    }

    return this.illegal(W, pc);
  }

  // ---- disassembler for the UI ---------------------------------------
  disasm(addr) {
    const pc = this.pc;
    try {
      const b0 = this.bus.read8(addr);
      const nib0 = b0 & 0xf;
      const is16 = nib0 >= 8 && nib0 <= 0xd;
      if (is16) {
        const W = b0 | (this.bus.read8(addr + 1) << 8);
        return this.dryRun16(W);
      }
      const W = b0 | (this.bus.read8(addr + 1) << 8) | (this.bus.read8(addr + 2) << 16);
      return this.dryRun24(W);
    } catch (e) {
      return '(unreadable)';
    }
  }

  _scratchCpu() {
    if (!this._scratch) {
      const noWrite = {
        read8: (a) => this.bus.read8(a),
        read16: (a) => this.bus.read16(a),
        read32: (a) => this.bus.read32(a),
        write8: () => {}, write16: () => {}, write32: () => {},
      };
      this._scratch = new XtensaCPU(noWrite);
      this._scratch.regs = new Uint32Array(64);
      this._scratch.sregs = new Uint32Array(256);
    }
    const c = this._scratch;
    c.regs.set(this.regs);
    c.sregs.set(this.sregs);
    c.wb = this.wb;
    c.ws = this.ws;
    c.pc = 0x1000;
    c.halted = false;
    return c;
  }

  dryRun24(W) {
    const c = this._scratchCpu();
    try { c.exec24(W, 0x1000); } catch (e) { /* ignore */ }
    return c.lastInsn;
  }

  dryRun16(W) {
    const c = this._scratchCpu();
    try { c.exec16(W, 0x1000); } catch (e) { /* ignore */ }
    return c.lastInsn;
  }
}

// Xtensa B4CONST / B4CONSTU tables (branch immediate encodings).
export const B4CONST = [-1, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256];
export const B4CONSTU = [32768, 65536, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256];
