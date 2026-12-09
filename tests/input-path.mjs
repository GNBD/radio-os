// Input path: the four keys -> the encoder pins -> the SoC the firmware reads.
//
//   node tests/input-path.mjs
//
// The page's keys are pointers and keys on the page; what the firmware sees is
// the level of two GPIOs and of the encoder switch.  This test walks that path in
// both engine modes (the Worker the browser uses, and the same-thread fallback)
// and pins down the two things that made the keys look dead:
//
//   * the pin map the page starts from (Custom put the encoder on GPIO 4/5/6,
//     which nothing on an ATS-Mini V4 reads),
//   * the length of a switch press, which the firmware measures with its own
//     clock and not with the page's.
import { PinMap, ATS_PRESETS } from '../src/peripherals/pinmap.js';
import { EncoderKeys, LONG_PRESS_MS, SHORT_PRESS_MS } from '../src/ui/keys.js';
import { ESP32S3 } from '../src/soc/esp32s3.js';
import { buildSampleFirmware } from '../src/tools/firmware-gen.js';
import { SocMirror, EngineClient } from '../src/engine/engine-client.js';
import { SocEngine } from '../src/engine/soc-engine.js';

let failures = 0;
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  PASS ${msg}${extra ? ' — ' + extra : ''}`);
  else { console.log(`  FAIL ${msg}${extra ? ' — ' + extra : ''}`); failures++; }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
console.log('== pin map: the page starts on the board the firmware was written for ==');
{
  const v4 = ATS_PRESETS.v4.encoder;
  const fresh = new PinMap();
  ok(fresh.preset === 'v4' && fresh.get('encoder.a') === v4.a,
    'new PinMap() is the ATS-Mini V4 map', `${fresh.preset} A=${fresh.get('encoder.a')}`);

  // PinMap.fromJSON({}) is how the page's Worker-side mirror is built: an empty
  // object must mean "the board default", not the Custom preset.
  const fromEmpty = PinMap.fromJSON({});
  ok(fromEmpty.preset === 'v4', 'fromJSON({}) keeps the board preset', fromEmpty.preset);
  ok(fromEmpty.get('encoder.a') === 2 && fromEmpty.get('encoder.b') === 1 && fromEmpty.get('encoder.btn') === 21,
    'fromJSON({}) puts the encoder on GPIO 2 / 1 / 21',
    `${fromEmpty.get('encoder.a')} / ${fromEmpty.get('encoder.b')} / ${fromEmpty.get('encoder.btn')}`);

  const saved = PinMap.fromJSON(JSON.parse(JSON.stringify({ preset: 'custom', map: ATS_PRESETS.custom })));
  ok(saved.preset === 'custom' && saved.get('encoder.btn') === 6,
    'a saved Custom map is still honoured', `${saved.preset} SW=${saved.get('encoder.btn')}`);

  const round = PinMap.fromJSON(PinMap.fromJSON({}).toJSON());
  ok(round.preset === 'v4' && round.get('encoder.a') === 2, 'toJSON/fromJSON round-trips the V4 map');

  const mirror = new SocMirror({ send() {} });
  ok(mirror.pinmap.get('encoder.btn') === 21,
    'the page mirror the keys read starts on the V4 encoder switch', String(mirror.pinmap.get('encoder.btn')));
}

// ---------------------------------------------------------------------------
console.log('== keys: a pointer turns into pin levels ==');
function recorder() {
  const log = [];
  const pulses = [];
  const clock = { t: 0 };
  const keys = new EncoderKeys({
    pins: () => ({ a: 2, b: 1, sw: 21 }),
    setInput: (pin, value) => log.push([pin, value]),
    pulse: (pin, value, ms) => pulses.push([pin, value, ms]),
    now: () => clock.t,
  });
  return { keys, log, pulses, clock };
}

{
  const { keys, log } = recorder();
  log.length = 0;
  ok(keys.rotate(1), '▶ rotates');  const states = [];
  for (let i = 0; i < log.length; i += 2) states.push(`${log[i][1]}${log[i + 1][1]}`);
  ok(log.length === 10 && states.length === 5, 'one detent is an idle level and four A/B steps',
    `${log.length} pin writes`);
  ok(log.filter(([p]) => p === 2).length === 5 && log.filter(([p]) => p === 1).length === 5,
    'the detent only moves ENC_A (2) and ENC_B (1)',
    log.map(([p, v]) => `${p}:${v}`).join(' '));
  ok(states[0] === '11' && states[states.length - 1] === '11',
    'the encoder starts and ends on its idle level', states.join(' '));
  ok(new Set(states).size === 4, 'the steps visit all four quadrature states once', states.join(' '));
  const bits = states.map((s) => Number(s[0]) * 2 + Number(s[1]));
  const oneBit = (a, b) => (a ^ b) === 0 || (a ^ b) === 1 || (a ^ b) === 2;
  ok(bits.every((b, i) => i === 0 || oneBit(b, bits[i - 1])),
    'consecutive states differ in one line at most (Gray cycle)', bits.join(' '));

  log.length = 0;
  keys.rotate(-1);
  const back = [];
  for (let i = 0; i < log.length; i += 2) back.push(`${log[i][1]}${log[i + 1][1]}`);
  ok(back[0] === '11' && back[back.length - 1] === '11' && keys.detents === 0,
    '◀ walks a detent back to idle', back.join(' '));

  // The board pulls the switch up too: a switch that reads low at boot tells the
  // firmware the knob is held, and the encoder then edits a digit instead of
  // tuning.
  log.length = 0;
  ok(keys.idle(), 'idle() drives the encoder');
  ok(log.length === 3 && log.every(([, v]) => v === 1),
    'idle puts A, B and the switch high', log.map(([p, v]) => `${p}:${v}`).join(' '));
}

// ---------------------------------------------------------------------------
console.log('== keys: a press is a pulse in the chip\'s time ==');
{
  // The firmware debounces the switch for 30 ms of its own clock and calls an
  // 800 ms press a long one, so the hold is expressed in emulated milliseconds.
  ok(SHORT_PRESS_MS >= 30, 'a short press outlasts the firmware debounce', `${SHORT_PRESS_MS} ms`);
  ok(LONG_PRESS_MS >= 830, 'a long press outlasts 800 ms + the debounce', `${LONG_PRESS_MS} ms`);

  const { keys, pulses } = recorder();
  ok(keys.switchPulse(SHORT_PRESS_MS, 'OK'), 'OK pulses the switch');
  ok(pulses.length === 1 && pulses[0][0] === 21 && pulses[0][1] === 0,
    'ENC_SW goes low on GPIO 21', JSON.stringify(pulses[0]));
  ok(pulses[0][2] === SHORT_PRESS_MS, 'and is released again after the short press', `${pulses[0][2]} ms`);

  ok(keys.switchPulse(LONG_PRESS_MS, 'LONG'), 'LONG pulses the switch');
  ok(pulses[1][2] === LONG_PRESS_MS && pulses[1][2] > pulses[0][2],
    'for longer than a short press', `${pulses[1][2]} ms`);
  ok(keys.presses === 2, 'both presses are counted', String(keys.presses));

  // The pulse owns the release, so there is no held state a lost pointerup or
  // keyup could leave behind.
  ok(!('swDown' in keys), 'the page keeps no held state of its own');

  // Only the switch is pulsed: a detent must not leave a timer behind.
  pulses.length = 0;
  keys.rotate(1);
  ok(pulses.length === 0, 'a detent does not pulse anything');
}

// ---------------------------------------------------------------------------
console.log('== keys: pointer and keyboard bindings ==');
{
  const listeners = new Map();
  const fakeWindow = { addEventListener: (t, f) => listeners.set(t, f) };
  globalThis.window = fakeWindow;
  const { keys, pulses } = recorder();
  const el = {
    handlers: new Map(),
    addEventListener(t, f) { this.handlers.set(t, f); },
    setPointerCapture() {},
  };
  let downs = 0;
  let ups = 0;
  keys.attach(el, { down: () => downs++, up: () => ups++ });
  el.handlers.get('pointerdown')({ button: 0, pointerId: 1, preventDefault() {} });
  ok(downs === 1, 'pointerdown reaches the key');
  el.handlers.get('pointerup')({});
  ok(ups === 1, 'pointerup reaches the key');
  el.handlers.get('pointerdown')({ button: 2, preventDefault() {} });
  ok(downs === 1, 'a right-button press is not a key press');

  const keyHandlers = new Map();
  keys.attachKeyboard({ addEventListener: (t, f) => keyHandlers.set(t, f) });
  pulses.length = 0;
  keyHandlers.get('keydown')({ key: 'Enter', target: { tagName: 'BODY' }, preventDefault() {} });
  ok(pulses.length === 1 && pulses[0][2] === SHORT_PRESS_MS, 'Enter is a short press', JSON.stringify(pulses[0]));
  keyHandlers.get('keydown')({ key: 'Enter', repeat: true, target: { tagName: 'BODY' }, preventDefault() {} });
  ok(pulses.length === 1, 'a held Enter does not repeat the press');
  keyHandlers.get('keydown')({ key: 'Enter', target: { tagName: 'INPUT' }, preventDefault() {} });
  ok(pulses.length === 1, 'a focused input keeps its Enter');
  keyHandlers.get('keydown')({ key: 'l', target: { tagName: 'BODY' }, preventDefault() {} });
  ok(pulses.length === 2 && pulses[1][2] === LONG_PRESS_MS, 'L is a long press', JSON.stringify(pulses[1]));
  keyHandlers.get('keydown')({ key: 'ArrowRight', target: { tagName: 'BODY' }, preventDefault() {} });
  ok(keys.detents === 1, 'ArrowRight is one detent', `${keys.detents}`);
  delete globalThis.window;
}

// ---------------------------------------------------------------------------
console.log('== local engine: the pin levels reach the SoC ==');
function wireEncoder(soc) {
  // What encoder_init() does in the firmware: PCNT unit 0 counts edges on A with
  // B as the level input, unit 1 the other way round.
  soc.pcnt.write(0x00, 0x46490450);
  soc.pcnt.write(0x08, 0x80007fff);
  soc.pcnt.write(0x60, 0x00000000);
  const A = soc.pinmap.get('encoder.a');
  const B = soc.pinmap.get('encoder.b');
  const SW = soc.pinmap.get('encoder.btn');
  soc._gpioMatrixIn(A, 33, 0);        // unit 0 edge  = A
  soc._gpioMatrixIn(B, 35, 0);        // unit 0 level = B
  soc._gpioMatrixIn(B, 34, 0);        // unit 1 edge  = B
  soc._gpioMatrixIn(A, 36, 0);        // unit 1 level = A
  soc.setGpioInput(A, 1);
  soc.setGpioInput(B, 1);
  soc.setGpioInput(SW, 1);
  return { A, B, SW };
}

{
  const client = new EngineClient({ forceLocal: true });
  const soc = client.soc;
  ok(soc.pinmap.get('encoder.btn') === 21, 'the local engine starts on the V4 map',
    String(soc.pinmap.get('encoder.btn')));
  const { A, B, SW } = wireEncoder(soc);
  const keys = new EncoderKeys({ pins: () => ({ a: A, b: B, sw: SW }), setInput: (p, v) => soc.setGpioInput(p, v) });
  keys.idle();
  ok(soc.gpioInputLevel(SW) === 1, 'the switch idles high, so the knob does not read as held');

  const before = soc.pcnt.read(0x30);
  keys.rotate(1);
  const afterCW = soc.pcnt.read(0x30);
  ok(afterCW !== before, '▶ moves the firmware\'s pulse counter', `${before} -> ${afterCW}`);
  keys.rotate(-1);
  ok(soc.pcnt.read(0x30) === before, '◀ moves it back to where it was', `${soc.pcnt.read(0x30)}`);

  ok(typeof soc.pulseGpioInput === 'function', 'the SoC can hold an input and release it itself');
  soc.pulseGpioInput(SW, 0, SHORT_PRESS_MS);
  ok(soc.gpioInputLevel(SW) === 0, 'a press shows up as ENC_SW low on the SoC');
  ok(soc.inputPulses.length === 1, 'and is scheduled to come back up', String(soc.inputPulses.length));
  // run() applies the due pulses between instruction quanta; with no image on
  // this SoC the clock is advanced by hand instead.
  soc.cpu.cycles += Math.round(SHORT_PRESS_MS * 1000 * soc.cpuFreqMHz()) + 1000;
  soc._applyInputPulses();
  ok(soc.gpioInputLevel(SW) === 1 && soc.inputPulses.length === 0,
    'the release lands once the emulated press is over');
}

{
  // A press measured in the chip's clock is what the firmware can see: the
  // sample firmware boots and idles, and a pulse comes back up while it runs.
  const soc = new ESP32S3({});
  soc.pinmap = PinMap.fromJSON({ preset: 'v4' });
  const SW = soc.pinmap.get('encoder.btn');
  soc.setGpioInput(SW, 1);
  soc.loadBinary(buildSampleFirmware().image, { mode: 'app' });
  soc.run(4_000_000);
  const startCycles = soc.clockCycles;
  soc.pulseGpioInput(SW, 0, 20);              // 20 emulated ms, a short slice of clock
  ok(soc.gpioInputLevel(SW) === 0, 'the sample firmware runs with the switch low');
  soc.run(8_000_000);
  ok(soc.gpioInputLevel(SW) === 1, 'and the pulse ends during a run, without the page doing anything',
    `${soc.clockCycles - startCycles} cycles on the clock`);
}

// ---------------------------------------------------------------------------
console.log('== worker engine: the same levels cross the message boundary ==');
class StandInWorker {
  constructor() {
    this.onmessage = null;
    this.engine = new SocEngine();
  }
  postMessage(msg) {
    this.engine.handle(msg);
    const out = [];
    this.engine.flush((m) => out.push(m));
    for (const m of out) if (this.onmessage) this.onmessage({ data: m });
  }
  terminate() {}
}
{
  globalThis.Worker = StandInWorker;
  const client = new EngineClient({ workerUrl: 'stand-in', forceLocal: false });
  ok(client.isWorker === true, 'the client runs the engine in a worker');
  const soc = client.soc;
  const engineSoc = client.worker.engine.soc;
  ok(soc.pinmap.get('encoder.btn') === 21, 'the mirror carries the V4 encoder switch',
    String(soc.pinmap.get('encoder.btn')));

  // What the page does before a boot: hand its pin map to the engine.
  client.setPinmap(soc.pinmap.toJSON());
  ok(engineSoc.pinmap.get('encoder.btn') === 21,
    'the engine gets the V4 encoder switch, not the Custom pin',
    String(engineSoc.pinmap.get('encoder.btn')));
  ok(engineSoc.pinmap.get('encoder.a') === 2 && engineSoc.pinmap.get('encoder.b') === 1,
    'A and B land on GPIO 2 / 1');

  const { A, B, SW } = wireEncoder(engineSoc);
  const keys = new EncoderKeys({ pins: () => ({ a: A, b: B, sw: SW }), setInput: (p, v) => soc.setGpioInput(p, v) });

  const before = engineSoc.pcnt.read(0x30);
  keys.rotate(1);
  ok(engineSoc.pcnt.read(0x30) !== before, 'a key press reaches the worker\'s pulse counter',
    `${before} -> ${engineSoc.pcnt.read(0x30)}`);
  soc.pulseGpioInput(SW, 0, SHORT_PRESS_MS);
  ok(engineSoc.gpioInputLevel(SW) === 0, 'a press arrives low in the worker');
  ok(engineSoc.inputPulses.length === 1, 'with its release scheduled on the worker\'s clock');
  engineSoc.cpu.cycles += Math.round(SHORT_PRESS_MS * 1000 * engineSoc.cpuFreqMHz()) + 1000;
  engineSoc._applyInputPulses();
  ok(engineSoc.gpioInputLevel(SW) === 1, 'and comes back up in the worker');

  // The mirror must not be what the keys are wired to: it has no SoC of its own.
  ok(typeof soc.setGpioInput === 'function', 'the mirror forwards pin writes as messages');
  client.terminate();
  delete globalThis.Worker;
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
