// ATS-Mini web emulator — UI glue.
import { buildSampleFirmware } from './tools/firmware-gen.js';
import { AudioEngine } from './peripherals/audio.js';
import { PinMap, ATS_PRESETS, PIN_ROLES } from './peripherals/pinmap.js';
import { EngineClient } from './engine/engine-client.js';
import { EncoderKeys, LONG_PRESS_MS, SHORT_PRESS_MS } from './ui/keys.js';
import { rgb565ToRGBA } from './peripherals/st7789.js';

const $ = (id) => document.getElementById(id);

// The SoC runs in a Web Worker when the browser has one (src/engine/soc-worker.js):
// a boot of the real firmware is ~30 million instructions per core, and running
// them on this thread is what used to make every button press during a boot feel
// dead.  Where a Worker cannot be created the same engine runs here instead, and
// `soc` is then the SoC object itself, so the rest of this file does not care.
const engine = new EngineClient({
  workerUrl: typeof document !== 'undefined' ? new URL('./engine/soc-worker.js', import.meta.url) : null,
  onMessage: onEngineMessage,
});
const soc = engine.soc;
const audio = new AudioEngine();
const ctx2d = $('lcd').getContext('2d');
const screen = ctx2d.createImageData(320, 170);

function onEngineMessage(msg) {
  if (msg.t === 'frame') {
    renderLCD();
  } else if (msg.t === 'halt') {
    running = false;
    showHalt(msg.reason || 'halted');
  } else if (msg.t === 'engine-error') {
    running = false;
    showHalt(msg.message);
  }
}

let running = false;
let lastRender = -1;
let rafId = null;
let sampleBuilt = null;
let audioMode = 'off';
let appSource = '샘플 펌웨어';

// ------------------------- 내장 실기 이미지 (샘플 부팅 2) -----------------
// The release images the author actually flashes live in samples/ and are
// served as plain static files (netlify.toml publishes the repository root), so
// "boot the real firmware" is one fetch plus the same loadFlashSlots() call the
// multi-slot flasher uses.  Booting the application directly (boot: 'app') and
// provisioning the "settings" NVS partition is what makes the firmware skip its
// first-boot wizard and land on the radio page.
const FIRMWARE_SAMPLE = {
  label: 'miniradio 1.2.33',
  app: 'samples/GNBD_miniradio_1.2.33_app.bin',
  partitions: 'samples/ats-mini-partitions-v4.bin',
  bootloader: 'samples/ats-mini-bootloader-v4.bin',
};
// How far the real image has to run (both cores): ~17 M instructions to the
// first panel pixels, ~30 M to the radio page.  The bar is instruction based,
// so it reads the same on a desktop and on a phone, only slower.
const FIRMWARE_BOOT_INSNS = 30_000_000;
const FIRMWARE_BOOT_LIMIT = 60_000_000;
// A boot that is in flight, or null.  Keeping it outside the run loop lets the
// status line and the progress bar survive however many frames the boot takes.
let firmwareBoot = null;
let bootToken = 0; // bumped by every other boot path; a stale fetch checks it
let firmwareImages = null; // fetched once per page load

// ------------------------------- render -------------------------------
function renderLCD() {
  if (engine.isWorker) {
    // The Worker ships an RGB565 copy of the panel plus the rows that changed;
    // only those rows are converted and painted.
    const p = soc.st7789;
    if (!p.fb || p.pixelsWritten === lastRender) return;
    lastRender = p.pixelsWritten;
    const y0 = Math.max(0, p.y0);
    const y1 = Math.min(p.height - 1, p.y1);
    if (y1 < y0) return;
    rgb565ToRGBA(p.fb, p.width, screen.data, y0, y1);
    ctx2d.putImageData(screen, 0, 0, 0, y0, p.width, y1 - y0 + 1);
    return;
  }
  if (soc.st7789.pixelsWritten === lastRender) return;
  lastRender = soc.st7789.pixelsWritten;
  screen.data.set(soc.st7789.toRGBA());
  ctx2d.putImageData(screen, 0, 0);
}

// ------------------------------- run loop -----------------------------
// Both cores are stepped through soc.run(): the real firmware boots CPU1 and
// runs its Wi-Fi task there, and stepping only CPU0 (the old loop) left CPU1
// frozen at whatever it had executed by the first animation frame.
//
// The frame budget is enforced in *small* slices.  One soc.run(200000) is a
// single synchronous call: on a desktop it costs a few milliseconds, but on an
// Android browser the same call blocks the main thread for 150-300 ms, which
// froze touch/click handling (the page looked dead while the firmware booted).
// 5000 instructions per call keeps every slice at a couple of milliseconds, and
// the deadline check between slices means we never start work we cannot finish
// inside the 6 ms of this frame — the rest simply resumes next frame.
const STEP_CHUNK = 5000;
const FRAME_BUDGET_MS = 6;
// 실기 이미지(샘플 부팅 2)는 사용자가 일부러 기다리는 동안이므로 프레임 예산을 조금 더
// 씁니다 — 그래도 매 프레임 requestAnimationFrame 으로 양보하므로 화면·버튼은 살아 있습니다.
const BOOT_FRAME_BUDGET_MS = 12;

function tick() {
  if (!running) return;
  const t0 = performance.now();
  const budget = firmwareBoot ? BOOT_FRAME_BUDGET_MS : FRAME_BUDGET_MS;
  try {
    while (performance.now() - t0 < budget) {
      const n = soc.run(STEP_CHUNK);
      if (!n || soc.cpu.halted) break;
    }
  } catch (e) {
    running = false;
    showHalt(e.message);
  }
  renderLCD();
  if (soc.cpu.halted) {
    running = false;
    showHalt(soc.cpu.haltReason || 'halted');
  } else {
    rafId = requestAnimationFrame(tick);
  }
}

function start() {
  if (running) return;
  running = true;
  hideHalt();
  if (engine.isWorker) { engine.start(); return; }
  rafId = requestAnimationFrame(tick);
}

function stop() {
  running = false;
  if (engine.isWorker) engine.stop();
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
}

function showHalt(msg) {
  // a halted CPU ends any 실기 부팅 that was being watched
  firmwareBoot = null;
  hideBootBar();
  const btn = $('btn-boot-2');
  if (btn) btn.disabled = false;
  const el = $('halt');
  if (el) {
    el.classList.remove('hidden');
    el.textContent = `CPU 정지: ${msg}`;
  }
  const led = $('led-run');
  if (led) { led.classList.remove('on'); led.classList.add('warn'); }
  const sl = $('statusline');
  if (sl) { sl.classList.add('warn'); sl.textContent = `CPU 정지: ${msg}`; }
}

function hideHalt() {
  $('halt').classList.add('hidden');
  const led = $('led-run');
  if (led) { led.classList.add('on'); led.classList.remove('warn'); }
  const sl = $('statusline');
  if (sl) sl.classList.remove('warn');
}

// ------------------------------- boot ---------------------------------
function bootSample() {
  stop();
  bootToken++;
  firmwareBoot = null;
  hideBootBar();
  sampleBuilt = sampleBuilt || buildSampleFirmware();
  applyPinmap();
  engine.loadBinary(sampleBuilt.image, { mode: 'app' });
  sampleApp = true;
  appSource = '샘플 펌웨어';
  $('load-status').textContent =
    `샘플 이미지 ${sampleBuilt.image.length} B (code ${sampleBuilt.codeSize} B, data ${sampleBuilt.dataSize} B)`;
  lastRender = -1;
  start();
  setTimeout(() => { $('uart').scrollTop = $('uart').scrollHeight; }, 300);
}

// ---------------------- boot the real firmware (sample 2) -------------
// Pipeline stages of the real image, taken from the UART lines it prints.  The
// status line and the bar name the stage so a 20-second wait never looks dead.
const FIRMWARE_STAGES = [
  [/main: start band=/, '라디오 화면 그리는 중'],
  [/si4732: init ok/, 'SI4732 초기화'],
  [/audio: init ok|battery: init ok/, '배터리 · 오디오'],
  [/display: .*(init ok|sprite)/, '패널 그리는 중'],
  [/encoder: EC11 init/, '엔코더 · EIBI'],
  [/eibi: LittleFS mounted|eibi: LittleFS total/, 'LittleFS 마운트'],
  [/Calling app_main/, 'app_main()'],
  [/main_task: Started/, 'main_task 시작'],
  [/app_init: App version/, 'app_init · 힙 초기화'],
  [/SPI SRAM memory test OK/, 'PSRAM 검사 완료'],
  [/cpu_start: Multicore app/, '코어 기동 · PSRAM 검사'],
];

function firmwareStage(uart) {
  for (const [re, name] of FIRMWARE_STAGES) if (re.test(uart)) return name;
  return 'PSRAM 검사';
}

function bootBar(pct, text) {
  const bar = $('bootbar');
  const fill = $('bootbar-fill');
  const label = $('bootbar-text');
  if (bar) bar.classList.remove('hidden');
  if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (label) label.textContent = text;
}

function hideBootBar() {
  const bar = $('bootbar');
  if (bar) bar.classList.add('hidden');
}

/** Where the real-firmware boot has got to: { pct, stage, secs, text }. */
function firmwareProgress() {
  if (firmwareBoot.state === 'loading') {
    return {
      pct: 0,
      stage: '내장 이미지 불러오는 중',
      secs: 0,
      text: `실기 ${FIRMWARE_SAMPLE.label} 내장 이미지 불러오는 중… (${FIRMWARE_SAMPLE.app})`,
    };
  }
  const total = soc.cpu.insns + soc.cpu1.insns;
  const insns = Math.max(0, total - firmwareBoot.baseInsns);
  const pct = Math.min(99, Math.floor((insns / FIRMWARE_BOOT_INSNS) * 100));
  const stage = firmwareStage(soc.uartText());
  const secs = (performance.now() - firmwareBoot.startedAt) / 1000;
  return {
    pct,
    stage,
    secs,
    text: `실기 miniradio 부팅 중… ${pct}% · ${total.toLocaleString()} 명령 · ${stage} · ${secs.toFixed(1)}s`,
  };
}

/**
 * End the boot display once the radio page is on the panel (the firmware logs
 * `main: start band=…` and then pushes the frame, ~246,500 px).  Returns true
 * when it finished this call, so the caller can draw the normal status line.
 */
function checkFirmwareBoot() {
  if (!firmwareBoot || firmwareBoot.state !== 'booting') return false;
  const total = soc.cpu.insns + soc.cpu1.insns;
  const insns = Math.max(0, total - firmwareBoot.baseInsns);
  const uart = soc.uartText();
  const radioPage = /main: start band=/.test(uart) && soc.st7789.pixelsWritten >= 240000;
  const stalled = soc.cpu.halted || insns >= FIRMWARE_BOOT_LIMIT;
  if (!radioPage && !stalled) return false;

  const secs = (performance.now() - firmwareBoot.startedAt) / 1000;
  firmwareBoot = null;
  hideBootBar();
  const btn = $('btn-boot-2');
  if (btn) btn.disabled = false;
  if (radioPage) {
    appSource = `실기 ${FIRMWARE_SAMPLE.label}`;
    $('load-status').textContent =
      `실기 ${FIRMWARE_SAMPLE.label} · 부팅 완료 (${secs.toFixed(1)}초, ${total.toLocaleString()} 명령)`;
    soc.note(`내장 실기 이미지 부팅 완료 — ${secs.toFixed(1)}초, ${total.toLocaleString()} 명령`);
  } else {
    $('load-status').textContent =
      `실기 ${FIRMWARE_SAMPLE.label} · 아직 부팅 중 (${(insns / 1e6).toFixed(1)}M 명령) — UART 콘솔을 확인하세요`;
  }
  return true;
}

/**
 * The images are on the flash: paint the slot panel and let the core run.
 * Called with the loader's report, which in Worker mode arrives a message later.
 */
function finishFirmwareBootSample(report, images) {
  const { app, partitions, bootloader } = images;
  try {
    const btn = $('btn-boot-2');
    if (btn) btn.disabled = false;
    const names = {
      bootloader: [FIRMWARE_SAMPLE.bootloader.split('/').pop(), bootloader.length],
      partitions: [FIRMWARE_SAMPLE.partitions.split('/').pop(), partitions.length],
      app: [FIRMWARE_SAMPLE.app.split('/').pop(), app.length],
    };
    for (const [slot, [name, size]] of Object.entries(names)) {
      const el = $('slot-' + slot + '-name');
      if (el) el.textContent = `내장 · ${name} · ${fmtBytes(size)}`;
    }
    $('slot-app-offset-label').textContent = `0x${APP_DEFAULT_OFFSET.toString(16)} (자동)`;

    const placed = report.slots.map((s) => `${s.name} 0x${s.offset.toString(16)} (${s.size} B)`).join(' · ');
    $('load-status').textContent =
      `실기 ${FIRMWARE_SAMPLE.label} · ${fmtBytes(app.length)} · 부팅 중 (10~40초) — 화면이 서서히 채워집니다`;
    $('flash-status').textContent = `부팅: 앱 직부팅 · 앱 0x${report.appOffset.toString(16)} · ${placed}`;
    renderFlashMap(report);

    firmwareBoot = {
      state: 'booting',
      baseInsns: soc.cpu.insns + soc.cpu1.insns,
      startedAt: performance.now(),
    };
    lastRender = -1;
    start();
  } catch (e) {
    firmwareBoot = null;
    hideBootBar();
    $('load-status').textContent = '내장 실기 이미지 부팅 준비 실패: ' + e.message;
  }
}

async function fetchSampleBin(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** 샘플 부팅 2 — 내장한 실기 릴리스 이미지를 불러와 그대로 부팅합니다. */
async function bootFirmwareSample() {
  const token = ++bootToken;
  stop();
  hideHalt();
  const btn = $('btn-boot-2');
  if (btn) btn.disabled = true;
  firmwareBoot = { state: 'loading', baseInsns: 0, startedAt: performance.now() };
  sampleApp = false;
  appSource = `실기 ${FIRMWARE_SAMPLE.label}`;
  bootBar(0, '실기 이미지 불러오는 중…');
  $('load-status').textContent = '내장 실기 이미지 불러오는 중…';
  try {
    // The images are re-used on every press: one 1.7 MB download per page load,
    // not per boot.
    if (!firmwareImages) {
      $('flash-status').textContent = 'samples/ 에서 앱 · 파티션 테이블 · 부트로더를 불러옵니다';
      const [app, partitions, bootloader] = await Promise.all([
        fetchSampleBin(FIRMWARE_SAMPLE.app),
        fetchSampleBin(FIRMWARE_SAMPLE.partitions),
        fetchSampleBin(FIRMWARE_SAMPLE.bootloader),
      ]);
      firmwareImages = { app, partitions, bootloader };
    }
    if (token !== bootToken) return; // another boot took over while we fetched
    const { app, partitions, bootloader } = firmwareImages;
    if (btn) btn.disabled = false;

    applyPinmap();
    engine.loadFlashSlots({ bootloader, partitions, app, boot: 'app', provision: true }, (report) => {
      if (token !== bootToken) return;
      finishFirmwareBootSample(report, { app, partitions, bootloader });
    });
  } catch (e) {
    if (token !== bootToken) return;
    firmwareBoot = null;
    hideBootBar();
    if (btn) btn.disabled = false;
    const hint = /Failed to fetch|NetworkError|not ok/i.test(e.message) || e instanceof TypeError
      ? ' — 내장 이미지는 http(s) 로 열어야 불러옵니다 (python3 -m http.server 8000)'
      : '';
    $('load-status').textContent = '내장 실기 이미지를 불러오지 못했습니다: ' + e.message + hint;
    $('statusline').classList.add('warn');
    $('statusline').textContent = '내장 실기 이미지 불러오기 실패: ' + e.message + hint;
  }
}

// ------------------------------- panels -------------------------------
const REG_NAMES = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10', 'a11', 'a12', 'a13', 'a14', 'a15'];
const regsEl = $('regs');
for (const r of REG_NAMES) {
  const s = document.createElement('span');
  s.innerHTML = `<b>${r}</b><i data-reg="${r}">00000000</i>`;
  regsEl.appendChild(s);
}

function updatePanels() {
  const st = soc.cpu;
  $('cpu-pc').textContent = '0x' + st.pc.toString(16).padStart(8, '0');
  $('cpu-wb').textContent = String(st.wb);
  $('cpu-ps').textContent = `0x${st.ps.toString(16)} / ${st.callinc}`;
  $('cpu-cycles').textContent = `${st.cycles.toLocaleString()} / ${st.insns.toLocaleString()}`;
  $('cpu-insn').textContent = st.lastInsn || '—';
  for (const r of REG_NAMES) {
    const el = regsEl.querySelector(`[data-reg="${r}"]`);
    if (el) el.textContent = (st.ar(Number(r.slice(1))) >>> 0).toString(16).padStart(8, '0');
  }

  const uart = $('uart');
  const text = soc.uartText();
  if (uart.textContent !== text) {
    uart.textContent = text.slice(-8000);
    uart.scrollTop = uart.scrollHeight;
  }

  const si = soc.si4732;
  const s = si.state();
  $('si-state').textContent = s.powered ? 'powered' : 'off';
  $('si-func').textContent = s.func;
  $('si-freq').textContent = s.powered ? `${s.freqMHz.toFixed(2)} MHz` : '—';
  $('si-signal').textContent = s.powered ? `${s.rssi} / ${s.snr} dB` : '—';
  $('si-last').textContent = s.lastCommand;

  const w = soc.wifi.state();
  $('wifi-state').textContent = w.enabled ? (w.ssid ? 'connected' : 'enabled') : 'off';
  $('wifi-ssid').textContent = w.ssid ? `${w.ssid} · ${w.ip}` : '—';
  const b = soc.ble.state();
  $('ble-state').textContent = b.enabled ? (b.advertising ? `advertising (${b.connections})` : 'enabled') : 'off';

  $('lcd-pixels').textContent = soc.st7789.pixelsWritten.toLocaleString();
  $('spi-count').textContent = soc.spiLog.length + '+';
  $('mmio-count').textContent = soc.stats.mmioWrites.toLocaleString();

  const ledLcd = $('led-lcd');
  if (ledLcd) ledLcd.classList.toggle('on', soc.st7789.displayOn);

  const log = $('log');
  const lines = soc.events.slice(-12).map((e) => `[${new Date(e.t).toLocaleTimeString()}] ${e.text}`);
  const html = lines.join('\n');
  if (log.dataset.last !== html) {
    log.dataset.last = html;
    log.innerHTML = lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('');
  }

  updateStatusLine();
}

/**
 * One line that always answers "what is this thing doing right now?" — the
 * boot stage from the UART, the instruction count and the panel state.
 */
function updateStatusLine() {
  const el = $('statusline');
  if (!el || soc.cpu.halted) return;
  // 실기 이미지 부팅 중에는 진행률 · 명령 수 · 단계 · 경과 시간을 계속 보여 줍니다.
  if (firmwareBoot) {
    if (!checkFirmwareBoot()) {
      const p = firmwareProgress();
      el.textContent = p.text;
      bootBar(p.pct, `${p.pct}% · ${p.stage}${p.secs ? ` · ${p.secs.toFixed(1)}s` : ''}`);
      return;
    }
    // the boot just finished this tick — draw the normal line below
  }
  const uart = soc.uartText();
  const lastLine = uart.trim().split('\n').filter(Boolean).pop() || '';
  const lcd = soc.st7789;
  const si = soc.si4732.state();
  const bits = [
    running ? '실행 중' : '정지',
    `${(soc.cpu.insns + soc.cpu1.insns).toLocaleString()} 명령`,
    `${lcd.pixelsWritten.toLocaleString()} px`,
    si.powered ? `SI4732 ${si.freqMHz.toFixed(2)} MHz` : 'SI4732 off',
    appSource,
  ];
  const tail = lastLine ? ` · ${lastLine.replace(/^[IWE] \(\d+\) /, '')}` : '';
  el.textContent = bits.join(' · ') + tail;
}

setInterval(() => {
  updatePanels();
  $('clock').textContent = new Date().toLocaleTimeString();
}, 250);

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// ------------------------------- encoder keys -------------------------
// Four keys instead of a rotary dial: ◀ / OK / ▶ / LONG.  Each key drives the
// real encoder pins of the board profile — ◀ and ▶ emit one quadrature cycle on
// ENC_A/ENC_B, OK and LONG pull ENC_SW low for as long as they are held.
//
// The pins come from the pin map, and the pin map has to be the board the
// firmware was written for: with an encoder on GPIO 4/5/6 instead of the V4's
// 2/1/21 the keys moved pins that nothing on the board reads, so the page looked
// dead while every click was in fact delivered.
let tune = 98.9;
// The built-in sample firmware has no encoder loop of its own (its UART says so:
// "encoder, audio and Wi-Fi UI live in the emulator"), so the page keeps its tune
// register.  A real image owns the SI4732 over I2C and the page never writes it.
let sampleApp = true;

function encoderPins() {
  return {
    a: soc.pinmap.get('encoder.a'),
    b: soc.pinmap.get('encoder.b'),
    sw: soc.pinmap.get('encoder.btn'),
  };
}

const keys = new EncoderKeys({
  pins: encoderPins,
  setInput: (pin, value) => soc.setGpioInput(pin, value),
  // A press is a pulse in the chip's own time: see the note in src/ui/keys.js.
  pulse: (pin, value, ms) => soc.pulseGpioInput(pin, value, ms),
  onNote: (text) => { const el = $('audio-note'); if (el) el.textContent = text; },
});

/** One encoder detent, then the sample firmware's tune register. */
function rotate(dir) {
  keys.rotate(dir);
  if (!sampleApp) return;
  tune = Math.max(87.5, Math.min(108, +(tune + dir * 0.1).toFixed(1)));
  soc.si4732.setFrequency(tune);
  soc.si4732.updateSignal();
  $('si-freq').textContent = `${tune.toFixed(1)} MHz`;
}

// OK is a short press of the encoder switch — nothing else.  It used to also
// toggle mute, so every press of OK silenced (or un-silenced) the audio.
function shortPress() {
  keys.switchPulse(SHORT_PRESS_MS, `OK · 짧게 누름 (SW low ${SHORT_PRESS_MS} ms)`);
}

function longPress() {
  keys.switchPulse(LONG_PRESS_MS, `LONG · 길게 누름 (SW low ${LONG_PRESS_MS} ms)`);
}

keys.attach($('btn-left'), { down: () => rotate(-1) });
keys.attach($('btn-right'), { down: () => rotate(1) });
keys.attach($('btn-ok'), { down: shortPress });
keys.attach($('btn-long'), { down: longPress });
// Keyboard: ← → spin, Enter/Space press while held, L is a long press.  Bound on
// window so the keys never need focus, and a focused input keeps its own keys.
keys.attachKeyboard(typeof window !== 'undefined' ? window : null, { onRotate: rotate });

let muted = false;
function setMuted(on) {
  muted = on;
  if (audio.master) audio.master.gain.value = muted ? 0 : audio.volume;
  const b = $('btn-mute');
  if (b) { b.setAttribute('aria-pressed', String(muted)); b.textContent = muted ? '🔇 음소거' : '🔊 소리'; }
  $('audio-note').textContent = muted ? '음소거 (소리 버튼으로 해제)' : '오디오 켜짐';
}
$('btn-mute').onclick = () => setMuted(!muted);

function reset() {
  stop();
  bootSample();
}

// ------------------------------- file drop ----------------------------
// A single application .bin (starts with 0xE9) goes to the app slot.  The app
// offset field is optional: left empty (or 0x0) it is placed at 0x10000, which
// is where every ESP-IDF partition table puts `factory`, so a real app image
// dropped straight from the release page boots with no further input.
const APP_DEFAULT_OFFSET = 0x10000;
const drop = $('drop');
const fileInput = $('file');
$('btn-file').onclick = () => fileInput.click();
fileInput.onchange = () => { if (fileInput.files[0]) readFile(fileInput.files[0]); };
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const f = e.dataTransfer.files[0];
  if (f) readFile(f);
});

function readFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const bytes = new Uint8Array(reader.result);
    const isMerged = bytes.length > 0x8200 && bytes[0x8000] === 0xaa && bytes[0x8001] === 0x50;
    let note = '';
    if (!isMerged && bytes[0] === 0xe9) {
      slotBytes.app = bytes;
      mergedBytes = null;
      const asked = parseOffset($('offset').value);
      if (asked !== null && asked !== 0 && asked !== APP_DEFAULT_OFFSET) {
        $('slot-app-offset').value = '0x' + asked.toString(16);
        note = ` · 앱 0x${asked.toString(16)}`;
      } else {
        // empty / 0x0 / already the default: the app slot's own default applies
        $('slot-app-offset').value = '';
        note = ` · 앱 이미지 → 0x${APP_DEFAULT_OFFSET.toString(16)} (자동)`;
        $('offset').value = '';
        $('offset').placeholder = `자동 (0x${APP_DEFAULT_OFFSET.toString(16)})`;
      }
    } else {
      mergedBytes = bytes;
      slotBytes.app = null;
      note = '';
    }
    appSource = filesummary(file.name, bytes.length, isMerged);
    sampleApp = false;
    $('load-status').textContent =
      `${file.name} · ${fmtBytes(bytes.length)} · ${isMerged ? 'merged (부트로더+파티션+앱)' : '앱 이미지'}${note}`;
    flashAndBoot();
  };
  reader.readAsArrayBuffer(file);
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1048576).toFixed(2)} MB`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function filesummary(name, size, merged) {
  return `${name} (${merged ? 'merged' : 'app'}, ${fmtBytes(size)})`;
}

// ------------------------------- flash slots --------------------------
// The three images a real flash tool writes (bootloader 0x0, partition table
// 0x8000, application at its partition offset) can be dropped in separately,
// and the 16 MB chip is programmed the same way esptool does.
let mergedBytes = null;
const slotBytes = { bootloader: null, partitions: null, app: null, extra: null };

function parseOffset(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const v = Number(t.startsWith('0x') || t.startsWith('0X') ? t : '0x' + t);
  return Number.isFinite(v) ? v : null;
}

function readSlot(which, file) {
  const reader = new FileReader();
  reader.onload = () => {
    slotBytes[which] = new Uint8Array(reader.result);
    const label = $('slot-' + which + '-name');
    if (label) label.textContent = `${file.name} · ${(file.size / 1024).toFixed(1)} KB`;
    if (which === 'app' && !parseOffset($('slot-app-offset').value)) {
      $('slot-app-offset-label').textContent = `0x${APP_DEFAULT_OFFSET.toString(16)} (자동)`;
    }
    $('flash-status').textContent = `${which} 슬롯: ${file.name}`;
  };
  reader.readAsArrayBuffer(file);
}

for (const id of ['slot-bootloader', 'slot-partitions', 'slot-app', 'slot-extra']) {
  const el = $(id);
  if (!el) continue;
  el.onchange = () => {
    const f = el.files && el.files[0];
    if (f) readSlot(id.replace('slot-', ''), f);
  };
}
document.querySelectorAll('[data-pick]').forEach((b) => {
  b.onclick = () => { const t = $(b.dataset.pick); if (t) t.click(); };
});

/**
 * Proportional flash map.
 *
 * Each segment is `flex: 0 0 <width>` with a `gap` spacer in front, so the bar
 * is exactly 100% wide and nothing overlaps.  (The old markup put a
 * `margin-left` percentage *and* a width on a flex item: margins took space
 * out of the row, the items shrank, and adjacent segments covered each other.)
 */
function renderFlashMap(report) {
  const map = $('flash-map');
  if (!map) return;
  const total = 16 * 1024 * 1024;
  const colors = ['#ffb340', '#6fd3a0', '#7aa2ff', '#c98bff', '#ff8f8f'];
  let cursor = 0;
  const parts = [];
  report.slots
    .slice()
    .sort((a, b) => a.offset - b.offset)
    .forEach((s, i) => {
      const gap = Math.max(0, s.offset - cursor);
      if (gap) parts.push(`<div class="gap" style="width:${(gap / total) * 100}%"></div>`);
      const width = Math.max((s.size / total) * 100, 0.35);
      parts.push(`<div class="seg" style="width:${width}%;background:${colors[i % colors.length]}"` +
        ` title="${escapeHtml(s.name)} 0x${s.offset.toString(16)} · ${s.size} B">${escapeHtml(s.name)}</div>`);
      cursor = s.offset + s.size;
    });
  const rest = Math.max(0, total - cursor);
  if (rest) parts.push(`<div class="gap" style="width:${(rest / total) * 100}%"></div>`);
  map.innerHTML = parts.join('');
}

function flashAndBoot() {
  stop();
  bootToken++;
  firmwareBoot = null;
  hideBootBar();
  try {
    const asked = parseOffset($('slot-app-offset').value);
    // 0x0 and "empty" both mean "let the loader choose" for a single app image:
    // app images belong at the partition table's offset (0x10000 in every IDF
    // layout this project uses), never at 0 — that is where the bootloader lives.
    const appOffset = (asked === null || asked === 0) ? undefined : asked;
    const extraOffset = parseOffset($('slot-extra-offset').value) ?? 0x290000;
    const token = bootToken;
    sampleApp = false;
    applyPinmap();
    engine.loadFlashSlots({
      merged: mergedBytes,
      bootloader: slotBytes.bootloader,
      partitions: slotBytes.partitions,
      app: slotBytes.app,
      appOffset,
      extra: slotBytes.extra ? [{ name: '데이터', offset: extraOffset, bytes: slotBytes.extra }] : [],
      boot: $('boot-mode').value,
      // 마법사를 한 번 마친 기기의 "settings" 파티션(NVS: setup=1 + 설정 blob).
      // 이게 없으면 실기 펌웨어는 첫 부팅 설정 마법사로 빠집니다.
      provision: $('chk-provision') ? $('chk-provision').checked : false,
    }, (report, error) => {
      if (token !== bootToken) return;
      if (error || !report) {
        $('flash-status').textContent = '플래시 실패: ' + (error || '이미지를 읽지 못했습니다');
        return;
      }
      const placed = report.slots.map((s) => `${s.name} 0x${s.offset.toString(16)} (${s.size} B)`).join(' · ');
      $('flash-status').textContent =
        `부팅: ${report.boot === 'bootloader' ? '2차 부트로더부터' : '앱 직부팅'}` +
        (report.appOffset !== null ? ` · 앱 0x${report.appOffset.toString(16)}` : '') +
        (placed ? ` · ${placed}` : '') + (report.warning ? ` · ${report.warning}` : '');
      if (report.appOffset !== null) $('slot-app-offset-label').textContent = '0x' + report.appOffset.toString(16);
      renderFlashMap(report);
      lastRender = -1;
      start();
    });
  } catch (e) {
    $('flash-status').textContent = '플래시 실패: ' + e.message;
  }
}

$('btn-flash').onclick = flashAndBoot;
$('btn-flash-clear').onclick = () => {
  stop();
  bootToken++;
  firmwareBoot = null;
  hideBootBar();
  mergedBytes = null;
  for (const k of Object.keys(slotBytes)) slotBytes[k] = null;
  for (const k of Object.keys(slotBytes)) {
    const el = $('slot-' + k + '-name');
    if (el) el.textContent = '없음';
  }
  engine.clearFlash();
  $('flash-status').textContent = '가상 플래시를 지웠습니다 (16 MB 전부 0xFF).';
  $('flash-map').innerHTML = '';
};

$('btn-reset').onclick = reset;
$('btn-boot').onclick = bootSample;
$('btn-boot-2').onclick = () => { bootFirmwareSample(); };
// the button sits inside <summary>, so keep the click from toggling the panel
$('btn-clear').onclick = (e) => {
  if (e && e.stopPropagation) e.stopPropagation();
  engine.clearUart();
  $('uart').textContent = '';
};

// ------------------------------- audio --------------------------------
document.querySelectorAll('[data-audio]').forEach((btn) => {
  btn.onclick = async () => {
    const mode = btn.dataset.audio;
    if (mode === 'mp3') {
      if (!audio.mp3File) { $('mp3file').click(); return; }
    }
    if (mode === 'off') { audio.stop(); audioMode = 'off'; }
    else { await audio.start(mode); audioMode = mode; }
    document.querySelectorAll('[data-audio]').forEach((b) => b.classList.toggle('active', b === btn));
    $('audio-note').textContent = mode === 'off' ? '오디오 꺼짐' : `오디오: ${btn.textContent}`;
  };
});
$('mp3file').onchange = () => {
  if ($('mp3file').files[0]) {
    audio.setMp3File($('mp3file').files[0]);
    audio.start('mp3');
    document.querySelectorAll('[data-audio]').forEach((b) => b.classList.toggle('active', b.dataset.audio === 'mp3'));
    $('audio-note').textContent = `MP3: ${$('mp3file').files[0].name}`;
  }
};
$('volume').oninput = (e) => audio.setVolume(e.target.value / 100);

// ------------------------------- wireless -----------------------------
$('wifi-toggle').onclick = () => {
  soc.wifi.setEnabled(!soc.wifi.enabled);
  if (soc.wifi.enabled) soc.wifi.scan();
  refreshApList();
};
$('wifi-scan').onclick = () => { soc.wifi.scan(); refreshApList(); };
$('wifi-connect').onclick = () => {
  const first = soc.wifi.aps[0];
  if (first) soc.wifi.connect(first.ssid, first.auth === 'OPEN' ? '' : 'password123');
  refreshApList();
};
$('ble-toggle').onclick = () => soc.ble.setEnabled(!soc.ble.enabled);
$('ble-adv').onclick = () => soc.ble.setAdvertising(!soc.ble.advertising);

function refreshApList() {
  const list = $('aplist');
  list.innerHTML = soc.wifi.enabled
    ? soc.wifi.aps.map((a) => `<li><span>${escapeHtml(a.ssid)}</span><span>ch${a.channel} ${a.rssi}dBm ${a.auth}</span></li>`).join('')
    : '<li><span class="muted">Wi-Fi 를 켜면 스캔 결과가 표시됩니다</span></li>';
}

// ------------------------------- pin map ------------------------------
const saved = localStorage.getItem('atsmini.pinmap');
if (saved) {
  try { soc.pinmap = PinMap.fromJSON(JSON.parse(saved)); } catch (e) { /* ignore */ }
}
$('preset').value = soc.pinmap.preset;
$('audio-mode').value = soc.pinmap.map.audio.mode || 'analog';

function renderPinmap() {
  const wrap = $('pinmap');
  wrap.innerHTML = '';
  for (const [path, label] of PIN_ROLES) {
    const v = soc.pinmap.get(path);
    if (v === undefined) continue;
    // the ADC tap is only wired in ADC/tap modes; I2S pins only in I2S mode
    if (path === 'audio.micAdc' && soc.pinmap.map.audio.mode !== 'adc') continue;
    if (path.startsWith('audio.bck') || path.startsWith('audio.ws') || path.startsWith('audio.din')) {
      if (soc.pinmap.map.audio.mode !== 'i2s') continue;
    }
    const l = document.createElement('label');
    l.innerHTML = `<span>${label}</span>`;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.value = v;
    inp.dataset.path = path;
    l.appendChild(inp);
    wrap.appendChild(l);
  }
}
renderPinmap();
updateKeyHint();

/**
 * Which GPIO the four keys are driving right now.  The keys are only as good as
 * the pin map under them, so the answer is on the page instead of inside the
 * folded pin-map panel.
 */
function updateKeyHint() {
  const el = $('key-hint');
  if (!el) return;
  const { a, b, sw } = encoderPins();
  el.textContent = `엔코더 GPIO ${a} / ${b} / ${sw} (${soc.pinmap.preset}) · ` +
    '키보드 ← → Enter L — 입력창에 커서가 있을 때는 그대로 입력됩니다';
}

// The pin map is plain data owned by this thread; the engine keeps its own copy
// (it has to know which pin is the encoder, the panel bus, the radio's I2C…) and
// is told about every change.
function syncPinmap() {
  applyPinmap();
  updateKeyHint();
}

/**
 * Hand the engine the pin map the keys, the panel and the radio use, and leave
 * the encoder lines on their idle level: the board pulls them up, and a detent
 * that starts from an idle encoder is what the firmware's decoder counts.
 */
function applyPinmap() {
  engine.setPinmap(soc.pinmap.toJSON());
  keys.idle();
}

$('preset').onchange = (e) => {
  soc.pinmap.setPreset(e.target.value);
  $('audio-mode').value = soc.pinmap.map.audio.mode;
  syncPinmap();
  renderPinmap();
};
$('audio-mode').onchange = (e) => {
  soc.pinmap.setAudioMode(e.target.value);
  syncPinmap();
  renderPinmap();
};
$('btn-pin-save').onclick = () => {
  for (const inp of document.querySelectorAll('#pinmap input')) {
    const v = Number(inp.value);
    if (Number.isFinite(v)) soc.pinmap.set(inp.dataset.path, v);
  }
  localStorage.setItem('atsmini.pinmap', JSON.stringify(soc.pinmap.toJSON()));
  syncPinmap();
  soc.note(`pin map 저장: ${soc.pinmap.preset}`);
  renderPinmap();
};

// ------------------------------- boot on load -------------------------
refreshApList();
bootSample();
setTimeout(() => {
  if (soc.cpu.halted) {
    $('load-status').textContent = '자동 부팅이 정지했습니다 — RESET 을 눌러 다시 시도하세요';
  }
}, 3000);
