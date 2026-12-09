// Worker-thread test: run src/engine/soc-worker.js in a real thread.
//
//   node tests/worker-thread.mjs
//
// tests/engine-worker.mjs drives the engine directly; this runs the actual
// worker entry point in a Node worker thread (tests/lib/worker-host.mjs gives
// it the `self` surface a browser worker has).  What it proves is the thing the
// page depends on and the reason for the Worker at all: the emulated core keeps
// executing in the background while the main thread stays free, and a message
// sent while it is busy -- an encoder detent, a button, a file drop -- is
// answered promptly instead of waiting for the firmware to finish a boot.
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

const worker = new Worker(new URL('./lib/worker-host.mjs', import.meta.url), { type: 'module' });

// ---- a tiny request/response helper over the worker ---------------------
const inbox = [];
const waiters = [];
worker.on('message', (msg) => {
  inbox.push(msg);
  for (let i = waiters.length - 1; i >= 0; i--) {
    if (waiters[i].match(msg)) { const w = waiters.splice(i, 1)[0]; w.resolve(msg); }
  }
});

function next(match, timeoutMs = 8000) {
  for (let i = 0; i < inbox.length; i++) {
    if (match(inbox[i])) return Promise.resolve(inbox.splice(i, 1)[0]);
  }
  return new Promise((resolve, reject) => {
    const w = { match, resolve };
    waiters.push(w);
    setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i >= 0) { waiters.splice(i, 1); reject(new Error('timeout waiting for a message')); }
    }, timeoutMs);
  });
}

const rd = (p) => new Uint8Array(fs.readFileSync(p));

try {
  // ---- init ------------------------------------------------------------
  const initT0 = Date.now();
  worker.postMessage({ t: 'init' });
  const ready = await next((m) => m.t === 'ready', 10000);
  ok(ready.profile.chip.id === 'esp32s3', 'the worker answers init', `${Date.now() - initT0} ms`);

  // ---- load the real firmware through the worker ----------------------
  const app = rd('samples/GNBD_miniradio_1.2.33_app.bin');
  const partitions = rd('samples/ats-mini-partitions-v4.bin');
  const bootloader = rd('samples/ats-mini-bootloader-v4.bin');
  worker.postMessage({ t: 'loadFlash', id: 7, slots: { app, partitions, bootloader }, opts: { boot: 'app', provision: true } });
  const loaded = await next((m) => m.t === 'loaded', 15000);
  ok(loaded.id === 7 && loaded.report && loaded.report.appOffset === 0x10000,
    'the worker programmed the flash and reported it',
    loaded.error || `app 0x${loaded.report.appOffset.toString(16)}`);
  // the copies stayed usable on this side (no transfer of the caller's buffers)
  ok(app.length > 1000 && app[0] === 0xe9, 'the page keeps its own copy of the images', `${app.length} B`);

  // ---- run, and prove the main thread is not blocked ------------------
  worker.postMessage({ t: 'start' });
  const busyT0 = Date.now();
  const state = await next((m) => m.t === 'state' && m.insns > 500000, 20000);
  ok(state.insns > 500000, 'the worker is executing the firmware', `${state.insns.toLocaleString()} insns`);

  // A message posted while the core is running must come back quickly: the
  // worker's loop yields between slices, so input is not queued behind a boot.
  // The snapshot echoes the id of the `sync` that asked for it, which is what
  // makes "the answer to *this* request" measurable.
  const syncT0 = Date.now();
  worker.postMessage({ t: 'sync', id: 'probe' });
  const sync = await next((m) => m.t === 'state' && m.id === 'probe', 3000);
  const syncMs = Date.now() - syncT0;
  ok(syncMs < 400, 'a message sent mid-boot is answered without waiting for the boot', `${syncMs} ms`);
  ok(sync.insns > 0, 'and the answer is a live snapshot', `${sync.insns.toLocaleString()} insns`);

  // ---- a frame arrives, as a structured clone of an RGB565 buffer ------
  const frame = await next((m) => m.t === 'frame' && m.fb && m.fb.length === 320 * 170, 8000);
  ok(frame.width === 320 && frame.height === 170, 'frames come back as 320x170 RGB565',
    `${frame.fb.constructor.name} ${frame.y0}..${frame.y1}`);

  // ---- encoder input is accepted while running ------------------------
  worker.postMessage({ t: 'gpio', pin: 21, value: 0 });
  worker.postMessage({ t: 'gpio', pin: 21, value: 1 });
  worker.postMessage({ t: 'sync', id: 'after-gpio' });
  const after = await next((m) => m.t === 'state' && m.id === 'after-gpio', 4000);
  ok(after.running === true, 'the engine kept running through the input');

  // ---- the panel fills up (the boot reaches its first pixels) ---------
  const until = Date.now() + 25000;
  let pixels = 0;
  while (Date.now() < until) {
    const f = await next((m) => m.t === 'frame' && m.pixels > 0, 6000).catch(() => null);
    if (f) { pixels = f.pixels; break; }
  }
  ok(pixels > 0, 'the firmware drew on the panel inside the worker', `${pixels} px`);

  // ---- stop -----------------------------------------------------------
  worker.postMessage({ t: 'stop' });
  worker.postMessage({ t: 'sync', id: 'stopped' });
  const stopped = await next((m) => m.t === 'state' && m.id === 'stopped', 4000);
  ok(stopped.running === false, 'the engine reports the stop');
  const insnsAtStop = stopped.insns;
  await new Promise((r) => setTimeout(r, 250));
  worker.postMessage({ t: 'sync', id: 'later' });
  const later = await next((m) => m.t === 'state' && m.id === 'later', 4000);
  ok(later.insns === insnsAtStop, 'a stopped engine executes nothing', `${later.insns} insns`);
} catch (e) {
  failures++;
  console.log('  FAIL ' + (e && e.message ? e.message : e));
} finally {
  await worker.terminate();
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
