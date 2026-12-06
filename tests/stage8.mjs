// Stage 8: windowed-register and exception semantics that real ESP-IDF
// firmware depends on.  These are checked directly against the Xtensa ISA
// definitions (and the encodings the assembler produces), because every one of
// them was a silent boot-stopper before:
//
//   * RFE only clears PS.EXCM and jumps to EPC1 — it does NOT reload PS from
//     EPS2 (that is RFI n).  Getting this wrong dropped PS.UM on the first task
//     restore, so every level-1 interrupt landed in the kernel vector, which
//     IDF fills with `break 1,0`.
//   * A level-1 interrupt in user mode (PS.UM=1) vectors to
//     VECBASE+0x340 (UserExceptionVector) with EXCCAUSE=4; in kernel mode it
//     goes to VECBASE+0x300 (KernelExceptionVector).
//   * CALLn stores the call size in a0[31:30] together with the low 30 bits of
//     the return address; RETW takes the increment from a0[31:30] and the top
//     two PC bits from its own address.  CALL0 stores a plain address.
//   * L32E/S32E move exactly one register (the XTOS spill/refill vectors issue
//     four of them); the offset is -64..-4 in 4-byte units.
//   * ENTRY that would rotate into a live window raises WindowOverflow with
//     PS.OWB = old base, EXCM set, EPC1 = the ENTRY itself, and the vector
//     chosen by WindowStart[m+1]/[m+2]: 0x000 / 0x080 / 0x100.
//   * RFWO/RFWU clear/set WindowStart at the rotated base, restore the base
//     from PS.OWB, clear EXCM and resume the faulting instruction.
import { XtensaCPU, SREG } from '../src/cpu/xtensa.js';

class TinyBus {
  constructor() {
    this.mem = new Uint8Array(0x20000);
    this.interruptPending = () => 0;
  }
  read8(a) { return this.mem[a & 0x1ffff]; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[a & 0x1ffff] = v & 0xff; }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
}

const PS_UM = 0x20;
const PS_EXCM = 0x10;
const PS_OWB = 0x0f00;
const PS_WOE = 0x40000;
const PS_INTLEVEL = 0xf;

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

function makeCpu() {
  const bus = new TinyBus();
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x1000);
  return { cpu, bus };
}

// ---- RFE vs RFI --------------------------------------------------------
{
  const { cpu } = makeCpu();
  cpu.pc = 0x1234;
  cpu.setSreg(SREG.EPC1, 0x5678);
  cpu.setSreg(SREG.EPS2, 0x0);              // stale: RFE must ignore it
  cpu.setSreg(SREG.PS, PS_UM | PS_WOE | PS_EXCM | 0x10000);
  cpu.returnFromException();                 // RFE
  ok(cpu.pc === 0x5678, 'RFE jumps to EPC1', `0x${cpu.pc.toString(16)}`);
  ok((cpu.ps & PS_EXCM) === 0, 'RFE clears PS.EXCM');
  ok((cpu.ps & PS_UM) !== 0 && (cpu.ps & PS_WOE) !== 0,
    'RFE keeps PS.UM/PS.WOE (it does not reload PS from EPS2)', `ps=0x${cpu.ps.toString(16)}`);

  cpu.setSreg(SREG.EPC1 + 1, 0x9abc);
  cpu.setSreg(SREG.EPS2 + 0, 0x30);          // RFI 2 uses EPS3
  cpu.sregs[SREG.EPS2 + 0] = PS_UM;          // EPS3 = PS for level 2
  cpu.sregs[SREG.EPS2] = 0;                  // EPS2 (level 1) untouched
  cpu.sregs[SREG.EPS2 + 0] = PS_UM;          // level 2 saved PS
  cpu.exceptionReturn(2);                    // RFI 2
  ok(cpu.pc === 0x9abc && (cpu.ps & PS_UM) !== 0,
    'RFI n restores PC/PS from EPC[n]/EPS[n+1]', `pc=0x${cpu.pc.toString(16)} ps=0x${cpu.ps.toString(16)}`);
}

// ---- level-1 interrupt vector selection --------------------------------
{
  const { cpu } = makeCpu();
  cpu.setSreg(SREG.VECBASE, 0x4000);
  cpu.pc = 0x1111;
  cpu.setSreg(SREG.PS, PS_UM | PS_WOE);
  cpu.takeInterrupt(1, 3);
  ok(cpu.pc === 0x4340, 'level-1 interrupt in user mode enters VECBASE+0x340',
    `0x${cpu.pc.toString(16)}`);
  ok(cpu.getSreg(SREG.EXCCAUSE) === 4, 'level-1 interrupt sets EXCCAUSE=4');
  ok(cpu.getSreg(SREG.EPC1) === 0x1111, 'EPC1 holds the interrupted PC');

  const k = makeCpu().cpu;
  k.setSreg(SREG.VECBASE, 0x4000);
  k.pc = 0x2222;
  k.setSreg(SREG.PS, PS_WOE);                // kernel mode
  k.takeInterrupt(1, 3);
  ok(k.pc === 0x4300, 'level-1 interrupt in kernel mode enters VECBASE+0x300',
    `0x${k.pc.toString(16)}`);

  const l2 = makeCpu().cpu;
  l2.setSreg(SREG.VECBASE, 0x4000);
  l2.pc = 0x3333;
  l2.setSreg(SREG.PS, PS_WOE);
  l2.takeInterrupt(3, 8);
  ok(l2.pc === 0x4000 + 0x140 + 3 * 0x40, 'level-3 interrupt uses 0x140+3*0x40',
    `0x${l2.pc.toString(16)}`);
  ok((l2.ps & PS_EXCM) !== 0 && (l2.ps & PS_INTLEVEL) === 3,
    'level-3 sets EXCM and PS.INTLEVEL=3');
}

// ---- CALLn / RETW encoding ---------------------------------------------
{
  const { cpu } = makeCpu();
  cpu.setSreg(SREG.PS, PS_WOE | PS_UM);
  cpu.call(2, 0x2000, 0x40112233);
  const a8 = cpu.ar(8);
  ok(a8 === ((2 << 30) | (0x40112233 & 0x3fffffff)) >>> 0,
    'CALL8 stores low 30 bits + call size in a0 of the callee window', `a8=0x${a8.toString(16)}`);
  ok(((cpu.ps >> 16) & 3) === 2, 'CALL8 sets PS.CALLINC=2');

  // Enter the callee window, then return from an IROM address (0x42...).
  cpu.windowEnter(2);
  cpu.pc = 0x42001000;
  cpu.retw(0x42001000);
  ok(cpu.pc === 0x40112233, 'RETW rebuilds the return PC with its own top bits',
    `0x${cpu.pc.toString(16)}`);
  ok(cpu.wb === 0, 'RETW rotates the window back by the stored increment');

  const c0 = makeCpu().cpu;
  c0.call(0, 0x2000, 0x4037561e);
  ok(c0.ar(0) === 0x4037561e, 'CALL0 stores the plain return address (no size bits)',
    `a0=0x${c0.ar(0).toString(16)}`);
}

// ---- L32E / S32E move one register ------------------------------------
{
  const { cpu, bus } = makeCpu();
  cpu.setSreg(SREG.PS, PS_WOE);
  cpu.setAr(1, 0x8000);       // frame pointer
  cpu.setAr(2, 0xa2);
  cpu.setAr(3, 0xa3);
  cpu.setAr(4, 0xa4);
  // s32e a2, a1, -12  -> mem32[a1-12] = a2 ; must not touch a3/a4
  const w = (t, s, r, op2) => (t << 4) | (s << 8) | (r << 12) | (op2 << 20);
  cpu.exec24_op0(0x09d120, 0x1000, { t: 2, s: 1, r: 0xd, op1: 9, op2: 0 }); // placeholder
  bus.write32(0x8000 - 12, 0xdead0000);
  cpu.setAr(2, 0x11223344);
  cpu.exec24(0x49d120 | (2 << 4) | (1 << 8) | (0xd << 12) | (4 << 20), 0x1000);
  ok(bus.read32(0x8000 - 12) === 0x11223344, 'S32E stores exactly one register',
    `mem=0x${bus.read32(0x8000 - 12).toString(16)}`);
  ok(cpu.ar(3) === 0xa3 && cpu.ar(4) === 0xa4, 'S32E leaves the other registers alone');

  bus.write32(0x8000 - 16, 0x55667788);
  cpu.setAr(2, 0);
  cpu.exec24(0x09c100 | (2 << 4) | (1 << 8) | (0xc << 12), 0x1000); // l32e a2, a1, -16
  ok(cpu.ar(2) === 0x55667788, 'L32E loads exactly one register',
    `a2=0x${cpu.ar(2).toString(16)}`);
}

// ---- window overflow / RFWO -------------------------------------------
{
  const { cpu } = makeCpu();
  cpu.setSreg(SREG.VECBASE, 0x4000);
  cpu.setSreg(SREG.PS, PS_WOE);
  cpu.wb = 0;
  cpu.ws = 0x1 | (1 << 2) | (1 << 3); // windows 0, 2, 3 live -> after rotating to 2, m+1 is live
  cpu._updateBlkMask();
  cpu.sregs[SREG.PS] = PS_WOE;
  try {
    cpu.call(2, 0x2000, 0x40100003); // CALL8 writes a8 -> block 2, live -> overflow
    ok(false, 'window overflow should have been raised');
  } catch (e) {
    ok(e.windowBlock === 2, 'a CALL into a live window block raises WindowOverflow', `block ${e.windowBlock}`);
  }
  cpu.pc = 0x2000;
  cpu._windowOverflow(0x2000, 2);
  ok(cpu.wb === 2, 'overflow rotates the base to the live window');
  ok(((cpu.ps & PS_OWB) >> 8) === 0, 'PS.OWB keeps the old base');
  ok((cpu.ps & PS_EXCM) !== 0, 'overflow sets PS.EXCM');
  ok(cpu.getSreg(SREG.EPC1) === 0x2000, 'EPC1 is the faulting instruction');
  ok(cpu.pc === 0x4000 + 0x000, 'WindowStart[m+1] set -> WindowOverflow4 vector',
    `0x${cpu.pc.toString(16)}`);

  cpu.windowReturn(true);        // RFWO
  ok(cpu.wb === 0, 'RFWO restores the base from PS.OWB');
  ok((cpu.ws & (1 << 2)) === 0, 'RFWO clears WindowStart for the spilled window');
  ok(cpu.pc === 0x2000 && (cpu.ps & PS_EXCM) === 0, 'RFWO resumes the faulting instruction');
}

// ---- underflow / RFWU --------------------------------------------------
{
  const { cpu } = makeCpu();
  cpu.setSreg(SREG.VECBASE, 0x4000);
  cpu.setSreg(SREG.PS, PS_WOE);
  cpu.wb = 2;
  cpu.ws = 1 << 2;             // caller window (0) is not live
  cpu._updateBlkMask();
  cpu.pc = 0x3000;
  cpu.regs[(2 * 4) & 63] = (2 << 30) | 0x1555; // retw n=2 from window 2
  cpu.retw(0x3000);
  ok(cpu.pc === 0x4000 + 0x0c0, 'RETW underflow uses WindowUnderflow8', `0x${cpu.pc.toString(16)}`);
  ok(cpu.wb === 0, 'underflow rotates to the caller window first');
  cpu.windowReturn(false);       // RFWU
  ok((cpu.ws & 1) !== 0, 'RFWU marks the reloaded window live');
  ok(cpu.wb === 2 && cpu.pc === 0x3000, 'RFWU resumes the RETW in the old window');
}

console.log(`\nstage 8: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
