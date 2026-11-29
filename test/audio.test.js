import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PACKET_SAMPLES, Packetizer, Resampler, Vad, bytesToBase64, floatToInt16, pcmToBase64, rms, utteranceConfidence, wavFromPcm16,
} from '../public/js/audio.js';

const sine = (n, freq, rate, amp = 0.5) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate));

test('resampler turns 48 kHz into 16 kHz across chunk boundaries', () => {
  const r = new Resampler(48000, 16000);
  const input = sine(48000, 440, 48000);
  let total = 0;
  const out = [];
  for (let i = 0; i < input.length; i += 2048) {
    const o = r.process(input.subarray(i, i + 2048));
    total += o.length;
    out.push(...o);
  }
  assert.ok(Math.abs(total - 16000) <= 2, `got ${total} samples`);
  // still a 440 Hz sine: compare with the ideal 16 kHz signal
  const ideal = sine(total, 440, 16000);
  const err = out.slice(100, 15000).reduce((m, s, i) => Math.max(m, Math.abs(s - ideal[i + 100])), 0);
  assert.ok(err < 0.02, `max error ${err}`);
});

test('resampler handles 44.1 kHz', () => {
  const r = new Resampler(44100, 16000);
  const n = r.process(new Float32Array(44100)).length;
  assert.ok(Math.abs(n - 16000) <= 2, `got ${n}`);
});

test('float → int16 clamps and scales', () => {
  assert.deepEqual([...floatToInt16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))], [0, 32767, -32768, 32767, -32768, 16383]);
});

test('WAV header is a valid 16 kHz mono 16-bit RIFF', () => {
  const pcm = Int16Array.from([1, -1, 300]);
  const wav = wavFromPcm16(pcm);
  const v = new DataView(wav.buffer);
  const tag = (o) => String.fromCharCode(...wav.slice(o, o + 4));
  assert.equal(tag(0), 'RIFF');
  assert.equal(tag(8), 'WAVE');
  assert.equal(tag(36), 'data');
  assert.equal(v.getUint32(4, true), 36 + 6);
  assert.equal(v.getUint16(22, true), 1);
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(v.getInt16(44 + 4, true), 300);
  assert.ok(bytesToBase64(wav).startsWith('UklGR'), 'base64 of RIFF');
});

test('base64 of PCM round-trips', () => {
  const pcm = Int16Array.from([0, 1, -2, 32767, -32768]);
  const back = new Int16Array(new Uint8Array(Buffer.from(pcmToBase64(pcm), 'base64')).buffer);
  assert.deepEqual([...back], [...pcm]);
});

test('packetizer emits fixed 50 ms packets with loudness', () => {
  const p = new Packetizer();
  const got = [];
  p.push(sine(2000, 300, 16000, 0.4), (pk) => got.push(pk));
  assert.equal(got.length, 2);
  assert.equal(got[0].pcm.length, PACKET_SAMPLES);
  assert.ok(Math.abs(got[0].rms - 0.4 / Math.SQRT2) < 0.01);
  p.push(sine(400, 300, 16000), (pk) => got.push(pk));
  assert.equal(got.length, 3);
});

test('VAD finds the start and end of speech over background noise', () => {
  const v = new Vad();
  const events = [];
  const levels = [...Array(20).fill(0.003), ...Array(30).fill(0.12), ...Array(20).fill(0.003)];
  levels.forEach((l, i) => { const e = v.push(l); if (e.start) events.push(['start', i]); if (e.end) events.push(['end', i]); });
  assert.deepEqual(events, [['start', 22], ['end', 63]]);
  assert.equal(rms([]), 0);
});

test('noisy utterances get a low confidence', () => {
  assert.ok(utteranceConfidence([0.2, 0.25, 0.22], 0.01) > 0.9);
  assert.ok(utteranceConfidence([0.03, 0.032, 0.031], 0.02) < 0.6);
});
