// Sabha Saakshi: Hindi language helpers shared by the browser and the server.
// Pure functions only (no DOM, no network), so the same rules run in both places
// and the whole voice flow works without any API key.

// ---------- normalisation & fuzzy matching ----------

/** Lower-case, drop nukta, fold chandrabindu, strip punctuation, collapse spaces. */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/़/g, '').normalize('NFC')
    .replace(/ँ/g, 'ं')
    .toLowerCase()
    .replace(/[।॥,.!?;:"'“”‘’()[\]{}\-–—…|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const isDeva = (s) => /[ऀ-ॿ]/.test(s);

/** A loose "sounds-like" key: folds long/short vowels and letters dialects swap. */
export function phoneticKey(text) {
  const t = normalize(text).replace(/\s+/g, '');
  if (isDeva(t)) {
    return t
      .replace(/ी/g, 'ि').replace(/ू/g, 'ु').replace(/ै/g, 'े').replace(/ौ/g, 'ो').replace(/ॉ/g, 'ा')
      .replace(/[शष]/g, 'स').replace(/[णङञ]/g, 'न').replace(/व/g, 'ब').replace(/ं/g, 'न')
      .replace(/्/g, '');
  }
  return t.replace(/[^a-z]/g, '')
    .replace(/aa/g, 'a').replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/sh/g, 's')
    .replace(/ph/g, 'f').replace(/w/g, 'v').replace(/z/g, 'j').replace(/q/g, 'k');
}

function levenshtein(a, b) {
  const s = Array.from(a), t = Array.from(b);
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length];
}

/** 0..1 similarity of two names or phrases, compared by sound. */
export function similarity(a, b) {
  const ka = phoneticKey(a), kb = phoneticKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  return 1 - levenshtein(ka, kb) / Math.max(Array.from(ka).length, Array.from(kb).length);
}

function scoreAgainstRegister(heard, register) {
  const deva = isDeva(heard);
  return register
    .map((p) => ({ person: p, score: similarity(heard, deva ? p.name : (p.roman || p.name)) }))
    .sort((x, y) => y.score - x.score);
}

// Words that can never be part of a person's name.
const STOP = new Set(`का के की को और में से है हैं ने नाम सूची आवास पेंशन जोड जोडो जोडा जोड़ो हटाओ हटा
  दो कर करो करें मंजूर पास भी तो यह ये वो उनका उनकी उनके उनको हमार हमारा हमारी मेरा मेरी मेरे सब सभी
  प्रस्ताव कि जी लिए वाले वाली एक साल काम सडक गांव गाँव वार्ड क्या हुआ था थी तक पर बोल रहा रही हूं मैं
  ka ke ki ko aur me mein se hai naam list awas pension jodo hatao do kar karo bhi to sab ji kya`
  .split(/\s+/).filter(Boolean).map(normalize));

/**
 * Find register names spoken in `text`.
 * Returns [{heard, name, personId, status: 'exact'|'close', score, alternatives}] in spoken order.
 */
export function findNames(text, register, { minScore = 0.78, exclude = [] } = {}) {
  const toks = normalize(text).split(' ').filter(Boolean);
  const cands = [];
  for (let i = 0; i < toks.length; i++) {
    for (let n = 1; n <= 3 && i + n <= toks.length; n++) {
      if (STOP.has(toks[i]) || STOP.has(toks[i + n - 1])) continue;
      const heard = toks.slice(i, i + n).join(' ');
      const scored = scoreAgainstRegister(heard, register);
      if (scored[0] && scored[0].score >= minScore) cands.push({ i, n, heard, scored });
    }
  }
  cands.sort((a, b) => b.scored[0].score - a.scored[0].score || b.n - a.n);
  const used = new Set();
  const out = [];
  for (const c of cands) {
    const best = c.scored[0];
    const span = Array.from({ length: c.n }, (_, k) => c.i + k);
    if (span.some((k) => used.has(k))) continue;
    if (out.some((o) => o.personId === best.person.id)) continue;
    if (exclude.some((e) => e && similarity(e, best.person.name) > 0.9)) continue;
    span.forEach((k) => used.add(k));
    const exact = best.score >= 0.97;
    out.push({
      heard: c.heard,
      name: best.person.name,
      personId: best.person.id,
      status: exact ? 'exact' : 'close',
      score: Math.round(best.score * 100) / 100,
      alternatives: exact ? [] : c.scored.filter((s) => s.score >= 0.5).slice(0, 2).map((s) => s.person.name),
      pos: c.i,
    });
  }
  return out.sort((a, b) => a.pos - b.pos).map(({ pos, ...rest }) => rest);
}

/** Match a single spoken name (e.g. a correction) to the register, or keep it as heard. */
export function matchOneName(heard, register) {
  const found = findNames(heard, register, { minScore: 0.72 });
  if (found.length) return found[0];
  const scored = scoreAgainstRegister(heard, register);
  return {
    heard, name: titleCase(heard.trim()), personId: null, status: 'unknown', score: 0,
    alternatives: scored.filter((s) => s.score >= 0.5).slice(0, 2).map((s) => s.person.name),
  };
}

function titleCase(s) {
  return isDeva(s) ? s : s.replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Words the speech engine should expect: every name in the village register plus scheme and
 * command words. Sent to Wispr Flow as dictionary context so names are heard right the first time.
 */
export function dictionaryWords(register, panchayat = '') {
  const terms = ['प्रधानमंत्री आवास', 'आवास सूची', 'मनरेगा', 'जॉब कार्ड', 'पेंशन', 'वृद्धा पेंशन', 'विधवा पेंशन',
    'खड़ंजा', 'हैंडपंप', 'ग्राम सभा', 'ग्राम पंचायत', 'सरपंच', 'प्रस्ताव', 'मंज़ूर', 'फ़ैसले सुनाओ', 'सभा शुरू',
    'सभा समाप्त', 'गाँव को भेजो', 'PMAY', 'MGNREGA'];
  return [...new Set([...register.map((p) => p.name), ...(panchayat ? [panchayat] : []), ...terms])];
}

// ---------- speakers ----------

const INTRO_RE = /(?:मैं|मै|main|mai)\s+(.{2,40}?)\s+(?:बोल|bol)\s*(?:रहा|रही|रहे|raha|rahi|rahe)(?:\s*(?:हूं|हु|हूँ|hu|hoon|hun))?/;
const MYNAME_RE = /(?:मेरा|mera)\s+नाम\s+(.{2,40}?)(?:\s+(?:है|hai)|$)/;

/** "मैं कमला देवी बोल रही हूँ" / "मेरा नाम ... है" → the spoken name, matched to the register if close. */
export function detectSpeaker(text, register = []) {
  const t = normalize(text);
  const m = t.match(INTRO_RE) || t.match(MYNAME_RE);
  if (!m) return null;
  const raw = m[1].replace(/\s*(सरपंच|प्रधान|सचिव|जी)$/u, '').trim();
  const hit = register.length ? findNames(raw, register, { minScore: 0.8 })[0] : null;
  return hit ? hit.name : raw;
}

// ---------- decision extraction (rule engine, no API key needed) ----------

export const SCHEMES = {
  'PMAY-G': { hi: 'प्रधानमंत्री आवास', list: 'प्रधानमंत्री आवास सूची', icon: '🏠' },
  MGNREGA: { hi: 'मनरेगा', list: 'मनरेगा जॉब कार्ड सूची', icon: '⛏️' },
  pension: { hi: 'पेंशन', list: 'पेंशन सूची', icon: '🧓' },
  other: { hi: 'अन्य', list: 'सूची', icon: '📋' },
};

const RX = {
  name: /(नाम|naam|name)/,
  add: /(जोड|शामिल|डाल|add|jod|shamil)/,
  remove: /(हटा|काट|निकाल|remove|hata|nikal)/,
  approve: /(मंजूर|मंजुर|(?<!के )पास|पारित|स्वीकृत|स्वीकार|approve|manzoor|manjoor|sanction|(?<!ke )pass)/,
  work: /(सडक|नाली|तालाब|कुआं|कुंआ|हैंडपंप|हैण्डपंप|खडंजा|पुलिया|भवन|मरम्मत|निर्माण|काम|कार्य|handpump|road|repair|work|nali|kaam)/,
  pension: /(पेंशन|पेन्शन|pension|वृद्धा|विधवा|दिव्यांग)/,
  mgnrega: /(मनरेगा|नरेगा|mgnrega|nrega|रोजगार|जॉब कार्ड|job card)/,
  pmay: /(आवास|awas|aawas|pmay|मकान|घर)/,
  ours: /(हमार|हमारा|हमारी|मेरा|मेरी|hamara|mera)\s+प्रस्ताव/,
};

function detectScheme(t) {
  if (RX.pension.test(t)) return 'pension';
  if (RX.mgnrega.test(t)) return 'MGNREGA';
  if (RX.pmay.test(t)) return 'PMAY-G';
  return 'other';
}

/** Split into sentences (if STT gave punctuation), keeping each sentence's own end mark. */
function decisionSentences(text) {
  const parts = (String(text).match(/[^।.!?\n]+[।.!?]*/g) || []).map((s) => s.trim()).filter((s) => normalize(s));
  return parts.length ? parts : [String(text)];
}

function cleanTitle(sentence) {
  let s = sentence.normalize('NFC');
  s = s.replace(/(?:मैं|मै)\s+.{2,40}?\s+बोल\s*(?:रहा|रही|रहे)(?:\s*हूँ|\s*हूं)?[,।]?\s*/u, '');
  s = s.replace(/^.*?प्रस्ताव\s+(?:है\s+)?(?:कि\s+)?/u, '');
  s = s.replace(/\s*(?:को\s+)?(?:भी\s+)?(?:मंज़ूर|मंजूर|पास|पारित|स्वीकृत|approve|manzoor|pass)\s*(?:कर\s*(?:दो|दें|दिया|दीजिए)|करो|करें|किया|हुआ|है|kar do|karo)?/giu, ' ');
  s = s.replace(/\s+,/g, ',').replace(/[\s,।.]+$/u, '').replace(/\s+/g, ' ').trim();
  return s.length > 90 ? s.slice(0, 88) + '…' : s;
}

function findProposer(t, register, speaker) {
  if (RX.ours.test(t)) return { name: speaker || '', names: [] };
  const toks = t.split(' ');
  const idx = toks.findIndex((w) => w.startsWith('प्रस्ताव') || w === 'prastav');
  if (idx >= 0) {
    const around = toks.slice(Math.max(0, idx - 4), idx + 5).join(' ');
    const hit = findNames(around, register, { minScore: 0.8 })[0];
    if (hit) return { name: hit.name, names: [hit.name] };
  }
  return { name: speaker || '', names: [] };
}

function unknownNamesBefore(t) {
  // "सलमा बानो का नाम जोड़ो" when the name is not in the register: take the words just before "का नाम".
  const toks = t.split(' ');
  const idx = toks.findIndex((w, i) => (w === 'का' || w === 'के' || w === 'की' || w === 'ka' || w === 'ke') && /^(नाम|naam)$/.test(toks[i + 1] || ''));
  if (idx <= 0) return [];
  const words = [];
  for (let i = idx - 1; i >= 0 && words.length < 5; i--) {
    if (STOP.has(toks[i]) && !/^(और|aur)$/.test(toks[i])) break;
    words.unshift(toks[i]);
  }
  return words.join(' ').split(/\s(?:और|aur)\s/).map((s) => s.trim()).filter((s) => s && s.split(' ').length <= 3);
}

// Words that carry no meaning of their own, for judging whether a sentence actually says something.
const LIGHT = new Set(`है हैं था थी थे जी भाई साहब सर अरे तो वो यह ये यही वही बस हम हमने अपन आप मैं मेरा मेरी मेरे
  हमारा हमारी हमार इस इसे इसको इसका उस उसे उसको उसका फिर भी कर करो करें करेंगे करते दो दें देते देंगे दिया
  दीजिए हो होगा होगी गया गई रहा रही रहे में को का की के से पर तक ही और कि अब अभी चलो अच्छा हां हा ठीक
  पहला दूसरा तीसरा अगला एक बात वाला वाली
  ok okay hai to ye yeh hum aap ki ka ke ko me mein se par bhi kar do`.split(/\s+/).filter(Boolean).map(normalize));

/** How many meaningful words a sentence has ("फिर इसको हम" has none, "कल तक टंकी ठीक हो जाएगी" has three). */
function contentWords(text) {
  return normalize(text).split(' ').filter((w) => w.length > 1 && !LIGHT.has(w)).length;
}

/** A decision title from spoken words: drop the speaker intro and leading "ठीक है, तो, हाँ…". */
function tidy(text) {
  let s = String(text || '').normalize('NFC');
  s = s.replace(/(?:मैं|मै)\s+.{2,40}?\s+बोल\s*(?:रहा|रही|रहे)(?:\s*हूँ|\s*हूं)?[,।]?\s*/u, '');
  let prev;
  do {
    prev = s;
    s = s.replace(/^[\s,।.!?]+/u, '')
      .replace(/^(?:ठीक\s+है|हाँ|हां|तो|अच्छा|चलो|भाई|जी|और|फिर|बस|ok|okay)(?=[\s,।.!?]|$)/iu, '');
  } while (s !== prev);
  s = s.replace(/[\s,।.!?]+$/u, '').replace(/\s+/g, ' ').trim();
  return s.length > 90 ? s.slice(0, 88) + '…' : s;
}

// ---- decisions said in plain words ----
// Real meetings rarely use list or scheme wording. People say "यही फ़ैसला हुआ कि कल तक टंकी ठीक करा देंगे",
// announce "पहला फ़ैसला यह है कि" and finish the sentence after a pause (speech engines cut it into two lines),
// or confirm the proposal just made: "इसे पक्का कर दो", "इसको फ़ैसले में डाल दो".

const DECIDE_WORD = '(?:फ़?ैसल[ाे]|निर्णय|faisl[ae]|nirnay|decision|(?:तय|tay)(?=[\\s,]+(?:हुआ|हुई|हो|किया|कर|है|रहा|hua|ho|kiya|kar|hai)))';
const GLUE = 'तो|यह|ये|यही|वही|है|हैं|हुआ|हुई|हो|गया|गई|किया|लिया|में|पर|का|के|को|डाल|डालो|डालें|दो|दें|दीजिए|कर|करो|करें|दिया|रहा|रही|सब|सबका|hua|hai|ye|yeh|to|kiya|liya|ho|gaya|mein|me|kar|karo|do|dal|dalo';
// Everything up to and including "… फ़ैसला (यह है / हुआ) कि"; group 1 is whatever was said before the marker.
const LEAD_RE = new RegExp(`^(.*?)${DECIDE_WORD}(?:[\\s,]+(?:${GLUE})(?=[\\s,।.!?]|$))*[\\s,]*(?:(?:कि|की|ki|that)(?=[\\s,।.!?]|$))?[\\s,]*`, 'iu');
// "पहला फ़ैसला यह है कि" / "मेरा फ़ैसला तो ये है कि" / "पहला फ़ैसला": the content follows in the next line.
const HEADER_END_RE = /(?:[\s,](?:कि|की|ki|that)|(?:यह|ये|yeh?)\s+(?:है|hai)|फ़?ैसल[ाे]|निर्णय|faisl[ae])$/iu;
const CONFIRM_RE = /(पक्का\s+(?:कर|हो)|फाइनल|final|pakka\s+(?:kar|ho)|लिख\s+(?:लो|लीजिए|दो|लिया)|likh\s+lo)/;
const CONFIRM_TAIL_RE = /(?:[\s,]+(?:को|भी))*[\s,]*(?:पक्का|फ़?ाइनल|final|pakka|लिख)(?:[\s,].*)?$/iu;
const NOT_DECIDED_RE = /((नहीं|नही|ना|nahi|nahin)\s+(हुआ|हुई|होगा|लिया|hua|hoga))|कोई\s+(फैसला|निर्णय)|(फैसला|निर्णय)\s+(करना|करेंगे|करें|करो|लेना|लेंगे|बाकी)/;
const QUESTION_RE = /(^|\s)(क्या|कौन|कब|कैसे|कहां|क्यों|kya|kaun|kab|kaise)(\s|$)/;
const CMD_PHRASE_RE = /(फैसले|faisle)\s+(सुनाओ|सुनाइए|सुना|sunao)|सभा\s+(शुरू|शुरु|समाप्त|खत्म)|(गांव|गाव)\s+को\s+भेज/;

const isQuestion = (sentence, t) => /\?\s*$/.test(sentence) || QUESTION_RE.test(t);

/**
 * A sentence that states a decision without list or scheme wording.
 * Returns {kind: 'full', title} | {kind: 'header'} (content comes next) | {kind: 'refer'} (the proposal just made) | null.
 */
function plainDecision(sentence) {
  const s = String(sentence || '').normalize('NFC').trim();
  const t = normalize(s).replace(INTRO_RE, ' ').trim();
  if (!t || isQuestion(s, t) || NOT_DECIDED_RE.test(t) || CMD_PHRASE_RE.test(t)) return null;
  const m = s.match(LEAD_RE);
  if (m) {
    const after = tidy(s.slice(m[0].length));
    if (contentWords(after) >= 2) return { kind: 'full', title: after };
    const before = tidy(m[1].trim().replace(/[\s,]+(?:यह|ये|यही|वही)$/u, ''));
    if (contentWords(before) >= 2) return { kind: 'full', title: before };
    return { kind: HEADER_END_RE.test(s.replace(/[\s।.!,]+$/u, '')) ? 'header' : 'refer' };
  }
  if (CONFIRM_RE.test(t) || RX.approve.test(t)) {
    const rest = t.replace(CONFIRM_RE, ' ').replace(RX.approve, ' ');
    if (contentWords(rest) < 2) return { kind: 'refer' };
    if (CONFIRM_RE.test(t)) return { kind: 'full', title: tidy(s.replace(CONFIRM_TAIL_RE, '')) };
  }
  return null;
}

/** Decisions in list/scheme wording: add or remove names, approve a work. */
function ruleDecision(sentence, t, segment, register) {
  let action = null;
  if (RX.name.test(t) && RX.add.test(t)) action = 'add_name';
  else if (RX.name.test(t) && RX.remove.test(t)) action = 'remove_name';
  else if (RX.approve.test(t) && RX.work.test(t)) action = 'approve_work';
  else if (RX.approve.test(t) && contentWords(cleanTitle(sentence)) >= 2) action = 'other';
  if (!action) return null;

  const proposer = findProposer(t, register, segment.speaker);
  const clause = t.includes(' कि ') ? t.slice(t.indexOf(' कि ') + 4) : t;
  let names = [];
  if (action === 'add_name' || action === 'remove_name') {
    names = findNames(clause, register, { exclude: [...proposer.names, segment.speaker] });
    if (!names.length) names = unknownNamesBefore(clause).map((h) => matchOneName(h, register));
  }
  return {
    action,
    scheme: detectScheme(t),
    title: action === 'approve_work' || action === 'other' ? cleanTitle(sentence) : '',
    names,
    proposer: proposer.name,
    segmentId: segment.id,
    quote: sentence.trim(),
    confidence: names.some((n) => n.status !== 'exact') ? 0.6 : 0.85,
    engine: 'rules',
  };
}

function plainOther(title, segment, proposer, quote) {
  return {
    action: 'other', scheme: detectScheme(normalize(title)), title, names: [], proposer: proposer || '',
    segmentId: segment.id, quote: String(quote).trim(), confidence: 0.7, engine: 'rules',
  };
}

/** The previous line ended with "पहला फ़ैसला यह है कि", so this line carries the decision. */
function endsWithHeader(prev) {
  if (!prev || prev.lowConfidence || !prev.text) return false;
  return plainDecision(decisionSentences(prev.text).at(-1))?.kind === 'header';
}

/** "इसे पक्का कर दो" points at the proposal just made: the latest line that says something. */
function findReferent(lines, register) {
  for (const seg of lines.slice(-4).reverse()) {
    if (!seg?.text || seg.lowConfidence) continue;
    for (const sentence of decisionSentences(seg.text).reverse()) {
      const t = normalize(sentence).replace(INTRO_RE, ' ').trim();
      if (!t || isQuestion(sentence, t) || CMD_PHRASE_RE.test(t)) continue;
      if (ruleDecision(sentence, t, seg, register) || plainDecision(sentence)) return null; // already its own decision
      const title = tidy(sentence);
      if (contentWords(title) >= 3) return { title, sentence, segment: seg };
    }
  }
  return null;
}

/**
 * Rule-based decision finder for one transcript segment.
 * segment: {id, text, speaker, lowConfidence}; history: the lines said just before it, oldest first.
 */
export function extractFromSegment(segment, register, history = []) {
  if (segment.lowConfidence) return [];
  const out = [];
  const sentences = decisionSentences(segment.text);
  let headerOpen = endsWithHeader(history.at(-1));
  sentences.forEach((sentence, i) => {
    const t = normalize(sentence).replace(INTRO_RE, ' ').trim();
    const ruled = ruleDecision(sentence, t, segment, register);
    if (ruled) { out.push(ruled); headerOpen = false; return; }
    const plain = plainDecision(sentence);
    if (!plain) {
      if (!headerOpen || isQuestion(sentence, t) || CMD_PHRASE_RE.test(t)) return;
      const title = tidy(sentence);
      if (contentWords(title) < 2) return;
      out.push(plainOther(title, segment, segment.speaker, sentence));
      headerOpen = false;
      return;
    }
    if (plain.kind === 'header') { headerOpen = true; return; }
    headerOpen = false;
    if (plain.kind === 'full') {
      out.push(plainOther(plain.title, segment, findProposer(t, register, segment.speaker).name, sentence));
      return;
    }
    const before = { ...segment, text: sentences.slice(0, i).join(' ') };
    const ref = findReferent([...history, before], register);
    if (ref) out.push(plainOther(ref.title, ref.segment, ref.segment.speaker || segment.speaker, ref.sentence));
  });
  return out;
}

/** segments: new lines in spoken order; context: the lines said just before them. */
export function extractDecisionsRules(segments, register, context = []) {
  const history = [...context];
  const out = [];
  for (const s of segments) {
    out.push(...extractFromSegment(s, register, history));
    history.push(s);
  }
  return out;
}

/** Same decision heard twice (e.g. repeated by the sarpanch) should not create two cards. */
export function dedupeKey(d) {
  const names = (d.names || []).map((n) => phoneticKey(n.name)).sort().join('+');
  const title = d.action === 'approve_work' || d.action === 'other' ? phoneticKey(d.title).slice(0, 24) : '';
  return [d.action, d.scheme, names, title].join('|');
}

const titleWords = (s) => new Set(normalize(s).split(' ').filter((w) => w.length > 1 && !LIGHT.has(w)).map(phoneticKey));

/** True when `d` restates a decision already in `existing`, even in different words. */
export function isDuplicate(d, existing) {
  const key = dedupeKey(d);
  const free = (x) => x.action === 'approve_work' || x.action === 'other';
  return existing.some((e) => {
    if (dedupeKey(e) === key) return true;
    if (!free(d) || !free(e)) return false;
    const a = titleWords(d.title), b = titleWords(e.title);
    const small = Math.min(a.size, b.size);
    if (small < 2) return false;
    let common = 0;
    a.forEach((w) => { if (b.has(w)) common++; });
    return common / small >= 0.75;
  });
}

// ---------- answers during read-back ----------

const YES = new Set(['हां', 'हा', 'हौ', 'हओ', 'हव', 'जी', 'हांजी', 'सही', 'ठीक', 'बिल्कुल', 'बिलकुल', 'ओके',
  'yes', 'haan', 'han', 'ha', 'haa', 'ji', 'sahi', 'theek', 'thik', 'ok', 'okay'].map(normalize));
const NO = new Set(['नहीं', 'नही', 'ना', 'नइ', 'नाहीं', 'नाही', 'गलत', 'no', 'nahi', 'nahin', 'na', 'nai', 'galat'].map(normalize));
const FILLER = new Set(['है', 'हैं', 'था', 'थी', 'जी', 'भाई', 'साहब', 'सर', 'अरे', 'तो', 'वो', 'यह', 'ये', 'बस',
  'बोलिए', 'बोलो', 'नाम', 'hai', 'bhai', 'sir', 'to', 'yeh', 'ye', 'bas'].map(normalize));
const REMOVE_RE = /(हटा|काट दो|नहीं हुआ|नही हुआ|nahi hua|hatao|cancel|रद्द)/;
const SKIP_RE = /(बाद में|बाद मे|अगली सभा|baad me|baad mein|later|skip)/;

/**
 * Classify a spoken reply to "क्या यह सही है? हाँ या नहीं बोलिए।"
 * → {intent: 'yes'|'no'|'remove'|'skip'|'correction'|'conflict'|'unclear', correction?: {wrong, right}}
 */
export function classifyAnswer(text) {
  const t = normalize(text);
  if (!t) return { intent: 'unclear' };
  if (SKIP_RE.test(t)) return { intent: 'skip' };
  if (REMOVE_RE.test(t)) return { intent: 'remove' };
  const toks = t.split(' ');
  const noIdx = toks.findIndex((w) => NO.has(w));
  if (noIdx >= 0) {
    const content = (ws) => ws.filter((w) => !YES.has(w) && !NO.has(w) && !FILLER.has(w));
    const before = toks.slice(0, noIdx);
    const after = content(toks.slice(noIdx + 1));
    if (after.length) {
      const wrong = content(before).join(' ');
      return { intent: 'correction', correction: { wrong: wrong || null, right: after.join(' ') } };
    }
    const prev = toks[noIdx - 1];
    const saysYes = before.some((w) => YES.has(w)) && !['सही', 'ठीक', 'sahi', 'theek', 'thik'].includes(prev);
    return { intent: saysYes ? 'conflict' : 'no' };
  }
  if (toks.some((w) => YES.has(w))) return { intent: 'yes' };
  return { intent: 'unclear', text: t };
}

/** Pick one of the offered options from a spoken reply ("राम प्रसाद", "दूसरा", ...). */
export function resolveChoice(text, options) {
  const t = normalize(text);
  if (/(पहला|पहले|पहली|first|pehla)/.test(t)) return options[0] ?? null;
  if (/(दूसरा|दूसरे|दूसरी|second|doosra|dusra)/.test(t)) return options[1] ?? null;
  let best = null, bestScore = 0;
  for (const o of options) {
    const toks = t.split(' ');
    let s = similarity(t, o);
    for (let i = 0; i < toks.length; i++) for (let n = 1; n <= 3 && i + n <= toks.length; n++) {
      s = Math.max(s, similarity(toks.slice(i, i + n).join(' '), o));
    }
    if (s > bestScore) { bestScore = s; best = o; }
  }
  return bestScore >= 0.6 ? best : null;
}

/** Apply "राम प्यारे नहीं, राम प्रसाद" (or a plain "राम प्रसाद") to a decision. Returns a short description of the change or null. */
export function applyCorrection(d, { wrong, right }, register) {
  const r = normalize(right);
  const onlyScheme = !findNames(r, register, { minScore: 0.72 }).length;
  if (onlyScheme && /(आवास|awas|पेंशन|pension|मनरेगा|nrega|mgnrega)/.test(r)) {
    const scheme = detectScheme(r);
    if (scheme !== d.scheme) { d.scheme = scheme; return `योजना: ${SCHEMES[scheme].hi}`; }
  }
  if (d.action === 'approve_work' || d.action === 'other') {
    d.title = right.trim();
    return `विषय: ${d.title}`;
  }
  const replacement = { ...matchOneName(right, register) };
  if (replacement.status === 'close') replacement.status = 'confirmed';
  if (!d.names.length) { d.names.push(replacement); return `नाम: ${replacement.name}`; }
  let idx = -1;
  if (wrong) {
    let best = 0;
    d.names.forEach((n, i) => { const s = Math.max(similarity(wrong, n.name), similarity(wrong, n.heard)); if (s > best) { best = s; idx = i; } });
    if (best < 0.5) idx = -1;
  }
  if (idx < 0) idx = d.names.findIndex((n) => n.status !== 'exact' && n.status !== 'confirmed');
  if (idx < 0) idx = d.names.length - 1;
  const old = d.names[idx].name;
  d.names[idx] = replacement;
  return `${old} → ${replacement.name}`;
}

// ---------- operator commands (only while the mic button is held) ----------

export function matchCommand(text) {
  const t = normalize(text);
  if (!t) return null;
  if (/(शुरू|शुरु|shuru|start)/.test(t)) return 'start';
  if (/(फैसल|फेसल|फैसला|faisle|faisla|सुनाओ|सुनाइए|sunao|read)/.test(t)) return 'readback';
  if (/(समाप्त|खत्म|खतम|samapt|khatam|end|close)/.test(t)) return 'close';
  if (/(भेजो|भेज दो|भेजिए|bhejo|send|share)/.test(t)) return 'share';
  return null;
}

// ---------- what the app says ----------

const NUM = ['शून्य', 'एक', 'दो', 'तीन', 'चार', 'पाँच', 'छह', 'सात', 'आठ', 'नौ', 'दस', 'ग्यारह', 'बारह', 'तेरह',
  'चौदह', 'पंद्रह', 'सोलह', 'सत्रह', 'अठारह', 'उन्नीस', 'बीस'];
const ORD = ['', 'पहला', 'दूसरा', 'तीसरा', 'चौथा', 'पाँचवाँ', 'छठा', 'सातवाँ', 'आठवाँ', 'नौवाँ', 'दसवाँ'];
export const hindiNumber = (n) => NUM[n] ?? String(n);
export const hindiOrdinal = (n) => ORD[n] ?? `${n}वाँ`;

export function formatDateHi(iso) {
  try { return new Date(iso).toLocaleDateString('hi-IN', { day: 'numeric', month: 'long', year: 'numeric' }); }
  catch { return String(iso).slice(0, 10); }
}

const joinNames = (names) => {
  const list = names.map((n) => n.name);
  return list.length <= 1 ? (list[0] || '') : `${list.slice(0, -1).join(', ')} और ${list[list.length - 1]}`;
};

/** One-sentence description of a decision, used on cards, in minutes and in speech. */
export function describeDecision(d) {
  const scheme = SCHEMES[d.scheme] || SCHEMES.other;
  const many = d.names.length > 1;
  if (d.action === 'add_name') {
    if (!d.names.length) return `${scheme.list} में एक नाम जोड़ने का फ़ैसला हुआ, पर नाम साफ़ नहीं सुना।`;
    return `${scheme.list} में ${joinNames(d.names)} ${many ? 'के नाम जोड़े गए' : 'का नाम जोड़ा गया'}।`;
  }
  if (d.action === 'remove_name') {
    if (!d.names.length) return `${scheme.list} से एक नाम हटाने का फ़ैसला हुआ, पर नाम साफ़ नहीं सुना।`;
    return `${scheme.list} से ${joinNames(d.names)} ${many ? 'के नाम हटाए गए' : 'का नाम हटाया गया'}।`;
  }
  if (d.action === 'approve_work') return `${d.title}, यह काम मंज़ूर हुआ।`;
  return `${d.title}।`;
}

export function readbackText(d, n) {
  const who = d.proposer ? ` प्रस्ताव ${d.proposer} का।` : '';
  return `फ़ैसला ${hindiNumber(n)}: ${describeDecision(d)}${who} क्या यह सही है? हाँ या नहीं बोलिए।`;
}

export function totalsText(decisions) {
  const c = (s) => decisions.filter((d) => d.status === s).length;
  const approved = c('approved'), removed = c('removed'), pending = decisions.length - approved - removed;
  return `${hindiNumber(approved)} फ़ैसले मंज़ूर, ${hindiNumber(removed)} हटाए, ${hindiNumber(pending)} बाकी।`;
}

/** The 2-minute voice summary each household hears on its phone. */
export function summaryText(sabha, village) {
  const approved = sabha.decisions.filter((d) => d.status === 'approved');
  const head = `नमस्ते। यह सभा साक्षी है। ${village.panchayat} ग्राम सभा, ${formatDateHi(sabha.startedAt || sabha.createdAt)}, के फ़ैसले सुनिए।`;
  if (!approved.length) return `${head} इस सभा में कोई फ़ैसला मंज़ूर नहीं हुआ।`;
  const items = approved.map((d, i) => `${hindiOrdinal(i + 1)}: ${describeDecision(d)}`).join(' ');
  return `${head} कुल ${hindiNumber(approved.length)} फ़ैसले मंज़ूर हुए। ${items} अपने नाम के बारे में पूछने के लिए इसी नंबर पर कॉल करें।`;
}

/** Answer a villager's spoken question, only from approved or recorded decisions of this sabha. */
export function answerQuestion(question, sabha, register, village) {
  const t = normalize(question);
  const date = formatDateHi(sabha.startedAt || sabha.createdAt);
  if (!t) return 'माफ़ कीजिए, आवाज़ नहीं आई। अपना नाम और सवाल फिर से बोलिए।';
  if (/(सुनाओ|सारांश|सब फैसले|सारे फैसले|sunao|summary)/.test(t) && !/(मेरे|मेरा|मेरी|mera|mere)/.test(t)) {
    return summaryText(sabha, village);
  }
  const speaker = detectSpeaker(t, register);
  const names = findNames(t, register, { minScore: 0.75 });
  const asked = speaker ? [speaker, ...names.map((n) => n.name).filter((n) => n !== speaker)] : names.map((n) => n.name);
  if (asked.length) {
    const lines = [];
    for (const person of asked) {
      const mine = sabha.decisions.filter((d) => d.names?.some((n) => similarity(n.name, person) > 0.85));
      if (!mine.length) { lines.push(`${person} जी, ${date} की सभा में आपके नाम पर कोई फ़ैसला नहीं हुआ।`); continue; }
      for (const d of mine) {
        const scheme = (SCHEMES[d.scheme] || SCHEMES.other).list;
        const by = d.proposer ? ` प्रस्ताव ${d.proposer} ने रखा।` : '';
        if (d.status === 'approved' && d.action === 'add_name') lines.push(`${person} जी, ${date} की सभा में आपका नाम ${scheme} में जोड़ा गया।${by}`);
        else if (d.status === 'approved' && d.action === 'remove_name') lines.push(`${person} जी, ${date} की सभा में आपका नाम ${scheme} से हटाया गया।${by}`);
        else if (d.status === 'removed') lines.push(`${person} जी, आपके नाम का एक प्रस्ताव आया था, पर सभा ने उसे मंज़ूर नहीं किया।`);
        else lines.push(`${person} जी, आपके नाम का प्रस्ताव ${scheme} के लिए आया है, पर उस पर अभी फ़ैसला बाकी है।`);
      }
    }
    return lines.join(' ');
  }
  const scheme = /(आवास|awas|मकान)/.test(t) ? 'PMAY-G' : /(पेंशन|pension)/.test(t) ? 'pension' : /(मनरेगा|नरेगा|काम|सडक|kaam)/.test(t) ? 'MGNREGA' : null;
  if (scheme) {
    const list = sabha.decisions.filter((d) => d.status === 'approved' && (d.scheme === scheme || (scheme === 'MGNREGA' && d.action === 'approve_work')));
    if (!list.length) return `${date} की सभा में ${SCHEMES[scheme].hi} पर कोई फ़ैसला मंज़ूर नहीं हुआ।`;
    return list.map((d) => describeDecision(d)).join(' ');
  }
  return 'माफ़ कीजिए, नाम साफ़ नहीं सुना। अपना पूरा नाम बोलिए, जैसे: मैं कमला देवी बोल रही हूँ, मेरे आवास का क्या हुआ?';
}
