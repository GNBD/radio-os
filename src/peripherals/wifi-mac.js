// Wi-Fi MAC / modem power handshake block, 0x60033000.
//
// Turning the Wi-Fi MAC's clock/power domain on is a handshake: the driver
// writes the "request" bit and then waits for the hardware to acknowledge it.
// In the real PHY bring-up path of GNBD_miniradio_1.2.33_app.bin that wait
// lives at 0x420BFFFC:
//
//   0x420BB002  movi a8, 2                      ; request bit 1
//   0x420BB007  l32i a3, [0x60033D14]
//   0x420BB009  or   a3, a3, a8
//   0x420BB00F  s32i a3, [0x60033D14]           ; request the domain
//   0x420BB016  bbci a3, 0, 0x420BB011          ; spin until acknowledgement
//
// Register 0x60033D14 is therefore two fields of one 32-bit word: bit 1 is the
// request (driver owned) and bit 0 is the acknowledgement (hardware owned).
// The SoC's catch-all register bank mirrored the write, so bit 1 was visible
// but bit 0 never came, and the boot sat in that loop after the PHY finished
// its full calibration and saved the result.
//
// Here the domain is on as soon as it is requested, so the acknowledgement is
// reported by the same read that sees the request.  Every other register in
// the window is a plain 32-bit register that reads back.

/** WiFi MAC + modem power/clock block base. */
export const WIFI_MAC_BASE = 0x60033000;
/** 0x60033D14: MAC clock-domain request (bit 1) / acknowledge (bit 0). */
export const MAC_PWR_CTRL = 0xd14;
export const MAC_PWR_REQUEST = 1 << 1;
export const MAC_PWR_ACK = 1 << 0;

export class WifiMacPower {
  constructor() {
    this.regs = new Uint32Array(0x1000 / 4);
    this.requests = 0;
  }

  read(o) {
    const v = this.regs[(o >>> 2) & (this.regs.length - 1)] >>> 0;
    // The acknowledgement is a hardware status bit: it follows the request.
    if (o === MAC_PWR_CTRL && (v & MAC_PWR_REQUEST)) return (v | MAC_PWR_ACK) >>> 0;
    return v;
  }

  write(o, v, mask) {
    const i = (o >>> 2) & (this.regs.length - 1);
    if (mask === 0xffffffff) this.regs[i] = v >>> 0;
    else this.regs[i] = ((this.regs[i] & ~mask) | (v & mask)) >>> 0;
    if (o === MAC_PWR_CTRL && (this.regs[i] & MAC_PWR_REQUEST)) this.requests++;
  }

  stateJSON() {
    return { requests: this.requests, ctrl: this.read(MAC_PWR_CTRL) >>> 0 };
  }
}
