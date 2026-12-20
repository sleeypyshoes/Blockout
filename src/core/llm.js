// The only part of Blockout that talks to an AI model, and only if the user
// turned it on and supplied their own key. Three choices:
//   anthropic - Claude, through the official SDK
//   openai    - any service that speaks the OpenAI chat format: OpenAI, Gemini,
//               OpenRouter, or a free local model through Ollama / LM Studio
//   none      - no AI. Blockout falls back to keyword matching.

import Anthropic from '@anthropic-ai/sdk';

export const PROVIDERS = {
  none: { label: 'No AI (keyword matching only)' },
  anthropic: { label: 'Claude (Anthropic)', defaultModel: 'claude-opus-5-5', needsKey: true },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  gemini: { label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', needsKey: true },
  ollama: { label: 'Local model (Ollama, free)', baseUrl: 'http://localhost:11434/v1', needsKey: false },
  custom: { label: 'Other OpenAI-compatible service', needsKey: false },
};

function extractJson(text) {
  const t = String(text).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('The AI model did not return a usable answer.');
  return JSON.parse(t.slice(a, b + 1));
}

async function askClaude({ apiKey, model, system, user, schema }) {
  const client = new Anthropic({ apiKey });
  try {
    const res = await client.beta.messages.create({
      model, max_tokens: 16000,
      // If the model declines a request, let the API retry it on a fallback model.
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
      system, messages: [{ role: 'user', content: user }],
    });
    if (res.stop_reason === 'refusal') throw new Error('Claude declined to plan this part of the script.');
    if (res.stop_reason === 'max_tokens') throw new Error('The plan was cut off because it was too long. Try a shorter script section.');
    return extractJson(res.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude rejected the API key. Check it in Settings.');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Claude is rate limiting this key. Wait a minute and try again.');
    if (e instanceof Anthropic.NotFoundError) throw new Error(`Claude does not know the model "${model}". Check the model name in Settings.`);
    if (e instanceof Anthropic.APIConnectionError) throw new Error('Could not reach Claude. Check the internet connection.');
    throw e;
  }
}

async function askOpenAiCompatible({ apiKey, model, baseUrl, system, user, fetchFn = fetch }) {
  if (!model) throw new Error('Type a model name in Settings (for example the model you have pulled in Ollama).');
  let res;
  try {
    res = await fetchFn(baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({
        model, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system + '\nAnswer with one JSON object only.' }, { role: 'user', content: user }],
      }),
    });
  } catch { throw new Error(`Could not reach the AI service at ${baseUrl}. Is it running?`); }
  if (res.status === 401 || res.status === 403) throw new Error('The AI service rejected the API key. Check it in Settings.');
  if (!res.ok) throw new Error(`The AI service answered with an error (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  return extractJson(j.choices?.[0]?.message?.content || '');
}

/** Ask the configured model for a JSON object matching `schema`. */
export async function askJson(ai, { system, user, schema }) {
  const p = PROVIDERS[ai.provider];
  if (!p || ai.provider === 'none') throw new Error('No AI provider is switched on.');
  if (p.needsKey && !ai.apiKey) throw new Error(`Add your ${p.label} API key in Settings first.`);
  if (ai.provider === 'anthropic') return askClaude({ apiKey: ai.apiKey, model: ai.model || p.defaultModel, system, user, schema });
  const baseUrl = ai.baseUrl || p.baseUrl;
  if (!baseUrl) throw new Error('Type the service address (base URL) in Settings.');
  return askOpenAiCompatible({ apiKey: ai.apiKey, model: ai.model, baseUrl, system, user, fetchFn: ai.fetchFn });
}
