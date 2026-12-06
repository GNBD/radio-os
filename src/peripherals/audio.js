// Virtual audio sources for the emulated receiver.
//
// The firmware never produces audio here (a real one would push PCM to the
// SI4732/DAC); these are the *sound of the virtual tuner* that the user selects
// in the peripheral panel: broadcast noise/music, CW, RTTY, SSTV and MP3.
// Everything is synthesised with the Web Audio API, so no assets are needed.
// In Node (tests) the class turns into a no-op.

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.node = null;
    this.mode = 'off';
    this.volume = 0.15;
    this.freqMHz = 98.9;
    this.running = false;
    this.timer = null;
    this.available = typeof window !== 'undefined' && !!(window.AudioContext || window.webkitAudioContext);
    this.mp3 = null;
  }

  async start(mode = 'broadcast') {
    if (!this.available) return false;
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.setMode(mode);
    return true;
  }

  setMode(mode) {
    this.mode = mode;
    this.stopNode();
    if (!this.ctx) return;
    if (mode === 'off') return;
    if (mode === 'mp3') { this.startMp3(); return; }
    this.startSynth(mode);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.value = this.volume;
  }

  startSynth(mode) {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.value = 0.0001;
    gain.connect(this.master);
    const nodes = [];

    const noiseBuffer = () => {
      const len = ctx.sampleRate * 2;
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      let last = 0;
      for (let i = 0; i < len; i++) {
        last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02;
        d[i] = last * 3.5;
      }
      return buf;
    };

    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuffer();
    noise.loop = true;
    const noiseGain = ctx.createGain();
    noiseGain.gain.value = mode === 'broadcast' ? 0.10 : 0.04;
    noise.connect(noiseGain).connect(gain);
    noise.start();
    nodes.push(noise);

    if (mode === 'broadcast') {
      // a wandering tone, like an off-station carrier with music
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = 220 + (this.freqMHz % 7) * 30;
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.23;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 60;
      lfo.connect(lfoGain).connect(osc.frequency);
      const og = ctx.createGain();
      og.gain.value = 0.05;
      osc.connect(og).connect(gain);
      osc.start(); lfo.start();
      nodes.push(osc, lfo);
    } else if (mode === 'cw') {
      // Morse "CQ CQ DE ATS MINI" at ~18 wpm
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 700;
      const cw = ctx.createGain();
      cw.gain.value = 0;
      osc.connect(cw).connect(gain);
      osc.start();
      nodes.push(osc);
      const pattern = 'CQ CQ DE ATS MINI ';
      const morse = { C: '-.-.', Q: '--.-', D: '-..', E: '.', A: '.-', T: '-', S: '...', M: '--', I: '..', N: '-.', ' ': ' ' };
      let i = 0;
      const tick = () => {
        if (this.mode !== 'cw' || !this.ctx) return;
        const ch = pattern[i % pattern.length];
        i++;
        const sym = morse[ch] || ' ';
        cw.gain.cancelScheduledValues(ctx.currentTime);
        cw.gain.setValueAtTime(0, ctx.currentTime);
        let t = 0;
        for (const s of sym) {
          if (s === '.') { cw.gain.setValueAtTime(0.35, ctx.currentTime + t); cw.gain.setValueAtTime(0, ctx.currentTime + t + 0.055); t += 0.075; }
          else if (s === '-') { cw.gain.setValueAtTime(0.35, ctx.currentTime + t); cw.gain.setValueAtTime(0, ctx.currentTime + t + 0.15); t += 0.17; }
          else t += 0.09;
        }
        this.timer = setTimeout(tick, (t + 0.12) * 1000);
      };
      tick();
    } else if (mode === 'rtty') {
      // 45.45 baud FSK, 170 Hz shift, marked/idle tones
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 1000;
      const g2 = ctx.createGain();
      g2.gain.value = 0.15;
      osc.connect(g2).connect(gain);
      osc.start();
      nodes.push(osc);
      const tick = () => {
        if (this.mode !== 'rtty' || !this.ctx) return;
        const bit = Math.random() > 0.5 ? 1170 : 1000;
        osc.frequency.setTargetAtTime(bit, ctx.currentTime, 0.003);
        this.timer = setTimeout(tick, 60);
      };
      tick();
    } else if (mode === 'sstv') {
      // slow scan: sweeping tone with sync pulses
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      const g2 = ctx.createGain();
      g2.gain.value = 0.12;
      osc.connect(g2).connect(gain);
      osc.start();
      nodes.push(osc);
      const tick = () => {
        if (this.mode !== 'sstv' || !this.ctx) return;
        osc.frequency.cancelScheduledValues(ctx.currentTime);
        osc.frequency.setValueAtTime(1500, ctx.currentTime);
        osc.frequency.linearRampToValueAtTime(2300, ctx.currentTime + 0.25);
        osc.frequency.setValueAtTime(1200, ctx.currentTime + 0.27);
        this.timer = setTimeout(tick, 320);
      };
      tick();
    }

    gain.gain.setTargetAtTime(mode === 'cw' ? 0.6 : 0.5, now, 0.05);
    this.node = { gain, nodes };
    this.running = true;
  }

  async startMp3() {
    // user picks a local file; played through the same master gain
    if (!this.ctx) return;
    if (!this.mp3File) return;
    const el = new Audio(URL.createObjectURL(this.mp3File));
    el.loop = true;
    el.volume = 0.9;
    const src = this.ctx.createMediaElementSource(el);
    src.connect(this.master);
    await el.play().catch(() => {});
    this.node = { gain: this.master, nodes: [src], element: el };
    this.running = true;
  }

  setMp3File(file) {
    this.mp3File = file;
    if (this.mode === 'mp3') this.setMode('mp3');
  }

  stopNode() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.node) return;
    try {
      for (const n of this.node.nodes) { if (n.stop) n.stop(); if (n.disconnect) n.disconnect(); }
      if (this.node.element) { this.node.element.pause(); this.node.element.src = ''; }
    } catch (e) { /* already stopped */ }
    this.node = null;
    this.running = false;
  }

  stop() {
    this.stopNode();
    this.mode = 'off';
  }
}
