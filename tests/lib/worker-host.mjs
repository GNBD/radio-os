parentPortShim();
// A Worker host for src/engine/soc-worker.js.
//
// Node has no `self` in a worker thread, and the worker entry is written for
// the browser (`self.onmessage` / `self.postMessage`).  This file provides just
// that surface and then imports the real entry point, so the test exercises the
// actual worker module: its message loop, its MessageChannel scheduling and its
// transferred frame buffers.
import { parentPort } from 'node:worker_threads';

function parentPortShim() {
  globalThis.self = {
    set onmessage(fn) { parentPort.on('message', (data) => fn({ data })); },
    get onmessage() { return null; },
    postMessage(msg, transfer) { parentPort.postMessage(msg, transfer); },
  };
}

await import('../../src/engine/soc-worker.js');
