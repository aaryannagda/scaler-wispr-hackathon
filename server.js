// Sabha Saakshi server: serves the web app and a small JSON API.
// Starts with no secret keys. ANTHROPIC_API_KEY is optional and only improves decision extraction.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createStore } from './lib/store.js';
import { claudeStatus, describeClaudeError, extractWithClaude } from './lib/claude.js';
import { WisprError, clientToken, transcribe, wisprStatus } from './lib/wispr.js';
import { dictionaryWords, extractDecisionsRules } from './public/js/hindi.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY = 6 * 1024 * 1024; // a 25-second utterance as base64 WAV is about 1 MB

const village = JSON.parse(await readFile(path.join(ROOT, 'seed', 'village.json'), 'utf8'));
const store = await createStore(process.env.DATA_DIR || path.join(ROOT, 'data'));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const summarize = (s) => ({
  id: s.id, createdAt: s.createdAt, startedAt: s.startedAt, endedAt: s.endedAt, status: s.status, demo: s.demo,
  segments: s.segments.length,
  decisions: s.decisions.length,
  approved: s.decisions.filter((d) => d.status === 'approved').length,
});

function sanitizeSabha(id, body, existing) {
  const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
  const allowedStatus = ['new', 'live', 'readback', 'closed'];
  return {
    ...existing,
    id,
    status: allowedStatus.includes(body.status) ? body.status : existing.status,
    startedAt: body.startedAt ?? existing.startedAt ?? null,
    endedAt: body.endedAt ?? existing.endedAt ?? null,
    segments: arr(body.segments, 5000),
    decisions: arr(body.decisions, 500),
    calls: arr(body.calls, 500),
    updatedAt: new Date().toISOString(),
  };
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

  if (parts[1] === 'health') return send(res, 200, { ok: true });

  if (parts[1] === 'config' && method === 'GET') {
    const ai = claudeStatus();
    const w = wisprStatus();
    return send(res, 200, {
      village,
      ai: { engine: ai.keySet ? 'claude' : 'rules', keySet: ai.keySet, model: ai.model },
      stt: w.keySet
        ? { engine: 'wispr', language: w.language, transport: w.transport, wsUrl: w.wsUrl }
        : { engine: 'browser', language: ['hi'], wisprKeySet: false },
    });
  }

  if (parts[1] === 'wispr') {
    try {
      if (parts[2] === 'token' && method === 'GET') {
        const client = url.searchParams.get('client') || '';
        if (!/^[A-Za-z0-9_-]{6,64}$/.test(client)) return send(res, 400, { error: 'Invalid client id' });
        return send(res, 200, await clientToken(`sabha-${client}`));
      }
      if (parts[2] === 'transcribe' && method === 'POST') {
        const body = await readJson(req);
        if (typeof body.audio !== 'string' || !body.audio.length) return send(res, 400, { error: 'No audio' });
        const language = Array.isArray(body.language) ? body.language.filter((l) => /^[a-z]{2}$/.test(l)).slice(0, 4) : undefined;
        const out = await transcribe({ audio: body.audio, language, dictionary: dictionaryWords(village.register, village.panchayat) });
        return send(res, 200, out);
      }
    } catch (err) {
      if (err instanceof WisprError) {
        if (err.status !== 501) console.warn('[wispr]', err.message);
        return send(res, err.status, { error: err.message });
      }
      throw err;
    }
  }

  if (parts[1] === 'sabhas') {
    const id = parts[2];
    if (!id && method === 'GET') return send(res, 200, store.list().map(summarize));
    if (!id && method === 'POST') {
      const body = await readJson(req);
      const now = new Date().toISOString();
      const sabha = {
        id: randomUUID(), createdAt: now, startedAt: null, endedAt: null, updatedAt: now,
        status: 'new', demo: Boolean(body.demo), panchayat: village.panchayat,
        segments: [], decisions: [], calls: [],
      };
      await store.insert(sabha);
      return send(res, 201, sabha);
    }
    if (id === 'latest' && method === 'GET') {
      const all = store.list();
      const s = all.find((x) => x.status === 'closed' && x.decisions.length) || all.find((x) => x.decisions.length) || null;
      return s ? send(res, 200, s) : send(res, 404, { error: 'No sabha with decisions yet' });
    }
    const existing = id ? store.get(id) : null;
    if (!existing) return send(res, 404, { error: 'Sabha not found' });
    if (method === 'GET') return send(res, 200, existing);
    if (method === 'PUT') {
      const body = await readJson(req);
      const saved = await store.replace(id, sanitizeSabha(id, body, existing));
      return send(res, 200, summarize(saved));
    }
    if (method === 'DELETE') {
      await store.remove(id);
      return send(res, 200, { ok: true });
    }
  }

  if (parts[1] === 'extract' && method === 'POST') {
    const body = await readJson(req);
    const segments = (Array.isArray(body.segments) ? body.segments : [])
      .filter((s) => s && typeof s.text === 'string' && s.text.trim())
      .slice(0, 50)
      .map((s) => ({ id: String(s.id), text: s.text.slice(0, 2000), speaker: String(s.speaker || '').slice(0, 80), lowConfidence: Boolean(s.lowConfidence) }));
    if (!segments.length) return send(res, 200, { engine: 'none', decisions: [] });
    const context = (Array.isArray(body.context) ? body.context.slice(-8) : [])
      .filter((s) => s && typeof s.text === 'string')
      .map((s) => ({ id: String(s.id), text: s.text.slice(0, 2000), speaker: String(s.speaker || '').slice(0, 80), lowConfidence: Boolean(s.lowConfidence) }));
    const existing = Array.isArray(body.existing) ? body.existing.slice(-100) : [];

    if (claudeStatus().keySet) {
      try {
        const decisions = await extractWithClaude({ segments, context, existing, register: village.register });
        return send(res, 200, { engine: 'claude', decisions });
      } catch (err) {
        const warning = describeClaudeError(err);
        console.warn('[extract] Claude failed, using rules:', warning);
        return send(res, 200, { engine: 'rules', warning, decisions: extractDecisionsRules(segments, village.register, context) });
      }
    }
    return send(res, 200, { engine: 'rules', decisions: extractDecisionsRules(segments, village.register, context) });
  }

  return send(res, 404, { error: 'Not found' });
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden', 'text/plain');
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    // Unknown paths fall back to the app shell, so a refresh on any screen still loads the app.
    if (!path.extname(rel)) return serveStatic(res, '/');
    send(res, 404, 'Not found', 'text/plain');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
    return await serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[server]', err);
    send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
  }
});

server.listen(PORT, () => {
  const ai = claudeStatus();
  const w = wisprStatus();
  console.log(`Sabha Saakshi running on http://localhost:${PORT}`);
  console.log(w.keySet ? `Speech-to-text: Wispr Flow (${w.language.join(',')}, ${w.transport}), browser speech as fallback` : 'Speech-to-text: browser Web Speech API (WISPR_API_KEY not set)');
  console.log(ai.keySet ? `Decision extraction: Claude (${ai.model}), with Hindi rules as fallback` : 'Decision extraction: built-in Hindi rules (ANTHROPIC_API_KEY not set)');
});
