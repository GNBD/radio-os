// Stage 16: SYSTIMER as FreeRTOS's SYSTICK port uses it, PS.INTLEVEL, and a
// run() interleave that does not depend on the caller's chunk size.
//
//   node tests/stage16.mjs
//
// Stage 15 left the real image stuck with both cores at PS.INTLEVEL=3 in
// FreeRTOS's port spinlocks and reported the 1 ms alarm as "armed with TARGET0
// = 0 and never delivered".  Tracing the same run showed the alarm was not the
// problem: three register-level mistakes in the SYSTIMER model were, and each
// one is pinned below.
//
// 1. The counter was `load + clockCycles / 5`, so writing UNITn_LOAD and
//    applying it could never move the counter back.  FreeRTOS's SYSTICK zeroes
//    the counter (port_systick.c: `systimer_ll_set_counter_value(.., 0)` +
//    apply) and expects the first tick one period later; the emulator handed
//    `systimer_hal_get_counter_value()` ~1.76e11 ticks instead, so
//    SysTickIsrHandler's catch-up loop (`counter / period - handled`) ran
//    millions of xPortSysTickHandler() calls per interrupt and never returned.
//    Both cores then sat inside portENTER_CRITICAL at INTLEVEL=3 -- the
//    "dual-core spinlock deadlock" of stage 15.
//
// 2. UNITn_VALUE is HI then LO in the register file (systimer_struct.h:
//    `systimer_unit_value_reg_t { hi; lo; }`), offsets 0x40/0x44 for unit 0 and
//    0x48/0x4c for unit 1.  The model had them swapped, so the 64-bit counter
//    read came back as {hi = low word, lo = offset}: the next
//    `counter_value_advance()` wrote 0x29_00001F40 (= 1.76e11) as the counter.
//
// 3. A target was only fired when its value register was non-zero, and a
//    periodic alarm jumped REAL_TARGET to the next multiple of the period.  The
//    hardware instead compares against REAL_TARGET (copied from TARGETn by
//    COMPn_LOAD), advances it by exactly one period per fire, and the SYSTICK
//    arms period mode with TARGET = 0 on a zeroed counter -- the first compare
//    is true immediately and the period carries it from there.
//
// PS.INTLEVEL is pinned too: WSR.PS may only raise the level (RFE/RFI lower
// it), otherwise an interrupt can be taken in the window between the `wsr.ps`
// and `rfe` that end an ISR while the frame already belongs to the incoming
// task.
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { XtensaCPU, SREG } from '../src/cpu/xtensa.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

const mkSoc = () => {
  const soc = new ESP32S3({});
  soc.cpu.cycles = 0;
  soc.cpu1.cycles = 0;
  return soc;
};
const ticks = (soc, n) => { soc.cpu.cycles += n * soc.systimerDiv(); };

// ---------------------------------------------------------------- counter
console.log('== UNITn_LOAD/apply really moves the counter ==');
{
  const soc = mkSoc();
  ticks(soc, 1000); // plenty of time has passed before the firmware zeroes it
  ok(soc.systimerCount(1) >= 1000n, 'the counter free-runs from reset', `${soc.systimerCount(1)}`);

  soc.write32(0x60023014, 0); // UNIT1_LOAD_HI
  soc.write32(0x60023018, 0); // UNIT1_LOAD_LO
  ok(soc.systimerCount(1) === 1000n, 'writing the load value alone does not move it',
    `${soc.systimerCount(1)}`);
  soc.write32(0x60023060, 1); // UNIT1_LOAD (apply)
  ok(soc.systimerCount(1) === 0n, 'applying the load restarts the counter at 0',
    `${soc.systimerCount(1)}`);
  ticks(soc, 500);
  ok(soc.systimerCount(1) === 500n, 'and it counts 16 MHz ticks from there',
    `${soc.systimerCount(1)}`);
  ok(soc.read32(0x60023010) === 0 && soc.read32(0x60023018) === 0,
    'UNIT1_LOAD reads back the programmed value');

  // a 64-bit load survives: 0x3_0000_0005
  soc.write32(0x60023014, 3);
  soc.write32(0x60023018, 5);
  soc.write32(0x60023060, 1);
  ok(soc.systimerCount(1) === 0x300000005n, 'a 64-bit load value is applied whole',
    `0x${soc.systimerCount(1).toString(16)}`);
}

console.log('== UNITn_VALUE is HI at 0x40/0x48, LO at 0x44/0x4c ==');
{
  const soc = mkSoc();
  soc.write32(0x6002300c, 0x3); // UNIT0_LOAD_HI
  soc.write32(0x60023010, 0x5); // UNIT0_LOAD_LO
  soc.write32(0x6002305c, 1);   // apply
  ok(soc.read32(0x60023040) === 0x3 && soc.read32(0x60023044) === 0x5,
    'unit 0 reads HI then LO', `0x${soc.read32(0x60023040).toString(16)} / 0x${soc.read32(0x60023044).toString(16)}`);

  soc.write32(0x60023014, 0x7);
  soc.write32(0x60023018, 0x9);
  soc.write32(0x60023060, 1);
  ok(soc.read32(0x60023048) === 0x7 && soc.read32(0x6002304c) === 0x9,
    'unit 1 reads HI then LO', `0x${soc.read32(0x60023048).toString(16)} / 0x${soc.read32(0x6002304c).toString(16)}`);

  // The snapshot (UNITn_OP.UPDATE) latches; VALUE_VALID is sticky and the LL's
  // read-modify-write (bit 30 together with the bit 29 it read back) must not
  // clear it.
  const before = soc.systimerCount(0);
  soc.write32(0x60023004, 0x40000000);
  ok((soc.read32(0x60023004) & 0x20000000) !== 0, 'UPDATE sets VALUE_VALID');
  ok(soc.read32(0x60023040) === Number((before >> 32n) & 0xfffffn),
    'the latched high word is the snapshot, not a later count');
  soc.write32(0x60023004, 0x60000000); // what `unit_op.val |= update` compiles to
  ok((soc.read32(0x60023004) & 0x20000000) !== 0,
    'UPDATE together with the W1C VALID bit keeps the snapshot valid');
}

// ---------------------------------------------------------------- alarms
console.log('== REAL_TARGET, period mode and the 1 ms SYSTICK shape ==');
{
  const soc = mkSoc();
  // core 1 zeroes its counter and arms the FreeRTOS SYSTICK exactly like
  // port_systick.c: oneshot + period while the enable is off, apply, then
  // select period mode.
  soc.write32(0x60023014, 0);
  soc.write32(0x60023018, 0);
  soc.write32(0x60023060, 1);
  soc.write32(0x60023034, 0x80000000); // TARGET0_CONF: unit 1, no period yet
  soc.write32(0x60023000, (soc.read32(0x60023000) | (1 << 24)) >>> 0); // work enable
  soc.write32(0x60023034, 0x80003e80); // period 16000 ticks, still oneshot
  soc.write32(0x60023050, 1);          // COMP0_LOAD applies TARGET0 (= 0)
  ok(soc.systimer.target[0] === 0n, 'the firmware never writes TARGET0 (it stays 0)');
  ok(soc.systimer.realTarget[0] === 0n, 'COMP0_LOAD copied TARGET0 into REAL_TARGET');
  soc.write32(0x60023034, 0xc0003e80); // now period mode
  // interrupt matrix: source 57 (SYSTIMER_TARGET0) -> CPU0 interrupt 4,
  // source 58 (TARGET1) -> CPU1 interrupt 5, the way esp_intr_alloc() sets it
  soc.intrRegs[57] = 4;
  soc.intrRegs[58 + 0x800 / 4] = 5;
  soc.write32(0x60023064, 1);          // INT_ENA bit 0

  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 1, 'with a zeroed counter the first compare is already true');
  ok(soc.systimer.realTarget[0] === 16000n, 'period mode moves REAL_TARGET on by one period',
    `${soc.systimer.realTarget[0]}`);
  ok((soc.pending[0] | soc.pending[1]) !== 0, 'an enabled alarm asserts the mapped CPU interrupt');

  soc.write32(0x6002306c, 1); // INT_CLR
  ticks(soc, 15000);
  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 0, 'nothing fires before the counter reaches REAL_TARGET',
    `counter=${soc.systimerCount(1)} real=${soc.systimer.realTarget[0]}`);
  ticks(soc, 1000);
  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 1, 'it fires when the counter reaches it',
    `counter=${soc.systimerCount(1)}`);
  ok(soc.systimer.realTarget[0] === 32000n, 'and REAL_TARGET advances by exactly one period');
}

console.log('== a late alarm does not skip ticks: REAL_TARGET advances one period at a time ==');
{
  const soc = mkSoc();
  soc.write32(0x60023034, 0xc0003e80); // unit 1, period mode, 16000
  soc.write32(0x60023000, (soc.read32(0x60023000) | (1 << 24)) >>> 0);
  soc.write32(0x60023050, 1);
  soc.write32(0x60023064, 1);
  ticks(soc, 100);       // kernel has been up for 100 ticks
  soc.write32(0x6002306c, 0x7);
  soc._refreshInterrupts();
  const first = soc.systimer.realTarget[0];
  ok(first === 16000n, 'the first fire lands on the first period boundary, not 100 periods later',
    `${first}`);
  ticks(soc, 16000);
  soc.write32(0x6002306c, 0x7);
  soc._refreshInterrupts();
  ok(soc.systimer.realTarget[0] === 32000n, 'the next fire is one period later (the ISR catches up)',
    `${soc.systimer.realTarget[0]}`);
}

console.log('== absolute one-shot comparators disarm until re-armed ==');
{
  const soc = mkSoc();
  soc.write32(0x60023034, 0x00000000); // TARGET0_CONF: unit 0, oneshot, no period
  soc.write32(0x60023000, (soc.read32(0x60023000) | (1 << 24)) >>> 0);
  soc.write32(0x6002301c, 0);
  soc.write32(0x60023020, 500);
  soc.write32(0x60023050, 1);
  ticks(soc, 600);
  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 1, 'it fires at the absolute target');
  soc.write32(0x6002306c, 1);
  ticks(soc, 1000);
  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 0, 'and does not fire again until COMP0_LOAD re-arms it');
  soc.write32(0x60023050, 1);
  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 1, 'COMP0_LOAD re-arms it');
}

console.log('== INT_ENA gates the line; enabling it with raw set makes an edge ==');
{
  const soc = mkSoc();
  soc.write32(0x60023034, 0x00000000);
  soc.write32(0x60023000, (soc.read32(0x60023000) | (1 << 24)) >>> 0);
  soc.intrRegs[57] = 4;
  soc.write32(0x60023050, 1);
  soc._refreshInterrupts();
  ok((soc.systimer.intRaw & 1) === 1 && (soc.pending[0] | soc.pending[1]) === 0,
    'raw status sets but no CPU interrupt is asserted while INT_ENA is 0');
  soc.write32(0x60023064, 1);
  ok((soc.pending[0] | soc.pending[1]) !== 0, 'enabling INT_ENA raises the interrupt line');
}

// ---------------------------------------------------------------- PS level
console.log('== WSR.PS may raise PS.INTLEVEL but never lower it ==');
{
  class Bus {
    constructor() { this.mem = new Uint8Array(0x4000); this.interruptPending = () => 0; }
    read8(a) { return this.mem[a & 0x3fff]; }
    read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
    read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
    write8(a, v) { this.mem[a & 0x3fff] = v & 0xff; }
    write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
    write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
    isBacked() { return true; }
  }
  const cpu = new XtensaCPU(new Bus());
  cpu.reset(0);
  cpu.setSreg(SREG.PS, 0x40000 | 0x10000 | 0x20 | 3); // WOE | CALLINC=1 | UM | level 3
  cpu.setAr(3, 0x40000 | 0x10000 | 0x20);             // a task PS at level 0
  cpu.writePs(cpu.ar(3));
  ok((cpu.ps & 0xf) === 3, 'the level stays at 3 (a handler is still running)', `ps=0x${cpu.ps.toString(16)}`);
  ok(((cpu.ps >> 16) & 3) === 1, 'the other PS fields (CALLINC) are written', `ps=0x${cpu.ps.toString(16)}`);
  cpu.returnFromException();
  ok((cpu.ps & 0xf) === 0, 'RFE returns to level 0', `ps=0x${cpu.ps.toString(16)}`);
}

// ---------------------------------------------------------------- run()
console.log('== run() interleaves the same way whatever the chunk size ==');
{
  const { Asm } = await import('../src/tools/asm.js');
  const asm = new Asm(0x3fcc8000);
  asm.label('loop');
  asm.j('loop');
  const { bytes } = asm.assemble();
  const mk = () => {
    const soc = new ESP32S3({});
    for (const [cpu, base] of [[soc.cpu, 0x3fcc8000], [soc.cpu1, 0x3fcc9000]]) {
      for (let i = 0; i < bytes.length; i++) soc.write8(base + i, bytes[i]);
      cpu.halted = false;
      cpu.pc = base;
      cpu.setAr(1, base + 0x800);
    }
    soc.cpu1.halted = false;
    soc.cpu1Started = true;
    return soc;
  };
  const small = mk();
  for (let i = 0; i < 10; i++) small.run(64);
  const big = mk();
  big.run(640);
  ok(small.cpu1.insns > 0, 'CPU1 runs even when the caller asks for 64 at a time',
    `${small.cpu1.insns} instructions`);
  ok(small.cpu.insns === big.cpu.insns && small.cpu1.insns === big.cpu1.insns,
    'ten run(64) calls reach the same state as one run(640)',
    `cpu0 ${small.cpu.insns}/${big.cpu.insns}, cpu1 ${small.cpu1.insns}/${big.cpu1.insns}`);
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 16: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
