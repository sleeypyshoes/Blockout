// Waveform peaks for the timeline: the loudest sample in each slice of a WAV file.
// Only plain PCM and float WAV is read (what PiPrompter and most recorders write).
// Anything else returns null and the timeline draws a plain bar instead.

import { open } from 'node:fs/promises';

/** Finds the format and the sample data in a WAV file's header. */
function readHeader(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' && buf.toString('ascii', 0, 4) !== 'RF64') return null;
  if (buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pos = 12, fmt = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4), size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ') {
      let format = buf.readUInt16LE(pos + 8);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(pos + 32); // extensible: the real format is in the sub-format
      fmt = { format, channels: buf.readUInt16LE(pos + 10), rate: buf.readUInt32LE(pos + 12), block: buf.readUInt16LE(pos + 20), bits: buf.readUInt16LE(pos + 22) };
    } else if (id === 'data') return fmt ? { ...fmt, dataStart: pos + 8, dataSize: size } : null;
    pos += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Returns { perSec, duration, peaks } with peaks from 0 to 1, or null when the file is not a WAV this reads.
 * The file is read in pieces, so a long recording does not sit in memory.
 */
export async function wavPeaks(file, perSec = 50) {
  let fh;
  try {
    fh = await open(file, 'r');
    const head = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const h = readHeader(head.subarray(0, bytesRead));
    if (!h || !h.block || !h.rate) return null;
    const bytes = h.bits / 8;
    const sample = h.format === 3 && bytes === 4 ? (b, o) => b.readFloatLE(o)
      : h.format === 1 && bytes === 2 ? (b, o) => b.readInt16LE(o) / 32768
        : h.format === 1 && bytes === 3 ? (b, o) => b.readIntLE(o, 3) / 8388608
          : h.format === 1 && bytes === 4 ? (b, o) => b.readInt32LE(o) / 2147483648 : null;
    if (!sample) return null;
    const { size } = await fh.stat();
    const dataSize = Math.min(h.dataSize || size, size - h.dataStart);
    const frames = Math.floor(dataSize / h.block);
    const per = Math.max(1, Math.round(h.rate / perSec)); // frames in each slice
    const peaks = new Array(Math.ceil(frames / per)).fill(0);
    // Looking at every 8th frame is plenty for a picture of the sound, and far quicker.
    const step = Math.max(1, Math.floor(per / 64));
    const chunkFrames = per * 256;
    const buf = Buffer.alloc(chunkFrames * h.block);
    for (let f = 0; f < frames; f += chunkFrames) {
      const { bytesRead: n } = await fh.read(buf, 0, Math.min(buf.length, (frames - f) * h.block), h.dataStart + f * h.block);
      const got = Math.floor(n / h.block);
      for (let i = 0; i < got; i += step) {
        const v = Math.abs(sample(buf, i * h.block)); // first channel
        const slot = Math.floor((f + i) / per);
        if (v > peaks[slot]) peaks[slot] = v;
      }
    }
    return { perSec: h.rate / per, duration: frames / h.rate, peaks: peaks.map((v) => Math.round(Math.min(1, v) * 1000) / 1000) };
  } catch { return null; } finally { await fh?.close(); }
}

// ---------- Camera files ----------
// Most cameras (Sony, Panasonic, Canon, Blackmagic) record plain PCM sound inside their MP4 or MOV files,
// which can be read straight from the file. Compressed sound (AAC, as phones record) returns null.

const PCM = { twos: 'be', sowt: 'le', lpcm: 'flag', ipcm: 'pcmC', fpcm: 'pcmC', in24: 'be', in32: 'be', fl32: 'be-float' };

/** Reads the boxes inside one stretch of an MP4 file: [{ type, start, end }] where start is the first byte of the contents. */
async function boxes(fh, from, to) {
  const out = [], head = Buffer.alloc(16);
  for (let pos = from; pos + 8 <= to;) {
    const { bytesRead } = await fh.read(head, 0, 16, pos);
    if (bytesRead < 8) break;
    let size = head.readUInt32BE(0), hdr = 8;
    if (size === 1) { size = Number(head.readBigUInt64BE(8)); hdr = 16; } else if (size === 0) size = to - pos;
    if (size < hdr) break;
    out.push({ type: head.toString('latin1', 4, 8), start: pos + hdr, end: Math.min(to, pos + size) });
    pos += size;
  }
  return out;
}
const slurp = async (fh, b) => { const buf = Buffer.alloc(b.end - b.start); await fh.read(buf, 0, buf.length, b.start); return buf; };

/** Peaks from the first PCM sound track of an MP4 or MOV file, in the same shape as wavPeaks. */
export async function mp4Peaks(file, perSec = 50) {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const moov = (await boxes(fh, 0, size)).find((b) => b.type === 'moov');
    if (!moov) return null;
    for (const trak of (await boxes(fh, moov.start, moov.end)).filter((b) => b.type === 'trak')) {
      const mdia = (await boxes(fh, trak.start, trak.end)).find((b) => b.type === 'mdia');
      if (!mdia) continue;
      const inMdia = await boxes(fh, mdia.start, mdia.end);
      const hdlr = inMdia.find((b) => b.type === 'hdlr'), minf = inMdia.find((b) => b.type === 'minf');
      if (!hdlr || !minf || (await slurp(fh, hdlr)).toString('latin1', 8, 12) !== 'soun') continue;
      const stbl = (await boxes(fh, minf.start, minf.end)).find((b) => b.type === 'stbl');
      if (!stbl) continue;
      const t = Object.fromEntries(await Promise.all((await boxes(fh, stbl.start, stbl.end)).map(async (b) => [b.type, await slurp(fh, b)])));
      if (!t.stsd || !t.stsc || !(t.stco || t.co64)) continue;
      // The sample description: 8 bytes of list header, then one entry.
      const e = t.stsd.subarray(8), format = e.toString('latin1', 4, 8), kind = PCM[format];
      if (!kind) return null; // compressed sound
      const version = e.readUInt16BE(16);
      let channels = e.readUInt16BE(24), bits = e.readUInt16BE(26), rate = e.readUInt32BE(32) / 65536, little = kind === 'le', float = kind === 'be-float';
      if (format === 'in24') bits = 24; if (format === 'in32' || format === 'fl32') bits = 32;
      if (version === 2) { // QuickTime's long form, used for lpcm
        rate = e.readDoubleBE(40); channels = e.readUInt32BE(48); bits = e.readUInt32BE(56);
        const flags = e.readUInt32BE(60); float = !!(flags & 1); little = !(flags & 2);
      } else if (kind === 'pcmC') {
        const at = e.indexOf('pcmC', 36, 'latin1');
        little = at > 0 ? !!(e[at + 8] & 1) : false; if (at > 0) bits = e[at + 9];
        float = format === 'fpcm';
      }
      const bytes = bits / 8, block = bytes * channels;
      if (!rate || !block || ![2, 3, 4].includes(bytes)) return null;
      const read = float ? (b, o) => (little ? b.readFloatLE(o) : b.readFloatBE(o))
        : bytes === 2 ? (b, o) => (little ? b.readInt16LE(o) : b.readInt16BE(o)) / 32768
          : bytes === 3 ? (b, o) => (little ? b.readIntLE(o, 3) : b.readIntBE(o, 3)) / 8388608
            : (b, o) => (little ? b.readInt32LE(o) : b.readInt32BE(o)) / 2147483648;
      // Where each chunk of sound sits, and how many sample frames it holds.
      const n = (t.stco || t.co64).readUInt32BE(4);
      const offset = t.stco ? (i) => t.stco.readUInt32BE(8 + i * 4) : (i) => Number(t.co64.readBigUInt64BE(8 + i * 8));
      const runs = []; for (let i = 0, c = t.stsc.readUInt32BE(4); i < c; i++) runs.push([t.stsc.readUInt32BE(8 + i * 12), t.stsc.readUInt32BE(12 + i * 12)]);
      const per = Math.max(1, Math.round(rate / perSec)), step = Math.max(1, Math.floor(per / 64));
      const peaks = [];
      let frame = 0, run = 0, buf = Buffer.alloc(0);
      for (let c = 0; c < n; c++) {
        while (run + 1 < runs.length && runs[run + 1][0] <= c + 1) run++;
        const frames = runs[run][1], want = frames * block;
        if (buf.length < want) buf = Buffer.alloc(want);
        const { bytesRead } = await fh.read(buf, 0, want, offset(c));
        for (let i = 0, got = Math.floor(bytesRead / block); i < got; i += step) {
          const v = Math.abs(read(buf, i * block)), slot = Math.floor((frame + i) / per);
          if (!(peaks[slot] >= v)) peaks[slot] = v;
        }
        frame += frames;
      }
      const tidy = Array.from({ length: Math.ceil(frame / per) }, (_, i) => Math.round(Math.min(1, peaks[i] || 0) * 1000) / 1000);
      return { perSec: rate / per, duration: frame / rate, peaks: tidy };
    }
    return null;
  } catch { return null; } finally { await fh?.close(); }
}

/** Peaks for any file this module can read, else null. */
export const mediaPeaks = (file) => (/\.wav$/i.test(file) ? wavPeaks(file) : /\.(mp4|mov|m4v|mxf)$/i.test(file) && !/\.mxf$/i.test(file) ? mp4Peaks(file) : Promise.resolve(null));
