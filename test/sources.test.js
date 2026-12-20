import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchArchive, downloadCandidate, sourceList } from '../src/core/archive.js';
import { makePlan, exportProject } from '../src/core/pipeline.js';
import { readSequence } from '../src/core/presenter.js';
import { fakeFetch } from './fixtures.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const S = (p) => path.join(root, 'sample', p);
const tmp = () => mkdtemp(path.join(os.tmpdir(), 'blockout-'));

test('YouTube gives links only: a search link without a key, the videos with one', async () => {
  const noKey = await searchArchive('Intel 4004', { sources: ['youtube'], fetchFn: fakeFetch() });
  assert.deepEqual(noKey.errors, []);
  assert.equal(noKey.candidates.length, 1);
  assert.equal(noKey.candidates[0].pageUrl, 'https://www.youtube.com/results?search_query=Intel%204004');
  assert.equal(noKey.candidates[0].searchLink, true);

  const withKey = await searchArchive('Intel 4004', { sources: ['youtube'], keys: { youtube: 'yt-key' }, fetchFn: fakeFetch() });
  const v = withKey.candidates[0];
  assert.deepEqual([v.kind, v.title, v.pageUrl, v.credit], ['video-link', 'The 4004 & how it began', 'https://www.youtube.com/watch?v=abc123', 'Chip History, 2021']);
  assert.match(v.flags.join(' '), /Link only/);
  assert.equal(v.url, undefined);
  await assert.rejects(downloadCandidate(v, await tmp(), 'x', { fetchFn: fakeFetch() }), /is a link/);
});

test('paid libraries need the user\'s own key, and their previews are flagged', async () => {
  const none = await searchArchive('mainframe', { sources: ['getty', 'shutterstock', 'pexels'], fetchFn: fakeFetch() });
  assert.equal(none.candidates.length, 0);
  assert.equal(none.errors.length, 3);
  assert.match(none.errors[0], /add your key/);

  const bad = await searchArchive('mainframe', { sources: ['getty'], keys: { getty: 'wrong' }, fetchFn: fakeFetch() });
  assert.match(bad.errors[0], /Getty Images: the key was rejected/);

  const r = await searchArchive('mainframe', { sources: ['getty', 'shutterstock', 'pexels'], keys: { getty: 'getty-key', shutterstock: 'ss-token', pexels: 'px-key' }, fetchFn: fakeFetch() });
  assert.deepEqual(r.errors, []);
  const by = (s) => r.candidates.filter((c) => c.source === s);
  assert.equal(by('Getty Images')[0].url, 'https://media.gettyimages.com/55-comp.jpg');
  assert.match(by('Getty Images')[0].flags.join(' '), /Watermarked preview/);
  assert.equal(by('Getty Images')[0].licence, 'Licence needed from Getty Images');
  assert.match(by('Shutterstock')[0].flags.join(' '), /Watermarked preview/);
  // Pexels: the biggest MP4, and photos, both free to use.
  assert.deepEqual(by('Pexels').map((c) => [c.kind, c.url]), [['video', 'https://videos.pexels.com/7-uhd.mp4'], ['image', 'https://images.pexels.com/9.jpeg']]);
  assert.deepEqual(Object.keys(sourceList()), ['wikimedia', 'loc', 'nasa', 'internetArchive', 'youtube', 'pexels', 'getty', 'shutterstock']);
  assert.equal(typeof sourceList().getty.search, 'undefined');
});

test('a busy answer from Wikimedia is reported, not taken as nothing found', async () => {
  const busy = async () => new Response(JSON.stringify({ error: { code: 'cirrussearch-too-busy-error', info: 'Search is currently too busy.' } }), { status: 200 });
  const r = await searchArchive('x', { sources: ['wikimedia'], fetchFn: busy });
  assert.match(r.errors[0], /Wikimedia Commons: its search is too busy/);
});

test('several ticked candidates: the first is placed, the rest stacked above it switched off, links kept as links', async () => {
  const outDir = await tmp();
  const fetchFn = fakeFetch();
  const project = await makePlan({
    transcriptPath: S('microprocessors.srt'), outDir, features: { library: false, archive: true, film: false, graphics: false },
    archiveSources: ['wikimedia', 'youtube', 'getty'], sourceKeys: { getty: 'getty-key', youtube: 'yt-key' },
  }, { fetchFn });
  assert.ok(!JSON.stringify(project).includes('getty-key'), 'source keys are never saved in the project');
  const item = project.items.find((i) => i.kind === 'archive');
  const idx = (source) => item.candidates.findIndex((c) => c.source === source);
  assert.notEqual(item.candidates[item.selected].kind, 'video-link', 'a link is never ticked for you');
  item.picks = [idx('Wikimedia Commons'), idx('Getty Images'), idx('YouTube')];
  for (const other of project.items) if (other !== item) other.kind = 'none';

  const res = await exportProject(project, { fetchFn });
  assert.deepEqual(res.count, { broll: 0, archive: 1, archiveLinks: 1, graphic: 0, film: 0, alternatives: 2 });
  assert.equal((await readdir(path.join(outDir, 'archive'))).length, 2, 'only the two pictures are downloaded');
  const xml = await readFile(res.files.timeline, 'utf8');
  const s = readSequence(xml);
  assert.equal(s.video.length, 3); // the empty base track, the cover track, one track of alternatives
  assert.equal(s.video[1].length, 1); assert.equal(s.video[2].length, 1);
  assert.equal(s.video[1][0].enabled, true); assert.equal(s.video[2][0].enabled, false);
  assert.deepEqual([s.video[1][0].start, s.video[1][0].end], [s.video[2][0].start, s.video[2][0].end]);
  assert.match(xml, /Links: https:\/\/www\.youtube\.com\/watch\?v=abc123/);
  const rights = await readFile(res.files.rights, 'utf8');
  assert.match(rights, /Placed on timeline,.*Wikimedia Commons/);
  assert.match(rights, /Alternative \(switched off\),Engineer at a mainframe,Getty Images,Licence needed from Getty Images/);
  assert.match(rights, /Link to open \(not downloaded\),The 4004 & how it began,YouTube/);
});
