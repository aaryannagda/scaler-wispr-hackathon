// End-to-end tests of the Wispr Flow integration against a local fake Wispr server:
// our server's token + REST proxy routes, and the browser WebSocket client protocol.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { WisprStream } from '../public/js/wispr.js';
import { floatToInt16 } from '../public/js/audio.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEY = 'fl-test-key';
const seen = { token: [], rest: [], ws: [] };
let fake;
let fakePort;
let app;
const APP_PORT = 3197;

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; });
    req.on('end', () => resolve(s ? JSON.parse(s) : {}));
  });
}

before(async () => {
  fake = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const auth = req.headers.authorization;
    const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (auth !== `Bearer ${KEY}`) return json(401, { detail: 'Invalid API key' });
    if (req.url === '/api/v1/dash/generate_access_token') {
      seen.token.push(body);
      return json(200, { access_token: `jwt-for-${body.client_id}`, expires_in: 3600 });
    }
    if (req.url === '/api/v1/dash/api') {
      seen.rest.push(body);
      return json(200, { id: 'x', text: 'कमला देवी का नाम जोड़ो', detected_language: 'hi', total_time: 321, generated_tokens: 9 });
    }
    json(404, { detail: 'not found' });
  });
  const wss = new WebSocketServer({ server: fake, path: '/api/v1/dash/client_ws' });
  wss.on('connection', (ws, req) => {
    const session = { url: req.url, messages: [] };
    seen.ws.push(session);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      session.messages.push(m);
      if (m.type === 'commit') {
        if (new URL(req.url, 'http://x').searchParams.get('client_key') === 'Bearer bad-token') {
          ws.send(JSON.stringify({ status: 'error', error: 'Invalid token' }));
          return ws.close();
        }
        ws.send(JSON.stringify({ status: 'info', message: { event: 'commit_received' } }));
        ws.send(JSON.stringify({ status: 'text', position: m.total_packets, final: true, body: { text: 'हाँ सही है', detected_language: 'hi' } }));
        ws.close();
      }
    });
  });
  await new Promise((r) => fake.listen(0, r));
  fakePort = fake.address().port;

  app = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      DATA_DIR: mkdtempSync(path.join(tmpdir(), 'sabha-')),
      WISPR_API_KEY: KEY,
      WISPR_API_BASE: `http://127.0.0.1:${fakePort}/api/v1/dash`,
      ANTHROPIC_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    app.stdout.on('data', (d) => { if (String(d).includes('running on')) resolve(); });
    app.on('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
});

after(() => {
  app?.kill();
  fake?.close();
});

const api = (p, opts) => fetch(`http://127.0.0.1:${APP_PORT}${p}`, opts).then(async (r) => ({ status: r.status, body: await r.json() }));

test('config announces Wispr as the speech engine', async () => {
  const { body } = await api('/api/config');
  assert.equal(body.stt.engine, 'wispr');
  assert.deepEqual(body.stt.language, ['hi']);
  assert.equal(body.stt.wsUrl, `ws://127.0.0.1:${fakePort}/api/v1/dash/client_ws`);
  assert.ok(!JSON.stringify(body).includes(KEY), 'org key never sent to the browser');
});

test('token route mints a client token with the org key on the server', async () => {
  const bad = await api('/api/wispr/token?client=x');
  assert.equal(bad.status, 400);
  const { status, body } = await api('/api/wispr/token?client=abc123def');
  assert.equal(status, 200);
  assert.equal(body.access_token, 'jwt-for-sabha-abc123def');
  assert.deepEqual(seen.token.at(-1), { client_id: 'sabha-abc123def', duration_secs: 3600, metadata: { app: 'sabha-saakshi' } });
  await api('/api/wispr/token?client=abc123def');
  assert.equal(seen.token.length, 1, 'token is cached');
});

test('REST proxy sends WAV, language and the village dictionary', async () => {
  const { status, body } = await api('/api/wispr/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ audio: 'UklGRiQAAABXQVZF', language: ['hi'] }),
  });
  assert.equal(status, 200);
  assert.equal(body.text, 'कमला देवी का नाम जोड़ो');
  assert.equal(body.totalTimeMs, 321);
  const sent = seen.rest.at(-1);
  assert.equal(sent.audio, 'UklGRiQAAABXQVZF');
  assert.deepEqual(sent.language, ['hi']);
  assert.equal(sent.context.app.name, 'Sabha Saakshi');
  assert.ok(sent.context.dictionary_context.includes('कमला देवी'));
  assert.ok(sent.context.dictionary_context.includes('मनरेगा'));
});

test('WebSocket client follows the Wispr protocol and returns the final text', async () => {
  const s = new WisprStream({
    url: `ws://127.0.0.1:${fakePort}/api/v1/dash/client_ws`,
    token: 'good-token',
    language: ['hi'],
    context: { app: { name: 'Sabha Saakshi', type: 'other' }, dictionary_context: ['कमला देवी'] },
  });
  const packet = { pcm: floatToInt16(new Float32Array(800).fill(0.1)), rms: 0.1 };
  for (let i = 0; i < 10; i++) s.append(packet);
  const text = await s.commit();
  assert.equal(text, 'हाँ सही है');
  const session = seen.ws.at(-1);
  assert.match(session.url, /client_key=Bearer%20good-token/);
  const [auth, ...rest] = session.messages;
  assert.equal(auth.type, 'auth');
  assert.equal(auth.access_token, 'good-token');
  assert.deepEqual(auth.language, ['hi']);
  const appends = rest.filter((m) => m.type === 'append');
  let pos = 0;
  for (const a of appends) {
    assert.equal(a.position, pos, 'positions count packets');
    assert.equal(a.audio_packets.packets.length, a.audio_packets.volumes.length);
    assert.equal(a.audio_packets.packet_duration, 0.05);
    assert.equal(Buffer.from(a.audio_packets.packets[0], 'base64').length, 1600, '800 int16 samples per packet');
    pos += a.audio_packets.packets.length;
  }
  assert.equal(pos, 10);
  assert.deepEqual(rest.at(-1), { type: 'commit', total_packets: 10 });
});

test('WebSocket errors reject so the app can fall back to REST', async () => {
  const s = new WisprStream({ url: `ws://127.0.0.1:${fakePort}/api/v1/dash/client_ws`, token: 'bad-token', language: ['hi'], context: {} });
  s.append({ pcm: new Int16Array(800), rms: 0 });
  await assert.rejects(s.commit(), /Invalid token|closed/);
});
