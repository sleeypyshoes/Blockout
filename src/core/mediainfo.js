// Reads duration, frame rate and frame size from video files without any
// external program. Handles MP4 / MOV / M4V (which covers most cameras and
// phones). Uses ffprobe instead if it is installed, which adds MXF, AVI etc.

import { open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';

export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.mxf', '.avi', '.mkv', '.mts', '.webm']);
export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff', '.bmp', '.webp', '.gif', '.psd']);

async function readAtomHeader(fh, pos) {
  const b = Buffer.alloc(16);
  const { bytesRead } = await fh.read(b, 0, 16, pos);
  if (bytesRead < 8) return null;
  let size = b.readUInt32BE(0), head = 8;
  const type = b.toString('latin1', 4, 8);
  if (size === 1) { size = Number(b.readBigUInt64BE(8)); head = 16; }
  return { size, type, head };
}

function* atoms(buf, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p), head = 8;
    const type = buf.toString('latin1', p + 4, p + 8);
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); head = 16; }
    if (size === 0) size = end - p;
    if (size < head || p + size > end) return;
    yield { type, body: p + head, end: p + size };
    p += size;
  }
}
const find = (buf, s, e, type) => { for (const a of atoms(buf, s, e)) if (a.type === type) return a; return null; };

export function parseMoov(buf) {
  const info = {};
  const mvhd = find(buf, 0, buf.length, 'mvhd');
  if (mvhd) {
    const v = buf[mvhd.body];
    const ts = v === 1 ? buf.readUInt32BE(mvhd.body + 20) : buf.readUInt32BE(mvhd.body + 12);
    const d = v === 1 ? Number(buf.readBigUInt64BE(mvhd.body + 24)) : buf.readUInt32BE(mvhd.body + 16);
    if (ts) info.durationSec = d / ts;
  }
  for (const trak of atoms(buf, 0, buf.length)) {
    if (trak.type !== 'trak') continue;
    const mdia = find(buf, trak.body, trak.end, 'mdia');
    if (!mdia) continue;
    const hdlr = find(buf, mdia.body, mdia.end, 'hdlr');
    if (!hdlr || buf.toString('latin1', hdlr.body + 8, hdlr.body + 12) !== 'vide') continue;
    const tkhd = find(buf, trak.body, trak.end, 'tkhd');
    if (tkhd) {
      info.width = buf.readUInt32BE(tkhd.end - 8) >>> 16;
      info.height = buf.readUInt32BE(tkhd.end - 4) >>> 16;
    }
    const mdhd = find(buf, mdia.body, mdia.end, 'mdhd');
    const minf = find(buf, mdia.body, mdia.end, 'minf');
    const stbl = minf && find(buf, minf.body, minf.end, 'stbl');
    const stts = stbl && find(buf, stbl.body, stbl.end, 'stts');
    if (mdhd && stts) {
      const v = buf[mdhd.body];
      const ts = v === 1 ? buf.readUInt32BE(mdhd.body + 20) : buf.readUInt32BE(mdhd.body + 12);
      const d = v === 1 ? Number(buf.readBigUInt64BE(mdhd.body + 24)) : buf.readUInt32BE(mdhd.body + 16);
      const n = buf.readUInt32BE(stts.body + 4);
      let samples = 0;
      for (let i = 0; i < n && stts.body + 16 + i * 8 <= stts.end; i++) samples += buf.readUInt32BE(stts.body + 8 + i * 8);
      if (d && ts && samples) info.fps = samples / (d / ts);
    }
    break;
  }
  return info;
}

async function probeMp4(file) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    let pos = 0;
    while (pos < size) {
      const a = await readAtomHeader(fh, pos);
      if (!a) break;
      const len = a.size === 0 ? size - pos : a.size;
      if (a.type === 'moov') {
        if (len > 256 * 1024 * 1024) return {};
        const buf = Buffer.alloc(len - a.head);
        await fh.read(buf, 0, buf.length, pos + a.head);
        return parseMoov(buf);
      }
      if (len < 8) break;
      pos += len;
    }
    return {};
  } finally { await fh.close(); }
}

function probeFfprobe(file, ffprobe) {
  return new Promise((resolve) => {
    execFile(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=width,height,r_frame_rate:format=duration', '-of', 'json', file], { timeout: 15000 }, (err, out) => {
      if (err) return resolve(null);
      try {
        const j = JSON.parse(out), s = (j.streams || [])[0] || {};
        const [n, d] = String(s.r_frame_rate || '').split('/').map(Number);
        resolve({ width: s.width, height: s.height, fps: n && d ? n / d : undefined, durationSec: +j.format?.duration || undefined });
      } catch { resolve(null); }
    });
  });
}

/** Returns { durationSec, fps, width, height } with whatever could be read. Never throws. */
export async function probe(file, { ffprobe } = {}) {
  const ext = path.extname(file).toLowerCase();
  try {
    if (ffprobe) { const r = await probeFfprobe(file, ffprobe); if (r && r.durationSec) return r; }
    if (['.mp4', '.mov', '.m4v'].includes(ext)) return await probeMp4(file);
  } catch { /* fall through */ }
  return {};
}
