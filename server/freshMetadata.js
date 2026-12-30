// "Fresh metadata" for a creative before it is uploaded to AdManage (Relaunch launcher checkbox).
// The pixels and the encoded video streams are untouched; only the container metadata changes:
// every existing text/EXIF/XMP/comment tag is dropped and a new set is written (new unique id,
// new creation time, new software tag). The file bytes, and so its hash, differ from the original.
//
//   PNG   chunk rewrite in process (tEXt/zTXt/iTXt/tIME/eXIf dropped, new tEXt + tIME added)
//   JPEG  segment rewrite in process (APP1 Exif/XMP, APP13, COM dropped; new APP1 Exif + COM added)
//   video ffmpeg -c copy with -map_metadata -1 and new tags (ffmpeg-static, FFMPEG_PATH or PATH)
//   other left as is, reported as skipped
import crypto from 'crypto';
import fs from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createRequire } from 'module';
import zlib from 'zlib';

const run = promisify(execFile);
const require = createRequire(import.meta.url);

export const SOFTWARE = { image: ['Adobe Photoshop 27.0', 'Canva', 'Figma', 'Affinity Photo 3'], video: ['Adobe Premiere Pro 2026', 'CapCut 13.4', 'DaVinci Resolve 20'] };

export function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const bundled = require('ffmpeg-static');
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch { /* not installed */ }
  return 'ffmpeg';
}

// New values for one file. Creation time: a random moment 1 to 72 hours ago, so files freshened
// together do not share a timestamp.
export function freshValues(now = Date.now(), rnd = Math.random, kind = 'image') {
  const at = new Date(now - Math.floor((1 + rnd() * 71) * 3600 * 1000) - Math.floor(rnd() * 3600 * 1000));
  const pad = n => String(n).padStart(2, '0');
  return {
    id: crypto.randomUUID().replace(/-/g, ''),
    software: (SOFTWARE[kind] || SOFTWARE.image)[Math.floor(rnd() * (SOFTWARE[kind] || SOFTWARE.image).length)],
    at,
    iso: at.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    exif: `${at.getUTCFullYear()}:${pad(at.getUTCMonth() + 1)}:${pad(at.getUTCDate())} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}:${pad(at.getUTCSeconds())}`,
  };
}

// ── PNG ──────────────────────────────────────────────────────────────────────────────────────
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'tIME', 'eXIf']);

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([len, typed, crc]);
}

export function freshenPng(buf, v = freshValues()) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG');
  const out = [PNG_SIG];
  const dropped = [];
  let pos = 8, inserted = false;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + len;
    if (end > buf.length) throw new Error('truncated PNG');
    if (PNG_DROP.has(type)) dropped.push(type);
    else out.push(buf.subarray(pos, end));
    if (type === 'IHDR' && !inserted) {
      inserted = true;
      const text = (k, s) => pngChunk('tEXt', Buffer.from(`${k}\0${s}`, 'latin1'));
      const t = Buffer.alloc(7);
      t.writeUInt16BE(v.at.getUTCFullYear()); t[2] = v.at.getUTCMonth() + 1; t[3] = v.at.getUTCDate();
      t[4] = v.at.getUTCHours(); t[5] = v.at.getUTCMinutes(); t[6] = v.at.getUTCSeconds();
      out.push(text('Software', v.software), text('Creation Time', v.iso), text('Comment', v.id), pngChunk('tIME', t));
    }
    pos = end;
    if (type === 'IEND') break;
  }
  return { buffer: Buffer.concat(out), kind: 'png', dropped, added: ['Software', 'Creation Time', 'Comment', 'tIME'] };
}

// ── JPEG ─────────────────────────────────────────────────────────────────────────────────────
// Minimal TIFF/Exif builder: IFD0 (Software, DateTime, Exif pointer) + Exif IFD
// (DateTimeOriginal, DateTimeDigitized, ImageUniqueID). Little-endian, entries sorted by tag.
function tiffAscii(s) { return Buffer.from(s + '\0', 'latin1'); }
function buildIfd(entries, baseOffset) {
  // entries: [{ tag, type, value: Buffer | number }], type 2 = ASCII, 4 = LONG
  const sorted = entries.slice().sort((a, b) => a.tag - b.tag);
  const head = Buffer.alloc(2 + sorted.length * 12 + 4);
  head.writeUInt16LE(sorted.length, 0);
  const tail = [];
  let dataOffset = baseOffset + head.length;
  sorted.forEach((e, i) => {
    const o = 2 + i * 12;
    head.writeUInt16LE(e.tag, o);
    head.writeUInt16LE(e.type, o + 2);
    if (e.type === 4) { head.writeUInt32LE(1, o + 4); head.writeUInt32LE(e.value, o + 8); return; }
    head.writeUInt32LE(e.value.length, o + 4);
    if (e.value.length <= 4) { e.value.copy(head, o + 8); return; }
    head.writeUInt32LE(dataOffset, o + 8);
    const padded = e.value.length % 2 ? Buffer.concat([e.value, Buffer.alloc(1)]) : e.value;
    tail.push(padded); dataOffset += padded.length;
  });
  head.writeUInt32LE(0, 2 + sorted.length * 12);   // next IFD
  return Buffer.concat([head, ...tail]);
}

export function buildExif(v) {
  const header = Buffer.from('II\x2a\x00\x08\x00\x00\x00', 'latin1');   // TIFF, IFD0 at 8
  const ifd0Entries = [
    { tag: 0x0131, type: 2, value: tiffAscii(v.software) },
    { tag: 0x0132, type: 2, value: tiffAscii(v.exif) },
    { tag: 0x8769, type: 4, value: 0 },   // patched below
  ];
  const ifd0Size = buildIfd(ifd0Entries, 8).length;
  const exifOffset = 8 + ifd0Size;
  ifd0Entries[2].value = exifOffset;
  const ifd0 = buildIfd(ifd0Entries, 8);
  const exifIfd = buildIfd([
    { tag: 0x9003, type: 2, value: tiffAscii(v.exif) },
    { tag: 0x9004, type: 2, value: tiffAscii(v.exif) },
    { tag: 0xa420, type: 2, value: tiffAscii(v.id) },
  ], exifOffset);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), header, ifd0, exifIfd]);
  const len = Buffer.alloc(2); len.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xe1]), len, payload]);
}

export function freshenJpeg(buf, v = freshValues()) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
  const out = [Buffer.from([0xff, 0xd8])];
  const dropped = [];
  let pos = 2, inserted = false;
  const insert = () => {
    if (inserted) return;
    inserted = true;
    out.push(buildExif(v));
    const com = Buffer.from(v.id, 'latin1');
    const len = Buffer.alloc(2); len.writeUInt16BE(com.length + 2);
    out.push(Buffer.from([0xff, 0xfe]), len, com);
  };
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) throw new Error('bad JPEG segment');
    const marker = buf[pos + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { out.push(buf.subarray(pos, pos + 2)); pos += 2; continue; }
    if (marker === 0xda) {   // SOS: entropy-coded data follows to the end; keep everything
      insert();
      out.push(buf.subarray(pos));
      break;
    }
    const len = buf.readUInt16BE(pos + 2);
    const end = pos + 2 + len;
    if (end > buf.length) throw new Error('truncated JPEG');
    const seg = buf.subarray(pos, end);
    const isApp1 = marker === 0xe1;
    const drop = isApp1 || marker === 0xed || marker === 0xfe;   // Exif/XMP, Photoshop/IPTC, comment
    if (drop) dropped.push(isApp1 ? (seg.toString('latin1', 4, 8) === 'Exif' ? 'Exif' : 'APP1') : marker === 0xed ? 'APP13' : 'COM');
    else out.push(seg);
    if (marker === 0xe0 || (marker !== 0xe0 && !drop && !inserted && marker !== 0xe2 && marker !== 0xee)) {
      // right after JFIF (APP0); or before the first non-app segment when there is no APP0
      if (marker === 0xe0 || marker < 0xe0 || marker > 0xef) insert();
    }
    pos = end;
  }
  return { buffer: Buffer.concat(out), kind: 'jpeg', dropped, added: ['Exif Software', 'Exif DateTime', 'Exif DateTimeOriginal', 'Exif ImageUniqueID', 'COM'] };
}

// ── video ────────────────────────────────────────────────────────────────────────────────────
export async function freshenVideo(inPath, outPath, v = freshValues(), ffmpeg = ffmpegPath()) {
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', inPath,
    '-map', '0', '-c', 'copy', '-map_metadata', '-1',
    '-metadata', `creation_time=${v.iso}`, '-metadata', `comment=${v.id}`, '-metadata', 'title=',
  ];
  if (/\.(mp4|m4v|mov)$/i.test(outPath)) args.push('-movflags', '+faststart');
  args.push(outPath);
  try {
    await run(ffmpeg, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  } catch (e) {
    throw new Error(`ffmpeg failed: ${(e.stderr || e.message || '').toString().trim().split('\n').pop()}`);
  }
  return { kind: 'video', dropped: ['all container tags'], added: ['creation_time', 'comment'] };
}

export const IMAGE_RE = /\.(png|jpe?g)$/i;
export const VIDEO_RE = /\.(mp4|m4v|mov|webm)$/i;

// Rewrites inPath into outPath. Returns { kind, dropped, added } or { skipped: reason } (outPath
// is then not written).
export async function freshenFile(inPath, outPath, name = inPath) {
  const v = freshValues(Date.now(), Math.random, VIDEO_RE.test(name) ? 'video' : 'image');
  if (/\.png$/i.test(name)) {
    const r = freshenPng(await fs.promises.readFile(inPath), v);
    await fs.promises.writeFile(outPath, r.buffer);
    return { kind: r.kind, dropped: r.dropped, added: r.added, id: v.id };
  }
  if (/\.jpe?g$/i.test(name)) {
    const r = freshenJpeg(await fs.promises.readFile(inPath), v);
    await fs.promises.writeFile(outPath, r.buffer);
    return { kind: r.kind, dropped: r.dropped, added: r.added, id: v.id };
  }
  if (VIDEO_RE.test(name)) return { ...(await freshenVideo(inPath, outPath, v)), id: v.id };
  return { skipped: `metadata rewrite not supported for ${name.split('.').pop()} files` };
}
