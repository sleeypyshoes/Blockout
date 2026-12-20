/* Blockout window. Talks to the main process through window.blockout (see preload.cjs). */
const api = window.blockout;
const $ = (sel) => document.querySelector(sel);
const h = (tag, props = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, ''); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) e.append(c);
  return e;
};
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));

let meta, settings, project = null, busy = false;
// The presenter track, as the main process last drew it (frames throughout), the selected piece,
// and the cursor: a point on the timeline (frames) that Split and Trim to cursor use.
let presenter = null, selPiece = null, cursor = null, lastOpen = null;
let selected = null; // the selected script moment (beat id), for cover blocks
let zoom = 0; // pixels per second; 0 means "fit the window"

function status(message, isError = false) {
  const el = $('#status');
  el.hidden = !message; el.textContent = message || ''; el.classList.toggle('error', isError);
}
async function save(patch) { settings = await api.setSettings(patch); }
const baseName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop();
const fps = () => presenter?.fps || project?.fps || 25;
const tc = (sec, f = fps()) => {
  const n = Math.round(sec * f), b = Math.round(f), p = (x) => String(x).padStart(2, '0');
  return `${p(Math.floor(n / (b * 3600)))}:${p(Math.floor(n / (b * 60)) % 60)}:${p(Math.floor(n / b) % 60)}:${p(n % b)}`;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------- Setup panel ----------
function paintSetup() {
  for (const btn of document.querySelectorAll('[data-pick]')) {
    const value = settings[btn.dataset.key];
    if (!btn.dataset.label) btn.dataset.label = btn.textContent;
    // With a PiPrompter session open, its own files stand in for the ones not chosen by hand.
    const auto = !value && AUTO[btn.dataset.key]?.();
    btn.textContent = value ? baseName(value) : auto ? auto.text : btn.dataset.label;
    btn.title = value || (auto ? auto.title : '');
    btn.classList.toggle('set', !!value);
    btn.classList.toggle('auto', !!auto);
    const clear = btn.parentElement.querySelector('.clear');
    if (clear) clear.hidden = !value;
  }
  for (const box of document.querySelectorAll('[data-feature]')) box.checked = !!settings.features[box.dataset.feature];
  for (const box of document.querySelectorAll('[data-source]')) box.checked = settings.archiveSources.includes(box.dataset.source);
  for (const row of document.querySelectorAll('.keyrow')) {
    const id = row.dataset.for, on = settings.archiveSources.includes(id), saved = settings.savedKeys[`src:${id}`];
    row.hidden = !on;
    const input = row.querySelector('input');
    input.value = ''; input.placeholder = saved ? 'Key saved. Type to replace' : `Paste your ${meta.archiveSources[id].keyLabel}`;
  }
  $('#brief').value = settings.brief || '';
  paintFound();
  paintAi();
}
const foundIn = () => (presenter?.origin?.kind === 'piprompter' ? presenter.origin.found : null);
const AUTO = {
  transcriptPath: () => { const f = foundIn(); return f && (f.subtitles || f.script) ? { text: 'From the session', title: [f.subtitles, f.script].filter(Boolean).join(' and ') } : null; },
  timelinePath: () => (foundIn() ? { text: 'Not needed', title: 'The presenter track is the timeline.' } : null),
};
/** Lists what was found inside the PiPrompter folder, so nothing has to be picked by hand. */
function paintFound() {
  const box = $('#found'), f = foundIn();
  box.hidden = !f;
  if (!f) return;
  const row = (label, value, text = baseName(value)) => (value ? h('li', {}, h('span', {}, label), h('code', { title: String(value) }, text)) : null);
  fill(box, h('div', { class: 'label' }, 'Found in this folder'), h('ul', {},
    row('Cut-down', f.cutdown), row('Synced timeline', f.synced), row('Subtitles', f.subtitles), row('Script', f.script),
    h('li', { class: f.media === f.mediaTotal ? '' : 'miss' }, h('span', {}, 'Footage and sound'), h('code', {}, `${f.media} of ${f.mediaTotal} files`))));
}

function paintAi() {
  const id = settings.ai.provider, p = meta.providers[id];
  $('#provider').value = id;
  const on = id !== 'none';
  $('#ai-fields').hidden = !on;
  $('#ai-hint').textContent = on
    ? 'Only the text of your script is sent to this service, using your own account. Footage and file names are not sent.'
    : 'Without AI, Blockout picks what to look for by matching keywords. Add your own key, or a free local model, for a plan that understands the script.';
  if (!on) return;
  $('#model').value = settings.ai.models[id] || '';
  $('#model').placeholder = p.defaultModel || 'Model name';
  $('#url-row').hidden = !(id === 'ollama' || id === 'custom');
  $('#baseUrl').value = settings.ai.baseUrls[id] || '';
  $('#baseUrl').placeholder = p.baseUrl || 'https://.../v1';
  $('#key-row').hidden = id === 'ollama';
  $('#apiKey').value = '';
  $('#apiKey').placeholder = settings.savedKeys[id] ? 'Saved. Type to replace' : 'Paste your key';
  $('#key-hint').hidden = id === 'ollama';
  $('#key-hint').textContent = settings.savedKeys[id] ? (meta.keysEncrypted ? 'Your key is stored encrypted on this computer.' : 'Your key is saved on this computer. This system has no keychain, so it is not encrypted.') : 'Your key stays on this computer and is only sent to the service you chose.';
}

const GROUPS = { free: 'Free, no account', key: 'Free with your own key', paid: 'Paid libraries, on your own account' };
function wireSetup() {
  // Archive sources, grouped. A source that wants a key shows a field for it once it is ticked.
  const groups = Object.entries(GROUPS).map(([g, title]) => {
    const rows = Object.entries(meta.archiveSources).filter(([, s]) => s.group === g).flatMap(([id, s]) => [
      h('label', { class: 'source' }, h('input', { type: 'checkbox', 'data-source': id }), h('span', {}, s.label)),
      s.group === 'free' ? null : h('div', { class: 'keyrow', 'data-for': id, hidden: true },
        h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', 'data-source-key': id, 'aria-label': s.keyLabel }),
        h('p', { class: 'hint' }, s.keyHelp, ' ', h('a', { href: s.keyUrl, target: '_blank', rel: 'noreferrer' }, 'Get a key'))),
    ]);
    return rows.length ? [h('h3', {}, title), ...rows] : [];
  });
  fill($('#sources'), groups);
  $('#provider').append(...Object.entries(meta.providers).map(([id, p]) => h('option', { value: id }, p.label)));

  // Each file or folder button gets a × beside it, shown once something is chosen, to clear it again.
  for (const btn of document.querySelectorAll('[data-pick]')) {
    const wrap = h('span', { class: 'pickwrap' });
    btn.replaceWith(wrap);
    wrap.append(btn, h('button', { class: 'clear', type: 'button', hidden: true, title: 'Clear this', 'aria-label': `Clear ${btn.dataset.key}`, 'data-clear': btn.dataset.key }, '×'));
  }
  document.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-clear]');
    if (x) {
      e.preventDefault();
      const btn = x.parentElement.querySelector('[data-pick]');
      await save({ [x.dataset.clear]: '' });
      if (btn.dataset.open && presenter && lastOpen === btn.dataset.open) await closePresenter();
      paintSetup(); paintBar();
      return;
    }
    const btn = e.target.closest('[data-pick]');
    if (!btn) return;
    e.preventDefault();
    const chosen = await api.pick(btn.dataset.pick, btn.dataset.key);
    if (chosen) { await save({ [btn.dataset.key]: chosen }); paintSetup(); paintBar(); if (btn.dataset.open) openPresenter(btn.dataset.open); }
  });
  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.dataset.feature) await save({ features: { ...settings.features, [t.dataset.feature]: t.checked } });
    else if (t.dataset.source) {
      const set = new Set(settings.archiveSources); t.checked ? set.add(t.dataset.source) : set.delete(t.dataset.source);
      await save({ archiveSources: [...set] }); paintSetup();
    } else if (t.dataset.sourceKey) { await save({ newKey: { provider: `src:${t.dataset.sourceKey}`, value: t.value.trim() } }); paintSetup(); }
    else if (t.id === 'provider') { await save({ ai: { ...settings.ai, provider: t.value } }); paintAi(); }
    else if (t.id === 'model') await save({ ai: { ...settings.ai, models: { ...settings.ai.models, [settings.ai.provider]: t.value.trim() } } });
    else if (t.id === 'baseUrl') await save({ ai: { ...settings.ai, baseUrls: { ...settings.ai.baseUrls, [settings.ai.provider]: t.value.trim() } } });
    else if (t.id === 'apiKey') { if (t.value.trim()) { await save({ newKey: { provider: settings.ai.provider, value: t.value.trim() } }); paintAi(); } }
    else if (t.id === 'brief') await save({ brief: t.value });
  });
  $('#plan').addEventListener('click', runPlan);
  $('#export').addEventListener('click', runExport);
  $('#reopen').addEventListener('click', () => openPresenter(lastOpen));
  $('#undo').addEventListener('click', () => undoPresenter(false));
  $('#redo').addEventListener('click', () => undoPresenter(true));
  document.addEventListener('keydown', (e) => {
    if (!presenter || e.target.closest('input, textarea, select')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'y')) { e.preventDefault(); undoPresenter(k === 'y' || e.shiftKey); }
  });
}

// ---------- Opening things ----------
function showWork() {
  $('#empty').hidden = true; $('#inspector').hidden = false; $('#deck').hidden = false;
  $('#monitor').hidden = !presenter; $('#transport').hidden = !presenter; $('#edit-tools').hidden = !presenter; $('#sound').hidden = !presenter;
  $('#tl-hint').textContent = presenter
    ? 'Space plays · click or drag to move the playhead · drag a piece to reorder, its ends to trim'
    : 'Drag a block to move it · drag its ends to stretch it · click a script line to see what covers it';
}

async function runPlan() {
  if (busy) return;
  document.activeElement?.blur(); // commit a field that is still being typed in
  await new Promise((r) => setTimeout(r, 0));
  busy = true; $('#plan').disabled = true; $('#result').hidden = true;
  status('Starting');
  try {
    project = await api.plan();
    for (const item of project.items) picksOf(item);
    status('');
    selected = (project.items.find((i) => i.kind !== 'none') || project.items[0])?.beat ?? null;
    if (selected != null) selPiece = null;
    paintWarnings();
    if (!presenter) zoom = 0;
    showWork(); paintAll();
  } catch (e) { status(e.message, true); }
  busy = false; $('#plan').disabled = false;
}

function paintWarnings() {
  const all = [...new Set([...(project?.warnings || []), ...(presenter?.warnings || [])])];
  fill($('#warnings'), all.map((w) => h('p', {}, w, h('button', { class: 'x', 'aria-label': 'Dismiss', onclick: (e) => e.target.parentElement.remove() }, '×'))));
}

// ---------- Top bar ----------
function paintBar() {
  const chips = [];
  let name = 'No project open';
  if (presenter) {
    name = presenter.name;
    const jumps = presenter.joins.filter((j) => j.kind === 'jump').length;
    chips.push(h('span', { class: 'chip' }, plural(presenter.pieces.length, 'piece')), h('span', { class: 'chip' }, tc(presenter.duration / presenter.fps)),
      presenter.audioOnly ? h('span', { class: 'chip' }, 'Voiceover')
        : h('span', { class: `chip${jumps ? ' warn' : ''}`, title: 'Cuts on the same camera where the picture does not carry on' }, plural(jumps, 'jump cut')));
  } else if (project) name = project.timelineName || baseName(project.input?.transcriptPath || 'Draft');
  if (project?.items.length) {
    const n = (k) => project.items.filter((i) => i.kind === k).length;
    for (const k of ['broll', 'archive', 'graphic', 'film']) if (n(k)) chips.push(h('span', { class: `chip k-${k}` }, `${n(k)} ${SHORT[k]}`));
  }
  $('#project-name').textContent = name;
  fill($('#chips'), chips);
  $('#undo').disabled = !presenter?.canUndo; $('#redo').disabled = !presenter?.canRedo;
  const ready = !!project && !!settings.outDir;
  $('#export').disabled = !ready;
  $('#export').title = !project ? 'Open a presenter track or plan a draft first' : settings.outDir ? `Saves to ${settings.outDir}` : 'Choose a folder to save the draft to, on the left';
}
const SHORT = { broll: 'B-roll', archive: 'archive', graphic: 'graphics', film: 'to film' };

// ---------- Timeline ----------
// Lanes mirror the tracks in the exported XML, top to bottom, with the presenter and the words underneath.
const LANES = [
  { id: 'graphic', code: 'V3', label: 'Graphics', kinds: ['graphic'] },
  { id: 'cover', code: 'V2', label: 'Cover', kinds: ['broll', 'archive'] },
  { id: 'film', code: 'F', label: 'To film', kinds: ['film'] },
];
const laneOf = (item) => LANES.find((l) => l.kinds.includes(item.kind));
const MIN_LEN = 0.5;
const ZMIN = 4, ZMAX = 400;

const total = () => Math.max(...project.beats.map((b) => b.end), ...project.items.map((i) => i.end || 0), presenter ? presenter.duration / presenter.fps : 0, 1);
const fitZoom = () => Math.max(ZMIN, Math.min(160, ($('#tl-scroll').clientWidth - 40) / total()));
const laneName = (cls, code, label) => h('div', { class: cls }, h('b', { class: 'code' }, code), h('span', {}, label));
const pxPerSec = () => zoom || fitZoom();
const beatOf = (item) => project.beats.find((b) => b.id === item.beat);
const picksOf = (item) => item.picks || (item.picks = item.selected >= 0 ? [item.selected] : []);
function blockLabel(item) {
  const c = item.candidates?.[picksOf(item)[0]];
  if ((item.kind === 'broll' || item.kind === 'archive') && c) return baseName(c.title);
  if (item.kind === 'graphic') return (item.fields || []).map((f) => f.value).filter(Boolean).join(' / ') || item.description;
  return item.description;
}

function paintAll() { paintBar(); paintTimeline(); paintInspector(); }

function paintTimeline() {
  if (!project) return;
  const pps = pxPerSec(), len = total(), width = Math.ceil(len * pps) + 40;
  const place = (el, start, end) => { el.style.left = `${start * pps}px`; el.style.width = `${Math.max(6, (end - start) * pps - 1)}px`; };
  const inner = $('#tl-inner'); inner.style.width = `${width}px`;

  // Ruler: a label at each major step, with lighter ticks between.
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find((s) => s * pps >= 84) || 600;
  inner.style.setProperty('--major', `${step * pps}px`);
  inner.style.setProperty('--minor', `${(step / (step % 3 === 0 && step > 5 ? 3 : 5)) * pps}px`);
  const ruler = h('div', { id: 'ruler' });
  for (let t = 0; t <= len + step; t += step) { const m = h('span', {}, step < 1 ? tc(t) : tc(t).slice(0, 8)); m.style.left = `${t * pps}px`; ruler.append(m); }

  const names = [], rows = [];
  for (const lane of LANES) {
    const items = project.items.filter((i) => lane.kinds.includes(i.kind));
    const cls = `lane l-${lane.id}${items.length ? '' : ' bare'}`;
    names.push(laneName(cls, lane.code, lane.label));
    const row = h('div', { class: cls, 'data-lane': lane.id });
    for (const item of items) {
      const picks = picksOf(item), c = item.candidates?.[picks[0]];
      const unpicked = (item.kind === 'broll' || item.kind === 'archive') && !picks.length;
      const block = h('button', { class: `block ${item.kind}${item.beat === selected ? ' sel' : ''}${unpicked ? ' unpicked' : ''}`, 'data-beat': item.beat,
        title: `${meta.kinds[item.kind]}: ${blockLabel(item)}`, 'aria-label': `${meta.kinds[item.kind]}: ${blockLabel(item)}, ${tc(item.start)} to ${tc(item.end)}` },
      c?.thumb ? h('img', { src: c.thumb, alt: '', draggable: 'false' }) : null, h('span', {}, unpicked ? 'Nothing ticked yet' : blockLabel(item)),
      picks.length > 1 ? h('em', { class: 'more', title: `${picks.length - 1} more ticked as alternatives` }, `+${picks.length - 1}`) : null,
      h('i', { class: 'grip l' }), h('i', { class: 'grip r' }));
      place(block, item.start, item.end);
      row.append(block);
    }
    rows.push(row);
  }
  if (presenter) {
    const sound = presenter.audioOnly ? ' sound' : '';
    names.push(laneName(`lane l-presenter${sound}`, presenter.audioOnly ? 'A1' : 'V1', presenter.audioOnly ? 'Voiceover' : 'Presenter'), laneName('lane l-words subs', 'S', 'Subtitles'));
    rows.push(...presenterLanes(pps));
  } else {
    names.push(laneName('lane l-words', 'S', 'Script'));
    rows.push(h('div', { class: 'lane l-words' }, project.beats.map((b) => {
      const item = project.items.find((i) => i.beat === b.id);
      const block = h('button', { class: `block beat${item && item.kind !== 'none' ? ' covered' : ''}${b.id === selected ? ' sel' : ''}`, 'data-beat': b.id, 'data-script': '1', title: b.text }, h('span', {}, b.text));
      place(block, b.start, b.end);
      return block;
    })));
  }
  const head = play.on ? play.f : cursor;
  const cur = h('div', { id: 'cursor', 'aria-hidden': 'true', hidden: head == null }, h('i'));
  if (head != null) cur.style.transform = `translateX(${(head / fps()) * pps}px)`;
  fill($('#lane-names'), h('div', { class: 'corner' }), names);
  fill(inner, ruler, rows, cur);
  $('#clock').textContent = tc((cursor ?? 0) / fps());
  $('#length').textContent = presenter ? `/ ${tc(presenter.duration / presenter.fps)}` : '';
  $('#zoom-slider').value = String(Math.round((Math.log(pps / ZMIN) / Math.log(ZMAX / ZMIN)) * 100));
  nowCaption = null; markCaption((head ?? 0) / fps());
  if (presenter) { queueWaves(); fillStrips(); }
}

/** Lights the subtitle under the playhead. */
let nowCaption = null;
function markCaption(t) {
  if (!presenter) return;
  const i = presenter.captions.findIndex((c) => t >= c.start && t < c.end);
  if (i === nowCaption) return;
  nowCaption = i;
  document.querySelector('.block.caption.now')?.classList.remove('now');
  if (i >= 0) document.querySelector(`.block.caption[data-i="${i}"]`)?.classList.add('now');
}
/** Draws the playhead at a point on the timeline (frames, fractions allowed) and nothing else. */
function moveHead(f) {
  cursor = Math.max(0, Math.round(f));
  const el = $('#cursor');
  if (el) { el.hidden = false; el.style.transform = `translateX(${(f / fps()) * pxPerSec()}px)`; }
  $('#clock').textContent = tc(cursor / fps());
  markCaption(f / fps());
}
/** Moves the playhead without redrawing the whole timeline, and shows that moment in the viewer. */
function setCursor(frame, { inspect = true } = {}) {
  if (frame == null) { cursor = null; const el = $('#cursor'); if (el) el.hidden = true; } else moveHead(Math.round(frame));
  if (presenter && !play.on) syncMedia();
  if (inspect) paintInspector();
}

/** Update one block's text in place. A full repaint here would swallow the click that ended the typing. */
function relabel(item) {
  const span = document.querySelector(`.block[data-beat="${item.beat}"]:not(.beat) span`);
  if (span) { span.textContent = blockLabel(item); span.parentElement.title = `${meta.kinds[item.kind]}: ${blockLabel(item)}`; }
}

function select(beatId, { keepScroll = false } = {}) {
  selected = beatId;
  if (beatId != null) selPiece = null;
  for (const b of document.querySelectorAll('.block')) b.classList.toggle('sel', b.dataset.beat != null && +b.dataset.beat === beatId);
  paintInspector();
  if (!keepScroll) document.querySelector('.block.sel:not(.beat)')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** How far a block may go before it would run into its neighbours on the same track. */
function limits(item) {
  const lane = laneOf(item);
  const others = project.items.filter((i) => i !== item && lane.kinds.includes(i.kind));
  const before = Math.max(0, ...others.filter((i) => i.end <= item.start + 0.001).map((i) => i.end));
  const after = Math.min(total(), ...others.filter((i) => i.start >= item.end - 0.001).map((i) => i.start));
  return { before, after };
}
/** Snap to the nearest script line or presenter cut when one is close, else to the frame. */
function snap(t, pps) {
  const edges = [...project.beats.flatMap((b) => [b.start, b.end]), ...(presenter ? presenter.pieces.flatMap((p) => [p.start / presenter.fps, p.end / presenter.fps]) : [])];
  if (!edges.length) return Math.round(t * fps()) / fps();
  const near = edges.reduce((best, e) => (Math.abs(e - t) < Math.abs(best - t) ? e : best), edges[0]);
  return Math.abs(near - t) * pps <= 7 ? near : Math.round(t * fps()) / fps();
}
/** Move or stretch an item, keeping it inside its limits. mode: 'move' | 'l' | 'r'. */
function shift(item, mode, start, end, lim) {
  const len = item.end - item.start;
  if (mode === 'move') { start = Math.min(Math.max(start, lim.before), lim.after - len); end = start + len; }
  else if (mode === 'l') { start = Math.min(Math.max(start, lim.before), item.end - MIN_LEN); end = item.end; }
  else { end = Math.max(Math.min(end, lim.after), item.start + MIN_LEN); start = item.start; }
  item.start = start; item.end = end;
}

let drag = null, pdrag = null, scrub = false;
function wireTimeline() {
  const inner = $('#tl-inner'), scroll = $('#tl-scroll');
  const frameAt = (e) => ((e.clientX - inner.getBoundingClientRect().left) / pxPerSec()) * fps();
  inner.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const blockHit = e.target.closest('.block');
    if (e.target.closest('#ruler') || (presenter && (!blockHit || blockHit.classList.contains('caption')))) {
      scrub = true; inner.setPointerCapture(e.pointerId); inner.classList.add('scrubbing'); seekTo(frameAt(e), { inspect: false }); return;
    }
    if (e.target.closest('.block.piece')) { pieceDown(e); return; }
    const block = e.target.closest('.block');
    if (!block || !block.dataset.beat) return;
    const item = project.items.find((i) => i.beat === +block.dataset.beat);
    select(+block.dataset.beat, { keepScroll: true });
    if (block.dataset.script || !item) return;
    const mode = e.target.classList.contains('grip') ? (e.target.classList.contains('l') ? 'l' : 'r') : 'move';
    drag = { item, block: document.querySelector('.block.sel:not(.beat)'), mode, x: e.clientX, start: item.start, end: item.end, lim: limits(item), pps: pxPerSec(), moved: false };
    drag.block.setPointerCapture(e.pointerId);
  });
  inner.addEventListener('pointermove', (e) => {
    if (scrub) { seekTo(frameAt(e), { inspect: false }); return; }
    if (pdrag) { pieceMove(e); return; }
    if (!drag) return;
    const dx = e.clientX - drag.x;
    if (!drag.moved && Math.abs(dx) < 3) return;
    drag.moved = true; drag.block.classList.add('dragging');
    const dt = dx / drag.pps, { item, pps } = drag;
    if (drag.mode === 'move') {
      // Snap whichever end lands nearest a script line.
      const s = snap(drag.start + dt, pps), en = snap(drag.end + dt, pps), len = drag.end - drag.start;
      const start = Math.abs(s - (drag.start + dt)) <= Math.abs(en - (drag.end + dt)) ? s : en - len;
      shift(item, 'move', start, start + len, drag.lim);
    } else if (drag.mode === 'l') shift(item, 'l', snap(drag.start + dt, pps), 0, drag.lim);
    else shift(item, 'r', 0, snap(drag.end + dt, pps), drag.lim);
    drag.block.style.left = `${item.start * pps}px`;
    drag.block.style.width = `${Math.max(6, (item.end - item.start) * pps - 1)}px`;
    paintWhen(item);
  });
  const finish = (e) => {
    if (scrub) { scrub = false; inner.classList.remove('scrubbing'); paintInspector(); return; }
    if (pdrag) { pieceUp(e); return; }
    if (drag?.moved) { paintTimeline(); paintInspector(); } drag = null;
  };
  inner.addEventListener('pointerup', finish);
  inner.addEventListener('pointercancel', finish);
  inner.addEventListener('focusin', (e) => {
    const block = e.target.closest('.block');
    if (block?.dataset.piece && block.dataset.piece !== selPiece && !pdrag) { selectPiece(block.dataset.piece); return; }
    if (block?.dataset.beat && +block.dataset.beat !== selected && !drag) select(+block.dataset.beat, { keepScroll: true });
  });
  // Keyboard: arrows nudge the selected block, Shift+arrows change its length, Delete removes it.
  inner.addEventListener('keydown', (e) => {
    if (e.target.closest('.block.piece')) { pieceKey(e); return; }
    const block = e.target.closest('.block:not(.beat)');
    if (!block || !block.dataset.beat) return;
    const item = project.items.find((i) => i.beat === +block.dataset.beat);
    const stepSec = e.altKey ? 1 / fps() : 0.25;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const d = e.key === 'ArrowLeft' ? -stepSec : stepSec;
      if (e.shiftKey) shift(item, 'r', 0, item.end + d, limits(item)); else shift(item, 'move', item.start + d, 0, limits(item));
    } else if (e.key === 'Delete' || e.key === 'Backspace') { item.kind = 'none'; } else return;
    e.preventDefault();
    paintAll();
    document.querySelector(`.block[data-beat="${item.beat}"]:not(.beat)`)?.focus();
  });

  // Zoom keeps the time under the pointer (or the middle of the view) where it is.
  const zoomTo = (next, anchorX = scroll.clientWidth / 2) => {
    const t = (scroll.scrollLeft + anchorX) / pxPerSec();
    zoom = Math.max(ZMIN, Math.min(ZMAX, next));
    paintTimeline();
    scroll.scrollLeft = t * zoom - anchorX;
  };
  $('#zoom-in').addEventListener('click', () => zoomTo(pxPerSec() * 1.4));
  $('#zoom-out').addEventListener('click', () => zoomTo(pxPerSec() / 1.4));
  $('#zoom-fit').addEventListener('click', () => { zoom = 0; paintTimeline(); scroll.scrollLeft = 0; });
  $('#zoom-slider').addEventListener('input', (e) => zoomTo(ZMIN * (ZMAX / ZMIN) ** (e.target.value / 100)));
  scroll.addEventListener('wheel', (e) => {
    if (!project) return;
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomTo(pxPerSec() * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX - scroll.getBoundingClientRect().left); }
    else if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { e.preventDefault(); scroll.scrollLeft += e.deltaY; }
  }, { passive: false });
  window.addEventListener('resize', () => { if (project && !zoom) paintTimeline(); else if (presenter) { queueWaves(); fillStrips(); } });
  let stripTimer = 0;
  scroll.addEventListener('scroll', () => { clearTimeout(stripTimer); stripTimer = setTimeout(fillStrips, 80); }, { passive: true });

  // The tools above the timeline act at the playhead. They never take the keyboard focus, so Space still plays.
  $('#deck-bar').addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  $('#tool-split').addEventListener('click', toolSplit);
  $('#tool-head').addEventListener('click', () => toolTrim('in'));
  $('#tool-tail').addEventListener('click', () => toolTrim('out'));
  $('#tool-delete').addEventListener('click', toolDelete);
  document.addEventListener('keydown', (e) => {
    if (!presenter || e.ctrlKey || e.metaKey || e.target.closest('input, textarea, select, dialog')) return;
    const k = e.key, at = play.on ? play.f : (cursor ?? 0);
    if (k === ' ') { if (e.target.closest('button:not(.block)')) return; togglePlay(); }
    else if (e.target.closest('.block:not(.piece)') || e.altKey) return;
    else if (k === 'ArrowUp') jumpCut(-1);
    else if (k === 'ArrowDown') jumpCut(1);
    else if (k === 'Home') seekTo(0);
    else if (k === 'End') seekTo(presenter.duration);
    else if (k === 'ArrowLeft' || k === 'ArrowRight') seekTo(Math.round(at) + (k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? Math.round(presenter.fps) : 1));
    else if (k === 's' || k === 'S') toolSplit();
    else if (k === 'q' || k === 'Q') toolTrim('in');
    else if (k === 'w' || k === 'W') toolTrim('out');
    else if (k === 'Delete' || k === 'Backspace') toolDelete();
    else return;
    e.preventDefault();
  });
}

// ---------- Inspector: the details of whichever block is selected ----------
function paintWhen(item) {
  const el = $('#when-text');
  if (el) el.textContent = `${tc(item.start)} to ${tc(item.end)}   ${(item.end - item.start).toFixed(1)}s`;
}

function togglePick(item, i) {
  const p = picksOf(item), at = p.indexOf(i);
  if (at >= 0) p.splice(at, 1); else p.push(i);
  item.selected = p[0] ?? -1;
}
function makeFirst(item, i) {
  const p = picksOf(item);
  item.picks = [i, ...p.filter((x) => x !== i)];
  item.selected = i;
}

function candidateCard(item, c, i) {
  const picks = picksOf(item), at = picks.indexOf(i);
  const link = c.kind === 'video-link';
  const what = c.source === 'Your B-roll' ? `Matched: ${c.matched.join(', ')}` : [c.source, c.credit].filter(Boolean).join(' · ');
  const tag = at === 0 ? (link ? 'Link on the marker' : 'On the timeline') : at > 0 ? (link ? 'Link kept' : `Alternative ${at}`) : '';
  return h('div', { class: `cand${at >= 0 ? ' picked' : ''}${at === 0 ? ' first' : ''}` },
    h('button', { class: 'pickbtn', 'aria-pressed': String(at >= 0), title: at >= 0 ? 'Click to untick' : 'Click to tick this one',
      onclick: () => { togglePick(item, i); paintAll(); } },
    c.thumb ? h('img', { src: c.thumb, alt: '', loading: 'lazy' }) : h('div', { class: 'noimg' }, link ? 'Link' : c.kind === 'image' ? 'Picture' : 'Video clip'),
    h('i', { class: 'tick', 'aria-hidden': 'true' }, at >= 0 ? '✓' : ''),
    c.kind !== 'image' ? h('em', { class: 'kindtag' }, link ? 'Link' : 'Video') : null,
    tag ? h('em', { class: 'usetag' }, tag) : null),
    h('div', { class: 'meta' },
      h('div', { class: 'title', title: c.title }, c.title),
      h('div', { class: 'src' }, what),
      c.licence ? h('div', { class: 'src' }, c.licence) : null,
      (c.flags || []).map((f) => h('div', { class: 'flag' }, f))),
    h('div', { class: 'acts' },
      at > 0 ? h('button', { onclick: () => { makeFirst(item, i); paintAll(); }, title: 'Put this one on the timeline, and keep the others as alternatives' }, 'Make first') : null,
      c.pageUrl ? h('button', { onclick: () => api.open(c.pageUrl), title: c.pageUrl }, link ? 'Open link' : 'Source page') : null));
}

let searching = false;
async function searchMore(item, query) {
  if (searching) return;
  searching = true; status(`Searching for "${query}"`);
  try {
    const { candidates, errors } = await api.searchArchive(query);
    const seen = new Set(item.candidates.map((c) => c.pageUrl || c.url || c.title));
    const fresh = candidates.filter((c) => !seen.has(c.pageUrl || c.url || c.title));
    item.candidates.push(...fresh);
    item.lastQuery = query;
    if (item.kind === 'none' || item.kind === 'film') { item.kind = 'archive'; if (!item.description) item.description = query; }
    status(errors.length ? errors.join('  ') : fresh.length ? '' : 'Nothing new was found for that.', errors.length > 0 && !fresh.length);
    paintAll();
  } catch (e) { status(e.message, true); }
  searching = false;
}

function paintInspector() {
  const box = $('#inspector');
  if (!project) return;
  if (presenter && selPiece) { paintPieceInspector(box); return; }
  const item = project.items.find((i) => i.beat === selected);
  if (!item) {
    fill(box, h('p', { class: 'nothing' }, presenter ? 'Select a piece on the presenter track to trim, split or move it.' : 'Select a block or a script line on the timeline.'));
    return;
  }
  const beat = beatOf(item);
  const original = item.originalKind || (item.originalKind = item.kind);
  const repaint = () => paintAll();
  const canArchive = settings.features.archive && settings.archiveSources.length > 0;
  const out = [];

  // You can always drop an idea, turn it into a shot to film, or go and look in the archives.
  const options = [...new Set([original, ...(canArchive ? ['archive'] : []), ...(project.allowed.includes('film') ? ['film'] : []), 'none'])];
  const kindSel = h('select', { id: 'kind', 'aria-label': 'What to show', onchange: (e) => { item.kind = e.target.value; repaint(); } },
    options.map((k) => h('option', { value: k, selected: k === item.kind }, meta.kinds[k])));

  const moved = item.kind !== 'none' && (Math.abs(item.start - beat.start) > 0.01 || Math.abs(item.end - beat.end) > 0.01);
  out.push(h('div', { class: 'head' },
    h('span', { class: `pill k-${item.kind}` }, meta.kinds[item.kind]),
    item.kind !== 'none' ? h('code', { id: 'when-text' }) : null,
    moved ? h('button', { class: 'small', onclick: () => { const l = limits(item); item.start = Math.max(beat.start, l.before); item.end = Math.min(beat.end, l.after); repaint(); } }, 'Snap back to its line') : null));
  out.push(h('p', { class: 'line' }, beat.text));
  const controls = h('div', { class: 'row' }, kindSel);
  if (item.kind !== 'none') controls.append(h('input', { class: 'desc', type: 'text', value: item.description, 'aria-label': 'Description',
    onchange: (e) => { item.description = e.target.value; relabel(item); } }));
  out.push(controls);

  if (item.kind === 'broll' || item.kind === 'archive') {
    const picks = picksOf(item);
    if (item.candidates.length) {
      out.push(h('div', { class: 'candhead' },
        h('strong', {}, `${plural(item.candidates.length, 'candidate')}, ${picks.length} ticked`),
        h('span', {}, 'Tick every one you might use. The first goes on the timeline; the rest are stacked above it, switched off, to try in the edit. Only ticked items are downloaded.')));
      out.push(h('div', { class: 'cands' }, item.candidates.map((c, i) => candidateCard(item, c, i))));
    } else out.push(h('div', { class: 'why' }, 'No candidates yet. Search below.'));
    if (canArchive) {
      const q = h('input', { type: 'text', class: 'q', value: item.lastQuery || item.searchTerms?.[0] || item.description || '', 'aria-label': 'Search the archives for',
        onkeydown: (e) => { if (e.key === 'Enter') searchMore(item, e.target.value.trim()); } });
      out.push(h('div', { class: 'row search' }, q, h('button', { onclick: () => searchMore(item, q.value.trim()) }, item.candidates.length ? 'Find more' : 'Search the archives'),
        h('span', { class: 'why' }, `Looks in ${plural(settings.archiveSources.length, 'source')} ticked on the left.`)));
    }
  }
  if (item.kind === 'graphic') {
    const t = project.templates.find((x) => x.id === item.templateId);
    const grid = h('div', { class: 'fields' }, h('span', {}, 'Template'),
      h('select', { onchange: (e) => {
        const nt = project.templates.find((x) => x.id === e.target.value);
        const old = item.fields.map((f) => f.value);
        item.templateId = nt.id; item.fields = nt.fields.map((name, i) => ({ name, value: old[i] || '' })); repaint();
      } }, project.templates.map((x) => h('option', { value: x.id, selected: x.id === item.templateId }, x.name + (x.placeable ? '' : ' (apply by hand)')))));
    for (const f of item.fields) grid.append(h('span', {}, f.name), h('input', { type: 'text', value: f.value, onchange: (e) => { f.value = e.target.value; relabel(item); } }));
    out.push(grid);
    if (t && !t.placeable) out.push(h('div', { class: 'why' }, 'This template type cannot be laid on an XML timeline, so you get a marker with the text and the length to apply.'));
    else if (t && t.mediaKind === 'video') out.push(h('div', { class: 'why' }, 'This template is a rendered video, so it plays at its own length and cannot stretch to fill a longer block.'));
  }
  const why = [item.kind !== 'none' ? item.reason : '', item.note].filter(Boolean).join(' ');
  if (why) out.push(h('div', { class: 'why' }, why));
  if (item.kind === 'none') out.push(h('div', { class: 'why none' }, 'Nothing covers this line, so the picture stays on the presenter.'));
  fill(box, out);
  if (item.kind !== 'none') paintWhen(item);
}

// ---------- Presenter track ----------
// The pieces live in the main process, which applies each edit and sends back the new layout.
// Times here are timeline frames. A piece's in and out are frames of its own camera clip.
const pf = () => presenter.fps;
const pieceById = (id) => presenter?.pieces.find((p) => p.id === id);
/** Source frames per timeline frame for a piece (1 unless the clip's frame rate differs). */
const srcPerRec = (pc) => (pc.out - pc.in) / Math.max(1, pc.end - pc.start);
const toSrc = (pc, frame) => Math.round(pc.in + (frame - pc.start) * srcPerRec(pc));

function showPresenter(view) {
  presenter = view;
  if (!project) project = { beats: [], items: [], fps: view.fps, warnings: [], allowed: [], templates: [], planner: 'none' };
  if (selPiece && !pieceById(selPiece)) selPiece = null;
  cursor = Math.min(cursor ?? 0, view.duration);
  paintListen();
  showWork(); paintAll();
  if (!play.on) syncMedia(true);
}

async function openPresenter(kind) {
  if (busy || !kind) return;
  busy = true; status(kind === 'piprompter' ? 'Opening the PiPrompter session' : 'Opening the synced timeline');
  try {
    const view = await api.openPresenter(kind);
    lastOpen = kind; selPiece = view.pieces[0]?.id || null; selected = null; cursor = 0; zoom = 0;
    project = null; $('#result').hidden = true;
    resetPlayer();
    status('');
    showPresenter(view);
    paintWarnings();
    settings = await api.getSettings(); // opening may have filled in the subtitles and the folder to save to
    paintSetup(); paintBar();
    $('#reopen').hidden = false;
  } catch (e) { status(e.message, true); }
  busy = false;
}

async function editPresenter(edit, focusId) {
  try {
    showPresenter(await api.editPresenter(edit));
    status('');
    if (focusId) document.querySelector(`.block.piece[data-piece="${focusId}"]`)?.focus();
  } catch (e) { status(e.message, true); }
}
async function undoPresenter(again) {
  if (!presenter) return;
  try { showPresenter(await api.undoPresenter(again)); } catch (e) { status(e.message, true); }
}

/** Drops the presenter track. With nothing planned either, the window goes back to its start. */
async function closePresenter() {
  try { await api.closePresenter(); } catch { /* nothing open */ }
  resetPlayer();
  presenter = null; selPiece = null; cursor = null; lastOpen = null;
  $('#reopen').hidden = true; $('#monitor').hidden = true;
  if (!project?.beats.length) {
    project = null;
    $('#empty').hidden = false; $('#inspector').hidden = true; $('#deck').hidden = true; $('#result').hidden = true;
    fill($('#warnings'));
    paintBar();
    return;
  }
  paintWarnings(); showWork(); paintAll();
}

function selectPiece(id) {
  selPiece = id; selected = null;
  for (const b of document.querySelectorAll('.block')) b.classList.toggle('sel', b.dataset.piece === id);
  paintInspector();
}

function presenterLanes(pps) {
  const fp = pf();
  const place = (el, s, e) => { el.style.left = `${(s / fp) * pps}px`; el.style.width = `${Math.max(6, ((e - s) / fp) * pps - 1)}px`; };
  const lane = h('div', { class: `lane l-presenter${presenter.audioOnly ? ' sound' : ''}` });
  const lines = [...new Set(presenter.pieces.map((p) => p.line ?? p.id))];
  for (const pc of presenter.pieces) {
    const said = pc.words.map((w) => w.text).join(' ');
    const pic = presenter.sources[pc.src]?.hasVideo;
    const block = h('button', { class: `block piece tone${lines.indexOf(pc.line ?? pc.id) % 2}${pc.id === selPiece ? ' sel' : ''}`, 'data-piece': pc.id, title: `${pc.name}${said ? ': ' + said : ''}`,
      'aria-label': `${pc.name}, ${tc(pc.start / fp)} to ${tc(pc.end / fp)}` },
    pic ? h('div', { class: 'strip', 'data-piece': pc.id }) : null,
    h('canvas', { class: 'wave', 'data-piece': pc.id }),
    h('span', { class: 'name' }, pc.name), h('i', { class: 'grip l' }), h('i', { class: 'grip r' }));
    place(block, pc.start, pc.end);
    lane.append(block);
  }
  for (const j of presenter.joins.filter((x) => x.kind === 'jump')) {
    const t = h('i', { class: 'jump', title: 'Jump cut' });
    t.style.left = `${(j.at / fp) * pps}px`;
    lane.append(t);
  }
  const subs = h('div', { class: 'lane l-words subs' }, presenter.captions.map((c, i) => {
    const b = h('div', { class: 'block caption', 'data-i': String(i), title: c.text }, h('span', {}, c.text));
    place(b, c.start * fp, c.end * fp);
    return b;
  }));
  return [lane, subs];
}

/** The nearest word edge within a few pixels, else the nearest frame. */
function snapFrame(pc, frame, pps, edge) {
  const fp = pf();
  const edges = pc.words.map((w) => Math.round(edge === 'end' ? w.end : w.start));
  const near = edges.reduce((best, x) => (best == null || Math.abs(x - frame) < Math.abs(best - frame) ? x : best), null);
  return near != null && (Math.abs(near - frame) / fp) * pps <= 7 ? near : Math.round(frame);
}

function pieceDown(e) {
  const block = e.target.closest('.block.piece');
  const pc = pieceById(block.dataset.piece);
  selectPiece(pc.id);
  const mode = e.target.classList.contains('grip') ? (e.target.classList.contains('l') ? 'l' : 'r') : 'move';
  pdrag = { pc, block, mode, x: e.clientX, pps: pxPerSec(), moved: false, frame: null, to: null };
  block.setPointerCapture(e.pointerId);
}

function pieceMove(e) {
  const d = pdrag, dx = e.clientX - d.x;
  if (!d.moved && Math.abs(dx) < 3) return;
  d.moved = true; d.block.classList.add('dragging');
  const fp = pf(), pc = d.pc, df = (dx / d.pps) * fp, dur = presenter.sources[pc.src]?.durationFrames || Infinity;
  const k = srcPerRec(pc);
  if (d.mode === 'move') {
    d.block.style.transform = `translateX(${dx}px)`;
    // Where it would land: after every other piece whose middle is left of this piece's middle.
    const mid = (pc.start + pc.end) / 2 + df;
    const others = presenter.pieces.filter((x) => x !== pc);
    d.to = others.filter((x) => (x.start + x.end) / 2 < mid).length;
    const at = d.to === 0 ? 0 : others[d.to - 1].end;
    let mark = document.getElementById('drop');
    if (!mark) { mark = h('div', { id: 'drop', 'aria-hidden': 'true' }); d.block.parentElement.append(mark); }
    mark.style.left = `${(at / fp) * d.pps - 2}px`;
  } else if (d.mode === 'r') {
    // Lengthen or shorten the tail. It cannot run past the end of the camera clip.
    let end = snapFrame(pc, pc.end + df, d.pps, 'end');
    end = Math.max(pc.start + 1, Math.min(end, pc.start + (dur - pc.in) / k));
    d.frame = end;
    d.block.style.width = `${Math.max(6, ((end - pc.start) / fp) * d.pps - 1)}px`;
  } else {
    // Trim the head. The piece keeps its place and everything after it closes up, so it shrinks from the right.
    let head = snapFrame(pc, pc.start + df, d.pps, 'start');
    head = Math.min(pc.end - 1, Math.max(head, pc.start - pc.in / k));
    d.frame = head;
    d.block.style.width = `${Math.max(6, ((pc.end - head) / fp) * d.pps - 1)}px`;
  }
}

function pieceUp(e) {
  const d = pdrag; pdrag = null;
  document.getElementById('drop')?.remove();
  if (!d.moved) {
    // A click places the cursor, snapped to the start of a word when one is close.
    const rect = $('#tl-inner').getBoundingClientRect();
    seekTo(snapFrame(d.pc, ((e.clientX - rect.left) / d.pps) * pf(), d.pps, 'start'));
    return;
  }
  const pc = d.pc;
  if (d.mode === 'move') {
    const from = presenter.pieces.indexOf(pc);
    if (d.to == null || d.to === from) { paintTimeline(); return; }
    editPresenter({ op: 'move', id: pc.id, to: d.to }, pc.id);
  } else if (d.frame == null) paintTimeline();
  else if (d.mode === 'r') editPresenter({ op: 'trim', id: pc.id, out: toSrc(pc, d.frame) }, pc.id);
  else editPresenter({ op: 'trim', id: pc.id, in: toSrc(pc, d.frame) }, pc.id);
}

const cursorIn = (pc) => cursor != null && cursor > pc.start && cursor < pc.end;
function splitAtCursor(pc) {
  if (!cursorIn(pc)) { status('Click inside this piece, or on one of its words, to place the cursor where it should be split.', true); return; }
  editPresenter({ op: 'split', id: pc.id, at: cursor }, pc.id);
}
function trimToCursor(pc, side) {
  if (!cursorIn(pc)) { status('Place the cursor inside this piece first.', true); return; }
  const at = toSrc(pc, cursor);
  if (side === 'in') cursor = pc.start; // the cursor's word now starts the piece
  editPresenter(side === 'in' ? { op: 'trim', id: pc.id, in: at } : { op: 'trim', id: pc.id, out: at }, pc.id);
}
function movePieceBy(pc, step) {
  const i = presenter.pieces.indexOf(pc), to = i + step;
  if (to < 0 || to >= presenter.pieces.length) return;
  editPresenter({ op: 'move', id: pc.id, to }, pc.id);
}
function removePiece(pc) {
  const i = presenter.pieces.indexOf(pc), next = presenter.pieces[i + 1] || presenter.pieces[i - 1];
  selPiece = next?.id || null;
  editPresenter({ op: 'delete', id: pc.id }, next?.id);
}

// Keyboard on a piece: Alt+arrows move it earlier or later. The other keys work anywhere (see wireTimeline).
function pieceKey(e) {
  const pc = pieceById(e.target.closest('.block.piece').dataset.piece);
  if (!pc || !e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  movePieceBy(pc, e.key === 'ArrowLeft' ? -1 : 1);
  e.preventDefault();
}
/** The tools act on the piece under the playhead. */
function underHead() {
  if (play.on) stopPlay();
  const pc = presenter.pieces.find((p) => cursor > p.start && cursor < p.end);
  if (!pc) status('Put the playhead inside a piece first, not on a cut.', true);
  return pc;
}
function toolSplit() { const pc = underHead(); if (pc) { selPiece = pc.id; splitAtCursor(pc); } }
function toolTrim(side) { const pc = underHead(); if (pc) { selPiece = pc.id; trimToCursor(pc, side); } }
function toolDelete() {
  const pc = pieceById(selPiece);
  if (!pc) { status('Select a piece to delete.', true); return; }
  if (presenter.pieces.length < 2) { status('This is the last piece, so it stays.', true); return; }
  if (play.on) stopPlay();
  removePiece(pc);
}

const JOIN_TEXT = {
  jump: 'Jump cut: the same camera, and the picture does not carry on. Cover it, or fix it in the jump cut pass.',
  angle: 'The camera changes here.',
  continuous: 'The clip carries straight on, so there is no visible cut.',
  cut: 'A cut in the voiceover.',
};

function paintPieceInspector(box) {
  const pc = pieceById(selPiece);
  if (!pc) { fill(box); return; }
  const fp = pf(), src = presenter.sources[pc.src] || {};
  const i = presenter.pieces.indexOf(pc);
  const join = presenter.joins.find((j) => j.after === pc.id);
  const nudge = (side, by) => editPresenter({ op: 'trim', id: pc.id, [side]: pc[side] + by }, pc.id);
  const nudger = (label, side) => h('div', { class: 'nudge' }, h('span', {}, label),
    h('button', { title: 'One second earlier', onclick: () => nudge(side, -Math.round(fp)) }, '−1s'),
    h('button', { title: 'One frame earlier', onclick: () => nudge(side, -1) }, '−1f'),
    h('code', { title: 'Position in the camera clip' }, tc(pc[side] / fp)),
    h('button', { title: 'One frame later', onclick: () => nudge(side, 1) }, '+1f'),
    h('button', { title: 'One second later', onclick: () => nudge(side, Math.round(fp)) }, '+1s'));

  const words = pc.words.length ? h('div', { class: 'words' }, pc.words.map((w) => h('button', {
    class: `word${cursor != null && Math.abs(cursor - Math.round(w.start)) < 1 ? ' at' : ''}`,
    title: `${tc(w.start / fp)}. Put the cursor here`,
    onclick: () => seekTo(Math.max(pc.start, Math.round(w.start))),
  }, w.text))) : h('div', { class: 'why' }, 'No subtitles fall inside this piece.');

  const heard = pc.heard && pc.script && pc.heard.replace(/\W/g, '').toLowerCase() !== pc.script.replace(/\W/g, '').toLowerCase();
  const can = cursorIn(pc);
  fill(box,
    h('div', { class: 'head' },
      h('span', { class: 'pill k-presenter' }, pc.name),
      h('code', {}, `${tc(pc.start / fp)} to ${tc(pc.end / fp)}   ${((pc.end - pc.start) / fp).toFixed(2)}s`),
      h('span', { class: 'why' }, `Piece ${i + 1} of ${presenter.pieces.length} · ${src.name || pc.src}${src.camera ? ` · camera ${src.camera}` : ''} · ${plural(pc.audio.length, 'sound track')}`)),
    pc.script ? h('p', { class: 'line' }, pc.script) : null,
    heard ? h('div', { class: 'why' }, `Heard: ${pc.heard}`) : null,
    join ? h('div', { class: `why${join.kind === 'jump' ? ' jumpnote' : ''}` }, `Cut before this piece. ${JOIN_TEXT[join.kind]}`) : null,
    h('div', { class: 'panel' },
      h('div', { class: 'label' }, 'Words', h('span', {}, 'Click a word to put the cursor there.')),
      words,
      h('div', { class: 'row' },
        h('button', { onclick: () => splitAtCursor(pc), disabled: !can, title: 'S' }, 'Split at cursor'),
        h('button', { onclick: () => trimToCursor(pc, 'in'), disabled: !can }, 'Start here'),
        h('button', { onclick: () => trimToCursor(pc, 'out'), disabled: !can }, 'End here'))),
    h('div', { class: 'panel' },
      h('div', { class: 'label' }, 'Trim and order'),
      h('div', { class: 'row trims' }, nudger('In', 'in'), nudger('Out', 'out')),
      h('div', { class: 'row' },
        h('button', { onclick: () => movePieceBy(pc, -1), disabled: i === 0, title: 'Alt+Left' }, 'Move earlier'),
        h('button', { onclick: () => movePieceBy(pc, 1), disabled: i === presenter.pieces.length - 1, title: 'Alt+Right' }, 'Move later'),
        h('button', { class: 'danger', onclick: () => removePiece(pc), disabled: presenter.pieces.length < 2, title: 'Delete' }, 'Delete piece'))));
}

// ---------- Settings and updates ----------
const UPDATE_TEXT = {
  idle: '', checking: 'Checking for updates...', current: 'You have the latest version.',
  source: 'Running from the source folder, so updates are not checked here. Use the installed app.',
};
function showUpdate(u) {
  // Top bar: only while something is on its way or ready.
  const btn = $('#update');
  btn.hidden = !['available', 'downloading', 'ready'].includes(u.state);
  btn.disabled = u.state === 'downloading';
  btn.classList.toggle('ready', u.state === 'ready');
  btn.textContent = u.state === 'ready' ? `Restart to update to v${u.version}` : u.state === 'available' ? `Get v${u.version}` : `Downloading v${u.version || ''} ${u.percent || 0}%`;
  btn.title = u.state === 'ready' ? 'Or carry on: it installs when you close Blockout' : u.state === 'available' ? 'Download the new version' : 'A new version is downloading in the background';
  // Settings window.
  $('#update-status').textContent = UPDATE_TEXT[u.state] ?? (u.state === 'error' ? `Could not check: ${u.error}` : u.state === 'available' ? `Version ${u.version} is available.`
    : u.state === 'downloading' ? `Downloading version ${u.version || ''}, ${u.percent || 0}%.` : `Version ${u.version} is ready. It installs when you close Blockout.`);
  $('#update-status').classList.toggle('bad', u.state === 'error');
  const get = $('#get-update');
  get.hidden = !(u.state === 'available' || u.state === 'ready');
  get.textContent = u.state === 'ready' ? 'Restart now to update' : 'Download it';
  $('#check-update').disabled = u.state === 'checking' || u.state === 'downloading';
}
const updateAction = () => {
  const ready = $('#update').classList.contains('ready');
  return ready ? api.installUpdate() : api.downloadUpdate().catch((e) => status(e.message, true));
};

function wireSettings() {
  const dlg = $('#settings');
  $('#set-version').textContent = `Blockout ${meta.version ? 'v' + meta.version : ''}`;
  $('#open-settings').addEventListener('click', () => {
    $('#auto-update').checked = settings.autoUpdate !== false;
    $('#min-width').value = String([0, 1280, 1920, 3840].includes(settings.minWidth) ? settings.minWidth : 1920);
    paintAi();
    dlg.showModal();
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); // a click outside closes it
  $('#check-update').addEventListener('click', async () => {
    $('#update-status').textContent = UPDATE_TEXT.checking;
    try { showUpdate(await api.checkUpdate()); } catch (e) { showUpdate({ state: 'error', error: e.message }); }
  });
  $('#get-update').addEventListener('click', updateAction);
  $('#update').addEventListener('click', updateAction);
  $('#auto-update').addEventListener('change', (e) => save({ autoUpdate: e.target.checked }));
  $('#min-width').addEventListener('change', (e) => save({ minWidth: +e.target.value }));
  $('#open-data').addEventListener('click', () => api.open(meta.userData));
  $('#open-repo').addEventListener('click', () => api.open('https://github.com/sleeypyshoes/Blockout'));
}

// ---------- Export ----------
async function runExport() {
  if (busy || !project) return;
  document.activeElement?.blur();
  await new Promise((r) => setTimeout(r, 0));
  busy = true; $('#export').disabled = true; status('Building the timeline');
  try {
    const res = await api.exportDraft(project);
    status('');
    const labels = { subtitles: 'Subtitles for the cut', timeline: 'Timeline XML to import', rights: 'Rights report', shotList: 'Shot list to film', graphics: 'Graphics text sheet', project: 'Blockout project file' };
    const c = res.count;
    const parts = [c.broll && plural(c.broll, 'B-roll shot'), c.archive && plural(c.archive, 'archive item'), c.alternatives && `${plural(c.alternatives, 'alternative')} stacked above, switched off`,
      c.archiveLinks && plural(c.archiveLinks, 'link'), c.graphic && plural(c.graphic, 'graphic'), c.film && plural(c.film, 'shot to film')].filter(Boolean);
    $('#result').hidden = false;
    fill($('#result'),
      h('button', { class: 'x', 'aria-label': 'Close', onclick: () => { $('#result').hidden = true; } }, '×'),
      h('h3', {}, 'Timeline built'),
      h('div', {}, [presenter ? `The presenter track, ${plural(presenter.pieces.length, 'piece')}, as you cut it here.` : '', parts.length ? `${parts.join(', ')}.` : '', res.markers ? `${plural(res.markers, 'marker')} explain each choice.` : ''].filter(Boolean).join(' ')),
      h('ul', {}, Object.entries(res.files).map(([k, f]) => h('li', {}, `${labels[k] || k}: `, h('code', {}, baseName(f))))),
      res.warnings.map((w) => h('div', { class: 'warn' }, w)),
      h('button', { onclick: () => api.open(res.outDir) }, 'Open the folder'));
    $('#result').scrollIntoView({ block: 'nearest' });
  } catch (e) { status(e.message, true); }
  busy = false; paintBar();
}

(async () => {
  meta = await api.meta();
  settings = await api.getSettings();
  wireSetup();
  wireSettings();
  wireTimeline();
  wirePlayer();
  paintSetup();
  paintBar();
  api.onProgress((m) => { if (busy) status(m); });
  $('#version').textContent = meta.version ? `v${meta.version}` : '';
  if (api.onUpdate) { api.onUpdate(showUpdate); showUpdate(await api.getUpdate()); }
  // Carry on where the last visit left off.
  const again = settings.lastOpenKind;
  if (again && settings[again === 'piprompter' ? 'sessionPath' : 'presenterTimelinePath']) openPresenter(again);
})();
