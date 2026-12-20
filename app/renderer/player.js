/* Playback, thumbnails and waveforms for the Blockout window.
   Loaded before renderer.js. Everything here is called after that file has set up its state
   (api, presenter, project, cursor, $, h, fill, fps, tc), so those names are used freely. */

// ---------- Media addresses ----------
function fileUrl(p) {
  let s = String(p).replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s; // C:/x becomes /C:/x
  return 'file://' + s.split('/').map((seg, i) => (i === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
}
const mediaUrl = (p) => (api.mediaUrl ? api.mediaUrl(p) : fileUrl(p));
/** The file to show for a source: its small proxy when one sits beside it, else the original. */
const pictureOf = (src) => src.proxy || src.path;

// ---------- Where the playhead is ----------
const play = {
  on: false, f: 0, raf: 0, wall: 0,
  listen: 0, // which of a piece's sound files to hear, counted from the first
  volume: 0.9, captions: true,
  video: null, audio: null, // two elements each, so the next piece is ready before the cut
  bad: new Set(), // files that would not play
};
const pieceAt = (f) => presenter?.pieces.find((p) => f >= p.start && f < p.end) || null;
const srcFps = (id) => presenter.sources[id]?.fps || presenter.fps;
/** Seconds into a file for a point on the timeline, and back again. off is the sound file's offset in frames. */
const srcTime = (pc, f, srcId, off = 0) => (pc.in + (f - pc.start) * srcPerRec(pc) + off) / srcFps(srcId);
const tlFrame = (pc, t, srcId, off = 0) => pc.start + (t * srcFps(srcId) - off - pc.in) / srcPerRec(pc);
const speedOf = (pc, srcId) => (srcPerRec(pc) * presenter.fps) / srcFps(srcId);

/** A piece's sound files, one entry per file, in track order. Switched-off tracks go last. */
function soundsOf(pc) {
  const off = new Set(presenter.audioTracksOff || []);
  const seen = new Set(), out = [];
  for (const a of [...pc.audio].sort((x, y) => (off.has(x.track) - off.has(y.track)) || x.track - y.track)) {
    if (seen.has(a.src) || !presenter.sources[a.src]) continue;
    seen.add(a.src); out.push(a);
  }
  return out;
}
function soundLabel(pc, a) {
  const s = presenter.sources[a.src], n = s.name || '';
  if (a.src === pc.src && s.hasVideo) return 'Camera sound';
  if (/_pi\.wav$/i.test(n)) return 'Prompter mic';
  if (/^clean_/i.test(n)) return 'Clean sound';
  if (/^run_/i.test(n)) return 'Raw sound';
  return `Track ${a.track}`;
}
const soundFor = (pc) => { const all = soundsOf(pc); return all[Math.min(play.listen, all.length - 1)] || null; };

// ---------- The two-element decks ----------
function makeDeck(tag, host) {
  const els = [0, 1].map(() => {
    const e = document.createElement(tag);
    e.preload = 'auto'; e.playsInline = true; e.muted = true;
    e.addEventListener('seeked', () => { if (!play.on) syncMedia(); });
    e.addEventListener('loadeddata', () => { if (!play.on) syncMedia(); });
    e.addEventListener('error', () => { if (e.dataset.path) { play.bad.add(e.dataset.path); if (!play.on) syncMedia(); } });
    host?.append(e);
    return e;
  });
  return { els, cur: 0 };
}
function load(el, key, file, at) {
  if (el.dataset.path !== file) { el.dataset.path = file; el.src = mediaUrl(file); }
  el.dataset.key = key;
  try { el.currentTime = Math.max(0, at); } catch { /* not loaded yet: it starts there once it is */ }
}
/** Points a deck at a piece and a moment, swapping to the element that was made ready if there is one. */
function deckShow(deck, key, file, want, speed, force) {
  let el = deck.els[deck.cur];
  const spare = deck.els[1 - deck.cur];
  if (el.dataset.key !== key || el.dataset.path !== file) {
    if (spare.dataset.key === key && spare.dataset.path === file) {
      el.pause(); deck.cur = 1 - deck.cur; el = spare;
    } else { el.pause(); load(el, key, file, want); }
  }
  const gap = el.currentTime - want;
  if (play.on) {
    // Playing: a big gap is closed with a jump, a small one by running a touch faster or slower.
    if (Math.abs(gap) > 0.35 && !el.seeking) { try { el.currentTime = want; } catch { /* soon */ } }
    const rate = speed * (Math.abs(gap) > 0.03 ? 1 - Math.max(-0.08, Math.min(0.08, gap * 0.6)) : 1);
    if (Math.abs(el.playbackRate - rate) > 0.004) el.playbackRate = Math.max(0.25, Math.min(4, rate));
    if (el.paused) el.play().catch(() => {});
  } else {
    if (!el.paused) el.pause();
    if ((force || Math.abs(gap) > 0.015) && !el.seeking) { try { el.currentTime = want; } catch { /* soon */ } }
  }
  for (const x of deck.els) x.classList.toggle('on', x === el);
  return el;
}
/** Gets the spare element ready at the start of the piece that comes next. */
function deckReady(deck, key, file, at) {
  const spare = deck.els[1 - deck.cur];
  if (spare.dataset.key === key && spare.dataset.path === file) return;
  spare.pause(); spare.muted = true;
  load(spare, key, file, at);
}
function deckRest(deck) { for (const e of deck.els) { if (!e.paused) e.pause(); e.classList.remove('on'); } }

// ---------- Keeping picture and sound on the playhead ----------
/** Sets every element to the playhead. Returns the element the clock should follow while playing. */
function syncMedia(force = false) {
  if (!play.video || !presenter) return null;
  const f = play.on ? play.f : (cursor ?? 0);
  const pc = pieceAt(f) || (f >= presenter.duration ? presenter.pieces[presenter.pieces.length - 1] : null);
  const at = pc ? Math.min(f, pc.end - 1) : f;
  const next = pc ? presenter.pieces[presenter.pieces.indexOf(pc) + 1] : null;
  let master = null, note = '';

  // Sound first, because it is the clock.
  const snd = pc ? soundFor(pc) : null;
  const sndSrc = snd ? presenter.sources[snd.src] : null;
  const ownSound = !!snd && snd.src === pc.src && sndSrc.hasVideo; // the camera file's own sound
  // Picture.
  const src = pc ? presenter.sources[pc.src] : null;
  let vid = null;
  if (pc && src?.hasVideo && !play.bad.has(pictureOf(src))) {
    vid = deckShow(play.video, pc.id, pictureOf(src), srcTime(pc, at, pc.src), speedOf(pc, pc.src), force);
    vid.muted = !ownSound; vid.volume = play.volume;
    if (ownSound) master = vid;
    if (play.on && next && presenter.sources[next.src]?.hasVideo) deckReady(play.video, next.id, pictureOf(presenter.sources[next.src]), srcTime(next, next.start, next.src));
  } else {
    deckRest(play.video);
    if (pc && src?.hasVideo) note = `${src.name} cannot be played here.`;
  }
  if (snd && !ownSound && !play.bad.has(sndSrc.path)) {
    const a = deckShow(play.audio, pc.id, sndSrc.path, srcTime(pc, at, snd.src, snd.offset), speedOf(pc, snd.src), force);
    a.muted = false; a.volume = play.volume;
    master = a;
    const ns = play.on && next ? soundFor(next) : null;
    if (ns && !(ns.src === next.src && presenter.sources[ns.src].hasVideo)) deckReady(play.audio, next.id, presenter.sources[ns.src].path, srcTime(next, next.start, ns.src, ns.offset));
  } else deckRest(play.audio);
  if (!master && vid) master = vid;
  play.master = master; play.masterSrc = master === vid ? pc?.src : snd?.src; play.masterOff = master === vid ? 0 : (snd?.offset || 0);

  paintScreen(pc, at, note);
  return master;
}

/** What shows over and around the picture: the piece's name, the subtitle, and anything laid over it. */
function paintScreen(pc, f, note) {
  const screen = $('#screen');
  if (!screen) return;
  const t = f / presenter.fps;
  const src = pc ? presenter.sources[pc.src] : null;
  screen.classList.toggle('sound-only', !src?.hasVideo);
  $('#screen-tag').textContent = pc ? pc.name : '';
  $('#screen-note').textContent = note || (!pc ? '' : !src?.hasVideo ? (presenter.audioOnly ? 'Voiceover' : 'Sound only') : '');
  const cap = play.captions ? presenter.captions.find((c) => t >= c.start && t < c.end) : null;
  const cc = $('#screen-cc');
  if (cc.textContent !== (cap?.text || '')) cc.textContent = cap?.text || '';
  cc.hidden = !cap;
  // Whatever covers the presenter at this moment: its first ticked candidate.
  const items = project?.items || [];
  const cover = items.find((i) => (i.kind === 'broll' || i.kind === 'archive') && t >= i.start && t < i.end);
  const c = cover ? cover.candidates?.[picksOf(cover)[0]] : null;
  const img = $('#cover-img'), cv = $('#cover-vid');
  const localVideo = c && c.kind === 'video' && c.path && !play.bad.has(c.path);
  const still = c && !localVideo ? (c.kind === 'image' && c.path ? mediaUrl(c.path) : c.thumb) : null;
  if (localVideo) {
    if (cv.dataset.path !== c.path) { cv.dataset.path = c.path; cv.src = mediaUrl(c.path); }
    const want = t - cover.start;
    if (Math.abs(cv.currentTime - want) > (play.on ? 0.3 : 0.02) && !cv.seeking) { try { cv.currentTime = want; } catch { /* soon */ } }
    if (play.on && cv.paused) cv.play().catch(() => {}); else if (!play.on && !cv.paused) cv.pause();
  } else if (!cv.paused) cv.pause();
  cv.hidden = !localVideo;
  if (still && img.dataset.src !== still) { img.dataset.src = still; img.src = still; }
  img.hidden = !still;
  const g = items.find((i) => i.kind === 'graphic' && t >= i.start && t < i.end);
  const gt = g ? (g.fields || []).map((x) => x.value).filter(Boolean) : [];
  fill($('#screen-graphic'), gt.map((line, i) => h(i ? 'span' : 'b', {}, line)));
  $('#screen-graphic').hidden = !gt.length;
  $('#screen-cover').textContent = cover ? `${cover.kind === 'broll' ? 'B-roll' : 'Archive'}: ${c ? c.title : 'nothing ticked yet'}` : '';
  $('#screen-cover').hidden = !cover;
}

// ---------- Play, pause, seek ----------
function playTick() {
  if (!play.on) return;
  const now = performance.now(), dt = (now - play.wall) / 1000; play.wall = now;
  const pc = pieceAt(play.f);
  if (!pc) { stopPlay(); return; }
  const m = play.master;
  if (m && m.dataset.key === pc.id && !play.bad.has(m.dataset.path)) {
    // Follow the sound, so picture and words stay together. While it is still loading, wait for it.
    if (!m.paused && !m.seeking && m.readyState >= 2) {
      const f = tlFrame(pc, m.currentTime, play.masterSrc, play.masterOff);
      if (f > play.f || f < play.f - presenter.fps) play.f = Math.max(pc.start, f);
      play.waited = 0;
    } else if ((play.waited = (play.waited || 0) + dt) > 8) play.bad.add(m.dataset.path); // it is not coming
  } else play.f += dt * presenter.fps; // nothing to follow here, so the clock on the wall will do
  if (play.f >= pc.end) play.f = pc.end;
  if (play.f >= presenter.duration) { play.f = presenter.duration; moveHead(play.f); stopPlay(); return; }
  moveHead(play.f);
  syncMedia();
  followHead();
  play.raf = requestAnimationFrame(playTick);
}
function startPlay() {
  if (!presenter?.pieces.length || play.on) return;
  play.f = cursor == null || cursor >= presenter.duration - 1 ? 0 : cursor;
  play.on = true; play.wall = performance.now(); play.waited = 0;
  paintTransport();
  syncMedia(true);
  play.raf = requestAnimationFrame(playTick);
}
function stopPlay() {
  if (!play.on) return;
  play.on = false; cancelAnimationFrame(play.raf);
  for (const d of [play.video, play.audio]) for (const e of d.els) { e.pause(); e.playbackRate = 1; }
  $('#cover-vid')?.pause();
  cursor = Math.round(play.f);
  paintTransport();
  syncMedia(true);
  paintInspector();
}
const togglePlay = () => (play.on ? stopPlay() : startPlay());
/** Moves the playhead from anywhere: a click, a key, a word. */
function seekTo(frame, opts) {
  const f = Math.max(0, Math.min(presenter ? presenter.duration : Infinity, frame));
  if (play.on) { play.f = f; play.wall = performance.now(); play.waited = 0; moveHead(f); syncMedia(true); } else setCursor(f, opts);
}
function jumpCut(dir) {
  if (!presenter) return;
  const f = play.on ? play.f : (cursor ?? 0);
  const edges = [0, ...presenter.pieces.map((p) => p.end)];
  const to = dir > 0 ? edges.find((e) => e > f + 0.5) : [...edges].reverse().find((e) => e < f - (play.on ? presenter.fps / 2 : 0.5));
  seekTo(to ?? (dir > 0 ? presenter.duration : 0));
}
function paintTransport() {
  const b = $('#play');
  if (!b) return;
  b.classList.toggle('playing', play.on);
  b.title = play.on ? 'Pause (Space)' : 'Play (Space)';
  b.setAttribute('aria-label', play.on ? 'Pause' : 'Play');
}
/** Keeps the playhead in view while it plays. */
function followHead() {
  const sc = $('#tl-scroll'), x = (play.f / presenter.fps) * pxPerSec();
  if (x > sc.scrollLeft + sc.clientWidth * 0.94 || x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - sc.clientWidth * 0.08);
}

function wirePlayer() {
  const screen = $('#screen');
  play.video = makeDeck('video', $('#screen-video'));
  play.audio = makeDeck('audio', null);
  $('#cover-vid').addEventListener('error', (e) => { if (e.target.dataset.path) play.bad.add(e.target.dataset.path); });
  $('#play').addEventListener('click', togglePlay);
  $('#prev-cut').addEventListener('click', () => jumpCut(-1));
  $('#next-cut').addEventListener('click', () => jumpCut(1));
  $('#volume').addEventListener('input', (e) => { play.volume = Number(e.target.value); syncMedia(); });
  $('#listen').addEventListener('change', (e) => { play.listen = Number(e.target.value); syncMedia(true); paintTimeline(); });
  $('#cc').addEventListener('click', () => { play.captions = !play.captions; $('#cc').classList.toggle('lit', play.captions); syncMedia(); });
  screen.addEventListener('click', togglePlay);
}
/** The choice of sound, rebuilt when a presenter track opens. */
function paintListen() {
  const sel = $('#listen');
  const pc = presenter?.pieces.find((p) => soundsOf(p).length > 1) || presenter?.pieces[0];
  const all = pc ? soundsOf(pc) : [];
  if (play.listen >= all.length) play.listen = 0;
  fill(sel, all.map((a, i) => h('option', { value: String(i), selected: i === play.listen }, soundLabel(pc, a))));
  sel.hidden = all.length < 2;
}
function resetPlayer() {
  if (!play.video) return;
  play.on = false; cancelAnimationFrame(play.raf); play.bad.clear();
  for (const d of [play.video, play.audio]) for (const e of d.els) { e.pause(); e.removeAttribute('src'); delete e.dataset.path; delete e.dataset.key; e.load(); e.classList.remove('on'); }
  paintTransport();
}

// ---------- Waveforms ----------
const peakStore = new Map(); // path -> the peaks once read, or null when the file gives none
function peaksOf(file) {
  if (peakStore.has(file)) return peakStore.get(file);
  peakStore.set(file, undefined);
  (api.peaks ? api.peaks(file) : Promise.resolve(null)).then((p) => {
    // Quiet recordings are drawn taller, so speech always shows.
    if (p) p.gain = Math.min(12, 0.85 / Math.max(0.01, p.peaks.reduce((m, v) => (v > m ? v : m), 0)));
    peakStore.set(file, p || null); queueWaves();
  }).catch(() => peakStore.set(file, null));
  return undefined;
}
/** The sound file to draw for a piece: the one being heard if it can be read, else the first that can. */
function waveSource(pc) {
  const all = soundsOf(pc);
  const order = [all[Math.min(play.listen, all.length - 1)], ...all].filter(Boolean);
  return order.find((a) => peaksOf(presenter.sources[a.src].path) !== null) || null; // null means that file gave nothing
}
let waveQueued = false;
function queueWaves() { if (!waveQueued) { waveQueued = true; requestAnimationFrame(() => { waveQueued = false; drawWaves(); }); } }
function drawWaves() {
  if (!presenter) return;
  const dpr = window.devicePixelRatio || 1;
  for (const cv of document.querySelectorAll('canvas.wave')) {
    const pc = pieceById(cv.dataset.piece), a = pc && waveSource(pc);
    const w = Math.max(1, Math.min(4096, Math.round(cv.clientWidth * dpr))), hgt = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== w) cv.width = w; if (cv.height !== hgt) cv.height = hgt;
    const g = cv.getContext('2d');
    g.clearRect(0, 0, w, hgt);
    const pk = a ? peaksOf(presenter.sources[a.src].path) : null;
    g.fillStyle = getComputedStyle(cv).color;
    if (!pk) { g.globalAlpha = 0.35; g.fillRect(0, Math.floor(hgt / 2), w, Math.max(1, Math.round(dpr))); g.globalAlpha = 1; continue; }
    const t0 = srcTime(pc, pc.start, a.src, a.offset), t1 = srcTime(pc, pc.end, a.src, a.offset);
    const per = ((t1 - t0) * pk.perSec) / w, mid = hgt / 2;
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor(t0 * pk.perSec + x * per), i1 = Math.max(i0 + 1, Math.ceil(t0 * pk.perSec + (x + 1) * per));
      let v = 0;
      for (let i = Math.max(0, i0); i < i1 && i < pk.peaks.length; i++) if (pk.peaks[i] > v) v = pk.peaks[i];
      const bar = Math.max(dpr * 0.5, Math.min(1, Math.sqrt(v * pk.gain)) * (mid - 1)); // a square root lifts quiet speech into view
      g.fillRect(x, mid - bar, 1, bar * 2);
    }
  }
}

// ---------- Filmstrip thumbnails ----------
const thumbStore = new Map(); // "file@seconds" -> a small canvas holding that frame
const thumbQueue = [];
let thumbBusy = false, thumbVid = null;
const TILE_STEPS = [0.2, 0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300];
const once = (el, ok, ms = 5000) => new Promise((res) => {
  const done = (v) => { clearTimeout(timer); el.removeEventListener(ok, yes); el.removeEventListener('error', no); res(v); };
  const yes = () => done(true), no = () => done(false);
  const timer = setTimeout(no, ms);
  el.addEventListener(ok, yes); el.addEventListener('error', no);
});
function paintTile(tile) {
  const frame = thumbStore.get(tile.dataset.thumb);
  if (!frame) return false;
  if (tile.width !== frame.width) tile.width = frame.width; if (tile.height !== frame.height) tile.height = frame.height;
  tile.getContext('2d').drawImage(frame, 0, 0);
  tile.classList.add('got');
  return true;
}
async function pumpThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  if (!thumbVid) { thumbVid = document.createElement('video'); thumbVid.muted = true; thumbVid.preload = 'auto'; thumbVid.playsInline = true; }
  const v = thumbVid;
  while (thumbQueue.length) {
    const job = thumbQueue.shift();
    if (thumbStore.has(job.key) || play.bad.has(job.file) || !document.querySelector(`canvas.tile[data-thumb="${CSS.escape(job.key)}"]`)) continue;
    if (v.dataset.path !== job.file) {
      v.dataset.path = job.file; v.src = mediaUrl(job.file);
      if (!(await once(v, 'loadeddata', 8000))) { play.bad.add(job.file); continue; }
    }
    v.currentTime = Math.min(job.t, Math.max(0, (v.duration || job.t) - 0.05));
    if (!(await once(v, 'seeked'))) continue;
    const c = document.createElement('canvas');
    c.height = 72; c.width = Math.round((72 * (v.videoWidth || 16)) / (v.videoHeight || 9));
    try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); } catch { continue; }
    thumbStore.set(job.key, c);
    for (const tile of document.querySelectorAll(`canvas.tile[data-thumb="${CSS.escape(job.key)}"]`)) paintTile(tile);
    if (play.on) await new Promise((r) => setTimeout(r, 120)); // leave the player room while it plays
  }
  thumbBusy = false;
}
/** Lays picture tiles along every piece in view. Called after each draw and when the timeline scrolls. */
function fillStrips() {
  if (!presenter || presenter.audioOnly) return;
  const sc = $('#tl-scroll'), pps = pxPerSec(), fp = presenter.fps;
  const lo = sc.scrollLeft - 200, hi = sc.scrollLeft + sc.clientWidth + 200;
  for (const strip of document.querySelectorAll('.strip')) {
    const pc = pieceById(strip.dataset.piece), src = pc && presenter.sources[pc.src];
    if (!src?.hasVideo) continue;
    const left = (pc.start / fp) * pps, width = ((pc.end - pc.start) / fp) * pps;
    if (left > hi || left + width < lo) continue;
    const tileW = Math.round((strip.clientHeight || 46) * (presenter.width && presenter.height ? presenter.width / presenter.height : 16 / 9));
    const secs = tileW / pps, step = [...TILE_STEPS].reverse().find((s) => s <= secs) || TILE_STEPS[0];
    const file = pictureOf(src), have = new Set([...strip.children].map((c) => c.dataset.i));
    for (let i = Math.max(0, Math.floor((lo - left) / tileW)); i * tileW < width && left + i * tileW < hi; i++) {
      if (have.has(String(i))) continue;
      const t = srcTime(pc, pc.start + ((i * tileW) / pps) * fp, pc.src);
      const q = Math.max(0, Math.round(t / step) * step), key = `${file}@${q.toFixed(1)}`;
      const tile = h('canvas', { class: 'tile', 'data-i': String(i), 'data-thumb': key });
      tile.style.left = `${i * tileW}px`; tile.style.width = `${tileW}px`;
      strip.append(tile);
      if (!paintTile(tile)) thumbQueue.push({ key, file, t: q });
    }
  }
  pumpThumbs();
}
