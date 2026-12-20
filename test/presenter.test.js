import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPiPrompterSession, parseConform } from '../src/core/piprompter.js';
import {
  presenterFromXml, presenterToXml, readSequence, trimPiece, splitPiece, movePiece, deletePiece, applyEdit,
  joins, captions, captionsToSrt, attachTimelineCaptions, presenterView, urlToPath,
} from '../src/core/presenter.js';
import { buildTimeline } from '../src/core/xmeml.js';
import { exportProject, makePlan, openPresenter } from '../src/core/pipeline.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION = path.join(here, 'fixtures', 'piprompter');
const root = path.join(here, '..');
const tmp = () => mkdtemp(path.join(os.tmpdir(), 'blockout-'));
const open = async () => (await openPiPrompterSession(SESSION)).presenter;
const names = (p) => p.pieces.map((x) => x.name);

test('a PiPrompter session opens its Cutdown as the presenter track', async () => {
  const { presenter: p, warnings } = await openPiPrompterSession(SESSION);
  // The test copy has no camera files, so only that is reported.
  assert.deepEqual(warnings.filter((w) => !/not found in the session folder/.test(w)), []);
  assert.equal(p.pieces.length, 16);
  assert.equal(p.fps, 25);
  assert.equal(p.duration, 2219);
  assert.deepEqual([p.pieces[1].name, p.pieces[1].line, p.pieces[1].take], ['Line 2 take 2', 2, 2]);
  assert.deepEqual([p.pieces[1].in, p.pieces[1].out, p.pieces[1].start, p.pieces[1].end], [310, 464, 109, 263]);
  // Camera sound on two tracks, and the prompter mic, which sits under the picture without a link.
  assert.deepEqual(p.pieces[0].audio.map((a) => [a.track, p.sources[a.src].name]), [[1, 'C20261204_0021.MP4'], [2, 'C20261204_0021.MP4'], [3, 'C20261204_0021_pi.wav']]);
  // Both camera clips came from camera A, so a cut between them is still a jump cut.
  const cams = Object.values(p.sources).filter((s) => s.hasVideo).map((s) => s.camera);
  assert.deepEqual(cams, ['A', 'A']);
  assert.equal(p.pieces[0].script, 'Hello and welcome to this demonstration of the autocue system.');
  assert.equal(p.sync.length, 2);
});

test('words come from the take timings and follow the cut', async () => {
  const p = await open();
  const v = presenterView(p);
  assert.equal(v.pieces[0].words[0].text, 'Hello');
  assert.equal(v.pieces[5].words.map((w) => w.text).join(' '), 'This software handles everything for you.');
  // Line 9 was cut into three around its pauses: each piece holds only its own words.
  assert.match(v.pieces[7].words.map((w) => w.text).join(' '), /^Backtrack detection/);
  const cues = captions(p);
  assert.equal(cues[0].text, 'Hello and welcome to this demonstration of the Autocue system.');
  assert.ok(Math.abs(cues[0].start) < 0.05 && Math.abs(cues[0].end - 4.09) < 0.05);
  assert.ok(cues.every((c) => c.end > c.start));
  assert.match(captionsToSrt(cues), /^1\n00:00:00,0\d\d --> 00:00:04,\d{3}\nHello and welcome to this\ndemonstration of the Autocue system\.\n/);
});

test('every cut in the single-camera sample is a jump cut', async () => {
  const p = await open();
  const j = joins(p);
  assert.equal(j.length, 15);
  assert.ok(j.every((x) => x.kind === 'jump'));
  // Put the three pieces of line 9 back together and their joins carry straight on... except
  // where a pause was trimmed out, which is a jump cut.
  trimPiece(p, 'p7', { out: 1606 });
  assert.equal(joins(p).find((x) => x.after === 'p8').kind, 'continuous');
});

test('trims close up behind them and stay inside the camera clip', async () => {
  const p = await open();
  trimPiece(p, 'p1', { in: 31 }); // ten frames off the head
  assert.equal(p.pieces[0].end, 99);
  assert.equal(p.pieces[1].start, 99);
  assert.equal(p.duration, 2209);
  trimPiece(p, 'p1', { in: -500 });
  assert.equal(p.pieces[0].in, 0);
  trimPiece(p, 'p6', { out: 999 }); // clip 0022 is 144 frames long
  assert.equal(p.pieces[5].out, 144);
  assert.throws(() => trimPiece(p, 'p2', { in: 500, out: 400 }), /at least one frame/);
});

test('split, reorder and delete', async () => {
  const p = await open();
  splitPiece(p, 'p3', 300); // 37 frames into Line 4
  assert.equal(p.pieces.length, 17);
  assert.deepEqual([p.pieces[2].in, p.pieces[2].out, p.pieces[3].in, p.pieces[3].out], [510, 547, 547, 675]);
  assert.equal(p.pieces[3].name, 'Line 4 take 1');
  assert.equal(p.duration, 2219);
  assert.throws(() => splitPiece(p, 'p3', 263), /inside the piece/);

  movePiece(p, 'p1', 3);
  assert.deepEqual(names(p).slice(0, 4), ['Line 2 take 2', 'Line 4 take 1', 'Line 4 take 1', 'Line 1 take 1']);
  assert.equal(p.pieces[3].start, 154 + 165);
  applyEdit(p, { op: 'move', id: 'p1', to: 0 });
  assert.equal(p.pieces[0].id, 'p1');

  deletePiece(p, 'p2');
  assert.equal(p.pieces.length, 16);
  assert.equal(p.pieces[1].start, 109);
  assert.equal(p.duration, 2219 - 154);
  assert.throws(() => applyEdit(p, { op: 'delete', id: 'p2' }), /no longer/);
});

test('splitting at a word puts that word in the second piece only', async () => {
  const p = await open();
  const uses = presenterView(p).pieces[2].words.find((w) => w.text === 'uses');
  splitPiece(p, 'p3', Math.round(uses.start));
  const v = presenterView(p);
  assert.equal(v.pieces[2].words.at(-1).text, 'and');
  assert.equal(v.pieces[3].words[0].text, 'uses');
});

test('the cut is written as an FCP7 sequence with picture and sound linked', async () => {
  const p = await open();
  movePiece(p, 'p6', 0); // the clip from C20261204_0022 now comes first
  trimPiece(p, 'p2', { out: 400 });
  const xml = presenterToXml(p);
  const s = readSequence(xml);
  assert.equal(s.video.length, 1);
  assert.equal(s.audio.length, 3);
  assert.deepEqual(s.video[0].map((c) => c.name).slice(0, 3), ['Line 7 take 1', 'Line 1 take 1', 'Line 2 take 2']);
  assert.deepEqual(s.video[0].map((c) => [c.start, c.end]).slice(0, 3), [[0, 67], [67, 176], [176, 266]]);
  assert.equal(s.sources[s.audio[2][0].src].name, 'C20261204_0022_pi.wav');
  // Each file is written out in full once, the first time it is used.
  assert.equal((xml.match(/<pathurl>/g) || []).length, 4);
  assert.equal(s.sources['file-1'].path, 'C:/Users/editor/Videos/AUTOCUE/autocue_2026-12-04_01-43-42/C20261204_0021.MP4');
  assert.equal(s.video[0][1].links.length, 4);
  // And it reads back as the same presenter track.
  const again = presenterFromXml(xml);
  assert.deepEqual(again.pieces.map((x) => [x.name, x.in, x.out, x.audio.length]), p.pieces.map((x) => [x.name, x.in, x.out, 3]));
  // Blockout's own tracks still go on top.
  const tl = buildTimeline({ baseXml: xml, placements: [{ track: 'cover', startSec: 1, endSec: 3, name: 'x.jpg', path: 'C:/x.jpg', mediaKind: 'image' }] });
  assert.equal(tl.tracks.cover, 2);
});

test('a synced timeline opens as a presenter track, with captions laid under it', async () => {
  const xml = await readFile(path.join(SESSION, 'autocue_2026-12-04_01-43-42_synced.xml'), 'utf8');
  const p = presenterFromXml(xml);
  assert.equal(p.pieces.length, 2);
  assert.deepEqual(p.warnings, ['There were gaps between clips on the presenter track. They have been closed up.']);
  assert.equal(p.duration, 3420 + 144);
  assert.deepEqual(p.pieces[0].audio.map((a) => a.track), [1, 2, 3]);
  attachTimelineCaptions(p, [{ start: 0.853, end: 4.963, text: 'Hello and welcome to this demonstration.' }]);
  splitPiece(p, 'p1', 60);
  const cues = captions(p);
  assert.equal(cues.length, 2); // a subtitle never runs across a cut
  assert.equal(cues.map((c) => c.text).join(' '), 'Hello and welcome to this demonstration.');
});

test('a whole run: open, cut down, plan from the words under it, export', async () => {
  const p = await openPresenter({ kind: 'piprompter', path: SESSION });
  deletePiece(p, 'p2');
  const project = await makePlan({ segments: captions(p), fps: p.fps, features: { library: false, archive: false, film: false, graphics: false } });
  assert.ok(project.beats.length > 3);
  project.presenter = p;
  const outDir = await tmp();
  const res = await exportProject(project, { outDir });
  assert.match(path.basename(res.files.timeline), /^autocue_2026-12-04_01-43-42_Blockout\.xml$/);
  const s = readSequence(await readFile(res.files.timeline, 'utf8'));
  assert.equal(s.video[0].length, 15);
  assert.ok(!s.video[0].some((c) => c.name === 'Line 2 take 2'));
  const srt = await readFile(res.files.subtitles, 'utf8');
  assert.ok(!/Today I'm gonna/.test(srt));
  assert.match(srt, /The system listens/);
});

test('a presenter track on its own exports, with nothing planned', async () => {
  const p = await open();
  const res = await exportProject({ presenter: p, fps: p.fps }, { outDir: await tmp() });
  assert.equal(readSequence(await readFile(res.files.timeline, 'utf8')).video[0].length, 16);
  assert.ok(res.files.subtitles);
});

test('conform reports and file addresses are read', () => {
  assert.deepEqual(parseConform('Camera A, C1.MP4: 13 takes\nCamera B cam, C2.MP4: 1 takes'), { 'c1.mp4': 'A', 'c2.mp4': 'B cam' });
  assert.equal(urlToPath('file://localhost/C%3A/My%20Clips/a.mp4'), 'C:/My Clips/a.mp4');
  assert.equal(urlToPath('file:///Volumes/Media/a.mov'), '/Volumes/Media/a.mov');
});

const FOLDERS = path.join(root, 'test', 'fixtures', 'piprompter-folders');
const VOICEOVER = path.join(root, 'test', 'fixtures', 'piprompter-voiceover');

test('a newer session, with its files in folders, opens and is relinked to where it is now', async () => {
  const { presenter: p, warnings, files } = await openPiPrompterSession(FOLDERS);
  assert.deepEqual(warnings, []);
  assert.match(files.cutdown, /XML[\\/]Test 6 - Long Read - Cutdown\.xml$/);
  assert.match(files.conform, /MIsc[\\/]Report\.txt$/);
  assert.equal(p.pieces.length, 40);
  assert.equal(p.pieces[0].script, 'This is the long read.');
  assert.ok(p.words.length > 1000, 'words come from the clip subtitles in MIsc/Subtitles');
  const cams = Object.fromEntries(Object.values(p.sources).filter((s) => s.hasVideo).map((s) => [s.name, s.camera]));
  assert.deepEqual(cams, { 'C20261205_0014.MP4': 'A', 'C20261205_0015.MP4': 'A', 'C0052.MP4': 'B', 'C0053.MP4': 'B' });
  // The XML says C:/Users/editor/..., which is not on this computer, so each file is found in the folder instead.
  const cam = Object.values(p.sources).find((s) => s.name === 'C0052.MP4');
  assert.equal(path.resolve(cam.path), path.resolve(FOLDERS, 'VIdeo', 'Camera B (ILCE-7M3)', 'C0052.MP4'));
  assert.match(presenterToXml(p), /<pathurl>file:\/\/localhost\/[^<]*Camera%20A%20\(ILCE-7M4\)\/C20261205_0014\.MP4<\/pathurl>/);
});

test('a voiceover session opens as a sound-only presenter track, the raw sound kept switched off', async () => {
  const { presenter: p, warnings } = await openPiPrompterSession(VOICEOVER);
  assert.deepEqual(warnings, []);
  assert.equal(p.audioOnly, true);
  assert.equal(p.pieces.length, 24);
  assert.equal(p.pieces[0].name, 'Line 0 take 2');
  assert.equal(p.pieces[0].script, 'GorillaBox is a smart locker for camera kit.');
  assert.deepEqual(p.pieces[0].audio.map((a) => a.track), [1, 2]);
  assert.ok(p.words.length > 150, 'words come from the voiceover subtitles');
  assert.ok(joins(p).every((j) => j.kind !== 'jump'), 'a voiceover has no jump cuts');
  const s = readSequence(presenterToXml(p));
  assert.equal(s.video.every((t) => !t.length), true);
  assert.equal(s.audio[0].length, 24);
  assert.deepEqual(s.audioOn, [true, false]);
  assert.match(presenterToXml(p), /<pathurl>file:\/\/localhost\/[^<]*Audio\/Clean\/clean_run_03_01-45-43\.wav<\/pathurl>/);
  // Edits work the same way.
  applyEdit(p, { op: 'split', id: 'p1', at: 40 });
  assert.equal(p.pieces.length, 25);
});

test('a folder that holds several sessions asks for one of them', async () => {
  await assert.rejects(openPiPrompterSession(path.join(root, 'test', 'fixtures')), /holds \d+ PiPrompter sessions/);
});

test('waveform peaks are read from WAV files and from PCM sound inside camera MP4 files', async () => {
  const { wavPeaks, mp4Peaks, mediaPeaks } = await import('../src/core/peaks.js');
  const { mkdtemp, writeFile: write } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(path.join(tmpdir(), 'blockout-peaks-'));
  // One second of silence, then one second of a loud tone: 16-bit, 8000 Hz, mono.
  const rate = 8000, frames = rate * 2;
  const sample = (i) => (i < rate ? 0 : Math.round(Math.sin(i / 3) * 20000));
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(sample(i), 44 + i * 2);
  await write(path.join(dir, 'a.wav'), wav);
  const w = await wavPeaks(path.join(dir, 'a.wav'));
  assert.equal(w.peaks.length, 100);
  assert.ok(w.peaks[10] === 0 && w.peaks[80] > 0.5, 'quiet first, then loud');

  // The same sound as big-endian PCM ("twos") in a minimal MP4, split over two chunks.
  const box = (type, ...parts) => { const body = Buffer.concat(parts); const hd = Buffer.alloc(8); hd.writeUInt32BE(body.length + 8, 0); hd.write(type, 4, 'latin1'); return Buffer.concat([hd, body]); };
  const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
  const pcm = Buffer.alloc(frames * 2); for (let i = 0; i < frames; i++) pcm.writeInt16BE(sample(i), i * 2);
  const entry = Buffer.alloc(36); entry.writeUInt32BE(36, 0); entry.write('twos', 4, 'latin1'); entry.writeUInt16BE(1, 14); entry.writeUInt16BE(1, 24); entry.writeUInt16BE(16, 26); entry.writeUInt32BE(rate * 65536, 32);
  const hdlr = Buffer.alloc(24); hdlr.write('soun', 8, 'latin1');
  const ftyp = box('ftyp', Buffer.from('isom0000'));
  const dataAt = ftyp.length + 8;
  const moov = box('moov', box('trak', box('mdia', box('hdlr', hdlr), box('minf', box('stbl',
    box('stsd', u32(0, 1), entry), box('stsc', u32(0, 1, 1, rate, 1)), box('stco', u32(0, 2, dataAt, dataAt + rate * 2)))))));
  await write(path.join(dir, 'a.mp4'), Buffer.concat([ftyp, box('mdat', pcm), moov]));
  const m = await mp4Peaks(path.join(dir, 'a.mp4'));
  assert.deepEqual(m.peaks, w.peaks);
  assert.equal(await mediaPeaks(path.join(dir, 'missing.mp4')), null);
});
