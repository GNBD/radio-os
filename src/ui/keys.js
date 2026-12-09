// Encoder keys: ◀ / OK / ▶ / LONG drive the board's encoder pins.
//
// ◀ and ▶ walk one quadrature detent on ENC_A/ENC_B — the same Gray sequence a
// mechanical encoder produces — so the firmware's PCNT decoder sees the
// direction as well as the count.  OK and LONG pull ENC_SW low and let it go:
// OK is a short press, LONG is a long one.
//
// The switch is a level and the firmware measures it with *its own* clock, not
// the page's: button_poll() debounces for 30 ms and calls a press of 800 ms a
// long press, both in emulated milliseconds.  The emulated core retires about a
// million instructions per emulated second, so the firmware's main loop only
// looks at the switch a handful of times per hundred emulated milliseconds, and
// a hold timed by wall-clock is gone long before the next look.  A press is
// therefore a pulse in emulated time: the pin goes low now and the SoC releases
// it after `holdMs` of its own clock, whatever the emulator's speed.  A pulse
// cannot be left stuck either, so a lost pointerup or keyup has nothing to leave
// down.
//
// The pin numbers are read from `pins()` on every detent and every press, so a
// pin-map change takes effect on the next key without rebinding anything.

/**
 * A LONG press holds the switch past the firmware's 0.8 s long-press mark, plus
 * room for the loop to notice the press and the release.
 */
export const LONG_PRESS_MS = 1100;

/**
 * OK: several main-loop turns of the firmware — enough for its 30 ms debounce to
 * settle and see the release, and well short of the long-press mark.
 */
export const SHORT_PRESS_MS = 250;

// One detent is a full quadrature cycle on ENC_A/ENC_B that starts and ends on
// the idle level (both lines high, the board's pull-ups): 11 → 01 → 00 → 10 → 11
// clockwise and the reverse counter-clockwise.  Both lines are put back to idle
// first, so a detent never begins from whatever level a lost event left behind.
const IDLE = [1, 1];
const DETENT_CW = [[0, 1], [0, 0], [1, 0], [1, 1]];
const DETENT_CCW = [[1, 0], [0, 0], [0, 1], [1, 1]];

const ARROW_RIGHT = new Set(['ArrowRight', 'ArrowUp']);
const ARROW_LEFT = new Set(['ArrowLeft', 'ArrowDown']);
const SHORT_PRESS_KEY = new Set(['Enter', ' ']);

/** True for the fields that keep their own keys. */
export function isTypingTarget(el) {
  if (!el || !el.tagName) return false;
  const t = String(el.tagName).toUpperCase();
  return t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA' || el.isContentEditable === true;
}

export class EncoderKeys {
  /**
   * @param {object} opts
   * @param {function} opts.pins     returns { a, b, sw } GPIO numbers
   * @param {function} opts.setInput (pin, 0|1) drives a pin from outside
   * @param {function} [opts.pulse]  (pin, value, ms) drives a pin and lets it go
   *                                 after `ms` of emulated time
   * @param {function} [opts.onNote] receives a one-line description of a press
   * @param {function} [opts.now]    clock, for the note's duration only
   */
  constructor({ pins, setInput, pulse, onNote = () => {}, now } = {}) {
    this.pins = pins;
    this.setInput = setInput;
    this.pulse = pulse || null;
    this.onNote = onNote;
    this.now = now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.detents = 0;
    this.presses = 0;
    this.lastPulse = null;
  }

  /** One detent; `dir` > 0 is clockwise (higher frequency on the device). */
  rotate(dir) {
    const { a, b } = this.pins() || {};
    if (!(a >= 0) || !(b >= 0)) return false;
    this.setInput(a, IDLE[0]);
    this.setInput(b, IDLE[1]);
    for (const [av, bv] of (dir > 0 ? DETENT_CW : DETENT_CCW)) {
      this.setInput(a, av);
      this.setInput(b, bv);
    }
    this.detents += dir > 0 ? 1 : -1;
    return true;
  }

  /** Leave the encoder on its idle level: A and B high, switch released. */
  idle() {
    const { a, b, sw } = this.pins() || {};
    if (!(a >= 0) || !(b >= 0)) return false;
    this.setInput(a, IDLE[0]);
    this.setInput(b, IDLE[1]);
    if (sw >= 0) this.setInput(sw, 1);
    return true;
  }

  /**
   * One press of the switch: low now, released after `holdMs` of emulated time.
   */
  switchPulse(holdMs, note) {
    const { sw } = this.pins() || {};
    if (!(sw >= 0)) return false;
    this.presses++;
    this.lastPulse = { ms: holdMs, at: this.now() };
    if (this.pulse) this.pulse(sw, 0, holdMs);
    else {
      // No pulse-capable target: fall back to a release timed by the page.
      this.setInput(sw, 0);
      setTimeout(() => this.setInput(sw, 1), Math.min(holdMs, 900) / 8);
    }
    if (note) this.onNote(note);
    return true;
  }

  /**
   * Pointer binding for one key: `down` runs on pointerdown, `up` on
   * pointerup/pointercancel.  The default action is dropped so a held key does
   * not select text or open the context menu.
   */
  attach(el, handlers = {}) {
    if (!el || !el.addEventListener) return;
    const down = (e) => {
      if (e && e.button !== undefined && e.button > 0) return;
      if (e && e.preventDefault) e.preventDefault();
      const id = e && e.pointerId;
      if (id !== undefined && el.setPointerCapture) {
        try { el.setPointerCapture(id); } catch (err) { /* capture is optional */ }
      }
      if (handlers.down) handlers.down(e);
    };
    const up = (e) => { if (handlers.up) handlers.up(e); };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  /**
   * Keyboard binding: ← → spin, Enter/Space is a short press, L is a long press.
   * A focused input keeps its own keys.
   */
  attachKeyboard(target, { onRotate } = {}) {
    const t = target || (typeof window !== 'undefined' ? window : null);
    if (!t || !t.addEventListener) return;
    const spin = onRotate || ((d) => this.rotate(d));
    t.addEventListener('keydown', (e) => {
      if (isTypingTarget(e.target)) return;
      const k = e.key;
      if (ARROW_RIGHT.has(k)) { if (e.preventDefault) e.preventDefault(); spin(1); return; }
      if (ARROW_LEFT.has(k)) { if (e.preventDefault) e.preventDefault(); spin(-1); return; }
      if (e.repeat) return;
      if (SHORT_PRESS_KEY.has(k)) {
        if (e.preventDefault) e.preventDefault();
        this.switchPulse(SHORT_PRESS_MS, `OK · 짧게 누름 (SW low ${SHORT_PRESS_MS} ms)`);
        return;
      }
      if (k === 'l' || k === 'L') {
        if (e.preventDefault) e.preventDefault();
        this.switchPulse(LONG_PRESS_MS, `LONG · 길게 누름 (SW low ${LONG_PRESS_MS} ms)`);
      }
    });
  }
}
