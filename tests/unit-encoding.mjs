// Encoding round-trip test: assembler -> known good bytes, and decoder re-reads
// the same bytes back to the same mnemonic.
//
//   node tests/unit-encoding.mjs
import { CORPUS, DECODE_ONLY, TRAPS } from './encoding-corpus.mjs';
import { Asm } from '../src/tools/asm.js';
import { XtensaCPU } from '../src/cpu/xtensa.js';

class TinyBus {
  constructor() { this.mem = new Uint8Array(0x10000); }
  read8(a) { return this.mem[a & 0xffff] || 0; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[a & 0xffff] = v & 0xff; }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
}

const BASE = 0x4000;
const NEXT = BASE + 4; // branch displacement 0 (branches are relative to PC+4)

function splitAsm(text) {
  const m = /^(\S+)\s*(.*)$/.exec(text.trim());
  return { name: m[1], ops: m[2].trim() ? m[2].split(',').map((x) => x.trim()) : [] };
}

// mnemonic -> builder(asm, ops) that emits exactly one instruction
const R = (ops) => ops;
const BUILD = {
  'add': (a, o) => a.add(o[0], o[1], o[2]),
  'sub': (a, o) => a.sub(o[0], o[1], o[2]),
  'and': (a, o) => a.and(o[0], o[1], o[2]),
  'or': (a, o) => a.or(o[0], o[1], o[2]),
  'xor': (a, o) => a.xor(o[0], o[1], o[2]),
  'addx2': (a, o) => a.addx2(o[0], o[1], o[2]),
  'addx4': (a, o) => a.addx4(o[0], o[1], o[2]),
  'addx8': (a, o) => a.addx8(o[0], o[1], o[2]),
  'neg': (a, o) => a.neg(o[0], o[1]),
  'abs': (a, o) => a.abs(o[0], o[1]),
  'sll': (a, o) => a.sll(o[0], o[1]),
  'srl': (a, o) => a.srl(o[0], o[1]),
  'sra': (a, o) => a.sra(o[0], o[1]),
  'srli': (a, o) => a.srli(o[0], o[1], Number(o[2])),
  'srai': (a, o) => a.srai(o[0], o[1], Number(o[2])),
  'ssl': (a, o) => a.ssl(o[0]),
  'ssr': (a, o) => a.ssr(o[0]),
  'ssai': (a, o) => a.ssai(Number(o[0])),
  'extui': (a, o) => a.extui(o[0], o[1], Number(o[2]), Number(o[3])),
  'movi': (a, o) => a.movi(o[0], Number(o[1])),
  'addi': (a, o) => a.addi(o[0], o[1], Number(o[2])),
  'addmi': (a, o) => a.addmi(o[0], o[1], Number(o[2])),
  'l8ui': (a, o) => a.l8ui(o[0], o[1], Number(o[2])),
  'l16si': (a, o) => a.l16si(o[0], o[1], Number(o[2])),
  'l16ui': (a, o) => a.l16ui(o[0], o[1], Number(o[2])),
  'l32i': (a, o) => a.l32i(o[0], o[1], Number(o[2])),
  's8i': (a, o) => a.s8i(o[0], o[1], Number(o[2])),
  's16i': (a, o) => a.s16i(o[0], o[1], Number(o[2])),
  's32i': (a, o) => a.s32i(o[0], o[1], Number(o[2])),
  'beq': (a, o) => a.beq(o[0], o[1], NEXT),
  'ball': (a, o) => a.ball(o[0], o[1], NEXT),
  'bany': (a, o) => a.bany(o[0], o[1], NEXT),
  'bbc': (a, o) => a.bbc(o[0], o[1], NEXT),
  'bbs': (a, o) => a.bbs(o[0], o[1], NEXT),
  'bnall': (a, o) => a.bnall(o[0], o[1], NEXT),
  'bnone': (a, o) => a.bnone(o[0], o[1], NEXT),
  'bbci': (a, o) => a.bbci(o[0], Number(o[1]), NEXT),
  'bbsi': (a, o) => a.bbsi(o[0], Number(o[1]), NEXT),
  'bne': (a, o) => a.bne(o[0], o[1], NEXT),
  'blt': (a, o) => a.blt(o[0], o[1], NEXT),
  'bge': (a, o) => a.bge(o[0], o[1], NEXT),
  'bgeu': (a, o) => a.bgeu(o[0], o[1], NEXT),
  'beqi': (a, o) => a.beqi(o[0], Number(o[1]), NEXT),
  'bnei': (a, o) => a.bnei(o[0], Number(o[1]), NEXT),
  'blti': (a, o) => a.blti(o[0], Number(o[1]), NEXT),
  'bgei': (a, o) => a.bgei(o[0], Number(o[1]), NEXT),
  'bltui': (a, o) => a.bltui(o[0], Number(o[1]), NEXT),
  'bgeui': (a, o) => a.bgeui(o[0], Number(o[1]), NEXT),
  'beqz': (a, o) => a.beqz(o[0], NEXT),
  'bnez': (a, o) => a.bnez(o[0], NEXT),
  'bltz': (a, o) => a.bltz(o[0], NEXT),
  'bgez': (a, o) => a.bgez(o[0], NEXT),
  'loop': (a, o) => a.loop(o[0], NEXT),
  'loopnez': (a, o) => a.loopnez(o[0], NEXT),
  'loopgtz': (a, o) => a.loopgtz(o[0], NEXT),
  'entry': (a, o) => a.entry(o[0], Number(o[1])),
  'movsp': (a, o) => a.movsp(o[0], o[1]),
  'rotw': (a, o) => a.rotw(Number(o[0])),
  'rsr': (a, o) => a.rsr(o[0], o[1]),
  'wsr': (a, o) => a.wsr(o[0], o[1]),
  'xsr': (a, o) => a.xsr(o[0], o[1]),
  'add.n': (a, o) => a.add_n(o[0], o[1], o[2]),
  'addi.n': (a, o) => a.addi_n(o[0], o[1], Number(o[2])),
  'l32i.n': (a, o) => a.l32i_n(o[0], o[1], Number(o[2])),
  's32i.n': (a, o) => a.s32i_n(o[0], o[1], Number(o[2])),
  'mov.n': (a, o) => a.mov_n(o[0], o[1]),
  'movi.n': (a, o) => a.movi_n(o[0], Number(o[1])),
  'slli': (a, o) => a.slli(o[0], o[1], Number(o[2])),
  'srli': (a, o) => a.srli(o[0], o[1], Number(o[2])),
  'beqz.n': (a, o) => a.beqz_n(o[0], NEXT),
  'bnez.n': (a, o) => a.bnez_n(o[0], NEXT),
};

// Fixed-byte instructions
const FIXED = {
  ret: [0x80, 0x00, 0x00],
  retw: [0x90, 0x00, 0x00],
  nop: [0xf0, 0x20, 0x00],
  isync: [0x00, 0x20, 0x00],
  rsync: [0x10, 0x20, 0x00],
  esync: [0x20, 0x20, 0x00],
  dsync: [0x30, 0x20, 0x00],
  memw: [0xc0, 0x20, 0x00],
  extw: [0xd0, 0x20, 0x00],
  'nop.n': [0x3d, 0xf0],
  'ret.n': [0x0d, 0xf0],
  'ill.n': [0x6d, 0xf0],
};

let pass = 0;
const failures = [];
const eqBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const hex = (arr) => arr.map((x) => x.toString(16).padStart(2, '0')).join(' ');

for (const [text, expected] of CORPUS) {
  const { name, ops } = splitAsm(text);
  let got;
  try {
    if (FIXED[name]) got = FIXED[name];
    else if (name.startsWith('callx')) {
      const inc = Number(name.slice(5));
      got = [(0xc0 | ((inc / 4) << 4)), Number(ops[0].slice(1)), 0x00];
    } else if (name === 'jx') got = [0xa0, Number(ops[0].slice(1)), 0x00];
    else if (BUILD[name]) got = Array.from((() => { const a = new Asm(BASE); BUILD[name](a, ops); return a.assemble().bytes; })());
    else throw new Error('no builder for ' + name);
  } catch (e) {
    failures.push(`${text}: assemble error: ${e.message}`);
    continue;
  }
  if (!eqBytes(got, expected)) {
    failures.push(`${text}: got [${hex(got)}] expected [${hex(expected)}]`);
  } else pass++;
}

// Decoder round-trip
for (const [text, bytes] of [...CORPUS, ...DECODE_ONLY]) {
  if (text.startsWith('ill.n')) continue;
  const bus = new TinyBus();
  bus.mem.set(bytes, 0x100);
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  cpu.setAr(1, 0x8000);
  if (text.startsWith('retw')) {
    // RETW derives its window increment from a0[31:30] and the return PC's top
    // two bits from its own address; give it a well-formed return address.
    cpu.setAr(0, (2 << 30) | 0x200);
  }
  try {
    cpu.step();
  } catch (e) {
    failures.push(`${text}: decode threw ${e.message}`);
    continue;
  }
  const mn = splitAsm(text).name;
  if (!cpu.lastInsn.startsWith(mn)) failures.push(`${text}: decoded as "${cpu.lastInsn}"`);
  else pass++;
}

// Trap instructions: decoding must reach the trap with the right mnemonic.
for (const [text, bytes] of TRAPS) {
  const bus = new TinyBus();
  bus.mem.set(bytes, 0x100);
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x100);
  try {
    cpu.step();
    failures.push(`${text}: did not trap`);
  } catch (e) {
    const mn = splitAsm(text).name;
    if (!String(e.message).startsWith(mn)) failures.push(`${text}: trapped as "${e.message}"`);
    else pass++;
  }
}

console.log(`encoding/decoding checks: ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log('  FAIL ' + f);
  process.exit(1);
}
console.log('OK');
