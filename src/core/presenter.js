// The presenter track: the spine of a Blockout timeline. It is a list of
// pieces, each a stretch of one camera clip (with its linked audio), played
// one after another with no gaps. The editor trims, reorders, splits and
// deletes pieces; everything after an edit closes up behind it.
//
// Pieces are kept in source frames (the camera clip's own frame count), and
// their place on the timeline is worked out by layout(). Words and subtitles
// are also kept in source frames, so they follow every trim and reorder.
//
// Comes in from: a PiPrompter Cutdown XML (one piece per chosen take) or a
// synced timeline from AnySync or PiPrompter (one piece per camera clip).
// Goes out as: an FCP7 XML sequence, and an SRT of the cut.

import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { kids, kid, readRate, realFps } from './xmeml.js';

const intOf = (el, name, d = 0) => {
  const v = parseInt(el && kid(el, name)?.textContent, 10);
  return Number.isFinite(v) ? v : d;
};
const textOf = (el, name) => (el && kid(el, name)?.textContent) || '';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clone = (o) => JSON.parse(JSON.stringify(o));

/** file://localhost/C%3A/Users/x.mp4 becomes C:/Users/x.mp4. */
export function urlToPath(url) {
  if (!url) return '';
  let p = url.replace(/^file:\/\/(localhost)?/i, '');
  try { p = decodeURIComponent(p); } catch { /* leave it as written */ }
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return p;
}

/** C:/Users/x y.mp4 becomes file://localhost/C%3A/Users/x%20y.mp4, the form Premiere writes. */
export function pathToUrl(p) {
  const parts = String(p).replace(/\\/g, '/').split('/');
  return 'file://localhost/' + parts.map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg.replace(':', '%3A') : encodeURIComponent(seg))).join('/').replace(/^\//, '');
}

/** Reads every track and clip of the first sequence in an FCP7 XML file. */
export function readSequence(xml) {
  const doc = new DOMParser({ onError: () => {} }).parseFromString(xml, 'text/xml');
  const root = doc.documentElement;
  if (!root || root.nodeName !== 'xmeml') throw new Error('This is not an FCP7 / Premiere XML timeline (it does not start with <xmeml>).');
  const seq = root.getElementsByTagName('sequence')[0];
  if (!seq) throw new Error('No sequence was found in this XML file.');
  const media = kid(seq, 'media');
  const video = media && kid(media, 'video');
  const audio = media && kid(media, 'audio');
  const sc = video && kid(kid(video, 'format') || video, 'samplecharacteristics');
  const rate = readRate(seq) || { timebase: 25, ntsc: false };

  // A <file> is written out in full once and referred to by id after that.
  const sources = {};
  const serial = new XMLSerializer();
  for (const f of Array.from(doc.getElementsByTagName('file'))) {
    const id = f.getAttribute('id');
    if (!id || sources[id] || !f.childNodes.length) continue;
    const fm = kid(f, 'media');
    const vsc = fm && kid(fm, 'video') && kid(kid(fm, 'video'), 'samplecharacteristics');
    const asc = fm && kid(fm, 'audio');
    sources[id] = {
      id,
      name: textOf(f, 'name') || id,
      path: urlToPath(textOf(f, 'pathurl')),
      rate: readRate(f) || rate,
      durationFrames: intOf(f, 'duration', 0),
      hasVideo: !!vsc,
      hasAudio: !!asc,
      width: vsc ? intOf(vsc, 'width', 0) : 0,
      height: vsc ? intOf(vsc, 'height', 0) : 0,
      xml: serial.serializeToString(f),
    };
  }

  const readTrack = (track) => kids(track, 'clipitem').map((ci) => {
    const f = kid(ci, 'file');
    const st = kid(ci, 'sourcetrack');
    return {
      id: ci.getAttribute('id') || '',
      name: textOf(ci, 'name'),
      start: intOf(ci, 'start', -1), end: intOf(ci, 'end', -1),
      in: intOf(ci, 'in', 0), out: intOf(ci, 'out', 0),
      src: f ? f.getAttribute('id') : '',
      sourceTrack: st ? intOf(st, 'trackindex', 1) : 1,
      enabled: !/false/i.test(textOf(ci, 'enabled')),
      links: kids(ci, 'link').map((l) => textOf(l, 'linkclipref')).filter(Boolean),
    };
  }).filter((c) => c.src && c.start >= 0 && c.end > c.start);

  return {
    name: textOf(seq, 'name') || 'Sequence',
    rate,
    width: (sc && intOf(sc, 'width', 0)) || 1920,
    height: (sc && intOf(sc, 'height', 0)) || 1080,
    sources,
    video: video ? kids(video, 'track').map(readTrack) : [],
    audio: audio ? kids(audio, 'track').map(readTrack) : [],
    audioOn: audio ? kids(audio, 'track').map((t) => !/false/i.test(textOf(t, 'enabled'))) : [],
  };
}

const LINE_TAKE = /line\s*(\d+)\s*take\s*(\d+)/i;

/**
 * Builds a presenter track from an FCP7 XML timeline.
 * track: which video track is the spine (1 is the bottom one).
 * Returns the presenter, with a warnings list.
 */
export function presenterFromXml(xml, { track = 1, kind = 'xml', path = '' } = {}) {
  const s = readSequence(xml);
  const warnings = [];
  // A voiceover (no picture at all) uses its first audio track that is switched on as the spine.
  if (!s.video.some((t) => t.length) && s.audio.some((t) => t.length)) return audioPresenter(s, { kind, path });
  const spine = s.video[track - 1];
  if (!spine || !spine.length) throw new Error(track === 1 ? 'The timeline has no clips on its first video track, so there is nothing to use as the presenter track.' : `Video track ${track} has no clips on it.`);

  const audioById = new Map();
  s.audio.forEach((clips, t) => clips.forEach((c) => audioById.set(c.id, { ...c, track: t + 1 })));
  const used = new Set();
  const sorted = [...spine].sort((a, b) => a.start - b.start);
  const pieces = sorted.map((v, n) => {
    // Linked audio first, as the XML says. Then any other audio that sits exactly under the
    // picture, such as PiPrompter's prompter mic track, which is in sync but not linked.
    const linked = [
      ...v.links.map((id) => audioById.get(id)).filter(Boolean),
      ...[...audioById.values()].filter((a) => a.start === v.start && a.end === v.end && (a.src === v.src || a.in === v.in)),
    ];
    const audio = [];
    for (const a of linked) {
      if (used.has(a.id) || audio.some((x) => x.track === a.track)) continue;
      used.add(a.id);
      audio.push({ track: a.track, src: a.src, sourceTrack: a.sourceTrack, offset: a.in - v.in });
    }
    audio.sort((a, b) => a.track - b.track);
    const m = v.name.match(LINE_TAKE);
    return {
      id: `p${n + 1}`, name: v.name || s.sources[v.src]?.name || `Clip ${n + 1}`,
      line: m ? +m[1] : null, take: m ? +m[2] : null,
      src: v.src, in: v.in, out: v.out, audio,
    };
  });

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start > sorted[i - 1].end) { warnings.push('There were gaps between clips on the presenter track. They have been closed up.'); break; }
  }
  if (sorted.some((v, i) => i && v.start < sorted[i - 1].end)) warnings.push('Some clips on the presenter track overlapped. They now play one after another.');

  // Every video track is a camera angle. Its clips say where each camera clip sits in sync,
  // which the jump cut pass uses to find the same moment on another camera.
  const sync = [];
  s.video.forEach((clips, t) => clips.forEach((c) => sync.push({ angle: t + 1, src: c.src, recStart: c.start, recEnd: c.end, in: c.in })));

  const sources = {};
  for (const [id, src] of Object.entries(s.sources)) {
    const t = s.video.findIndex((clips) => clips.some((c) => c.src === id));
    sources[id] = { ...src, camera: t >= 0 ? `V${t + 1}` : '' };
  }
  const audioTrackCount = Math.max(0, ...pieces.flatMap((p) => p.audio.map((a) => a.track)));

  const p = {
    format: 'blockout-presenter', version: 1,
    name: s.name, rate: s.rate, fps: realFps(s.rate), width: s.width, height: s.height,
    origin: { kind, path }, sources, pieces, audioTrackCount, sync, words: [], warnings,
    nextId: pieces.length + 1,
  };
  return layout(p);
}

/** The presenter track of a sound-only timeline, such as PiPrompter's voiceover Cutdown. */
function audioPresenter(s, { kind, path }) {
  const warnings = [];
  const spineTrack = (s.audio.findIndex((clips, t) => clips.length && s.audioOn[t] !== false) + 1) || (s.audio.findIndex((c) => c.length) + 1);
  const sorted = [...s.audio[spineTrack - 1]].sort((a, b) => a.start - b.start);
  const pieces = sorted.map((v, n) => {
    // The other tracks' clips that sit exactly under this one (PiPrompter's raw sound) go with it.
    const audio = [{ track: spineTrack, src: v.src, sourceTrack: v.sourceTrack, offset: 0 }];
    s.audio.forEach((clips, t) => {
      if (t + 1 === spineTrack) return;
      const a = clips.find((c) => c.start === v.start && c.end === v.end);
      if (a) audio.push({ track: t + 1, src: a.src, sourceTrack: a.sourceTrack, offset: a.in - v.in });
    });
    audio.sort((a, b) => a.track - b.track);
    const m = v.name.match(LINE_TAKE);
    return { id: `p${n + 1}`, name: v.name || s.sources[v.src]?.name || `Clip ${n + 1}`, line: m ? +m[1] : null, take: m ? +m[2] : null, src: v.src, in: v.in, out: v.out, audio };
  });
  const sources = Object.fromEntries(Object.entries(s.sources).map(([id, src]) => [id, { ...src, camera: '' }]));
  const p = {
    format: 'blockout-presenter', version: 1, audioOnly: true,
    name: s.name, rate: s.rate, fps: realFps(s.rate), width: s.width, height: s.height,
    origin: { kind, path }, sources, pieces, audioTrackCount: s.audio.length,
    audioTracksOff: s.audioOn.map((on, t) => (on ? 0 : t + 1)).filter(Boolean),
    sync: [], words: [], warnings, nextId: pieces.length + 1,
  };
  return layout(p);
}

// ---------- Timing ----------

const srcFps = (p, src) => realFps(p.sources[src]?.rate || p.rate);
/** How many timeline frames one source frame lasts. 1 when the clip matches the sequence. */
const ratio = (p, src) => p.fps / srcFps(p, src);

/** Works out where each piece sits on the timeline (start and end, in timeline frames). */
export function layout(p) {
  let t = 0;
  for (const pc of p.pieces) {
    pc.start = t;
    pc.end = t + Math.max(1, Math.round((pc.out - pc.in) * ratio(p, pc.src)));
    t = pc.end;
  }
  p.duration = t;
  return p;
}

export const pieceAt = (p, frame) => p.pieces.find((pc) => frame >= pc.start && frame < pc.end) || null;

/** Timeline frame to source frame, for the piece under that frame. */
export function toSource(p, frame) {
  const pc = pieceAt(p, frame);
  return pc ? { piece: pc, src: pc.src, frame: pc.in + (frame - pc.start) / ratio(p, pc.src) } : null;
}

// ---------- Edits ----------
// Each edit changes the presenter in place, lays it out again, and returns it.
// They throw an Error with a plain message when the edit cannot be made.

function find(p, id) {
  const pc = p.pieces.find((x) => x.id === id);
  if (!pc) throw new Error('That piece is no longer on the presenter track.');
  return pc;
}

/** Sets a piece's in and out points (source frames). Anything after it closes up or moves along. */
export function trimPiece(p, id, { in: newIn, out: newOut } = {}) {
  const pc = find(p, id);
  const dur = p.sources[pc.src]?.durationFrames || Infinity;
  let i = newIn ?? pc.in, o = newOut ?? pc.out;
  i = Math.max(0, Math.round(i)); o = Math.min(dur, Math.round(o));
  // Linked audio must stay inside its own file too.
  for (const a of pc.audio) {
    const ad = p.sources[a.src]?.durationFrames || Infinity;
    i = Math.max(i, -a.offset); o = Math.min(o, ad - a.offset);
  }
  if (o - i < 1) throw new Error('A piece must be at least one frame long. Delete it instead.');
  pc.in = i; pc.out = o;
  return layout(p);
}

/** Cuts a piece in two at a timeline frame. Returns the presenter; the new piece follows the old one. */
export function splitPiece(p, id, atFrame) {
  const pc = find(p, id);
  const cut = Math.round(pc.in + (atFrame - pc.start) / ratio(p, pc.src));
  if (cut <= pc.in || cut >= pc.out) throw new Error('Choose a point inside the piece to split it.');
  const second = { ...clone(pc), id: `p${p.nextId++}`, in: cut };
  pc.out = cut;
  p.pieces.splice(p.pieces.indexOf(pc) + 1, 0, second);
  return layout(p);
}

/** Moves a piece so it ends up at position `toIndex` (0 is first). */
export function movePiece(p, id, toIndex) {
  const pc = find(p, id);
  const from = p.pieces.indexOf(pc);
  p.pieces.splice(from, 1);
  p.pieces.splice(Math.max(0, Math.min(p.pieces.length, Math.round(toIndex))), 0, pc);
  return layout(p);
}

export function deletePiece(p, id) {
  const pc = find(p, id);
  if (p.pieces.length === 1) throw new Error('This is the only piece left on the presenter track.');
  p.pieces.splice(p.pieces.indexOf(pc), 1);
  return layout(p);
}

/** Applies one edit described as plain data, as sent from the window. */
export function applyEdit(p, edit) {
  switch (edit?.op) {
    case 'trim': return trimPiece(p, edit.id, edit);
    case 'split': return splitPiece(p, edit.id, edit.at);
    case 'move': return movePiece(p, edit.id, edit.to);
    case 'delete': return deletePiece(p, edit.id);
    default: throw new Error(`Unknown edit: ${edit?.op}`);
  }
}

// ---------- Joins between pieces ----------

/**
 * Describes each cut between neighbouring pieces:
 *   continuous - the same clip carries straight on, so nobody will see a cut
 *   angle      - the camera changes
 *   jump       - same camera, but the picture does not carry on (another take, a trimmed pause, a new clip)
 */
export function joins(p) {
  const out = [];
  for (let i = 1; i < p.pieces.length; i++) {
    const a = p.pieces[i - 1], b = p.pieces[i];
    const camA = p.sources[a.src]?.camera || a.src, camB = p.sources[b.src]?.camera || b.src;
    let kind = 'jump';
    if (p.audioOnly) kind = a.src === b.src && Math.abs(b.in - a.out) <= 1 ? 'continuous' : 'cut';
    else if (camA !== camB) kind = 'angle';
    else if (a.src === b.src && Math.abs(b.in - a.out) <= 1) kind = 'continuous';
    out.push({ at: b.start, before: a.id, after: b.id, kind });
  }
  return out;
}

// ---------- Words and subtitles ----------
// p.words: [{ src, from, to, text, line?, take? }] with from and to in source frames.

/** Words that land inside a piece, placed on the timeline (frames). */
export function wordsIn(p, pc) {
  const r = ratio(p, pc.src);
  return p.words
    .filter((w) => w.src === pc.src && w.from >= pc.in - 0.5 && w.from < pc.out - 0.5) // half a frame of slack, the same at both ends, so a word is never in two pieces
    .sort((a, b) => a.from - b.from)
    .map((w) => ({ ...w, start: pc.start + (w.from - pc.in) * r, end: pc.start + (Math.min(w.to, pc.out) - pc.in) * r }));
}

/** Spreads a caption's words over its time, by length, so a split can land between words. */
export function spreadWords(text, fromFrame, toFrame) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const total = words.reduce((n, w) => n + w.length + 1, 0) || 1;
  let t = fromFrame;
  return words.map((w) => {
    const len = ((w.length + 1) / total) * (toFrame - fromFrame);
    const out = { text: w, from: t, to: t + len };
    t += len;
    return out;
  });
}

/**
 * Takes captions timed to the presenter track as it stands (seconds) and keeps their
 * words in source time, so they follow later edits. Used for an SRT of a synced timeline.
 */
export function attachTimelineCaptions(p, segments) {
  layout(p);
  for (const seg of segments) {
    for (const w of spreadWords(seg.text, seg.start * p.fps, seg.end * p.fps)) {
      const at = toSource(p, (w.from + w.to) / 2);
      if (!at) continue;
      const r = ratio(p, at.src);
      const mid = at.frame, half = (w.to - w.from) / 2 / r;
      p.words.push({ src: at.src, from: mid - half, to: mid + half, text: w.text });
    }
  }
  return p;
}

/**
 * Subtitles for the cut as it stands: [{ start, end, text }] in seconds.
 * A subtitle never runs across a cut, and breaks at the end of a sentence or when it gets long.
 */
export function captions(p, { maxChars = 84, maxSec = 6 } = {}) {
  layout(p);
  const out = [];
  for (const pc of p.pieces) {
    let cur = null;
    const push = () => { if (cur) out.push({ start: cur.start / p.fps, end: cur.end / p.fps, text: cur.words.join(' ') }); cur = null; };
    for (const w of wordsIn(p, pc)) {
      const start = Math.max(pc.start, w.start), end = Math.min(pc.end, Math.max(w.end, start + 1));
      if (cur && ((cur.words.join(' ').length + w.text.length + 1 > maxChars) || (end - cur.start) / p.fps > maxSec || start - cur.end > p.fps)) push();
      if (!cur) cur = { start, end, words: [] };
      cur.words.push(w.text); cur.end = end;
      if (/[.!?]["')\]]*$/.test(w.text)) push();
    }
    push();
  }
  return out;
}

const srtTime = (sec) => {
  const ms = Math.max(0, Math.round(sec * 1000));
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
/** Two lines of at most about 42 characters each. */
function wrap(text, width = 42) {
  if (text.length <= width) return text;
  const words = text.split(' ');
  let best = 1, bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const diff = Math.abs(words.slice(0, i).join(' ').length - words.slice(i).join(' ').length);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  return words.slice(0, best).join(' ') + '\n' + words.slice(best).join(' ');
}
export function captionsToSrt(cues) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${wrap(c.text)}\n`).join('\n');
}

// ---------- Writing the sequence ----------

const rateXml = (r) => `<rate><timebase>${r.timebase}</timebase><ntsc>${r.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;

/** The presenter track as an FCP7 XML sequence: one video track, and its linked audio tracks below. */
export function presenterToXml(p, { name } = {}) {
  layout(p);
  const seqName = name || p.name;
  const rate = rateXml(p.rate);
  const defined = new Set();
  const fileXml = (src) => {
    if (defined.has(src) || !p.sources[src]) return `<file id="${esc(src)}"/>`;
    defined.add(src);
    return p.sources[src].xml;
  };
  // Clip ids and their place in each track, so the picture and sound stay linked in the edit.
  const index = new Map(); // `${track}:${pieceId}` -> clip index in that track
  const vId = (pc) => `bo-v-${pc.id}`, aId = (pc, t) => `bo-a${t}-${pc.id}`;
  p.pieces.forEach((pc, i) => index.set(`v:${pc.id}`, i + 1));
  for (let t = 1; t <= p.audioTrackCount; t++) {
    let n = 0;
    for (const pc of p.pieces) if (pc.audio.some((a) => a.track === t)) index.set(`${t}:${pc.id}`, ++n);
  }
  const links = (pc) => [p.audioOnly ? '' : `<link><linkclipref>${vId(pc)}</linkclipref><mediatype>video</mediatype><trackindex>1</trackindex><clipindex>${index.get(`v:${pc.id}`)}</clipindex></link>`,
    ...pc.audio.map((a) => `<link><linkclipref>${aId(pc, a.track)}</linkclipref><mediatype>audio</mediatype><trackindex>${a.track}</trackindex><clipindex>${index.get(`${a.track}:${pc.id}`)}</clipindex></link>`)].join('');
  const clip = (id, pc, src, inF, outF, extra) => {
    const s = p.sources[src] || {};
    return `<clipitem id="${id}"><name>${esc(pc.name)}</name><enabled>TRUE</enabled><duration>${s.durationFrames || outF}</duration>${rateXml(s.rate || p.rate)}` +
      `<start>${pc.start}</start><end>${pc.end}</end><in>${inF}</in><out>${outF}</out>${fileXml(src)}${extra}</clipitem>`;
  };

  const vTrack = p.audioOnly ? '' : p.pieces.map((pc) => clip(vId(pc), pc, pc.src, pc.in, pc.out, links(pc))).join('');
  const aTracks = [];
  for (let t = 1; t <= p.audioTrackCount; t++) {
    const items = p.pieces.map((pc) => {
      const a = pc.audio.find((x) => x.track === t);
      if (!a) return '';
      return clip(aId(pc, t), pc, a.src, pc.in + a.offset, pc.out + a.offset,
        `<sourcetrack><mediatype>audio</mediatype><trackindex>${a.sourceTrack}</trackindex></sourcetrack>${links(pc)}`);
    }).join('');
    aTracks.push(`<track>${items}<enabled>${(p.audioTracksOff || []).includes(t) ? 'FALSE' : 'TRUE'}</enabled><locked>FALSE</locked></track>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4"><sequence id="blockout-seq"><name>${esc(seqName)}</name><duration>${p.duration}</duration>${rate}` +
    `<timecode>${rate}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode>` +
    `<media><video><format><samplecharacteristics>${rate}<width>${p.width}</width><height>${p.height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format>` +
    `<track>${vTrack}<enabled>TRUE</enabled><locked>FALSE</locked></track></video>` +
    `<audio>${aTracks.join('')}</audio></media></sequence></xmeml>\n`;
}

/** What the window needs to draw the presenter track: the presenter laid out, its joins and subtitles. */
export function presenterView(p) {
  layout(p);
  const { sources, words, ...rest } = p;
  return {
    ...rest,
    sources: Object.fromEntries(Object.entries(sources).map(([id, s]) => [id, { id, name: s.name, path: s.path, camera: s.camera, durationFrames: s.durationFrames, hasVideo: s.hasVideo, fps: realFps(s.rate || p.rate) }])),
    pieces: p.pieces.map((pc) => ({ ...pc, words: wordsIn(p, pc).map((w) => ({ text: w.text, start: w.start, end: w.end })) })),
    joins: joins(p),
    captions: captions(p),
  };
}
