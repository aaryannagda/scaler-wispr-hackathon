# सभा साक्षी · Sabha Saakshi

**A voice-first witness for India's gram sabhas.** A phone on the table listens to the village meeting in Hindi and dialect, catches every decision, reads each one back aloud for the meeting to approve by voice, produces the minutes, and lets any villager call in and ask what was decided about their name.

Theme: **Public infrastructure and civic services**

## Why

Gram sabhas decide who gets a PMAY-G house, which MGNREGA works get funded and whose pension goes forward. Decisions are spoken, but the record is written later by one person, from memory, in a register most villagers can't read. Names agreed in the meeting go missing and nobody can prove what was said. Sabha Saakshi makes the spoken meeting itself the record and makes "हाँ" the approval.

## Run it (one command, no keys)

```bash
docker compose up --build
```

Open **http://localhost:3000** in **Chrome or Edge**. Use `localhost`: browsers only allow the microphone on `localhost` or HTTPS.

No API key is needed. Speech recognition and speech run in the browser, and decisions are found by built-in Hindi rules. **Wispr Flow** (speech-to-text) and **Claude** (decision extraction) switch on when you add their keys; see below.

Without Docker: `npm install && npm start` (Node 20+).

## Try it in two minutes

1. On the home screen press **डेमो सभा (Demo sabha)**. A one-minute scripted meeting plays aloud (several speakers, a Bundeli word, a misheard name, a noisy line, a Hindi-English line) and decision cards appear by themselves.
2. Hold the big 🎙 button and say **"फ़ैसले सुनाओ"** ("read the decisions").
3. The app asks **"राम प्यारे, या राम प्रसाद?"** about the misheard name. Say the right one.
4. For each decision, answer out loud, with no need to hold the button:
   - **"हाँ"** / "सही है" / "हौ" approves it (the card turns green)
   - **"राम प्यारे नहीं, राम प्रसाद"** corrects it, and it is read back again
   - **"यह फ़ैसला नहीं हुआ"** then "हाँ" removes it (red)
   - silence twice, or **"बाद में"**, leaves it pending (grey)
5. Hold the mic and say **"सभा समाप्त"**. The minutes open.
6. Say **"गाँव को भेजो"** to call every household with a voice summary (simulated in this prototype).
7. Open **📞 फ़ोन लाइन**, answer the call and ask **"मैं कमला देवी बोल रही हूँ, मेरे आवास का क्या हुआ?"**

For a live meeting press **नई सभा शुरू करें**, hold the mic and say **"सभा शुरू, रामपुरा"**.

Every voice step also has buttons and a "⌨ टाइप करें" box, so the flow still works where the microphone is blocked.

The **कैसे काम करता है · How it works** tab in the app explains the flow, every voice command, the decision-card colours, how messy speech is handled, which engines and keys are active, and what is simulated.

## The voice flow

| Step | Person says | App says / does |
|---|---|---|
| Start | (holds mic) "सभा शुरू, रामपुरा" | "सभा शुरू। ग्राम रामपुरा, [date]। यह सभा रिकॉर्ड हो रही है।" Starts listening, recording, timer |
| Listen | normal meeting talk | Transcribes continuously; labels speakers from "मैं … बोल रहा हूँ"; each decision becomes a yellow card with a soft chime. Never speaks mid-meeting |
| Read back | (holds mic) "फ़ैसले सुनाओ" | "फ़ैसला एक: प्रधानमंत्री आवास सूची में … का नाम जोड़ा गया। प्रस्ताव श्याम लाल का। क्या यह सही है? हाँ या नहीं बोलिए।" Listens 8 s |
| Close | (holds mic) "सभा समाप्त" | Speaks totals ("तीन फ़ैसले मंज़ूर, एक हटाए, एक बाकी") and opens the minutes |
| Share | (holds mic) "गाँव को भेजो" | Calls each household with a 2-minute Hindi summary of approved decisions |
| Ask later | (calls) "मेरे आवास का क्या हुआ?" | Answers only from approved decisions, or "इस सभा में आपके नाम पर कोई फ़ैसला नहीं हुआ।" |

## Noise, accents, mixed language and misheard input

- **Noise**: the raw recording uses noise suppression and echo cancellation. Segments under 0.6 confidence are shown grey ("साफ़ नहीं सुना") and never create a decision. Long, unclear segments are flagged as "कई आवाज़ें" with an on-screen "एक-एक करके बोलिए".
- **Dialect**: a folding layer treats हौ / हव / हओ as हाँ, नाहीं / नइ as नहीं, and हमार as हमारा. Name matching compares sound-alike keys, so long and short vowels, श/ष/स and व/ब all fold together.
- **Mixed language**: "approve", "pass", "list", "handpump repair" and romanised Hindi ("kamla devi ka naam jodo") are understood.
- **Misheard names**: every name is matched to the village register. If there's no exact match, read-back asks "A, या B?" with the two closest names. A name is never replaced silently.
- **Wrong commands**: commands work only while the mic button is held, so chatter like "सभा खत्म करो" can't end the meeting.
- **Split answers**: if "हाँ" and "नहीं" are heard together, the app says "कुछ लोग हाँ, कुछ नहीं कह रहे हैं। सरपंच जी, फ़ैसला बोलिए" and waits.
- **Silence**: the question is repeated once, then the decision is marked pending.
- **Offline**: everything is saved on the device, the same Hindi rules run in the browser, and it syncs when the network returns.

Nothing reaches the minutes or the household summary until the sabha has said "हाँ".

## Wispr Flow speech-to-text

With `WISPR_API_KEY` set, everything people say (the meeting, read-back answers, phone-line questions) is transcribed by the [Wispr Flow Voice Interface API](https://api-docs.wisprflow.ai/):

```bash
cp .env.example .env   # set WISPR_API_KEY=fl-...
docker compose up --build
```

The home screen then shows **🎙 Wispr Flow · streaming · hi**.

- **The key stays on the server.** The browser asks `/api/wispr/token` for a short-lived client token (Wispr's `generate_access_token`) and streams with that token only.
- **Streaming.** The mic is resampled to 16 kHz mono int16 and cut into 50 ms packets. A voice-activity detector finds each sentence, and the sentence is streamed over Wispr's `client_ws` WebSocket (`auth` → `append` … → `commit` → final text).
- **Village dictionary.** Every request sends the 30 register names plus scheme and command words (आवास, मनरेगा, पेंशन, खड़ंजा, “फ़ैसले सुनाओ”…) as Wispr's `dictionary_context`, so names are heard right in the first place.
- **No sentence is lost.** If streaming fails (or returns nothing for clear speech), the same audio is sent as WAV through `/api/wispr/transcribe` to Wispr's REST API. If Wispr is unusable (no key, key rejected), the app switches to the browser's speech recognition and shows a banner.
- **Language.** `WISPR_LANGUAGE=hi` (Devanagari) by default; `hi,en` lets Wispr choose per sentence. The Hindi rules read both Devanagari and romanised Hinglish.
- **Not Chrome-only.** Wispr needs only a microphone and a WebSocket, so it works in any modern browser.

## How it's built

```
Browser                                        Node server (no framework)
├─ mic → 16 kHz packets → Wispr Flow ── STT    ├─ /api/wispr/token      → Wispr client token (key stays here)
│    (fallback: Web Speech API, hi-IN)         ├─ /api/wispr/transcribe → Wispr REST fallback
├─ speechSynthesis, hi-IN ── text-to-speech    ├─ /api/extract          → Claude (optional) or Hindi rules
├─ MediaRecorder          ── original audio    ├─ /api/sabhas           → JSON file store (Docker volume)
│                                              └─ /api/config           → register, engines in use
└─ hindi.js  ◄──────── same rule engine runs in both ────────►  hindi.js
```

- `public/js/wispr.js` is the Wispr Flow listener (same interface as the browser one) and the WebSocket client. `public/js/audio.js` holds the resampler, packetizer, voice-activity detector and WAV encoder. `lib/wispr.js` handles server-side token minting and the REST proxy.

- `public/js/hindi.js` is the Hindi engine: normalisation, sound-alike name matching, speaker intros, decision rules, yes/no/correction classification, commands, read-back, summaries and phone answers. It is pure functions, shared by browser and server, and covered by `npm test`.
- `public/js/speech.js` handles the microphone (continuous meeting listening plus one-shot answers), Hindi voice output, and evidence recording.
- `public/js/app.js` holds the screens: home, live sabha with read-back, minutes, and the villager phone line.
- `lib/claude.js` is the optional Claude extractor. With `ANTHROPIC_API_KEY` set, `claude-opus-5-5` extracts decisions as strict JSON (structured outputs) using a server-side refusal fallback. On **any** error it falls back to the Hindi rules, and the UI shows a banner.

### Optional: Claude

```bash
cp .env.example .env   # put your key in ANTHROPIC_API_KEY
docker compose up --build
```

The home screen shows "🤖 Claude" instead of "AI key not set".

## What it depends on, and what happens if it breaks

| Dependency | Used for | If it gets costly or stops working |
|---|---|---|
| Wispr Flow Voice Interface API (optional) | Speech-to-text with the village dictionary | Streaming falls back to Wispr REST. If Wispr is down or the key fails, the browser's speech recognition takes over automatically. The listener interface also lets another ASR (e.g. Bhashini / AI4Bharat) slot in |
| Browser Web Speech API (Chrome/Edge, hi-IN) | Speech-to-text when Wispr is off | Buttons and typing keep every step usable |
| Browser speechSynthesis | Hindi voice | Text is always on screen; production would use a Hindi TTS service or pre-recorded prompts |
| Claude (optional) | Better decision extraction from messy speech | Built-in Hindi rules take over automatically; nothing else changes |
| None for storage | JSON file in a Docker volume | Swap for Postgres when multi-panchayat |

## Tests

```bash
npm test
```

There are 25 tests:
- **Hindi engine:** name matching (exact, misheard, romanised), speaker intros, decision extraction with and without punctuation, dialect yes/no, corrections, split answers, commands, read-back text and phone answers.
- **Audio:** resampling, the int16 and WAV encoders, packets and voice-activity detection.
- **Wispr Flow integration, against a local fake Wispr server:** token minting with the key kept on the server, the REST payload and village dictionary, the WebSocket `auth`/`append`/`commit` protocol, and error fallback.

## Honest limits of this prototype

- There is no speaker diarisation. The speaker label is the last person who introduced themselves.
- Chrome's speech recognition (used when Wispr is off) needs internet and works best for standard Hindi. Strong dialect speech will be misheard more often, which is why the read-back exists.
- Wispr only returns in-progress text about every 30 seconds, so with Wispr on, captions appear after each sentence and a volume meter shows while someone speaks. Wispr gives no confidence score, so unclear audio is flagged from the signal-to-noise ratio instead.
- Household calls are simulated. The phone line runs in the browser; production would use an IVR number.
- The village register and phone numbers are sample data.

## License

MIT
