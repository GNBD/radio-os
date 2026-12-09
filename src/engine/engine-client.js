// Engine client: the main thread's handle on the emulated SoC.
//
// In a browser the SoC runs in a Web Worker, so the UI thread never executes a
// firmware instruction and a click, an encoder turn or a file drop is handled
// immediately.  Where a Worker cannot be created (no `Worker` in the page, a
// `file://` document, the DOM-shim test) the same engine runs on the main
// thread and this client exposes the SoC object directly, so the UI code does
// not have two shapes to deal with.
//
// `client.soc` is therefore either the real ESP32S3 (local mode) or a mirror
// that the worker keeps up to date with `state` and `frame` messages.
import { SocEngine } from './soc-engine.js';
import { PinMap } from '../peripherals/pinmap.js';
import { rgb565ToRGBA } from '../peripherals/st7789.js';

/** Read-only stand-in for the parts of the SoC the UI inspects. */
export class SocMirror {
  constructor(client) {
    this.client = client;
    const regs = new Array(16).fill(0);
    this.cpu = {
      insns: 0, pc: 0, ps: 0, wb: 0, callinc: 0, cycles: 0, lastInsn: '', halted: false, haltReason: '',
      _regs: regs,
      ar(i) { return (this._regs[i] || 0) >>> 0; },
      windowRegs() { return this._regs.slice(); },
    };
    this.cpu1 = { insns: 0, halted: false };
    this.st7789 = {
      width: 320, height: 170,
      fb: null,
      pixelsWritten: 0,
      displayOn: false,
      y0: 0, y1: -1,
      toRGBA() {
        if (!this.fb) return new Uint8ClampedArray(this.width * this.height * 4);
        return rgb565ToRGBA(this.fb, this.width, null, 0, this.height - 1);
      },
      state() {
        return { width: this.width, height: this.height, displayOn: this.displayOn, pixels: this.pixelsWritten };
      },
    };
    const si = { powered: false, func: 'off', freqMHz: 0, rssi: 0, snr: 0, lastCommand: '—' };
    this.si4732 = {
      _state: si,
      state() { return this._state; },
      setFrequency(f) { client.send({ t: 'si4732', freq: f }); },
      updateSignal() { client.send({ t: 'si4732' }); },
    };
    const wifi = { enabled: false, ssid: '', ip: '' };
    this.wifi = {
      _state: wifi,
      aps: [],
      get enabled() { return wifi.enabled; },
      state() { return wifi; },
      setEnabled(on) { client.send({ t: 'wifi', op: 'toggle', on }); },
      scan() { client.send({ t: 'wifi', op: 'scan' }); },
      connect() { client.send({ t: 'wifi', op: 'connect' }); },
    };
    const ble = { enabled: false, advertising: false, connections: 0 };
    this.ble = {
      _state: ble,
      get enabled() { return ble.enabled; },
      get advertising() { return ble.advertising; },
      state() { return ble; },
      setEnabled(on) { client.send({ t: 'ble', op: 'toggle', on }); },
      setAdvertising(on) { client.send({ t: 'ble', op: 'adv', on }); },
    };
    this.events = [];
    this.spiLog = { length: 0 };
    this.stats = { mmioWrites: 0 };
    this._uart = '';
    // The pin map is plain data: the main thread keeps the authoritative copy
    // (the pin-map editor edits it) and pushes every change to the engine.
    this.pinmap = PinMap.fromJSON({});
  }

  uartText() { return this._uart; }

  note(text) {
    this.client.send({ t: 'note', text });
    this.events.push({ t: Date.now(), text });
    if (this.events.length > 200) this.events.shift();
  }

  // ---- the same imperative surface the UI uses on the real SoC ----------
  setGpioInput(pin, value) { this.client.send({ t: 'gpio', pin, value }); }
  pulseGpioInput(pin, value, ms) { this.client.send({ t: 'gpioHold', pin, value, ms }); }
  run() { return 0; }
  reset() { this.client.send({ t: 'reset' }); }
  loadBinary(bytes, opts) { return this.client.send({ t: 'loadBinary', bytes, opts }); }
  loadFlashSlots(slots, opts, done) { return this.client.send({ t: 'loadFlash', slots, opts, done }); }
  clearFlash() { this.client.send({ t: 'clearFlash' }); }

  // ---- apply what the worker reports ------------------------------------
  applyState(s) {
    this.cpu.insns = s.insns;
    this.cpu.pc = s.pc;
    this.cpu.ps = s.ps;
    this.cpu.wb = s.wb;
    this.cpu.callinc = s.callinc;
    this.cpu.cycles = s.cycles;
    this.cpu.lastInsn = s.insnText;
    this.cpu.halted = s.halted;
    this.cpu.haltReason = s.haltReason;
    this.cpu._regs = s.regs || this.cpu._regs;
    this.cpu1.insns = s.insns1;
    this.cpu1.halted = s.cpu1Halted;
    this.st7789.pixelsWritten = s.pixels;
    this.st7789.displayOn = s.displayOn;
    this.si4732._state = s.si;
    Object.assign(this.wifi._state, s.wifi || {});
    this.wifi.aps = s.aps || [];
    Object.assign(this.ble._state, s.ble || {});
    this.spiLog.length = s.spi;
    this.stats.mmioWrites = s.mmio;
    this._uart = s.uart;
    this.events = (s.events || []).map((e) => ({ t: e.t, text: e.text }));
  }

  applyFrame(f) {
    this.st7789.fb = f.fb;
    this.st7789.width = f.width;
    this.st7789.height = f.height;
    this.st7789.pixelsWritten = f.pixels;
    this.st7789.displayOn = f.displayOn;
    this.st7789.y0 = f.y0;
    this.st7789.y1 = f.y1;
  }
}

export class EngineClient {
  /**
   * @param {object} opts
   * @param {URL|string} [opts.workerUrl] module URL of the worker entry
   * @param {boolean} [opts.forceLocal] never spawn a Worker (tests, debugging)
   * @param {function} [opts.onMessage] receives every message from the engine
   */
  constructor(opts = {}) {
    this.isWorker = false;
    this.onMessage = opts.onMessage || (() => {});
    this._pending = new Map(); // request id -> callback (load commands)
    this._nextId = 1;
    this.soc = null;
    this.worker = null;
    this.local = null;
    this.lastProfile = null;

    if (!opts.forceLocal && opts.workerUrl && typeof Worker === 'function') {
      try {
        this.worker = new Worker(opts.workerUrl, { type: 'module', name: 'radio-os-soc' });
        this.isWorker = true;
        this.soc = new SocMirror(this);
        this.worker.onmessage = (e) => this._receive(e.data);
        this.worker.onerror = (e) => this.onMessage({ t: 'engine-error', message: (e && e.message) || 'worker error' });
      } catch (e) {
        this.worker = null;
        this.isWorker = false;
      }
    }
    if (!this.isWorker) {
      this.local = new SocEngine();
      this.soc = this.local.soc;
    }
  }

  /**
   * Send one command to the engine (the worker, or straight to the SoC).
   *
   * A command may carry `done(report, error)`, which the `loaded` reply calls.
   * In local mode that reply arrives before `send` returns, so the UI behaves
   * exactly as it did when it called the SoC directly.  Image buffers are
   * copied by the structured clone rather than transferred: the caller keeps
   * its copy (the embedded firmware is fetched once and booted many times).
   */
  send(msg) {
    const out = { ...msg };
    const done = out.done;
    delete out.done;
    if (done) {
      const id = this._nextId++;
      out.id = id;
      this._pending.set(id, done);
    }
    if (this.isWorker) {
      this.worker.postMessage(out);
      return undefined;
    }
    this.local.handle(out);
    this.local.flush((m) => this._receive(m));
    return undefined;
  }

  _receive(msg) {
    if (msg.t === 'frame') {
      if (this.isWorker) this.soc.applyFrame(msg);
    } else if (msg.t === 'state') {
      if (this.isWorker) this.soc.applyState(msg);
    } else if (msg.t === 'loaded') {
      const cb = msg.id ? this._pending.get(msg.id) : null;
      if (msg.id) this._pending.delete(msg.id);
      if (cb) cb(msg.error ? null : msg.report, msg.error);
    } else if (msg.t === 'ready') {
      this.lastProfile = msg.profile;
    }
    this.onMessage(msg);
  }

  // ---- lifecycle --------------------------------------------------------
  start() { this.send({ t: 'start' }); }
  stop() { this.send({ t: 'stop' }); }
  setPinmap(json) { this.send({ t: 'pinmap', pinmap: json }); }
  clearUart() { this.send({ t: 'clearUart' }); }
  clearFlash() { this.send({ t: 'clearFlash' }); }
  sync() { this.send({ t: 'sync' }); }
  terminate() { if (this.worker) this.worker.terminate(); this.worker = null; }

  /**
   * Program the flash and (re)start the core.  `done(report, error)` runs when
   * the engine has placed the images -- immediately in local mode, a message
   * later in Worker mode.
   */
  loadFlashSlots(slots, opts, done) {
    if (typeof opts === 'function') { done = opts; opts = undefined; }
    this.send({ t: 'loadFlash', slots, opts, done });
  }
  loadBinary(bytes, opts, done) {
    if (typeof opts === 'function') { done = opts; opts = undefined; }
    this.send({ t: 'loadBinary', bytes, opts, done });
  }
}
