// Canned replies in the shape each archive API documents, so tests run offline.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

export function fakeFetch(log = []) {
  return async (url, opts) => {
    const u = new URL(String(url)); log.push(u.href);
    if (u.hostname === 'commons.wikimedia.org') {
      const q = u.searchParams.get('gsrsearch');
      if (/nothing/.test(q)) return json({ batchcomplete: '' });
      return json({ query: { pages: {
        '11': { index: 2, title: 'File:Small scan.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/a/small.jpg', thumburl: 'https://upload.wikimedia.org/a/t-small.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Small_scan.jpg', width: 640, height: 480, extmetadata: { LicenseShortName: { value: 'Public domain' } } }] },
        '10': { index: 1, title: 'File:Intel C4004.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/a/Intel_C4004.jpg', thumburl: 'https://upload.wikimedia.org/a/t.jpg', descriptionurl: 'https://commons.wikimedia.org/wiki/File:Intel_C4004.jpg', width: 3000, height: 2000, extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' }, Artist: { value: '<a href="//x">Thomas Nguyen</a>' } } }] },
      } } });
    }
    if (u.hostname === 'www.loc.gov') return json({ results: [{ title: 'Computer room, 1971', url: 'https://www.loc.gov/item/123/', date: '1971', image_url: ['https://tile.loc.gov/a_150px.jpg#h=150&w=120', 'https://tile.loc.gov/a.jpg#h=1024&w=820'] }] });
    if (u.hostname === 'images-api.nasa.gov') return json({ collection: { items: [{ data: [{ title: 'Apollo Guidance Computer', nasa_id: 'S69-1', center: 'JSC' }], links: [{ render: 'image', href: 'https://images-assets.nasa.gov/image/S69-1/S69-1~thumb.jpg' }] }] } });
    if (u.hostname === 'archive.org') return json({ response: { docs: [{ identifier: 'computer_history_1972', title: 'The Thinking Machine', creator: 'AT&T', year: '1972' }] } });
    if (/upload\.wikimedia\.org|tile\.loc\.gov|images-assets\.nasa\.gov/.test(u.hostname)) return new Response(png, { status: 200 });
    // Sources that want the user's own key. A wrong key is refused, as the real services do.
    const head = (n) => new Headers(opts?.headers || {}).get(n);
    if (u.hostname === 'www.googleapis.com') {
      if (u.searchParams.get('key') !== 'yt-key') return new Response('{}', { status: 403 });
      return json({ items: [{ id: { videoId: 'abc123' }, snippet: { title: 'The 4004 &amp; how it began', channelTitle: 'Chip History', publishedAt: '2021-03-01T00:00:00Z', thumbnails: { medium: { url: 'https://i.ytimg.com/vi/abc123/mqdefault.jpg' } } } }] });
    }
    if (u.hostname === 'api.pexels.com') {
      if (head('Authorization') !== 'px-key') return new Response('{}', { status: 401 });
      if (u.pathname.startsWith('/videos')) return json({ videos: [{ id: 7, url: 'https://www.pexels.com/video/7/', image: 'https://images.pexels.com/v7.jpg', duration: 12, user: { name: 'Ana' }, video_files: [{ link: 'https://videos.pexels.com/7-uhd.mp4', file_type: 'video/mp4', width: 3840, height: 2160 }, { link: 'https://videos.pexels.com/7-sd.mp4', file_type: 'video/mp4', width: 960, height: 540 }] }] });
      return json({ photos: [{ id: 9, alt: 'Circuit board close up', url: 'https://www.pexels.com/photo/9/', width: 6000, height: 4000, photographer: 'Ben', src: { original: 'https://images.pexels.com/9.jpeg', medium: 'https://images.pexels.com/9-m.jpeg' } }] });
    }
    if (u.hostname === 'api.gettyimages.com') {
      if (head('Api-Key') !== 'getty-key') return new Response('{}', { status: 401 });
      return json({ images: [{ id: '55', title: 'Engineer at a mainframe', artist: 'Staff', max_dimensions: { width: 5000, height: 3300 }, display_sizes: [{ name: 'comp', uri: 'https://media.gettyimages.com/55-comp.jpg' }, { name: 'thumb', uri: 'https://media.gettyimages.com/55-thumb.jpg' }], referral_destinations: [{ site_name: 'gettyimages', uri: 'https://www.gettyimages.com/detail/55' }] }] });
    }
    if (u.hostname === 'api.shutterstock.com') {
      if (head('Authorization') !== 'Bearer ss-token') return new Response('{}', { status: 401 });
      return json({ data: [{ id: '77', description: 'Silicon wafer', assets: { preview: { url: 'https://image.shutterstock.com/77-p.jpg' }, large_thumb: { url: 'https://image.shutterstock.com/77-t.jpg' }, huge_jpg: { width: 6000, height: 4000 } } }] });
    }
    if (/pexels\.com|gettyimages\.com|shutterstock\.com/.test(u.hostname)) return new Response(png, { status: 200 });
    if (u.pathname.endsWith('/chat/completions')) {
      const body = JSON.parse(opts.body);
      const beats = [...body.messages[1].content.matchAll(/Beat (\d+)/g)].map((m) => +m[1]);
      return json({ choices: [{ message: { content: '```json\n' + JSON.stringify({ items: beats.map((b) => (
        b === 2 ? { beat: b, kind: 'archive', description: 'The Intel 4004 chip', searchTerms: ['Intel 4004 microprocessor'], reason: 'Named object.', templateId: '', fields: [] }
        : b === 3 ? { beat: b, kind: 'graphic', description: 'Name the designer', searchTerms: [], reason: 'Introduces a person.', templateId: 'lower-third', fields: [{ name: 'name', value: 'Federico Faggin' }, { name: 'Role', value: 'Designer, Intel 4004' }] }
        : b === 4 ? { beat: b, kind: 'broll', description: 'Cleanroom with wafers', searchTerms: ['cleanroom', 'wafer'], reason: 'Shows the process.', templateId: '', fields: [] }
        : b === 5 ? { beat: b, kind: 'video', description: 'made up kind', searchTerms: [], reason: '', templateId: '', fields: [] }
        : b === 6 ? { beat: b, kind: 'broll', description: 'Rocket launch', searchTerms: ['nothing rocket'], reason: 'x', templateId: '', fields: [] }
        : { beat: b, kind: 'none', description: '', searchTerms: [], reason: '', templateId: '', fields: [] })) }) + '\n```' } }] });
    }
    return new Response('not found', { status: 404 });
  };
}
