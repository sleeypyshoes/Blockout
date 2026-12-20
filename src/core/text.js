// Small text helpers shared by the planner and the B-roll search. No AI involved.

const STOP = new Set(('a an and are as at be been but by for from had has have he her his i if in into is it its of on or ' +
  'our she so than that the their them then there these they this to was we were what when which who will with you your ' +
  'not no can could would should about over under more most some any all just also very much many may might do does did ' +
  'up out off down here now only own same too how why where while during before after again once each few other such ' +
  'mov mp4 mxf mts avi jpg jpeg png tif tiff clip shot video footage img dsc').split(' '));

export function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** Break text or a file path into lowercase search words. */
export function tokens(text) {
  return String(text)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w) && !/^\d{1,3}$/.test(w))
    .map(stem);
}

/** The most useful search words in a sentence: proper nouns first, then long words. */
export function keywords(text, max = 4) {
  const words = String(text).match(/[A-Za-z][A-Za-z0-9'-]+|\d{4}/g) || [];
  const scored = new Map();
  words.forEach((w, i) => {
    const lower = w.toLowerCase();
    if (STOP.has(lower) || lower.length < 3) return;
    let s = Math.min(lower.length, 10);
    if (/^[A-Z]/.test(w) && i > 0) s += 6; // proper noun, not just sentence start
    if (/^\d{4}$/.test(w)) s += 3;
    scored.set(lower, Math.max(scored.get(lower) || 0, s));
  });
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([w]) => w);
}

export function timecode(seconds, fps = 25) {
  const f = Math.round(seconds * fps);
  const base = Math.round(fps);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(f / (base * 3600)))}:${p(Math.floor(f / (base * 60)) % 60)}:${p(Math.floor(f / base) % 60)}:${p(f % base)}`;
}

export function csv(rows) {
  return rows.map((r) => r.map((c) => {
    const s = c == null ? '' : String(c);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\r\n') + '\r\n';
}

export function stripHtml(s) {
  return String(s || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}
