// Browser speech layer.
// Ear: Hindi speech-to-text with the Web Speech API (no key needed in Chrome and Edge).
// Mouth: Hindi text-to-speech with speechSynthesis.
// Recorder: keeps the raw meeting audio on the device so every decision has its original voice as evidence.

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export const speechSupport = {
  stt: Boolean(SR),
  tts: 'speechSynthesis' in window,
  rec: Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder),
};

export class Ear {
  constructor(lang = 'hi-IN') {
    this.lang = lang;
    this.rec = null;
    this.mode = null; // 'ambient' | 'once'
    this.ambient = null;
    this.paused = false;
    this.onError = () => {};
    this._finishOnce = null;
    this.blocked = null; // set when recognition can never work here (mic denied, no service)
  }

  _noteError(code) {
    if (['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'].includes(code)) this.blocked = code;
    this.onError(code);
  }

  _create(continuous) {
    const r = new SR();
    r.lang = this.lang;
    r.continuous = continuous;
    r.interimResults = true;
    r.maxAlternatives = 1;
    return r;
  }

  async _stopCurrent() {
    const r = this.rec;
    if (!r) return;
    this.rec = null;
    this.mode = null;
    await new Promise((resolve) => {
      r.onend = () => resolve();
      try { r.abort(); } catch { resolve(); }
      setTimeout(resolve, 700);
    });
  }

  // ---- continuous listening for the whole meeting ----
  startAmbient(handlers) {
    if (!SR) return false;
    this.ambient = { ...handlers, active: true };
    this.paused = false;
    this._runAmbient();
    return true;
  }

  _runAmbient() {
    const a = this.ambient;
    if (!a?.active || this.paused || this.rec) return;
    const r = this._create(true);
    this.rec = r;
    this.mode = 'ambient';
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) {
          const text = res[0].transcript.trim();
          if (text) a.onFinal(text, res[0].confidence || 0);
        } else interim += res[0].transcript;
      }
      a.onInterim?.(interim.trim());
    };
    r.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') a.active = false;
      this._noteError(e.error);
    };
    r.onend = () => {
      if (this.rec === r) { this.rec = null; this.mode = null; }
      a.onInterim?.('');
      // Chrome ends a session after silence or ~60s; keep the meeting going.
      if (a.active && !this.paused) setTimeout(() => this._runAmbient(), 250);
    };
    try { r.start(); a.onState?.(true); } catch { this.rec = null; this.mode = null; }
  }

  isListening() { return Boolean(this.ambient?.active && !this.paused); }

  async stopAmbient() {
    if (this.ambient) this.ambient.active = false;
    if (this.mode === 'ambient') await this._stopCurrent();
    this.ambient?.onState?.(false);
    this.ambient = null;
  }

  async pauseAmbient() {
    this.paused = true;
    if (this.mode === 'ambient') await this._stopCurrent();
  }

  resumeAmbient() {
    this.paused = false;
    if (this.ambient?.active) this._runAmbient();
  }

  // ---- one answer: read-back replies, commands, phone questions ----
  /**
   * Listen for one utterance. Resolves {text, confidence}, null on silence,
   * or {text: '', error} when recognition failed (so callers can fall back to taps or typing).
   * endOnSilence=false is used for hold-to-talk; call stopOnce() on release.
   */
  async listenOnce({ maxMs = 8000, endOnSilence = true, onInterim } = {}) {
    if (!SR) return null;
    if (this.blocked) return { text: '', error: this.blocked };
    const resumeAfter = Boolean(this.ambient?.active && !this.paused);
    await this.pauseAmbient();
    if (this.rec) await this._stopCurrent();
    const r = this._create(true);
    this.rec = r;
    this.mode = 'once';

    return new Promise((resolve) => {
      let finals = '';
      let interim = '';
      let confSum = 0;
      let confN = 0;
      let done = false;
      let errorCode = null;
      let silenceTimer = null;
      const maxTimer = setTimeout(() => finish(), maxMs);
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(maxTimer);
        clearTimeout(silenceTimer);
        try { r.stop(); } catch { /* already stopped */ }
        setTimeout(() => settle(), 900); // safety net if 'end' never fires
      };
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        if (this.rec === r) { this.rec = null; this.mode = null; }
        if (this._finishOnce === finish) this._finishOnce = null;
        const text = (finals || interim).trim();
        resolve(text ? { text, confidence: confN ? confSum / confN : 0 } : errorCode ? { text: '', error: errorCode } : null);
        if (resumeAfter) this.resumeAmbient();
      };
      this._finishOnce = finish;
      r.onresult = (e) => {
        interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i];
          if (res.isFinal) {
            finals += ' ' + res[0].transcript;
            if (res[0].confidence) { confSum += res[0].confidence; confN++; }
          } else interim += res[0].transcript;
        }
        onInterim?.((finals + ' ' + interim).trim());
        if (endOnSilence) {
          clearTimeout(silenceTimer);
          silenceTimer = setTimeout(finish, finals.trim() && !interim ? 900 : 1800);
        }
      };
      r.onerror = (e) => {
        if (e.error !== 'no-speech' && e.error !== 'aborted') {
          errorCode = e.error;
          this._noteError(e.error);
        }
        finish();
      };
      r.onend = () => { done = true; clearTimeout(maxTimer); clearTimeout(silenceTimer); settle(); };
      try { r.start(); } catch { finish(); }
    });
  }

  /** End the current one-shot listen (button released, or a tap answered for us). */
  stopOnce() { this._finishOnce?.(); }
}

function pickHindiVoice(voices) {
  const hi = voices.filter((v) => /^hi/i.test(v.lang));
  return hi.find((v) => /google/i.test(v.name))
    || hi.find((v) => /(swara|madhur|kalpana|hemant|neerja|aarti|lekha)/i.test(v.name))
    || hi[0] || null;
}

export class Mouth {
  constructor() {
    this.voice = null;
    this.speaking = false;
    this.ready = new Promise((resolve) => {
      if (!speechSupport.tts) return resolve();
      const pick = () => {
        const vs = speechSynthesis.getVoices();
        if (!vs.length) return false;
        this.voice = pickHindiVoice(vs);
        resolve();
        return true;
      };
      if (!pick()) {
        speechSynthesis.addEventListener?.('voiceschanged', pick);
        setTimeout(resolve, 2000);
      }
    });
    this._token = 0;
  }

  voiceName() { return this.voice ? this.voice.name : null; }

  /** Speak Hindi text sentence by sentence (avoids Chrome cutting long utterances). */
  async speak(text, { rate = 0.95, pitch = 1, onStart, onEnd } = {}) {
    if (!speechSupport.tts || !text) return;
    await this.ready;
    const token = ++this._token;
    const parts = String(text).split(/(?<=[।?!.:])\s+/).map((s) => s.trim()).filter(Boolean);
    this.speaking = true;
    onStart?.();
    for (const part of parts) {
      if (token !== this._token) break;
      await this._utter(part, rate, pitch);
    }
    if (token === this._token) this.speaking = false;
    onEnd?.();
  }

  _utter(text, rate, pitch) {
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'hi-IN';
      if (this.voice) u.voice = this.voice;
      u.rate = rate;
      u.pitch = pitch;
      let finished = false;
      const end = () => { if (!finished) { finished = true; clearTimeout(guard); resolve(); } };
      u.onend = end;
      u.onerror = end;
      const guard = setTimeout(end, 4000 + Array.from(text).length * 140);
      speechSynthesis.speak(u);
    });
  }

  cancel() {
    this._token++;
    this.speaking = false;
    if (speechSupport.tts) speechSynthesis.cancel();
  }
}

export class Recorder {
  constructor() { this.chunks = []; this.mr = null; this.t0 = 0; this.stream = null; this.type = 'audio/webm'; }

  async start() {
    if (!speechSupport.rec) return false;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { noiseSuppression: true, echoCancellation: true, autoGainControl: true },
      });
    } catch {
      return false;
    }
    this.chunks = [];
    this.mr = new MediaRecorder(this.stream);
    this.type = this.mr.mimeType || 'audio/webm';
    this.mr.ondataavailable = (e) => { if (e.data?.size) this.chunks.push(e.data); };
    this.mr.start(1000);
    this.t0 = performance.now();
    return true;
  }

  elapsed() { return this.t0 ? (performance.now() - this.t0) / 1000 : 0; }
  hasAudio() { return this.chunks.length > 0; }

  stop() {
    try { this.mr?.state !== 'inactive' && this.mr?.stop(); } catch { /* ignore */ }
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  /** Play the original audio between two offsets (seconds from the start of the meeting). */
  async playClip(from, to) {
    if (!this.chunks.length) return false;
    const url = URL.createObjectURL(new Blob(this.chunks, { type: this.type }));
    const audio = new Audio(url);
    await new Promise((resolve) => {
      audio.addEventListener('loadedmetadata', () => {
        // MediaRecorder files report no duration; seeking far ahead makes the browser index the file.
        if (!Number.isFinite(audio.duration)) {
          audio.currentTime = 1e101;
          audio.addEventListener('timeupdate', function once() {
            audio.removeEventListener('timeupdate', once);
            resolve();
          });
        } else resolve();
      }, { once: true });
      setTimeout(resolve, 2500);
    });
    audio.currentTime = Math.max(0, from);
    await audio.play().catch(() => {});
    setTimeout(() => { audio.pause(); URL.revokeObjectURL(url); }, Math.max(1500, (to - from) * 1000));
    return true;
  }
}

/** Two soft notes when a decision is caught. The app never speaks during the meeting. */
let audioCtx = null;
export function chime() {
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    [660, 880].forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      o.type = 'sine';
      g.gain.setValueAtTime(0.0001, now + i * 0.12);
      g.gain.exponentialRampToValueAtTime(0.12, now + i * 0.12 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.25);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.12);
      o.stop(now + i * 0.12 + 0.3);
    });
  } catch { /* audio not available */ }
}
