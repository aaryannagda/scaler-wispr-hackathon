// A scripted 1-minute gram sabha. Each line is spoken aloud with text-to-speech and then fed
// through exactly the same pipeline as live speech (speaker detection, extraction, cards).
// It lets anyone try the app without gathering a crowd. The read-back afterwards is done live, by voice.

export const DEMO_LINES = [
  {
    text: 'मैं हरि सिंह, सरपंच, बोल रहा हूँ। आज की ग्राम सभा में आवास सूची, मनरेगा का काम और पेंशन पर बात होगी।',
    confidence: 0.93, voice: { pitch: 0.75, rate: 0.98 },
  },
  {
    text: 'मैं श्याम लाल बोल रहा हूँ। हमार प्रस्ताव है कि कमला देवी और रामप्यार का नाम आवास सूची में जोड़ो, उनका घर बरसात में गिर गया।',
    confidence: 0.86, voice: { pitch: 0.9, rate: 1 },
    note: 'Bundeli "हमार"; the name "राम प्यारे" is misheard as "रामप्यार"',
  },
  { text: 'हौ, सब सहमत हैं।', confidence: 0.9, voice: { pitch: 1.25, rate: 1 }, note: 'dialect "हौ" = yes' },
  {
    text: 'पीछे से बच्चे शोर कर रहे थे और कई लोग एक साथ बोल रहे थे तो कुछ ठीक से सुनाई नहीं दिया',
    confidence: 0.34, silent: true, note: 'low-confidence, noisy segment: shown grey, never creates a decision',
  },
  {
    text: 'मैं सुनीता बोल रही हूँ। स्कूल से मंदिर तक खड़ंजा सड़क का काम मनरेगा में मंजूर करो।',
    confidence: 0.91, voice: { pitch: 1.35, rate: 1 },
  },
  { text: 'ठीक है, सब सहमत हैं।', confidence: 0.92, voice: { pitch: 0.75, rate: 1 } },
  {
    text: 'मैं गीता बोल रही हूँ। गुलाब बाई की वृद्धा पेंशन का नाम जोड़ दो, उनकी उम्र सत्तर साल है।',
    confidence: 0.88, voice: { pitch: 1.5, rate: 1 },
  },
  {
    text: 'मैं हरि सिंह, सरपंच, बोल रहा हूँ। मोहन लाल का नाम आवास सूची से हटाओ, उनको पहले ही मकान मिल चुका है।',
    confidence: 0.9, voice: { pitch: 0.75, rate: 0.98 },
  },
  {
    text: 'Handpump repair का काम भी approve कर दो, वार्ड तीन में।',
    confidence: 0.87, voice: { pitch: 0.75, rate: 0.98 }, note: 'Hindi–English mix',
  },
  { text: 'सब सहमत हैं। अब फ़ैसले सुनाते हैं।', confidence: 0.92, voice: { pitch: 0.75, rate: 0.98 } },
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Play the script. hooks: {speak(text, voice), onLineStart(line), onLine(line), cancelled(), fast()}
 * fast() → skip voices and pauses (the "skip demo" button) but still feed every line through the pipeline.
 */
export async function runDemo(hooks) {
  for (const line of DEMO_LINES) {
    if (hooks.cancelled()) return false;
    const fast = hooks.fast?.();
    hooks.onLineStart?.(line);
    if (!fast && !line.silent) await hooks.speak(line.text, line.voice);
    else await wait(fast ? 80 : 1400);
    if (hooks.cancelled()) return false;
    hooks.onLine(line);
    await wait(hooks.fast?.() ? 60 : 400);
  }
  return true;
}
