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

function bootFile(bytes, offset) {
  stop();
  try {
    const mode = offset > 0 ? 'app' : 'auto';
    const report = soc.loadBinary(bytes, { mode, offset });
    const img = report.images[report.images.length - 1];
    $('load-status').textContent =
      `로드: entry 0x${img.entry.toString(16)} · 세그먼트 ${img.segments.length}개 · ${bytes.length} B` +
      (report.warning ? ` · ${report.warning}` : '');
    lastRender = -1;
    start();
  } catch (e) {
    $('load-status').textContent = '로드 실패: ' + e.message;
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

// ------------------------------- encoder ------------------------------
let tune = 98.9;
function rotate(dir) {
  tune = Math.max(87.5, Math.min(108, +(tune + dir * 0.1).toFixed(1)));
  soc.si4732.setFrequency(tune);
  soc.si4732.updateSignal();
  pulseEncoder(dir);
  $('si-freq').textContent = `${tune.toFixed(1)} MHz`;
  renderLCDSoon();
}
function pulseEncoder(dir) {
  const a = soc.pinmap.get('encoder.a');
  const b = soc.pinmap.get('encoder.b');
  if (a < 0 || b < 0) return;
  soc.setGpioInput(a, 1);
  soc.setGpioInput(b, dir > 0 ? 0 : 1);
  setTimeout(() => { soc.setGpioInput(a, 0); soc.setGpioInput(b, 0); }, 6);
}
function renderLCDSoon() { /* the LCD only changes when firmware writes it */ }

const enc = $('encoder');
let dragStart = null;
let longPress = null;
enc.addEventListener('wheel', (e) => { e.preventDefault(); rotate(e.deltaY > 0 ? -1 : 1); }, { passive: false });
enc.addEventListener('pointerdown', (e) => { dragStart = e.clientY; enc.setPointerCapture(e.pointerId); longPress = setTimeout(reset, 900); });
enc.addEventListener('pointerup', () => {
  clearTimeout(longPress);
  if (dragStart !== null) { toggleMute(); }
  dragStart = null;
});
enc.addEventListener('pointermove', (e) => {
  if (dragStart === null) return;
  const dy = dragStart - e.clientY;
  if (Math.abs(dy) > 12) { rotate(dy > 0 ? 1 : -1); dragStart = e.clientY; clearTimeout(longPress); }
});
enc.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); rotate(1); }
  if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); rotate(-1); }
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMute(); }
});

let muted = false;
function toggleMute() {
  muted = !muted;
  if (audio.master) audio.master.gain.value = muted ? 0 : audio.volume;
  $('audio-note').textContent = muted ? '음소거 (엔코더 클릭으로 해제)' : '오디오 켜짐';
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
    const offsetText = $('offset').value.trim();
    const offset = offsetText ? Number(BigInt(offsetText.startsWith('0x') ? offsetText : '0x' + offsetText)) : 0;
    bootFile(new Uint8Array(reader.result), offset);
  };
  reader.readAsArrayBuffer(file);
}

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
