// Archive search. Three groups of source:
//   free  - no account or key: Wikimedia Commons, Library of Congress, NASA, Internet Archive
//   key   - free, but the service wants the user's own key: Pexels, and YouTube for real results
//   paid  - the user's own account with a paid library: Getty Images, Shutterstock
// Each result carries its source page, licence and credit so they can go
// straight into the rights report. Blockout never treats a result as cleared:
// the licence text is what the source says, and it is the editor's job to check it.
//
// YouTube results are links only. Blockout never downloads from YouTube.
// Paid libraries return a watermarked preview, placed so the edit can be judged; the
// rights report says a licence is still needed.

import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { stripHtml } from './text.js';

const UA = 'Blockout/0.1 (open-source desktop video editing assistant)';

async function getJson(url, fetchFn, headers = {}) {
  const res = await fetchFn(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers } });
  if (res.status === 401 || res.status === 403) throw new Error(Object.keys(headers).length || /[?&]key=/.test(String(url)) ? 'the key was rejected. Check it under archive sources.' : 'it is turning away automated searches at the moment. Search it in your browser instead.');
  if (res.status === 429) throw new Error('the daily or hourly limit for this key has been reached');
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

async function wikimedia(query, { limit, fetchFn }) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  u.search = new URLSearchParams({
    action: 'query', format: 'json', origin: '*', generator: 'search', gsrnamespace: '6',
    gsrsearch: `${query} filetype:bitmap`, gsrlimit: String(limit),
    prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata', iiurlwidth: '480',
  });
  let j = await getJson(u, fetchFn);
  // Commons answers "too busy" quite often, with a normal 200. One more try a moment later usually works.
  if (j.error && /busy|ratelimit/i.test(j.error.code || '')) { await new Promise((r) => setTimeout(r, 1500)); j = await getJson(u, fetchFn); }
  if (j.error) throw new Error(/busy/i.test(j.error.code || '') ? 'its search is too busy right now. Try again in a minute.' : stripHtml(j.error.info) || 'the search failed');
  return Object.values(j.query?.pages || {}).sort((a, b) => (a.index || 0) - (b.index || 0)).map((p) => {
    const ii = (p.imageinfo || [])[0] || {}, m = ii.extmetadata || {};
    return {
      source: 'Wikimedia Commons', kind: 'image', title: String(p.title || '').replace(/^File:/, ''),
      url: ii.url, thumb: ii.thumburl, pageUrl: ii.descriptionurl, width: ii.width, height: ii.height,
      licence: stripHtml(m.LicenseShortName?.value) || 'Unknown: check the source page',
      credit: stripHtml(m.Artist?.value) || stripHtml(m.Credit?.value) || '',
    };
  }).filter((c) => c.url);
}

async function loc(query, { limit, fetchFn }) {
  const u = new URL('https://www.loc.gov/photos/');
  u.search = new URLSearchParams({ q: query, fo: 'json', c: String(limit) });
  const j = await getJson(u, fetchFn);
  return (j.results || []).slice(0, limit).map((r) => {
    const imgs = (r.image_url || []).filter((x) => /\.(jpe?g|png|gif|tif)/i.test(x));
    const full = imgs[imgs.length - 1];
    const size = full && full.match(/#h=(\d+)&w=(\d+)/);
    return {
      source: 'Library of Congress', kind: 'image', title: r.title || 'Untitled',
      url: full && full.split('#')[0], thumb: imgs[0] && imgs[0].split('#')[0], pageUrl: r.url || r.id,
      width: size ? +size[2] : undefined, height: size ? +size[1] : undefined,
      licence: 'Check the rights statement on the source page',
      credit: `Library of Congress${r.date ? ', ' + r.date : ''}`,
    };
  }).filter((c) => c.url);
}

async function nasa(query, { limit, fetchFn }) {
  const u = new URL('https://images-api.nasa.gov/search');
  u.search = new URLSearchParams({ q: query, media_type: 'image' });
  const j = await getJson(u, fetchFn);
  return (j.collection?.items || []).slice(0, limit).map((it) => {
    const d = (it.data || [])[0] || {}, thumb = (it.links || []).find((l) => l.render === 'image')?.href;
    return {
      source: 'NASA', kind: 'image', title: d.title || d.nasa_id,
      // The search only returns a preview. The full-size file is looked up when the picture is downloaded.
      url: thumb ? thumb.replace(/~(thumb|small|medium)\./, '~orig.') : undefined, previewUrl: thumb, thumb,
      pageUrl: d.nasa_id ? `https://images.nasa.gov/details/${encodeURIComponent(d.nasa_id)}` : undefined,
      licence: 'NASA media is generally free to use, but check for third-party credits',
      credit: ['NASA', d.center, d.photographer].filter(Boolean).join(' / '),
    };
  }).filter((c) => c.thumb);
}

async function internetArchive(query, { limit, fetchFn }) {
  const u = new URL('https://archive.org/advancedsearch.php');
  const p = new URLSearchParams({ q: `(${query}) AND mediatype:(movies)`, rows: String(limit), output: 'json' });
  for (const f of ['identifier', 'title', 'licenseurl', 'creator', 'year']) p.append('fl[]', f);
  u.search = p;
  const j = await getJson(u, fetchFn);
  return (j.response?.docs || []).map((d) => ({
    source: 'Internet Archive', kind: 'video-link', title: d.title || d.identifier,
    // Film items are large and come in many versions, so these are offered as a link to open, not downloaded.
    url: undefined, thumb: `https://archive.org/services/img/${d.identifier}`,
    pageUrl: `https://archive.org/details/${d.identifier}`,
    licence: d.licenseurl || 'No licence stated: check the source page',
    credit: [Array.isArray(d.creator) ? d.creator.join(', ') : d.creator, d.year].filter(Boolean).join(', '),
  }));
}

// ---------- YouTube: links only ----------
// With the user's own (free) YouTube Data API key this lists real videos. Without one it
// still gives a link that opens the search on YouTube. Nothing is ever downloaded.
const YT_FLAG = 'Link only. Check the rights before using any of it';
async function youtube(query, { limit, fetchFn, key }) {
  const searchLink = {
    source: 'YouTube', kind: 'video-link', searchLink: true, title: `Search YouTube for "${query}"`,
    pageUrl: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
    licence: 'Not known until you choose a video', credit: '', note: YT_FLAG,
  };
  if (!key) return [searchLink];
  const u = new URL('https://www.googleapis.com/youtube/v3/search');
  u.search = new URLSearchParams({ part: 'snippet', type: 'video', q: query, maxResults: String(limit), safeSearch: 'moderate', key });
  const j = await getJson(u, fetchFn);
  const out = (j.items || []).filter((it) => it.id?.videoId).map((it) => {
    const sn = it.snippet || {}, th = sn.thumbnails || {};
    return {
      source: 'YouTube', kind: 'video-link', title: stripHtml(sn.title) || it.id.videoId,
      thumb: (th.medium || th.high || th.default || {}).url, pageUrl: `https://www.youtube.com/watch?v=${it.id.videoId}`,
      licence: 'Standard YouTube licence unless the video says otherwise', note: YT_FLAG,
      credit: [sn.channelTitle, (sn.publishedAt || '').slice(0, 4)].filter(Boolean).join(', '),
    };
  });
  return out.length ? out : [searchLink];
}

// ---------- Pexels: free stock pictures and video, on the user's own free key ----------
async function pexels(query, { limit, fetchFn, key }) {
  const head = { Authorization: key };
  const pu = new URL('https://api.pexels.com/v1/search'); pu.search = new URLSearchParams({ query, per_page: String(limit) });
  const vu = new URL('https://api.pexels.com/videos/search'); vu.search = new URLSearchParams({ query, per_page: String(limit) });
  const [photos, videos] = await Promise.all([getJson(pu, fetchFn, head), getJson(vu, fetchFn, head).catch(() => ({}))]);
  const out = [];
  for (const v of videos.videos || []) {
    // The largest file up to 4K that is an MP4.
    const f = (v.video_files || []).filter((x) => /mp4/i.test(x.file_type || '') && x.link).sort((a, b) => (b.width || 0) - (a.width || 0)).find((x) => (x.width || 0) <= 3840);
    if (!f) continue;
    out.push({ source: 'Pexels', kind: 'video', title: `Video ${v.id}${v.user?.name ? ' by ' + v.user.name : ''}`, url: f.link, thumb: v.image, pageUrl: v.url,
      width: f.width, height: f.height, durationSec: v.duration, licence: 'Pexels licence (free to use)', credit: v.user?.name || '' });
  }
  for (const p of photos.photos || []) {
    out.push({ source: 'Pexels', kind: 'image', title: p.alt || `Photo ${p.id}`, url: p.src?.original, thumb: p.src?.medium, pageUrl: p.url,
      width: p.width, height: p.height, licence: 'Pexels licence (free to use)', credit: p.photographer || '' });
  }
  return out.filter((c) => c.url).slice(0, limit * 2);
}

// ---------- Paid libraries, on the user's own account ----------
const NEEDS_LICENCE = 'Watermarked preview. Buy a licence before you publish';
async function getty(query, { limit, fetchFn, key }) {
  const u = new URL('https://api.gettyimages.com/v3/search/images/creative');
  u.search = new URLSearchParams({ phrase: query, page_size: String(limit), fields: 'id,title,artist,comp,preview,thumb,max_dimensions,referral_destinations' });
  const j = await getJson(u, fetchFn, { 'Api-Key': key });
  return (j.images || []).map((im) => {
    const size = (name) => (im.display_sizes || []).find((d) => d.name === name)?.uri;
    return {
      source: 'Getty Images', kind: 'image', paid: true, title: im.title || `Getty ${im.id}`,
      url: size('comp') || size('preview'), thumb: size('thumb') || size('preview') || size('comp'),
      pageUrl: (im.referral_destinations || [])[0]?.uri || `https://www.gettyimages.com/detail/${im.id}`,
      // The preview is small; what counts for delivery is the size you can license.
      licensedWidth: im.max_dimensions?.width, licensedHeight: im.max_dimensions?.height,
      licence: 'Licence needed from Getty Images', credit: [im.artist, 'Getty Images'].filter(Boolean).join(' / '), note: NEEDS_LICENCE,
    };
  }).filter((c) => c.url);
}

async function shutterstock(query, { limit, fetchFn, key }) {
  const u = new URL('https://api.shutterstock.com/v2/images/search');
  u.search = new URLSearchParams({ query, per_page: String(limit), view: 'full' });
  const j = await getJson(u, fetchFn, { Authorization: `Bearer ${key}` });
  return (j.data || []).map((d) => {
    const a = d.assets || {};
    return {
      source: 'Shutterstock', kind: 'image', paid: true, title: d.description || `Shutterstock ${d.id}`,
      url: (a.preview_1500 || a.preview_1000 || a.preview || {}).url, thumb: (a.large_thumb || a.small_thumb || a.preview || {}).url,
      pageUrl: `https://www.shutterstock.com/image-photo/${d.id}`,
      licensedWidth: a.huge_jpg?.width, licensedHeight: a.huge_jpg?.height,
      licence: 'Licence needed from Shutterstock', credit: 'Shutterstock', note: NEEDS_LICENCE,
    };
  }).filter((c) => c.url);
}

// group: 'free' needs nothing, 'key' wants the user's own free key, 'paid' wants a paid account's key.
// keyOptional: works without a key, but better with one.
export const ARCHIVE_SOURCES = {
  wikimedia: { label: 'Wikimedia Commons', group: 'free', search: wikimedia },
  loc: { label: 'Library of Congress', group: 'free', search: loc },
  nasa: { label: 'NASA Image Library', group: 'free', search: nasa },
  internetArchive: { label: 'Internet Archive (film, links only)', group: 'free', search: internetArchive },
  youtube: { label: 'YouTube (links only)', group: 'key', keyOptional: true, search: youtube,
    keyLabel: 'YouTube Data API key', keyHelp: 'Without a key you get one link per spot that opens the search on YouTube. With your own free Google key you get the videos themselves, as links. Blockout never downloads from YouTube.',
    keyUrl: 'https://console.cloud.google.com/apis/library/youtube.googleapis.com' },
  pexels: { label: 'Pexels (free stock, pictures and video)', group: 'key', search: pexels,
    keyLabel: 'Pexels API key', keyHelp: 'Free with a Pexels account.', keyUrl: 'https://www.pexels.com/api/' },
  getty: { label: 'Getty Images', group: 'paid', search: getty,
    keyLabel: 'Getty Images API key', keyHelp: 'From your own Getty Images account. Results are watermarked previews until you license them.', keyUrl: 'https://developers.gettyimages.com/' },
  shutterstock: { label: 'Shutterstock', group: 'paid', search: shutterstock,
    keyLabel: 'Shutterstock API token', keyHelp: 'From your own Shutterstock account. Results are watermarked previews until you license them.', keyUrl: 'https://www.shutterstock.com/account/developers/apps' },
};

/** What the window needs to list the sources: no functions. */
export const sourceList = () => Object.fromEntries(Object.entries(ARCHIVE_SOURCES).map(([id, { search, ...rest }]) => [id, rest]));

/**
 * Search the chosen sources. Returns { candidates, errors }. A source that is
 * down or blocked is reported in `errors` and the others still return.
 */
export async function searchArchive(query, { sources = ['wikimedia', 'loc'], limit = 3, minWidth = 1920, fetchFn = fetch, keys = {} } = {}) {
  const candidates = [], errors = [];
  await Promise.all(sources.map(async (id) => {
    const src = ARCHIVE_SOURCES[id];
    if (!src) return;
    const key = keys[id] || '';
    if (src.group !== 'free' && !key && !src.keyOptional) { errors.push(`${src.label}: add your key under archive sources to search it.`); return; }
    try {
      for (const c of await src.search(query, { limit, fetchFn, key })) {
        c.flags = []; c.order = Object.keys(ARCHIVE_SOURCES).indexOf(id); c.sourceId = id;
        const w = c.paid ? c.licensedWidth : c.width, hgt = c.paid ? c.licensedHeight : c.height;
        if (c.kind !== 'video-link' && w && w < minWidth) c.flags.push(`Low resolution (${w}x${hgt})`);
        if (c.note) c.flags.push(c.note);
        delete c.note;
        candidates.push(c);
      }
    } catch (e) { errors.push(`${src.label}: ${e.message}`); }
  }));
  // Keep source order stable, and put full-resolution pictures ahead of low-resolution ones.
  const low = (c) => (c.flags.some((f) => f.startsWith('Low resolution')) ? 1 : 0);
  candidates.sort((a, b) => (low(a) - low(b)) || (a.order - b.order));
  return { candidates, errors };
}

/** Downloads one archive picture or stock video into `dir` and returns the saved path. Never used for links. */
export async function downloadCandidate(c, dir, baseName, { fetchFn = fetch } = {}) {
  if (c.kind === 'video-link' || !c.url) throw new Error(`"${c.title}" is a link, so it is not downloaded.`);
  await mkdir(dir, { recursive: true });
  for (const url of [c.url, c.previewUrl].filter(Boolean)) {
    const res = await fetchFn(url, { headers: { 'User-Agent': UA } });
    if (!res.ok || !res.body) continue;
    const ext = (path.extname(new URL(url).pathname).toLowerCase().match(/^\.(jpe?g|png|gif|tiff?|webp|mp4|mov|webm)$/) || [c.kind === 'video' ? '.mp4' : '.jpg'])[0];
    const file = path.join(dir, baseName + ext);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
    return file;
  }
  throw new Error(`Could not download "${c.title}" from ${c.source}`);
}
