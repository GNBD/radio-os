// Stage 18: what blocked the real firmware from getting past Wi-Fi init, and
// what blocked the first sprite draw before that.
//
//   node tests/stage18.mjs
//
// Two bugs, both found by running `GNBD_miniradio_1.2.33_app.bin`:
//
//  1. ets_rom_layout_t published an *empty* ROM-reserved range, so IDF's heap
//     setup treated the Mask ROM's own .data/.bss at the top of DIRAM
//     (0x3FCEEE34..0x3FCF0000, which includes the Wi-Fi interface tables at
//     0x3FCEF820) as free memory.  The first allocation that reached
//     0x3FCEF820 overwrote the COEX adapter pointer that libcoexist keeps at
//     0x3FCEF824 and `esp_wifi_init()` jumped to address 0.
//
//  2. MOVSP moved only the stack pointer register.  The Xtensa MOVSP also
//     carries the 16-byte spill area sitting just below the stack pointer when
//     the pointer moves down (alloca()/frame realignment); without that the
//     caller's saved a0..a3 stayed behind and the next window refill loaded
//     stale locals, so a RETW returned through a0 = 1.
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { XtensaCPU, SREG } from '../src/cpu/xtensa.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ---------------------------------------------------------------- ROM layout
console.log('== ets_rom_layout_t publishes the real ROM data window ==');
{
  const soc = new ESP32S3({});
  const layout = soc.read32(0x3ff1fffc) >>> 0;
  ok(layout === 0x3ff2f000, 'ets_rom_layout_p points at the layout table', `0x${layout.toString(16)}`);
  const stackShared = soc.read32(layout) >>> 0;
  const romReserved = soc.read32(layout + 4) >>> 0;
  // Read back from a real ESP32-S3 (the ROM layout table documents the ROM's
  // own data: USB/UART/BT/coex/net80211/pp/PHY plus the Wi-Fi interface tables
  // at 0x3FCEF820..0x3FCEF958).  SOC_ROM_STACK_START - SOC_ROM_STACK_SIZE is
  // 0x3fceb710 - 0x2000 = 0x3fce9710, the bottom of the ROM boot stacks.
  ok(stackShared === 0x3fce9710, 'dram0_stack_shared_mem_start = 0x3FCE9710 (ROM boot stacks)',
    `0x${stackShared.toString(16)}`);
  ok(romReserved === 0x3fceee34, 'dram0_rtos_reserved_start = 0x3FCEEE34 (ROM data/bss)',
    `0x${romReserved.toString(16)}`);

  // Replay components/heap/port/esp32s3/memory_layout.c + memory_layout_utils.c
  // for the region the ROM data lives in.
  const APP_USABLE_DRAM_END = 0x3fce9710; // SOC_ROM_STACK_START - SOC_ROM_STACK_SIZE
  const DIRAM_HIGH = 0x3fcf0000;          // SOC_DIRAM_DRAM_HIGH
  const available = (reservedStart) => {
    const out = [];
    const add = (s, e) => { if (e - s > 16) out.push([s, e]); };
    // level 8 region {0x3FCE0000, APP_USABLE_DRAM_END-0x3FCE0000}
    // level 8b startup_stack region {APP_USABLE_DRAM_END, DIRAM_HIGH-APP_USABLE...}
    const spans = [[0x3fce0000, APP_USABLE_DRAM_END], [APP_USABLE_DRAM_END, DIRAM_HIGH]];
    // reserved[0] = [dram0_rtos_reserved_start, SOC_DIRAM_DRAM_HIGH)
    const reserved = [[reservedStart, DIRAM_HIGH]];
    for (const [s0, e0] of spans) {
      let pieces = [[s0, e0]];
      for (const [rs, re] of reserved) {
        const next = [];
        for (const [s, e] of pieces) {
          if (re <= s || rs >= e) { next.push([s, e]); continue; }
          if (rs > s) next.push([s, rs]);
          if (re < e) next.push([re, e]);
        }
        pieces = next;
      }
      for (const [s, e] of pieces) add(s, e);
    }
    return out;
  };
  const withReal = available(romReserved);
  const withEmpty = available(DIRAM_HIGH); // the old, buggy table
  const inside = (regions, a) => regions.some(([s, e]) => a >= s && a < e);
  ok(inside(withEmpty, 0x3fcef824), 'with an empty reserved range the heap does own 0x3FCEF824 (the old bug)');
  ok(!inside(withReal, 0x3fcef824), 'with the real table 0x3FCEF824 is not handed out to the heap');
  ok(!inside(withReal, 0x3fcef958 - 1), 'the whole Wi-Fi interface table block 0x3FCEF820..0x3FCEF958 is reserved');
  ok(inside(withReal, 0x3fce9710), 'the recycled ROM boot-stack area 0x3FCE9710.. stays heap', JSON.stringify(withReal.map(([s, e]) => [s.toString(16), e.toString(16)])));
}

// ---------------------------------------------------------------- MOVSP
console.log('== MOVSP carries the 16-byte spill area when the pointer moves down ==');
class TinyBus {
  constructor() { this.mem = new Uint8Array(0x10000); this.interruptPending = () => 0; this.isBacked = () => true; }
  read8(a) { return this.mem[a & 0xffff]; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[a & 0xffff] = v & 0xff; }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
}
{
  const bus = new TinyBus();
  const cpu = new XtensaCPU(bus);
  cpu.reset(0x1000);
  const sp = 0x8000;
  cpu.setAr(1, sp);
  // The window spill handler saved the caller's a0..a3 just below its sp.
  const spill = [0x8204aba5, 0x3fcc7230, 0x3fcebb50, 0x61];
  spill.forEach((v, i) => bus.write32(sp - 16 + i * 4, v));
  cpu.setAr(8, sp - 0x10);          // the alloca'd frame
  // movsp a1, a8 — the encoding the firmware itself uses (bytes 10 18 00).
  cpu.exec24(0x001810, 0x2000);
  ok(cpu.ar(1) === sp - 0x10, 'a1 became the new stack pointer', `0x${cpu.ar(1).toString(16)}`);
  const moved = [0, 1, 2, 3].map((i) => bus.read32(sp - 0x10 - 16 + i * 4));
  ok(moved.join(',') === spill.join(','), 'the four spill words moved down with the pointer',
    moved.map((v) => v.toString(16)).join(','));
  ok(bus.read32(sp - 16) === spill[0], 'the old spill area is left untouched (nothing to clean up)');

  // Moving the pointer up copies nothing.
  const again = new TinyBus();
  const cpu2 = new XtensaCPU(again);
  cpu2.reset(0x1000);
  cpu2.setAr(1, 0x4000);
  again.write32(0x4000 - 16, 0xaabbccdd);
  cpu2.setAr(8, 0x4100);
  cpu2.exec24(0x001810, 0x2000);
  ok(cpu2.ar(1) === 0x4100, 'a1 moves up');
  ok(again.read32(0x4100 - 16) === 0, 'raising the stack pointer copies no spill words');
}

// ------------------------------------------------------- boot probe (optional)
console.log('== real firmware (only when the image is present) ==');
{
  const bm = process.env.ATS_BM || '/workspace/repos/miniradio/docs/download/bm';
  const fw = process.env.REAL_FW || '/workspace/repos/miniradio/docs/download/GNBD_miniradio_1.2.33_app.bin';
  const part = bm + '/ats-mini-partitions-v4.bin';
  if (!fs.existsSync(fw) || !fs.existsSync(part)) {
    console.log('  SKIP no application image + partition table (set REAL_FW / ATS_BM)');
  } else {
    const soc = new ESP32S3({});
    // The partition table matters: without it LittleFS/NVS fail and the boot
    // path never reaches esp_wifi_init().
    soc.loadFlashSlots({ partitions: new Uint8Array(fs.readFileSync(part)),
      app: new Uint8Array(fs.readFileSync(fw)), boot: 'app' });
    let stop = 'budget';
    try { soc.run(26_500_000); } catch (e) { stop = e.message; }
    const uart = soc.uartText();
    ok(/wifi_init: WiFi RX IRAM OP enabled/.test(uart),
      'esp_wifi_init() gets past the COEX adapter (no callx8 0)', `${soc.cpu.insns} instructions, stop: ${stop}`);
    ok(!/illegal instruction 0x000001/.test(stop), 'no RETW through a0 = 1 in the sprite draw');
  }
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 18: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
