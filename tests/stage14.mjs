// Stage 14: setjmp/longjmp on the Xtensa windowed ABI.
//
//   node tests/stage14.mjs
//
// Two things had to exist before Lua's `luaD_rawrunprotected()` error path could
// run on the real image:
//
//  1. WINDOWSTART is writable.  newlib's longjmp() invalidates every window but
//     its own (`wsr WINDOWSTART, 1 << WINDOWBASE`) and then returns through a
//     RETW that must take the window-underflow path, so the caller's a0..a3 are
//     reloaded from the save areas longjmp just rebuilt.  A model that keeps
//     `ws` only as a JS field and ignores the WSR leaves the invalidation
//     without effect.
//  2. A ROM setjmp() stub writing the *newlib* jmp_buf layout.  setjmp() lives
//     in the mask ROM (0x4000144C); longjmp() is linked into the app
//     (0x420FD018 in GNBD_miniradio_1.2.33) and reads nothing else, so the
//     buffer has to match (b = env, sp = setjmp's own frame base = caller - 16):
//
//        b+0 ..15   the register save area at [sp-16]  (setjmp's own a0..a3)
//        b+16..47   the caller's register-overflow area (CALL8/CALL12 only)
//        b+48..63   the save area at [sp]              (the caller's a0..a3)
//        b+64       a0, the return address with the call size in [31:30]
//
// longjmp() copies b+0..15 to [sp-16], b+16.. to the overflow area, b+48..63 to
// [b+4-16] and returns with b+64 in a0; the RETW's underflow then reloads the
// caller's window from exactly those areas.
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { Asm } from '../src/tools/asm.js';
import { SREG } from '../src/cpu/xtensa.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

const CODE = 0x40380000;
const ROM_SETJMP = 0x4000144c;
const VECBASE = 0x40374000;
const RES = 0x3fcc1000;   // where the test programs store their results
const STACK = 0x3fcc4000;

function place(asm) {
  const { bytes } = asm.assemble();
  const soc = new ESP32S3({});
  soc.reset();
  for (let i = 0; i < bytes.length; i++) soc.write8(CODE + i, bytes[i]);
  soc.cpu.setSreg(SREG.VECBASE, VECBASE);
  soc.cpu.setAr(1, STACK);
  soc.cpu.pc = asm.labels.get('start');
  return soc;
}
const run = (soc, n = 40) => { try { soc.run(n); } catch (e) { /* `ill` guard */ } };
const res = (soc, o) => soc.read32(RES + o) >>> 0;

// ------------------------------------------------------- 1. WINDOWSTART/WBASE
console.log('== WINDOWSTART / WINDOWBASE are real registers ==');
{
  const asm = new Asm(CODE);
  asm.label('res'); asm.word(RES);
  asm.label('start');
  asm.movi('a2', 0x0400);            // keep only window 10 live
  asm.wsr('a2', 'windowstart');
  asm.rsr('a3', 'windowstart');
  asm.l32r('a4', 'res');
  asm.s32i('a3', 'a4', 0);           // res[0] = read-back
  asm.movi('a2', 3);
  asm.wsr('a2', 'windowbase');
  asm.rsr('a5', 'windowbase');
  asm.s32i('a5', 'a4', 4);           // res[4] = window base
  const soc = place(asm);
  run(soc, 20);
  ok(res(soc, 0) === 0x0400, 'wsr WINDOWSTART then rsr reads it back', `0x${res(soc, 0).toString(16)}`);
  ok(soc.cpu.ws === 0x0400, 'the live-window bitmap itself is updated', `ws=0x${soc.cpu.ws.toString(16)}`);
  ok(soc.cpu.wb === 3, 'wsr WINDOWBASE moves the register base', `wb=${soc.cpu.wb}`);
}

// ------------------------------------------------- 2. RETW to a dead window
console.log('== RETW into an invalidated window takes the underflow vector ==');
{
  // a0 = (call size 8 << 30) | target, no window live ⇒ RETW must vector to
  // Underflow8 (VECBASE + 0x0C0) instead of returning.
  const asm = new Asm(CODE);
  asm.label('ret'); asm.word(((2 << 30) | ((CODE + 0x40) & 0x3fffffff)) >>> 0);
  asm.label('start');
  asm.movi('a2', 0);
  asm.wsr('a2', 'windowstart');      // invalidate every window
  asm.l32r('a0', 'ret');
  asm.retw();
  const soc = place(asm);
  run(soc, 4);
  ok(soc.cpu.pc === VECBASE + 0x0c0, 'RETW (call8) into a dead window vectors to Underflow8',
    `pc=0x${soc.cpu.pc.toString(16)}`);
}

// ------------------------------------------------- 3. ROM setjmp jmp_buf bytes
console.log('== the ROM setjmp stub writes the newlib jmp_buf layout ==');
{
  const env = 0x3fcc2000;
  const callerSp = STACK;
  const asm = new Asm(CODE);
  asm.label('env'); asm.word(env);
  asm.label('setjmp'); asm.word(ROM_SETJMP);
  asm.label('res'); asm.word(RES);
  asm.label('start');
  asm.movi('a0', 0x4d2);             // 1234: the caller's own a0 (its save area copy)
  asm.movi('a3', 0x77);              // a caller register that must not leak in
  asm.l32r('a8', 'setjmp');
  asm.l32r('a9', 'env');
  asm.mov_n('a10', 'a9');            // arg0 of a call8 → the callee's a2
  asm.callx8('a8');
  asm.l32r('a4', 'res');
  asm.s32i('a10', 'a4', 0);          // res[0] = the value the caller sees
  const soc = place(asm);
  run(soc, 20);
  const w = (o) => soc.read32(env + o) >>> 0;
  const ret = w(64);
  const sp = (callerSp - 16) >>> 0;
  ok(((ret >>> 30) & 3) === 2, 'b+64 holds a0 with the call size in [31:30]', `a0=0x${ret.toString(16)}`);
  ok(w(0) === ret, 'b+0 is the same return address (setjmp\'s spilled a0)');
  ok(w(4) === sp, 'b+4 is setjmp\'s own frame base (caller sp - 16)', `0x${w(4).toString(16)}`);
  ok(w(8) === env, 'b+8 is the env pointer (setjmp\'s spilled a2)', `0x${w(8).toString(16)}`);
  ok(w(48) === 0x4d2, 'b+48..63 keep the caller\'s a0 (its save area at [sp])', `b+48=0x${w(48).toString(16)}`);
  ok(w(52) === callerSp, 'b+52 keeps the caller\'s a1 = its stack pointer', `0x${w(52).toString(16)}`);
  ok(res(soc, 0) === 0, 'setjmp returned 0 (the caller reads the callee\'s a2)', `a10=0x${res(soc, 0).toString(16)}`);
}

// ------------------------------------- 4. ROM longjmp restores the setjmp point
console.log('== the ROM longjmp entry restores the setjmp point ==');
{
  // The program bounces: setjmp returns 0, the caller counts the resume and
  // calls longjmp(env, 7), which lands back on the same instruction.  The run
  // stops on the instruction budget, so the loop is harmless.
  const env = 0x3fcc2000;
  const asm = new Asm(CODE);
  asm.label('env'); asm.word(env);
  asm.label('setjmp'); asm.word(ROM_SETJMP);
  asm.label('longjmp'); asm.word(0x40001440);
  asm.label('res'); asm.word(RES);
  asm.label('start');
  asm.l32r('a8', 'setjmp');
  asm.l32r('a9', 'env');
  asm.mov_n('a10', 'a9');
  asm.callx8('a8');
  asm.label('resume');               // longjmp lands here
  asm.l32r('a4', 'res');
  asm.l32i('a5', 'a4', 4);           // res[4] = resume count
  asm.addi('a5', 'a5', 1);
  asm.s32i('a5', 'a4', 4);
  asm.s32i('a10', 'a4', 0);          // res[0] = the value the caller sees
  asm.l32r('a8', 'longjmp');
  asm.l32r('a9', 'env');
  asm.mov_n('a10', 'a9');
  asm.movi('a11', 7);
  asm.callx8('a8');
  const soc = place(asm);
  run(soc, 80);
  ok(res(soc, 4) >= 3, 'the jmp_buf brings execution back to the setjmp call site', `resumes=${res(soc, 4)}`);
  ok(res(soc, 0) === 7, 'the caller sees longjmp\'s value', `0x${res(soc, 0).toString(16)}`);
}

console.log(failures ? `\n${failures} FAILED` : '\nstage 14: all passed');
process.exit(failures ? 1 : 0);
