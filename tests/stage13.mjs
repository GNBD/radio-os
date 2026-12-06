// Stage 13: two ISA bugs that stopped real firmware before display_init.
//
//   node tests/stage13.mjs
//
// Both were found by running the real GNBD_miniradio_1.2.33 app image and
// watching what the code actually did, not by reading the decoder:
//
//  1. RRI8 load/store offsets are *unsigned*.  GCC reaches struct fields past
//     127 bytes with one instruction (`s8i a4, a10, 196`, `s32i a6, a10, 0x354`
//     = 852).  Sign-extending imm8 put every such access 256..1020 bytes before
//     its target.
//  2. Zero-overhead LOOP.  The loop body must run exactly aS times and the
//     instruction at LEND (the code after the loop) only once; a taken branch
//     *to* LEND must leave the loop instead of re-entering it.
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { Asm } from '../src/tools/asm.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

const RAM = 0x3fcc0000;

/** Load assembled code into IRAM and run it from `start`. */
function runAsm(builder, budget = 500) {
  const a = new Asm(0x40380000);
  const labels = builder(a);
  const { bytes } = a.assemble();
  const soc = new ESP32S3({});
  soc.reset();
  for (let i = 0; i < bytes.length; i++) soc.write8(0x40380000 + i, bytes[i]);
  soc.cpu.pc = a.labels.get(labels.start);
  try { soc.run(budget); } catch (e) { /* the program ends in an `ill` guard */ }
  return soc;
}

// ---------------------------------------------------------------- 1. RRI8
console.log('== RRI8 load/store offsets are unsigned ==');
{
  const soc = runAsm((a) => {
    a.label('lit');
    a.word(RAM);
    a.label('lit16');
    a.word(0x1234);
    a.label('lit32');
    a.word(0x99887766);
    a.label('start');
    a.l32r('a2', 'lit');            // a2 = RAM
    a.movi('a3', 0x5a);
    a.s8i('a3', 'a2', 196);         // imm8 0xc4: must hit RAM+196
    a.l32r('a4', 'lit16');
    a.s16i('a4', 'a2', 300);        // imm8 0x96 (x2): RAM+300
    a.l32r('a5', 'lit32');
    a.s32i('a5', 'a2', 852);        // imm8 0xd5 (x4): RAM+852
    a.l8ui('a6', 'a2', 196);
    a.l32i('a7', 'a2', 852);
    a.label('stop');
    a.j('stop');
    return { start: 'start' };
  });
  ok(soc.read8(RAM + 196) === 0x5a, 's8i imm8=0xc4 stores at base+196', `got 0x${soc.read8(RAM + 196).toString(16)}`);
  ok(soc.read16(RAM + 300) === 0x1234, 's16i imm8=0x96 stores at base+300', `got 0x${soc.read16(RAM + 300).toString(16)}`);
  ok(soc.read32(RAM + 852) === 0x99887766, 's32i imm8=0xd5 stores at base+852', `got 0x${soc.read32(RAM + 852).toString(16)}`);
  ok(soc.cpu.ar(6) === 0x5a, 'l8ui imm8=0xc4 loads base+196');
  ok(soc.cpu.ar(7) === 0x99887766, 'l32i imm8=0xd5 loads base+852');
  // Nothing may land 256..1020 bytes *below* the base (the old behaviour).
  let stray = 0;
  for (let off = 4; off <= 1020; off += 4) if (soc.read32(RAM - off) === 0x99887766) stray++;
  ok(stray === 0, 'no store landed before the base address');

  // ADDI/ADDMI keep their signed immediate.
  const soc2 = runAsm((a) => {
    a.label('start');
    a.movi('a2', 100);
    a.addi('a3', 'a2', -40);
    a.addmi('a4', 'a2', -256);      // imm8 = -1, scaled by 256
    a.label('stop');
    a.j('stop');
    return { start: 'start' };
  });
  ok(soc2.cpu.ar(3) === 60, 'addi keeps the signed imm8', `a3=${soc2.cpu.ar(3)}`);
  ok(soc2.cpu.ar(4) === (100 - 256) >>> 0, 'addmi keeps the signed imm8 << 8', `a4=${soc2.cpu.ar(4)}`);
}

// ---------------------------------------------------------------- 2. LOOP
console.log('== zero-overhead LOOP ==');
{
  const soc = runAsm((a) => {
    a.label('lit');
    a.word(RAM + 0x100);
    a.label('start');
    a.movi('a2', 5);               // trip count
    a.movi('a3', 0);               // body counter
    a.movi('a6', 0);               // LEND (post-loop) counter
    a.l32r('a4', 'lit');
    a.loop('a2', 'lend');
    a.addi('a3', 'a3', 1);         // body
    a.label('lend');
    a.addi('a6', 'a6', 1);         // executed once, after the loop
    a.s32i('a3', 'a4', 0);
    a.s32i('a6', 'a4', 4);
    a.label('stop');
    a.j('stop');
    return { start: 'start' };
  });
  ok(soc.read32(RAM + 0x100) === 5, 'loop body runs exactly aS times', `body=${soc.read32(RAM + 0x100)}`);
  ok(soc.read32(RAM + 0x104) === 1, 'the LEND instruction runs once (post-loop code)', `lend=${soc.read32(RAM + 0x104)}`);
}
{
  // LOOPNEZ with a zero count skips the body but still runs the end-of-loop code.
  const soc = runAsm((a) => {
    a.label('lit');
    a.word(RAM + 0x200);
    a.label('start');
    a.movi('a2', 0);
    a.movi('a3', 0);
    a.l32r('a4', 'lit');
    a.loopnez('a2', 'lend');
    a.addi('a3', 'a3', 1);
    a.label('lend');
    a.s32i('a3', 'a4', 0);
    a.label('stop');
    a.j('stop');
    return { start: 'start' };
  });
  ok(soc.read32(RAM + 0x200) === 0, 'loopnez aS=0 skips the body', `body=${soc.read32(RAM + 0x200)}`);
}
{
  // A taken branch to LEND leaves the loop (it must not re-enter it).
  const soc = runAsm((a) => {
    a.label('lit');
    a.word(RAM + 0x300);
    a.label('start');
    a.movi('a2', 10);
    a.movi('a3', 0);
    a.l32r('a4', 'lit');
    a.loop('a2', 'lend');
    a.addi('a3', 'a3', 1);
    a.beqi('a3', 2, 'lend');       // early exit straight to the LEND address
    a.label('lend');
    a.s32i('a3', 'a4', 0);
    a.label('stop');
    a.j('stop');
    return { start: 'start' };
  });
  ok(soc.read32(RAM + 0x300) === 2, 'branch to LEND exits the loop', `body=${soc.read32(RAM + 0x300)}`);
}

console.log(failures ? `\n${failures} FAILED` : '\nstage 13: all passed');
process.exit(failures ? 1 : 0);
