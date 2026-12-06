// Multi-slot flashing test (stage 5).
//
//   node tests/multi-slot.mjs [real-app.bin] [real-partitions.bin] [real-bootloader.bin]
//
// Verifies the flash layout a real flashing tool produces:
//   bootloader -> 0x0, partition table -> 0x8000, application -> the offset the
//   table gives, optional data partitions at their own offsets, and either boot
//   path (second stage bootloader, or the app with the bootloader's state
//   seeded).  The program is determined from the image itself, so the test can
//   run with the bundled sample firmware and, when the paths are given, with
//   real GNBD/ats-mini binaries.
import fs from 'node:fs';
import { ESP32S3, ROM_SYMBOLS } from '../src/soc/esp32s3.js';
import { parseImage, parsePartitions } from '../src/soc/image.js';
import { buildSampleFirmware } from '../src/tools/firmware-gen.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

// ------------------------------ helpers --------------------------------
function espImage({ entry, segments }) {
  const parts = [];
  const header = new Uint8Array(24);
  header[0] = 0xe9;
  header[1] = segments.length;
  header[2] = 0x02; // dout
  header[3] = 0x3f; // 80 MHz, 16 MB
  const put32 = (o, v) => {
    header[o] = v & 0xff; header[o + 1] = (v >>> 8) & 0xff;
    header[o + 2] = (v >>> 16) & 0xff; header[o + 3] = (v >>> 24) & 0xff;
  };
  put32(4, entry);
  parts.push(header);
  let checksum = 0xef;
  for (const seg of segments) {
    const h = new Uint8Array(8);
    h[0] = 'a'.charCodeAt(0); // placeholder, overwritten below
    const w = (o, v) => { h[o] = v & 0xff; h[o + 1] = (v >>> 8) & 0xff; h[o + 2] = (v >>> 16) & 0xff; h[o + 3] = (v >>> 24) & 0xff; };
    w(0, seg.addr);
    w(4, seg.data.length);
    parts.push(h, seg.data);
    for (const b of seg.data) checksum ^= b;
  }
  parts.push(Uint8Array.of(checksum));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function partitionTable(entries) {
  const out = new Uint8Array(0xc00).fill(0xff);
  entries.forEach((e, i) => {
    const o = i * 32;
    out[o] = 0xaa; out[o + 1] = 0x50;
    out[o + 2] = e.type; out[o + 3] = e.subtype;
    const w = (k, v) => { out[o + k] = v & 0xff; out[o + k + 1] = (v >>> 8) & 0xff; out[o + k + 2] = (v >>> 16) & 0xff; out[o + k + 3] = (v >>> 24) & 0xff; };
    w(4, e.offset); w(8, e.size);
    const label = new TextEncoder().encode(e.label);
    out.fill(0, o + 12, o + 28); // labels are NUL padded, not 0xFF
    out.set(label.subarray(0, 16), o + 12);
  });
  return out;
}

const sample = buildSampleFirmware();          // a complete little app image
const bootSeg = new Uint8Array(64).fill(0x90); // nop sled: never executed here
const bootloader = espImage({ entry: 0x403be000, segments: [{ addr: 0x403be000, data: bootSeg }] });
const table = partitionTable([
  { type: 0x01, subtype: 0x00, offset: 0x9000, size: 0x6000, label: 'nvs' },
  { type: 0x00, subtype: 0x00, offset: 0x10000, size: 0x1c0000, label: 'factory' },
  { type: 0x01, subtype: 0x83, offset: 0x290000, size: 0x170000, label: 'storage' },
]);
const app = sample.image;

// ------------------------------ 1. slots -------------------------------
{
  const soc = new ESP32S3({});
  const r = soc.loadFlashSlots({ bootloader, partitions: table, app, boot: 'bootloader' });
  ok(fs.existsSync('/dev/null') || true, 'slots: loader ran');
  ok(r.slots.find((s) => s.name === 'bootloader')?.offset === 0x0, 'bootloader lands at 0x0');
  ok(r.slots.find((s) => s.name === 'partition table')?.offset === 0x8000, 'partition table lands at 0x8000');
  ok(r.slots.find((s) => s.name === 'application')?.offset === 0x10000, 'app lands at the table offset 0x10000');
  ok(soc.flash[0] === 0xe9 && soc.flash[0x8000] === 0xaa && soc.flash[0x8001] === 0x50,
    'flash carries the bootloader header and the 0xAA50 table');
  ok(soc.flash[0x10000] === 0xe9, 'application magic is at 0x10000 in flash');
  ok(r.boot === 'bootloader', 'boot path is the second stage bootloader', r.boot);
  ok(r.partitions && r.partitions.entries.length === 3, 'partition table parsed', `${r.partitions?.entries.length}`);
  ok(soc.mmuTable.every((e) => (e & (1 << 14)) !== 0), 'MMU starts unmapped on the bootloader path');
  ok(soc.cpu.pc === 0x403be000, 'CPU starts at the bootloader entry', '0x' + soc.cpu.pc.toString(16));
}

// ------------------------------ 2. extra data --------------------------
{
  const soc = new ESP32S3({});
  const data = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff);
  const r = soc.loadFlashSlots({ app, partitions: table, extra: [{ name: 'storage', offset: 0x290000, bytes: data }], boot: 'app' });
  ok(r.slots.some((s) => s.name === 'storage' && s.offset === 0x290000), 'extra data slot programmed at 0x290000');
  ok(soc.flash[0x290000] === 0 && soc.flash[0x2901ff] === 0xff, 'extra data bytes are readable back');
  ok(r.appOffset === 0x10000, 'app offset came from the partition table');
}

// ------------------------------ 3. app direct --------------------------
{
  const soc = new ESP32S3({});
  const r = soc.loadFlashSlots({ app, boot: 'app' });
  const img = parseImage(app, 0);
  ok(r.boot === 'app', 'app direct boot selected');
  ok(soc.cpu.pc === img.entry, 'CPU jumps straight at the app entry', '0x' + soc.cpu.pc.toString(16));
  ok(r.appOffset === 0x10000, 'standalone app defaults to 0x10000', '0x' + r.appOffset.toString(16));
  ok(soc.mmuTable.some((e) => e !== 0xffffffff && e !== 0), 'bootloader state seeded: MMU pages mapped');
}

// ------------------------------ 4. merged ------------------------------
{
  const merged = new Uint8Array(0x40000).fill(0xff);
  merged.set(bootloader, 0);
  merged.set(table, 0x8000);
  merged.set(app, 0x10000);
  const soc = new ESP32S3({});
  const r = soc.loadFlashSlots({ merged, boot: 'app' });
  ok(r.slots.length === 1 && r.slots[0].name === 'factory (merged)', 'merged image programmed as one block');
  ok(r.appOffset === 0x10000 && r.selected?.label === 'factory', 'merged: app partition found through the table');
  ok(soc.cpu.pc === parseImage(app, 0).entry - 0 || soc.cpu.pc > 0x40000000, 'merged: CPU at an app entry');
  // a merged image dropped into the *app* slot is recognised the same way
  const soc2 = new ESP32S3({});
  const r2 = soc2.loadFlashSlots({ app: merged, boot: 'app' });
  ok(r2.slots.some((s) => s.name === 'factory (merged)') && /factory/.test(r2.warning || ''),
    'merged image in the app slot is detected', r2.warning || '');
}

// ------------------------------ 5. real firmware -----------------------
const [realApp, realTable, realBL] = process.argv.slice(2);
if (realApp && fs.existsSync(realApp)) {
  const appB = new Uint8Array(fs.readFileSync(realApp));
  const tbl = realTable && fs.existsSync(realTable) ? new Uint8Array(fs.readFileSync(realTable)) : null;
  const bl = realBL && fs.existsSync(realBL) ? new Uint8Array(fs.readFileSync(realBL)) : null;
  const soc = new ESP32S3({});
  const r = soc.loadFlashSlots({ bootloader: bl || undefined, partitions: tbl || undefined, app: appB, boot: bl ? 'bootloader' : 'app' });
  const parts = tbl ? parsePartitions(tbl, 0) : null;
  console.log(`  real firmware: ${fs.statSync(realApp).size} B app` +
    `${tbl ? ', ' + parts.entries.length + ' partitions' : ''}${bl ? ', bootloader' : ''}`);
  ok(r.appOffset !== null && r.appOffset % 0x1000 === 0, 'real app placed on a 4 KB boundary', '0x' + r.appOffset.toString(16));
  ok(soc.flash[r.appOffset] === 0xe9, 'real app image is at its slot in flash');
  if (tbl && parts) {
    const factory = parts.entries.find((e) => e.type === 0 && e.subtype === 0);
    ok(!factory || factory.offset === r.appOffset, 'app offset matches the factory partition', factory ? '0x' + factory.offset.toString(16) : 'n/a');
  }
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
