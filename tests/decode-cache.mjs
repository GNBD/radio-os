// Decode-cache transparency test.
//
//   node tests/decode-cache.mjs
//
// The interpreter in src/cpu/xtensa.js has two execution paths: the plain
// exec16/exec24 arms, and the decode cache that keeps the split fields of an
// instruction (and offers a fast executor for the common forms).  The cache is
// only allowed to be an optimisation, so this test runs the same instruction,
// from the same machine state, on a cached and an uncached core and requires
// every observable to match: PC, register file, special registers, cycles,
// memory, the disassembly text and any trap.
//
// It also checks the invalidation rule the cache depends on: a store that
// changes code bytes (here a patched instruction in RAM) must be executed as
// the new instruction, including when the patch hits the middle of a 24-bit
// instruction.
import { CORPUS, DECODE_ONLY, TRAPS } from './encoding-corpus.mjs';
import { XtensaCPU, SREG } from '../src/cpu/xtensa.js';
import { Asm } from '../src/tools/asm.js';

/** One instruction, encoded by the repo's own assembler. */
function enc(build) {
  const a = new Asm(0x100);
  build(a);
  return Array.from(a.assemble().bytes);
}

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

const BASE = 0x4000;

/** 64 KiB of memory addressed modulo 64 KiB, like the unit tests' TinyBus. */
class TinyBus {
  constructor() {
    this.mem = new Uint8Array(0x10000);
    this.writes = [];
  }
  read8(a) { return this.mem[a & 0xffff]; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[a & 0xffff] = v & 0xff; this.writes.push(a & 0xffff); }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
  /** the bus side of the decode cache: a scripted data memory, no code map */
  markCode(addr) { this.codeAddr = addr; }
}

/** A reproducible machine state with registers that point into real memory. */
function makeCpu(bytes, useCache) {
  const bus = new TinyBus();
  // data area: a pattern so a load has something to read
  for (let i = 0; i < 0x1000; i++) bus.mem[0x8000 + i] = (i * 37 + 11) & 0xff;
  bus.mem.set(bytes, 0x100);
  const cpu = new XtensaCPU(bus, { decodeCache: useCache });
  cpu.reset(0x100);
  // windowed ABI live, like the firmware: PS.WOE=1, one live window
  cpu.sregs[SREG.PS] = 0x00040000;
  cpu.ws = 0x0001;
  cpu.wb = 0;
  cpu._updateBlkMask();
  for (let i = 0; i < 16; i++) {
    // a0..a15: small ints and pointers into the 64 KiB above
    cpu.setAr(i, i === 1 ? 0x9000 : ((i * 0x0101) + 3) >>> 0);
  }
  cpu.sregs[SREG.SAR] = 7;
  cpu.sregs[SREG.LCOUNT] = 0;
  cpu.sregs[SREG.SCOMPARE1] = 0x09090909;
  return cpu;
}

function snapshot(cpu, bus) {
  const regs = [];
  for (let i = 0; i < 64; i++) regs.push(cpu.regs[i] >>> 0);
  const sregs = [];
  for (let i = 0; i < 256; i++) sregs.push(cpu.sregs[i] >>> 0);
  return {
    pc: cpu.pc >>> 0,
    regs,
    sregs: sregs.map((v, i) => (i === SREG.CCOUNT ? 0 : v)), // CCOUNT follows cycles
    cycles: cpu.cycles,
    insns: cpu.insns,
    wb: cpu.wb,
    ws: cpu.ws,
    branchTaken: !!cpu.branchTaken,
    text: cpu.lastInsn,
    mem: Array.from(bus.mem.subarray(0x8000, 0x8400)),
  };
}

const pickMem = (s) => s.mem.join(',');

// ---- 1. every corpus instruction: cached vs uncached ---------------------
let checked = 0;
for (const [text, bytes] of [...CORPUS, ...DECODE_ONLY]) {
  if (text.startsWith('ill.n')) continue;
  const a = makeCpu(bytes, false);
  const b = makeCpu(bytes, true);
  let ea = null, eb = null;
  try { a.step(); } catch (e) { ea = e.message; }
  try { b.step(); } catch (e) { eb = e.message; }
  if (ea !== eb) { failures++; console.log(`  FAIL ${text}: trap differs (${ea} vs ${eb})`); continue; }
  const sa = snapshot(a, a.bus);
  const sb = snapshot(b, b.bus);
  const same = sa.pc === sb.pc && sa.cycles === sb.cycles && sa.insns === sb.insns
    && sa.wb === sb.wb && sa.ws === sb.ws && sa.branchTaken === sb.branchTaken
    && sa.text === sb.text && pickMem(sa) === pickMem(sb)
    && sa.regs.join(',') === sb.regs.join(',')
    && sa.sregs.join(',') === sb.sregs.join(',');
  if (!same) {
    failures++;
    const diff = [];
    for (let i = 0; i < 64; i++) if (sa.regs[i] !== sb.regs[i]) diff.push(`a-phys${i}`)
    for (let i = 0; i < 256; i++) if (sa.sregs[i] !== sb.sregs[i]) diff.push(`sreg${i}`);
    if (sa.pc !== sb.pc) diff.push('pc');
    if (sa.text !== sb.text) diff.push(`text "${sa.text}" vs "${sb.text}"`);
    if (pickMem(sa) !== pickMem(sb)) diff.push('memory');
    if (sa.cycles !== sb.cycles) diff.push(`cycles ${sa.cycles} vs ${sb.cycles}`);
    console.log(`  FAIL ${text}: cache changed the result (${diff.slice(0, 6).join(' ')})`);
    continue;
  }
  checked++;
}
ok(checked > 90, 'cached and uncached cores agree on every corpus instruction', `${checked} instructions`);

// ---- 2. trapping instructions stay identical ------------------------------
let traps = 0;
for (const [text, bytes] of TRAPS) {
  const a = makeCpu(bytes, false);
  const b = makeCpu(bytes, true);
  let ea = null, eb = null;
  try { a.step(); } catch (e) { ea = e.message; }
  try { b.step(); } catch (e) { eb = e.message; }
  ok(ea === eb && ea !== null, `${text}: same trap with and without the cache`, ea || 'no trap');
  if (ea === eb && ea !== null) traps++;
}

// ---- 3. the cache is actually used ---------------------------------------
{
  const instr = enc((a) => a.addi('a2', 'a1', 12));
  const bus = new TinyBus();
  bus.mem.set(instr, 0x100);
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  cpu.setAr(1, 0x1000);
  for (let i = 0; i < 10; i++) { cpu.pc = 0x100; cpu.step(); }
  ok(cpu.cHits >= 8 && cpu.cMisses <= 3, 'the cache hits on a repeated instruction',
    `${cpu.cHits} hits / ${cpu.cMisses} misses`);
  ok(cpu.lastInsn.startsWith('addi'), 'the cached text is the executed instruction', cpu.lastInsn);
}

// ---- 4. a store that patches a cached instruction -----------------------
// The store goes through the core, the way self-modifying code does; the
// patched instruction has to be decoded again (the CPU evicts any entry the
// store could have overwritten).
{
  const bus = new TinyBus();
  bus.mem.set(enc((a) => a.addi('a2', 'a1', 12)), 0x100);
  bus.mem.set(enc((a) => a.s8i('a3', 'a4', 2)), 0x200); // store 1 byte at a4+2
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  cpu.setAr(1, 5);
  cpu.setAr(3, 20);      // the new immediate
  cpu.setAr(4, 0x100);
  cpu.step();            // a2 = 17
  const first = cpu.ar(2);
  cpu.pc = 0x200;
  cpu.step();            // patch the instruction's third byte
  cpu.pc = 0x100;
  cpu.step();
  ok(first === 17 && cpu.ar(2) === 25, 'a patched instruction byte is decoded again',
    `${first} -> ${cpu.ar(2)}`);
}

// ---- 5. a 16-bit instruction replaced by a 24-bit one --------------------
{
  const bus = new TinyBus();
  const movi = enc((a) => a.movi_n('a2', 45));
  bus.mem.set([...movi, 0x00], 0x100);
  const wide = enc((a) => a.movi('a2', 7));
  const word = (wide[0] | (wide[1] << 8) | (wide[2] << 16)) >>> 0;
  bus.mem.set(enc((a) => a.s32i('a3', 'a4', 0)), 0x200);
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  cpu.setAr(3, word);
  cpu.setAr(4, 0x100);
  cpu.step();
  const first = cpu.ar(2);
  cpu.pc = 0x200;
  cpu.step();
  cpu.pc = 0x100;
  cpu.step();
  ok(first === 45 && cpu.ar(2) === 7, 'a 16-bit entry is dropped when a longer instruction replaces it',
    `${first} -> ${cpu.ar(2)}`);
}

// ---- 6. flushDecode drops everything -------------------------------------
{
  const bus = new TinyBus();
  bus.mem.set(enc((a) => a.addi('a2', 'a1', 12)), 0x100);
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  cpu.setAr(1, 1);
  cpu.step();
  const before = cpu.cHits + cpu.cMisses;
  cpu.flushDecode();
  cpu.pc = 0x100;
  cpu.step();
  ok(cpu.cMisses === 2, 'flushDecode forces a fresh decode', `${cpu.cMisses} misses (${before} executed before)`);
}

// ---- 7. a 16-bit instruction is cached and re-executed correctly ---------
{
  const bus = new TinyBus();
  bus.mem.set(enc((a) => a.movi_n('a2', 45)), 0x100);
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  cpu.step();
  const a = cpu.ar(2);
  cpu.setAr(2, 0);
  cpu.pc = 0x100;
  cpu.step();
  ok(a === 45 && cpu.ar(2) === 45, 'a cached 16-bit instruction runs again', `${a} / ${cpu.ar(2)}`);
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
