// SoC engine: the emulated chip driven entirely by messages.
//
// The browser can put this on a Web Worker (`soc-worker.js`), and the same
// class runs on the main thread when a Worker is not available (an old browser,
// `file://`, or the DOM-shim test).  Everything here is plain browser JavaScript:
// no DOM, no Node built-ins.
//
// Commands arrive through `handle()`; what the UI has to know leaves through
// `out` (a queue of `{ msg, transfer }`), which the host delivers with
// postMessage or by calling the listener directly.  Nothing else in the engine
// touches the outside world.
import { ESP32S3 } from '../soc/esp32s3.js';
import { PinMap } from '../peripherals/pinmap.js';

/** How often a changed panel is shipped, in milliseconds. */
export const FRAME_INTERVAL_MS = 16;
/** How often the status snapshot (registers, UART, peripherals) is shipped. */
export const STATE_INTERVAL_MS = 200;

/** The parts of a load report the UI and the tests read (no image bytes). */
export function compactReport(report) {
  if (!report) return null;
  return {
    mode: report.mode,
    boot: report.boot,
    slots: (report.slots || []).map((s) => ({ name: s.name, offset: s.offset, size: s.size })),
    appOffset: report.appOffset,
    warning: report.warning || null,
    provisioned: report.provisioned || null,
    selected: report.selected || null,
    images: (report.images || []).map((img) => ({
      label: img.label,
      entry: img.entry,
      flashOff: img.flashOff,
      segments: (img.segments || []).map((s) => ({ addr: s.addr, len: s.len, kind: s.kind, loaded: s.loaded, mappedPages: s.mappedPages })),
    })),
  };
}

export class SocEngine {
  constructor(opts = {}) {
    this.soc = new ESP32S3(opts.soc || {});
    this.out = [];
    this.running = false;
    this.now = opts.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this._stateAt = -Infinity;
    this._frameAt = -Infinity;
    this._pixels = -1;
    this._fb = null;        // last shipped RGB565 copy, for the dirty rows
    this._uartLen = -1;
    this._trap = null;
  }

  // ---- outgoing -------------------------------------------------------
  post(msg, transfer) {
    this.out.push(transfer ? { msg, transfer } : { msg });
  }

  /** Hand the queued messages to `deliver(msg, transfer)`. */
  flush(deliver) {
    while (this.out.length) {
      const item = this.out.shift();
      deliver(item.msg, item.transfer);
    }
  }

  // ---- incoming -------------------------------------------------------
  handle(msg) {
    const soc = this.soc;
    switch (msg.t) {
      case 'init': {
        if (msg.pinmap) this.setPinmap(msg.pinmap);
        this.post({ t: 'ready', profile: soc.profile() });
        this.postState(true);
        break;
      }
      case 'pinmap':
        this.setPinmap(msg.pinmap);
        break;
      case 'loadFlash': {
        try {
          const slots = { ...msg.slots };
          for (const k of ['bootloader', 'partitions', 'app', 'merged']) {
            if (slots[k] && !(slots[k] instanceof Uint8Array)) slots[k] = new Uint8Array(slots[k]);
          }
          if (Array.isArray(slots.extra)) {
            slots.extra = slots.extra.map((e) => ({ ...e, bytes: e.bytes instanceof Uint8Array ? e.bytes : new Uint8Array(e.bytes) }));
          }
          const report = soc.loadFlashSlots({ ...slots, ...(msg.opts || {}) });
          this.post({ t: 'loaded', id: msg.id, report: compactReport(report) });
        } catch (e) {
          this.post({ t: 'loaded', id: msg.id, error: e.message || String(e) });
        }
        this.postState(true);
        this.postFrame(true);
        break;
      }
      case 'loadBinary': {
        try {
          const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes);
          const report = soc.loadBinary(bytes, msg.opts || {});
          this.post({ t: 'loaded', id: msg.id, report: compactReport(report) });
        } catch (e) {
          this.post({ t: 'loaded', id: msg.id, error: e.message || String(e) });
        }
        this.postState(true);
        this.postFrame(true);
        break;
      }
      case 'start':
        this.running = true;
        break;
      case 'stop':
        this.running = false;
        break;
      case 'gpio':
        soc.setGpioInput(msg.pin, msg.value);
        break;
      case 'gpioHold':
        soc.pulseGpioInput(msg.pin, msg.value, msg.ms);
        break;
      case 'si4732':
        if (msg.freq !== undefined) soc.si4732.setFrequency(msg.freq);
        soc.si4732.updateSignal();
        break;
      case 'wifi': {
        if (msg.op === 'toggle') {
          soc.wifi.setEnabled(!soc.wifi.enabled);
          if (soc.wifi.enabled) soc.wifi.scan();
        } else if (msg.op === 'scan') {
          soc.wifi.scan();
        } else if (msg.op === 'connect') {
          const first = soc.wifi.aps[0];
          if (first) soc.wifi.connect(first.ssid, first.auth === 'OPEN' ? '' : 'password123');
        }
        this.postState(true);
        break;
      }
      case 'ble': {
        if (msg.op === 'toggle') soc.ble.setEnabled(!soc.ble.enabled);
        else if (msg.op === 'adv') soc.ble.setAdvertising(!soc.ble.advertising);
        this.postState(true);
        break;
      }
      case 'clearUart':
        soc.uart.bytes.length = 0;
        this._uartLen = 0;
        this.postState(true);
        break;
      case 'clearFlash':
        soc.reset();
        soc.flash.fill(0xff);
        this._fb = null;
        this._pixels = -1;
        this.postState(true);
        this.postFrame(true);
        break;
      case 'reset':
        soc.reset();
        this.postState(true);
        this.postFrame(true);
        break;
      case 'sync':
        // A `sync` may carry an id: the state snapshot echoes it, so a host can
        // tell the answer to *this* request apart from the stream of periodic
        // ones (the worker-thread test relies on it, and so does a UI that wants
        // to know when a command has really landed).
        this.postState(true, msg.id);
        this.postFrame(true);
        break;
      default:
        break;
    }
  }

  setPinmap(json) {
    try {
      this.soc.pinmap = PinMap.fromJSON(typeof json === 'string' ? JSON.parse(json) : json);
    } catch (e) { /* keep the board default */ }
  }

  // ---- execution ------------------------------------------------------
  /**
   * Run for at most `budgetMs` of wall time in small slices.  A trap does not
   * throw out of here: the panel, the UART and the reason for the stop are
   * shipped first, so the UI shows what the firmware did instead of going
   * silent.
   */
  step(budgetMs = 8, sliceInsns = 20000) {
    const soc = this.soc;
    const t0 = this.now();
    if (this._trap) return 0;
    let total = 0;
    try {
      for (;;) {
        total += soc.run(sliceInsns);
        if (soc.cpu.halted) break;
        if (this.now() - t0 >= budgetMs) break;
      }
    } catch (e) {
      this._trap = e && e.message ? e.message : String(e);
      this.running = false;
      this.post({ t: 'halt', reason: this._trap });
    }
    this.pump(false);
    return total;
  }

  /** Ship whatever is due: a changed panel, and the status snapshot. */
  pump(force) {
    this.postFrame(force);
    this.postState(force);
    return this.out.length;
  }

  postFrame(force) {
    const lcd = this.soc.st7789;
    const now = this.now();
    if (!force) {
      if (lcd.pixelsWritten === this._pixels) return false;
      if (now - this._frameAt < FRAME_INTERVAL_MS) return false;
    }
    this._frameAt = now;
    this._pixels = lcd.pixelsWritten;
    const fb = lcd.fb.slice();      // a copy we can hand over (transferred)
    let y0 = 0;
    let y1 = lcd.height - 1;
    const prev = this._fb;
    if (prev && prev.length === fb.length && !force) {
      // Only the rows that changed: a firmware that redraws a value sends a
      // strip, not 108 KB.
      const w = lcd.width;
      y0 = -1;
      y1 = -1;
      for (let y = 0; y < lcd.height; y++) {
        const o = y * w;
        let diff = false;
        for (let x = 0; x < w; x++) {
          if (fb[o + x] !== prev[o + x]) { diff = true; break; }
        }
        if (diff) { if (y0 < 0) y0 = y; y1 = y; }
      }
      if (y0 < 0) { y0 = 0; y1 = -1; }
    }
    this._fb = fb;
    this.post({
      t: 'frame',
      fb,
      width: lcd.width,
      height: lcd.height,
      y0,
      y1,
      pixels: lcd.pixelsWritten,
      displayOn: lcd.displayOn,
    }, [fb.buffer]);
    return true;
  }

  postState(force, id) {
    const soc = this.soc;
    const now = this.now();
    if (!force && now - this._stateAt < STATE_INTERVAL_MS) return false;
    this._stateAt = now;
    const cpu = soc.cpu;
    const uart = soc.uartText();
    const regs = cpu.windowRegs();
    this.post({
      t: 'state',
      running: this.running,
      insns: cpu.insns,
      insns1: soc.cpu1 ? soc.cpu1.insns : 0,
      pc: cpu.pc,
      ps: cpu.ps,
      wb: cpu.wb,
      callinc: cpu.callinc,
      cycles: cpu.cycles,
      insnText: cpu.lastInsn,
      halted: cpu.halted,
      haltReason: cpu.haltReason,
      cpu1Halted: soc.cpu1 ? soc.cpu1.halted : false,
      regs,
      uart,
      uartLen: soc.uart.bytes.length,
      events: soc.events.slice(-12).map((e) => ({ t: e.t, text: e.text })),
      si: soc.si4732.state(),
      wifi: soc.wifi.state(),
      aps: soc.wifi.aps.map((a) => ({ ssid: a.ssid, channel: a.channel, rssi: a.rssi, auth: a.auth })),
      ble: soc.ble.state(),
      pixels: soc.st7789.pixelsWritten,
      displayOn: soc.st7789.displayOn,
      spi: soc.spiLog.length,
      mmio: soc.stats.mmioWrites,
      pinmap: soc.pinmap.toJSON(),
      report: null,
      id,
    });
    return true;
  }
}
