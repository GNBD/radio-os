// Stage 23: the LSAI displacement is 8 bits, so LovyanGFX's textWidth() works
// and the firmware's own layout comes out on the panel.
//
//   node tests/stage23.mjs
//
// Stage 22's frame was readable but the layout was wrong: `MHz` sat on top of
// `97.50`, the header's `VOL 40 BRT 100` was clipped to `VO` at the right edge,
// and the parameter column read `A100K` / `+A4M` / `-60FF` instead of
// `BW AUTO ST 100K` / `BFO +0 AGC AUTO SM 4` / `AFC -- AVC 63 SQ OFF`.
//
// The cause was one instruction field.  LSI/SSI (opcode 3, LSAI) carry the same
// 8-bit displacement as the RRI8 load/store family, scaled by 4 -- objdump
// shows `lsi f0, a7, 152` encoded with imm8 = 0x26 and `lsi f2, a0, 0x100`
// with imm8 = 0x40.  The emulator decoded only {op2[0], op1}, so the range
// stopped at 124 bytes and every displacement >= 128 wrapped to `off - 128`.
// LGFX keeps TextStyle inside LGFXBase, so `int32_t sx = 65536 *
// _text_style.size_x;` became `lsi f0, a7, 152` -> address `a7 + 24`, a field
// that is zero: size_x read as 0.0, sx became 0, and every `textWidth()` in
// draw_string()/text_width() returned 0.  The firmware then did what its own
// source says: right-aligned/centred labels started at their anchor instead of
// ending there (header status at x = 312), `adv_kv()` advanced `x` by 0 so each
// label/value pair landed on the same pixels, and the frequency unit was placed
// at `x + 6 + 0`.
//
// Glyphs were always correct because IFont::drawChar() returns its advance --
// `fontWidth * sx >> 16` with the style pointer already biased to &_text_style,
// i.e. small offsets (`lsi f0, a7, 12`) that the old decode got right.  That is
// why the broken frame was readable but piled up.
import fs from 'node:fs';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { XtensaCPU } from '../src/cpu/xtensa.js';

let pass = 0;
const fails = [];
const ok = (cond, msg, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`); }
  else { fails.push(msg); console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); }
};

// ---------------------------------------------------------------------------
console.log('== LSAI (LSI/SSI) displacement is the full RRI8 8-bit field ==');
{
  const mem = new Map();
  const bus = {
    read8: () => 0, read16: () => 0,
    read32(a) { return mem.get(a >>> 0) || 0; },
    write8() {}, write16() {},
    write32(a, v) { mem.set(a >>> 0, v >>> 0); },
  };
  const cpu = new XtensaCPU(bus);
  const base = 0x3fcf0000;

  // 0x260703 = lsi f0, a7, 152   (imm8 0x26 * 4)
  mem.set(base + 152, 0x40200000); // 2.5f
  mem.set(base + 24, 0x41200000);  // 10.0f -- what the 5-bit decode hit
  cpu.setAr(7, base);
  cpu.exec24(0x260703, 0);
  ok(cpu.frBits(0) === 0x40200000, 'lsi f0, a7, 152 reads a7+152 (not a7+24)', `0f${cpu.frBits(0).toString(16)}`);

  // 0x400023 = lsi f2, a0, 0x100
  mem.set(base + 0x100, 0xbf800000); // -1.0f
  cpu.setAr(0, base);
  cpu.exec24(0x400023, 0);
  ok(cpu.frBits(2) === 0xbf800000, 'lsi f2, a0, 0x100 reads a0+256', `0f${cpu.frBits(2).toString(16)}`);

  // 0x264703 = ssi f0, a7, 152 -- the store side must agree
  cpu.setFrBits(0, 0x40a00000); // 5.0f
  cpu.exec24(0x264703, 0);
  ok(mem.get(base + 152) === 0x40a00000, 'ssi f0, a7, 152 writes a7+152', `0f${(mem.get(base + 152) >>> 0).toString(16)}`);

  // The old decode was right below 128 bytes; that still has to hold.
  // 0x1d0203 = lsi f0, a2, 116
  mem.set(base + 116, 0x3f000000);
  cpu.setAr(2, base);
  cpu.exec24(0x1d0203, 0);
  ok(cpu.frBits(0) === 0x3f000000, 'lsi f0, a2, 116 still reads a2+116', `0f${cpu.frBits(0).toString(16)}`);

  // DrawChar's own style reads are small offsets off &_text_style.
  // 0x020703 = lsi f0, a7, 8 (imm8 = 2), 0x030703 = lsi f0, a7, 12
  cpu.setAr(7, base + 144);
  mem.set(base + 144 + 8, 0x3f800000);
  cpu.exec24(0x020703, 0);
  ok(cpu.frBits(0) === 0x3f800000, 'lsi f0, a7, 8 through &_text_style is unchanged', `0f${cpu.frBits(0).toString(16)}`);
}

// ---------------------------------------------------------------------------
const bm = process.env.ATS_BM || '/workspace/repos/miniradio/docs/download/bm';
const fw = process.env.REAL_FW || '/workspace/repos/miniradio/docs/download/GNBD_miniradio_1.2.33_app.bin';
const part = bm + '/ats-mini-partitions-v4.bin';
if (!fs.existsSync(fw) || !fs.existsSync(part)) {
  console.log('  SKIP no application image + partition table (set REAL_FW / ATS_BM)');
} else {
  console.log('== real firmware: the radio page is laid out the way ui_dx draws it ==');
  const soc = new ESP32S3({});
  for (const role of ['encoder.btn', 'encoder.a', 'encoder.b']) soc.setGpioInput(soc.pinmap.get(role), 1);
  soc.loadFlashSlots({
    partitions: new Uint8Array(fs.readFileSync(part)),
    app: new Uint8Array(fs.readFileSync(fw)),
    boot: 'app',
    provision: true,
  });
  let stop = 'budget';
  try { soc.run(21_500_000); } catch (e) { stop = e.message; }
  ok(stop === 'budget', 'the run reaches the drawn radio page without trapping', stop);

  const lcd = soc.st7789;
  const W = lcd.width, H = lcd.height;
  const px = lcd.toRGBA();
  // Text is white (UI_FG) or grey (UI_MUTED); both are far brighter than the
  // 0x0862 background and the 0x191821 panel fill.
  const lit = (x, y) => {
    const i = (y * W + x) * 4;
    return px[i] + px[i + 1] + px[i + 2] > 330;
  };
  /** Column spans that hold at least one lit pixel inside [y0, y1). */
  const spans = (y0, y1, x0 = 0, x1 = W) => {
    const out = [];
    let s = -1;
    for (let x = x0; x < x1; x++) {
      let on = false;
      for (let y = y0; y < y1 && !on; y++) if (lit(x, y)) on = true;
      if (on && s < 0) s = x;
      if (!on && s >= 0) { out.push([s, x - 1]); s = -1; }
    }
    if (s >= 0) out.push([s, x1 - 1]);
    return out;
  };
  const spanEnd = (sp) => (sp.length ? sp[sp.length - 1][1] : -1);

  // ---- frequency: 97.50 then MHz, side by side -------------------------
  const freq = spans(40, 68, 0, 200);
  // The unit's glyphs sit in the same band; the digits stop before them.
  const unit = spans(48, 66, 76, 140);
  ok(freq.length >= 5, 'the frequency digits are drawn', `${freq.length} column runs`);
  const digitEnd = spanEnd(spans(40, 68, 0, 78));
  ok(digitEnd > 60 && digitEnd < 78, 'the digits end before the unit column', `x<=${digitEnd}`);
  ok(unit.length >= 3 && unit[0][0] >= digitEnd + 3,
    'MHz starts after the digits, not on top of them', `MHz at x=${unit[0]?.[0]}`);
  // Old frame: the unit landed at x≈13 because textWidth("97.50") was 0.
  ok(unit[0][0] >= 76, 'the unit is offset by textWidth(97.50), not by 0', `x=${unit[0][0]}`);

  // ---- header status: VOL/BRT fully inside the panel --------------------
  const status = spans(23, 33, 190, W);
  ok(status.length >= 10, 'the VOL/BRT status line is drawn as glyphs', `${status.length} runs`);
  ok(status[0][0] <= 240, 'the status line starts at its widget anchor (not at the right edge)',
    `x=${status[0][0]}`);
  ok(spanEnd(status) >= 300 && spanEnd(status) <= 316,
    'the status line ends inside the panel (no clipped "VO")', `x=${spanEnd(status)}`);

  // ---- parameter column: three full label/value lines -------------------
  for (const [y0, y1, label] of [[74, 82, 'BW AUTO ST 100K'], [90, 98, 'BFO/AGC/SM'], [106, 114, 'AFC/AVC/SQ']]) {
    const sp = spans(y0, y1, 176, W);
    ok(sp.length > 0 && sp[0][0] === 180, `${label} starts at x=180`, `x=${sp[0]?.[0]}`);
    ok(spanEnd(sp) >= 255, `${label} is drawn at full width (width() > 0)`, `x<=${spanEnd(sp)}`);
    ok(spanEnd(sp) <= 316, `${label} stays inside the panel`, `x<=${spanEnd(sp)}`);
  }
  const line1 = spans(74, 82, 176, W);
  ok(line1.length >= 12, 'line 1 carries every glyph of the string', `${line1.length} column runs`);
  // The old frame drew 5 glyphs (29 px) because each kv pair collapsed onto
  // the same x; a spacing gap must exist between the label and its value.
  const gaps = [];
  for (let i = 1; i < line1.length; i++) gaps.push(line1[i][0] - line1[i - 1][1]);
  ok(Math.max(...gaps) >= 5, 'label and value are separated (adv_kv advanced x)', `max gap ${Math.max(...gaps)}px`);

  // ---- the panel is the state the firmware drew ------------------------
  const st = soc.si4732.state();
  ok(Math.abs(st.freqMHz - 97.5) < 1e-6, 'the drawn frame belongs to 97.50 MHz', `${st.freqMHz} MHz`);
  ok(lcd.pixelsWritten === 246_500, 'page_radio() painted the whole panel once', `${lcd.pixelsWritten} px`);
}

console.log(fails.length ? `\n${fails.length} FAILED` : `\nstage 23: ${pass} passed`);
process.exit(fails.length ? 1 : 0);
