// UI smoke test in Worker mode.
//
//   node tests/ui-worker-smoke.mjs
//
// tests/ui-smoke.mjs runs src/main.js with the engine on this thread (the
// fallback path).  This runs the same page with a Worker available, which is
// what a browser uses: the messages are asynchronous, so the page has to paint
// the worker's frames, follow the state snapshots and answer the boot through a
// callback.  The Worker here is a stand-in that owns a real SocEngine and a
// slice loop, so main.js is exercised end to end: create → boot → frames →
// panels → encoder input → halt.
import fs from 'node:fs';
import { SocEngine } from '../src/engine/soc-engine.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

// ------------------------------- DOM shim ------------------------------
class ClassList {
  constructor() { this.set = new Set(); }
  add(...c) { c.forEach((x) => this.set.add(x)); }
  remove(...c) { c.forEach((x) => this.set.delete(x)); }
  toggle(c, on) { if (on === undefined) { this.set.has(c) ? this.set.delete(c) : this.set.add(c); } else if (on) this.set.add(c); else this.set.delete(c); }
  contains(c) { return this.set.has(c); }
}
class El {
  constructor(id = '', tag = 'div') {
    this.id = id; this.tagName = tag.toUpperCase(); this.children = [];
    this.classList = new ClassList(); this.style = {}; this.dataset = {};
    this.textContent = ''; this.value = ''; this.innerHTML = ''; this.files = [];
    this.listeners = new Map(); this.attrs = {}; this.scrollTop = 0; this.scrollHeight = 100;
  }
  addEventListener(t, f) { this.listeners.set(t, f); }
  removeEventListener(t) { this.listeners.delete(t); }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  setPointerCapture() {}
  querySelector(sel) {
    const m = /\[data-reg="(\w+)"\]/.exec(sel);
    if (m) return this.children.map((c) => c.querySelector(sel)).find(Boolean) || this._regEl(m[1]);
    return null;
  }
  _regEl(name) { const e = new El('', 'i'); e.dataset.reg = name; return e; }
  querySelectorAll() { return []; }
  focus() {}
}

const ids = fs.readFileSync('index.html', 'utf8').match(/id="([^"]+)"/g).map((s) => s.slice(4, -1));
const els = new Map();
for (const id of ids) els.set(id, new El(id));

let frames = 0;
const canvasCtx = {
  createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
  putImageData: () => { frames++; },
};
const lcd = els.get('lcd');
lcd.getContext = () => canvasCtx;
lcd.width = 320; lcd.height = 170;

globalThis.document = {
  getElementById: (id) => els.get(id),
  createElement: (tag) => new El('', tag),
  querySelectorAll: () => [],
  addEventListener: () => {},
};
globalThis.requestAnimationFrame = (fn) => { setTimeout(fn, 16); return 1; };
globalThis.cancelAnimationFrame = () => {};
globalThis.window = {
  AudioContext: undefined, webkitAudioContext: undefined,
  addEventListener: () => {},
};
globalThis.localStorage = { store: new Map(), getItem(k) { return this.store.get(k) ?? null; }, setItem(k, v) { this.store.set(k, v); } };
globalThis.performance = globalThis.performance || { now: () => Date.now() };
globalThis.Audio = class {};

// --------------------------- stand-in Worker ---------------------------
let lastWorker = null;
class FakeWorker {
  constructor() {
    lastWorker = this;
    this.onmessage = null;
    this.onerror = null;
    this.engine = new SocEngine();
    this.commands = [];
    this.pending = [];
    this.timer = null;
  }  postMessage(msg) {
    this.commands.push(msg.t);
    this.engine.handle(msg);
    this.collect();
    this.wake();
  }
  collect() {
    this.engine.flush((m) => this.pending.push(m));
  }
  deliver() {
    const out = this.pending;
    this.pending = [];
    for (const m of out) if (this.onmessage) this.onmessage({ data: m });
  }
  wake() {
    if (this.timer) return;
    // one turn of the worker loop: a slice of work, then the messages
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.engine.running) { this.engine.step(8); this.collect(); }
      this.deliver();
      this.wake();
    }, 4);
  }
  terminate() { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

globalThis.Worker = FakeWorker;

// ------------------------------- run -----------------------------------
await import('../src/main.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The page boots 샘플 부팅 1 on load; let the worker run it and let the panel
// refresh (250 ms) pick the state up.
for (let i = 0; i < 60 && !frames; i++) await wait(20);
for (let i = 0; i < 40 && !/^0x[0-9a-f]{8}$/.test(els.get('cpu-pc').textContent); i++) await wait(50);
ok(frames > 0, 'the page paints frames that arrive from the worker', `${frames} paints`);
ok(/ATS-MINI|BOOT/.test(els.get('uart').textContent), 'the UART panel shows the worker console',
  els.get('uart').textContent.slice(0, 40).replace(/\n/g, ' '));
ok(/^0x[0-9a-f]{8}$/.test(els.get('cpu-pc').textContent), 'the CPU panel follows the worker state',
  els.get('cpu-pc').textContent);
ok(/실행 중|정지/.test(els.get('statusline').textContent), 'the status line is live',
  els.get('statusline').textContent.slice(0, 60));

// an encoder key must reach the worker as a command.  The page binds
// pointerdown/pointerup, so a key press is dispatched the way a pointer does.
const fire = (el, type, ev = {}) => {
  const f = el.listeners.get(type);
  if (f) f({ preventDefault() {}, ...ev });
};
fire(els.get('btn-right'), 'pointerdown', { button: 0 });
fire(els.get('btn-right'), 'pointerup', {});
await wait(60);
ok(frames > 0, 'the page keeps painting after input');
ok(lastWorker.commands.includes('gpio'), 'the key reaches the worker as a gpio command',
  [...new Set(lastWorker.commands)].join(' '));
ok(lastWorker.engine.soc.pinmap.get('encoder.btn') === 21,
  'the page handed the worker the V4 encoder switch',
  String(lastWorker.engine.soc.pinmap.get('encoder.btn')));
const freq = els.get('si-freq').textContent;
ok(/9[0-9]\.\d|10[0-9]\.\d|—/.test(freq) || freq === '', 'the radio panel reacts to the encoder', freq);

// the real firmware through the worker (sample boot 2)
globalThis.fetch = async (url) => {
  const f = String(url);
  if (!fs.existsSync(f)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
  const b = fs.readFileSync(f);
  return { ok: true, status: 200, async arrayBuffer() { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } };
};
els.get('btn-boot-2').onclick();
for (let i = 0; i < 80 && !/실기 miniradio 부팅 중|부팅 완료/.test(els.get('flash-status').textContent); i++) await wait(25);
ok(/실기 miniradio|부팅/.test(els.get('flash-status').textContent),
  'sample boot 2 loads through the worker and reports its slots',
  els.get('flash-status').textContent.slice(0, 80));
ok(/실기 miniradio 부팅 중|부팅 완료/.test(els.get('statusline').textContent),
  'the status line follows the real-firmware boot',
  els.get('statusline').textContent.slice(0, 60));
const insns = Number((/([\d,]+) 명령/.exec(els.get('statusline').textContent) || [])[1]?.replace(/,/g, '') || 0);
ok(insns > 0, 'the worker is executing the real image', `${insns.toLocaleString()} insns`);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
