// The planner decides, beat by beat, whether to stay on the presenter or cover
// the moment with something, and what to look for. It only ever proposes kinds
// of shot the user has switched on. Two planners:
//   planWithKeywords - no AI, simple rules
//   planWithAi       - one of the user's own AI models reads the script

import { keywords, tokens } from './text.js';
import { askJson } from './llm.js';

export const KINDS = {
  none: 'Stay on presenter',
  broll: 'B-roll from your folder',
  archive: 'Archive',
  film: 'Shot to film',
  graphic: 'Graphic from template',
};

/** Which kinds may be proposed, given the switches and what was supplied. */
export function allowedKinds(features, { hasLibrary, templates }) {
  const k = [];
  if (features.library && hasLibrary) k.push('broll');
  if (features.archive) k.push('archive');
  if (features.film) k.push('film');
  if (features.graphics && templates.length) k.push('graphic');
  return k;
}

const hasFigure = (t) => /\b(1[5-9]\d\d|20\d\d)\b|\d[\d,.]*\s?(%|percent|million|billion|thousand)|[$£€]\s?\d/i.test(t);

function pickTemplate(templates, text) {
  const words = new Set(tokens(text));
  let best = templates[0], bestScore = 0;
  for (const t of templates) {
    const s = tokens(`${t.name} ${t.use}`).filter((w) => words.has(w)).length;
    if (s > bestScore) { best = t; bestScore = s; }
  }
  return best;
}

export function planWithKeywords(beats, { allowed, templates }) {
  const cover = allowed.filter((k) => k !== 'graphic');
  let lastGraphic = -3;
  return beats.map((b, i) => {
    const terms = keywords(b.text);
    const item = { beat: b.id, kind: 'none', description: '', searchTerms: terms, reason: '' };
    if (allowed.includes('graphic') && hasFigure(b.text) && i - lastGraphic > 2) {
      const t = pickTemplate(templates, b.text);
      const figure = (b.text.match(/[^,.;:]*(\b(1[5-9]\d\d|20\d\d)\b|\d[\d,.]*\s?(%|percent|million|billion|thousand)|[$£€]\s?\d[\d,.]*)[^,.;:]*/i) || [b.text])[0].trim();
      lastGraphic = i;
      return { ...item, kind: 'graphic', templateId: t.id, description: `${t.name}: ${figure}`,
        fields: t.fields.map((name, n) => ({ name, value: n === 0 ? figure : '' })),
        reason: 'This line has a date or a figure in it.' };
    }
    // Leave the first beat and every other beat on the presenter so the edit can breathe.
    if (cover.length && i > 0 && i % 2 === 1 && terms.length) {
      return { ...item, kind: cover[0], description: cover[0] === 'film' ? `Something to illustrate: ${terms.join(', ')}` : terms.join(', '), reason: 'Keyword match on the main subjects of this line.' };
    }
    return item;
  });
}

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['beat', 'kind', 'description', 'searchTerms', 'reason', 'templateId', 'fields'],
        properties: {
          beat: { type: 'integer' },
          kind: { type: 'string', enum: Object.keys(KINDS) },
          description: { type: 'string' },
          searchTerms: { type: 'array', items: { type: 'string' } },
          reason: { type: 'string' },
          templateId: { type: 'string' },
          fields: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'value'], properties: { name: { type: 'string' }, value: { type: 'string' } } } },
        },
      },
    },
  },
};

function systemPrompt({ allowed, templates, brief }) {
  const lines = [
    'You are an assistant editor helping a human editor rough out a video (a video essay, review or documentary piece).',
    'You are given the narration split into numbered beats with their length. For each beat decide whether the picture should stay on the presenter or be covered, and with what.',
    'The editor makes the creative decisions and will change your plan. Your job is to save them the legwork of finding material. Never suggest AI-generated footage or images.',
    '',
    'You may only use these kinds:',
    '- none: stay on the presenter. Use this for openings, sign-offs, opinions, jokes and personal moments, and whenever nothing would add to the words. A cut that covers every second is a bad cut.',
  ];
  if (allowed.includes('broll')) lines.push('- broll: a shot from the editor\'s own B-roll folder. It is searched by file and folder name, so give 2 to 4 short, concrete search terms naming what is visible (objects, places, actions), most specific first.');
  if (allowed.includes('archive')) lines.push('- archive: an existing historical or reference picture or film from public archives (Wikimedia Commons, Library of Congress, NASA, Internet Archive). Use for named people, places, events, objects and periods. Give 1 to 3 search terms as an archivist would type them, for example "Intel 4004 microprocessor" or "Apollo 11 launch 1969".');
  if (allowed.includes('film')) lines.push('- film: a shot the editor should go and film themselves, when nothing existing would do. Describe the shot the way a shot list would: subject, framing, movement.');
  if (allowed.includes('graphic')) {
    lines.push('- graphic: fill in one of the editor\'s own graphics templates. Use for dates, figures, names, quotes and comparisons. Set templateId and give a value for each of that template\'s fields, using words from the script. Available templates:');
    for (const t of templates) lines.push(`    ${t.id}: "${t.name}"${t.use ? ` (${t.use})` : ''}, fields: ${t.fields.join(', ')}`);
  }
  lines.push('', 'For every beat return: beat (its number), kind, description (one plain sentence saying what we see), searchTerms, reason (one short sentence the editor will read on a timeline marker), templateId (empty unless kind is graphic) and fields (empty unless kind is graphic).',
    'Return an item for every beat, in order.');
  if (brief) lines.push('', `Notes from the editor about this video: ${brief}`);
  return lines.join('\n');
}

export async function planWithAi(beats, { allowed, templates, ai, brief, onProgress = () => {} }) {
  const system = systemPrompt({ allowed, templates, brief });
  const out = [];
  const CHUNK = 40;
  for (let i = 0; i < beats.length; i += CHUNK) {
    onProgress(`Reading the script (beats ${i + 1} to ${Math.min(i + CHUNK, beats.length)} of ${beats.length})`);
    const chunk = beats.slice(i, i + CHUNK);
    const user = chunk.map((b) => `Beat ${b.id} (${(b.end - b.start).toFixed(1)}s): ${b.text}`).join('\n');
    const res = await askJson(ai, { system, user, schema: SCHEMA });
    const byBeat = new Map((res.items || []).map((it) => [Number(it.beat), it]));
    for (const b of chunk) out.push(cleanItem(byBeat.get(b.id), b, { allowed, templates }));
  }
  return out;
}

/** Never trust a model's answer blindly: anything not allowed or malformed becomes "stay on presenter". */
export function cleanItem(raw, beat, { allowed, templates }) {
  const item = { beat: beat.id, kind: 'none', description: '', searchTerms: keywords(beat.text), reason: '' };
  if (!raw || !allowed.includes(raw.kind)) return item;
  item.kind = raw.kind;
  item.description = String(raw.description || '').slice(0, 300);
  item.reason = String(raw.reason || '').slice(0, 300);
  const terms = (Array.isArray(raw.searchTerms) ? raw.searchTerms : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 5);
  if (terms.length) item.searchTerms = terms;
  if (item.kind === 'graphic') {
    const t = templates.find((x) => x.id === raw.templateId) || templates[0];
    const given = new Map((Array.isArray(raw.fields) ? raw.fields : []).map((f) => [String(f.name).toLowerCase(), String(f.value || '')]));
    item.templateId = t.id;
    item.fields = t.fields.map((name) => ({ name, value: given.get(name.toLowerCase()) || '' }));
    if (!item.description) item.description = t.name;
  }
  return item;
}
