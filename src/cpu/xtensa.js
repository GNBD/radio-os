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
export const PS_OWB_SHIFT = 8;
export const PS_OWB = 0x00000f00;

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
    // Physical register file: 16 windows x 4 registers, exactly the silicon
    // ring.  WINDOWBASE selects the window (0..15, in units of 4 registers) and
    // a[i] is AR[(WINDOWBASE*4 + i) mod 64].  Rotations (ROTW, the HAL window
    // spill) depend on the modulo wraparound to see the same physical registers
    // again; a growing array silently broke every `rotw` sequence.
    this.regs = new Uint32Array(64);
    this.pc = 0;
    this.wb = 0; // WINDOWBASE, in units of 4 physical registers (0..15)
    this.ws = 1; // WINDOWSTART, one bit per 4-register window
    this.blkMask = 0; // bit k: register block k of this window is another live window
    this.freeWindows = 3; // consecutive free windows after the current one (0..3)
    this.sregs = new Uint32Array(256);
    this.userRegs = new Uint32Array(256); // RUR/WUR user registers (THREADPTR, FCR…)
    // Floating-point option (Xtensa single precision): h[0..15] are the FP
    // registers as raw bits; the Float32Array aliases the same buffer so WFR /
    // RFR move bits and the arithmetic reads/writes IEEE singles.
    this.fregs = new Uint32Array(16);
    this.fbits = new Float32Array(this.fregs.buffer);
    this.bregs = new Uint32Array(16); // BOOLEAN registers used by BF/BT
    this.sregs[SREG.PS] = 0;
    this.sregs[SREG.SAR] = 0;
    this.sregs[SREG.LBEG] = 0;
    this.sregs[SREG.LEND] = 0;
    this.sregs[SREG.LCOUNT] = 0;
    this.sregs[SREG.PRID] = 0; // ESP32-S3 PRID
    this.cycles = 0;
    this.insns = 0;
    this.ccountBase = 0x1000; // free-running cycle counter origin
    this.halted = false;
    this.haltReason = '';
    this.lastInsn = '';
    this.lastPc = 0;
    this.trace = opts.trace ? [] : null;
    this.onMemFault = null;
    this.extraSregs = new Map();
    this.wbStack = []; // call increments of the live windowed frames
    this.spillStack = []; // windows saved when the 16-entry file wraps
    this.maxTrace = opts.maxTrace || 4096;
  }

  /** AR registers are a 64-entry ring; a growing array is not equivalent. */
  _ensureRegs(base) { /* the file is fixed at 64 registers */ }

  reset(entry = 0) {
    this.regs.fill(0);
    this.pc = entry >>> 0; this.wbStack = []; this.spillStack = [];
    this.wb = 0;
    this.ws = 0x0001;
    this.blkMask = 0;
    this.freeWindows = 3;
    this.sregs.fill(0);
    this.sregs[SREG.PS] = 0;
    this.sregs[SREG.PRID] = 0;
    this.fregs.fill(0);
    this.bregs.fill(0);
    this.userRegs.fill(0);
    this.cycles = 0;
    this.insns = 0;
    this.halted = false;
    this.haltReason = '';
    this.lastInsn = '';
    this.extraSregs.clear();
  }

  /**
   * Recompute the window-view caches: which register blocks of the current
   * window are another live window's base area (`blkMask`), and how many free
   * windows follow the current one (`freeWindows`, 0..3).
   */
  _updateBlkMask() {
    const ws = this.ws & 0xffff;
    const m = ((ws >>> this.wb) | (ws << (16 - this.wb))) & 0xffff;
    this.blkMask = m & ~1;
    this.freeWindows = this._freeRunAfter((this.wb + 1) & 15, 3);
  }

  /**
   * Windowed register access.  Register aN (N >= 4) lives in block N/4 of the
   * current window, which is the base area (a0..a3) of window WB+N/4 -- and, by
   * the same aliasing, the a(N-4), a(N-8), a(N-12) of the windows in between.
   * Any live window in that range therefore owns part of the register: the
   * hardware spills the nearest one (WindowOverflow) *before* the instruction
   * runs and re-executes it after RFWO.  The test is the free-window run, not
   * just the bit of the accessed block: with window WB+2 live and WB+3 free, an
   * access to a12 still lands on the live frame's a4..a7 (QEMU's window_check
   * uses the same `r/4 > free` rule).  A plain "grows forever" register file
   * hides this and lets one frame destroy another frame's registers.
   */
  _accessBlocked(i) {
    return (i >> 2) > this.freeWindows &&
      (this.sregs[SREG.PS] & (PS_WOE | PS_EXCM)) === PS_WOE;
  }

  ar(i) {
    if (this._accessBlocked(i)) throw this._winAccess(i >> 2);
    return this.regs[(this.wb * 4 + i) & 63];
  }

  setAr(i, v) {
    if (this._accessBlocked(i)) throw this._winAccess(i >> 2);
    this.regs[(this.wb * 4 + i) & 63] = v >>> 0;
  }

  _winAccess(block) {
    const e = new Error('window access');
    e.windowBlock = block;
    return e;
  }

  /** register read for the emulator itself (UI, exception setup), no window check */
  peek(i) { return this.regs[(this.wb * 4 + i) & 63]; }

  /** physical index of windowed register i in the current window */
  phys(i) {
    return (this.wb * 4 + i) & 63;
  }

  /** the 16 registers of the current window (UI / snapshots) */
  windowRegs() {
    const out = new Array(16);
    for (let i = 0; i < 16; i++) out[i] = this.regs[(this.wb * 4 + i) & 63] >>> 0;
    return out;
  }

  /** Rotate the window forward by inc 4-register blocks (as ENTRY would). */
  windowEnter(inc) {
    if (!inc) return;
    this.wb = (this.wb + inc) & 15;
    this.ws = (this.ws | (1 << this.wb)) & 0xffff;
    this._updateBlkMask();
  }

  /** Rotate the window back by inc blocks (as RETW would). */
  windowLeave(inc) {
    if (!inc) return;
    this.ws = (this.ws & ~(1 << this.wb)) & 0xffff;
    this.wb = (this.wb - inc) & 15;
    this.ws = (this.ws | (1 << this.wb)) & 0xffff;
    this._updateBlkMask();
  }

  getSreg(n) {
    if (n === SREG.CCOUNT) return (this.ccountBase + this.cycles) >>> 0;
    if (n === SREG.WINDOWSTART) return this.ws >>> 0;
    if (n === SREG.WINDOWBASE) return this.wb >>> 0;
    if (n === SREG.INTERRUPT) return (this.bus.interruptPending ? this.bus.interruptPending(this) : 0) >>> 0;
    if (n < 256) return this.sregs[n] >>> 0;
    return this.extraSregs.get(n) >>> 0;
  }

  setSreg(n, v) {
    v = v >>> 0;
    if (n === SREG.INTCLEAR) {
      if (this.bus.clearInterrupts) this.bus.clearInterrupts(v, this);
      return;
    }
    if (n === SREG.WINDOWSTART) {
      // WINDOWSTART is the live-window bitmap the register model keeps in
      // `ws`; newlib's longjmp() writes it directly to invalidate every window
      // but its own, and the following RETW must then take the underflow path
      // (which reloads the caller's a0..a3 from the stack).
      this.sregs[n] = v & 0xffff;
      this.ws = v & 0xffff;
      this._updateBlkMask();
      return;
    }
    if (n === SREG.WINDOWBASE) {
      this.sregs[n] = v & 0xf;
      this.wb = v & 0xf;
      this._updateBlkMask();
      return;
    }
    if (n < 256) this.sregs[n] = v;
    else this.extraSregs.set(n, v);
  }

  /**
   * WSR.PS, with the ISA rule that the interrupt level can only be *raised*:
   * a lower PS.INTLEVEL is ignored and the level falls only through RFE/RFI.
   * Without it an interrupt can be taken in the window between the `wsr.ps`
   * and `rfe` that end an ISR while the frame already belongs to the incoming
   * task; the entry then re-saves PS over that frame with INTLEVEL=1 and
   * CALLINC=0, and the task's first ENTRY rotates by zero blocks, so a2
   * arrives as 0 instead of its argument (ipc1 started as cpuid 0 and tripped
   * `assert(cpuid == xPortGetCoreID())` in esp_ipc.c:56).
   */
  writePs(v) {
    v >>>= 0;
    const cur = this.sregs[SREG.PS] & PS_INTLEVEL;
    this.sregs[SREG.PS] = ((v & ~PS_INTLEVEL) | Math.max(v & PS_INTLEVEL, cur)) >>> 0;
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
    if (this.bus.checkInterrupts) {
      const taken = this.bus.checkInterrupts(this);
      if (taken) return taken;
    }
    const pc = this.pc;
    this.lastPc = pc;
    this.branchTaken = false;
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
      if (e && e.windowBlock !== undefined) {
        // A register access reached a block owned by a live window: spill it
        // first and re-execute this instruction after RFWO (the hardware raises
        // WindowOverflow on the instruction itself, not only on ENTRY).
        this.pc = pc;
        const n = this._nextLiveDistance();
        this._windowOverflow(pc, n);
        return { pc, text: `window overflow (a${e.windowBlock * 4})`, len: 0 };
      }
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
    // Zero-overhead loop back-edge (Xtensa ISA, "Loopback semantics"): the
    // hardware substitutes LBEG for a *fall-through* next PC equal to LEND while
    // LCOUNT != 0, decrementing LCOUNT on the way.  Two consequences the loop
    // code depends on: the instruction at LEND runs only once (it is the code
    // after the loop, which gcc labels as the end of the LOOP), and a taken
    // branch *to* LEND leaves the loop instead of re-entering it — including a
    // branch whose target is the very next address.
    if (this.pc === this.sregs[SREG.LEND] && !this.branchTaken &&
        this.sregs[SREG.LCOUNT] !== 0) {
      this.sregs[SREG.LCOUNT] = (this.sregs[SREG.LCOUNT] - 1) >>> 0;
      this.pc = this.sregs[SREG.LBEG] >>> 0;
    }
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
    // CALLn: the return address goes into a(inc*4) of the caller's window with
    // the window increment in the two top bits; that is where RETW reads it
    // from (PS.CALLINC is only valid until the callee's ENTRY), so nested
    // windowed calls depend on it.  The window itself rotates in ENTRY.
    const incN = inc; // 0..3
    // CALL0 has no window increment: it stores the plain return address and,
    // per the ISA ("CALL0 does not communicate a window increment"; QEMU's
    // translate_call0 likewise never touches PS), it leaves PS.CALLINC alone.
    // Clearing it here broke the windowed ABI's first frame: ESP-IDF's
    // UserExceptionVector runs `call0 _xt_user_exc`, so a level-1 interrupt
    // taken just before a task's first `entry` (PS.CALLINC=1 from the frame)
    // saved PS=0x40021 into the frame, and the resumed `entry a1, 48` rotated
    // by zero blocks: ipc_task read its argument as 0 and tripped
    // `assert(cpuid == xPortGetCoreID())`.
    this.setAr(incN * 4, incN ? (((incN << 30) | (retAddr & 0x3fffffff))) >>> 0 : (retAddr >>> 0));
    if (incN) this.sregs[SREG.PS] = (this.sregs[SREG.PS] & ~PS_CALLINC) | (incN << PS_CALLINC_SHIFT);
    this.pc = target >>> 0;
  }

  /** Next live window ahead of the current one (1..16), used by ENTRY. */
  _nextLiveDistance() {
    const ws = this.ws & 0xffff;
    for (let d = 1; d <= 16; d++) {
      if (ws & (1 << ((this.wb + d) & 15))) return d;
    }
    return 16;
  }

  /** Number of consecutive windows after @p from that are not live (0..3). */
  _freeRunAfter(from, max) {
    for (let d = 0; d < max; d++) {
      if (this.ws & (1 << ((from + d) & 15))) return d;
    }
    return max;
  }

  /**
   * WindowOverflow at ENTRY: the window that the rotation would land on is
   * still live.  The core rotates by the distance to it, records the old base
   * in PS.OWB, sets EXCM and EPC1 (the ENTRY itself), and vectors to the
   * 4/8/12-register spill handler, which writes the window out and returns via
   * RFWO.  Sizes follow the ISA: how many free windows sit between the target
   * and the next live one, i.e. 4, 8 or 12 registers to spill.
   */
  _windowOverflow(pc, n) {
    const oldWb = this.wb;
    const m = (this.wb + n) & 15;
    // Vector choice per the ISA: WindowStart[m+1] -> Over4, [m+2] -> Over8, else Over12.
    const next = this._freeRunAfter((m + 1) & 15, 2);
    this.wb = m;
    this.sregs[SREG.PS] = ((this.sregs[SREG.PS] & ~PS_OWB) | (oldWb << PS_OWB_SHIFT) | PS_EXCM) >>> 0;
    this.setSreg(SREG.EPC1, pc);
    this.pc = (this.sregs[SREG.VECBASE] + (next === 0 ? 0x000 : next === 1 ? 0x080 : 0x100)) >>> 0;
    this._updateBlkMask();
  }

  /** WindowUnderflow at RETW: the caller's window was spilled to memory. */
  _windowUnderflow(pc, n) {
    const oldWb = this.wb;
    this.wb = (this.wb - n) & 15;
    this.sregs[SREG.PS] = ((this.sregs[SREG.PS] & ~PS_OWB) | (oldWb << PS_OWB_SHIFT) | PS_EXCM) >>> 0;
    this.setSreg(SREG.EPC1, pc);
    // 0x040 Under4, 0x0C0 Under8, 0x140 Under12 (0x080/0x100 are the overflow ones)
    const off = n === 1 ? 0x040 : n === 2 ? 0x0c0 : 0x140;
    this.pc = (this.sregs[SREG.VECBASE] + off) >>> 0;
    this._updateBlkMask();
  }

  /** RETW: undo the call's window increment taken from a0[31:30]. */
  retw(pc) {
    const a0 = this.ar(0);
    const n = (a0 >>> 30) & 3;
    if (n === 0) {
      // RETW with a0[31:30]==0 is illegal; keep the old PS.CALLINC behaviour
      // only as a fallback so a malformed image is reported, not navigated.
      this.illegal(a0, pc);
      return;
    }
    const target = (this.wb - n) & 15;
    if (!(this.ws & (1 << target))) {
      this._windowUnderflow(pc, n);
      return;
    }
    this.ws = (this.ws & ~(1 << this.wb)) & 0xffff;
    this.wb = target;
    this.ws = (this.ws | (1 << target)) & 0xffff;
    // The top two bits of the PC come from the RETW itself, not from a0.
    this.pc = (((pc & 0xc0000000) | (a0 & 0x3fffffff))) >>> 0;
    this.branchTaken = true;
    this.sregs[SREG.PS] = (this.sregs[SREG.PS] & ~PS_CALLINC) | (n << PS_CALLINC_SHIFT);
    this._updateBlkMask();
  }

  entry(s, frame, pc) {
    const inc = this.callinc;
    const need = Math.max(inc, (s >> 2));
    const dist = this._nextLiveDistance();
    if (dist <= need) {
      this._windowOverflow(pc, dist);
      return;
    }
    const callerSp = this.peek(s & 0xf);
    const newWb = (this.wb + inc) & 15;
    this.regs[newWb * 4 + (s & 3)] = (callerSp - frame) >>> 0;
    this.wb = newWb;
    this.ws = (this.ws | (1 << newWb)) & 0xffff;
    this._updateBlkMask();
  }

  /**
   * Interrupt dispatch, as the Xtensa core does it:
   *   level 1  -> EPC1 = PC, PS.INTLEVEL = 1, PS.EXCM = 0, EXCCAUSE = 4,
   *               PC = VECBASE + (PS.UM ? 0x340 UserExceptionVector
   *                                        : 0x300 KernelExceptionVector)
   *   level >1 -> EPC[n]/EPS[n+1] = PC/PS, PS.INTLEVEL = n, PS.EXCM = 1,
   *               PC = VECBASE + 0x140 + n*0x40 (relocated by VECBASE)
   * PS.UM is left as it was: ESP-IDF's FreeRTOS runs its tasks in user mode
   * (PS.UM=1) and relies on level-1 interrupts arriving at the user vector,
   * where _xt_user_exc checks EXCCAUSE==4 and jumps to _xt_lowint1.  A level-1
   * interrupt taken in kernel mode (PS.UM=0) goes to the kernel vector, which
   * IDF fills with a `break 1,0` panic — that is real hardware behaviour and
   * is reported honestly rather than papered over.
   */
  takeInterrupt(level, number) {
    if (level === 1) {
      this.setSreg(SREG.EPC1, this.pc);
      this.sregs[SREG.EPS2] = this.sregs[SREG.PS] >>> 0;
      this.setSreg(SREG.EXCCAUSE, 4); // Level1Interrupt
      let ps = this.sregs[SREG.PS] >>> 0;
      ps = (ps & ~PS_INTLEVEL & ~PS_EXCM) | 1;
      this.sregs[SREG.PS] = ps;
      const user = (ps & PS_UM) !== 0;
      this.pc = (this.sregs[SREG.VECBASE] + (user ? 0x340 : 0x300)) >>> 0;
    } else {
      this.setSreg(SREG.EPC1 + (level - 1), this.pc);
      if (level >= 2) this.sregs[SREG.EPS2 + (level - 2)] = this.sregs[SREG.PS] >>> 0;
      let ps = this.sregs[SREG.PS] >>> 0;
      ps = (ps & ~PS_INTLEVEL & ~PS_EXCM) | (level & PS_INTLEVEL) | PS_EXCM;
      this.sregs[SREG.PS] = ps;
      const vecOff = 0x140 + level * 0x40;
      this.pc = (this.sregs[SREG.VECBASE] + vecOff) >>> 0;
    }
    this.cycles += 4;
  }

  /**
   * RFE: return from a level-1 exception/interrupt.  It only clears PS.EXCM and
   * jumps to EPC1 — PS itself is restored by software (`wsr.ps`) beforehand,
   * so RFE must not overwrite it from EPS2 or the task's PS.UM=1 would be lost
   * on the very first context restore (that was the stage-7 "kernel vector"
   * break, not a vector-table problem).
   */
  returnFromException() {
    // RFE drops the exception and returns to interrupt level 0; that (with
    // RFI) is the only way PS.INTLEVEL is allowed to fall, which is why the
    // `wsr.ps` before it may carry a level-1 PS captured by the handler.
    this.pc = this.getSreg(SREG.EPC1) >>> 0;
    this.sregs[SREG.PS] = (this.sregs[SREG.PS] & ~PS_EXCM & ~PS_INTLEVEL) >>> 0;
  }

  /** RFI n: return from a higher-level interrupt, restoring PS from EPS[n+1]. */
  exceptionReturn(level) {
    const lv = level > 0 ? level : Math.max(1, this.sregs[SREG.PS] & PS_INTLEVEL);
    if (lv <= 1) { this.returnFromException(); return; }
    this.pc = this.getSreg(SREG.EPC1 + (lv - 1)) >>> 0;
    this.sregs[SREG.PS] = this.getSreg(SREG.EPS2 + (lv - 2)) >>> 0;
  }

  /** RFWO / RFWU: restore the pre-rotation base, resume the faulting ENTRY/RETW. */
  windowReturn(overflow) {
    if (overflow) this.ws = (this.ws & ~(1 << (this.wb & 15))) & 0xffff;
    else this.ws = (this.ws | (1 << (this.wb & 15))) & 0xffff;
    this.wb = (this.sregs[SREG.PS] >> PS_OWB_SHIFT) & 0xf;
    this.sregs[SREG.PS] = (this.sregs[SREG.PS] & ~PS_EXCM) >>> 0;
    this.pc = this.sregs[SREG.EPC1] >>> 0;
    this._updateBlkMask();
  }

  // ---- floating point (Xtensa FP option, single precision) ------------
  fr(i) { return this.fbits[i & 15]; }
  frBits(i) { return this.fregs[i & 15]; }
  setFrBits(i, v) { this.fregs[i & 15] = v >>> 0; }
  setFf(i, v) { this.fbits[i & 15] = Math.fround(v); }

  /** FCR rounding mode: 0 nearest-even, 1 toward zero, 2 -inf, 3 +inf. */
  fpRound(x) {
    const mode = this.userRegs[232] & 3; // FCR.RM
    switch (mode) {
      case 1: return Math.trunc(x);
      case 2: return Math.floor(x);
      case 3: return Math.ceil(x);
      default: {
        // round half to even, the hardware default
        const r = Math.round(x);
        if (Math.abs(x - Math.trunc(x)) === 0.5 && r % 2 !== 0) return r - Math.sign(x);
        return r;
      }
    }
  }

  /**
   * FP instructions.  All of them live in the RRR format (op0=0):
   *   op1=0xA  arithmetic/convert          op1=0xB  compare / conditional move
   * Field use was checked with the Xtensa assembler (see tests/stage17.mjs):
   *   ADD/SUB/MUL/MADD/MSUB.S  r=dst f, s=f, t=f
   *   MOV/ABS/NEG.S, WFR, RFR r=dst, s=src, t=sub-opcode
   *   FLOAT/UFLOAT.S           r=dst f, s=src a, t=fraction bits
   *   TRUNC/ROUND/FLOOR/CEIL   r=dst a, s=src f, t=fraction bits
   */
  execFP(W, pc, f) {
    const { t, s, r, op1, op2 } = f;
    if (op1 === 0xb) {
      switch (op2) {
        case 0x2: case 0x4: case 0x6: case 0x1: { // OEQ / OLT / OLE / UN .S
          const a = this.frBits(s), b = this.frBits(t);
          const x = new Float32Array(new Uint32Array([a]).buffer)[0];
          const y = new Float32Array(new Uint32Array([b]).buffer)[0];
          let v;
          if (op2 === 0x2) v = x === y;
          else if (op2 === 0x4) v = x < y;
          else if (op2 === 0x6) v = x <= y;
          else v = Number.isNaN(x) || Number.isNaN(y);
          this.bregs[r & 15] = v ? 1 : 0;
          this.lastInsn = `${op2 === 2 ? 'oeq.s' : op2 === 4 ? 'olt.s' : op2 === 6 ? 'ole.s' : 'un.s'} b${r}, f${s}, f${t}`;
          return 1;
        }
        case 0x8: case 0x9: case 0xa: case 0xb: { // MOVEQZ/MOVNEZ/MOVLTZ/MOVGEZ .S
          const v = this.ar(t) | 0;
          const take = op2 === 8 ? v === 0 : op2 === 9 ? v !== 0 : op2 === 0xa ? v < 0 : v >= 0;
          if (take) this.fregs[r & 15] = this.fregs[s & 15];
          this.lastInsn = `mov${op2 === 8 ? 'eqz' : op2 === 9 ? 'nez' : op2 === 0xa ? 'ltz' : 'gez'}.s f${r}, f${s}, a${t}`;
          return 1;
        }
        case 0xc: case 0xd: { // MOVF / MOVT .S
          const b = this.bregs[t & 15];
          if (op2 === 0xc ? b === 0 : b !== 0) this.fregs[r & 15] = this.fregs[s & 15];
          this.lastInsn = `${op2 === 0xc ? 'movf' : 'movt'}.s f${r}, f${s}, b${t}`;
          return 1;
        }
        default: return this.illegal(W, pc);
      }
    }
    switch (op2) {
      case 0x0: this.setFf(r, this.fr(s) + this.fr(t)); this.lastInsn = `add.s f${r}, f${s}, f${t}`; return 1;
      case 0x1: this.setFf(r, this.fr(s) - this.fr(t)); this.lastInsn = `sub.s f${r}, f${s}, f${t}`; return 3;
      case 0x2: this.setFf(r, this.fr(s) * this.fr(t)); this.lastInsn = `mul.s f${r}, f${s}, f${t}`; return 2;
      case 0x4: this.setFf(r, Math.fround(Math.fround(this.fr(s) * this.fr(t)) + this.fr(r))); this.lastInsn = `madd.s f${r}, f${s}, f${t}`; return 4;
      case 0x5: this.setFf(r, Math.fround(Math.fround(this.fr(s) * this.fr(t)) - this.fr(r))); this.lastInsn = `msub.s f${r}, f${s}, f${t}`; return 4;
      case 0x8: { // ROUND.S a[r] = round(f[s] * 2^t)
        this.setAr(r, this.fpRound(this.fr(s) * Math.pow(2, t)) >>> 0);
        this.lastInsn = `round.s a${r}, f${s}, ${t}`;
        return 1;
      }
      case 0x9: { // TRUNC.S
        this.setAr(r, Math.trunc(this.fr(s) * Math.pow(2, t)) >>> 0);
        this.lastInsn = `trunc.s a${r}, f${s}, ${t}`;
        return 1;
      }
      case 0xa: { // FLOOR.S
        this.setAr(r, Math.floor(this.fr(s) * Math.pow(2, t)) >>> 0);
        this.lastInsn = `floor.s a${r}, f${s}, ${t}`;
        return 1;
      }
      case 0xb: { // CEIL.S
        this.setAr(r, Math.ceil(this.fr(s) * Math.pow(2, t)) >>> 0);
        this.lastInsn = `ceil.s a${r}, f${s}, ${t}`;
        return 1;
      }
      case 0xc: { // FLOAT.S f[r] = (signed a[s]) / 2^t
        this.setFf(r, (this.ar(s) | 0) / Math.pow(2, t));
        this.lastInsn = `float.s f${r}, a${s}, ${t}`;
        return 1;
      }
      case 0xd: { // UFLOAT.S
        this.setFf(r, (this.ar(s) >>> 0) / Math.pow(2, t));
        this.lastInsn = `ufloat.s f${r}, a${s}, ${t}`;
        return 1;
      }
      case 0xe: { // UTRUNC.S
        const x = this.fr(s) * Math.pow(2, t);
        this.setAr(r, (x <= 0 ? 0 : Math.trunc(x)) >>> 0);
        this.lastInsn = `utrunc.s a${r}, f${s}, ${t}`;
        return 1;
      }
      case 0xf: {
        switch (t) {
          case 0x0: this.fregs[r & 15] = this.fregs[s & 15]; this.lastInsn = `mov.s f${r}, f${s}`; return 1;
          case 0x1: this.setFrBits(r, this.frBits(s) & 0x7fffffff); this.lastInsn = `abs.s f${r}, f${s}`; return 1;
          case 0x6: this.setFrBits(r, this.frBits(s) ^ 0x80000000); this.lastInsn = `neg.s f${r}, f${s}`; return 1;
          case 0x4: this.setAr(r, this.fregs[s & 15]); this.lastInsn = `rfr a${r}, f${s}`; return 1;
          case 0x5: this.fregs[r & 15] = this.ar(s); this.lastInsn = `wfr f${r}, a${s}`; return 1;
          default: return this.illegal(W, pc);
        }
      }
      default: return this.illegal(W, pc);
    }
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
          if (taken) { this.pc = (pc + 4 + imm6) >>> 0; this.branchTaken = true; }
          this.lastInsn = `${isBnez ? 'bnez.n' : 'beqz.n'} a${s}, .${imm6 >= 0 ? '+' : ''}${imm6}`;
          return 1;
        }
        // RI7: MOVI.N s, imm7
        // The 7-bit field covers -32..95, not -64..63: values 0x60..0x7F are
        // the negative ones (0x50 is 80, not -48).
        const imm7 = (((W >> 4) & 7) << 4) | ((W >> 12) & 0xf);
        const val = imm7 >= 0x60 ? imm7 - 0x80 : imm7;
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
            this.branchTaken = true;
            this.lastInsn = 'ret.n';
            return 1;
          }
          if (sub === 1) { // RETW.N
            this.lastInsn = 'retw.n';
            this.retw(pc);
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
      case 0x1: { // L32R: literal pool load.
        // The 16-bit field is an unsigned 18-bit displacement measured from
        // the 4-byte aligned PC *backwards* (0 .. 256 KiB): the literal pool
        // always precedes the code that references it.  Verified against the
        // Xtensa assembler/linker (a forward literal is a link error).
        const imm16 = (W >>> 8) & 0xffff;
        const base = ((pc + 3) & ~3) >>> 0;
        let addr = (base + (((imm16 << 2) & 0x3fffc) - 0x40000)) >>> 0;
        // The ISA measures the literal displacement backwards only.  The
        // in-repo sample assembler emits a plain (forward-capable) field, so if
        // the backward address is not backed by memory but the plain one is,
        // follow the plain one (real toolchain output never needs this).
        if (this.bus.isBacked && !this.bus.isBacked(addr)) {
          const plain = (base + (s16(imm16) << 2)) >>> 0;
          if (plain !== addr && this.bus.isBacked(plain)) addr = plain;
        }
        this.setAr(t, this.read32(addr));
        this.lastInsn = `l32r a${t}, 0x${addr.toString(16)}`;
        return 1;
      }
      case 0x2: { // RRI8: loads, stores, immediate ALU
        // The RRI8 load/store offset field is *unsigned* (0..255, scaled by the
        // access size, so up to 1020 bytes); only the ALU immediates ADDI and
        // ADDMI sign-extend it.  GCC relies on the full unsigned range: this
        // firmware reaches struct fields with `s8i a4, a10, 196` and
        // `s32i a6, a10, 0x354` (852), which a sign-extended imm8 sends to the
        // wrong address.  Kept as `off` for loads/stores and `soff` for ADDI.
        const off = imm8;
        const soff = s8(imm8);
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
          case 0x3: { // L32AI (atomic load: discard the line, then load)
            const a = (this.ar(s) + (off << 2)) >>> 0;
            this.setAr(t, this.read32(a));
            this.lastInsn = `l32ai a${t}, a${s}, ${off * 4}`;
            return 1;
          }
          case 0x7: { // S32RI (atomic store)
            const a = (this.ar(s) + (off << 2)) >>> 0;
            this.write32(a, this.ar(t));
            this.lastInsn = `s32ri a${t}, a${s}, ${off * 4}`;
            return 1;
          }
          case 0xe: { // S32C1I: compare-and-swap with SCOMPARE1
            const a = (this.ar(s) + (off << 2)) >>> 0;
            const cmp = this.sregs[SREG.SCOMPARE1] >>> 0;
            const cur = this.read32(a);
            if (cur === cmp) this.write32(a, this.ar(t));
            this.setAr(t, cur);
            this.lastInsn = `s32c1i a${t}, a${s}, ${off * 4}`;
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
          case 0xc: { // ADDI (signed imm8)
            this.setAr(t, (this.ar(s) + soff) >>> 0);
            this.lastInsn = `addi a${t}, a${s}, ${soff}`;
            return 1;
          }
          case 0xd: { // ADDMI (signed imm8, scaled by 256)
            this.setAr(t, (this.ar(s) + (soff << 8)) >>> 0);
            this.lastInsn = `addmi a${t}, a${s}, ${soff * 256}`;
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
      case 0x3: { // LSAI: LSI / SSI -- one FP register at a[s]+offset
        // The displacement is the same 8-bit field as RRI8 (op1 is its low
        // nibble, op2 its high nibble), scaled by 4: `lsi f0, a7, 152`
        // encodes imm8 = 0x26 and `lsi f2, a0, 0x100` imm8 = 0x40.  Reading
        // only {op2[0], op1} capped the range at 124 bytes, so every
        // displacement >= 128 -- e.g. `lsi f0, a7, 152`, which loads
        // TextStyle::size_x from LGFXBase -- read an unrelated field.  That
        // returned 0.0 as the text scale, textWidth() collapsed to 0 and the
        // firmware's right-aligned/centred labels piled up at one x.
        const off = (((op2 << 4) | op1) << 2);
        const addr = (this.ar(s) + off) >>> 0;
        if (r === 0) {
          this.setFrBits(t, this.read32(addr));
          this.lastInsn = `lsi f${t}, a${s}, ${off}`;
          return 2;
        }
        if (r === 4) {
          this.write32(addr, this.frBits(t));
          this.lastInsn = `ssi f${t}, a${s}, ${off}`;
          return 2;
        }
        return this.illegal(W, pc);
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
          if (take) { this.pc = target; this.branchTaken = true; }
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
        if (take) { this.pc = target; this.branchTaken = true; }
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
    // ---- floating point (op1=0xA arithmetic, op1=0xB compare/move) ----
    if (op1 === 0xa || op1 === 0xb) return this.execFP(W, pc, f);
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
          this.branchTaken = true;
          this.lastInsn = 'ret';
          return 2;
        }
        if (m === 2 && n === 1) { // RETW
          this.lastInsn = 'retw';
          this.retw(pc);
          return 2;
        }
        if (m === 2 && n === 2) { // JX
          this.pc = sv;
          this.branchTaken = true;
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
      // ---- exception returns / window returns / break / simcall ----
      // All the returns share r=3 and select the operation in s:
      //   rfe=0x3000, rfi n=0x3100|n<<4, rfwo=0x3400, rfwu=0x3500;
      //   break n,m=0x4000|n<<8|m<<4, simcall=0x5100  (checked with the
      //   Xtensa assembler, not guessed from the field names).
      if (r === 3) {
        if (s === 0 && t === 0) { this.lastInsn = 'rfe'; this.returnFromException(); return 1; }
        if (s === 4 && t === 0) { this.lastInsn = 'rfwo'; this.windowReturn(true); return 1; }
        if (s === 5 && t === 0) { this.lastInsn = 'rfwu'; this.windowReturn(false); return 1; }
        if (s === 1) { this.lastInsn = `rfi ${t}`; this.exceptionReturn(t); return 1; }
        return this.illegal(W, pc);
      }
      if (r === 4) {
        this.lastInsn = `break ${s}, ${t}`;
        throw new CpuTrap('halt', `break ${s},${t} @0x${pc.toString(16)}`, { pc, insn: W });
      }
      if (r === 5) {
        if (s === 1 && t === 0) {
          this.lastInsn = 'simcall';
          throw new CpuTrap('unsupported', `simcall @0x${pc.toString(16)}`, { pc, insn: W });
        }
        return this.illegal(W, pc);
      }

      if (r === 1 && op1 === 0 && op2 === 0) { // MOVSP t, s
        // MOVSP moves the stack pointer of the current window and, because the
        // 16 bytes just below the stack pointer are the *spill area* that the
        // window vectors use for this frame's a0..a3, it carries that spill
        // area down with it when the pointer moves lower (alloca() / a
        // realigned frame).  Moving only the register left the caller's saved
        // a0..a3 behind: after an interrupt spilled the caller's window, the
        // refill read the vacated 16 bytes and a RETW there returned through
        // a0 = 1 (stage 18).
        const oldSp = this.ar(t) >>> 0;
        const newSp = this.ar(s) >>> 0;
        if (newSp < oldSp) {
          const spill = [0, 1, 2, 3].map((i) => this.read32((oldSp - 16 + i * 4) >>> 0));
          for (let i = 0; i < 4; i++) this.write32((newSp - 16 + i * 4) >>> 0, spill[i]);
        }
        this.setAr(t, newSp);
        this.lastInsn = `movsp a${t}, a${s}`;
        return 1;
      }
      if (r === 7 && op1 === 0 && op2 === 0) { // WAITI imm4 (bits 11:8)
        // Set PS.INTLEVEL and wait for an interrupt.  The core stops retiring
        // instructions until an enabled interrupt at/above the new level is
        // pending; FreeRTOS's idle task is exactly `entry; waiti 0; retw.n`
        // (IDF's esp_cpu_wait_for_intr).  The bus advances virtual time here so
        // the CCOMPARE0 tick can come and wake the core; without it the emulator
        // stopped with "ILLEGAL 0x007000" the moment the app went idle — which
        // stage 14 misread as a corrupted display_init function pointer.
        const level = s & 0xf;
        this.sregs[SREG.PS] = ((this.sregs[SREG.PS] & ~PS_INTLEVEL) | level) >>> 0;
        this.lastInsn = `waiti ${level}`;
        if (this.bus.waitForInterrupt) this.bus.waitForInterrupt(this, level);
        return 1;
      }
      if (r === 6 && op1 === 0 && op2 === 0) { // RSIL t, level
        // The register write comes first: writing a register that lives in a
        // block owned by a live window raises WindowOverflow before the
        // instruction takes effect, and the core restarts it after RFWO.  If
        // PS.INTLEVEL were updated first, that side effect would survive the
        // restart — the spilled-and-reloaded rsil then saved the already
        // raised level as its "old PS", pinning INTLEVEL at 3 for the rest of
        // the task and making every later printf look like an ISR call.
        const old = this.sregs[SREG.PS] >>> 0;
        this.setAr(t, old);
        this.sregs[SREG.PS] = (old & ~PS_INTLEVEL) | (s & PS_INTLEVEL);
        this.lastInsn = `rsil a${t}, ${s}`;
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
      if (sr === SREG.PS) this.writePs(this.ar(t));
      else this.setSreg(sr, this.ar(t)); // WSR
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

    // ---- L32E / S32E: single-register load/store for window handlers (op1 = 9) ----
    if (op1 === 9 && (op2 === 0 || op2 === 4)) {
      // The offset is (r - 16) * 4, i.e. -64..-4 from a[s].  These instructions
      // move exactly ONE register (AR[t]); the XTOS spill/refill vectors issue
      // four of them, one per register.  Transferring four registers here made
      // every `s32e a1, …` clobber a2..a4 and every refill load garbage.
      const off = ((r | 0) - 16) * 4;
      const base = (this.ar(s) + off) >>> 0;
      if (op2 === 4) {
        const v = this.ar(t & 0xf);
        this.write32(base, v);
        this.lastInsn = `s32e a${t & 0xf}, a${s}, ${off}`;
      } else {
        const v = this.read32(base);
        this.setAr(t & 0xf, v);
        this.lastInsn = `l32e a${t & 0xf}, a${s}, ${off}`;
      }
      return 2;
    }

    // ---- TLB / protection ops (op2 = 5): the S3 MMU is table driven here,
    // so the TLB instructions are acknowledged as no-ops.
    if (op1 === 0 && op2 === 5) {
      const names = {
        1: 'hwwitlba', 3: 'ritlb0', 5: 'pitlb', 6: 'witlb', 7: 'ritlb1',
        9: 'hwwdtlba', 0xb: 'rdtlb0', 0xd: 'pdtlb', 0xe: 'wdtlb', 0xf: 'rdtlb1',
      };
      const n = names[r];
      if (!n) return this.illegal(W, pc);
      if (r === 3 || r === 7 || r === 0xb || r === 0xf) this.setAr(t, 0); // readable entries
      this.lastInsn = `${n} a${t}, a${s}`;
      return 1;
    }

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
        // SUBX2/4/8 shift the *S* operand and subtract *T* (Cadence ISA
        // summary: AR[r] ← (AR[s]<<n) − AR[t]; LLVM's SUBX patterns agree).
        // The operands were swapped here, which turned GCC's `x*7` idiom
        // `subx8 a,a,a` into -7x: esp_random()'s 254*7-cycle entropy window
        // became 0xFFFFF90E cycles and the boot sat in that loop for good.
        case 0xd: this.setAr(r, ((sv << 1) - tv) >>> 0); this.lastInsn = `subx2 a${r}, a${s}, a${t}`; return 1;
        case 0xe: this.setAr(r, ((sv << 2) - tv) >>> 0); this.lastInsn = `subx4 a${r}, a${s}, a${t}`; return 1;
        case 0xf: this.setAr(r, ((sv << 3) - tv) >>> 0); this.lastInsn = `subx8 a${r}, a${s}, a${t}`; return 1;
        case 4: { // SSL / SSR / SSA8L / SSAI
          // SAR is a 6-bit register whose value is *not* the shift amount the
          // programmer wrote: SSL stores 32 - s (so SLL can shift left by
          // 32 - SAR) and SSR stores s itself (SRL shifts right by SAR).  The
          // firmware's TLSF size mapping relies on this: `ssl n; sll` and
          // `ssr n; srl` must give exactly v << n / v >> n, and SRC reads SAR
          // as a 0..63 funnel amount.
          if (r === 1) { this.sregs[SREG.SAR] = (32 - (sv & 31)) & 63; this.lastInsn = `ssl a${s}`; return 1; }
          if (r === 0) { this.sregs[SREG.SAR] = sv & 63; this.lastInsn = `ssr a${s}`; return 1; }
          if (r === 2) { this.sregs[SREG.SAR] = (sv & 3) << 3; this.lastInsn = `ssa8l a${s}`; return 1; }
          if (r === 3) {
            // SSA8B: same byte select, counted from the other end so SLL/SRL
            // pick the byte big-endian style (LovyanGFX's 8-bit colour packing
            // uses the pair: ssa8l/ssa8b + srl/sll + extui).
            this.sregs[SREG.SAR] = (32 - ((sv & 3) << 3)) & 63;
            this.lastInsn = `ssa8b a${s}`;
            return 1;
          }
          if (r === 4) {
            // SSAI imm8: the immediate is encoded in the instruction (low
            // nibble in s, high nibble in t), not in the register values.
            const imm = ((s & 0xf) | ((t & 0xf) << 4)) & 0xff;
            this.sregs[SREG.SAR] = imm & 31;
            this.lastInsn = `ssai ${imm}`;
            return 1;
          }
          if (r === 8) { // ROTW imm4
            const imm = (t << 28) >> 28;
            this.wb = (this.wb + imm) & 15;
            this._updateBlkMask();
            this.lastInsn = `rotw ${imm}`;
            return 1;
          }
          if (r === 0xE || r === 0xF) { // NSA / NSAU
            const v = sv >>> 0;
            let n;
            if (r === 0xF) { // NSAU: leading zero bits
              n = v === 0 ? 32 : Math.clz32(v);
              this.setAr(t, n);
              this.lastInsn = `nsau a${t}, a${s}`;
            } else { // NSA: leading sign bits minus one
              if (v === 0 || v === 0xffffffff) n = 31;
              else {
                const sign = v >>> 31;
                n = 0;
                for (let b = 30; b >= 0; b--) {
                  if (((v >>> b) & 1) === sign) n++; else break;
                }
              }
              this.setAr(t, n & 31);
              this.lastInsn = `nsa a${t}, a${s}`;
            }
            return 1;
          }
          if (r === 6) { // RER aT, aS: read external register (profiling/OCD)
            // There is no trace port or performance-monitor hardware model, so
            // every external register reads as 0.
            this.setAr(t, this.externalReg ? (this.externalReg(sv) >>> 0) : 0);
            this.lastInsn = `rer a${t}, a${s}`;
            return 1;
          }
          if (r === 7) { // WER aT, aS: write external register
            if (this.externalRegWrite) this.externalRegWrite(tv, sv);
            this.lastInsn = `wer a${t}, a${s}`;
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
      const sar = this.sregs[SREG.SAR] & 63; // 6-bit hardware shift register
      const sa4 = ((op2 & 1) << 4);
      switch (op2) {
        case 0x0:
        case 0x1: { // SLLI r, s, sa — the shift amount is stored as (32 - sa) in
          // the 5-bit field {op2[0], t} (op1=1, op2=0/1).
          const sa = (32 - (((op2 & 1) << 4) | t)) & 31;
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
        case 0x5: { // SRLI r, t, sa (sa bit 4 lives in op2[0])
          const sa = s | ((op2 & 1) << 4);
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
        // SLL shifts left by 32 - SAR (SAR holds 32 - s after SSL); SAR >= 32
        // means "no shift" (SSL 0 stores 32).
        case 0xa: this.setAr(r, sar >= 32 ? sv : (sv << (32 - sar)) >>> 0); this.lastInsn = `sll a${r}, a${s}`; return 1;
        case 0xb: this.setAr(r, sar >= 32 ? (tv | 0) >> 31 : (tv | 0) >> sar); this.lastInsn = `sra a${r}, a${t}`; return 1;
        case 0xc: { // MUL16U: 16x16 -> 32 unsigned
          const x = sv & 0xffff, y = tv & 0xffff;
          this.setAr(r, Math.imul(x, y) >>> 0);
          this.lastInsn = `mul16u a${r}, a${s}, a${t}`;
          return 2;
        }
        case 0xd: { // MUL16S: 16x16 -> 32 signed
          const x = (sv << 16) >> 16, y = (tv << 16) >> 16;
          this.setAr(r, Math.imul(x, y) >>> 0);
          this.lastInsn = `mul16s a${r}, a${s}, a${t}`;
          return 2;
        }
        default:
          return this.illegal(W, pc);
      }
    }

    if (op1 === 2) { // MUL32 / DIV32 (Xtensa multiply & divide options)
      if (op2 === 6 || op2 === 7) { // SALTU (6) / SALT (7): "set if less than"
        // Base Xtensa LX7 has no SLT/SLTU: the compiler uses these two for every
        // signed/unsigned comparison result.  r = (s < t) ? 1 : 0 with the
        // comparison done unsigned for SALTU and signed for SALT.
        const lt = op2 === 6 ? ((sv >>> 0) < (tv >>> 0)) : ((sv | 0) < (tv | 0));
        this.setAr(r, lt ? 1 : 0);
        this.lastInsn = `${op2 === 6 ? 'saltu' : 'salt'} a${r}, a${s}, a${t}`;
        return 1;
      }
      if (op2 === 8) { this.setAr(r, Math.imul(sv | 0, tv | 0) >>> 0); this.lastInsn = `mull a${r}, a${s}, a${t}`; return 2; }
      if (op2 === 0xa) { this.setAr(r, mulUH(sv, tv)); this.lastInsn = `muluh a${r}, a${s}, a${t}`; return 2; }
      if (op2 === 0xb) { this.setAr(r, mulSH(sv, tv)); this.lastInsn = `mulsh a${r}, a${s}, a${t}`; return 2; }
      const a = sv | 0, b = tv | 0;
      switch (op2) {
        case 0xc: this.setAr(r, tv === 0 ? 0xffffffff : Math.floor(sv / tv) >>> 0); this.lastInsn = `quou a${r}, a${s}, a${t}`; return 10;
        case 0xd: {
          if (b === 0) { this.setAr(r, 0xffffffff); break; }
          if (a === -0x80000000 && b === -1) { this.setAr(r, 0x7fffffff); break; }
          this.setAr(r, ((a / b) | 0) >>> 0);
          this.lastInsn = `quos a${r}, a${s}, a${t}`;
          return 10;
        }
        case 0xe: this.setAr(r, tv === 0 ? sv : (sv % tv)); this.lastInsn = `remu a${r}, a${s}, a${t}`; return 10;
        case 0xf: this.setAr(r, (b === 0 ? a : (a % b)) >>> 0); this.lastInsn = `rems a${r}, a${s}, a${t}`; return 10;
      }
    }

    if (op1 === 3) { // conditional moves, MIN/MAX, SEXT
      switch (op2) {
        // SEXT aR, aS, i7 — sign-extend the low bits of aS.  The assembler
        // accepts only the two widths the compiler emits: 7 (byte) encodes as
        // t=0 and 15 (halfword) as t=8; both appear in the firmware's ctype /
        // string code right after an L8UI/L16UI.
        case 2: {
          const width = t === 8 ? 16 : 8;
          this.setAr(r, (((sv << (32 - width)) >> (32 - width))) >>> 0);
          this.lastInsn = `sext a${r}, a${s}, ${width - 1}`;
          return 1;
        }
        case 4: this.setAr(r, ((sv | 0) < (tv | 0) ? sv : tv) >>> 0); this.lastInsn = `min a${r}, a${s}, a${t}`; return 1;
        case 5: this.setAr(r, ((sv | 0) > (tv | 0) ? sv : tv) >>> 0); this.lastInsn = `max a${r}, a${s}, a${t}`; return 1;
        case 6: this.setAr(r, sv < tv ? sv : tv); this.lastInsn = `minu a${r}, a${s}, a${t}`; return 1;
        case 7: this.setAr(r, sv > tv ? sv : tv); this.lastInsn = `maxu a${r}, a${s}, a${t}`; return 1;
        case 8: if (tv === 0) this.setAr(r, sv); this.lastInsn = `moveqz a${r}, a${s}, a${t}`; return 1;
        case 9: if (tv !== 0) this.setAr(r, sv); this.lastInsn = `movnez a${r}, a${s}, a${t}`; return 1;
        case 0xa: if ((tv | 0) < 0) this.setAr(r, sv); this.lastInsn = `movltz a${r}, a${s}, a${t}`; return 1;
        case 0xb: if ((tv | 0) >= 0) this.setAr(r, sv); this.lastInsn = `movgez a${r}, a${s}, a${t}`; return 1;
        // User registers.  RUR/WUR carry the 8-bit user-register number in the
        // instruction fields (WUR: {r,s}, RUR: {s,t}) and move one GR.  FreeRTOS
        // and newlib keep THREADPTR (231) live here, so it has to be storage.
        case 0xe: { // RUR aR, UR
          const ur = ((s << 4) | t) & 0xff;
          this.setAr(r, this.userRegs[ur] >>> 0);
          this.lastInsn = `rur${ur === 0xe7 ? '.threadptr' : ''} a${r}`;
          return 1;
        }
        case 0xf: { // WUR UR, aT
          const ur = ((r << 4) | s) & 0xff;
          this.userRegs[ur] = (tv >>> 0);
          this.lastInsn = `wur${ur === 0xe7 ? '.threadptr' : ''} a${t}`;
          return 1;
        }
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

    // J (n = 0): the whole 18-bit offset lives in bits 23:6 and is a byte
    // offset (unlike CALL, whose field is scaled by 4).
    if (n === 0) {
      const off = s18(W >> 6);
      const target = ((pc + 4 + off) >>> 0);
      this.pc = target;
      this.branchTaken = true;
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
      if (take) { this.pc = target12; this.branchTaken = true; }
      this.lastInsn = `${name} a${s}, 0x${target12.toString(16)}`;
      return 2;
    }

    // ENTRY (n = 3, m = 0)
    if (n === 3 && m === 0) {
      const frame = imm12 << 3;
      this.lastInsn = `entry a${s}, ${frame}`;
      this.entry(s, frame, pc);
      return 2;
    }

    // LOOP family (t = 7, r = 8/9/A)
    if (t === 7) {
      const count = sv | 0;
      const off = s8(imm8);
      const target = this.branchTarget(pc, off);
      let enter;
      let name;
      if (r === 8) { name = 'loop'; enter = true; }
      else if (r === 9) { name = 'loopnez'; enter = count !== 0; }
      else if (r === 0xa) { name = 'loopgtz'; enter = count > 0; }
      else return this.illegal(W, pc);
      // LCOUNT = aS - 1 (plain LOOP with aS = 0 wraps to 2^32-1 iterations,
      // exactly as the ISA documents).  A LOOPNEZ/LOOPGTZ whose count fails is
      // skipped by landing on LEND with LCOUNT = 0: the end-of-loop code runs
      // once and execution falls out of the loop.
      this.sregs[SREG.LCOUNT] = (count - 1) >>> 0;
      this.sregs[SREG.LBEG] = (pc + 3) >>> 0;
      this.sregs[SREG.LEND] = target;
      if (!enter) { this.sregs[SREG.LCOUNT] = 0; this.pc = target; this.branchTaken = true; }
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
      if (take) { this.pc = target; this.branchTaken = true; }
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
      this._scratch.regs = new Uint32Array(this.regs.length || 1024);
      this._scratch.sregs = new Uint32Array(256);
    }
    const c = this._scratch;
    if (c.regs.length < this.regs.length) c.regs = new Uint32Array(this.regs.length);
    c.regs.set(this.regs);
    c.sregs.set(this.sregs);
    c.wb = this.wb;
    c.ws = this.ws;
    c.blkMask = this.blkMask;
    c.freeWindows = this.freeWindows;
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

// 32x32 -> 64 helpers for MULUH / MULSH.
function mulUH(a, b) {
  const al = a & 0xffff, ah = a >>> 16, bl = b & 0xffff, bh = b >>> 16;
  const ll = al * bl, lh = al * bh, hl = ah * bl, hh = ah * bh;
  const mid = (ll >>> 16) + (lh & 0xffff) + (hl & 0xffff);
  return ((hh + (lh >>> 16) + (hl >>> 16) + (mid >>> 16)) >>> 0);
}

function mulSH(a, b) {
  let r = 0;
  for (let i = 0; i < 32; i++) {
    if ((b >>> i) & 1) r = (r + ((a | 0) * Math.pow(2, i) % 0x100000000)) % 0x100000000;
  }
  // 64-bit high word of a signed product
  const A = BigInt(a | 0), B = BigInt(b | 0);
  const p = A * B;
  return Number((p >> 32n) & 0xffffffffn) >>> 0;
}
