import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranscript, buildBeats } from '../src/core/transcript.js';
import { scanLibrary, searchLibrary } from '../src/core/library.js';
import { searchArchive } from '../src/core/archive.js';
import { loadTemplates } from '../src/core/templates.js';
import { planWithKeywords, cleanItem } from '../src/core/plan.js';
import { buildTimeline, inspectTimeline, pathToUrl } from '../src/core/xmeml.js';
import { makePlan, exportProject } from '../src/core/pipeline.js';
import { fakeFetch } from './fixtures.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const S = (p) => path.join(root, 'sample', p);
const tmp = () => mkdtemp(path.join(os.tmpdir(), 'blockout-'));

test('captions become beats with real timings', async () => {
  const { segments, estimated } = parseTranscript(await readFile(S('microprocessors.srt'), 'utf8'), 'x.srt');
  assert.equal(estimated, false);
  const beats = buildBeats(segments);
  assert.equal(beats.length, 8);
  assert.deepEqual([beats[1].start, beats[1].end], [4.5, 10]);
});

test('a plain script gets estimated timings and skips stage directions', () => {
  const { segments, estimated } = parseTranscript('# Intro\n[music]\nHello there. This is a much longer second sentence about silicon chips and factories.', 'a.txt');
  assert.equal(estimated, true);
  assert.equal(segments.length, 2);
  assert.equal(segments[1].start, segments[0].end);
});

test('B-roll search matches file names, folders and notes files', async () => {
  const lib = await scanLibrary(S('broll'));
  assert.equal(lib.clips.length, 5);
  assert.match(searchLibrary(lib, ['silicon wafer in a cleanroom'])[0].clip.name, /wafer cleanroom/);
  assert.match(searchLibrary(lib, ['engineer coding at night'])[0].clip.name, /typing on laptop/); // only the notes file says this
  assert.equal(searchLibrary(lib, ['elephant']).length, 0);
});

test('archive results carry licence and credit, and low resolution is flagged and ranked last', async () => {
  const { candidates, errors } = await searchArchive('Intel 4004', { sources: ['wikimedia', 'loc', 'nasa', 'internetArchive'], fetchFn: fakeFetch() });
  assert.deepEqual(errors, []);
  assert.equal(candidates[0].title, 'Intel C4004.jpg');
  assert.equal(candidates[0].licence, 'CC BY-SA 4.0');
  assert.equal(candidates[0].credit, 'Thomas Nguyen');
  const small = candidates.find((c) => c.title === 'Small scan.jpg');
  assert.match(small.flags[0], /Low resolution/);
  assert.ok(candidates.indexOf(small) > candidates.findIndex((c) => c.source === 'Internet Archive'));
  assert.equal(candidates.find((c) => c.source === 'Internet Archive').kind, 'video-link');
});

test('one archive source failing does not stop the others', async () => {
  const f = fakeFetch();
  const { candidates, errors } = await searchArchive('x', { sources: ['wikimedia', 'loc'], fetchFn: (u, o) => (String(u).includes('loc.gov') ? Promise.reject(new Error('offline')) : f(u, o)) });
  assert.equal(errors.length, 1);
  assert.ok(candidates.length > 0);
});

test('the keyword planner only proposes kinds that are switched on', async () => {
  const beats = buildBeats(parseTranscript(await readFile(S('microprocessors.srt'), 'utf8'), 'x.srt').segments);
  const templates = await loadTemplates(S('templates'));
  const onlyFilm = planWithKeywords(beats, { allowed: ['film'], templates });
  assert.ok(onlyFilm.every((i) => ['none', 'film'].includes(i.kind)));
  assert.equal(onlyFilm[0].kind, 'none');
  const withGfx = planWithKeywords(beats, { allowed: ['broll', 'graphic'], templates });
  assert.equal(withGfx[1].kind, 'graphic');
  assert.equal(withGfx[1].templateId, 'date-card');
});

test('a model answer with a kind that is switched off is ignored', () => {
  const item = cleanItem({ beat: 1, kind: 'archive', description: 'x' }, { id: 1, text: 'Hello world' }, { allowed: ['broll'], templates: [] });
  assert.equal(item.kind, 'none');
});

test('Windows paths are written the way Premiere expects', () => {
  assert.equal(pathToUrl('E:\\DAY1 HOSPITAL\\B-roll\\shot 1.mp4'), 'file://localhost/E%3a/DAY1%20HOSPITAL/B-roll/shot%201.mp4');
  assert.equal(pathToUrl('/Volumes/Media/a&b.mov'), 'file://localhost/Volumes/Media/a%26b.mov');
});

test('tracks are added above an existing timeline without touching it', () => {
  const base = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml><xmeml version="4"><sequence id="s"><name>Cut</name><duration>500</duration><rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate><media><video><format><samplecharacteristics><width>3840</width><height>2160</height></samplecharacteristics></format><track><clipitem id="a"><name>cam</name><start>0</start><end>500</end></clipitem></track><track/></video><audio><track/></audio></media></sequence></xmeml>`;
  const out = buildTimeline({ baseXml: base, placements: [
    { track: 'cover', startSec: 10, endSec: 14, name: 'b.mp4', path: '/m/b.mp4', mediaKind: 'video', durationSec: 2, fps: 25 },
    { track: 'graphics', startSec: 1, endSec: 3, name: 'g.png', path: '/m/g.png', mediaKind: 'image' },
  ], markers: [{ atSec: 10, name: 'B-ROLL: x', comment: 'why & <how>' }] });
  assert.deepEqual(out.tracks, { cover: 3, graphics: 4 });
  const tl = inspectTimeline(out.xml);
  assert.equal(tl.videoTracks, 4);
  assert.match(out.xml, /<clipitem id="a"><name>cam<\/name><start>0<\/start><end>500<\/end><\/clipitem>/);
  // 29.97 timeline: 10s is frame 300. The clip is only 2s long, so it ends early at frame 360, using all 50 of its frames.
  assert.match(out.xml, /<start>300<\/start><end>360<\/end><in>0<\/in><out>50<\/out>/);
  assert.match(out.xml, /why &amp; &lt;how>|why &amp; &lt;how&gt;/);
  assert.match(out.xml, /<!DOCTYPE xmeml>/);
});

test('full run with an AI planner: plan, gather with fallbacks, export', async () => {
  const outDir = await tmp();
  const calls = [];
  const fetchFn = fakeFetch(calls);
  const project = await makePlan({
    transcriptPath: S('microprocessors.srt'), libraryDir: S('broll'), templatesDir: S('templates'), outDir,
    features: { library: true, archive: true, film: true, graphics: true }, archiveSources: ['wikimedia'],
    ai: { provider: 'custom', model: 'test', baseUrl: 'http://localhost:9/v1', apiKey: 'secret-key', fetchFn },
  }, { fetchFn });
  const kind = (n) => project.items.find((i) => i.beat === n).kind;
  assert.equal(kind(2), 'archive'); assert.equal(kind(3), 'graphic'); assert.equal(kind(4), 'broll');
  assert.equal(kind(5), 'none', 'made-up kind is dropped');
  assert.equal(kind(6), 'film', 'no B-roll and no archive, so it becomes a shot to film');
  assert.equal(project.items[2].fields[0].value, 'Federico Faggin');
  assert.ok(!JSON.stringify(project).includes('secret-key'), 'the API key is never saved in the project');
  assert.ok(!calls.some((u) => u.includes('upload.wikimedia.org')), 'nothing is downloaded before export');

  const res = await exportProject(project, { fetchFn });
  assert.deepEqual(res.count, { broll: 1, archive: 1, archiveLinks: 0, graphic: 1, film: 1, alternatives: 0 });
  assert.deepEqual((await readdir(path.join(outDir, 'archive'))), ['002_intel-c4004-jpg.jpg']);
  const xml = await readFile(res.files.timeline, 'utf8');
  assert.match(xml, /wafer%20cleanroom%20wide\.mp4/);
  assert.match(xml, /<name>ARCHIVE: Intel C4004\.jpg<\/name>/);
  assert.match(xml, /<name>TO FILM: Rocket launch<\/name>/);
  assert.match(xml, /Name: Federico Faggin \/ Role: Designer, Intel 4004/);
  const rights = await readFile(res.files.rights, 'utf8');
  assert.match(rights, /00:00:04:13,Placed on timeline,Intel C4004\.jpg,Wikimedia Commons,CC BY-SA 4\.0,Thomas Nguyen/);
  assert.match(await readFile(res.files.shotList, 'utf8'), /Rocket launch/);
  assert.match(await readFile(res.files.graphics, 'utf8'), /Lower third/);
  assert.ok((await stat(res.files.project)).size > 100);
});

test('no AI and nothing switched on still gives a valid, empty draft', async () => {
  const outDir = await tmp();
  const project = await makePlan({ transcriptPath: S('microprocessors.srt'), outDir, features: { library: false, film: false } });
  assert.ok(project.items.every((i) => i.kind === 'none'));
  const res = await exportProject(project);
  assert.equal(res.markers, 0);
  inspectTimeline(await readFile(res.files.timeline, 'utf8'));
});

test('an item moved and stretched on the timeline is exported where the editor put it', async () => {
  const outDir = await tmp();
  const project = await makePlan({ transcriptPath: S('microprocessors.srt'), templatesDir: S('templates'), outDir, features: { library: false, film: false, graphics: true } });
  const g = project.items.find((i) => i.kind === 'graphic');
  assert.deepEqual([g.start, g.end], [4.5, 10]);
  g.start = 6; g.end = 20; // picture template: can be held for any length
  const res = await exportProject(project);
  const xml = await readFile(res.files.timeline, 'utf8');
  assert.match(xml, /<start>150<\/start><end>500<\/end>/);
  assert.match(xml, /<name>GRAPHIC: Date card<\/name><in>150<\/in>/);
  // A rendered video template cannot stretch: it is placed at its own 5s and the editor is told.
  g.templateId = 'lower-third';
  const res2 = await exportProject(project);
  assert.match(await readFile(res2.files.timeline, 'utf8'), /<start>150<\/start><end>275<\/end>/);
  assert.match(res2.warnings.join(' '), /covers only part/);
});
