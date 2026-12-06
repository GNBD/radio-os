// Stage 9: the exception-return path a real app takes on its first level-1
// interrupt, and the per-core window/stack state that keeps both cores alive.
//
// Two silent boot stoppers are pinned here, both found by running the real
// GNBD_miniradio_1.2.33 app image:
//
//   * RSIL committed PS.INTLEVEL *before* its register write.  When the write
//     landed in a block owned by a live window, the resulting WindowOverflow
//     restarted the instruction — but the new interrupt level had already been
//     committed, so the restarted RSIL saved INTLEVEL=3 as its "old PS".
//     Every later printf then ran at INTLEVEL=3, FreeRTOS' xPortCanYield() said
//     "in ISR", and newlib aborted on the recursive stdio lock.  On the real
//     image that surfaced as the post-IRQ stop at 0x403829EC.
//   * CPU1 was started with PS.WOE=0.  Windowed-register accesses are then
//     untracked: a CALL into a live window overwrites the return address in
//     place instead of raising WindowOverflow, and CPU1 eventually RETWs
//     through a garbage a0.
import { XtensaCPU, SREG } from '../src/cpu/xtensa.js';
import { ESP32S3 } from '../src/soc/esp32s3.js';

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
const PS_WOE = 0x40000;

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ---- RSIL commits no side effect when its write faults -------------------
{
  const bus = new TinyBus();
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x1000);
  cpu.setSreg(SREG.VECBASE, 0x4000);
  cpu.setSreg(SREG.PS, PS_WOE | PS_UM);
  // Current window 0; a10 lives in block 2, which window 2 (live) owns.
  cpu.wb = 0;
  cpu.ws = 0x1 | (1 << 2);
  cpu._updateBlkMask();

  const rsilA10 = (s) => 0x0063a0 | (s << 8); // rsil a10, s
  const pc = 0x1010;
  cpu.pc = pc;
  bus.write8(pc, 0x00); // real fetch is not used: exec24 is called directly
  cpu.regs[cpu.phys(10)] = 0xdeadbeef;

  let overflowBlock = null;
  try {
    cpu.exec24(rsilA10(3), pc);
  } catch (e) {
    overflowBlock = e.windowBlock;
  }
  ok(overflowBlock === 2, 'RSIL into a live window block raises WindowOverflow', `block ${overflowBlock}`);
  ok((cpu.ps & 0xf) === 0, 'the faulting RSIL did not commit PS.INTLEVEL', `ps=0x${cpu.ps.toString(16)}`);

  // Hardware restarts it after RFWO; the restored window holds the original PS.
  const before = cpu.ps >>> 0;
  cpu._windowOverflow(pc, cpu._nextLiveDistance());
  ok(cpu.pc >= 0x4000 && cpu.pc <= 0x4100 && (cpu.pc - 0x4000) % 0x40 === 0,
    'overflow vectors to a window-overflow handler under VECBASE', `pc=0x${cpu.pc.toString(16)}`);
  cpu.windowReturn(true);          // RFWO
  cpu.exec24(rsilA10(3), pc);      // re-executed
  ok((cpu.ps & 0xf) === 3, 'the restarted RSIL takes effect', `ps=0x${cpu.ps.toString(16)}`);
  ok(cpu.regs[cpu.phys(10)] === (before & ~0xf) >>> 0 || (cpu.regs[cpu.phys(10)] & 0xf) === 0,
    'the restarted RSIL saved the pre-RSIL PS as its old level',
    `a10=0x${cpu.regs[cpu.phys(10)].toString(16)}`);
}

// ---- CPU1 starts with its own stack and windowed-register tracking -------
{
  const soc = new ESP32S3({});
  soc.startCpu1(0x4037551c);
  const c1 = soc.cpu1;
  ok((c1.sregs[SREG.PS] & PS_WOE) !== 0, 'CPU1 starts with PS.WOE=1 so window checks apply',
    `ps=0x${c1.sregs[SREG.PS].toString(16)}`);
  ok(c1.ar(1) !== soc.cpu.ar(1) && c1.ar(1) !== 0, 'CPU1 has its own boot stack',
    `cpu0=0x${soc.cpu.ar(1).toString(16)} cpu1=0x${c1.ar(1).toString(16)}`);
  ok(c1.getSreg(SREG.PRID) === 0x2000, 'CPU1 reports core id 1 through PRID');
}

console.log(`\nstage 9: ${pass} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
