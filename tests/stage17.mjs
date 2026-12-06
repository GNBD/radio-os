// Stage 17: the CPU/SoC fixes that let the real firmware reach display_init()
// and drive the panel.
//
//   node tests/stage17.mjs
//
// Each block pins one bug that the real image (`GNBD_miniradio_1.2.33_app.bin`)
// actually walked into, in the order it met them:
//
//  1. CALL0 cleared PS.CALLINC.  ESP-IDF's UserExceptionVector runs
//     `call0 _xt_user_exc`, so a level-1 interrupt taken just before a task's
//     first `entry` saved PS=0x40021 (CALLINC=0) into the TCB frame; the
//     resumed `entry a1, 48` rotated by zero blocks, ipc_task read its argument
//     as 0 and tripped `assert(cpuid == xPortGetCoreID())`.
//  2. SUBX2/4/8 had their operands swapped.  GCC builds `x*7` as
//     `subx8 a, a, a`; with (AR[t] - AR[s]<<3) that came out as -7x and
//     esp_random()'s 254*7-cycle entropy window became 0xFFFFF90E cycles.
//  3. LSI/SSI used only the 4-bit op1 field for the displacement, so every
//     offset >= 64 wrapped by -64 bytes: the float stores that initialise a
//     panel config landed on the function-pointer table below it and LGFX
//     called 85.0f as a function.
//  4. LCD_CAM's register map was four bytes off (LCD_USER at 0x18, INT_RAW at
//     0x6c).  The real driver writes LCD_START to 0x14 and polls TRANS_DONE
//     at 0x6c, so it spun on a transfer that never started.
//  5. GDMA IN_LINK holds only the 20 least significant bits of the descriptor
//     address; taking the written word as the address read zeros.
//  6. The libgcc 64-bit shift stubs threw ("bigint >> number") and the ROM
//     stub wrapper swallows exceptions, so every 64-bit shift returned 0 —
//     `mask & (1ULL << gpio_num)` failed for GPIO 38 and display_init()
//     stopped at the backlight.
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { XtensaCPU, SREG, PS_CALLINC, PS_CALLINC_SHIFT } from '../src/cpu/xtensa.js';
import { LCD_CAM, LCD_USER } from '../src/peripherals/lcd-cam.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

class TinyBus {
  constructor() { this.mem = new Uint8Array(0x10000); this.interruptPending = () => 0; }
  read8(a) { return this.mem[a & 0xffff]; }
  read16(a) { return this.read8(a) | (this.read8(a + 1) << 8); }
  read32(a) { return (this.read16(a) | (this.read16(a + 2) << 16)) >>> 0; }
  write8(a, v) { this.mem[a & 0xffff] = v & 0xff; }
  write16(a, v) { this.write8(a, v); this.write8(a + 1, v >> 8); }
  write32(a, v) { this.write16(a, v); this.write16(a + 2, v >>> 16); }
  isBacked() { return true; }
}
const mkCpu = () => { const c = new XtensaCPU(new TinyBus()); c.reset(0x1000); return c; };

// ---------------------------------------------------------------- CALL0
console.log('== CALL0/CALLX0 leave PS.CALLINC alone; CALL4/8/12 set it ==');
{
  const cpu = mkCpu();
  cpu.setSreg(SREG.PS, 0x50020); // WOE | CALLINC=1 | UM
  const before = cpu.ps >>> 0;
  cpu.call(0, 0x2000, 0x1010);   // CALL0
  ok(((cpu.ps >>> 0) & PS_CALLINC) === (before & PS_CALLINC),
    'CALL0 keeps PS.CALLINC (the window increment belongs to the pending ENTRY)', `ps=0x${cpu.ps.toString(16)}`);
  ok(cpu.ar(0) === 0x1010, 'CALL0 stores the plain return address in a0');

  cpu.setSreg(SREG.PS, 0x40020);
  cpu.call(2, 0x3000, 0x1020);   // CALL8
  ok(((cpu.ps >>> PS_CALLINC_SHIFT) & 3) === 2, 'CALL8 sets CALLINC=2', `ps=0x${cpu.ps.toString(16)}`);
  ok(((cpu.ar(8) >>> 30) & 3) === 2, 'CALL8 writes its increment into a8[31:30]');

  cpu.setSreg(SREG.PS, 0x50020);
  cpu.call(0, 0x4000, 0x1030);   // CALLX0
  ok(((cpu.ps >>> 16) & 3) === 1, 'CALLX0 also keeps CALLINC');
}

// ---------------------------------------------------------------- SUBX
console.log('== SUBX2/4/8 shift S and subtract T ==');
{
  const cpu = mkCpu();
  // subx8 a10, a10, a10  == x*7   (the GCC idiom esp_random() relies on)
  const W = 0xF0AAA0; // op0=0 op1=0 op2=0xf r=10 s=10 t=10
  cpu.setAr(10, 1);
  cpu.exec24(W, 0);
  ok(cpu.ar(10) === 7, 'subx8 a10,a10,a10 turns 1 into 7', `${cpu.ar(10)}`);
  cpu.setAr(3, 5); cpu.setAr(4, 2);
  cpu.exec24(0xE03340, 0); // subx4 a3, a3, a4
  ok(cpu.ar(3) === ((5 << 2) - 2), 'subx4 computes (aS<<2) - aT', `${cpu.ar(3)}`);
  cpu.setAr(1, 3); cpu.setAr(2, 1);
  cpu.exec24(0xD01120, 0); // subx2 a1, a1, a2
  ok(cpu.ar(1) === ((3 << 1) - 1), 'subx2 computes (aS<<1) - aT', `${cpu.ar(1)}`);
}

// ---------------------------------------------------------------- LSI/SSI
console.log('== LSI/SSI displacement is 5 bits {op2[0], op1}, scaled by 4 ==');
{
  const cpu = mkCpu();
  const bus = cpu.bus;
  cpu.setAr(2, 0x1000);
  bus.write32(0x1000 + 116, 0x3f800000);
  bus.write32(0x1000 + 52, 0x40000000);
  cpu.exec24(0x1D0203, 0); // lsi f0, a2, 116
  ok(cpu.frBits(0) === 0x3f800000, 'lsi f0, a2, 116 loads a2+116 (not a2+52)',
    `0x${cpu.frBits(0).toString(16)}`);
  cpu.setFrBits(1, 0xc0000000);
  cpu.exec24(0x1D4213, 0); // ssi f1, a2, 116
  ok(bus.read32(0x1000 + 116) === 0xc0000000, 'ssi f1, a2, 116 stores at a2+116');
  cpu.exec24(0x0D0203, 0); // lsi f0, a2, 52
  ok(cpu.frBits(0) === 0x40000000, 'lsi f0, a2, 52 still uses the low four bits only');
}

// ---------------------------------------------------------------- FPU
console.log('== Xtensa single-precision FP subset ==');
{
  const cpu = mkCpu();
  cpu.setAr(2, 0x40000000);
  cpu.exec24(0xFA0250, 0); // wfr f0, a2
  ok(cpu.frBits(0) === 0x40000000, 'WFR moves bits, not values');
  cpu.exec24(0xFA2040, 0); // rfr a2, f0
  ok(cpu.ar(2) === 0x40000000, 'RFR moves the same bits back');

  cpu.setFf(3, 2.5); cpu.setFf(4, 4.0);
  cpu.exec24(0x0A2340, 0); // add.s f2, f3, f4
  ok(cpu.fr(2) === 6.5, 'add.s', `${cpu.fr(2)}`);
  cpu.setFf(12, 2); cpu.setFf(13, 3); cpu.setFf(11, 1);
  cpu.exec24(0x4ABCD0, 0); // madd.s f11, f12, f13
  ok(cpu.fr(11) === 7, 'madd.s f11 = f12*f13 + f11', `${cpu.fr(11)}`);

  cpu.setAr(7, 200);
  cpu.exec24(0xDA2720, 0); // ufloat.s f2, a7, 2
  ok(cpu.fr(2) === 50, 'ufloat.s divides by 2^imm', `${cpu.fr(2)}`);
  cpu.setFf(4, 2.9);
  cpu.exec24(0xEA9400, 0); // utrunc.s a9, f4, 0
  ok(cpu.ar(9) === 2, 'utrunc.s truncates', `${cpu.ar(9)}`);

  cpu.setFf(1, 5); cpu.setFf(2, 5);
  cpu.exec24(0x2B0120, 0); // oeq.s b0, f1, f2
  ok(cpu.bregs[0] === 1, 'oeq.s sets a BOOLEAN register');
  cpu.exec24(0xCB1200, 0); // movf.s f1, f2, b0 (b0 true → move)
  ok(cpu.fr(1) === 5, 'movf.s moves when the boolean is true');
}

// ---------------------------------------------------------------- LCD_CAM
console.log('== LCD_CAM register map (LCD_USER 0x14, INT_ST 0x6c) ==');
{
  ok(LCD_CAM.LCD_USER === 0x14 && LCD_CAM.LCD_MISC === 0x18 && LCD_CAM.LCD_CTRL === 0x1c,
    'LCD_USER/LCD_MISC/LCD_CTRL are at 0x14/0x18/0x1c');
  ok(LCD_CAM.LC_DMA_INT_ENA === 0x64 && LCD_CAM.LC_DMA_INT_RAW === 0x68 &&
     LCD_CAM.LC_DMA_INT_ST === 0x6c && LCD_CAM.LC_DMA_INT_CLR === 0x70,
    'the DMA interrupt set is at 0x64/0x68/0x6c/0x70');
  ok(LCD_USER.START === (1 << 27) && LCD_USER.CMD === (1 << 26) && LCD_USER.DOUT === (1 << 24),
    'LCD_START is bit 27, LCD_CMD bit 26, LCD_DOUT bit 24');

  const soc = new ESP32S3({});
  const cam = soc.lcdCam;
  // A 2-pixel descriptor chain in DRAM, the way esp_lcd builds one.
  const desc = 0x3fceb638, buf = 0x3fcec000;
  const bytes = [0x12, 0x34, 0x56, 0x78];
  for (let i = 0; i < bytes.length; i++) soc.write8(buf + i, bytes[i]);
  soc.write32(desc, (4 | (4 << 12) | (1 << 28) | (1 << 31)) >>> 0);
  soc.write32(desc + 4, buf);
  soc.write32(desc + 8, 0);
  // IN_LINK carries only the low 20 bits of the address.
  cam.writeGdma(0x80, desc & 0xfffff); // channel 1
  ok(cam.gdmaLink === desc, 'IN_LINK rebuilds the 20-bit address into DRAM',
    `0x${cam.gdmaLink.toString(16)}`);

  cam.write(0x64, 0x2);                       // INT_ENA: TRANS_DONE
  cam.write(LCD_CAM.LCD_CMD_VAL, 0x2c);       // RAMWR
  cam.write(LCD_CAM.LCD_USER, LCD_USER.START | LCD_USER.CMD | LCD_USER.DOUT | LCD_USER.UPDATE);
  ok(cam.transfers === 1, 'one LCD_START ran one transfer');
  ok(cam.bytesSent === 4, 'the GDMA chain pushed every byte', `${cam.bytesSent}`);
  ok((cam.read(LCD_CAM.LC_DMA_INT_ST) & 2) === 2,
    'LC_DMA_INT_ST (0x6c) bit 1 reports TRANS_DONE — the bit the driver polls');
  ok((cam.read(LCD_CAM.LCD_USER) & LCD_USER.START) === 0, 'LCD_START self-clears');
  ok(cam.state.lastCmd === 0x2c, 'the command phase carried RAMWR');

  // LCD_CMD_2_CYCLE_EN must not put a second byte on an 8-bit bus: the extra
  // 0x00 shifted every CASET/RASET argument by one byte and the panel windows
  // became 1-pixel strips.
  const before = cam.transfers;
  cam.write(LCD_CAM.LCD_CMD_VAL, 0x2a);
  cam.write(LCD_CAM.LCD_USER, LCD_USER.START | LCD_USER.CMD | (1 << 31));
  ok(cam.state.lastCmd === 0x2a, 'a 2-cycle command sends one command byte');
  ok(cam.transfers === before + 1, 'and still counts as one transfer');
}

// ---------------------------------------------------------------- shifts
console.log('== libgcc 64-bit shift stubs ==');
{
  const soc = new ESP32S3({});
  const cpu = soc.cpu;
  cpu.setAr(2, 0x3fcc75d8); cpu.setAr(3, 1); cpu.setAr(4, 4);
  soc.beforeStep(Object.assign(cpu, { pc: 0x400023d0 })); // __lshrdi3
  ok(cpu.ar(2) === 0x13fcc75d && cpu.ar(3) === 0,
    '__lshrdi3(0x1_3fcc75d8, 4) === 0x13fcc75d', `0x${cpu.ar(3).toString(16)}_${cpu.ar(2).toString(16)}`);
  ok((soc.stubErrors || 0) === 0, 'no ROM stub threw');
  // `mask & (1ULL << 38)` — the LEDC gpio check that stopped the backlight
  cpu.setAr(2, 1); cpu.setAr(3, 0); cpu.setAr(4, 38);
  soc.beforeStep(Object.assign(cpu, { pc: 0x400021b4 })); // __ashldi3
  ok(cpu.ar(2) === 0 && cpu.ar(3) === 0x40, '1ULL << 38 is 0x00000040_00000000',
    `0x${cpu.ar(3).toString(16)}_${cpu.ar(2).toString(16)}`);
}

// ---------------------------------------------------------------- RNG
console.log('== RNG_DATA_REG changes on every read ==');
{
  const soc = new ESP32S3({});
  const a = soc.read32(0x6003507c), b = soc.read32(0x6003507c), c = soc.read32(0x6003507c);
  ok(a !== b && b !== c && a !== 0 && b !== 0, 'successive reads differ and are non-zero',
    `0x${a.toString(16)}, 0x${b.toString(16)}, 0x${c.toString(16)}`);
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 17: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
