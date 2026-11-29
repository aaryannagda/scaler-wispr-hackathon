// Wispr Flow Voice Interface API: server side.
// The org key (fl-...) never leaves the server. The browser gets short-lived client tokens for
// streaming, and can also send a finished utterance here to be transcribed through the REST API.
// Docs: https://api-docs.wisprflow.ai/

const KEY = process.env.WISPR_API_KEY?.trim() || '';
const BASE = (process.env.WISPR_API_BASE?.trim() || 'https://platform-api.wisprflow.ai/api/v1/dash').replace(/\/+$/, '');
const LANGUAGE = (process.env.WISPR_LANGUAGE?.trim() || 'hi').split(',').map((s) => s.trim()).filter(Boolean);
const TRANSPORT = process.env.WISPR_TRANSPORT?.trim() === 'rest' ? 'rest' : 'ws';
const TOKEN_SECONDS = 3600;

export class WisprError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function wisprStatus() {
  return {
    keySet: Boolean(KEY),
    language: LANGUAGE,
    transport: TRANSPORT,
    // Browser streaming endpoint (client tokens only, never the org key).
    wsUrl: `${BASE.replace(/^http/, 'ws')}/client_ws`,
  };
}

async function call(path, body) {
  if (!KEY) throw new WisprError('WISPR_API_KEY not set', 501);
  let res;
  try {
    res = await fetch(`${BASE}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new WisprError(`Cannot reach Wispr (${err.name === 'TimeoutError' ? 'timeout' : 'network'})`, 502);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = typeof data.detail === 'string' ? data.detail : res.statusText;
    // 401 means the key is wrong: tell the browser so it stops trying Wispr.
    throw new WisprError(`Wispr ${res.status}: ${detail}`, res.status === 401 ? 401 : 502);
  }
  return data;
}

const tokens = new Map(); // clientId → {access_token, expiresAt}

/** Short-lived token for one browser, so it can stream audio to Wispr directly. */
export async function clientToken(clientId) {
  const cached = tokens.get(clientId);
  if (cached && cached.expiresAt - Date.now() > 120_000) {
    return { access_token: cached.access_token, expires_in: Math.floor((cached.expiresAt - Date.now()) / 1000) };
  }
  const data = await call('generate_access_token', {
    client_id: clientId,
    duration_secs: TOKEN_SECONDS,
    metadata: { app: 'sabha-saakshi' },
  });
  if (!data.access_token) throw new WisprError('Wispr returned no access_token', 502);
  const expiresIn = Number(data.expires_in) || TOKEN_SECONDS;
  tokens.set(clientId, { access_token: data.access_token, expiresAt: Date.now() + expiresIn * 1000 });
  if (tokens.size > 500) tokens.delete(tokens.keys().next().value);
  return { access_token: data.access_token, expires_in: expiresIn };
}

/** Transcribe one utterance (base64 16 kHz mono WAV) with the REST API. */
export async function transcribe({ audio, language = LANGUAGE, dictionary = [] }) {
  const data = await call('api', {
    audio,
    language,
    context: {
      app: { name: 'Sabha Saakshi', type: 'other' },
      dictionary_context: dictionary,
    },
    properties: {}, // deprecated by Wispr but still listed as required in one schema; ignored when context is sent
  });
  return {
    text: typeof data.text === 'string' ? data.text : '',
    detectedLanguage: data.detected_language || null,
    totalTimeMs: data.total_time ?? null,
  };
}
