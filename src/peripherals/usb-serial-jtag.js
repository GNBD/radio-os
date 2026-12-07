// USB Serial/JTAG controller, 0x60038000 — the console the Arduino core opens
// with `CDCOnBoot=cdc` / `USBMode=hwcdc` (the ATS-Mini V4 board settings).
//
// Why this block has to exist for the real firmware:
//
//   The recovery/DBFM image is built with FQBN
//   `esp32:esp32:esp32s3:CDCOnBoot=cdc,...,USBMode=hwcdc`, so `Serial` is the
//   Arduino `HWCDC` class and the ESP-IDF console (`ESP_EARLY_LOGI`, and with
//   it every boot log line) is routed to this controller instead of UART0.
//   Before this model existed the first boot log of
//   `ats-mini-recovery-4.3.6.bin` produced **0 UART0 bytes**: the firmware had
//   printed, but every character went to an unmapped register page and was
//   dropped.  The only traffic the old model saw was the CDC ISR polling
//   INT_RAW (0x08) and writing INT_CLR (0x14), which read back 0 forever.
//
// Register map (TRM "USB Serial/JTAG Controller", usb_serial_jtag_struct.h):
//
//   0x00 EP1           TX/RX FIFO byte (write = push a TX byte)
//   0x04 EP1_CONF      bit0 WR_DONE (flush), bit1 SERIAL_IN_EP_DATA_FREE,
//                      bit2 SERIAL_OUT_EP_DATA_AVAIL
//   0x08 INT_RAW       bit1 SOF, bit2 SERIAL_OUT_RECV_PKT, bit3 SERIAL_IN_EMPTY,
//                      bit9 USB_BUS_RESET
//   0x0c INT_ST        INT_RAW & INT_ENA
//   0x10 INT_ENA
//   0x14 INT_CLR       write 1 to ack a raw bit
//   0x18 CONF0         PHY/pad control (reads back what was written)
//   0x24 FRAM_NUM      SOF frame counter (nonzero = a host is talking to us)
//
// The model is a terminal, not a USB stack: the host side is always attached,
// the IN endpoint is always free (a real CDC-ACM host drains a 64-byte packet
// per IN token), and every byte the firmware pushes is appended to `tx`, which
// the boot probe prints as the console log.  SERIAL_IN_EMPTY is raised when the
// firmware flushes, which is the ack `HWCDC::write` waits for to keep draining
// its ring buffer.

/** USB Serial/JTAG controller base. */
export const USB_SERIAL_JTAG_BASE = 0x60038000;
/** Interrupt-matrix source of the controller (interrupts.h, ESP32-S3). */
export const USB_SERIAL_JTAG_INTR_SOURCE = 96;

const R_EP1 = 0x00;
const R_EP1_CONF = 0x04;
const R_INT_RAW = 0x08;
const R_INT_ST = 0x0c;
const R_INT_ENA = 0x10;
const R_INT_CLR = 0x14;
const R_CONF0 = 0x18;
const R_FRAM_NUM = 0x24;

const EP1_WR_DONE = 1 << 0;
const EP1_IN_FREE = 1 << 1;
const EP1_OUT_AVAIL = 1 << 2;

const INT_SOF = 1 << 1;
const INT_OUT_RECV = 1 << 2;
const INT_IN_EMPTY = 1 << 3;
const INT_BUS_RESET = 1 << 9;

export class UsbSerialJtag {
  constructor(soc) {
    this.soc = soc;
    this.regs = new Uint32Array(0x1000 / 4);
    this.regs[R_EP1_CONF >>> 2] = EP1_IN_FREE;
    this.intRaw = 0;
    this.intEna = 0;
    this.tx = [];           // bytes written to the console, in order
    this.rx = [];           // bytes waiting for the firmware to read
    this.bytesIn = 0;       // EP1 writes seen
    this.flushes = 0;
    this.line = breakLine(this.tx);
  }

  /** Console text the firmware printed (the USB-CDC counterpart of UART0). */
  text() {
    return new TextDecoder().decode(new Uint8Array(this.tx));
  }

  /** Feed a byte to the firmware as if it were typed on the USB console. */
  pushRx(byte) {
    this.rx.push(byte & 0xff);
    this.intRaw |= INT_OUT_RECV;
    this._refresh();
  }

  _refresh() {
    const st = this.intRaw & this.intEna;
    this.regs[R_INT_ST >>> 2] = st >>> 0;
    // The controller's interrupt line is a level: it stays asserted while a
    // status bit the firmware enabled is still pending.
    this.soc._setLevelSource(USB_SERIAL_JTAG_INTR_SOURCE, st !== 0);
  }

  onTick(ms, tickMs) {
    // One SOF per USB frame (1 ms).  The raw bit is what `HWCDC::isPlugged()`
    // reads; the interrupt is left to INT_ENA, and Arduino deliberately does
    // not enable it.
    this.intRaw |= INT_SOF;
    this.regs[R_FRAM_NUM >>> 2] = (this.regs[R_FRAM_NUM >>> 2] + 1) & 0x7ff;
    this._refresh();
  }

  read(o) {
    switch (o) {
      case R_EP1:
        if (this.rx.length) {
          const b = this.rx.shift();
          if (!this.rx.length) this.intRaw &= ~INT_OUT_RECV;
          this._refresh();
          return b;
        }
        return 0;
      case R_EP1_CONF:
        // An always-free IN endpoint plus the sticky flags the firmware set.
        return (this.regs[R_EP1_CONF >>> 2] | EP1_IN_FREE) >>> 0;
      case R_INT_RAW: return this.intRaw >>> 0;
      case R_INT_ST: return (this.intRaw & this.intEna) >>> 0;
      case R_INT_ENA: return this.intEna >>> 0;
      default: return this.regs[o >>> 2] >>> 0;
    }
  }

  write(o, v) {
    v >>>= 0;
    switch (o) {
      case R_EP1: {
        // One TX FIFO byte.  A real host reads it on the next IN token; here it
        // goes straight to the console log.
        this.tx.push(v & 0xff);
        if (this.tx.length > 256 * 1024) this.tx.splice(0, 64 * 1024);
        this.bytesIn++;
        return;
      }
      case R_EP1_CONF: {
        if (v & EP1_WR_DONE) {
          // WR_DONE is the "flush this FIFO packet to the host" command.  The
          // hardware hands the packet over and then raises SERIAL_IN_EMPTY, the
          // ack the CDC ISR uses to move more bytes out of its ring buffer.
          this.flushes++;
          this.intRaw |= INT_IN_EMPTY;
          this._refresh();
          this.regs[R_EP1_CONF >>> 2] &= ~EP1_WR_DONE;
          return;
        }
        this.regs[R_EP1_CONF >>> 2] = (v & ~EP1_IN_FREE) >>> 0;
        return;
      }
      case R_INT_ENA:
        this.intEna = v >>> 0;
        this._refresh();
        return;
      case R_INT_CLR:
        this.intRaw &= ~v;
        this._refresh();
        return;
      default:
        this.regs[o >>> 2] = v >>> 0;
    }
  }

  stateJSON() {
    return {
      txBytes: this.tx.length,
      flushes: this.flushes,
      intRaw: this.intRaw >>> 0,
      intEna: this.intEna >>> 0,
      connected: (this.regs[R_FRAM_NUM >>> 2] & 0x7ff) !== 0,
    };
  }
}

function breakLine(tx) {
  return tx.length;
}
