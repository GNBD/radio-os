// UI smoke test: runs src/main.js against a minimal DOM shim and pumps a few
// animation frames, so the browser glue is exercised without a browser.
//
//   node tests/ui-smoke.mjs
import fs from 'node:fs';
import path from 'node:path';
import { checkBrowserSafe } from './lib/browser-safe.mjs';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};

// The page loads src/main.js as a module in a real browser: one node: built-in
// anywhere in that import graph kills the whole page before a single line runs.
{
  const bs = checkBrowserSafe('src', '.');
  ok(bs.violations.length === 0, 'src/ import graph is browser-safe (no Node built-ins)',
    bs.violations.length
      ? bs.violations.map((v) => `${v.file}: ${v.why}`).join('; ')
      : `${bs.modules.length} modules walked from src/main.js`);
}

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
    this.attrs = {};
    this.scrollTop = 0;
    this.scrollHeight = 100;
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
const windowKeyHandlers = [];
const windowHandlers = new Map();
globalThis.window = {
  AudioContext: undefined, webkitAudioContext: undefined,
  addEventListener: (type, fn) => {
    if (!windowHandlers.has(type)) windowHandlers.set(type, []);
    windowHandlers.get(type).push(fn);
    if (type === 'keydown') windowKeyHandlers.push(fn);
  },
};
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

// `fetch` is how 샘플 부팅 2 pulls the embedded images out of samples/.  The page
// asks for them with a relative URL; here that is a file under the repo root.
const fetchLog = [];
globalThis.fetch = async (url) => {
  fetchLog.push(String(url));
  const file = path.join(process.cwd(), String(url));
  if (!fs.existsSync(file)) return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
  const buf = fs.readFileSync(file);
  return {
    ok: true,
    status: 200,
    async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); },
  };
};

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

// ◀ / ▶ keys drive the encoder pins (one quadrature detent each).  The page
// listens for pointerdown/pointerup, the way a finger or a mouse reports a key.
const fire = (el, type, ev = {}) => {
  const f = el.listeners.get(type);
  if (f) f({ preventDefault() {}, ...ev });
};
const pressKeyButton = (id) => fire(els.get(id), 'pointerdown', { button: 0 });
const releaseKeyButton = (id) => fire(els.get(id), 'pointerup', {});

const freqBefore = els.get('si-freq').textContent;
pressKeyButton('btn-right');
ok(els.get('si-freq').textContent !== freqBefore, '▶ key rotates the encoder', els.get('si-freq').textContent);
releaseKeyButton('btn-right');
pressKeyButton('btn-left');
ok(/9[0-9]\.\d|10[0-9]\.\d/.test(els.get('si-freq').textContent), '◀ key rotates back', els.get('si-freq').textContent);
releaseKeyButton('btn-left');

// keyboard binding is global: #controls no longer has to hold focus
ok(windowKeyHandlers.length > 0, 'window owns the keyboard handler');
const pressKey = (key, target = { tagName: 'BODY' }) => {
  for (const fn of windowHandlers.get('keydown') || []) fn({ key, target, preventDefault() {} });
  for (const fn of windowHandlers.get('keyup') || []) fn({ key, target, preventDefault() {} });
};
pressKey('ArrowRight');
ok(/9[0-9]\.\d|10[0-9]\.\d/.test(els.get('si-freq').textContent), '← → binding retunes', els.get('si-freq').textContent);
const freqTyping = els.get('si-freq').textContent;
pressKey('ArrowRight', { tagName: 'INPUT' });
ok(els.get('si-freq').textContent === freqTyping, 'a focused text field keeps its arrow keys', freqTyping);
pressKey('ArrowRight', { tagName: 'SELECT' });
ok(els.get('si-freq').textContent === freqTyping, 'a focused <select> keeps its arrow keys', freqTyping);

// OK and LONG drive ENC_SW low (the firmware sees a short / long press)
const swPin = els.get('btn-ok') && true;
ok(swPin, 'OK button wired');
els.get('btn-mute').onclick();                       // mute on
const mutedNow = els.get('btn-mute').getAttribute('aria-pressed');
ok(mutedNow === 'true', 'mute button reports the muted state', String(mutedNow));
els.get('btn-ok') && pressKeyButton('btn-ok');
ok(/OK/.test(els.get('audio-note').textContent), 'OK key reports a short press', els.get('audio-note').textContent);
ok(els.get('btn-mute').getAttribute('aria-pressed') === mutedNow, 'OK no longer toggles mute');
releaseKeyButton('btn-ok');
// the switch stays down for the shortest press, so the next key waits it out
await new Promise((r) => setTimeout(r, 150));
els.get('btn-mute').onclick();                       // mute off again
pressKeyButton('btn-long');
ok(/LONG/.test(els.get('audio-note').textContent), 'LONG key reports a long press', els.get('audio-note').textContent);
releaseKeyButton('btn-long');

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

// ---- stage 19: a single application image needs no offset -----------------
// A release .bin starts with 0xE9 and belongs at the app slot.  With the offset
// field left at 0x0 (the old default) the loader used to program it at 0x0, on
// top of the bootloader, and the boot died at the first instruction.
const appImage = globalThis.__fwgen.buildSampleFirmware().image;
nextFileBytes = appImage;
els.get('offset').value = '0x0';
fileInput.files = [{ name: 'GNBD_miniradio_1.2.33_app.bin', size: appImage.length }];
fileInput.onchange();
ok(/앱 이미지/.test(els.get('load-status').textContent), 'single app .bin is recognised',
  els.get('load-status').textContent);
ok(/자동/.test(els.get('load-status').textContent), 'and the auto placement is explained',
  els.get('load-status').textContent);
ok(/앱 0x10000/.test(els.get('flash-status').textContent),
  'offset 0x0 is moved to the app slot 0x10000', els.get('flash-status').textContent);

// the flash map is a proportional bar made of a gap + segments (no margins)
const mapHtml = els.get('flash-map').innerHTML;
ok(/class="gap"/.test(mapHtml) && /class="seg"/.test(mapHtml), 'flash map draws gap + segments');
ok(!/margin-left/.test(mapHtml), 'flash map no longer uses margin-left (segments cannot overlap)');

// ---- 샘플 부팅 2: the embedded real miniradio image -----------------------
// The static images the button fetches have to exist, be the right kind of file
// and be wired to the button — the fetch path is exercised below against them.
{
  const samples = [
    ['samples/GNBD_miniradio_1.2.33_app.bin', 0xe9, '앱 이미지 (ESP 0xE9)'],
    ['samples/ats-mini-partitions-v4.bin', 0xaa, '파티션 테이블 (0xAA50)'],
    ['samples/ats-mini-bootloader-v4.bin', 0xe9, '2차 부트로더 (ESP 0xE9)'],
  ];
  for (const [file, magic, what] of samples) {
    const exists = fs.existsSync(file);
    const bytes = exists ? fs.readFileSync(file) : null;
    ok(exists && bytes.length > 0, `${file} is shipped for the static site`,
      exists ? `${(bytes.length / 1024).toFixed(1)} KB` : 'missing');
    ok(!!bytes && bytes[0] === magic, `${file} starts like ${what}`,
      bytes ? '0x' + bytes[0].toString(16) : 'missing');
  }
  const pt = fs.existsSync('samples/ats-mini-partitions-v4.bin')
    ? fs.readFileSync('samples/ats-mini-partitions-v4.bin') : null;
  ok(!!pt && pt[1] === 0x50, 'partition table magic is 0xAA50', pt ? '0x' + pt[0].toString(16) + pt[1].toString(16) : 'missing');
}
ok(ids.includes('btn-boot-2'), 'index.html has the 샘플 부팅 2 button');
ok(els.get('btn-boot') && /샘플 부팅 1/.test(fs.readFileSync('index.html', 'utf8')),
  'the original sample boot button is kept as 샘플 부팅 1');
ok(typeof els.get('btn-boot-2').onclick === 'function', '샘플 부팅 2 button is wired');

// click it: fetch the three images, programme every slot, start booting
fetchLog.length = 0;
els.get('btn-boot-2').onclick();
for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
ok(fetchLog.includes('samples/GNBD_miniradio_1.2.33_app.bin'), 'sample 2 fetches the app image', fetchLog.join(' '));
ok(fetchLog.includes('samples/ats-mini-partitions-v4.bin'), 'sample 2 fetches the partition table');
ok(fetchLog.includes('samples/ats-mini-bootloader-v4.bin'), 'sample 2 fetches the bootloader');
ok(/실기 miniradio 1\.2\.33/.test(els.get('load-status').textContent), 'load status names the embedded image',
  els.get('load-status').textContent);
ok(/앱 직부팅/.test(els.get('flash-status').textContent) && /0x10000/.test(els.get('flash-status').textContent),
  'sample 2 boots the app directly at 0x10000', els.get('flash-status').textContent);
ok(/NVS settings \(provisioned\)/.test(els.get('flash-status').textContent),
  'sample 2 provisions the settings partition', els.get('flash-status').textContent);
ok(/partition table 0x8000/.test(els.get('flash-status').textContent)
  && /bootloader 0x0/.test(els.get('flash-status').textContent),
  'the partition table and bootloader are in the flash map too', els.get('flash-status').textContent);

// status line + progress bar report the boot while it runs
for (const fn of intervals) fn();
ok(/실기 miniradio 부팅 중…/.test(els.get('statusline').textContent), 'status line says the real firmware is booting',
  els.get('statusline').textContent);
ok(/명령/.test(els.get('statusline').textContent), 'status line shows the instruction count');
ok(!els.get('bootbar').classList.contains('hidden'), 'progress bar is visible while booting');
ok(typeof els.get('bootbar-text').textContent === 'string' && els.get('bootbar-text').textContent.length > 0,
  'progress bar carries a stage label', els.get('bootbar-text').textContent);
for (let i = 0; i < 60 && rafQueue.length; i++) rafQueue.shift()();
for (const fn of intervals) fn();
const insnsNow = Number((/([\d,]+) 명령/.exec(els.get('statusline').textContent) || [])[1]?.replace(/,/g, '') || 0);
ok(insnsNow > 0, 'the emulated CPU is executing the fetched image', `${insnsNow} insns`);
ok(/PSRAM|코어|main_task|app_init|패널|LittleFS|SI4732|라디오/.test(els.get('bootbar-text').textContent),
  'progress bar names a real boot stage', els.get('bootbar-text').textContent);

// RESET leaves the real-firmware boot and goes back to 샘플 부팅 1
els.get('btn-reset').onclick();
ok(els.get('bootbar').classList.contains('hidden'), 'RESET hides the progress bar');
ok(/샘플 펌웨어|샘플 이미지/.test(els.get('load-status').textContent), 'RESET boots the built-in sample again',
  els.get('load-status').textContent);

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
