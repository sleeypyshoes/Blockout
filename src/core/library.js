// "B-roll folder" search. Runs entirely on this computer: nothing is uploaded.
//
// Phase one matches on words: file names, folder names, and optional notes
// files. A notes file is a .txt next to a clip with the same name
// (drone_harbour.mp4 + drone_harbour.txt) holding a description or keywords.
// So a tidy folder structure such as  B-roll/Factory/soldering closeup.mp4
// already searches well.

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { tokens } from './text.js';
import { VIDEO_EXT, IMAGE_EXT } from './mediainfo.js';

export async function scanLibrary(root, { maxFiles = 20000 } = {}) {
  root = path.resolve(root);
  const clips = [];
  async function walk(dir) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((e) => e.name.toLowerCase()));
    for (const e of entries) {
      if (clips.length >= maxFiles) return;
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(full); continue; }
      const ext = path.extname(e.name).toLowerCase();
      const isVideo = VIDEO_EXT.has(ext), isImage = IMAGE_EXT.has(ext);
      if (!isVideo && !isImage) continue;
      const rel = path.relative(root, full);
      let notes = '';
      const noteName = e.name.slice(0, -ext.length) + '.txt';
      if (names.has(noteName.toLowerCase())) {
        try { notes = (await readFile(path.join(dir, noteName), 'utf8')).slice(0, 2000); } catch { /* ignore */ }
      }
      clips.push({ path: full, rel, name: e.name, kind: isVideo ? 'video' : 'image', notes,
        words: new Set(tokens(rel.slice(0, -ext.length) + ' ' + notes)) });
    }
  }
  if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error(`The B-roll folder was not found: ${root}`);
  await walk(root);
  // Rare words count for more than common ones (a folder called "B-roll" matches everything).
  const df = new Map();
  for (const c of clips) for (const w of c.words) df.set(w, (df.get(w) || 0) + 1);
  const idf = (w) => Math.log(1 + clips.length / (df.get(w) || 0.5));
  return { root, clips, idf };
}

/** Best matching clips for a list of search phrases. `used` holds paths already placed, which are ranked lower. */
export function searchLibrary(lib, phrases, { limit = 3, used = new Set() } = {}) {
  const q = [...new Set(phrases.flatMap((p) => tokens(p)))];
  if (!q.length) return [];
  const total = q.reduce((s, w) => s + lib.idf(w), 0) || 1;
  const hits = [];
  for (const clip of lib.clips) {
    let s = 0; const matched = [];
    for (const w of q) if (clip.words.has(w)) { s += lib.idf(w); matched.push(w); }
    if (!matched.length) continue;
    let score = s / total;
    if (used.has(clip.path)) score *= 0.4;
    hits.push({ clip, score, matched });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}
