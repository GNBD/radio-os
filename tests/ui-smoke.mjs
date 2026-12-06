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
let nextFileBytes = null;
globalThis.FileReader = class {
  readAsArrayBuffer() {
    const bytes = nextFileBytes || new Uint8Array(16);
    this.result = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    if (this.onload) this.onload();
  }
};
globalThis.performance = globalThis.performance || { now: () => Date.now() };
globalThis.Audio = class {};

// set interval to a no-op collector so the process can exit
const intervals = [];
globalThis.setInterval = (fn) => { intervals.push(fn); return intervals.length; };
globalThis.clearInterval = () => {};

// ------------------------------ merged image ---------------------------
// A factory image = bootloader @0x0 + partition table @0x8000 + app @0x10000.
function buildMergedForUi() {
  const { buildSampleFirmware } = globalThis.__fwgen;
  const app = buildSampleFirmware().image;
  const out = new Uint8Array(0x80000).fill(0xff);
  // bootloader: a one-segment image (never executed on the app-direct path)
  const bl = new Uint8Array(24 + 8 + 16 + 1);
  bl[0] = 0xe9; bl[1] = 1; bl[2] = 0x02; bl[3] = 0x3f;
  bl[4] = 0xb8; bl[5] = 0x88; bl[6] = 0x3c; bl[7] = 0x40; // entry 0x403c88b8
  bl[24] = 0x00; bl[25] = 0xe0; bl[26] = 0x3b; bl[27] = 0x40; // 0x403be000
  bl[28] = 16; // len
  out.set(bl, 0);
  // partition table with one factory app
  const t = 0x8000;
  const w = (o, v) => { out[o] = v & 0xff; out[o + 1] = (v >>> 8) & 0xff; out[o + 2] = (v >>> 16) & 0xff; out[o + 3] = (v >>> 24) & 0xff; };
  out[t] = 0xaa; out[t + 1] = 0x50;
  out[t + 2] = 0x00; out[t + 3] = 0x00; // type app, subtype factory
  w(t + 4, 0x10000); w(t + 8, 0x40000);
  out.fill(0, t + 12, t + 28);
  out.set(new TextEncoder().encode('factory'), t + 12);
  out.set(app, 0x10000);
  return out;
}

// ------------------------------- run -----------------------------------
globalThis.__fwgen = await import('../src/tools/firmware-gen.js');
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

// ◀ / ▶ keys drive the encoder pins (one quadrature detent each)
const freqBefore = els.get('si-freq').textContent;
els.get('btn-right').onclick();
ok(els.get('si-freq').textContent !== freqBefore, '▶ key rotates the encoder', els.get('si-freq').textContent);
els.get('btn-left').onclick();
ok(/9[0-9]\.\d|10[0-9]\.\d/.test(els.get('si-freq').textContent), '◀ key rotates back', els.get('si-freq').textContent);

// keyboard binding lives on the controls container
const controls = els.get('controls');
ok(!!(controls.listeners.get('keydown')), 'controls element owns the keyboard handler');
controls.listeners.get('keydown')({ key: 'ArrowRight', preventDefault() {} });
ok(/9[0-9]\.\d|10[0-9]\.\d/.test(els.get('si-freq').textContent), '← → binding retunes', els.get('si-freq').textContent);

// OK and LONG drive ENC_SW low (the firmware sees a short / long press)
const swPin = els.get('btn-ok') && true;
ok(swPin, 'OK button wired');
els.get('btn-ok').onclick();
ok(/OK/.test(els.get('audio-note').textContent), 'OK key reports a short press', els.get('audio-note').textContent);
els.get('btn-long').onclick();
ok(/LONG/.test(els.get('audio-note').textContent), 'LONG key reports a long press', els.get('audio-note').textContent);

// the flash panel exists and reports a state
ok(typeof els.get('btn-flash').onclick === 'function', 'flash button wired');
els.get('btn-flash').onclick();
ok(/실패|부팅/.test(els.get('flash-status').textContent), 'flash button reports a result', els.get('flash-status').textContent);

// a merged factory image dropped on the page programmes every slot and boots
const factory = buildMergedForUi();
nextFileBytes = factory;
const fileInput = els.get('file');
fileInput.files = [{ name: 'factory-merged.bin', size: factory.length }];
fileInput.onchange();
ok(/merged/.test(els.get('load-status').textContent), 'merged drop is recognised', els.get('load-status').textContent);
ok(/부팅: 앱 직부팅|부팅: 2차/.test(els.get('flash-status').textContent),
  'merged drop programmes the slots and boots', els.get('flash-status').textContent);
ok(/factory \(merged\) 0x0/.test(els.get('flash-status').textContent), 'merged shows its flash offset');
ok(/0x10000/.test(els.get('slot-app-offset-label').textContent), 'app offset came from the partition table',
  els.get('slot-app-offset-label').textContent);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
