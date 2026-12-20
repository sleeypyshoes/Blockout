#!/usr/bin/env node
// Command-line version of Blockout, for people who prefer a terminal and for testing.
//   blockout --script captions.srt --timeline synced.xml --broll D:\Broll --out D:\Draft --archive --film
import { parseArgs } from 'node:util';
import { makePlan, exportProject, openPresenter } from '../src/core/pipeline.js';
import { captions } from '../src/core/presenter.js';

const { values: a } = parseArgs({ options: {
  script: { type: 'string' }, session: { type: 'string' }, presenter: { type: 'string' }, timeline: { type: 'string' }, broll: { type: 'string' }, templates: { type: 'string' },
  out: { type: 'string' }, brief: { type: 'string' }, archive: { type: 'boolean' }, film: { type: 'boolean' },
  sources: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' }, 'base-url': { type: 'string' },
  ffprobe: { type: 'string' }, help: { type: 'boolean' },
} });
if (a.help || !(a.script || a.session || a.presenter) || !a.out) {
  console.log(`Blockout: build a draft B-roll timeline from a script.

  --session <folder>  a PiPrompter session: its Cutdown becomes the presenter track
  --presenter <file>  or a synced timeline (FCP7 XML) whose first video track becomes the presenter track
  --script <file>     captions (.srt/.vtt), Whisper .json, or a plain .txt script
                      (with --presenter: subtitles timed to that timeline)
  --out <folder>      where to save the draft                                       (required)
  Give --session, --presenter or --script.
  --timeline <file>   your synced timeline as FCP7 XML; Blockout adds tracks above it
  --broll <folder>    switch on B-roll search in this folder
  --templates <folder> switch on template graphics from this folder
  --archive           switch on archive search    --sources wikimedia,loc,nasa,internetArchive
  --film              switch on "shots to film" suggestions
  --provider <name>   anthropic | openai | gemini | ollama | custom   (default: no AI)
  --model <name>  --base-url <url>
  The API key is read from BLOCKOUT_API_KEY (or ANTHROPIC_API_KEY for Claude).`);
  process.exit(a.help ? 0 : 1);
}
const provider = a.provider || 'none';
const input = {
  transcriptPath: a.script, timelinePath: a.timeline, libraryDir: a.broll, templatesDir: a.templates, outDir: a.out, brief: a.brief,
  features: { library: !!a.broll, archive: !!a.archive, film: !!a.film, graphics: !!a.templates },
  archiveSources: a.sources ? a.sources.split(',') : undefined,
  ai: { provider, model: a.model, baseUrl: a['base-url'], apiKey: process.env.BLOCKOUT_API_KEY || (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : undefined) },
};
try {
  const log = (m) => console.log('  ' + m);
  let presenter = null;
  if (a.session || a.presenter) {
    log('Opening the presenter track');
    presenter = await openPresenter(a.session ? { kind: 'piprompter', path: a.session } : { kind: 'xml', path: a.presenter, captionsPath: a.script });
    for (const w of presenter.warnings) console.log('! ' + w);
    Object.assign(input, { segments: captions(presenter), fps: presenter.fps, transcriptPath: undefined, timelinePath: undefined });
  }
  const project = await makePlan(input, { onProgress: log });
  if (presenter) { project.presenter = presenter; project.fps = presenter.fps; }
  const res = await exportProject(project, { onProgress: log, ffprobe: a.ffprobe });
  for (const w of [...project.warnings, ...res.warnings]) console.log('! ' + w);
  console.log(`\nDraft saved to ${res.outDir}`);
  console.log(`  ${res.count.broll} B-roll, ${res.count.archive} archive placed, ${res.count.archiveLinks} archive links, ${res.count.graphic} graphics, ${res.count.film} shots to film, ${res.markers} markers`);
  for (const f of Object.values(res.files)) console.log('  ' + f);
} catch (e) { console.error('Blockout stopped: ' + e.message); process.exit(1); }
