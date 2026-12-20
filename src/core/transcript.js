// Turns a transcript or script into timed "beats" (short chunks of speech the
// planner can cover with one shot).
//
// Accepted inputs:
//   .srt / .vtt  - timed captions (Premiere and Resolve can both export these for free)
//   .json        - Whisper-style output with a `segments` array
//   .txt / .md   - a plain script. Timing is then ESTIMATED from reading speed.

const WORDS_PER_MINUTE = 160;

function clock(s) {
  const m = s.trim().match(/(?:(\d+):)?(\d+):(\d+)[.,](\d+)/);
  if (!m) return NaN;
  return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + (+('0.' + m[4]));
}

export function parseCaptions(text) {
  const out = [];
  for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim());
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = clock(a), end = clock(b);
    const body = lines.slice(i + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!isNaN(start) && !isNaN(end) && body) out.push({ start, end, text: body });
  }
  return out;
}

export function parseWhisperJson(text) {
  const data = JSON.parse(text);
  const segs = Array.isArray(data) ? data : data.segments;
  if (!Array.isArray(segs)) throw new Error('This JSON file has no "segments" list, so it does not look like a Whisper transcript.');
  return segs.filter((s) => s.text && s.text.trim()).map((s) => ({ start: +s.start, end: +s.end, text: s.text.trim() }));
}

export function parsePlainScript(text) {
  const clean = text.replace(/\r/g, '').split('\n')
    .filter((l) => !/^\s*(#|\/\/|\[.*\]\s*$)/.test(l)) // skip headings and [stage directions]
    .join(' ').replace(/\s+/g, ' ').trim();
  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [];
  let t = 0;
  return sentences.map((s) => s.trim()).filter(Boolean).map((s) => {
    const dur = Math.max(1.2, (s.split(/\s+/).length / WORDS_PER_MINUTE) * 60);
    const seg = { start: t, end: t + dur, text: s };
    t += dur;
    return seg;
  });
}

/** Returns { segments, estimated }. `estimated` is true when timing was guessed from a plain script. */
export function parseTranscript(text, filename = '') {
  const ext = filename.toLowerCase().split('.').pop();
  if (ext === 'json') return { segments: parseWhisperJson(text), estimated: false };
  if (ext === 'srt' || ext === 'vtt' || /\d\d:\d\d[.,]\d+\s*-->/.test(text)) {
    const segments = parseCaptions(text);
    if (!segments.length) throw new Error('No timed captions were found in this file.');
    return { segments, estimated: false };
  }
  const segments = parsePlainScript(text);
  if (!segments.length) throw new Error('This script file looks empty.');
  return { segments, estimated: true };
}

/** Groups caption segments into beats of roughly minSec..maxSec, breaking at sentence ends where possible. */
export function buildBeats(segments, { minSec = 4, maxSec = 12 } = {}) {
  const beats = [];
  let cur = null;
  const push = () => { if (cur) { beats.push({ id: beats.length + 1, ...cur }); cur = null; } };
  for (const seg of segments) {
    if (cur && (seg.start - cur.end > 2 || seg.end - cur.start > maxSec)) push();
    if (!cur) cur = { start: seg.start, end: seg.end, text: seg.text };
    else { cur.end = seg.end; cur.text += ' ' + seg.text; }
    if (cur.end - cur.start >= minSec && /[.!?]["')\]]*$/.test(cur.text)) push();
  }
  push();
  return beats;
}
