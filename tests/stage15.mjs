// Stage 15: window accounting — the free-window run, not the accessed block.
//
//   node tests/stage15.mjs
//
// Stage 14 left one boot-stopper: a live ancestor window (call[j]) was written
// through while it was still only in registers.  On the real image the trace
// was (wb = 3, windows 3 and 5 live, 4 and 6 free):
//
//   movi a12, 1028      ; a12 = AR24 = window 5's a4  -> ls->buff = 0x404
//   entry a1, 32        ; window 5 finally spills, now carrying 0x404
//
// A register aN (N >= 4) lives in block N/4 of the current window, and that
// block is the base area (a0..a3) of window WB+N/4 *and* the a(N-4) of the
// windows in between.  With window 5 (= WB+2) live, a12 still lands on the live
// frame's a4..a7, so the core has to spill window WB+2 before the instruction
// runs -- the check is "block > free-window run" (QEMU's window_check uses the
// same `r/4 > free` rule for exactly this reason), not "block is a live window".
//
// The tests below pin that rule, the "spill first, then retry" sequence with the
// XTOS-shaped handlers from the real image, and a 20-frame recursion that wraps
// the 16-window ring twice without losing a single register.
import { XtensaCPU, SREG } from '../src/cpu/xtensa.js';
import { Asm } from '../src/tools/asm.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

class TinyBus {
  constructor() {
    this.mem = new Uint8Array(0x40000);
    this.interruptPending = () => 0;
  }
  read8(a) { return this.mem[a & 0x3ffff]; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[a & 0x3ffff] = v & 0xff; }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
  isBacked() { return true; }
}

const PS_WOE = 0x00040000;
const VEC = 0x3000;          // VECBASE for the window vectors
const CODE = 0x5000;         // program start
const RES = 0x1000;          // result area
const STACK = 0x8000;

const makeCpu = () => {
  const bus = new TinyBus();
  const cpu = new XtensaCPU(bus);
  cpu.reset(0);
  cpu.setSreg(SREG.VECBASE, VEC);
  cpu.setSreg(SREG.PS, PS_WOE);
  return { cpu, bus };
};

// XTOS WindowOverflow8 as the real image has it at VECBASE+0x080:
//   s32e a0, a9, -16 / s32e a1, a9, -12 / s32e a2, a9, -8 / s32e a3, a9, -4
//   s32e a4, a0, -32 / s32e a5, a0, -28 / s32e a6, a0, -24 / s32e a7, a0, -20
//   rfwo
const installOverflow8 = (cpu) => {
  const words = [
    0x49c900, 0x09d100, 0x49d910, 0x49e920, 0x49f930,  // s32e a0..a3, a9, -16..-4 (a0 reloaded from [a1-12])
    0x498040, 0x499050, 0x49a060, 0x49b070,             // s32e a4..a7, a0, -32..-20
    0x003400,                                            // rfwo
  ];
  // The same 8-register body is enough for every vector here: the test lays out
  // a call8 frame, so the 12-register variant would save the same first 8 words.
  for (const base of [VEC + 0x000, VEC + 0x080, VEC + 0x100]) {
    let a = base;
    for (const w of words) { cpu.write32(a, w); a += 3; }
  }
};

// XTOS WindowUnderflow8 (VECBASE+0x0C0): reload the caller's a0..a7 from the
// areas the overflow handler wrote, then RFWU re-executes the RETW.
const installUnderflow8 = (cpu) => {
  const words = [
    0x09c900, 0x09d910, 0x09e920, 0x09d170, 0x09f930,  // l32e a0..a3 from a9; a7 <- [a1-12]
    0x098740, 0x099750, 0x09a760, 0x09b770,             // l32e a4..a7 from a7
    0x003500,                                            // rfwu
  ];
  for (const base of [VEC + 0x040, VEC + 0x0c0, VEC + 0x140]) {
    let a = base;
    for (const w of words) { cpu.write32(a, w); a += 3; }
  }
};

// ---------------------------------------------------------------- 1. the rule
console.log('== a register access is blocked by the free-window run ==');
{
  const { cpu } = makeCpu();
  cpu.wb = 0; cpu.ws = 0x1 | (1 << 2); cpu._updateBlkMask();  // window 2 live, 1 free
  ok(cpu.freeWindows === 1, 'one free window follows (1), then window 2 is live', `free=${cpu.freeWindows}`);
  ok(cpu._accessBlocked(8) === true,
    'a8 (block 2) is also past the free run -> WindowOverflow');
  ok(cpu._accessBlocked(12) === true,
    'a12 (block 3) is past window 2 -> WindowOverflow before the access');

  cpu.regs[(2 * 4 + 4) & 63] = 0x3fcc7324;   // window 2's a4 = AR12 = window 0's a12
  let threw = null;
  try { cpu.setAr(12, 0x404); } catch (e) { threw = e; }
  ok(threw && threw.windowBlock === 3, 'the write raises with the accessed block',
    threw ? `block ${threw.windowBlock}` : 'no exception');
  ok((cpu.regs[12] >>> 0) === 0x3fcc7324,
    'the live window\'s a4 is untouched — the fault happens before the store',
    `AR12=0x${(cpu.regs[12] >>> 0).toString(16)}`);

  let threwRead = null;
  try { cpu.ar(12); } catch (e) { threwRead = e; }
  ok(threwRead && threwRead.windowBlock === 3, 'a read of the same register faults identically');

  // wb=1, window 5 live at WB+2, 6 and 7 free: this is the exact stage-14 state.
  const { cpu: c2 } = makeCpu();
  c2.wb = 3; c2.ws = (1 << 3) | (1 << 5); c2._updateBlkMask();
  ok(c2.freeWindows === 1 && c2._accessBlocked(12),
    'wb=3 with window 5 live: a12 is blocked (stage-14 AR24 case)');
  let e2 = null;
  try { c2.setAr(12, 1028); } catch (e) { e2 = e; }
  ok(e2 && e2.windowBlock === 3, 'movi a12 faults before AR24 changes');
}

// ------------------------------------------- 2. overflow rotates to the nearest
console.log('== overflow rotates to the nearest live window and picks 4/8/12 ==');
{
  const { cpu } = makeCpu();
  cpu.wb = 3; cpu.ws = (1 << 3) | (1 << 5); cpu._updateBlkMask();
  let e = null;
  try { cpu.setAr(12, 0x404); } catch (err) { e = err; }
  const n = cpu._nextLiveDistance();
  ok(n === 2, 'the nearest live window is WB+2', `n=${n}`);
  cpu.pc = 0x4321;
  cpu._windowOverflow(0x4321, n);
  ok(cpu.wb === 5, 'the base rotates onto that window');
  ok(cpu.pc === VEC + 0x100,
    'free windows after it (6, 7) -> 12-register vector', `0x${cpu.pc.toString(16)}`);
  ok(((cpu.ps & 0x0f00) >> 8) === 3, 'PS.OWB keeps the old base');

  const { cpu: c4 } = makeCpu();
  c4.wb = 0; c4.ws = 0x1 | (1 << 2) | (1 << 3); c4._updateBlkMask();
  c4._windowOverflow(0x1000, 2);
  ok(c4.pc === VEC + 0x000, 'WindowStart[m+1] set -> 4-register vector');
}

// ------------------------------- 3. spill, RFWO, retry: the value lands safely
console.log('== the live window is spilled to its save area before the retry ==');
{
  const { cpu, bus } = makeCpu();
  installOverflow8(cpu);
  installUnderflow8(cpu);
  cpu.wb = 3; cpu.ws = (1 << 3) | (1 << 5); cpu._updateBlkMask();
  // window 5's frame layout, the way XTOS expects it:
  //   a9 = the callee's sp, whose 16-byte save area holds a0..a3
  //   [a1-12] = the caller's sp; the caller's 32-byte overflow area is below it
  const CALLEE_SP = 0x7e00;
  const CALLER_SP = 0x7f00;
  cpu.regs[(5 * 4 + 1) & 63] = 0x7f20;
  cpu.regs[(5 * 4 + 0) & 63] = 0x55550000;
  cpu.regs[(5 * 4 + 4) & 63] = 0x3fcc7324;   // a4 = &p->buff  (AR24)
  cpu.regs[(5 * 4 + 5) & 63] = 0x1111;
  cpu.regs[(5 * 4 + 6) & 63] = 0x2222;
  cpu.regs[(5 * 4 + 7) & 63] = 0x3333;
  cpu.regs[(5 * 4 + 9) & 63] = CALLEE_SP;
  bus.write32(0x7f20 - 12, CALLER_SP);       // [a1-12] = the caller's sp
  let done = false;
  for (let round = 0; round < 6 && !done; round++) {
    try { cpu.setAr(12, 0x404); done = true; } catch (e) {
      if (!e.windowBlock) throw e;
      cpu.pc = 0x4321;
      cpu._windowOverflow(0x4321, cpu._nextLiveDistance());
      for (let k = 0; k < 40 && cpu.pc !== 0x4321; k++) cpu.step();  // the XTOS handler + rfwo
    }
  }
  ok(done, 'the instruction completes after the spill round-trip');
  ok((cpu.regs[24] >>> 0) === 0x404, 'the retried movi a12 lands in AR24',
    `AR24=0x${(cpu.regs[24] >>> 0).toString(16)}`);
  ok((bus.read32(CALLEE_SP - 16) >>> 0) === 0x55550000,
    'window 5\'s a0 was saved at [its callee sp - 16]', `0x${bus.read32(CALLEE_SP - 16).toString(16)}`);
  ok((bus.read32(CALLER_SP - 32) >>> 0) === 0x3fcc7324,
    'window 5\'s a4 was saved at [caller sp - 32] *before* being overwritten',
    `0x${bus.read32(CALLER_SP - 32).toString(16)}`);
  ok((bus.read32(CALLER_SP - 28) >>> 0) === 0x1111, 'a5 followed it');
  ok((cpu.ws & (1 << 5)) === 0, 'RFWO dropped window 5 from WindowStart');
  ok(cpu.wb === 3, 'RFWO restored the base to the interrupted window');
}

// ------------------------------------------ 4. 20 frames wrap the window ring
console.log('== a 20-frame recursion wraps the ring and keeps every register ==');
{
  const bus = new TinyBus();
  const cpu = new XtensaCPU(bus);
  cpu.reset(0);
  cpu.setSreg(SREG.VECBASE, VEC);
  cpu.setSreg(SREG.PS, PS_WOE);
  installOverflow8(cpu);
  installUnderflow8(cpu);

  const asm = new Asm(CODE);
  asm.label('res'); asm.word(RES);
  asm.label('rec'); asm.word(0);          // patched below with the function address
  asm.label('stk'); asm.word(STACK);
  asm.label('start');
  asm.l32r('a1', 'stk');
  asm.movi('a10', 20);                     // CALL8 argument = the callee's a2
  asm.l32r('a8', 'rec');
  asm.callx8('a8');
  asm.l32r('a4', 'res');
  asm.s32i('a10', 'a4', 0);                // the callee's a2 is the caller's a10
  asm.label('done');
  asm.j('done');                           // park here; the test watches for it
  asm.label('func');                       // rec(n) = n + rec(n-1), n in a2
  // Frame layout the XTOS window handlers expect (and gcc emits): locals from
  // [sp] up, the caller's sp at [sp-12], and the top 32 bytes of the frame left
  // for the a4..a7 overflow area of a call8.  A 32-byte frame would leave no
  // local space at all, which is why real code uses 48/64 bytes.
  asm.entry(1, 64);
  asm.addi('a3', 'a1', 64);                // the caller's sp ...
  asm.emit24(0x49d130);                    // ... which gcc keeps at [a1-12] (s32e a3, a1, -12)
  asm.beqz('a2', 'base');
  asm.s32i('a2', 'a1', 0);                 // keep n in the frame
  asm.movi('a12', 0x123);                  // block 3 of this window: the alias edge
  asm.addi('a10', 'a2', -1);
  asm.l32r('a8', 'rec');
  asm.callx8('a8');
  asm.l32i('a3', 'a1', 0);
  asm.addi('a5', 'a2', 0);
  asm.sub('a5', 'a3', 'a5');               // the slot must still hold n
  asm.beqz('a5', 'good');
  asm.l32r('a6', 'res');                   // a clobbered slot: report it, stop
  asm.s32i('a3', 'a6', 4);
  asm.s32i('a2', 'a6', 8);
  asm.j('done');
  asm.label('good');
  asm.movi('a12', 0x777);
  asm.add('a10', 'a10', 'a3');
  asm.mov_n('a2', 'a10');
  asm.retw();
  asm.label('base');
  asm.movi('a2', 0);
  asm.retw();
  const { bytes, labels } = asm.assemble();
  // patch the function pointer (the label is written after 'res')
  const patch = (label) => {
    const at = labels.get('rec');
    const v = labels.get(label);
    for (let i = 0; i < 4; i++) bus.write8(at + i, (v >>> (i * 8)) & 0xff);
  };
  for (let i = 0; i < bytes.length; i++) bus.write8(CODE + i, bytes[i]);
  patch('func');
  cpu.setAr(1, STACK);
  cpu.pc = labels.get('start');

  let steps = 0;
  let invariantBreaks = 0;
  const DONE = labels.get('done');
  try {
    while (steps++ < 200000 && cpu.pc !== DONE) {
      cpu.step();
      // Outside an exception handler the window the core executes in is always
      // live.  The underflow handlers are the one legitimate exception: they run
      // at the rotated base whose bit is still 0 until RFWU sets it.
      if ((cpu.ps & 0x10) === 0 && ((cpu.ws >>> cpu.wb) & 1) === 0) invariantBreaks++;
    }
  } catch (e) { console.log('   (stopped: ' + e.message + ')'); }
  ok(bus.read32(RES) === 210, 'sum(20) through 41 windows = 210',
    `${bus.read32(RES)}`);
  ok(bus.read32(RES + 4) === 0, 'no frame slot was overwritten by a spill',
    `clobbered with 0x${bus.read32(RES + 4).toString(16)} for n=${bus.read32(RES + 8)}`);
  ok(cpu.wb === 0 && cpu.ws === 0x1, 'the ring is balanced again (wb=0, ws=0x1)',
    `wb=${cpu.wb} ws=0x${cpu.ws.toString(16)}`);
  ok(cpu.insns < 200000, 'the run terminated on its own', `${cpu.insns} instructions`);
  ok(invariantBreaks === 0, 'WindowStart marks the executing window live (outside the refill handler)',
    `${invariantBreaks} breaks`);
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 15: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
