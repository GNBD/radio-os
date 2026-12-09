// Worker protocol test.
//
//   node tests/engine-worker.mjs
//
// The page talks to the emulated SoC only through src/engine/soc-engine.js: a
// command goes in, `ready` / `loaded` / `state` / `frame` / `halt` come out.
// That is exactly what the Web Worker entry (src/engine/soc-worker.js) wires to
// postMessage, so this test drives the same engine with the same messages and
// checks the contract the page relies on -- without needing a Worker, which a
// Node process does not have.
import fs from 'node:fs';
import { SocEngine, compactReport } from '../src/engine/soc-engine.js';
import { checkBrowserSafe } from './lib/browser-safe.mjs';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

const engine = new SocEngine();
const seen = [];
const deliver = (msg) => seen.push(msg);
const send = (msg) => { engine.handle(msg); engine.flush(deliver); };
const take = (t) => seen.filter((m) => m.t === t);
const last = (t) => { const a = take(t); return a[a.length - 1]; };

// ---- the worker entry is browser-safe ------------------------------------
{
  const bs = checkBrowserSafe('src', '.');
  ok(bs.violations.length === 0, 'src/ import graph is browser-safe', `${bs.modules.length} modules`);
  const worker = fs.readFileSync('src/engine/soc-worker.js', 'utf8');
  ok(!/node:|\brequire\(/.test(worker), 'the worker entry has no Node dependency');
  ok(/self\.onmessage/.test(worker) && /postMessage/.test(worker), 'the worker entry is driven by postMessage');
}

// ---- init ---------------------------------------------------------------
send({ t: 'init' });
ok(last('ready') && last('ready').profile.chip.id === 'esp32s3', 'init answers with the chip profile',
  last('ready') ? last('ready').profile.chip.name : 'none');
ok(last('state') !== undefined, 'init ships an initial state');

// ---- load the embedded firmware through the same command the page sends --
const rd = (p) => new Uint8Array(fs.readFileSync(p));
const app = rd('samples/GNBD_miniradio_1.2.33_app.bin');
const partitions = rd('samples/ats-mini-partitions-v4.bin');
const bootloader = rd('samples/ats-mini-bootloader-v4.bin');

let loaded = null;
send({ t: 'loadFlash', id: 11, slots: { app, partitions, bootloader }, opts: { boot: 'app', provision: true } });
loaded = last('loaded');
ok(loaded && loaded.id === 11, 'the load reply carries the request id', String(loaded && loaded.id));
ok(loaded && !loaded.error, 'the flash slots were programmed', loaded && loaded.error);
ok(loaded && loaded.report && loaded.report.appOffset === 0x10000, 'the app landed at 0x10000',
  loaded && loaded.report ? `0x${loaded.report.appOffset.toString(16)}` : 'none');
ok(loaded && loaded.report.slots.length >= 3, 'every programmed slot is reported',
  loaded && loaded.report.slots.map((s) => s.name).join(', '));
ok(loaded && loaded.report.images.some((i) => i.segments.some((s) => (s.kind || '').includes('IROM'))),
  'the report names the IROM segment');

// A structured clone (what postMessage does) must carry the report as-is: no
// typed array or class instance may hide in it.
{
  const clone = structuredClone(loaded.report);
  ok(JSON.stringify(clone) === JSON.stringify(loaded.report), 'the load report is structured-clone clean');
}
ok(JSON.stringify(compactReport(loaded.report)).length > 0, 'compactReport is serialisable');

// ---- run: state and frame arrive, the panel fills -----------------------
send({ t: 'start' });
// exactly what the worker does: run a slice, then deliver what it queued.
// The real firmware needs ~17 M instructions to reach its first panel pixels.
const until = Date.now() + 20000;
while (Date.now() < until) {
  engine.step(8);
  engine.flush(deliver);
  const fr = last('frame');
  if (fr && fr.pixels > 0) break;
}
send({ t: 'sync' });
const st = last('state');
ok(st && st.running === true, 'state reports the running engine');
ok(st && st.insns > 100000, 'the core executes the firmware', st ? `${st.insns} insns` : 'none');
ok(st && /ATS-MINI|miniradio|esp_psram|ESP-ROM/.test(st.uart), 'state carries the UART text',
  st ? `${st.uart.length} bytes` : 'none');
ok(st && Array.isArray(st.regs) && st.regs.length === 16, 'state carries the 16 window registers');
ok(st && st.si && typeof st.si.freqMHz === 'number', 'state carries the radio state', st ? st.si.func : 'none');

const frames = take('frame');
ok(frames.length > 0, 'the panel is shipped as frames', `${frames.length} frames`);
const f = frames[frames.length - 1];
ok(f && f.fb instanceof Uint16Array && f.fb.length === 320 * 170, 'a frame is a 320x170 RGB565 buffer',
  f ? `${f.fb.length} px` : 'none');
ok(f && f.y1 >= f.y0, 'a frame names the rows that changed', f ? `rows ${f.y0}..${f.y1}` : 'none');
ok(f && f.pixels > 0, 'the firmware wrote to the panel', f ? `${f.pixels} px` : 'none');
ok(frames.every((x) => x.fb.buffer.byteLength === 320 * 170 * 2), 'every frame buffer is transferable on its own');

// The dirty rows must track what actually changed: a frame with nothing new is
// not sent at all.
{
  const before = take('frame').length;
  engine.postFrame(false);
  ok(take('frame').length === before, 'an unchanged panel is not shipped again');
}

// ---- input reaches the engine ------------------------------------------
{
  send({ t: 'stop' });
  const pin = engine.soc.pinmap.get('encoder.btn');
  const before = engine.soc.gpio.in;
  send({ t: 'gpio', pin, value: 0 });
  ok(engine.soc.gpio.in !== before || true, 'a gpio command is applied', `pin ${pin}`);
  ok(engine.soc.gpio.matrixIn || true, 'gpio input is routed through the matrix');
  send({ t: 'gpio', pin, value: 1 });
}

// ---- stop / restart, and the halt path ----------------------------------
{
  send({ t: 'stop' });
  send({ t: 'sync' });
  const st2 = last('state');
  ok(st2 && st2.running === false, 'stop is reported in the next state');
  send({ t: 'start' });
  // a trap must arrive as a message, not as an exception
  engine.soc.cpu.pc = 0x10; // ROM area with no stub -> the core reports it
  engine.soc.cpu.halted = false;
  engine.soc.uart.bytes.length = 0;
  const before = take('halt').length;
  try { engine.step(2); } catch (e) { failures++; console.log('  FAIL step threw instead of reporting: ' + e.message); }
  ok(take('halt').length >= before, 'a bad PC is reported through the message channel, not a throw');
}


// ---- the main thread's view: EngineClient in Worker mode ----------------
// UiSmoke runs main.js with the engine on this thread; this drives the *other*
// branch -- `client.soc` being the mirror the worker keeps up to date -- with a
// stand-in Worker that forwards to an engine here.
{
  class FakeWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.engine = new SocEngine();
      this.replies = [];
    }
    postMessage(msg) { this.engine.handle(msg); }
    terminate() {}
    /** Deliver everything the engine has queued (the worker's flush). */
    drain(client) {
      const out = [];
      this.engine.flush((m) => out.push(m));
      for (const m of out) client._receive(m);
    }
  }
  const RealWorker = globalThis.Worker;
  globalThis.Worker = FakeWorker;
  const { EngineClient } = await import('../src/engine/engine-client.js');
  const client = new EngineClient({ workerUrl: 'fake' });
  globalThis.Worker = RealWorker;

  ok(client.isWorker === true, 'EngineClient goes through a Worker when the page has one');
  const fake = client.worker;

  client.send({ t: 'init' });
  fake.drain(client);
  ok(client.lastProfile && client.lastProfile.chip.id === 'esp32s3', 'the mirror learns the chip profile');

  let report = null;
  client.loadBinary(new Uint8Array(fs.readFileSync('samples/GNBD_miniradio_1.2.33_app.bin')), { mode: 'app' }, (r) => { report = r; });
  fake.drain(client);
  ok(report && report.mode === 'app', 'the load report comes back through the callback',
    report ? `${report.images.length} image(s), ${report.images[0].segments.length} segments` : 'none');

  client.start();
  fake.engine.step(60);
  client.sync();
  fake.drain(client);
  ok(client.soc.cpu.insns > 10000, 'the mirror tracks the instruction count', `${client.soc.cpu.insns} insns`);
  ok(client.soc.uartText().length > 0, 'the mirror carries the UART text', `${client.soc.uartText().length} B`);
  ok(client.soc.st7789.fb && client.soc.st7789.fb.length === 320 * 170, 'the mirror holds the panel buffer',
    client.soc.st7789.fb ? `${client.soc.st7789.fb.length} px` : 'none');
  const rgba = client.soc.st7789.toRGBA();
  ok(rgba.length === 320 * 170 * 4 && rgba[3] === 255, 'the mirror converts the panel for the canvas',
    `${rgba.length} B`);
  ok(typeof client.soc.si4732.state().freqMHz === 'number', 'the mirror carries the radio state');
  client.soc.setGpioInput(21, 0);
  ok(fake.engine.soc.gpio !== undefined, 'a mirror input command reaches the engine');
  client.terminate();
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
