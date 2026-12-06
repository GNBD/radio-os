// UI smoke test: runs src/main.js against a minimal DOM shim and pumps a few
// animation frames, so the browser glue is exercised without a browser.
//
//   node tests/ui-smoke.mjs
import fs from 'node:fs';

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
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.classList = new ClassList();
    this.style = {};
    this.dataset = {};
    this.textContent = '';
    this.value = '';
    this.innerHTML = '';
    this.files = [];
    this.listeners = new Map();
    this.scrollTop = 0;
    this.scrollHeight = 100;
  }
  addEventListener(t, f) { this.listeners.set(t, f); }
  removeEventListener(t) { this.listeners.delete(t); }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute() {}
  setPointerCapture() {}
  querySelector(sel) {
    const m = /\[data-reg="(\w+)"\]/.exec(sel);
    if (m) return this.children.map((c) => c.querySelector(sel)).find(Boolean) || this._regEl(m[1]);
    return null;
  }
  _regEl(name) {
    const e = new El('', 'i');
    e.dataset.reg = name;
    return e;
  }
  querySelectorAll() { return []; }
  focus() {}
}

const ids = fs.readFileSync('index.html', 'utf8').match(/id="([^"]+)"/g).map((s) => s.slice(4, -1));
const els = new Map();
for (const id of ids) els.set(id, new El(id));

const canvasCtx = {
  frames: 0,
  createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
  putImageData: () => { canvasCtx.frames++; },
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
const rafQueue = [];
globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
globalThis.cancelAnimationFrame = () => {};
globalThis.window = { AudioContext: undefined, webkitAudioContext: undefined };
globalThis.localStorage = {
  store: new Map(),
  getItem(k) { return this.store.get(k) ?? null; },
  setItem(k, v) { this.store.set(k, v); },
};
globalThis.FileReader = class { readAsArrayBuffer() {} };
globalThis.performance = globalThis.performance || { now: () => Date.now() };
globalThis.Audio = class {};

// set interval to a no-op collector so the process can exit
const intervals = [];
globalThis.setInterval = (fn) => { intervals.push(fn); return intervals.length; };
globalThis.clearInterval = () => {};

// ------------------------------- run -----------------------------------
await import('../src/main.js');
ok(rafQueue.length > 0, 'main.js started the render loop');

// pump frames until the sample firmware finishes booting (budget ~ 60 frames)
for (let i = 0; i < 200 && rafQueue.length; i++) {
  const fn = rafQueue.shift();
  fn();
}

for (const fn of intervals) fn();   // let the panel updater run once
const uart = els.get('uart').textContent;
ok(canvasCtx.frames > 0, 'canvas received frames', `${canvasCtx.frames}`);
ok(/ATS-MINI WEB EMULATOR/.test(uart), 'UART console shows the banner');
ok(/BOOT OK/.test(uart), 'UART console reached BOOT OK');
ok(/SI4732 revision: 800D09/i.test(uart), 'UART console shows the SI4732 revision');

// panels update
for (const fn of intervals) fn();
ok(/^0x[0-9a-f]{8}$/.test(els.get('cpu-pc').textContent), 'CPU panel shows PC', els.get('cpu-pc').textContent);
ok(els.get('cpu-cycles').textContent.includes('/'), 'CPU panel shows cycles/instructions', els.get('cpu-cycles').textContent);
// splash (320x170 over SPI2) + the 16x8 strip pushed through LCD_CAM/GDMA
ok(els.get('lcd-pixels').textContent.replace(/,/g, '') === '54528', 'LCD panel shows 54528 pixels', els.get('lcd-pixels').textContent);
ok(els.get('si-signal').textContent.includes('/'), 'SI4732 panel shows RSSI/SNR', els.get('si-signal').textContent);

// encoder rotation updates the tuner
const enc = els.get('encoder');
enc.listeners.get('keydown')({ key: 'ArrowUp', preventDefault() {} });
ok(/9[0-9]\.\d|10[0-9]\.\d/.test(els.get('si-freq').textContent), 'encoder rotation retunes', els.get('si-freq').textContent);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
