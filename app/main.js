// Blockout desktop app: main process. All file access, network calls and API
// keys stay on this side. The window only ever sees whether a key is saved.

import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePlan, exportProject, openPresenter, DEFAULT_FEATURES, KINDS } from '../src/core/pipeline.js';
import { applyEdit, presenterView, captions } from '../src/core/presenter.js';
import { PROVIDERS } from '../src/core/llm.js';
import { mediaPeaks } from '../src/core/peaks.js';
import { existsSync } from 'node:fs';
import { ARCHIVE_SOURCES, sourceList, searchArchive } from '../src/core/archive.js';
import updaterPkg from 'electron-updater';

const { autoUpdater } = updaterPkg;

const here = path.dirname(fileURLToPath(import.meta.url));
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

const DEFAULTS = {
  transcriptPath: '', timelinePath: '', sessionPath: '', presenterTimelinePath: '', outDir: '', libraryDir: '', templatesDir: '', brief: '',
  features: { ...DEFAULT_FEATURES }, archiveSources: ['wikimedia', 'loc'], minWidth: 1920,
  ai: { provider: 'none', models: {}, baseUrls: {} }, keys: {}, autoUpdate: true, lastDir: '', outDirAuto: false, lastOpenKind: '',
};
let settings = structuredClone(DEFAULTS);

async function loadSettings() {
  try {
    const saved = JSON.parse(await readFile(settingsFile(), 'utf8'));
    settings = { ...DEFAULTS, ...saved, features: { ...DEFAULTS.features, ...saved.features }, ai: { ...DEFAULTS.ai, ...saved.ai }, keys: saved.keys || {} };
  } catch { /* first run */ }
  if (process.env.BLOCKOUT_PREFILL) Object.assign(settings, JSON.parse(process.env.BLOCKOUT_PREFILL)); // for automated tests
}
async function saveSettings() {
  await mkdir(path.dirname(settingsFile()), { recursive: true });
  await writeFile(settingsFile(), JSON.stringify(settings, null, 2));
}
// Keys are encrypted with the operating system's keychain where it is available.
const encryptKey = (k) => (safeStorage.isEncryptionAvailable() ? { enc: safeStorage.encryptString(k).toString('base64') } : { plain: k });
function readKey(provider) {
  const k = settings.keys[provider];
  if (!k) return '';
  try { return k.enc ? safeStorage.decryptString(Buffer.from(k.enc, 'base64')) : k.plain || ''; } catch { return ''; }
}
const publicSettings = () => ({ ...settings, keys: undefined, savedKeys: Object.fromEntries(Object.keys(settings.keys).map((p) => [p, !!readKey(p)])) });

// Keys for archive sources (YouTube, Pexels, Getty and so on) are kept with the AI keys, under "src:<id>".
const sourceKeys = () => Object.fromEntries(Object.keys(ARCHIVE_SOURCES).map((id) => [id, readKey(`src:${id}`)]).filter(([, k]) => k));

function aiConfig() {
  const provider = settings.ai.provider;
  return { provider, model: settings.ai.models[provider] || '', baseUrl: settings.ai.baseUrls[provider] || '', apiKey: readKey(provider) };
}

let win;
function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 920, minWidth: 1080, minHeight: 680, backgroundColor: '#0d0f13', title: 'Blockout',
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(here, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

const progress = (message) => win && !win.isDestroyed() && win.webContents.send('progress', message);
// Errors travel to the window as plain text so they can be shown as written.
const safe = (fn) => async (_e, ...args) => { try { return { ok: true, value: await fn(...args) }; } catch (e) { return { ok: false, error: e.message || String(e) }; } };

ipcMain.handle('meta', safe(() => ({
  providers: PROVIDERS, kinds: KINDS, keysEncrypted: safeStorage.isEncryptionAvailable(), version: app.getVersion(),
  archiveSources: sourceList(), userData: app.getPath('userData'), packaged: app.isPackaged,
})));
ipcMain.handle('settings:get', safe(() => publicSettings()));
ipcMain.handle('settings:set', safe(async (patch) => {
  const { newKey, ...rest } = patch || {};
  delete rest.keys; delete rest.savedKeys;
  Object.assign(settings, rest);
  if (newKey && newKey.provider) {
    if (newKey.value) settings.keys[newKey.provider] = encryptKey(newKey.value); else delete settings.keys[newKey.provider];
  }
  await saveSettings();
  return publicSettings();
}));
ipcMain.handle('pick', safe(async (kind, key) => {
  const filters = {
    transcript: [{ name: 'Script or captions', extensions: ['srt', 'vtt', 'txt', 'md', 'json'] }],
    timeline: [{ name: 'FCP7 / Premiere XML', extensions: ['xml'] }],
    presenterTimeline: [{ name: 'Synced timeline (FCP7 / Premiere XML)', extensions: ['xml'] }],
  }[kind];
  // Open where the last file or folder was chosen. Failing that, in the PiPrompter session.
  const defaultPath = [settings.lastDir, settings.sessionPath, key && settings[key] && path.dirname(settings[key])].find((d) => d && existsSync(d));
  const res = await dialog.showOpenDialog(win, { ...(filters ? { properties: ['openFile'], filters } : { properties: ['openDirectory', 'createDirectory'] }), ...(defaultPath ? { defaultPath } : {}) });
  if (res.canceled) return null;
  settings.lastDir = path.dirname(res.filePaths[0]);
  if (key === 'outDir') settings.outDirAuto = false; // chosen by hand, so it is left alone from now on
  if (key === 'transcriptPath') settings.transcriptAuto = false;
  await saveSettings();
  return res.filePaths[0];
}));
// The loudest sample in each slice of a sound file, for the waveforms on the timeline.
const peakCache = new Map();
ipcMain.handle('media:peaks', safe((file) => {
  if (!peakCache.has(file)) peakCache.set(file, mediaPeaks(file));
  return peakCache.get(file);
}));
// The presenter track lives here, in the main process, with an undo history.
// The window sends edits as plain data and gets back a fresh view to draw.
let presenter = null;
const undo = [], redo = [];
// A small copy of a camera file plays and scrubs far more smoothly than the original.
// Looks where cameras, Premiere, Resolve and AnySync leave them: beside the file or in a proxy folder next to it.
const proxyCache = new Map();
function findProxy(file) {
  if (proxyCache.has(file)) return proxyCache.get(file);
  const dir = path.dirname(file), stem = path.basename(file, path.extname(file));
  const names = [`${stem}S03`, `${stem}_Proxy`, `${stem}_proxy`, `${stem}-proxy`, `${stem} proxy`, stem];
  let hit = '';
  search: for (const sub of ['Proxy', 'Proxies', 'SUB', 'ProxyMedia', 'Proxy Media', '']) {
    for (const n of names) for (const ext of ['.MP4', '.mp4', '.mov', '.MOV']) {
      const f = path.join(dir, sub, n + ext);
      if (f !== file && existsSync(f)) { hit = f; break search; }
    }
  }
  proxyCache.set(file, hit);
  return hit;
}
const view = () => {
  if (!presenter) return null;
  const v = { ...presenterView(presenter), canUndo: undo.length > 0, canRedo: redo.length > 0 };
  for (const s of Object.values(v.sources)) if (s.hasVideo && s.path) s.proxy = findProxy(s.path);
  return v;
};
ipcMain.handle('presenter:open', safe(async (kind) => {
  // Subtitles saved beside a synced timeline under the same name are picked up without being asked for.
  if (kind !== 'piprompter' && settings.presenterTimelinePath && (!settings.transcriptPath || settings.transcriptAuto)) {
    const srt = settings.presenterTimelinePath.replace(/\.xml$/i, '.srt');
    settings.transcriptPath = existsSync(srt) ? srt : ''; settings.transcriptAuto = existsSync(srt);
    await saveSettings();
  }
  const p = await openPresenter(kind === 'piprompter'
    ? { kind, path: settings.sessionPath }
    : { kind: 'xml', path: settings.presenterTimelinePath, captionsPath: settings.transcriptPath });
  presenter = p; undo.length = 0; redo.length = 0;
  settings.lastOpenKind = kind === 'piprompter' ? 'piprompter' : 'xml'; // opened again when Blockout next starts
  // A session's draft goes in a Blockout folder inside it, unless a folder was chosen by hand.
  if (kind === 'piprompter' && settings.transcriptAuto) { settings.transcriptPath = ''; settings.transcriptAuto = false; await saveSettings(); }
  if (kind === 'piprompter' && (!settings.outDir || settings.outDirAuto)) {
    settings.outDir = path.join(settings.sessionPath, 'Blockout'); settings.outDirAuto = true;
  }
  await saveSettings();
  return view();
}));
ipcMain.handle('presenter:get', safe(() => view()));
ipcMain.handle('presenter:edit', safe((edit) => {
  if (!presenter) throw new Error('Open a presenter track first.');
  const before = JSON.stringify(presenter);
  applyEdit(presenter, edit);
  undo.push(before); if (undo.length > 200) undo.shift();
  redo.length = 0;
  return view();
}));
ipcMain.handle('presenter:undo', safe((again) => {
  const [from, to] = again ? [redo, undo] : [undo, redo];
  if (!presenter || !from.length) return view();
  to.push(JSON.stringify(presenter));
  presenter = JSON.parse(from.pop());
  return view();
}));
ipcMain.handle('presenter:close', safe(async () => { presenter = null; undo.length = 0; redo.length = 0; settings.lastOpenKind = ''; await saveSettings(); return null; }));

ipcMain.handle('plan', safe(async () => {
  const input = { ...settings, keys: undefined, ai: aiConfig(), sourceKeys: sourceKeys() };
  if (presenter) {
    // Plan from the words under the cut as it stands, and keep the presenter track in the project.
    input.segments = captions(presenter); input.fps = presenter.fps; input.timelinePath = '';
  }
  const project = await makePlan(input, { onProgress: progress });
  return project;
}));
ipcMain.handle('export', safe((project) => {
  if (presenter) { project.presenter = presenter; project.fps = presenter.fps; }
  return exportProject(project, { outDir: settings.outDir, onProgress: progress });
}));
// One more search for a spot, when the editor asks for it.
ipcMain.handle('archive:search', safe((query) => {
  if (!String(query || '').trim()) throw new Error('Type what to look for first.');
  if (!settings.archiveSources.length) throw new Error('Switch on at least one archive source, on the left.');
  return searchArchive(String(query).trim(), { sources: settings.archiveSources, minWidth: settings.minWidth, keys: sourceKeys(), limit: 6 });
}));
ipcMain.handle('open', safe((target) => (/^https:\/\//.test(target) ? shell.openExternal(target) : shell.openPath(target))));

// Updates: the installed app checks GitHub Releases at start and every few hours, downloads a new
// version in the background, and installs it when Blockout closes (or at once with "Restart now").
// Running from the source folder skips this.
let update = { state: 'idle' };
const tellUpdate = (patch) => { update = { ...update, ...patch }; if (win && !win.isDestroyed()) win.webContents.send('update', update); };
function startUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = settings.autoUpdate !== false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => tellUpdate({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => tellUpdate({ state: 'current' }));
  autoUpdater.on('update-available', (i) => tellUpdate({ state: autoUpdater.autoDownload ? 'downloading' : 'available', version: i.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => tellUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (i) => tellUpdate({ state: 'ready', version: i.version }));
  autoUpdater.on('error', (e) => tellUpdate({ state: 'error', error: String(e?.message || e).split('\n')[0] }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 4000);
  setInterval(check, 4 * 60 * 60 * 1000);
}
ipcMain.handle('update:get', safe(() => update));
ipcMain.handle('update:install', safe(() => { if (update.state === 'ready') setImmediate(() => autoUpdater.quitAndInstall(false, true)); return true; }));
ipcMain.handle('update:check', safe(async () => {
  if (!app.isPackaged) return tellUpdate({ state: 'source' }), update;
  if (update.state === 'downloading' || update.state === 'ready') return update;
  autoUpdater.autoDownload = settings.autoUpdate !== false;
  await autoUpdater.checkForUpdates();
  return update;
}));
ipcMain.handle('update:download', safe(async () => { tellUpdate({ state: 'downloading', percent: 0 }); await autoUpdater.downloadUpdate(); return update; }));

app.whenReady().then(async () => {
  await loadSettings();
  createWindow();
  startUpdates();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
