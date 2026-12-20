// Opens a PiPrompter session folder as a presenter track.
//
// PiPrompter has written three layouts. The first, flat one (after Conform in Autocue Edit) holds:
//   <stamp>_cutdown.xml      the chosen take of each line, in script order: the presenter track
//   <stamp>_synced.xml       each camera clip where it sits in sync, one video track per camera
//   <stamp>_conform.txt      which camera shot which clip
//   <clip>.srt               one per camera clip: each take found in it, timed to the clip
//   <stamp>.srt              the cut's subtitles
//   lines_<stamp>.jsonl      every take, with word timings and what was heard
//   session_<stamp>.json     the script, the takes and the camera roll events
//
// Newer sessions put the same things in folders, named after the script:
//   XML/<name> - Cutdown.xml, XML/<name> - Synced.xml, XML/<name> - Cutdown.srt
//   MIsc/Session/session_<stamp>.json and lines_<stamp>.jsonl, MIsc/Subtitles/<clip>.srt, MIsc/Report.txt
// and a voiceover (sound only) holds <name> - Audition.xml (its Cutdown), <name>.srt and Session/.
// The files are found by name wherever they sit, and media is relinked to where the folder is now.
//
// Nothing is transcribed: the words come from PiPrompter.

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { presenterFromXml, readSequence, attachTimelineCaptions, spreadWords, layout, pathToUrl } from './presenter.js';
import { parseCaptions } from './transcript.js';

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function readText(file) {
  try { return (await readFile(file, 'utf8')).replace(/^\ufeff/, ''); } catch { return null; }
}

/** Every file under the folder, a few levels down, as paths relative to it with forward slashes. */
async function listFiles(folder, depth = 4) {
  const out = [];
  const walk = async (dir, rel, d) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (e) { if (!rel) throw e; return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (d > 0 && !/auto-save|^proxy$/i.test(e.name)) await walk(path.join(dir, e.name), r, d - 1); } else out.push(r);
    }
  };
  await walk(folder, '', depth);
  return out;
}

/** Finds the session's files by their names. Returns full paths, or '' where a file is missing. */
export async function findSessionFiles(folder) {
  let names;
  try { names = await listFiles(folder); } catch { throw new Error(`Could not open the folder ${folder}.`); }
  const base = (n) => n.split('/').pop();
  // Prefer the shallowest match, then the first by name.
  const pickAll = (re) => names.filter((n) => re.test(base(n))).sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const full = (n) => (n ? path.join(folder, ...n.split('/')) : '');
  const sessions = pickAll(/^session_.+\.json$/i);
  const sessionDirs = [...new Set(sessions.map((n) => n.split('/').slice(0, -1).join('/')))];
  const session = sessions[0] || '';
  const stamp = session ? base(session).replace(/^session_|\.json$/gi, '') : '';
  const cutdown = pickAll(/_cutdown\.xml$/i)[0] || pickAll(/ - cutdown\.xml$/i)[0] || pickAll(/ - audition\.xml$/i)[0] || '';
  // The script's name, as the newer layouts use it in their file names.
  const title = cutdown ? base(cutdown).replace(/( - (cutdown|audition)|_cutdown)\.xml$/i, '') : '';
  const cutSrt = names.find((n) => stamp && base(n).toLowerCase().endsWith(`${stamp}.srt`.toLowerCase()) && !/^C/.test(base(n)) && !n.includes('/Subtitles/'))
    || pickAll(/ - cutdown\.srt$/i)[0]
    || (title && names.find((n) => base(n).toLowerCase() === `${title}.srt`.toLowerCase()))
    || '';
  return {
    folder, stamp, title, names, sessionDirs,
    session: full(session),
    lines: full(pickAll(/^lines_.+\.jsonl$/i)[0]),
    cutdown: full(cutdown),
    synced: full(pickAll(/_synced\.xml$/i)[0] || pickAll(/ - synced\.xml$/i)[0]),
    conform: full(pickAll(/_conform\.txt$/i)[0] || pickAll(/^report\.txt$/i)[0]),
    cutSrt: full(cutSrt),
    /** A camera clip's own subtitles, found by the clip's name. */
    clipSrt: (clip) => full(names.find((n) => base(n).toLowerCase() === `${clip.replace(/\.[^.]+$/, '')}.srt`.toLowerCase())),
    /** A media file by its name, for relinking. */
    media: (name) => full(names.find((n) => base(n).toLowerCase() === String(name).toLowerCase())),
  };
}

/** Points each source at its file in this folder when the path in the XML is relative or no longer there. */
function relink(presenter, files) {
  let moved = 0, missing = [];
  for (const s of Object.values(presenter.sources)) {
    const absolute = /^([A-Za-z]:[\\/]|\/)/.test(s.path);
    if (absolute && existsSync(s.path)) continue;
    const found = files.media(s.name || path.basename(s.path));
    if (!found) { missing.push(s.name); continue; }
    s.path = found;
    s.xml = s.xml.replace(/<pathurl>[^<]*<\/pathurl>/, `<pathurl>${pathToUrl(found)}</pathurl>`);
    moved++;
  }
  return { moved, missing };
}

/** "Camera A, C20261204_0021.MP4: 13 takes" lines from the conform report: file name to camera. */
export function parseConform(text) {
  const map = {};
  for (const m of String(text || '').matchAll(/^\s*Camera\s+([^,]+),\s*(.+?):/gim)) map[m[2].trim().toLowerCase()] = m[1].trim();
  return map;
}

export function parseLines(text) {
  return String(text || '').split(/\r?\n/).filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/**
 * Opens a session folder. Returns { presenter, session, files, warnings }.
 * The presenter's pieces carry the line, take, script text and what was heard.
 */
export async function openPiPrompterSession(folder) {
  const files = await findSessionFiles(folder);
  if (files.sessionDirs.length > 1) {
    const names = files.sessionDirs.map((d) => d.split('/')[0]).filter((v, i, a) => a.indexOf(v) === i);
    throw new Error(`This folder holds ${names.length} PiPrompter sessions. Choose one of them: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ' and more' : ''}.`);
  }
  if (!files.cutdown) {
    throw new Error(files.session
      ? 'This PiPrompter session has no Cutdown XML yet. Run Conform in Autocue Edit, then open the folder again.'
      : 'This folder does not look like a PiPrompter session. Choose the folder that holds session_<date>.json and the Cutdown XML.');
  }
  const warnings = [];
  const presenter = presenterFromXml(await readFile(files.cutdown, 'utf8'), { kind: 'piprompter', path: files.cutdown });
  presenter.origin.folder = folder;
  warnings.push(...presenter.warnings);
  const { missing } = relink(presenter, files);
  if (missing.length) warnings.push(`${missing.length === 1 ? 'One file was' : `${missing.length} files were`} not found in the session folder (${missing.slice(0, 3).join(', ')}). Your editor will ask where ${missing.length === 1 ? 'it is' : 'they are'}.`);

  let session = null;
  if (files.session) { try { session = JSON.parse(await readText(files.session)); } catch { warnings.push('The session file could not be read, so the script is missing.'); } }
  const takes = parseLines(await readText(files.lines));
  if (session?.name) presenter.name = `${session.name} (${files.stamp})`;

  // Cameras: the conform report says which camera shot each clip. Without it, the synced
  // timeline's tracks do (one track per camera). Without either, each XML track is a camera.
  const byName = (name) => Object.values(presenter.sources).find((s) => s.name.toLowerCase() === String(name).toLowerCase());
  const cams = parseConform(await readText(files.conform));
  const camNames = (session?.cameras || []).map((c) => c.name);
  let synced = null;
  if (files.synced) { try { synced = readSequence(await readFile(files.synced, 'utf8')); } catch (e) { warnings.push(`The synced timeline could not be read: ${e.message}`); } }
  if (synced) {
    // Where each camera clip sits in sync, matched to the Cutdown's files by name.
    presenter.sync = [];
    synced.video.forEach((clips, t) => clips.forEach((c) => {
      const s = synced.sources[c.src];
      const mine = s && byName(s.name);
      if (!mine) return;
      presenter.sync.push({ angle: t + 1, src: mine.id, recStart: c.start, recEnd: c.end, in: c.in });
      if (!cams[mine.name.toLowerCase()]) cams[mine.name.toLowerCase()] = camNames[t] || `V${t + 1}`;
    }));
  }
  for (const s of Object.values(presenter.sources)) {
    const cam = cams[s.name.toLowerCase()];
    if (cam) s.camera = cam;
  }

  // Script text and what was heard, for each piece.
  const takeOf = (line, take) => takes.find((t) => t.sentence === line && t.take === take);
  for (const pc of presenter.pieces) {
    const t = pc.line != null ? takeOf(pc.line, pc.take) : null;
    if (t) { pc.script = t.text || ''; pc.heard = t.heard || ''; }
  }

  // Words: each camera clip's SRT has one subtitle per take it holds, timed to the clip.
  // The take's word timings (from the prompter) then place every word inside it.
  let placed = 0;
  for (const s of Object.values(presenter.sources)) {
    if (!s.hasVideo) continue;
    const srt = await readText(files.clipSrt(s.name));
    if (!srt) continue;
    const fps = presenter.fps;
    const free = new Set(takes);
    for (const cue of parseCaptions(srt)) {
      const t = [...free].find((x) => norm(x.heard) === norm(cue.text)) || [...free].find((x) => norm(x.text) === norm(cue.text));
      if (t) free.delete(t);
      const words = t && Array.isArray(t.words) && t.words.length ? t.words : null;
      if (words) {
        // Word times are milliseconds from the start of the take, which is where the subtitle starts.
        // PiPrompter's words are what the recogniser heard, so the subtitle text is used where they agree in number.
        const shown = cue.text.split(/\s+/).filter(Boolean);
        const useShown = shown.length === words.length;
        words.forEach(([w, a, b], i) => presenter.words.push({
          src: s.id, from: (cue.start + Math.max(0, a) / 1000) * fps, to: (cue.start + Math.max(a, b) / 1000) * fps,
          text: useShown ? shown[i] : w, line: t.sentence, take: t.take,
        }));
      } else {
        for (const w of spreadWords(cue.text, cue.start * fps, cue.end * fps)) presenter.words.push({ src: s.id, ...w, ...(t ? { line: t.sentence, take: t.take } : {}) });
      }
      placed++;
    }
  }
  if (!placed && files.cutSrt) {
    // No clip subtitles: fall back to the cut's own SRT, which is timed to the Cutdown as delivered.
    attachTimelineCaptions(presenter, parseCaptions(await readText(files.cutSrt)));
    placed = presenter.words.length;
  }
  if (!placed) warnings.push('No subtitles were found in this session, so the presenter track has no words under it.');

  // What was found in the folder, for the window to show.
  const rel = (f) => (f ? path.relative(folder, f).replace(/\\/g, '/') : '');
  presenter.origin.found = {
    cutdown: rel(files.cutdown), synced: rel(files.synced), subtitles: placed ? (presenter.words.some((w) => w.take != null) ? 'word timings from the prompter' : rel(files.cutSrt)) : '',
    script: rel(files.session), takes: takes.length,
    media: Object.values(presenter.sources).filter((s) => existsSync(s.path)).length, mediaTotal: Object.keys(presenter.sources).length,
  };
  presenter.script = session?.text || '';
  presenter.warnings = [...new Set(warnings)];
  return { presenter: layout(presenter), session, files, warnings: presenter.warnings };
}
