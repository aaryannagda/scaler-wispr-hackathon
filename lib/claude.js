// Optional Claude decision extractor. Used only when ANTHROPIC_API_KEY is set;
// otherwise (or if the call fails) the server falls back to the built-in Hindi rules.
import Anthropic from '@anthropic-ai/sdk';
import { matchOneName } from '../public/js/hindi.js';

const KEY = process.env.ANTHROPIC_API_KEY?.trim() || '';
const MODEL = process.env.CLAUDE_MODEL?.trim() || 'claude-opus-5-5';
let client = null;

export function claudeStatus() {
  return { keySet: Boolean(KEY), model: KEY ? MODEL : null };
}

const SCHEMA = {
  type: 'object',
  properties: {
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add_name', 'remove_name', 'approve_work', 'other'] },
          scheme: { type: 'string', enum: ['PMAY-G', 'MGNREGA', 'pension', 'other'] },
          names: { type: 'array', items: { type: 'string' } },
          title: { type: 'string' },
          proposer: { type: 'string' },
          segment_id: { type: 'string' },
          confidence: { type: 'number' },
        },
        required: ['action', 'scheme', 'names', 'title', 'proposer', 'segment_id', 'confidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['decisions'],
  additionalProperties: false,
};

const SYSTEM = `You read live speech-to-text from an Indian gram sabha (village assembly) and pull out the decisions it takes.
Speech is Hindi, often mixed with Bundeli, Bhojpuri or Awadhi words and English words such as "list", "pass" and "approve". Transcription errors and misspelled names are common.

Return a decision only when one of the new_segments proposes or takes a concrete decision:
- add_name: add people to a beneficiary list (PMAY-G housing, MGNREGA job cards, pensions)
- remove_name: remove people from such a list
- approve_work: approve a public work (road, drain, handpump, pond, repair)
- other: any other resolution the assembly passes
Decisions are often said in plain words ("यही फ़ैसला हुआ कि कल तक टंकी ठीक करा देंगे"). Speech-to-text also cuts sentences at pauses: when an earlier segment only announces a decision ("पहला फ़ैसला यह है कि"), the new segment carries it. When a new segment confirms what was just proposed ("इसे पक्का कर दो", "इसको फ़ैसले में डाल दो"), record that proposal from earlier_segments as the decision, with its speaker as proposer and the confirming segment's id.
Ignore greetings, complaints, discussion, agreement-only remarks such as "सब सहमत", and anything already in already_recorded.

Fields:
- scheme: PMAY-G, MGNREGA, pension or other.
- names: each person as heard, in Devanagari. If a heard name is close to a name in register, use the register spelling. Do not include the proposer unless they are also a beneficiary.
- title: for approve_work and other, a short Hindi description in Devanagari of what was approved (12 words or fewer). Otherwise an empty string.
- proposer: who proposed it, from the speaker label or the words spoken, else an empty string.
- segment_id: the id of the new segment the decision came from.
- confidence: 0 to 1, lower when the words or names are unclear.
Never invent names or decisions that were not spoken. If there is no new decision, return an empty list.`;

function getClient() {
  if (!KEY) return null;
  client ??= new Anthropic({ apiKey: KEY });
  return client;
}

async function callClaude(c, payload, withFallbacks) {
  const params = {
    model: MODEL,
    max_tokens: 8000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
  };
  if (withFallbacks) {
    // Server-side refusal fallback: if the model declines, the API re-runs the request on a fallback model.
    return c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
  }
  return c.messages.create(params);
}

/** Returns decisions in the same shape as the rule engine. Throws on any failure so the caller can fall back. */
export async function extractWithClaude({ segments, context = [], existing = [], register }) {
  const c = getClient();
  if (!c) throw new Error('ANTHROPIC_API_KEY not set');
  const payload = {
    register: register.map((p) => p.name),
    already_recorded: existing.map((d) => ({ action: d.action, scheme: d.scheme, names: (d.names || []).map((n) => n.name), title: d.title })),
    earlier_segments: context.map((s) => ({ id: s.id, speaker: s.speaker || '', text: s.text })),
    new_segments: segments.map((s) => ({ id: s.id, speaker: s.speaker || '', text: s.text, unclear: Boolean(s.lowConfidence) })),
  };

  let response;
  try {
    response = await callClaude(c, payload, true);
  } catch (err) {
    // If the fallback beta is not available for this key, retry once as a plain request.
    if (err instanceof Anthropic.BadRequestError) response = await callClaude(c, payload, false);
    else throw err;
  }
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this request');
  if (response.stop_reason === 'max_tokens') throw new Error('Claude response was cut off');

  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const parsed = JSON.parse(text);
  const ids = new Set(segments.map((s) => s.id));
  return (parsed.decisions || []).map((d) => {
    const segmentId = ids.has(d.segment_id) ? d.segment_id : segments[segments.length - 1].id;
    const seg = segments.find((s) => s.id === segmentId);
    const names = d.action === 'add_name' || d.action === 'remove_name'
      ? d.names.filter(Boolean).map((n) => matchOneName(n, register))
      : [];
    return {
      action: d.action,
      scheme: d.scheme,
      title: d.title || '',
      names,
      proposer: d.proposer || seg?.speaker || '',
      segmentId,
      quote: seg?.text || '',
      confidence: Math.max(0, Math.min(1, Number(d.confidence) || 0.5)),
      engine: 'claude',
    };
  });
}

export function describeClaudeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Claude key is invalid';
  if (err instanceof Anthropic.RateLimitError) return 'Claude rate limit reached';
  if (err instanceof Anthropic.APIConnectionError) return 'Cannot reach Claude (network)';
  if (err instanceof Anthropic.APIError) return `Claude error ${err.status ?? ''}`.trim();
  return err?.message || 'Claude error';
}
