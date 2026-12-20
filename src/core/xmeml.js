// Writes the draft timeline as FCP7 XML (xmeml), which Premiere Pro and
// DaVinci Resolve both import. If the user supplied their synced timeline
// (for example from AnySync), Blockout leaves every existing track untouched
// and adds its own tracks above, plus markers. Otherwise it makes a new sequence.

import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import path from 'node:path';

export function pathToUrl(p) {
  const norm = p.replace(/\\/g, '/');
  const parts = norm.split('/').filter((s, i) => s !== '' || i === 0);
  const enc = parts.filter(Boolean).map((seg) => encodeURIComponent(seg).replace(/%3A/g, '%3a'));
  return 'file://localhost/' + enc.join('/');
}

export const kids = (el, name) => Array.from(el.childNodes).filter((n) => n.nodeType === 1 && n.nodeName === name);
export const kid = (el, name) => kids(el, name)[0];

export function readRate(el) {
  const r = el && kid(el, 'rate');
  if (!r) return null;
  return { timebase: parseInt(kid(r, 'timebase')?.textContent || '25', 10), ntsc: /true/i.test(kid(r, 'ntsc')?.textContent || '') };
}
export const realFps = (rate) => (rate.ntsc ? (rate.timebase * 1000) / 1001 : rate.timebase);

export function rateFromFps(fps) {
  const tb = Math.round(fps);
  return { timebase: tb, ntsc: Math.abs(fps - (tb * 1000) / 1001) < 0.01 && tb !== fps };
}

/** Reads frame rate, size and track count from an existing xmeml timeline. */
export function inspectTimeline(xml) {
  const doc = new DOMParser({ onError: () => {} }).parseFromString(xml, 'text/xml');
  const root = doc.documentElement;
  if (!root || root.nodeName !== 'xmeml') throw new Error('This is not an FCP7 / Premiere XML timeline (it does not start with <xmeml>). In Premiere use File > Export > Final Cut Pro XML.');
  const seq = root.getElementsByTagName('sequence')[0];
  if (!seq) throw new Error('No sequence was found in this XML file.');
  const video = kid(kid(seq, 'media') || seq, 'video');
  if (!video) throw new Error('The sequence in this XML file has no video section.');
  const sc = kid(kid(video, 'format') || video, 'samplecharacteristics');
  return {
    doc, seq, video,
    name: kid(seq, 'name')?.textContent || 'Sequence',
    rate: readRate(seq) || { timebase: 25, ntsc: false },
    width: parseInt(sc && kid(sc, 'width')?.textContent, 10) || 1920,
    height: parseInt(sc && kid(sc, 'height')?.textContent, 10) || 1080,
    videoTracks: kids(video, 'track').length,
    durationFrames: parseInt(kid(seq, 'duration')?.textContent || '0', 10),
  };
}

function blankTimeline({ name, fps, width, height }) {
  const r = rateFromFps(fps);
  const rate = `<rate><timebase>${r.timebase}</timebase><ntsc>${r.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4"><sequence id="blockout-seq"><name>${name.replace(/[<&>]/g, ' ')}</name><duration>0</duration>${rate}` +
    `<timecode>${rate}<string>00:00:00:00</string><frame>0</frame><displayformat>NDF</displayformat></timecode>` +
    `<media><video><format><samplecharacteristics>${rate}<width>${width}</width><height>${height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format><track></track></video><audio></audio></media></sequence></xmeml>`;
  return inspectTimeline(xml);
}

/**
 * placements: [{ track: 'cover' | 'alt1' | 'alt2' ... | 'graphics', enabled?, startSec, endSec, name, path, mediaKind: 'video'|'image',
 *                durationSec?, fps?, width?, height? }]
 * markers:    [{ atSec, name, comment }]
 * Returns { xml, tracks: { cover, graphics }, fps, placed }.
 */
export function buildTimeline({ baseXml, name = 'Blockout draft', fps = 25, width = 1920, height = 1080, placements = [], markers = [] }) {
  const tl = baseXml ? inspectTimeline(baseXml) : blankTimeline({ name, fps, width, height });
  const { doc, seq, video } = tl;
  const seqFps = realFps(tl.rate);
  const el = (tag, text) => { const e = doc.createElement(tag); if (text !== undefined) e.appendChild(doc.createTextNode(String(text))); return e; };
  const rateEl = (r) => { const e = el('rate'); e.appendChild(el('timebase', r.timebase)); e.appendChild(el('ntsc', r.ntsc ? 'TRUE' : 'FALSE')); return e; };
  const toFrame = (sec) => Math.round(sec * seqFps);

  if (baseXml) { const n = kid(seq, 'name'); if (n) n.textContent = `${tl.name} + Blockout draft`; }

  const tracks = {};
  let uid = 0, maxEnd = tl.durationFrames, placed = 0;
  // Bottom to top: the cover track, then one track per level of alternatives, then graphics.
  const alts = [...new Set(placements.map((p) => p.track).filter((t) => /^alt\d+$/.test(t)))].sort((a, b) => +a.slice(3) - +b.slice(3));
  for (const trackName of ['cover', ...alts, 'graphics']) {
    const items = placements.filter((p) => p.track === trackName).sort((a, b) => a.startSec - b.startSec);
    if (!items.length) continue;
    const track = el('track');
    let cursor = 0;
    for (const p of items) {
      const start = Math.max(toFrame(p.startSec), cursor);
      let end = toFrame(p.endSec);
      const isStill = p.mediaKind === 'image';
      const fileRate = isStill || !p.fps ? tl.rate : rateFromFps(p.fps);
      const fileFps = realFps(fileRate);
      let fileFrames, inF, outF;
      if (isStill) {
        // Stills have no real length. This is the layout Premiere itself writes for a still.
        fileFrames = 1080000; inF = 107892; outF = inF + (end - start);
      } else {
        fileFrames = Math.max(1, Math.floor((p.durationSec || (p.endSec - p.startSec)) * fileFps));
        const want = Math.round(((end - start) / seqFps) * fileFps);
        const use = Math.min(want, fileFrames);
        if (use < want) end = start + Math.round((use / fileFps) * seqFps); // clip is shorter than the gap
        inF = Math.floor((fileFrames - use) / 2); // take the middle of the shot
        outF = inF + use;
      }
      if (end <= start) continue;
      uid += 1;
      const ci = el('clipitem'); ci.setAttribute('id', `blockout-clip-${uid}`);
      ci.appendChild(el('name', p.name));
      ci.appendChild(el('enabled', p.enabled === false ? 'FALSE' : 'TRUE')); // alternatives go in switched off
      ci.appendChild(el('duration', fileFrames));
      ci.appendChild(rateEl(fileRate));
      ci.appendChild(el('start', start)); ci.appendChild(el('end', end));
      ci.appendChild(el('in', inF)); ci.appendChild(el('out', outF));
      if (isStill) ci.appendChild(el('stillframe', 'TRUE'));
      const file = el('file'); file.setAttribute('id', `blockout-file-${uid}`);
      file.appendChild(el('name', path.basename(p.path.replace(/\\/g, '/'))));
      file.appendChild(el('pathurl', pathToUrl(p.path)));
      file.appendChild(rateEl(fileRate));
      file.appendChild(el('duration', isStill ? 2 : fileFrames));
      const media = el('media'), v = el('video'), sc = el('samplecharacteristics');
      if (isStill) v.appendChild(el('duration', 2));
      sc.appendChild(rateEl(fileRate));
      sc.appendChild(el('width', p.width || tl.width)); sc.appendChild(el('height', p.height || tl.height));
      sc.appendChild(el('pixelaspectratio', 'square'));
      v.appendChild(sc); media.appendChild(v); file.appendChild(media); ci.appendChild(file);
      if (p.comment) { const c = el('comments'); c.appendChild(el('mastercomment1', p.comment)); ci.appendChild(c); }
      track.appendChild(ci);
      cursor = end; maxEnd = Math.max(maxEnd, end); placed += 1;
    }
    track.appendChild(el('enabled', 'TRUE')); track.appendChild(el('locked', 'FALSE'));
    video.appendChild(track);
    tracks[trackName] = kids(video, 'track').length;
  }

  for (const m of [...markers].sort((a, b) => a.atSec - b.atSec)) {
    const mk = el('marker');
    mk.appendChild(el('comment', m.comment || ''));
    mk.appendChild(el('name', m.name));
    mk.appendChild(el('in', toFrame(m.atSec)));
    mk.appendChild(el('out', -1));
    seq.appendChild(mk);
    maxEnd = Math.max(maxEnd, toFrame(m.atSec) + 1);
  }
  const d = kid(seq, 'duration'); if (d) d.textContent = String(maxEnd);

  let xml = new XMLSerializer().serializeToString(doc);
  if (!xml.startsWith('<?xml')) xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + xml;
  return { xml, tracks, fps: seqFps, placed };
}
