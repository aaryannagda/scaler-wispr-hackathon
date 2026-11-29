// Audio helpers for the Wispr Flow speech engine. Pure functions and small classes, no DOM,
// so they run (and are tested) in Node as well as the browser.

export const TARGET_RATE = 16000; // Wispr expects 16 kHz mono int16 PCM
export const PACKET_SAMPLES = 800; // 50 ms packets at 16 kHz
export const PACKET_SECONDS = PACKET_SAMPLES / TARGET_RATE;

/** Streaming linear-interpolation resampler (e.g. 48 kHz mic → 16 kHz). Keeps state across chunks. */
export class Resampler {
  constructor(inRate, outRate = TARGET_RATE) {
    this.step = inRate / outRate;
    this.pos = 0;
    this.prev = 0;
  }

  process(input) {
    const out = [];
    while (this.pos < input.length - 1) {
      const i = Math.floor(this.pos);
      const f = this.pos - i;
      const s0 = i < 0 ? this.prev : input[i];
      const s1 = input[i + 1];
      out.push(s0 + (s1 - s0) * f);
      this.pos += this.step;
    }
    this.pos -= input.length;
    if (input.length) this.prev = input[input.length - 1];
    return Float32Array.from(out);
  }
}

/** Float samples in [-1, 1] → little-endian int16. */
export function floatToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

export function rms(samples) {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

/** Wrap int16 PCM in a 44-byte RIFF/WAV header (used for the REST endpoint). */
export function wavFromPcm16(pcm, sampleRate = TARGET_RATE) {
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true); // PCM chunk size
  v.setUint16(20, 1, true); // PCM format
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  new Int16Array(buf, 44).set(pcm);
  return new Uint8Array(buf);
}

export function bytesToBase64(bytes) {
  if (typeof btoa === 'function') {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  return Buffer.from(bytes).toString('base64');
}

export const pcmToBase64 = (pcm) => bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));

export function concatPcm(chunks) {
  const out = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

/** Cuts a float stream into fixed 50 ms int16 packets with their loudness. */
export class Packetizer {
  constructor(size = PACKET_SAMPLES) {
    this.size = size;
    this.buf = new Float32Array(size);
    this.fill = 0;
  }

  push(samples, onPacket) {
    let i = 0;
    while (i < samples.length) {
      const n = Math.min(this.size - this.fill, samples.length - i);
      this.buf.set(samples.subarray(i, i + n), this.fill);
      this.fill += n;
      i += n;
      if (this.fill === this.size) {
        onPacket({ pcm: floatToInt16(this.buf), rms: rms(this.buf) });
        this.fill = 0;
      }
    }
  }
}

/**
 * Energy-based voice activity detector over 50 ms packets, with an adaptive noise floor.
 * Speech starts after `startPackets` loud packets and ends after `endPackets` quiet ones.
 */
export class Vad {
  constructor({ minLevel = 0.012, ratio = 3, startPackets = 3, endPackets = 14 } = {}) {
    Object.assign(this, { minLevel, ratio, startPackets, endPackets });
    this.noise = 0.004;
    this.reset();
  }

  reset() {
    this.loud = 0;
    this.quiet = 0;
    this.speaking = false;
  }

  threshold() { return Math.max(this.minLevel, this.noise * this.ratio); }

  push(level) {
    const thr = this.threshold();
    const isLoud = level > thr;
    if (!this.speaking) this.noise = this.noise * 0.95 + Math.min(level, thr) * 0.05;
    let start = false;
    let end = false;
    if (isLoud) {
      this.loud++;
      this.quiet = 0;
      if (!this.speaking && this.loud >= this.startPackets) { this.speaking = true; start = true; }
    } else {
      this.quiet++;
      this.loud = 0;
      if (this.speaking && this.quiet >= this.endPackets) { this.speaking = false; end = true; }
    }
    return { start, end, speaking: this.speaking, loud: isLoud };
  }
}

/** Signal-to-noise of an utterance → a rough confidence the app can use to flag noisy speech. */
export function utteranceConfidence(levels, noiseFloor) {
  if (!levels.length) return 0.3;
  const sorted = [...levels].sort((a, b) => b - a);
  const top = sorted.slice(0, Math.max(1, Math.floor(sorted.length / 2)));
  const speech = top.reduce((s, x) => s + x, 0) / top.length;
  const snr = speech / Math.max(noiseFloor, 0.002);
  return snr < 2.2 ? 0.45 : 0.92;
}
