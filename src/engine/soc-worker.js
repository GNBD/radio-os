// Web Worker entry for the emulated ESP32-S3.
//
// The worker owns nothing but the SoC: it applies the commands the page sends
// (boot this image, pull this pin low, retune) and ships back the panel, the
// UART and a status snapshot.  The page's UI thread therefore never executes a
// firmware instruction, so buttons, the encoder and file drops respond at once
// even while a 30-million-instruction boot is running, and the CPU itself is
// free to run flat out instead of being sliced up by requestAnimationFrame.
//
// Scheduling: a worker has no requestAnimationFrame.  The loop hands control
// back through a MessageChannel port, which is a task the browser runs as soon
// as it can; tasks the page posted before it (a click, an encoder detent, a
// new image) are served first, so input is never starved and never queued
// behind a long slice.  When the engine is stopped the loop sleeps.
import { SocEngine } from './soc-engine.js';

const engine = new SocEngine();
const channel = new MessageChannel();
let scheduled = false;
let slices = 0;

const deliver = (msg, transfer) => {
  if (transfer && transfer.length) self.postMessage(msg, transfer);
  else self.postMessage(msg);
};

function schedule() {
  if (scheduled) return;
  scheduled = true;
  // A port task runs ahead of anything the page queued later, which is what
  // keeps input from waiting behind a slice.  Every 16th turn goes through a
  // timer instead, so the loop also yields to the *other* task sources (a
  // browser is free to treat a port ping as its own source; a Node worker
  // thread only drains them between macrotasks).
  if ((++slices & 15) === 0) setTimeout(fire, 0);
  else channel.port2.postMessage(0);
}

function fire() {
  scheduled = false;
  if (!engine.running) return;
  // ~10 ms of work per turn: long enough to keep the core busy, short enough
  // that a burst of input is still handled promptly.
  engine.step(10, 40000);
  engine.flush(deliver);
  if (engine.running) schedule();
}

channel.port1.onmessage = fire;

self.onmessage = (event) => {
  engine.handle(event.data);
  engine.flush(deliver);
  if (engine.running) schedule();
};
