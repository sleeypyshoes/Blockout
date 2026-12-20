// Graphics templates. Blockout does not draw graphics. It picks one of YOUR
// templates for a moment in the script and works out the words that go in it.
//
// A templates folder can hold:
//   - media files (a lower-third .mov with alpha, a title card .png, a .mogrt ...)
//   - optionally a templates.json describing them:
//       [{ "id": "lower-third", "name": "Lower third", "file": "LT_blue.mov",
//          "use": "Introduce a person or place", "fields": ["Name", "Role"], "seconds": 5 }]
// Without templates.json every media file becomes a template with a single "Text" field.

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { VIDEO_EXT, IMAGE_EXT } from './mediainfo.js';

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export async function loadTemplates(dir) {
  dir = path.resolve(dir);
  let names;
  try { names = await readdir(dir); } catch { throw new Error(`The templates folder was not found: ${dir}`); }
  let list = [];
  if (names.includes('templates.json')) {
    let parsed;
    try { parsed = JSON.parse(await readFile(path.join(dir, 'templates.json'), 'utf8')); }
    catch (e) { throw new Error(`templates.json could not be read: ${e.message}`); }
    list = (Array.isArray(parsed) ? parsed : parsed.templates || []).map((t) => ({ ...t }));
  } else {
    list = names.filter((n) => {
      const ext = path.extname(n).toLowerCase();
      return VIDEO_EXT.has(ext) || IMAGE_EXT.has(ext) || ext === '.mogrt' || ext === '.aep';
    }).map((n) => ({ name: path.basename(n, path.extname(n)).replace(/[_-]+/g, ' '), file: n }));
  }
  return list.map((t) => {
    const ext = t.file ? path.extname(t.file).toLowerCase() : '';
    return {
      id: t.id || slug(t.name || t.file || 'template'),
      name: t.name || t.file,
      use: t.use || '',
      fields: Array.isArray(t.fields) && t.fields.length ? t.fields : ['Text'],
      seconds: +t.seconds || 5,
      path: t.file ? path.resolve(dir, t.file) : null,
      // Only ordinary video and picture files can be laid on an XML timeline.
      // .mogrt and .aep templates are listed on a marker and in graphics.csv for you to apply.
      placeable: VIDEO_EXT.has(ext) || IMAGE_EXT.has(ext),
      mediaKind: VIDEO_EXT.has(ext) ? 'video' : IMAGE_EXT.has(ext) ? 'image' : 'other',
    };
  });
}
