// Wispr Flow speech engine for the browser.
//
// WisprEar has the same interface as the browser Ear in speech.js, so the app does not care which
// one is listening. It captures the mic, resamples to 16 kHz int16, finds utterances with a voice
// activity detector and sends each one to Wispr Flow:
//   1. streaming over Wispr's client WebSocket with a short-lived token from our server, and
//   2. if streaming fails, the same audio as WAV through our server to Wispr's REST API.
// If Wispr is unusable (no key, key rejected) it hands over to the browser Ear it wraps.
import {
  PACKET_SECONDS, Packetizer, Resampler, Vad, bytesToBase64, concatPcm, pcmToBase64, utteranceConfidence, wavFromPcm16,
} from './audio.js';

const WORKLET = `class SabhaTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('sabha-tap', SabhaTap);`;

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** One utterance streamed over Wispr's WebSocket (auth → append… → commit → final text). */
export class WisprStream {
  constructor({ url, token, language, context, onInterim }) {
    this.position = 0;
    this.pending = [];
    this.done = new Promise((resolve, reject) => { this._resolve = resolve; this._reject = reject; });
    this.done.catch(() => {});
    this.opened = new Promise((resolve) => { this._opened = resolve; });
    const ws = new WebSocket(`${url}?client_key=${encodeURIComponent(`Bearer ${token}`)}`);
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'auth', access_token: token, language, context }));
      this._opened(true);
      this._flush();
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data)); } catch { return; }
      if (m.status === 'text') {
        const text = m.body?.text ?? '';
        if (m.final) this._resolve(text);
        else if (text) onInterim?.(text);
      } else if (m.status === 'error') {
        this._reject(new Error(String(m.error || m.message || m.detail || 'Wispr error')));
      }
    };
    ws.onerror = () => this._reject(new Error('Wispr socket error'));
    ws.onclose = (e) => {
      this._opened(false);
      this._reject(new Error(`Wispr socket closed (${e.code})`));
    };
  }

  append(packet) {
    this.pending.push(packet);
    if (this.pending.length >= 4) this._flush();
  }

  _flush() {
    if (this.ws.readyState !== 1 || !this.pending.length) return;
    const ps = this.pending.splice(0);
    this.ws.send(JSON.stringify({
      type: 'append',
      position: this.position,
      audio_packets: {
        packets: ps.map((p) => pcmToBase64(p.pcm)),
        volumes: ps.map((p) => Math.round(p.rms * 1000) / 1000),
        packet_duration: PACKET_SECONDS,
        audio_encoding: 'wav',
        byte_encoding: 'base64',
      },
    }));
    this.position += ps.length;
  }

  async commit(timeoutMs = 12000) {
    try {
      const open = await withTimeout(this.opened, 5000, 'Wispr socket did not open');
      if (!open) throw new Error('Wispr socket closed before commit');
      this._flush();
      this.ws.send(JSON.stringify({ type: 'commit', total_packets: this.position }));
      return await withTimeout(this.done, timeoutMs, 'Wispr did not answer in time');
    } finally {
      this.abort();
    }
  }

  abort() {
    try { if (this.ws.readyState <= 1) this.ws.close(); } catch { /* already closed */ }
  }
}

function clientId() {
  try {
    let id = localStorage.getItem('sabha-client');
    if (!id) { id = crypto.randomUUID().replace(/-/g, '').slice(0, 24); localStorage.setItem('sabha-client', id); }
    return id;
  } catch {
    return Math.random().toString(36).slice(2, 14).padEnd(12, 'x');
  }
}

const meter = (level, thr) => {
  const n = Math.max(0, Math.min(8, Math.round((level / Math.max(thr, 1e-4)) * 2)));
  return `${'▮'.repeat(n)}${'▯'.repeat(8 - n)}`;
};

export class WisprEar {
  static supported() {
    return Boolean(navigator.mediaDevices?.getUserMedia && (window.AudioContext || window.webkitAudioContext) && window.WebSocket);
  }

  constructor({ wsUrl, language = ['hi'], transport = 'ws', dictionary = [], fallback = null, onNotice = () => {} }) {
    this.fallback = fallback;
    Object.assign(this, { wsUrl, language, transport, dictionary, onNotice });
    this._onError = () => {};
    this.blockedCode = null;
    this.dead = null;
    this.wsBroken = transport !== 'ws';
    this.clientId = clientId();
    this.token = null;
    this.vad = new Vad();
    this.ring = [];
    this.ambient = null;
    this.paused = false;
    this.utt = null;
    this.once = null;
    this.emitChain = Promise.resolve();
    this.mic = null;
  }

  set onError(fn) {
    this._onError = fn;
    if (this.fallback) this.fallback.onError = fn;
  }
  get onError() { return this._onError; }

  get blocked() { return this.dead ? (this.fallback?.blocked ?? 'wispr-unavailable') : this.blockedCode; }

  label() {
    if (this.dead) return this.fallback ? 'browser' : 'none';
    return this.wsBroken ? 'Wispr Flow · REST' : 'Wispr Flow · streaming';
  }

  // ---------------------------------------------------------------- microphone

  async _ensureMic() {
    if (this.mic) return true;
    if (this.blockedCode) return false;
    if (this._micPromise) return this._micPromise;
    this._micPromise = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, noiseSuppression: true, echoCancellation: true, autoGainControl: true },
        });
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
        const source = ctx.createMediaStreamSource(stream);
        const resampler = new Resampler(ctx.sampleRate);
        const packetizer = new Packetizer();
        const onSamples = (f32) => packetizer.push(resampler.process(f32), (p) => this._onPacket(p));
        let node;
        if (ctx.audioWorklet && window.AudioWorkletNode) {
          const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
          await ctx.audioWorklet.addModule(url);
          URL.revokeObjectURL(url);
          node = new AudioWorkletNode(ctx, 'sabha-tap');
          node.port.onmessage = (e) => onSamples(e.data);
        } else {
          node = ctx.createScriptProcessor(4096, 1, 1);
          node.onaudioprocess = (e) => onSamples(new Float32Array(e.inputBuffer.getChannelData(0)));
        }
        const mute = ctx.createGain();
        mute.gain.value = 0; // keep the graph running without playing the mic back
        source.connect(node);
        node.connect(mute).connect(ctx.destination);
        this.mic = { stream, ctx };
        return true;
      } catch (err) {
        this.blockedCode = err?.name === 'NotAllowedError' || err?.name === 'SecurityError' ? 'not-allowed' : 'audio-capture';
        this._onError(this.blockedCode);
        return false;
      } finally {
        this._micPromise = null;
      }
    })();
    return this._micPromise;
  }

  /** Turn the microphone off (leaving a screen). */
  release() {
    this.once?.finish();
    if (this.mic) {
      this.mic.stream.getTracks().forEach((t) => t.stop());
      this.mic.ctx.close().catch(() => {});
      this.mic = null;
    }
    this.fallback?.release?.();
  }

  _onPacket(p) {
    if (this.dead) return;
    if (this.once) return this._oncePacket(this.once, p);
    const a = this.ambient;
    if (!a?.active || this.paused) return;
    const ev = this.vad.push(p.rms);
    if (!this.utt) {
      this.ring.push(p);
      if (this.ring.length > 6) this.ring.shift();
      if (ev.start) {
        this.utt = this._newUtterance();
        this.ring.splice(0).forEach((q) => this.utt.add(q));
        this._attachStream(this.utt, a.onInterim);
      }
      return;
    }
    this.utt.add(p, ev.loud);
    a.onInterim?.(`${meter(p.rms, this.vad.threshold())} बोल रहे हैं…`);
    if (ev.end || this.utt.seconds() >= 25) this._endAmbientUtterance();
  }

  // ---------------------------------------------------------------- utterances → Wispr

  _newUtterance() {
    const utt = { packets: [], levels: [], stream: null, closed: false, loudCount: 0 };
    utt.add = (p, loud = false) => {
      utt.packets.push(p);
      utt.levels.push(p.rms);
      if (loud) utt.loudCount++;
      utt.stream?.append(p);
    };
    utt.seconds = () => utt.packets.length * PACKET_SECONDS;
    return utt;
  }

  async _getToken() {
    if (this.token && this.token.expiresAt - Date.now() > 60_000) return this.token.value;
    const res = await fetch(`/api/wispr/token?client=${this.clientId}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      const err = new Error(data.error || `token request failed (${res.status})`);
      err.fatal = res.status === 401 || res.status === 501;
      throw err;
    }
    this.token = { value: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
    return this.token.value;
  }

  _context() {
    return { app: { name: 'Sabha Saakshi', type: 'other' }, dictionary_context: this.dictionary };
  }

  /** Start streaming this utterance (replaying what was captured while the token loaded). */
  _attachStream(utt, onInterim) {
    if (this.wsBroken || this.dead) return;
    this._getToken().then((token) => {
      if (utt.closed || this.wsBroken) return;
      const s = new WisprStream({ url: this.wsUrl, token, language: this.language, context: this._context(), onInterim });
      utt.packets.forEach((p) => s.append(p));
      utt.stream = s;
    }).catch((err) => {
      if (err.fatal) this._die(err.message);
      else this._noteWsFailure(err);
    });
  }

  _noteWsFailure(err) {
    if (this.wsBroken) return;
    this.wsBroken = true;
    this.onNotice(`Wispr streaming unavailable (${err.message}), sending each sentence to Wispr's REST API instead.`, false);
  }

  async _rest(packets) {
    const wav = wavFromPcm16(concatPcm(packets.map((p) => p.pcm)));
    const res = await fetch('/api/wispr/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: bytesToBase64(wav), language: this.language }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Wispr REST failed (${res.status})`);
      err.fatal = res.status === 401 || res.status === 501;
      throw err;
    }
    return data.text || '';
  }

  /** Utterance finished: get its text from the stream, or from REST if streaming failed. */
  async _finish(utt) {
    utt.closed = true;
    const confidence = utteranceConfidence(utt.levels, this.vad.noise);
    if (utt.stream) {
      try {
        const text = String((await utt.stream.commit()) || '').trim();
        // Clear speech but an empty answer suggests a streaming format problem: double-check with REST.
        if (text || utt.loudCount < 10) return { text, confidence, via: 'ws' };
      } catch (err) {
        this._noteWsFailure(err);
      }
    }
    const text = (await this._rest(utt.packets)).trim();
    if (utt.stream && text) this._noteWsFailure(new Error('stream returned no text'));
    return { text, confidence, via: 'rest' };
  }

  _endAmbientUtterance() {
    const utt = this.utt;
    const a = this.ambient;
    this.utt = null;
    if (!utt) return;
    a?.onInterim?.('⏳ Wispr Flow लिख रहा है…');
    const job = this._finish(utt);
    // Deliver in the order people spoke, even if transcriptions finish out of order.
    this.emitChain = this.emitChain.then(async () => {
      try {
        const r = await job;
        a?.onInterim?.('');
        if (r.text) a?.onFinal(r.text, r.confidence);
      } catch (err) {
        a?.onInterim?.('');
        if (err.fatal) this._die(err.message);
        else this._onError('network');
      }
    });
  }

  _die(reason) {
    if (this.dead) return;
    this.dead = reason;
    this.onNotice(`Wispr Flow unavailable (${reason}). Switched to the browser's speech recognition.`, true);
    this.release();
    const a = this.ambient;
    if (a?.active && this.fallback) this.fallback.startAmbient(a.handlers);
  }

  // ---------------------------------------------------------------- same interface as Ear

  startAmbient(handlers) {
    if (this.dead) return this.fallback ? this.fallback.startAmbient(handlers) : false;
    this.ambient = { ...handlers, handlers, active: true };
    this.paused = false;
    this.vad.reset();
    this.ring = [];
    this._ensureMic().then((ok) => {
      if (!ok) { if (this.ambient) this.ambient.active = false; handlers.onState?.(false); return; }
      handlers.onState?.(true);
      this._getToken().catch(() => {});
    });
    return true;
  }

  isListening() {
    if (this.dead) return Boolean(this.fallback?.isListening());
    return Boolean(this.ambient?.active && !this.paused && !this.blockedCode);
  }

  async stopAmbient() {
    if (this.dead) return this.fallback?.stopAmbient();
    const a = this.ambient;
    if (!a) return;
    if (this.utt) this._endAmbientUtterance();
    a.active = false;
    a.onState?.(false);
    this.ambient = null;
  }

  async pauseAmbient() {
    if (this.dead) return this.fallback?.pauseAmbient();
    this.paused = true;
    if (this.utt) this._endAmbientUtterance();
  }

  resumeAmbient() {
    if (this.dead) return this.fallback?.resumeAmbient();
    this.paused = false;
    this.vad.reset();
    this.ring = [];
  }

  async listenOnce({ maxMs = 8000, endOnSilence = true, onInterim } = {}) {
    if (this.dead) return this.fallback ? this.fallback.listenOnce({ maxMs, endOnSilence, onInterim }) : { text: '', error: 'wispr-unavailable' };
    if (!(await this._ensureMic())) return { text: '', error: this.blockedCode };
    const resumeAfter = Boolean(this.ambient?.active && !this.paused);
    await this.pauseAmbient();
    this.once?.finish();
    this.vad.reset();
    this.vad.endPackets = 18; // ~0.9 s of silence ends an answer
    this.ring = [];
    this._getToken().catch(() => {});

    return new Promise((resolve) => {
      const o = { endOnSilence, onInterim, utt: null, loud: 0, done: false };
      const timer = setTimeout(() => o.finish(), Math.min(maxMs, 20000));
      o.finish = async () => {
        if (o.done) return;
        o.done = true;
        clearTimeout(timer);
        if (this.once === o) this.once = null;
        this.vad.endPackets = 14;
        let result = null;
        if (o.utt && o.loud >= 3) {
          onInterim?.('⏳ Wispr Flow…');
          try {
            const r = await this._finish(o.utt);
            result = r.text ? { text: r.text, confidence: r.confidence } : null;
          } catch (err) {
            if (err.fatal) this._die(err.message);
            result = { text: '', error: err.fatal ? 'wispr-unavailable' : 'network' };
          }
        } else if (o.utt) {
          o.utt.closed = true;
          o.utt.stream?.abort();
        }
        if (resumeAfter) this.resumeAmbient();
        resolve(result);
      };
      this.once = o;
      if (!endOnSilence) { // hold-to-talk: everything until release is one utterance
        o.utt = this._newUtterance();
        this._attachStream(o.utt, onInterim);
      }
    });
  }

  _oncePacket(o, p) {
    const ev = this.vad.push(p.rms);
    if (ev.loud) o.loud++;
    if (!o.utt) {
      this.ring.push(p);
      if (this.ring.length > 6) this.ring.shift();
      if (ev.start) {
        o.utt = this._newUtterance();
        this.ring.splice(0).forEach((q) => o.utt.add(q));
        this._attachStream(o.utt, o.onInterim);
      }
      return;
    }
    o.utt.add(p, ev.loud);
    o.onInterim?.(`${meter(p.rms, this.vad.threshold())} बोलिए…`);
    if ((o.endOnSilence && ev.end) || o.utt.seconds() >= 20) o.finish();
  }

  stopOnce() {
    if (this.dead) return this.fallback?.stopOnce();
    this.once?.finish();
  }
}
