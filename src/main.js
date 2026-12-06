// ATS-Mini web emulator — UI glue.
import { ESP32S3 } from './soc/esp32s3.js';
import { buildSampleFirmware } from './tools/firmware-gen.js';
import { AudioEngine } from './peripherals/audio.js';
import { PinMap, ATS_PRESETS, PIN_ROLES } from './peripherals/pinmap.js';

const $ = (id) => document.getElementById(id);

const soc = new ESP32S3();
const audio = new AudioEngine();
const ctx2d = $('lcd').getContext('2d');
const screen = ctx2d.createImageData(320, 170);

let running = false;
let lastRender = -1;
let rafId = null;
let sampleBuilt = null;
let audioMode = 'off';

// ------------------------------- render -------------------------------
function renderLCD() {
  if (soc.st7789.pixelsWritten === lastRender) return;
  lastRender = soc.st7789.pixelsWritten;
  screen.data.set(soc.st7789.toRGBA());
  ctx2d.putImageData(screen, 0, 0);
}

// ------------------------------- run loop -----------------------------
function tick() {
  if (!running) return;
  const t0 = performance.now();
  let steps = 0;
  try {
    while (performance.now() - t0 < 8 && steps < 400000) {
      soc.cpu.step();
      steps++;
      if (soc.cpu.halted) break;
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
  rafId = requestAnimationFrame(tick);
}

function stop() {
  running = false;
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
}

function showHalt(msg) {
  const el = $('halt');
  el.classList.remove('hidden');
  el.textContent = `CPU 정지: ${msg}`;
  $('led-run').classList.remove('on');
  $('led-run').classList.add('warn');
}

function hideHalt() {
  $('halt').classList.add('hidden');
  $('led-run').classList.add('on');
  $('led-run').classList.remove('warn');
}

// ------------------------------- boot ---------------------------------
function bootSample() {
  stop();
  sampleBuilt = sampleBuilt || buildSampleFirmware();
  soc.loadBinary(sampleBuilt.image, { mode: 'app' });
  $('load-status').textContent =
    `샘플 이미지 ${sampleBuilt.image.length} B (code ${sampleBuilt.codeSize} B, data ${sampleBuilt.dataSize} B) · entry 0x40380000`;
  lastRender = -1;
  start();
  setTimeout(() => { $('uart').scrollTop = $('uart').scrollHeight; }, 300);
}

// ------------------------------- panels -------------------------------
const REG_NAMES = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10', 'a11', 'a12', 'a13', 'a14', 'a15'];
const regsEl = $('regs');
for (const r of REG_NAMES) {
  const s = document.createElement('span');
  s.innerHTML = `<b>${r}</b><i data-reg="${r}">00000000</i>`;
  regsEl.appendChild(s);
}

let uiClock = 0;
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

  $('led-lcd').classList.toggle('on', soc.st7789.displayOn);
  $('led-i2c').classList.toggle('on', s.powered);

  const log = $('log');
  const lines = soc.events.slice(-12).map((e) => `[${new Date(e.t).toLocaleTimeString()}] ${e.text}`);
  const html = lines.join('\n');
  if (log.dataset.last !== html) {
    log.dataset.last = html;
    log.innerHTML = lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('');
  }
}

setInterval(() => {
  updatePanels();
  $('clock').textContent = new Date().toLocaleTimeString();
}, 250);

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}

// ------------------------------- encoder keys -------------------------
// The user asked for four keys instead of a rotary dial: ◀ / OK / ▶ / LONG.
// Each key drives the real encoder pins of the board profile — ◀ and ▶ emit a
// quadrature cycle on ENC_A/ENC_B (the firmware's decoder sees one detent),
// OK pulls ENC_SW low for a short press and LONG holds it past the firmware's
// long-press threshold.  Keyboard ← → Enter L are bound to the same actions.
let tune = 98.9;
let quad = 0; // current (A<<1 | B)

function encoderPins() {
  const a = soc.pinmap.get('encoder.a');
  const b = soc.pinmap.get('encoder.b');
  const sw = soc.pinmap.get('encoder.btn');
  return { a, b, sw };
}

function driveEncoder(a, b) {
  const { a: pinA, b: pinB } = encoderPins();
  if (pinA < 0 || pinB < 0) return;
  soc.setGpioInput(pinA, a);
  soc.setGpioInput(pinB, b);
  quad = (a << 1) | b;
}

/** One encoder detent: A/B walk a Gray cycle (00 → 01 → 11 → 10) or back. */
function rotate(dir) {
  const seq = dir > 0 ? [[0, 1], [1, 1], [1, 0], [0, 0]] : [[1, 0], [1, 1], [0, 1], [0, 0]];
  let i = 0;
  const step = () => {
    if (i >= seq.length) return;
    driveEncoder(seq[i][0], seq[i][1]);
    i++;
    setTimeout(step, 2);
  };
  step();
  // sample firmware keeps a simple tune register the UI can show
  tune = Math.max(87.5, Math.min(108, +(tune + dir * 0.1).toFixed(1)));
  soc.si4732.setFrequency(tune);
  soc.si4732.updateSignal();
  $('si-freq').textContent = `${tune.toFixed(1)} MHz`;
}

/** ENC_SW press: hold it low for `ms`, then release. */
function pressEncoderSwitch(ms, label) {
  const { sw } = encoderPins();
  if (sw < 0) return;
  soc.setGpioInput(sw, 0);
  $('audio-note').textContent = label;
  setTimeout(() => soc.setGpioInput(sw, 1), ms);
}

function shortPress() {
  toggleMute();
  pressEncoderSwitch(90, 'OK · 짧게 누름 (SW low 90 ms)');
}

function longPress() {
  pressEncoderSwitch(800, 'LONG · 길게 누름 (SW low 800 ms)');
}

$('btn-left').onclick = () => rotate(-1);
$('btn-right').onclick = () => rotate(1);
$('btn-ok').onclick = shortPress;
$('btn-long').onclick = longPress;

const controls = $('controls');
if (controls) {
  controls.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); rotate(1); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); rotate(-1); }
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); shortPress(); }
    if (e.key === 'l' || e.key === 'L') { e.preventDefault(); longPress(); }
  });
}

let muted = false;
function toggleMute() {
  muted = !muted;
  if (audio.master) audio.master.gain.value = muted ? 0 : audio.volume;
  $('audio-note').textContent = muted ? '음소거 (OK 버튼으로 해제)' : '오디오 켜짐';
}

function reset() {
  stop();
  bootSample();
}

// ------------------------------- file drop ----------------------------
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
    const offset = parseOffset($('offset').value) ?? 0;
    const isMerged = bytes.length > 0x8200 && bytes[0x8000] === 0xaa && bytes[0x8001] === 0x50;
    if (!isMerged && bytes[0] === 0xe9) {
      // a single application image: keep it in the app slot at the given offset
      slotBytes.app = bytes;
      mergedBytes = null;
      if (offset) $('slot-app-offset').value = '0x' + offset.toString(16);
    } else {
      mergedBytes = bytes;
      slotBytes.app = null;
    }
    $('load-status').textContent =
      `${file.name} · ${bytes.length} B · ${isMerged ? 'merged (부트로더+파티션+앱)' : '앱 이미지'}`;
    flashAndBoot();
  };
  reader.readAsArrayBuffer(file);
}

// ------------------------------- flash slots --------------------------
// Stage 5: the three images a real flash tool writes (bootloader 0x0,
// partition table 0x8000, application at its partition offset) can be dropped
// in separately, and the 16 MB chip is programmed the same way esptool does.
// A merged factory image still works: it lands in the same slots.
let mergedBytes = null;
const slotBytes = { bootloader: null, partitions: null, app: null, extra: null };

function parseOffset(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const v = Number(t.startsWith('0x') || t.startsWith('0X') ? t : '0x' + t);
  return Number.isFinite(v) ? v : null;
}

function slotFile(which) {
  if (which === 'merged') return $('file');
  return $('slot-' + which);
}

function readSlot(which, file) {
  const reader = new FileReader();
  reader.onload = () => {
    slotBytes[which] = new Uint8Array(reader.result);
    const label = $('slot-' + which + '-name');
    if (label) label.textContent = `${file.name} · ${(file.size / 1024).toFixed(1)} KB`;
    if (which === 'app' && !parseOffset($('slot-app-offset').value)) {
      // show where the table will place it (updated after flashing)
      $('slot-app-offset-label').textContent = '파티션 테이블 기준';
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

function renderFlashMap(report) {
  const map = $('flash-map');
  if (!map) return;
  const total = 16 * 1024 * 1024;
  const colors = ['#ffb340', '#6fd3a0', '#7aa2ff', '#c98bff', '#ff8f8f'];
  map.innerHTML = report.slots.map((s, i) => {
    const left = (s.offset / total) * 100;
    const width = Math.max((s.size / total) * 100, 0.4);
    return `<div class="seg" style="margin-left:${left}%;width:${width}%;background:${colors[i % colors.length]}"` +
      ` title="${s.name} 0x${s.offset.toString(16)} · ${s.size} B">${s.name}</div>`;
    // (segments are laid out with margins so the map stays proportional)
  }).join('');
}

function flashAndBoot() {
  stop();
  try {
    const appOffset = parseOffset($('slot-app-offset').value);
    const extraOffset = parseOffset($('slot-extra-offset').value) ?? 0x290000;
    const report = soc.loadFlashSlots({
      merged: mergedBytes,
      bootloader: slotBytes.bootloader,
      partitions: slotBytes.partitions,
      app: slotBytes.app,
      appOffset: appOffset ?? undefined,
      extra: slotBytes.extra ? [{ name: '데이터', offset: extraOffset, bytes: slotBytes.extra }] : [],
      boot: $('boot-mode').value,
    });
    const placed = report.slots.map((s) => `${s.name} 0x${s.offset.toString(16)} (${s.size} B)`).join(' · ');
    $('flash-status').textContent =
      `부팅: ${report.boot === 'bootloader' ? '2차 부트로더부터' : '앱 직부팅'}` +
      (report.appOffset !== null ? ` · 앱 0x${report.appOffset.toString(16)}` : '') +
      (placed ? ` · ${placed}` : '') + (report.warning ? ` · ${report.warning}` : '');
    if (report.appOffset !== null) $('slot-app-offset-label').textContent = '0x' + report.appOffset.toString(16);
    renderFlashMap(report);
    lastRender = -1;
    start();
  } catch (e) {
    $('flash-status').textContent = '플래시 실패: ' + e.message;
  }
}

$('btn-flash').onclick = flashAndBoot;
$('btn-flash-clear').onclick = () => {
  stop();
  mergedBytes = null;
  for (const k of Object.keys(slotBytes)) slotBytes[k] = null;
  for (const k of Object.keys(slotBytes)) {
    const el = $('slot-' + k + '-name');
    if (el) el.textContent = '없음';
  }
  soc.reset();
  soc.flash.fill(0xff);
  $('flash-status').textContent = '가상 플래시를 지웠습니다 (16 MB 전부 0xFF).';
  $('flash-map').innerHTML = '';
};

$('btn-reset').onclick = reset;
$('btn-boot').onclick = bootSample;
$('btn-clear').onclick = () => { soc.uart.bytes.length = 0; $('uart').textContent = ''; };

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

$('preset').onchange = (e) => {
  soc.pinmap.setPreset(e.target.value);
  $('audio-mode').value = soc.pinmap.map.audio.mode;
  renderPinmap();
};
$('audio-mode').onchange = (e) => {
  soc.pinmap.setAudioMode(e.target.value);
  renderPinmap();
};
$('btn-pin-save').onclick = () => {
  for (const inp of document.querySelectorAll('#pinmap input')) {
    const v = Number(inp.value);
    if (Number.isFinite(v)) soc.pinmap.set(inp.dataset.path, v);
  }
  localStorage.setItem('atsmini.pinmap', JSON.stringify(soc.pinmap.toJSON()));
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
