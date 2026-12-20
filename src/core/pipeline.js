// Ties the modules together in two steps so the editor can review in between:
//   makePlan      - read the script, plan the shots, gather candidates. Nothing is downloaded or written.
//   exportProject - download the chosen archive pictures and write the timeline XML and reports.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { parseTranscript, buildBeats } from './transcript.js';
import { scanLibrary, searchLibrary } from './library.js';
import { searchArchive, downloadCandidate } from './archive.js';
import { loadTemplates } from './templates.js';
import { planWithAi, planWithKeywords, allowedKinds, KINDS } from './plan.js';
import { inspectTimeline, buildTimeline, realFps } from './xmeml.js';
import { probe } from './mediainfo.js';
import { csv, timecode } from './text.js';
import { presenterFromXml, presenterToXml, attachTimelineCaptions, captions, captionsToSrt, layout } from './presenter.js';
import { openPiPrompterSession } from './piprompter.js';

export const DEFAULT_FEATURES = { library: true, archive: false, film: true, graphics: false };

async function mapLimit(list, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) { const n = i++; await fn(list[n], n); }
  }));
}

/**
 * Opens the presenter track (the spine of the timeline).
 *   kind 'piprompter': path is a PiPrompter session folder; its Cutdown becomes the presenter track.
 *   kind 'xml':        path is a synced timeline (AnySync, PiPrompter or any FCP7 XML); its first
 *                      video track becomes the presenter track. captionsPath, if given, is an SRT or
 *                      VTT timed to that timeline, which becomes the words under it.
 * Returns the presenter, with a warnings list on it.
 */
export async function openPresenter({ kind, path: p, captionsPath, track = 1 }) {
  if (!p) throw new Error(kind === 'piprompter' ? 'Choose a PiPrompter session folder first.' : 'Choose a synced timeline XML first.');
  if (kind === 'piprompter') return (await openPiPrompterSession(p)).presenter;
  const presenter = presenterFromXml(await readFile(p, 'utf8'), { kind: 'xml', path: p, track });
  if (captionsPath) {
    const { segments, estimated } = parseTranscript(await readFile(captionsPath, 'utf8'), captionsPath);
    if (estimated) presenter.warnings.push('The script has no timings, so it was not laid under the presenter track. Use subtitles (.srt) exported from this timeline.');
    else attachTimelineCaptions(presenter, segments);
  }
  return presenter;
}

export async function makePlan(input, { onProgress = () => {}, fetchFn = fetch } = {}) {
  const features = { ...DEFAULT_FEATURES, ...input.features };
  const warnings = [];
  // With a presenter track, the words under the cut as it stands are the script.
  if (!input.transcriptPath && !input.segments) throw new Error('Choose a script or transcript file, or open a presenter track, first.');

  onProgress('Reading the script');
  const { segments, estimated } = input.segments ? { segments: input.segments, estimated: false } : parseTranscript(await readFile(input.transcriptPath, 'utf8'), input.transcriptPath);
  if (!segments.length) throw new Error('There are no words under the presenter track to plan from.');
  const beats = buildBeats(segments);
  if (estimated) warnings.push('This is a plain script with no timings, so shot positions are estimated from reading speed. For accurate positions, use a captions file (.srt) exported from your edit.');

  let fps = input.fps || 25, timelineName = null;
  if (input.segments) { /* fps comes with the presenter track */ } else if (input.timelinePath) {
    const tl = inspectTimeline(await readFile(input.timelinePath, 'utf8'));
    fps = realFps(tl.rate); timelineName = tl.name;
  }

  let templates = [];
  if (features.graphics) {
    if (input.templatesDir) templates = await loadTemplates(input.templatesDir);
    if (!templates.length) warnings.push('Template graphics are switched on, but no templates were found, so no graphics were planned.');
  }

  let lib = null;
  if (features.library) {
    if (input.libraryDir) {
      onProgress('Indexing your B-roll folder');
      lib = await scanLibrary(input.libraryDir);
      if (!lib.clips.length) warnings.push('No video or picture files were found in the B-roll folder.');
    } else warnings.push('B-roll search is switched on, but no B-roll folder was chosen.');
  }

  const allowed = allowedKinds(features, { hasLibrary: !!lib && lib.clips.length > 0, templates });
  const ai = input.ai && input.ai.provider && input.ai.provider !== 'none' ? { ...input.ai, fetchFn: input.ai.fetchFn } : null;
  let items;
  if (!allowed.length) {
    warnings.push('Nothing is switched on that could be planned, so every beat stays on the presenter.');
    items = planWithKeywords(beats, { allowed, templates });
  } else if (ai) {
    items = await planWithAi(beats, { allowed, templates, ai, brief: input.brief, onProgress });
  } else {
    onProgress('Planning shots by keyword');
    items = planWithKeywords(beats, { allowed, templates });
  }

  // Gather candidates. If the first idea finds nothing, fall down the chain:
  // your B-roll, then archive, then a suggestion to film it.
  const used = new Set();
  const archiveErrors = new Set();
  const findLibrary = (item) => searchLibrary(lib, [...item.searchTerms, item.description], { used }).map((h) => ({
    source: 'Your B-roll', kind: h.clip.kind, title: h.clip.rel, path: h.clip.path,
    score: Math.round(h.score * 100) / 100, matched: h.matched, flags: [],
  }));
  const findArchive = async (item) => {
    // A link that only opens a search (YouTube without a key) is kept, but does not count as a find.
    let links = [];
    for (const q of item.searchTerms.slice(0, 2)) {
      const { candidates, errors } = await searchArchive(q, { sources: input.archiveSources, minWidth: input.minWidth, fetchFn, keys: input.sourceKeys, limit: 4 });
      errors.forEach((e) => archiveErrors.add(e));
      if (candidates.some((c) => !c.searchLink)) return candidates;
      if (!links.length) links = candidates;
    }
    return links;
  };

  for (const item of items) { item.candidates = []; item.selected = -1; item.note = ''; }
  // B-roll first, in order, so clips are not repeated more than needed.
  for (const item of items) {
    if (item.kind !== 'broll') continue;
    item.candidates = findLibrary(item);
    if (item.candidates.length) { item.selected = 0; used.add(item.candidates[0].path); }
    else if (allowed.includes('archive')) { item.kind = 'archive'; item.note = 'Nothing in your B-roll folder matched, so archive was searched instead.'; }
    else if (allowed.includes('film')) { item.kind = 'film'; item.note = 'Nothing in your B-roll folder matched, so this became a shot to film.'; }
    else { item.kind = 'none'; item.note = 'Nothing in your B-roll folder matched.'; }
  }
  const archiveItems = items.filter((it) => it.kind === 'archive');
  let done = 0;
  await mapLimit(archiveItems, 3, async (item) => {
    item.candidates = await findArchive(item);
    onProgress(`Searching archives (${++done} of ${archiveItems.length})`);
    // Start with the first thing that can go on the timeline ticked. Links are for the editor to tick.
    const real = item.candidates.filter((c) => !c.searchLink);
    if (real.length) {
      const first = item.candidates.findIndex((c) => c.kind !== 'video-link');
      item.selected = first >= 0 ? first : item.candidates.indexOf(real[0]);
    } else if (item.candidates.length) item.note = (item.note ? item.note + ' ' : '') + 'Nothing was found in the archives, only a link to search by hand.';
    else if (allowed.includes('film')) { item.kind = 'film'; item.note = (item.note ? item.note + ' ' : '') + 'No archive was found either, so this became a shot to film.'; }
    else { item.kind = 'none'; item.note = 'No archive was found for this line.'; }
  });
  for (const e of archiveErrors) warnings.push(`An archive source could not be searched. ${e}`);
  // Each item starts out covering its script line. The editor can then move or stretch it on the timeline.
  for (const item of items) { const b = beats.find((x) => x.id === item.beat); item.start = b.start; item.end = b.end; }

  return {
    app: 'Blockout', version: 1, createdAt: new Date().toISOString(),
    input: { ...input, segments: undefined, sourceKeys: undefined, ai: ai ? { provider: ai.provider, model: ai.model || '' } : { provider: 'none' }, features },
    planner: ai ? 'ai' : 'keywords', estimatedTiming: estimated, fps, timelineName, allowed, templates, beats, items, warnings,
  };
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'item';

export async function exportProject(project, { outDir, onProgress = () => {}, fetchFn = fetch, ffprobe } = {}) {
  // A project can be just a presenter track, with nothing planned yet.
  const input = project.input || {};
  project = { beats: [], items: [], templates: [], ...project };
  outDir = outDir || input.outDir;
  if (!outDir) throw new Error('Choose a folder to save the draft into.');
  outDir = path.resolve(outDir);
  await mkdir(outDir, { recursive: true });
  const beatOf = new Map(project.beats.map((b) => [b.id, b]));
  const fps = project.fps;
  const placements = [], markers = [], warnings = [];
  const rights = [['Timecode', 'Used as', 'Title', 'Source', 'Licence (as stated by source)', 'Credit', 'Source page', 'Saved file', 'Flags']];
  const shots = [['Timecode', 'Length (s)', 'Shot to film', 'Script line', 'Why']];
  const gfx = [['Timecode', 'Template', 'Template file', 'Field', 'Text', 'Placed on timeline']];
  const count = { broll: 0, archive: 0, archiveLinks: 0, graphic: 0, film: 0, alternatives: 0 };

  for (const item of project.items) {
    if (item.kind === 'none') continue;
    const line = beatOf.get(item.beat);
    // Where the editor put it on the timeline, which may differ from the script line it came from.
    const beat = { text: line.text, start: item.start ?? line.start, end: item.end ?? line.end };
    const tc = timecode(beat.start, fps);
    // The editor may tick several candidates for one spot. The first goes on the cover track;
    // the rest are stacked above it, switched off, as alternatives to try in the edit.
    const picks = (Array.isArray(item.picks) ? item.picks : [item.selected]).filter((i) => item.candidates?.[i]);
    const chosen = item.candidates?.[picks[0]];
    const others = (item.candidates || []).filter((_, i) => !picks.includes(i))
      .map((c) => c.path || c.pageUrl || c.title).slice(0, 3);
    const tail = [item.reason, item.note, picks.length > 1 ? `${picks.length - 1} alternative${picks.length > 2 ? 's' : ''} stacked above, switched off.` : '',
      others.length ? `Also found: ${others.join(' | ')}` : ''].filter(Boolean).join(' ');
    const trackFor = (n) => (n === 0 ? { track: 'cover' } : { track: `alt${n}`, enabled: false });
    count.alternatives += Math.max(0, picks.length - 1);

    if (item.kind === 'broll' && chosen) {
      for (const [n, i] of picks.entries()) {
        const c = item.candidates[i];
        const info = c.kind === 'video' ? await probe(c.path, { ffprobe }) : {};
        if (c.kind === 'video' && !info.durationSec) warnings.push(`Could not read the length of ${c.title}. It was placed assuming it is long enough.`);
        placements.push({ ...trackFor(n), startSec: beat.start, endSec: beat.end, name: path.basename(c.path), path: c.path, mediaKind: c.kind, ...info });
      }
      markers.push({ atSec: beat.start, name: `B-ROLL: ${item.description}`.slice(0, 120), comment: tail });
      count.broll++;
    } else if (item.kind === 'archive' && chosen) {
      let placedOne = false, level = 0;
      for (const [n, i] of picks.entries()) {
        const c = item.candidates[i];
        let saved = '';
        if (c.kind === 'image' || c.kind === 'video') {
          onProgress(`Downloading archive: ${c.title}`);
          try {
            saved = await downloadCandidate(c, path.join(outDir, 'archive'), `${String(item.beat).padStart(3, '0')}_${slug(c.title)}${n ? `_alt${n}` : ''}`, { fetchFn });
            const info = c.kind === 'video' ? { durationSec: c.durationSec, ...(await probe(saved, { ffprobe })) } : {};
            placements.push({ ...trackFor(level), startSec: beat.start, endSec: beat.end, name: path.basename(saved), path: saved, mediaKind: c.kind, width: c.width, height: c.height, ...info });
            if (level === 0) count.archive++;
            level++; placedOne = true;
          } catch (e) { warnings.push(e.message); }
        } else count.archiveLinks++;
        const used = saved ? (n === 0 ? 'Placed on timeline' : 'Alternative (switched off)') : c.kind === 'video-link' ? 'Link to open (not downloaded)' : 'Suggested (not downloaded)';
        rights.push([tc, used, c.title, c.source, c.licence, c.credit, c.pageUrl, saved, (c.flags || []).join('; ')]);
      }
      const credit = [chosen.source, chosen.licence, chosen.credit].filter(Boolean).join(' / ');
      const links = picks.map((i) => item.candidates[i]).filter((c) => c.kind === 'video-link').map((c) => c.pageUrl);
      markers.push({ atSec: beat.start, name: `ARCHIVE${placedOne ? '' : ' (to fetch)'}: ${chosen.title}`.slice(0, 120),
        comment: [credit, chosen.kind === 'video-link' ? '' : chosen.pageUrl, links.length ? `Links: ${links.join(' | ')}` : '', (chosen.flags || []).join(', '), tail].filter(Boolean).join(' ') });
    } else if (item.kind === 'graphic') {
      const t = project.templates.find((x) => x.id === item.templateId);
      if (!t) continue;
      const text = (item.fields || []).filter((f) => f.value).map((f) => `${f.name}: ${f.value}`).join(' / ');
      let placedGfx = false;
      if (t.placeable && t.path) {
        const info = t.mediaKind === 'video' ? await probe(t.path, { ffprobe }) : {};
        // A picture can be held for any length. A rendered animation cannot be stretched past its own length.
        const span = beat.end - beat.start;
        const len = t.mediaKind === 'image' ? span : Math.min(span, info.durationSec || t.seconds);
        if (len < span - 0.1) warnings.push(`"${t.name}" is ${len.toFixed(1)}s long, so it covers only part of the ${span.toFixed(1)}s you gave it at ${tc}.`);
        placements.push({ track: 'graphics', startSec: beat.start, endSec: beat.start + len, name: `GFX ${t.name}`, path: t.path, mediaKind: t.mediaKind, comment: text, ...info });
        placedGfx = true;
      }
      markers.push({ atSec: beat.start, name: `GRAPHIC: ${t.name}`.slice(0, 120), comment: [text, placedGfx ? '' : 'Apply this template by hand.', item.reason].filter(Boolean).join(' ') });
      for (const f of item.fields || []) gfx.push([tc, t.name, t.path || '', f.name, f.value, placedGfx ? 'Yes' : 'No']);
      count.graphic++;
    } else if (item.kind === 'film') {
      markers.push({ atSec: beat.start, name: `TO FILM: ${item.description}`.slice(0, 120), comment: [item.reason, item.note].filter(Boolean).join(' ') });
      shots.push([tc, (beat.end - beat.start).toFixed(1), item.description, beat.text, [item.reason, item.note].filter(Boolean).join(' ')]);
      count.film++;
    }
  }

  onProgress('Writing the timeline');
  const pres = project.presenter ? layout(project.presenter) : null;
  const fromPath = (p) => path.basename(p, path.extname(p)).replace(/(_cutdown| - cutdown| - audition)$/i, '');
  // With a presenter track, it is the sequence: the cut as it stands in Blockout, not the file it came from.
  const baseXml = pres ? presenterToXml(pres) : input.timelinePath ? await readFile(input.timelinePath, 'utf8') : null;
  const baseName = pres ? fromPath(pres.origin.path || pres.name) : input.timelinePath ? fromPath(input.timelinePath)
    : fromPath(input.transcriptPath || 'Blockout');
  const tl = buildTimeline({ baseXml, name: `${baseName} Blockout draft`, fps, width: input.width, height: input.height, placements, markers });

  const files = { timeline: path.join(outDir, `${baseName}_Blockout.xml`), project: path.join(outDir, 'blockout_project.json') };
  await writeFile(files.timeline, tl.xml);
  if (pres) {
    const cues = captions(pres);
    if (cues.length) { files.subtitles = path.join(outDir, `${baseName}_Blockout.srt`); await writeFile(files.subtitles, captionsToSrt(cues)); }
  }
  if (rights.length > 1) { files.rights = path.join(outDir, 'rights_report.csv'); await writeFile(files.rights, '\ufeff' + csv(rights)); }
  if (shots.length > 1) { files.shotList = path.join(outDir, 'shot_list.csv'); await writeFile(files.shotList, '\ufeff' + csv(shots)); }
  if (gfx.length > 1) { files.graphics = path.join(outDir, 'graphics.csv'); await writeFile(files.graphics, '\ufeff' + csv(gfx)); }
  await writeFile(files.project, JSON.stringify(project, null, 2));
  return { outDir, files, count, tracks: tl.tracks, markers: markers.length, warnings };
}

export { KINDS };
