// CPU extension regression tests (stage 6).
//
//   node tests/unit-cpu-extras.mjs
//
// These lock in three instructions whose absence silently broke the real
// firmware's TLSF size mapping and its task/core bookkeeping:
//
//   * SSL/SSR + SLL/SRL — the shift amount register holds 32-s for left shifts
//     and s for right shifts (TLSF's mapping_insert computes the free-list
//     index with exactly this pair; getting it wrong put every block in the
//     wrong list and tripped "free list cannot have a null entry").
//   * SEXT — 8/16-bit sign extension, emitted by the ctype/string code.
//   * RUR/WUR — user registers, carrying THREADPTR (231) for the RTOS kernel.
import { Asm } from '../src/tools/asm.js';
import { XtensaCPU, CpuTrap } from '../src/cpu/xtensa.js';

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
let pass = 0;
const failures = [];
const ok = (cond, msg) => { if (cond) { pass++; console.log(`  PASS ${msg}`); } else { failures.push(msg); console.log(`  FAIL ${msg}`); } };

/** Run a byte program on a fresh CPU and return it plus the CPU. */
function run(bytes, setup) {
  const bus = new TinyBus();
  bus.mem.set(bytes, BASE);
  const cpu = new XtensaCPU(bus, {});
  cpu.reset(BASE);
  if (setup) setup(cpu);
  try { cpu.run(200); } catch (e) {
    // The programs end with RETW and no caller: the trap after the work is
    // expected, the registers already hold the results.
    if (!(e instanceof CpuTrap)) throw e;
  }
  return { cpu, bus };
}

// ---- SSL + SLL / SSR + SRL: variable shifts in both directions -------------
{
  const cases = [0, 1, 3, 4, 7, 13, 16, 25, 31];
  let good = true;
  for (const n of cases) {
    const a = new Asm(BASE);
    a.movi('a2', 0x14);
    a.addi('a2', 'a2', 0x60);
    a.movi('a3', n);
    a.ssl('a3');
    a.sll('a4', 'a2');
    a.ssr('a3');
    a.srl('a5', 'a2');
    a.bytes([0x90, 0x00, 0x00]); // retw
    const { cpu } = run(a.assemble().bytes);
    const left = cpu.ar(4) >>> 0;
    const right = cpu.ar(5) >>> 0;
    const wantLeft = n === 0 ? 0x74 : (0x74 << n) >>> 0;
    const wantRight = n === 0 ? 0x74 : (0x74 >>> n) >>> 0;
    if (left !== wantLeft || right !== wantRight) {
      good = false;
      failures.push(`shift n=${n}: got 0x${left.toString(16)}/0x${right.toString(16)}, want 0x${wantLeft.toString(16)}/0x${wantRight.toString(16)}`);
      console.log(`  FAIL shift n=${n}: got 0x${left.toString(16)}/0x${right.toString(16)}, want 0x${wantLeft.toString(16)}/0x${wantRight.toString(16)}`);
    }
  }
  ok(good, 'SSL/SLL and SSR/SRL shift by n for n = 0..31');
}

// ---- SEXT: 8-bit and 16-bit sign extension (hand-encoded, as the toolchain) -
{
  // sext a8, a1, 7   -> 0x238100 ; sext a9, a10, 15 -> 0x239a80
  const prog = [];
  const push = (w) => { prog.push(w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff); };
  push(0x238100); // sext a8, a1, 7
  push(0x239a80); // sext a9, a10, 15
  push(0x900000); // retw
  const a = new Asm(BASE);
  const { cpu } = run(prog, (c) => { c.setAr(1, 0x80); c.setAr(10, 0xfffe); });
  ok((cpu.ar(8) >>> 0) === 0xffffff80, `SEXT byte: 0x80 -> 0x${(cpu.ar(8) >>> 0).toString(16)}`);
  ok((cpu.ar(9) >>> 0) === 0xfffffffe, `SEXT halfword: 0xfffe -> 0x${(cpu.ar(9) >>> 0).toString(16)}`);
  void a;
}

// ---- RUR / WUR: THREADPTR round trip (0xf3e730 / 0xe34e70) ------------------
{
  const prog = [];
  const push = (w) => { prog.push(w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff); };
  push(0xf3e730); // wur.threadptr a3
  push(0xe34e70); // rur.threadptr a4
  push(0x900000); // retw
  const { cpu } = run(prog, (c) => c.setAr(3, 0x3fc01234));
  ok((cpu.ar(4) >>> 0) === 0x3fc01234, `RUR reads back what WUR wrote (0x${(cpu.ar(4) >>> 0).toString(16)})`);
}

// ---- SPI_MEM flash command engine: JEDEC ID lands in W0 (0x58), not 0x98 ---
{
  const { ESP32S3 } = await import('../src/soc/esp32s3.js');
  const soc = new ESP32S3({});
  const base = 0x60002000;
  // USER2 = command 0x9F, MISO_DLEN = 24 bits, then CMD.USR triggers it.
  soc.write32(base + 0x20, 0x9f);
  soc.write32(base + 0x28, 24 - 1);
  soc.write32(base + 0x00, 1 << 18);
  const id = soc.read32(base + 0x58) >>> 0;
  const wrong = soc.read32(base + 0x98) >>> 0;
  // Received bytes are little-endian words: 0xEF (manufacturer) is the first
  // byte shifted in, so it sits in bits 7:0 — spimem_flash_ll_get_buffer_data()
  // memcpy()s data_buf, it does not shift a byte-aligned value down.
  ok((id & 0xff) === 0xef && ((id >>> 8) & 0xff) === 0x40 && ((id >>> 16) & 0xff) === 0x18,
    `W0 holds the JEDEC ID bytes EF 40 18 in bits 23:0 (W0=0x${id.toString(16).padStart(8, '0')})`);
  ok(wrong === 0, `the old (wrong) 0x98 window stays empty (0x${wrong.toString(16)})`);
}

// ---- MOVF / MOVT: conditional GR move on a boolean register ----------------
// GCC compiles `cond ? a : b` on a comparison it just made into this pair, and
// libgcc's single-precision float helpers (__ieee754_sqrtf, __divsf3) are built
// out of them: without the two instructions the first sqrtf() a firmware calls
// traps as an illegal instruction, which is where the decode screens stopped.
{
  const push = (prog, w) => { prog.push(w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff); };
  // movf a10, a8, b0  / movt a10, a8, b0, plus the 16-bit return.
  for (const [name, word, boolValue, moves] of [
    ['movf', 0xc3a800, 0, true],
    ['movf', 0xc3a800, 1, false],
    ['movt', 0xd3a800, 1, true],
    ['movt', 0xd3a800, 0, false],
  ]) {
    const prog = [];
    push(prog, word);
    prog.push(0x90, 0x00, 0x00); // retw
    const { cpu } = run(prog, (c) => { c.setAr(8, 0x1234); c.setAr(10, 0x99); c.bregs[0] = boolValue; });
    const got = cpu.ar(10) >>> 0;
    ok(moves ? got === 0x1234 : got === 0x99,
      `${name} with b0=${boolValue} ${moves ? 'copies the source' : 'leaves the destination'} (a10=0x${got.toString(16)})`);
  }
  // The boolean index lives in the t field: movt a10, a8, b3 = 0xd3a830.
  const prog = [];
  push(prog, 0xd3a830);
  prog.push(0x90, 0x00, 0x00);
  const { cpu } = run(prog, (c) => { c.setAr(8, 0x4242); c.setAr(10, 0); c.bregs[0] = 1; c.bregs[3] = 0; });
  ok((cpu.ar(10) >>> 0) === 0, 'movt reads the boolean register named in the t field (b3), not b0');
}

// ---- SAR ADC one-shot: the SENS register protocol a driver polls -----------
// esp_adc's one-shot driver starts a conversion by writing START_SAR in
// SAR_MEASn_CTRL2 and polls DONE_SAR there for the 12-bit sample.  The level is
// whatever is wired to the pad, so the model takes it from setAdcSample() /
// setAdcWave(); this is the register handshake the firmware actually performs.
{
  const { ESP32S3 } = await import('../src/soc/esp32s3.js');
  const soc = new ESP32S3({});
  const MEAS1 = 0x6000880c;   // ADC1 (GPIO 1..10)
  const MEAS2 = 0x60008830;   // ADC2 (GPIO 11..20)
  const start = (base, ch) => {
    soc.write32(base, (1 << 19) << 0 | (1 << 18));               // EN_PAD = 1<<ch, START_FORCE
    soc.write32(base, ((1 << ch) << 19) | (1 << 18) | (1 << 17)); // + START_SAR
    return soc.read32(base) >>> 0;
  };
  let reg = start(MEAS1, 3);                 // ADC1 channel 3 = GPIO 4
  ok((reg & (1 << 16)) !== 0, 'ADC1 conversion reports DONE_SAR');
  const mid = reg & 0xffff;
  ok(Math.abs(mid - 0x800) <= 6, `an unconnected ADC pin reads mid-scale (0x${mid.toString(16)})`);
  ok(soc.adc.adc1.lastPin === 4, 'the pad bitmap selects the channel (ADC1 ch3 -> GPIO 4)');

  ok(soc.setAdcSample(4, 0x5a0) === true, 'setAdcSample() accepts an ADC1 pad (GPIO 4)');
  reg = start(MEAS1, 3);
  ok((reg & 0xffff) === 0x5a0, `an injected level comes back through the data field (0x${(reg & 0xffff).toString(16)})`);

  ok(soc.setAdcSample(11, 0x9c0) === true, 'setAdcSample() accepts an ADC2 pad (GPIO 11)');
  reg = start(MEAS2, 0);
  ok((reg & (1 << 16)) !== 0 && (reg & 0xffff) === 0x9c0, 'ADC2 has its own conversion register and data field');
  ok(soc.adc.adc2.lastPin === 11, 'ADC2 ch0 is GPIO 11');

  // A tone on the pad: 700 Hz square wave around mid-scale, sampled once per
  // conversion, so the samples follow the injected waveform over time.
  let t = 0;
  soc.adc.adc2.timeUs = () => t;
  soc.setAdcWave(11, (us) => (((us * 700) / 1e6) % 1 < 0.5 ? 0xd00 : 0x300));
  const seen = new Set();
  for (let i = 0; i < 8; i++) { t = i * 700; reg = start(MEAS2, 0); seen.add(reg & 0xffff); }
  ok(seen.has(0xd00) && seen.has(0x300), 'a waveform on the pad alternates between its two levels');

  ok(soc.setAdcSample(0, 1) === false, 'GPIO 0 is not an ADC pad and is refused');
  ok(soc.setAdcSample(21, 1) === false, 'GPIO 21 (the encoder switch) is not an ADC pad and is refused');
}

console.log(failures.length ? `\n${failures.length} FAILED` : `\n${pass} PASSED`);
process.exit(failures.length ? 1 : 0);
