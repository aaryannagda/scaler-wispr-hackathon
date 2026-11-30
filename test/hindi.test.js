import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  normalize, similarity, findNames, detectSpeaker, extractFromSegment, classifyAnswer,
  matchCommand, applyCorrection, resolveChoice, readbackText, answerQuestion, summaryText, dedupeKey,
  extractDecisionsRules, isDuplicate,
} from '../public/js/hindi.js';

const village = JSON.parse(readFileSync(new URL('../seed/village.json', import.meta.url), 'utf8'));
const R = village.register;
const seg = (text, speaker = '') => ({ id: 's1', text, speaker, confidence: 0.9 });

test('normalize folds nukta and chandrabindu', () => {
  assert.equal(normalize('फ़ैसले सुनाओ!'), 'फैसले सुनाओ');
  assert.equal(normalize('हाँ'), normalize('हां'));
});

test('names: exact, misheard and roman', () => {
  const found = findNames('कमला देवी और रामप्यार का नाम जोड़ो', R);
  assert.deepEqual(found.map((n) => n.name), ['कमला देवी', 'राम प्यारे']);
  assert.equal(found[0].status, 'exact');
  assert.equal(found[1].status, 'close');
  assert.ok(found[1].alternatives.includes('राम प्रसाद'));
  assert.equal(findNames('kamla devi ka naam jodo', R)[0].name, 'कमला देवी');
  assert.ok(similarity('राम प्यारे', 'राम प्रसाद') < 0.78);
});

test('speaker intro', () => {
  assert.equal(detectSpeaker('मैं श्याम लाल बोल रहा हूँ। हमार प्रस्ताव है', R), 'श्याम लाल');
  assert.equal(detectSpeaker('मैं सुनीता बोल रही हूँ', R), 'सुनीता');
  assert.equal(detectSpeaker('कुछ भी नहीं', R), null);
});

test('add names to PMAY list, proposer is the speaker, intro name excluded', () => {
  const [d] = extractFromSegment(seg('मैं श्याम लाल बोल रहा हूँ। हमार प्रस्ताव है कि कमला देवी और रामप्यार का नाम आवास सूची में जोड़ो, उनका घर बरसात में गिर गया।', 'श्याम लाल'), R);
  assert.equal(d.action, 'add_name');
  assert.equal(d.scheme, 'PMAY-G');
  assert.equal(d.proposer, 'श्याम लाल');
  assert.deepEqual(d.names.map((n) => n.name), ['कमला देवी', 'राम प्यारे']);
});

test('works without punctuation (live speech-to-text)', () => {
  const [d] = extractFromSegment(seg('मैं श्याम लाल बोल रहा हूं हमार प्रस्ताव है कि कमला देवी और राम प्यारे का नाम आवास सूची में जोड़ो', 'श्याम लाल'), R);
  assert.deepEqual(d.names.map((n) => n.name), ['कमला देवी', 'राम प्यारे']);
});

test('approve MGNREGA work and mixed-language work', () => {
  const [w] = extractFromSegment(seg('स्कूल से मंदिर तक खड़ंजा सड़क का काम मनरेगा में मंजूर करो।'), R);
  assert.equal(w.action, 'approve_work');
  assert.equal(w.scheme, 'MGNREGA');
  assert.equal(w.title, 'स्कूल से मंदिर तक खड़ंजा सड़क का काम मनरेगा में');
  const [h] = extractFromSegment(seg('Handpump repair का काम भी approve कर दो, वार्ड तीन में।'), R);
  assert.equal(h.action, 'approve_work');
  assert.match(h.title, /Handpump repair/);
});

test('pension add, PMAY remove, "के पास" is not approval, chatter is ignored', () => {
  const [p] = extractFromSegment(seg('गुलाब बाई की वृद्धा पेंशन का नाम जोड़ दो, उनकी उम्र सत्तर साल है।', 'गीता'), R);
  assert.equal(p.scheme, 'pension');
  assert.deepEqual(p.names.map((n) => n.name), ['गुलाब बाई']);
  const [r] = extractFromSegment(seg('मोहन लाल का नाम आवास सूची से हटाओ, उनको पहले ही मकान मिल चुका है।'), R);
  assert.equal(r.action, 'remove_name');
  assert.deepEqual(r.names.map((n) => n.name), ['मोहन लाल']);
  assert.equal(extractFromSegment(seg('स्कूल के पास बहुत कीचड़ है'), R).length, 0);
  assert.equal(extractFromSegment(seg('हौ, सब सहमत हैं।'), R).length, 0);
});

test('unknown name is kept as heard', () => {
  const [d] = extractFromSegment(seg('सरोज बाला का नाम पेंशन सूची में जोड़ो'), R);
  assert.equal(d.names[0].status, 'unknown');
  assert.equal(d.names[0].name, 'सरोज बाला');
});

test('answers: yes, no, dialect, correction, remove, split', () => {
  assert.equal(classifyAnswer('हाँ सही है').intent, 'yes');
  assert.equal(classifyAnswer('हौ').intent, 'yes');
  assert.equal(classifyAnswer('ठीक है').intent, 'yes');
  assert.equal(classifyAnswer('नहीं').intent, 'no');
  assert.equal(classifyAnswer('सही नहीं है').intent, 'no');
  assert.equal(classifyAnswer('ये फ़ैसला नहीं हुआ').intent, 'remove');
  assert.equal(classifyAnswer('हाँ हाँ नहीं नहीं').intent, 'conflict');
  const c = classifyAnswer('राम प्यारे नहीं, राम प्रसाद');
  assert.equal(c.intent, 'correction');
  assert.deepEqual(c.correction, { wrong: 'राम प्यारे', right: 'राम प्रसाद' });
  assert.equal(classifyAnswer('').intent, 'unclear');
  assert.equal(classifyAnswer('बाद में').intent, 'skip');
  assert.equal(classifyAnswer('अभी नहीं, बाद में देखेंगे').intent, 'skip');
  assert.equal(classifyAnswer('baad mein').intent, 'skip');
});

test('corrections update the right name or the scheme', () => {
  const d = extractFromSegment(seg('कमला देवी और राम प्यारे का नाम आवास सूची में जोड़ो'), R)[0];
  applyCorrection(d, { wrong: 'राम प्यारे', right: 'राम प्रसाद' }, R);
  assert.deepEqual(d.names.map((n) => n.name), ['कमला देवी', 'राम प्रसाद']);
  applyCorrection(d, { wrong: null, right: 'पेंशन सूची' }, R);
  assert.equal(d.scheme, 'pension');
  assert.equal(resolveChoice('दूसरा वाला', ['राम प्यारे', 'राम प्रसाद']), 'राम प्रसाद');
  assert.equal(resolveChoice('राम प्रसाद जी', ['राम प्यारे', 'राम प्रसाद']), 'राम प्रसाद');
});

test('commands only match operator phrases', () => {
  assert.equal(matchCommand('सभा शुरू, रामपुरा'), 'start');
  assert.equal(matchCommand('फ़ैसले सुनाओ'), 'readback');
  assert.equal(matchCommand('सभा समाप्त'), 'close');
  assert.equal(matchCommand('गाँव को भेजो'), 'share');
  assert.equal(matchCommand('चाय पी लो'), null);
});

test('read-back, summary and villager answers', () => {
  const d = extractFromSegment(seg('मैं श्याम लाल बोल रहा हूँ। हमार प्रस्ताव है कि कमला देवी का नाम आवास सूची में जोड़ो', 'श्याम लाल'), R)[0];
  assert.equal(readbackText(d, 1), 'फ़ैसला एक: प्रधानमंत्री आवास सूची में कमला देवी का नाम जोड़ा गया। प्रस्ताव श्याम लाल का। क्या यह सही है? हाँ या नहीं बोलिए।');
  const sabha = { startedAt: '2026-11-28T10:00:00Z', decisions: [{ ...d, status: 'approved' }] };
  assert.match(summaryText(sabha, village), /कुल एक फ़ैसले मंज़ूर/);
  assert.match(answerQuestion('मैं कमला देवी बोल रही हूँ, मेरे आवास का क्या हुआ?', sabha, R, village), /कमला देवी जी, .* आपका नाम प्रधानमंत्री आवास सूची में जोड़ा गया/);
  assert.match(answerQuestion('मेरा नाम रहीम खान है, मेरा क्या हुआ', sabha, R, village), /रहीम खान जी, .*कोई फ़ैसला नहीं हुआ/);
  assert.equal(dedupeKey(d), dedupeKey({ ...d }));
});

// Decisions said in plain words, as two real test meetings were transcribed by Chrome (hi-IN).
function meeting(lines) {
  let speaker = '';
  const segs = [];
  const found = [];
  lines.forEach((text, i) => {
    speaker = detectSpeaker(text, R) || speaker;
    const s = { id: `s${i + 1}`, text, speaker };
    for (const d of extractDecisionsRules([s], R, segs.slice(-6))) if (!isDuplicate(d, found)) found.push(d);
    segs.push(s);
  });
  return found;
}

test('plain-words decision: a proposal confirmed with "पक्का कर देते हैं", restated later', () => {
  const found = meeting([
    'पानी की टंकी अभी थोड़ी खराब चल रही है।', 'उसको सही करवाना पड़ेगा।', 'क्या करना है भाई फिर?',
    'मैं फूल सिंह बोल रहा हूँ।', 'मेरे हिसाब से तो ये होना चाहिए की भाई।', 'कल ही टंकी को ठीक करा दें। हम तो बेहतर।',
    'ठीक है, मैं हरि सिंह बोल रहा हूँ तो ठीक है फिर इसको हम।', 'पक्का कर देते हैं।',
    'यही फैसला हुआ कि कल तक टंकी ठीक करा देंगे।', 'ठीक है, सभा समाप्त।',
  ]);
  assert.equal(found.length, 1, 'the restatement is the same decision');
  assert.equal(found[0].action, 'other');
  assert.equal(found[0].title, 'कल ही टंकी को ठीक करा दें');
  assert.equal(found[0].proposer, 'फूल सिंह');
});

test('plain-words decision: "पहला फ़ैसला यह है कि" and the content on the next line', () => {
  const found = meeting(['मेरा फैसला तो ये है कि।', 'पहला फैसला यह है कि।', 'कल तक टंकी ठीक हो जाएगी।', 'इसको फैसले में डाल दो।', 'पहला फैसला।']);
  assert.deepEqual(found.map((d) => d.title), ['कल तक टंकी ठीक हो जाएगी']);
  assert.deepEqual(meeting(['यह तय हुआ कि स्कूल की दीवार बनेगी']).map((d) => d.title), ['स्कूल की दीवार बनेगी']);
  assert.deepEqual(meeting(['स्कूल में नया शौचालय बनेगा, यह फ़ैसला हुआ']).map((d) => d.title), ['स्कूल में नया शौचालय बनेगा']);
});

test('plain-words decision: questions, refusals, commands and look-alikes are not decisions', () => {
  for (const text of ['फ़ैसले सुनाओ', 'क्या फैसला हुआ?', 'फैसला नहीं हुआ', 'फैसला करो भाई', 'हम तय समय पर आएंगे',
    'उनका पक्का मकान नहीं है', 'ठीक है, सभा समाप्त।', 'इसे पक्का कर दो', 'इसको मंज़ूर कर दो']) {
    assert.equal(meeting([text]).length, 0, text);
  }
});
