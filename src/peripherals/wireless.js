// Virtual Wi-Fi and BLE radios.
//
// Stage 1 has no ESP-IDF Wi-Fi/BT driver running (that needs the RF PHY,
// interrupts and the binary blobs), so these are honest stubs that model the
// *observable* radio state: scanned access points, association/IP state and BLE
// advertising/connection state.  The UI can drive them, and the emulated
// firmware can nudge them through the virtual control block at 0x600A0000
// (VENDOR_WIFI_CTRL) documented in soc/esp32s3.js.

export class VirtualWifi {
  constructor() {
    this.enabled = false;
    this.mode = 'STA';
    this.ip = '0.0.0.0';
    this.ssid = '';
    this.channel = 0;
    this.rssi = 0;
    this.scanning = false;
    this.aps = [
      { ssid: 'ATS-MINI-LAB', channel: 1, rssi: -42, auth: 'WPA2' },
      { ssid: 'HOME-5G', channel: 36, rssi: -58, auth: 'WPA2' },
      { ssid: 'Pohang_Free_WiFi', channel: 6, rssi: -67, auth: 'OPEN' },
      { ssid: 'SI4732-AP', channel: 11, rssi: -73, auth: 'WPA2' },
    ];
    this.log = [];
  }

  setEnabled(on) {
    this.enabled = !!on;
    this.note(on ? 'radio enabled' : 'radio disabled');
    if (!on) {
      this.ssid = '';
      this.ip = '0.0.0.0';
      this.channel = 0;
      this.rssi = 0;
    }
    return this.enabled;
  }

  scan() {
    if (!this.enabled) return [];
    this.scanning = true;
    this.note('scan started');
    return this.aps;
  }

  connect(ssid, password = '') {
    const ap = this.aps.find((a) => a.ssid === ssid);
    if (!this.enabled || !ap) {
      this.note(`connect failed: ${ssid}`);
      return { ok: false, reason: 'NO_AP' };
    }
    if (ap.auth !== 'OPEN' && password.length < 8) {
      this.note(`connect failed (auth): ${ssid}`);
      return { ok: false, reason: 'AUTH' };
    }
    this.ssid = ssid;
    this.channel = ap.channel;
    this.rssi = ap.rssi;
    this.ip = '192.168.4.' + (20 + (ssid.length % 200));
    this.note(`connected to ${ssid} (ch${ap.channel}) ip ${this.ip}`);
    return { ok: true, ip: this.ip };
  }

  disconnect() {
    this.note(`disconnected from ${this.ssid || '-'}`);
    this.ssid = '';
    this.ip = '0.0.0.0';
    this.channel = 0;
  }

  note(s) {
    this.log.push({ t: Date.now(), s });
    if (this.log.length > 50) this.log.shift();
  }

  state() {
    return {
      enabled: this.enabled,
      mode: this.mode,
      ssid: this.ssid,
      ip: this.ip,
      channel: this.channel,
      rssi: this.rssi,
      aps: this.aps,
      log: this.log.slice(-6),
    };
  }
}

export class VirtualBle {
  constructor() {
    this.enabled = false;
    this.advertising = false;
    this.name = 'ATS-Mini';
    this.connections = 0;
    this.mtu = 23;
    this.log = [];
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!on) { this.advertising = false; this.connections = 0; }
    this.note(on ? 'controller enabled' : 'controller disabled');
  }

  setAdvertising(on) {
    this.advertising = this.enabled && !!on;
    this.note(this.advertising ? 'advertising as ' + this.name : 'advertising stopped');
  }

  connect() {
    if (!this.enabled || !this.advertising) return false;
    this.connections++;
    this.note('central connected');
    return true;
  }

  disconnect() {
    if (this.connections > 0) this.connections--;
    this.note('central disconnected');
  }

  note(s) {
    this.log.push({ t: Date.now(), s });
    if (this.log.length > 50) this.log.shift();
  }

  state() {
    return {
      enabled: this.enabled,
      advertising: this.advertising,
      name: this.name,
      connections: this.connections,
      mtu: this.mtu,
      log: this.log.slice(-6),
    };
  }
}
