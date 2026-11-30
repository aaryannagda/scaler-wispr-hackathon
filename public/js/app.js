// Sabha Saakshi web app: home, live sabha + read-back, minutes, villager phone line.
import { Ear, Mouth, Recorder, chime, speechSupport } from './speech.js';
import { WisprEar } from './wispr.js';
import { runDemo } from './demo.js';
import * as H from './hindi.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mmss = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const view = $('#view');

// Speech-to-text engine, chosen in init(): Wispr Flow when the server has a key, else the browser.
let ear = null;
const mouth = new Mouth();
const recorders = new Map(); // sabhaId → [Recorder]; raw audio never leaves this device
const ABORT = new Error('aborted');

const state = {
  village: null,
  register: [],
  ai: { engine: 'rules' },
  stt: { engine: 'browser', language: ['hi'] },
  screen: null,
  sabha: null,
  pendingDemo: false,
  banners: new Map(),
  live: { speaker: '', timer: null, demo: null, pending: [], extractTimer: null, extracting: false },
  rb: null,
  phone: null,
};

// ---------------------------------------------------------------- utilities

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

let saveTimer = null;
function save(now = false) {
  const s = state.sabha;
  if (!s) return Promise.resolve();
  try { localStorage.setItem(`sabha:${s.id}`, JSON.stringify(s)); } catch { /* storage full or blocked */ }
  clearTimeout(saveTimer);
  const put = () => api(`/api/sabhas/${s.id}`, { method: 'PUT', body: s }).catch(() => {
    addBanner('save', '💾 सर्वर तक नहीं पहुँचे, सब कुछ इसी फ़ोन में सुरक्षित है। <span class="en">Server unreachable: saved on this device, will sync.</span>', 'warn');
  });
  if (now) return put();
  saveTimer = setTimeout(put, 700);
  return Promise.resolve();
}

async function loadSabha(id) {
  if (state.sabha?.id === id) return state.sabha;
  try {
    state.sabha = await api(`/api/sabhas/${id}`);
  } catch (err) {
    const local = localStorage.getItem(`sabha:${id}`);
    if (!local) throw err;
    state.sabha = JSON.parse(local);
  }
  state.live.speaker = [...state.sabha.segments].reverse().find((s) => s.speaker)?.speaker || '';
  return state.sabha;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}

function addBanner(id, html, kind = 'warn') {
  state.banners.set(id, { html, kind });
  renderBanners();
}
function clearBanner(id) {
  state.banners.delete(id);
  renderBanners();
}
function renderBanners() {
  const el = $('#banners');
  if (!el) return;
  el.innerHTML = [...state.banners.values()].map((b) => `<div class="banner ${b.kind}">${b.html}</div>`).join('');
}

function handleSpeechError(err) {
  const map = {
    'not-allowed': '🎙 माइक की अनुमति नहीं मिली। पते वाली पट्टी में 🔒 पर क्लिक करके माइक चालू करें। <span class="en">Microphone blocked: allow it from the address bar, then press “फिर से सुनें”.</span>',
    'service-not-allowed': '🎙 इस ब्राउज़र में आवाज़ पहचान बंद है। Chrome या Edge खोलें। <span class="en">Speech service not allowed here: use Chrome or Edge.</span>',
    'audio-capture': '🎙 माइक नहीं मिला। <span class="en">No microphone found.</span>',
    network: '📶 नेट नहीं है। हिंदी पहचान के लिए इंटरनेट चाहिए; अब तक का सब कुछ इसी फ़ोन में सुरक्षित है। <span class="en">Offline: speech recognition needs internet. Everything so far is saved on this device.</span>',
    'language-not-supported': '🎙 इस ब्राउज़र में हिंदी पहचान उपलब्ध नहीं। <span class="en">Hindi recognition is not available in this browser.</span>',
  };
  if (map[err]) addBanner('speech', map[err], err === 'network' ? 'warn' : 'bad');
}

// Short status badges; the "How it works" screen explains each engine in full.
function sttBadge() {
  if (ear instanceof WisprEar && !ear.dead) {
    return `<span class="badge good" title="Speech-to-text by Wispr Flow (${esc(state.stt.language.join(', '))}), browser speech as fallback">🎙 ${esc(ear.label())}</span>`;
  }
  if (ear instanceof WisprEar) return '<span class="badge warn" title="Wispr Flow failed, so the browser’s speech recognition is listening">🎙 Wispr unavailable</span>';
  if (ear) return '<span class="badge warn" title="Listening with the browser’s speech recognition (hi-IN). Set WISPR_API_KEY to use Wispr Flow.">🎙 Wispr key not set</span>';
  return '<span class="badge bad" title="Open in Chrome or Edge, or type instead">🎙 No speech recognition</span>';
}

function aiBadge() {
  return state.ai.engine === 'claude'
    ? `<span class="badge good" title="Decisions found by ${esc(state.ai.model)}, Hindi rules as fallback">🤖 Claude</span>`
    : '<span class="badge warn" title="Decisions are found by the built-in Hindi rules. Set ANTHROPIC_API_KEY to use Claude.">🤖 Claude key not set</span>';
}

async function fillVoiceBadge() {
  await mouth.ready;
  const vb = $('#voice-badge');
  if (!vb) return;
  const name = mouth.voiceName();
  vb.className = `badge ${name ? 'good' : 'warn'}`;
  vb.title = name ? `Hindi voice: ${name}` : 'No Hindi voice in this browser: Chrome or Edge recommended';
  vb.textContent = name ? '🔊 हिंदी आवाज़' : '🔊 No Hindi voice';
}

async function newSabha(demo) {
  try {
    const s = await api('/api/sabhas', { method: 'POST', body: { demo } });
    state.sabha = s;
    state.live.speaker = ''; // don't carry the last speaker over from the previous sabha
    state.pendingDemo = demo;
    location.hash = `#/live/${s.id}`;
  } catch { toast('सर्वर से जुड़ नहीं पाए · Could not reach the server'); }
}

/** Speak, pausing the meeting microphone so the app does not transcribe itself. */
async function say(text, opts = {}) {
  const resume = ear?.isListening();
  if (resume) await ear.pauseAmbient();
  setHint(`🔊 ${text}`, 'Speaking');
  await mouth.speak(text, opts);
  if (resume && state.screen === 'live') ear.resumeAmbient();
  updateDockHint();
}

// ---------------------------------------------------------------- router

window.addEventListener('hashchange', route);

async function route() {
  await leaveScreen();
  const [name, id] = location.hash.replace(/^#\/?/, '').split('/');
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === (name || 'home')));
  window.scrollTo(0, 0);
  try {
    if (name === 'live' && id) { await loadSabha(id); return renderLive(); }
    if (name === 'minutes' && id) { await loadSabha(id); return renderMinutes(); }
    if (name === 'phone') return renderPhone();
    if (name === 'how') return renderHow(id);
  } catch {
    toast('सभा नहीं मिली · Sabha not found');
    location.hash = '#/';
    return;
  }
  return renderHome();
}

async function leaveScreen() {
  if (state.live.demo) state.live.demo.cancelled = true;
  if (state.rb) { state.rb.abort = true; state.rb.onButton?.('__abort'); }
  if (state.phone) { state.phone.ended = true; state.phone.onTyped?.(null); }
  mouth.cancel();
  ear?.stopOnce();
  if (ear) await ear.stopAmbient();
  ear?.release?.(); // turn the Wispr microphone off between screens
  clearInterval(state.live.timer);
  state.live.timer = null;
  const s = state.sabha;
  if (s && state.screen === 'live') {
    recorders.get(s.id)?.forEach((r) => r.stop());
    await save(true);
  }
  state.banners.clear();
  document.querySelector('.dock')?.remove();
}

// ---------------------------------------------------------------- dock: hold-to-talk mic

function mountDock({ chips = [], onText, onChip, onType, placeholder = 'जो बोलना है, यहाँ लिखें' }) {
  document.querySelector('.dock')?.remove();
  const dock = document.createElement('div');
  dock.className = 'dock';
  dock.innerHTML = `
    <div class="dock-inner">
      <button class="mic" id="mic" aria-label="Hold to speak · दबाकर बोलें">🎙</button>
      <div class="dock-hint" id="dock-hint"></div>
      <div class="chips" id="chips"></div>
      <details class="typebox"><summary>⌨ टाइप करें <span class="en">Type</span></summary>
        <form id="typeform"><input id="typein" placeholder="${esc(placeholder)}" autocomplete="off" lang="hi"><button class="btn primary">भेजें</button></form>
      </details>
    </div>`;
  document.body.appendChild(dock);
  dock.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (chip) onChip?.(chip.dataset.chip);
  });
  $('#typeform').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#typein').value.trim();
    $('#typein').value = '';
    if (v) onType(v);
  });
  bindMic($('#mic'), onText);
  setChips(chips);
}

function setChips(chips) {
  const el = $('#chips');
  if (el) el.innerHTML = chips.map((c) => `<button class="btn ${c.primary ? 'primary' : ''}" data-chip="${c.id}">${c.label}</button>`).join('');
}

function setHint(hi, en = '') {
  const el = $('#dock-hint');
  if (el) el.innerHTML = `${esc(hi)}${en ? `<span class="en">${esc(en)}</span>` : ''}`;
}

function bindMic(btn, onText) {
  if (!ear) {
    btn.addEventListener('click', () => {
      document.querySelector('.typebox').open = true;
      $('#typein').focus();
      toast('इस ब्राउज़र में आवाज़ पहचान नहीं है, टाइप करें · Use Chrome or Edge for voice');
    });
    return;
  }
  let holding = false;
  let pending = null;
  const down = (e) => {
    if (btn.disabled || holding) return;
    e.preventDefault();
    holding = true;
    if (e.pointerId !== undefined) btn.setPointerCapture?.(e.pointerId);
    btn.classList.add('active');
    mouth.cancel();
    setHint('🎙 सुन रहा है… बोलिए, फिर बटन छोड़ें', 'Listening: speak, then release');
    pending = ear.listenOnce({ maxMs: 15000, endOnSilence: false, onInterim: (t) => setHint(`🎙 ${t}`, 'Listening…') });
  };
  const up = async () => {
    if (!holding) return;
    holding = false;
    btn.classList.remove('active');
    setTimeout(() => ear.stopOnce(), 450);
    const r = await pending;
    pending = null;
    updateDockHint();
    if (r?.error) {
      document.querySelector('.typebox').open = true;
      toast('आवाज़ नहीं पहचानी जा सकी, टाइप करें · Voice unavailable, type instead');
      return;
    }
    onText(r?.text || '');
  };
  btn.addEventListener('pointerdown', down);
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('keydown', (e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) down(e); });
  btn.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') up(); });
}

function updateDockHint() {
  const s = state.sabha;
  if (state.screen === 'minutes') return setHint('माइक दबाकर बोलें: “गाँव को भेजो”', 'Hold the mic and say “Gaon ko bhejo” to call every household');
  if (state.screen !== 'live' || !s) return;
  if (state.live.demo) return setHint('▶ डेमो सभा चल रही है, फ़ैसले अपने-आप बनते देखिए', 'Demo meeting playing: watch decisions appear');
  if (state.rb?.active) return setHint('फ़ैसले सुनाए जा रहे हैं, सीधे बोलकर जवाब दें', 'Answer out loud, no need to hold the mic');
  if (s.status === 'new') return setHint('माइक दबाए रखें और बोलें: “सभा शुरू”', 'Hold the mic and say “Sabha shuru” to start');
  if (s.status === 'closed') return setHint('सभा समाप्त, कार्यवाही तैयार है', 'Meeting closed: minutes are ready');
  if (ear?.isListening()) return setHint('🎙 सभा सुनी जा रही है। कमांड: “फ़ैसले सुनाओ” या “सभा समाप्त”', 'Listening to the meeting. Hold the mic for a command');
  return setHint('माइक दबाकर बोलें: “फ़ैसले सुनाओ” या “सभा समाप्त”', 'Hold the mic for a command');
}

// ---------------------------------------------------------------- home

async function renderHome() {
  state.screen = 'home';
  const v = state.village;
  let list = [];
  try { list = await api('/api/sabhas'); } catch { /* offline */ }
  view.innerHTML = `
    <section class="hero">
      <span class="place">ग्राम पंचायत ${esc(v.panchayat)} · ${esc(v.block)}, ${esc(v.district)}</span>
      <h1>सभा साक्षी</h1>
      <p class="lead">सभा में जो बोला गया, वही रिकॉर्ड में जाए। <span class="en">The gram sabha's spoken record.</span></p>
    </section>
    <div class="status-row">
      ${sttBadge()}
      <span class="badge" id="voice-badge">🔊 …</span>
      ${aiBadge()}
      <a class="more" href="#/how/engines">ⓘ <span class="en">Details</span></a>
    </div>
    <div class="actions">
      <button class="big-card primary" data-act="new"><span class="ico">🎙</span><b>नई सभा शुरू करें</b><span class="en">Start a live sabha</span></button>
      <button class="big-card" data-act="demo"><span class="ico">▶</span><b>डेमो सभा</b><span class="en">1-minute sample meeting</span></button>
      <button class="big-card" data-act="phone"><span class="ico">📞</span><b>फ़ोन लाइन</b><span class="en">Ask what was decided</span></button>
    </div>
    <h2 class="section">पिछली सभाएँ <small>Past sabhas</small></h2>
    <div class="past">
      ${list.length ? list.map((s) => `
        <div class="card past-item">
          <div class="grow"><b>${esc(H.formatDateHi(s.startedAt || s.createdAt))}</b> ${s.demo ? '<span class="badge warn">डेमो</span>' : ''}
            <div class="note">${s.segments} वाक्य · ${s.decisions} फ़ैसले · ${s.approved} मंज़ूर · ${s.status === 'closed' ? 'समाप्त' : 'जारी'}</div></div>
          ${s.status === 'closed'
            ? `<a class="btn" href="#/minutes/${s.id}">📄 कार्यवाही <small>Minutes</small></a>`
            : `<a class="btn" href="#/live/${s.id}">▶ जारी रखें <small>Continue</small></a>`}
        </div>`).join('') : '<div class="card empty">अभी कोई सभा नहीं। “डेमो सभा” से शुरू करें। <span class="en">No meetings yet.</span></div>'}
    </div>`;

  view.querySelector('.actions').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'phone') location.hash = '#/phone';
    if (act === 'new' || act === 'demo') newSabha(act === 'demo');
  });
  fillVoiceBadge();
}

// ---------------------------------------------------------------- how it works

const HOW_SECTIONS = [
  ['flow', 'सभा का सफ़र', 'Flow'],
  ['commands', 'बोलकर चलाएँ', 'Commands'],
  ['cards', 'कार्ड के रंग', 'Cards'],
  ['messy', 'मुश्किल हालात', 'Messy speech'],
  ['engines', 'इंजन', 'Engines & keys'],
  ['limits', 'सीमाएँ', 'Limits'],
];

const flowSteps = (panchayat) => [
  { title: 'सभा शुरू', say: `सभा शुरू, ${panchayat}`, hi: 'ऐप घोषणा करता है कि सभा रिकॉर्ड हो रही है।', en: 'The operator holds the mic and starts the meeting. The app announces that it is recording, starts the timer and listens.' },
  { title: 'चुपचाप सुनना', hi: 'बोली में हुई बातचीत लिखी जाती है, हर फ़ैसला एक पीला कार्ड बनता है।', en: 'It writes down Hindi and dialect speech, names speakers from “मैं … बोल रहा हूँ”, and turns each decision into a draft card with a soft chime. It never talks during the meeting.' },
  { title: 'फ़ैसले सुनाओ', say: 'फ़ैसले सुनाओ', hi: 'हर फ़ैसला ज़ोर से पढ़ा जाता है, सभा बोलकर जवाब देती है।', en: 'Each decision is read aloud with its proposer. The sabha answers out loud, with no button. Unsure names are asked first: “A, या B?”' },
  { title: 'सभा समाप्त', say: 'सभा समाप्त', hi: 'ऐप गिनती बोलता है और कार्यवाही खोलता है।', en: 'The app speaks the totals and opens the minutes, with the original words behind every decision. Print, save as PDF or share on WhatsApp.' },
  { title: 'गाँव को भेजो', say: 'गाँव को भेजो', hi: 'हर घर को फ़ोन पर सारांश जाता है।', en: 'Every household gets a voice call with the approved decisions only.' },
  { title: 'बाद में पूछना', say: 'मेरे आवास का क्या हुआ?', phone: true, hi: 'कोई भी गाँव वाला फ़ोन लाइन पर पूछ सकता है।', en: 'Any villager can call and ask. Answers come only from approved decisions.' },
];

const COMMANDS = [
  {
    hi: 'फ़ैसला कैसे बोलें', en: 'Saying a decision, no need to hold',
    rows: [
      ['यही फ़ैसला हुआ कि कल तक टंकी ठीक करा देंगे', 'Any decision in plain words'],
      ['पहला फ़ैसला यह है कि … (रुककर) … कल तक टंकी ठीक होगी', 'An announced decision, even after a pause'],
      ['इसे पक्का कर दो', 'Makes the proposal just made a decision'],
      ['कमला देवी का नाम आवास सूची में जोड़ो', 'Add a name to a scheme list (or “… से हटाओ”)'],
      ['हैंडपंप की मरम्मत का काम मंज़ूर करो', 'Approve a work'],
    ],
    note: 'Just talk normally. The same decision said twice makes one card.',
  },
  {
    hi: 'माइक दबाकर', en: 'Hold the mic',
    rows: [['सभा शुरू', 'Start the meeting'], ['फ़ैसले सुनाओ', 'Read the decisions back'], ['सभा समाप्त', 'Close and open the minutes'], ['गाँव को भेजो', 'Call every household (from the minutes)']],
    note: 'Commands work only while the mic is held, so chatter like “सभा खत्म करो” can’t end the meeting.',
  },
  {
    hi: 'फ़ैसला सुनाते समय', en: 'During read-back, no need to hold',
    rows: [['हाँ · सही है · हौ', 'Approve'], ['राम प्यारे नहीं, राम प्रसाद', 'Correct it, then hear it again'], ['यह फ़ैसला नहीं हुआ', 'Remove it (confirm with “हाँ”)'], ['बाद में', 'Keep it pending']],
    note: 'If nobody answers twice, the decision stays pending.',
  },
  {
    hi: 'फ़ोन लाइन पर', en: 'On the phone line',
    rows: [['सुनाओ', 'Hear the full summary'], ['मैं कमला देवी बोल रही हूँ, मेरे आवास का क्या हुआ?', 'Hear decisions about that person'], ['पेंशन के बारे में बताओ', 'Hear decisions about a scheme'], ['धन्यवाद', 'End the call']],
  },
];

const LEGEND = [
  ['draft', 'पीला · ड्राफ़्ट', 'Draft', 'Heard in the meeting, not read back yet.'],
  ['approved', 'हरा · मंज़ूर', 'Approved', 'The sabha said “हाँ”. Only these reach the household calls and phone answers.'],
  ['removed', 'लाल · हटाया', 'Removed', 'The sabha said this was not decided.'],
  ['pending', 'स्लेटी · बाकी', 'Pending', 'No clear answer yet. It is read back again next time.'],
];

const MESSY = [
  ['🔊', 'शोर', 'Noise', 'Unclear lines (under 60% confidence) are shown grey and never create a decision. Many voices at once get “एक-एक करके बोलिए”.'],
  ['🗣', 'बोली', 'Dialect', 'हौ / हव / हओ count as हाँ, नाहीं / नइ as नहीं, हमार as हमारा. Names are matched by sound, so long and short vowels, श/ष/स and व/ब fold together.'],
  ['🔀', 'मिली-जुली भाषा', 'Mixed language', '“approve”, “pass”, “list”, “handpump repair” and romanised Hindi like “kamla devi ka naam jodo” are understood.'],
  ['📋', 'ग़लत सुना नाम', 'Misheard names', 'Every name is matched to the village register. Unsure names are asked as “A, या B?”, and a name is never changed silently.'],
  ['🤝', 'बँटा जवाब', 'Split answers', 'If “हाँ” and “नहीं” are heard together, the app asks the sarpanch to decide.'],
  ['🤫', 'चुप्पी', 'Silence', 'The question is asked once more, then the decision stays pending.'],
  ['📶', 'नेट नहीं', 'Offline', 'Everything is saved on the device. The same Hindi rules run in the browser and sync when the network returns.'],
  ['⌨', 'माइक बंद', 'Mic blocked', 'Every voice step also has buttons and a type box, so the flow never gets stuck.'],
];

function engineRows() {
  const wisprOn = ear instanceof WisprEar && !ear.dead;
  return [
    {
      ico: '🎙', hi: 'सुनना', en: 'Speech-to-text', badge: sttBadge(),
      text: `${wisprOn ? '<b>Wispr Flow is listening.</b> ' : ''}With <code>WISPR_API_KEY</code> set, Wispr Flow writes down the meeting, read-back answers and phone questions, and gets the village names as a custom dictionary so they are heard right. The key stays on the server; the browser only gets short-lived tokens. Without a key, or if Wispr fails, the browser’s own speech recognition listens (Chrome or Edge, hi-IN).`,
    },
    {
      ico: '🔊', hi: 'बोलना', en: 'Voice', badge: '<span class="badge" id="voice-badge">🔊 …</span>',
      text: 'The Hindi voice comes from the browser, best in Chrome or Edge. Everything the app says is also shown on screen.',
    },
    {
      ico: '🤖', hi: 'फ़ैसले पहचानना', en: 'Finding decisions', badge: aiBadge(),
      text: 'With <code>ANTHROPIC_API_KEY</code> set, Claude picks decisions out of messy speech. Without it, or on any error, the built-in Hindi rules do the job. The same rules run in the browser when the server can’t be reached.',
    },
  ];
}

function renderHow(section) {
  state.screen = 'how';
  const v = state.village;
  const sayPill = (t, phone) => `<span class="say">${phone ? '📞' : '🎙'} “${esc(t)}”</span>`;
  view.innerHTML = `
    <section class="hero how-hero">
      <h1>कैसे काम करता है</h1>
      <p class="lead">ग्राम सभा के फ़ैसले बोलकर होते हैं, पर रिकॉर्ड बाद में किसी एक की याद से लिखा जाता है। सभा साक्षी बोली गई सभा को ही रिकॉर्ड बनाता है, और सभा का “हाँ” ही मंज़ूरी है।
        <span class="en">Gram sabha decisions are spoken, but the record is written later from one person’s memory. Sabha Saakshi makes the spoken meeting the record, and the sabha’s spoken “yes” the approval.</span></p>
      <div class="cta-row">
        <button class="btn primary" data-act="demo">▶ डेमो सभा चलाएँ <small>Run the demo</small></button>
        <a class="btn" href="#/phone">📞 फ़ोन लाइन <small>Phone line</small></a>
      </div>
    </section>
    <nav class="jump" aria-label="Sections">${HOW_SECTIONS.map(([id, hi, en]) => `<button data-jump="${id}">${hi} <small>${en}</small></button>`).join('')}</nav>

    <section class="how-sec" id="how-flow">
      <h2 class="section">सभा का सफ़र <small>The flow, step by step</small></h2>
      <ol class="flow">${flowSteps(v.panchayat).map((s, i) => `
        <li class="card flow-step"><span class="n">${i + 1}</span>
          <div><b>${esc(s.title)}</b>${s.say ? sayPill(s.say, s.phone) : '<span class="say quiet">🤫 कोई कमांड नहीं</span>'}
            <p>${esc(s.hi)}</p><p class="en">${esc(s.en)}</p></div></li>`).join('')}
      </ol>
    </section>

    <section class="how-sec" id="how-commands">
      <h2 class="section">बोलकर चलाएँ <small>Voice commands</small></h2>
      <div class="cmd-groups">${COMMANDS.map((g) => `
        <div class="card cmd-group"><h3>${esc(g.hi)} <small>${esc(g.en)}</small></h3>
          <dl>${g.rows.map(([cmd, what]) => `<div class="cmd"><dt>“${esc(cmd)}”</dt><dd>${esc(what)}</dd></div>`).join('')}</dl>
          ${g.note ? `<p class="note">${esc(g.note)}</p>` : ''}</div>`).join('')}
      </div>
    </section>

    <section class="how-sec" id="how-cards">
      <h2 class="section">फ़ैसले के कार्ड <small>Reading the decision cards</small></h2>
      <div class="card legend">
        ${LEGEND.map(([cls, hi, en, text]) => `<div class="legend-item"><span class="swatch ${cls}"></span><div><b>${hi}</b> <small>${en}</small><p>${esc(text)}</p></div></div>`).join('')}
        <div class="legend-item"><span class="chipname close">? राम प्यारे</span><div><b>नाम पक्का नहीं</b> <small>Unsure name</small><p>The app asks about it before reading the decision back. ✓ means the sabha confirmed it.</p></div></div>
        <div class="legend-item"><span class="linkbtn">▶ मूल आवाज़</span><div><b>मूल आवाज़</b> <small>Original audio</small><p>Plays the moment in the meeting recording where the decision was said.</p></div></div>
        <div class="legend-item"><span class="swatch seg-low"></span><div><b>धुंधली लाइन</b> <small>Faded transcript line</small><p>Heard unclearly. It stays in the transcript but is never used for a decision.</p></div></div>
      </div>
    </section>

    <section class="how-sec" id="how-messy">
      <h2 class="section">मुश्किल हालात <small>When speech gets messy</small></h2>
      <div class="tips">${MESSY.map(([ico, hi, en, text]) => `
        <div class="card tip"><span class="ico" aria-hidden="true">${ico}</span><b>${hi} <small>${en}</small></b><p>${esc(text)}</p></div>`).join('')}
      </div>
    </section>

    <section class="how-sec" id="how-engines">
      <h2 class="section">इंजन और API चाबियाँ <small>Engines and API keys</small></h2>
      <div class="card engines">${engineRows().map((r) => `
        <div class="engine"><span class="ico" aria-hidden="true">${r.ico}</span>
          <div><div class="engine-head"><b>${r.hi} <small>${r.en}</small></b>${r.badge}</div><p>${r.text}</p></div></div>`).join('')}
        <p class="engine-foot">बिना किसी चाबी के सब चलता है। <span class="en">Everything works without keys. To add them, copy <code>.env.example</code> to <code>.env</code>, fill in the keys and run <code>docker compose up</code> again.</span></p>
      </div>
    </section>

    <section class="how-sec" id="how-limits">
      <h2 class="section">इस प्रोटोटाइप में <small>What’s real in this prototype</small></h2>
      <div class="limits">
        <div class="card"><h3>✓ असली <small>Working now</small></h3><ul>
          <li>Listening and writing down Hindi, dialect and Hinglish</li>
          <li>Decision cards, voice read-back, corrections and approval</li>
          <li>Minutes with original words, print, PDF and WhatsApp</li>
          <li>Phone-line answers from approved decisions</li>
          <li>An audio clip behind every decision</li></ul></div>
        <div class="card"><h3>◌ नमूना <small>Simulated or sample</small></h3><ul>
          <li>Household calls are simulated; no real calls are placed</li>
          <li>The phone line runs in this browser; in production it is a number any basic phone can call</li>
          <li>Village ${esc(v.panchayat)}, its register and phone numbers are sample data</li>
          <li>No speaker separation: the speaker is the last person who introduced themselves</li>
          <li>Browser speech recognition needs internet and is weaker on strong dialect, which is why every decision is read back</li></ul></div>
        <div class="card"><h3>🔒 निजता <small>Privacy</small></h3><ul>
          <li>The meeting recording stays on this device and is not uploaded to the server</li>
          <li>Speech is sent only to the speech-to-text service (Wispr Flow, or the browser’s)</li>
          <li>API keys stay on the server</li></ul></div>
      </div>
    </section>`;

  view.querySelector('.cta-row').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="demo"]')) newSabha(true);
  });
  view.querySelector('.jump').addEventListener('click', (e) => {
    const id = e.target.closest('[data-jump]')?.dataset.jump;
    if (id) document.getElementById(`how-${id}`)?.scrollIntoView({ behavior: 'smooth' });
  });
  if (section) document.getElementById(`how-${section}`)?.scrollIntoView();
  fillVoiceBadge();
}

// ---------------------------------------------------------------- live sabha

function renderLive() {
  state.screen = 'live';
  const s = state.sabha;
  const v = state.village;
  view.innerHTML = `
    <section>
      <div class="live-head">
        <span class="rec" id="rec"><span class="dot"></span><span id="rec-label"></span></span>
        <span class="timer" id="timer">00:00</span>
        <span class="live-title">ग्राम सभा, ${esc(v.panchayat)} · ${esc(H.formatDateHi(s.startedAt || s.createdAt))} ${s.demo ? '<span class="badge warn">डेमो</span>' : ''}</span>
        <span class="spacer"></span>
        <span id="stt-badge">${sttBadge()}</span>
        ${aiBadge()}
      </div>
      <div id="banners"></div>
      <div id="rb-wrap" hidden></div>
      <div class="live-grid">
        <div class="card panel">
          <h3>बातचीत <small>Transcript</small><span class="count" id="seg-count"></span></h3>
          <ol class="transcript" id="transcript"></ol>
          <div class="interim" id="interim"></div>
        </div>
        <div class="card panel">
          <h3>फ़ैसले <small>Decisions</small><span class="count" id="dec-count"></span></h3>
          <div class="decisions" id="decisions"></div>
        </div>
      </div>
    </section>`;
  mountDock({
    onText: onCommand,
    onChip: onLiveChip,
    onType: onLiveTyped,
    placeholder: 'सभा में बोली बात या कमांड लिखें',
  });
  renderTranscript();
  renderDecisions();
  renderRec();
  renderBanners();
  updateLiveChips();
  updateDockHint();
  if (s.startedAt) startTimer();
  if (!ear) addBanner('nostt', '🎙 इस ब्राउज़र में हिंदी आवाज़ पहचान नहीं है। Chrome या Edge में खोलें; तब तक टाइप करके चला सकते हैं। <span class="en">No speech recognition in this browser: open in Chrome or Edge, or type below.</span>', 'bad');
  if (state.pendingDemo && s.demo && s.status === 'new') {
    state.pendingDemo = false;
    runDemoFlow();
  }
}

function updateLiveChips() {
  const s = state.sabha;
  if (state.screen !== 'live' || !s) return;
  const chips = [];
  if (state.live.demo) chips.push({ id: 'skipdemo', label: '⏭ डेमो तेज़ करें <small>Skip ahead</small>' });
  else if (state.rb?.active) chips.push({ id: 'stoprb', label: '⏹ सुनाना रोकें <small>Stop read-back</small>' });
  else if (s.status === 'new') chips.push({ id: 'start', label: '▶ सभा शुरू <small>Start</small>', primary: true });
  else if (s.status === 'closed') chips.push({ id: 'minutes', label: '📄 कार्यवाही देखें <small>Minutes</small>', primary: true });
  else {
    if (!s.demo && ear && !ear.isListening()) chips.push({ id: 'resume', label: '🎙 फिर से सुनें <small>Resume listening</small>', primary: true });
    chips.push({ id: 'readback', label: '🔊 फ़ैसले सुनाओ <small>Read back</small>', primary: s.decisions.some((d) => d.status === 'draft') });
    chips.push({ id: 'close', label: '⏹ सभा समाप्त <small>Close</small>' });
  }
  setChips(chips);
  const mic = $('#mic');
  if (mic) mic.disabled = Boolean(state.rb?.active || state.live.demo);
}

function onLiveChip(id) {
  if (id === 'start') return startSabha();
  if (id === 'readback') return runReadback();
  if (id === 'close') return closeSabha();
  if (id === 'resume') { clearBanner('speech'); return startListening(); }
  if (id === 'minutes') { location.hash = `#/minutes/${state.sabha.id}`; return; }
  if (id === 'stoprb' && state.rb) { state.rb.abort = true; state.rb.onButton?.('__abort'); mouth.cancel(); ear?.stopOnce(); }
  if (id === 'skipdemo' && state.live.demo) { state.live.demo.fast = true; mouth.cancel(); toast('डेमो तेज़ किया · Skipping ahead'); }
}

function onLiveTyped(text) {
  if (state.rb?.active) return state.rb.onButton?.({ source: 'typed', text });
  const cmd = H.matchCommand(text);
  if (cmd && text.split(/\s+/).length <= 4) return onCommand(text);
  if (state.sabha.status === 'new') return toast('पहले सभा शुरू करें · Start the sabha first');
  addSegment(text, 0.99, { typed: true });
}

async function onCommand(text) {
  const s = state.sabha;
  if (!text) { toast('कुछ सुनाई नहीं दिया · Nothing heard, try again'); return; }
  const cmd = H.matchCommand(text);
  toast(`सुना: “${text}”`);
  if (state.screen === 'minutes') {
    if (cmd === 'share') return shareToVillage();
    return say('समझ नहीं आया। बोलिए: गाँव को भेजो।');
  }
  if (cmd === 'start') return startSabha();
  if (s.status === 'new') return say('पहले बोलिए: सभा शुरू।');
  if (cmd === 'readback') return runReadback();
  if (cmd === 'close') return closeSabha();
  if (cmd === 'share') return say('पहले सभा समाप्त कीजिए, फिर गाँव को भेजिए।');
  return say('समझ नहीं आया। बोलिए: फ़ैसले सुनाओ, या सभा समाप्त।');
}

function startTimer() {
  clearInterval(state.live.timer);
  const tick = () => {
    const s = state.sabha;
    const el = $('#timer');
    if (!el || !s?.startedAt) return;
    const end = s.endedAt ? Date.parse(s.endedAt) : Date.now();
    el.textContent = mmss((end - Date.parse(s.startedAt)) / 1000);
  };
  tick();
  state.live.timer = setInterval(tick, 1000);
}

function renderRec() {
  const el = $('#rec');
  if (!el) return;
  const s = state.sabha;
  const on = Boolean(ear?.isListening()) || Boolean(state.live.demo);
  el.classList.toggle('on', on);
  $('#rec-label').textContent = s.status === 'closed' ? 'सभा समाप्त' : on ? 'सुन रहा है' : s.status === 'new' ? 'शुरू नहीं हुई' : 'रुका हुआ';
}

async function startSabha() {
  const s = state.sabha;
  if (s.status === 'closed') return say('यह सभा समाप्त हो चुकी है।');
  if (s.status !== 'new') {
    if (!s.demo && ear && !ear.isListening()) return startListening();
    return say('सभा पहले से चल रही है।');
  }
  s.status = 'live';
  s.startedAt = new Date().toISOString();
  save();
  updateLiveChips();
  if (!s.demo) await startRecorder();
  await say(`सभा शुरू। ग्राम ${state.village.panchayat}, ${H.formatDateHi(s.startedAt)}। यह सभा रिकॉर्ड हो रही है।`);
  startTimer();
  if (!s.demo) startListening();
  renderRec();
  updateLiveChips();
  updateDockHint();
}

function startListening() {
  if (!ear) return;
  ear.startAmbient({
    onFinal: (text, conf) => addSegment(text, conf),
    onInterim: (t) => { const el = $('#interim'); if (el) el.textContent = t ? `🎙 ${t}` : ''; },
    onState: () => { renderRec(); updateLiveChips(); },
  });
  renderRec();
  updateLiveChips();
  updateDockHint();
}

async function startRecorder() {
  const r = new Recorder();
  if (!(await r.start())) {
    addBanner('rec', '🎙 मूल आवाज़ रिकॉर्ड नहीं हो सकी, लिखाई फिर भी चलेगी। <span class="en">Raw audio could not be recorded; transcription still works.</span>', 'warn');
    return;
  }
  const list = recorders.get(state.sabha.id) || [];
  list.push(r);
  recorders.set(state.sabha.id, list);
}

function currentRecorder() {
  const list = recorders.get(state.sabha?.id);
  const r = list?.[list.length - 1];
  return r?.stream ? { r, idx: list.length - 1 } : null;
}

function addSegment(text, confidence, extra = {}) {
  const s = state.sabha;
  if (!s || !text.trim()) return;
  const words = text.trim().split(/\s+/).length;
  const low = confidence > 0 && confidence < 0.6; // 0 means the browser gave no score
  const rec = currentRecorder();
  const t1 = rec ? rec.r.elapsed() : s.startedAt ? (Date.now() - Date.parse(s.startedAt)) / 1000 : 0;
  const seg = {
    id: `s${s.segments.length + 1}`,
    text: text.trim(),
    confidence: Math.round(confidence * 100) / 100,
    lowConfidence: low,
    noisy: low && words > 10,
    at: new Date().toISOString(),
    t0: Math.max(0, Math.round((t1 - Math.max(2, words * 0.45)) * 10) / 10),
    t1: Math.round(t1 * 10) / 10,
    rec: rec ? rec.idx : null,
    demo: Boolean(extra.demo),
    typed: Boolean(extra.typed),
    speaker: '',
  };
  const sp = low ? null : H.detectSpeaker(seg.text, state.register);
  if (sp) state.live.speaker = sp;
  seg.speaker = low ? '' : state.live.speaker || ''; // don't pin unclear noise on the last speaker
  s.segments.push(seg);
  appendSegment(seg);
  if (seg.noisy) toast('कई आवाज़ें एक साथ, एक-एक करके बोलिए · One at a time, please');
  else if (low) toast('साफ़ नहीं सुना, इससे कोई फ़ैसला नहीं बनेगा · Unclear, ignored for decisions');
  save();
  queueExtraction(seg);
}

function segHtml(seg) {
  const hit = state.sabha.decisions.some((d) => d.segmentId === seg.id);
  const tag = seg.lowConfidence ? `<span class="tag">${seg.noisy ? 'कई आवाज़ें / शोर' : 'साफ़ नहीं सुना'}</span>` : '';
  return `<li class="seg ${seg.lowConfidence ? 'low' : ''} ${hit ? 'hit' : ''}" id="seg-${seg.id}">
    <div class="who">${esc(seg.speaker || 'वक्ता')} <span class="t">${mmss(seg.t1 || 0)}</span>${tag}${seg.typed ? '<span class="t">⌨</span>' : ''}</div>
    <div class="txt">${esc(seg.text)}</div></li>`;
}

function renderTranscript() {
  const el = $('#transcript');
  if (!el) return;
  const segs = state.sabha.segments;
  el.innerHTML = segs.length ? segs.map(segHtml).join('') : '<li class="empty">अभी कुछ नहीं कहा गया। <span class="en">Nothing said yet.</span></li>';
  el.scrollTop = el.scrollHeight;
  $('#seg-count').textContent = segs.length ? `${segs.length} वाक्य` : '';
}

function appendSegment(seg) {
  const el = $('#transcript');
  if (!el) return;
  el.querySelector('.empty')?.remove();
  el.insertAdjacentHTML('beforeend', segHtml(seg));
  el.scrollTop = el.scrollHeight;
  $('#seg-count').textContent = `${state.sabha.segments.length} वाक्य`;
}

const STATUS = {
  draft: 'ड्राफ़्ट · Draft',
  approved: '✓ मंज़ूर · Approved',
  removed: '✗ हटाया · Removed',
  pending: '⏸ बाकी · Pending',
};

function decisionCard(d) {
  const scheme = H.SCHEMES[d.scheme] || H.SCHEMES.other;
  const current = state.rb?.active && state.rb.current === d.id ? 'current' : '';
  const names = d.names?.length ? `<div class="names">${d.names.map((n) => {
    const unsure = n.status === 'close' || n.status === 'unknown';
    const heard = n.heard && H.normalize(n.heard) !== H.normalize(n.name) ? ` <small>(सुना: ${esc(n.heard)})</small>` : '';
    return `<span class="chipname ${n.status}">${unsure ? '?' : n.status === 'confirmed' ? '✓' : ''} ${esc(n.name)}${heard}</span>`;
  }).join('')}</div>` : '';
  return `<article class="dcard ${d.status} ${current}" id="dec-${d.id}">
    <div class="ico" aria-hidden="true">${scheme.icon}</div>
    <div class="what">${esc(H.describeDecision(d))}</div>
    ${names}
    <div class="meta"><span class="state">${STATUS[d.status] || d.status}</span>
      ${d.proposer ? `<span>प्रस्ताव: ${esc(d.proposer)}</span>` : ''}
      <button class="linkbtn" data-evidence="${d.id}">▶ मूल आवाज़</button></div>
  </article>`;
}

function renderDecisions() {
  const el = $('#decisions');
  if (!el) return;
  const ds = state.sabha.decisions;
  el.innerHTML = ds.length ? ds.map(decisionCard).join('') : '<div class="empty">फ़ैसले यहाँ अपने-आप आएँगे। <span class="en">Decisions appear here as they are spoken.</span></div>';
  const approved = ds.filter((d) => d.status === 'approved').length;
  $('#dec-count').textContent = ds.length ? `${ds.length} · ${approved} मंज़ूर` : '';
  state.sabha.segments.forEach((seg) => {
    if (ds.some((d) => d.segmentId === seg.id)) document.getElementById(`seg-${seg.id}`)?.classList.add('hit');
  });
  updateLiveChips();
}

function queueExtraction(seg) {
  if (seg.lowConfidence) return;
  state.live.pending.push(seg);
  clearTimeout(state.live.extractTimer);
  state.live.extractTimer = setTimeout(flushExtraction, state.ai.engine === 'claude' ? 2500 : 250);
}

async function flushExtraction() {
  const s = state.sabha;
  const batch = state.live.pending.splice(0);
  if (!batch.length || !s) return;
  const pick = (x) => ({ id: x.id, text: x.text, speaker: x.speaker, lowConfidence: x.lowConfidence });
  const first = s.segments.indexOf(batch[0]);
  const context = s.segments.slice(Math.max(0, first - 6), first).map(pick);
  let res;
  try {
    res = await api('/api/extract', {
      method: 'POST',
      body: { segments: batch.map(pick), context, existing: s.decisions.map((d) => ({ action: d.action, scheme: d.scheme, names: d.names, title: d.title })) },
    });
  } catch {
    // Server unreachable: the same Hindi rules run right here in the browser.
    res = { engine: 'rules', decisions: H.extractDecisionsRules(batch.map(pick), state.register, context) };
  }
  if (res.warning) addBanner('claude', `🤖 Claude: ${esc(res.warning)}. बिल्ट-इन हिंदी नियमों से काम चल रहा है। <span class="en">Falling back to built-in Hindi rules.</span>`, 'warn');
  else clearBanner('claude');
  mergeDecisions(res.decisions || []);
}

function mergeDecisions(list) {
  const s = state.sabha;
  if (!s) return;
  let added = 0;
  for (const d of list) {
    if (H.isDuplicate(d, s.decisions)) continue; // the same decision restated in other words
    s.decisions.push({
      ...d,
      id: `d${s.decisions.length + 1}`,
      number: s.decisions.length + 1,
      status: 'draft',
      createdAt: new Date().toISOString(),
      corrections: [],
    });
    added++;
  }
  if (added) {
    chime();
    renderDecisions();
    save();
  }
}

function onEvidenceClick(e) {
  const id = e.target.closest('[data-evidence]')?.dataset.evidence;
  if (!id) return;
  const d = state.sabha.decisions.find((x) => x.id === id);
  if (d) playEvidence(d);
}

async function playEvidence(d) {
  const s = state.sabha;
  const seg = s.segments.find((x) => x.id === d.segmentId);
  if (!seg) return toast('मूल वाक्य नहीं मिला');
  const rec = seg.rec != null ? recorders.get(s.id)?.[seg.rec] : null;
  if (rec?.hasAudio()) {
    toast('▶ सभा की मूल आवाज़ · Original meeting audio');
    if (await rec.playClip(seg.t0 - 1, seg.t1 + 0.8)) return;
  }
  toast(seg.demo ? '▶ डेमो: मूल वाक्य दोबारा बोला जा रहा है · Demo line re-spoken' : '▶ आवाज़ इस डिवाइस पर नहीं, शब्द पढ़े जा रहे हैं · Reading the original words');
  await say(seg.text);
}

async function runDemoFlow() {
  const demo = { cancelled: false, fast: false };
  state.live.demo = demo;
  updateLiveChips();
  updateDockHint();
  await startSabha();
  if (demo.cancelled) return;
  renderRec();
  const ok = await runDemo({
    speak: (text, voice) => mouth.speak(text, voice),
    onLineStart: (line) => { const el = $('#interim'); if (el) el.textContent = line.silent ? '🔊 …(शोर)…' : `🔊 ${line.text}`; },
    onLine: (line) => { const el = $('#interim'); if (el) el.textContent = ''; addSegment(line.text, line.confidence, { demo: true }); },
    cancelled: () => demo.cancelled,
    fast: () => demo.fast,
  });
  if (state.live.demo === demo) state.live.demo = null;
  if (!ok || demo.cancelled) return;
  renderRec();
  updateLiveChips();
  await sleep(600);
  updateDockHint();
  setHint('अब माइक दबाए रखें और बोलें: “फ़ैसले सुनाओ”', 'Now hold the mic and say “Faisle sunao” to read the decisions back');
  await mouth.speak('डेमो सभा पूरी हुई। अब माइक बटन दबाकर बोलिए: फ़ैसले सुनाओ।');
  setHint('अब माइक दबाए रखें और बोलें: “फ़ैसले सुनाओ”', 'Now hold the mic and say “Faisle sunao” to read the decisions back');
}

// ---------------------------------------------------------------- read-back

const ANSWER_BUTTONS = {
  yes: '<button class="btn yes" data-ans="yes">✓ हाँ <small>Yes</small></button>',
  no: '<button class="btn no" data-ans="no">✗ नहीं <small>No</small></button>',
  remove: '<button class="btn" data-ans="remove">🗑 हटाओ <small>Remove</small></button>',
  skip: '<button class="btn ghost" data-ans="skip">⏭ बाद में <small>Later</small></button>',
};

function renderReadback() {
  const wrap = $('#rb-wrap');
  const rb = state.rb;
  if (!wrap) return;
  if (!rb?.active) { wrap.hidden = true; wrap.innerHTML = ''; return; }
  wrap.hidden = false;
  const phase = {
    speaking: '🔊 बोल रहा है <span class="en">Speaking</span>',
    listening: '🎙 सुन रहा है, अब बोलिए <span class="en">Listening: answer now</span>',
    thinking: '… <span class="en">Understanding</span>',
    waiting: '⌨ आवाज़ नहीं पहचानी जा सकी, बटन दबाएँ या नीचे टाइप करें <span class="en">Voice unavailable: tap an answer or type it</span>',
  }[rb.phase] || '';
  const buttons = (rb.buttons || []).map((b) => (typeof b === 'string'
    ? ANSWER_BUTTONS[b]
    : `<button class="btn choice" data-choice="${esc(b.choice)}">${esc(b.choice)}</button>`)).join('');
  wrap.innerHTML = `
    <div class="card readback" style="margin-bottom:14px">
      <div class="rb-progress">${rb.items.map((d) => `<span class="${d.id === rb.current ? 'now' : d.status === 'approved' ? 'done' : d.status === 'removed' ? 'removed' : d.status === 'pending' ? 'pending' : ''}"></span>`).join('')}</div>
      <div class="rb-state ${rb.phase}"><span class="pulse"></span>${phase}</div>
      <div class="rb-say">${esc(rb.prompt)}</div>
      <div><small>सुना · Heard</small><div class="rb-heard" id="rb-heard">${esc(rb.heard)}</div></div>
      <div class="answer-row">${buttons}</div>
    </div>`;
  wrap.querySelector('.answer-row').addEventListener('click', (e) => {
    const a = e.target.closest('[data-ans]')?.dataset.ans;
    const c = e.target.closest('[data-choice]')?.dataset.choice;
    if (a) rb.onButton?.({ source: 'button', value: a });
    if (c) rb.onButton?.({ source: 'button', value: { choice: c } });
  });
}

/** Say a prompt, then wait for a spoken answer, a typed answer, or a button. */
async function ask(prompt, buttons) {
  const rb = state.rb;
  if (!rb || rb.abort) throw ABORT;
  Object.assign(rb, { prompt, buttons, heard: '', phase: 'speaking' });
  renderReadback();
  let resolveButton;
  const buttonP = new Promise((r) => { resolveButton = r; });
  // A tap or typed answer while the app is still talking interrupts it (barge-in).
  rb.onButton = (v) => { mouth.cancel(); resolveButton(v); };
  const early = await Promise.race([mouth.speak(prompt).then(() => null), buttonP]);
  if (rb.abort || early === '__abort') throw ABORT;
  if (early) return finishAsk(rb, early);
  rb.phase = 'listening';
  renderReadback();
  const voiceP = ear && !ear.blocked
    ? ear.listenOnce({ maxMs: 8000, onInterim: (t) => { rb.heard = t; const h = $('#rb-heard'); if (h) h.textContent = t; } })
      .then((r) => ({ source: 'voice', text: r?.text || '', error: r?.error }))
    : new Promise(() => {}); // no speech recognition: wait for a button or typing
  if (!ear || ear.blocked) { rb.phase = 'waiting'; renderReadback(); }
  let r = await Promise.race([buttonP, voiceP]);
  if (r?.source === 'voice' && r.error) {
    // Recognition failed (no mic, offline): don't treat it as silence, wait for a tap or typed answer.
    rb.phase = 'waiting';
    renderReadback();
    r = await buttonP;
  }
  if (r === '__abort' || rb.abort) { rb.onButton = null; ear?.stopOnce(); throw ABORT; }
  if (r.source !== 'voice') ear?.stopOnce();
  return finishAsk(rb, r);
}

function finishAsk(rb, r) {
  rb.onButton = null;
  rb.heard = r.text ?? (typeof r.value === 'string' ? { yes: 'हाँ', no: 'नहीं', remove: 'हटाओ', skip: 'बाद में' }[r.value] : r.value?.choice) ?? '';
  rb.phase = 'thinking';
  renderReadback();
  return r;
}

const intentOf = (r) => (r.source === 'button' && typeof r.value === 'string' ? { intent: r.value } : H.classifyAnswer(r.text || ''));

async function runReadback() {
  const s = state.sabha;
  if (state.rb?.active) return;
  const items = s.decisions.filter((d) => d.status === 'draft' || d.status === 'pending');
  if (!items.length) return say('अभी सुनाने के लिए कोई नया फ़ैसला नहीं है।');
  if (state.live.pending.length) { clearTimeout(state.live.extractTimer); await flushExtraction(); }
  const wasListening = Boolean(ear?.isListening());
  if (ear) await ear.stopAmbient();
  s.status = 'readback';
  state.rb = { active: true, items, current: null, prompt: '', heard: '', phase: 'speaking', buttons: [], abort: false };
  renderRec();
  updateLiveChips();
  updateDockHint();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  try {
    await mouth.speak(`${H.hindiNumber(items.length)} फ़ैसले सुनाए जाएँगे। हर फ़ैसले के बाद हाँ या नहीं बोलिए।`);
    for (const d of items) {
      state.rb.current = d.id;
      renderDecisions();
      await resolveNames(d);
      await confirmDecision(d);
      renderDecisions();
      save();
    }
    const totals = H.totalsText(s.decisions);
    Object.assign(state.rb, { prompt: `सब फ़ैसले सुना दिए। ${totals}`, phase: 'speaking', buttons: [] });
    renderReadback();
    await mouth.speak(`सब फ़ैसले सुना दिए। ${totals} सभा खत्म करने के लिए माइक दबाकर बोलिए: सभा समाप्त।`);
  } catch (err) {
    if (err !== ABORT) console.error(err);
    toast('सुनाना रोका गया · Read-back stopped');
  }
  state.rb = null;
  if (s.status === 'readback') s.status = 'live';
  save();
  renderReadback();
  renderDecisions();
  if (state.screen === 'live' && wasListening && !s.demo) startListening();
  renderRec();
  updateLiveChips();
  updateDockHint();
}

/** For each name the app is not sure of: "राम प्यारे या राम प्रसाद?" */
async function resolveNames(d) {
  for (const nm of d.names || []) {
    if (nm.status === 'exact' || nm.status === 'confirmed') continue;
    const opts = (nm.alternatives || []).slice(0, 2);
    if (!opts.length) {
      const r = await ask(`नाम “${nm.name}” गाँव के रजिस्टर में नहीं है। क्या यही नाम सही है? हाँ या नहीं बोलिए।`, ['yes', 'no']);
      const it = intentOf(r).intent;
      if (it === 'yes') { nm.status = 'confirmed'; continue; }
      const r2 = await ask('सही नाम बोलिए।', ['skip']);
      if (r2.text) Object.assign(nm, H.matchOneName(r2.text, state.register), { status: 'confirmed' });
      continue;
    }
    const question = opts.length === 2 ? `नाम साफ़ नहीं सुना। ${opts[0]}, या ${opts[1]}?` : `नाम साफ़ नहीं सुना। क्या नाम ${opts[0]} है?`;
    for (let tries = 0; tries < 2; tries++) {
      const r = await ask(tries ? `फिर से बोलिए: ${opts.join(' या ')}?` : question, [...opts.map((o) => ({ choice: o })), 'skip']);
      let pick = null;
      if (r.source === 'button') pick = r.value?.choice ?? null;
      else if (opts.length === 1 && intentOf(r).intent === 'yes') pick = opts[0];
      else pick = H.resolveChoice(r.text || '', opts);
      if (r.source === 'button' && r.value === 'skip') break;
      if (pick) {
        const person = state.register.find((p) => p.name === pick);
        Object.assign(nm, { name: pick, personId: person?.id ?? null, status: 'confirmed' });
        renderDecisions();
        await mouth.speak(`${pick}, ठीक है।`);
        break;
      }
    }
  }
}

async function confirmDecision(d) {
  const register = state.register;
  let prompt = H.readbackText(d, d.number);
  let unclear = 0;
  for (let turn = 0; turn < 8; turn++) {
    const r = await ask(prompt, ['yes', 'no', 'remove', 'skip']);
    const ans = intentOf(r);
    switch (ans.intent) {
      case 'yes':
        d.status = 'approved';
        d.approval = { heard: r.text || 'हाँ', how: r.source, at: new Date().toISOString() };
        renderDecisions();
        await mouth.speak('ठीक है, मंज़ूर।');
        return;
      case 'remove': {
        const r2 = await ask('यह फ़ैसला हटा दूँ?', ['yes', 'no']);
        if (intentOf(r2).intent === 'yes') {
          d.status = 'removed';
          d.approval = { heard: r.text || 'हटाओ', how: r.source, at: new Date().toISOString() };
          renderDecisions();
          await mouth.speak('हटा दिया।');
          return;
        }
        prompt = `ठीक है, नहीं हटाया। ${H.readbackText(d, d.number)}`;
        continue;
      }
      case 'correction': {
        const change = H.applyCorrection(d, ans.correction, register);
        d.corrections.push({ heard: r.text, change, at: new Date().toISOString() });
        renderDecisions();
        prompt = `सुधार किया। ${H.describeDecision(d)} क्या अब सही है? हाँ या नहीं बोलिए।`;
        continue;
      }
      case 'no': {
        const r2 = await ask('क्या ग़लत है? सही बात बोलिए।', ['skip']);
        if ((r2.source === 'button' && r2.value === 'skip') || (r2.text && H.classifyAnswer(r2.text).intent === 'skip')) {
          d.status = 'pending';
          renderDecisions();
          await mouth.speak('ठीक है, इसे बाद के लिए रखा।');
          return;
        }
        if (!r2.text) { prompt = H.readbackText(d, d.number); unclear++; if (unclear >= 2) break; continue; }
        const a2 = H.classifyAnswer(r2.text);
        if (a2.intent === 'remove') { d.status = 'removed'; renderDecisions(); await mouth.speak('हटा दिया।'); return; }
        const corr = a2.intent === 'correction' ? a2.correction : { wrong: null, right: r2.text };
        const change = H.applyCorrection(d, corr, register);
        d.corrections.push({ heard: r2.text, change, at: new Date().toISOString() });
        renderDecisions();
        prompt = `सुधार किया। ${H.describeDecision(d)} क्या अब सही है? हाँ या नहीं बोलिए।`;
        continue;
      }
      case 'conflict':
        prompt = 'कुछ लोग हाँ, कुछ नहीं कह रहे हैं। सरपंच जी, फ़ैसला बोलिए: हाँ या नहीं?';
        continue;
      case 'skip':
        d.status = 'pending';
        renderDecisions();
        await mouth.speak('ठीक है, इसे बाद के लिए रखा।');
        return;
      default:
        unclear++;
        if (unclear >= 2) break;
        prompt = r.text ? 'समझ नहीं आया। हाँ या नहीं बोलिए।' : 'जवाब नहीं सुना। फिर से बोलिए: हाँ या नहीं?';
        continue;
    }
    break;
  }
  d.status = 'pending';
  renderDecisions();
  await mouth.speak('कोई साफ़ जवाब नहीं मिला। इसे बाद के लिए रखा।');
}

async function closeSabha() {
  const s = state.sabha;
  if (state.rb?.active) return toast('पहले फ़ैसले पूरे होने दें · Finish the read-back first');
  if (state.live.demo) { state.live.demo.cancelled = true; state.live.demo = null; mouth.cancel(); }
  if (ear) await ear.stopAmbient();
  recorders.get(s.id)?.forEach((r) => r.stop());
  s.decisions.forEach((d) => { if (d.status === 'draft') d.status = 'pending'; });
  s.status = 'closed';
  s.endedAt = new Date().toISOString();
  await save(true);
  renderRec();
  updateLiveChips();
  await say(`सभा समाप्त। ${H.totalsText(s.decisions)}`);
  if (state.screen === 'live' && state.sabha === s) location.hash = `#/minutes/${s.id}`;
}

// ---------------------------------------------------------------- minutes

function renderMinutes() {
  state.screen = 'minutes';
  const s = state.sabha;
  const v = state.village;
  const ds = s.decisions;
  const speakers = [...new Set(s.segments.map((x) => x.speaker).filter(Boolean))];
  const time = (iso) => (iso ? new Date(iso).toLocaleTimeString('hi-IN', { hour: 'numeric', minute: '2-digit' }) : '—');
  const statusHi = { approved: 'मंज़ूर', removed: 'हटाया', pending: 'बाकी', draft: 'बाकी' };
  view.innerHTML = `
    <section>
      ${s.status !== 'closed' ? `<div class="banner">यह सभा अभी चल रही है। <a href="#/live/${s.id}">सभा पर लौटें · Back to the meeting</a></div>` : ''}
      <div class="doc" id="doc">
        <div class="doc-head">
          <div class="gov">${esc(v.state)} · ज़िला ${esc(v.district)} · विकास खंड ${esc(v.block)}</div>
          <h2>ग्राम पंचायत ${esc(v.panchayat)}</h2>
          <h3>ग्राम सभा की कार्यवाही <small>Minutes of the gram sabha</small></h3>
        </div>
        <div class="doc-meta">
          <div><b>दिनांक:</b> ${esc(H.formatDateHi(s.startedAt || s.createdAt))}</div>
          <div><b>समय:</b> ${time(s.startedAt)} – ${time(s.endedAt)}</div>
          <div><b>बोलने वाले:</b> ${speakers.length ? esc(speakers.join(', ')) : '—'}</div>
          <div><b>दर्ज वाक्य:</b> ${s.segments.length}</div>
          <div><b>फ़ैसले:</b> ${esc(H.totalsText(ds))}</div>
          ${s.demo ? '<div><b>प्रकार:</b> डेमो सभा</div>' : ''}
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>क्र.</th><th>प्रस्ताव <small>Resolution</small></th><th>योजना</th><th>प्रस्तावक</th><th>स्थिति</th></tr></thead>
          <tbody>${ds.length ? ds.map((d, i) => `<tr>
            <td class="num">${i + 1}</td>
            <td>${esc(H.describeDecision(d))}
              ${d.approval?.heard && d.status !== 'pending' ? `<span class="quote">सभा ने कहा: “${esc(d.approval.heard)}”</span>` : ''}
              ${d.corrections?.length ? `<span class="quote">सुधार: ${esc(d.corrections.map((c) => c.change).filter(Boolean).join('; '))}</span>` : ''}
              <span class="quote">मूल वाक्य: “${esc(d.quote)}” <button class="linkbtn no-print" data-evidence="${d.id}">▶ सुनें</button></span></td>
            <td>${esc((H.SCHEMES[d.scheme] || H.SCHEMES.other).hi)}</td>
            <td>${esc(d.proposer || '—')}</td>
            <td><span class="st ${d.status}">${statusHi[d.status] || d.status}</span></td></tr>`).join('') : '<tr><td colspan="5" class="empty">कोई फ़ैसला दर्ज नहीं हुआ।</td></tr>'}
          </tbody></table></div>
        <p class="attest">ऊपर के फ़ैसले सभा में ज़ोर से पढ़कर सुनाए गए। “मंज़ूर” फ़ैसलों पर सभा ने आवाज़ से “हाँ” कहा, और हर फ़ैसले के साथ उसका मूल वाक्य दर्ज है।</p>
        <p class="note">सचिव के हस्ताक्षर ____________ &nbsp;&nbsp; सरपंच के हस्ताक्षर ____________</p>
      </div>
      <div class="doc-actions">
        <button class="btn primary" data-act="share">📞 गाँव को भेजो <small>Call households</small></button>
        <button class="btn" data-act="listen">🔊 सारांश सुनें <small>Hear summary</small></button>
        <button class="btn" data-act="print">🖨 प्रिंट / PDF</button>
        <a class="btn" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(H.summaryText(s, v))}">💬 WhatsApp</a>
        <a class="btn ghost" href="#/phone">☎ फ़ोन लाइन</a>
      </div>
      <div class="calls-section">
        <h2 class="section">घरों को कॉल <small>Household calls · simulated</small></h2>
        <div class="calls" id="calls"></div>
      </div>
    </section>`;
  view.querySelector('.doc-actions').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'share') shareToVillage();
    if (act === 'listen') say(H.summaryText(s, v));
    if (act === 'print') window.print();
  });
  mountDock({
    chips: [{ id: 'share', label: '📞 गाँव को भेजो <small>Send to village</small>', primary: true }],
    onText: onCommand,
    onChip: (id) => id === 'share' && shareToVillage(),
    onType: (t) => onCommand(t),
    placeholder: 'गाँव को भेजो',
  });
  updateDockHint();
  renderCalls();
}

function renderCalls() {
  const el = $('#calls');
  if (!el) return;
  const calls = state.sabha.calls || [];
  const meta = {
    queued: ['⏳', 'कतार में'], calling: ['📞', 'कॉल हो रही है…'], heard: ['✅', 'सारांश सुना'], noanswer: ['🔁', 'नहीं उठाया, शाम 6 बजे फिर'],
  };
  el.innerHTML = calls.length
    ? calls.map((c) => `<div class="call ${c.status}"><span class="st-ico">${meta[c.status][0]}</span><div><b>${esc(c.head)}</b><small>${esc(c.phone)} · ${meta[c.status][1]}</small></div></div>`).join('')
    : '<div class="empty" style="grid-column:1/-1">अभी कोई कॉल नहीं। माइक दबाकर बोलें “गाँव को भेजो”।</div>';
}

async function shareToVillage() {
  const s = state.sabha;
  if (state.live.sharing) return;
  const hh = state.village.households;
  if (!s.decisions.some((d) => d.status === 'approved')) return say('अभी कोई फ़ैसला मंज़ूर नहीं हुआ है, भेजने के लिए कुछ नहीं है।');
  state.live.sharing = true;
  s.calls = hh.map((h) => ({ ...h, status: 'queued' }));
  renderCalls();
  $('#calls')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const spoken = say(`${H.hindiNumber(hh.length)} घरों को फ़ोन पर सारांश भेजा जा रहा है।`);
  for (let i = 0; i < s.calls.length; i++) {
    if (state.screen !== 'minutes') break;
    s.calls[i].status = 'calling';
    renderCalls();
    await sleep(300 + Math.random() * 350);
    s.calls[i].status = i % 5 === 3 ? 'noanswer' : 'heard';
    s.calls[i].at = new Date().toISOString();
    renderCalls();
  }
  await spoken;
  state.live.sharing = false;
  save(true);
  const heard = s.calls.filter((c) => c.status === 'heard').length;
  toast(`${heard}/${hh.length} घरों ने सुना · ${hh.length - heard} को फिर कॉल होगी`);
}

// ---------------------------------------------------------------- villager phone line

async function renderPhone() {
  state.screen = 'phone';
  let sabha = null;
  try { sabha = await api('/api/sabhas/latest'); } catch { /* none yet */ }
  state.phone = { sabha, phase: 'ringing', convo: [], ended: false, startedAt: 0, status: '' };
  drawPhone();
}

function drawPhone() {
  const p = state.phone;
  if (!p || state.screen !== 'phone') return;
  const date = p.sabha ? H.formatDateHi(p.sabha.startedAt || p.sabha.createdAt) : null;
  const side = `
    <div class="card phone-side">
      ${p.sabha
        ? `<span class="badge">आख़िरी सभा · ${esc(date)} · ${p.sabha.decisions.filter((d) => d.status === 'approved').length} मंज़ूर</span>`
        : '<div class="banner">अभी कोई सभा दर्ज नहीं। पहले “डेमो सभा” चलाइए। <span class="en">Run the demo first.</span></div>'}
      <h3>बोलकर पूछें <small>Try asking</small></h3>
      <ul class="try">
        <li>“मैं कमला देवी बोल रही हूँ, मेरे आवास का क्या हुआ?”</li>
        <li>“मेरा नाम मोहन लाल है, मेरे नाम पर क्या फ़ैसला हुआ?”</li>
        <li>“पेंशन के बारे में बताओ”</li>
        <li>“सुनाओ”</li>
      </ul>
    </div>`;
  let screen;
  if (p.phase === 'ringing') {
    screen = `
      <div class="ph-top">सभा साक्षी हेल्पलाइन · Helpline</div>
      <div class="caller"><div class="avatar">स</div><b>सभा साक्षी</b><small>ग्राम पंचायत ${esc(state.village.panchayat)}</small></div>
      <p class="status">कॉल उठाने के लिए हरा बटन दबाएँ<br>Tap green to answer</p>
      <div class="ring-actions"><button class="round red" data-act="hang" aria-label="Decline">📴</button><button class="round green ringing" data-act="answer" aria-label="Answer">📞</button></div>`;
  } else if (p.phase === 'ended') {
    screen = `
      <div class="ph-top">सभा साक्षी हेल्पलाइन</div>
      <div class="caller"><div class="avatar">स</div><b>कॉल खत्म</b><small>${mmss((Date.now() - p.startedAt) / 1000)} · Call ended</small></div>
      <div class="convo">${p.convo.map((b) => `<div class="bubble ${b.who}">${esc(b.text)}</div>`).join('')}</div>
      <div class="ring-actions"><button class="round green" data-act="again" aria-label="Call again">📞</button></div>`;
  } else {
    screen = `
      <div class="ph-top">सभा साक्षी हेल्पलाइन · <span id="ph-timer">00:00</span></div>
      <div class="convo" id="convo">${p.convo.map((b) => `<div class="bubble ${b.who}">${esc(b.text)}</div>`).join('')}</div>
      <p class="status" id="ph-status">${esc(p.status)}</p>
      <div class="incall-bar">
        <button class="round red" data-act="hang" aria-label="Hang up">📴</button>
        <button class="mic" data-act="listen" aria-label="Speak now">🎙</button>
      </div>
      <details class="typebox"><summary>⌨ टाइप करें · Type instead</summary>
        <form id="ph-form"><input id="ph-in" placeholder="मेरे आवास का क्या हुआ?" autocomplete="off" lang="hi"><button class="btn primary">भेजें</button></form></details>`;
  }
  view.innerHTML = `<section class="phone-wrap"><div class="phone">${screen}</div>${side}</section>`;
  const convo = $('#convo');
  if (convo) convo.scrollTop = convo.scrollHeight;
  view.querySelector('.phone').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'answer') phoneCall();
    if (act === 'hang') phoneHang();
    if (act === 'again') { state.phone = { ...p, phase: 'ringing', convo: [], ended: false }; drawPhone(); }
    if (act === 'listen') { mouth.cancel(); p.listenNow?.(); }
  });
  $('#ph-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#ph-in').value.trim();
    $('#ph-in').value = '';
    if (!v) return;
    if (p.onTyped) p.onTyped(v);
    else { p.queued = v; mouth.cancel(); } // typed while the app was talking: interrupt and answer next
  });
}

function phoneStatus(text) {
  const p = state.phone;
  if (!p) return;
  p.status = text;
  const el = $('#ph-status');
  if (el) el.textContent = text;
}

function phoneBubble(who, text) {
  const p = state.phone;
  p.convo.push({ who, text });
  const el = $('#convo');
  if (el) { el.insertAdjacentHTML('beforeend', `<div class="bubble ${who}">${esc(text)}</div>`); el.scrollTop = el.scrollHeight; }
}

async function phoneSay(text) {
  const p = state.phone;
  if (!p || p.ended) return;
  phoneBubble('app', text);
  phoneStatus('🔊 बोल रहा है…');
  await mouth.speak(text);
}

/** Wait for the caller: speech (auto-listen like a real call), typing, or the mic button. */
function phoneListen() {
  const p = state.phone;
  if (!p || p.ended) return Promise.resolve(null);
  if (p.queued) { const q = p.queued; p.queued = null; return Promise.resolve(q); }
  phoneStatus(ear ? '🎙 सुन रहा है… बोलिए' : '⌨ नीचे टाइप करें');
  return new Promise((resolve) => {
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      p.onTyped = null;
      p.listenNow = null;
      ear?.stopOnce();
      resolve(text);
    };
    p.onTyped = (t) => finish(t);
    p.listenNow = () => {};
    if (ear && !ear.blocked) {
      ear.listenOnce({ maxMs: 9000, onInterim: (t) => phoneStatus(`🎙 ${t}`) }).then((r) => {
        if (r?.error) phoneStatus('⌨ आवाज़ नहीं पहचानी जा सकी, नीचे टाइप करें');
        else finish(r?.text || '');
      });
    } else phoneStatus('⌨ नीचे टाइप करें · Type your question below');
  });
}

async function phoneCall() {
  const p = state.phone;
  p.phase = 'incall';
  p.startedAt = Date.now();
  drawPhone();
  const timer = setInterval(() => {
    const el = $('#ph-timer');
    if (!el || p.ended) return clearInterval(timer);
    el.textContent = mmss((Date.now() - p.startedAt) / 1000);
  }, 1000);
  if (!p.sabha) {
    await phoneSay('नमस्ते। अभी तक कोई सभा दर्ज नहीं हुई है। कृपया बाद में कॉल करें।');
    return phoneHang();
  }
  const date = H.formatDateHi(p.sabha.startedAt || p.sabha.createdAt);
  await phoneSay(`नमस्ते, सभा साक्षी में आपका स्वागत है। ${state.village.panchayat} ग्राम सभा, ${date}, के फ़ैसले सुनने के लिए “सुनाओ” बोलिए। अपने बारे में पूछने के लिए अपना नाम बोलकर पूछिए।`);
  let silent = 0;
  while (!p.ended) {
    const q = await phoneListen();
    if (p.ended || state.phone !== p) return;
    if (!q) {
      silent++;
      if (silent >= 2) { await phoneSay('कोई आवाज़ नहीं आई। धन्यवाद, नमस्ते।'); return phoneHang(); }
      await phoneSay('आवाज़ नहीं आई। अपना नाम और सवाल बोलिए।');
      continue;
    }
    silent = 0;
    phoneBubble('me', q);
    const norm = H.normalize(q);
    if (/(धन्यवाद|बस|बंद करो|thank|bye)/.test(norm) && norm.split(' ').length <= 3) {
      await phoneSay('धन्यवाद, नमस्ते।');
      return phoneHang();
    }
    await phoneSay(H.answerQuestion(q, p.sabha, state.register, state.village));
    if (p.ended) return;
    await phoneSay('और कुछ पूछना है? बोलिए, या कॉल काटिए।');
  }
}

function phoneHang() {
  const p = state.phone;
  if (!p) return;
  p.ended = true;
  mouth.cancel();
  ear?.stopOnce();
  p.onTyped?.(null);
  if (p.phase === 'ringing') { p.phase = 'ended'; p.startedAt = Date.now(); }
  p.phase = 'ended';
  drawPhone();
}

// ---------------------------------------------------------------- start

async function init() {
  try {
    const cfg = await api('/api/config');
    state.village = cfg.village;
    state.register = cfg.village.register;
    state.ai = cfg.ai;
    state.stt = cfg.stt || state.stt;
  } catch {
    view.innerHTML = '<div class="card">सर्वर से जुड़ नहीं पाए। <span class="en">Could not reach the Sabha Saakshi server.</span></div>';
    return;
  }
  const browserEar = speechSupport.stt ? new Ear('hi-IN') : null;
  if (state.stt.engine === 'wispr' && WisprEar.supported()) {
    ear = new WisprEar({
      wsUrl: state.stt.wsUrl,
      language: state.stt.language,
      transport: state.stt.transport,
      dictionary: H.dictionaryWords(state.register, state.village.panchayat),
      fallback: browserEar,
      onNotice: (msg, bad) => {
        addBanner('wispr', `🎙 ${esc(msg)}`, bad ? 'bad' : 'warn');
        toast(bad ? 'Wispr Flow बंद, ब्राउज़र की पहचान चालू' : 'Wispr Flow: REST से भेजा जा रहा है');
        const b = $('#stt-badge');
        if (b) b.innerHTML = sttBadge();
      },
    });
  } else {
    ear = browserEar;
  }
  if (ear) ear.onError = handleSpeechError;
  view.addEventListener('click', onEvidenceClick);
  window.addEventListener('offline', () => addBanner('net', '📶 नेट चला गया। सब कुछ इसी फ़ोन में सुरक्षित है, नेट आने पर भेज दिया जाएगा। <span class="en">Offline: saved on this device, will sync when back online.</span>', 'warn'));
  window.addEventListener('online', () => { clearBanner('net'); save(true); });
  route();
}

init();
