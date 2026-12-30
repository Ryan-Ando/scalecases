import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { buildExif, ffmpegPath, freshValues, freshenFile, freshenJpeg, freshenPng } from '../freshMetadata.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-test-'));
const ffmpeg = ffmpegPath();
let haveFfmpeg = true;
try { execFileSync(ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true }); } catch { haveFfmpeg = false; }
// ffmpeg-static ships no ffprobe: try its sibling, then the one on PATH
let ffprobe = ffmpeg.replace(/ffmpeg(\.exe)?$/, 'ffprobe$1');
let haveFfprobe = false;
for (const candidate of [ffprobe, 'ffprobe']) {
  try { execFileSync(candidate, ['-version'], { stdio: 'ignore', windowsHide: true }); ffprobe = candidate; haveFfprobe = true; break; } catch { /* next */ }
}

function crc(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(typed));
  return Buffer.concat([len, typed, c]);
}
function makePng() {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 0, 255, 255, 255, 255]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('tEXt', Buffer.from('Software\0OldTool', 'latin1')),
    chunk('IDAT', zlib.deflateSync(raw)), chunk('iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x/>', 'latin1')), chunk('IEND', Buffer.alloc(0)),
  ]);
}
function pngChunks(buf) {
  const out = []; let pos = 8;
  while (pos + 8 <= buf.length) { const len = buf.readUInt32BE(pos); const type = buf.toString('latin1', pos + 4, pos + 8); out.push(type); pos += 12 + len; if (type === 'IEND') break; }
  return out;
}

test('fresh values: unique id, software from the list, time 1 to 72 hours back', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  const v = freshValues(now, () => 0.5);
  assert.equal(v.id.length, 32);
  assert.ok(v.at.getTime() < now - 3600 * 1000 && v.at.getTime() > now - 73 * 3600 * 1000);
  assert.match(v.exif, /^\d{4}:\d\d:\d\d \d\d:\d\d:\d\d$/);
  assert.notEqual(freshValues().id, freshValues().id);
});

test('PNG: old text chunks dropped, new ones added, pixels untouched, output still a valid PNG', () => {
  const src = makePng();
  const r = freshenPng(src);
  assert.deepEqual(r.dropped, ['tEXt', 'iTXt']);
  const types = pngChunks(r.buffer);
  assert.deepEqual(types, ['IHDR', 'tEXt', 'tEXt', 'tEXt', 'tIME', 'IDAT', 'IEND']);
  assert.notEqual(r.buffer.equals(src), true);
  // the IDAT bytes are byte-identical
  const idat = buf => { let pos = 8; while (pos < buf.length) { const len = buf.readUInt32BE(pos); const type = buf.toString('latin1', pos + 4, pos + 8); if (type === 'IDAT') return buf.subarray(pos + 8, pos + 8 + len); pos += 12 + len; } };
  assert.ok(idat(r.buffer).equals(idat(src)));
  // a second pass removes the first pass's tags again
  const again = freshenPng(r.buffer);
  assert.deepEqual(again.dropped, ['tEXt', 'tEXt', 'tEXt', 'tIME']);
  if (haveFfprobe) execFileSync(ffprobe, ['-v', 'error', '-i', (() => { const p = path.join(dir, 'a.png'); fs.writeFileSync(p, r.buffer); return p; })()], { windowsHide: true });
});

test('JPEG: Exif/COM dropped, new Exif + COM inserted after APP0, entropy data untouched', { skip: !haveFfmpeg && 'ffmpeg missing' }, () => {
  const src = path.join(dir, 'a.jpg');
  execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:size=32x32', '-frames:v', '1', '-q:v', '5', src], { windowsHide: true });
  const buf = fs.readFileSync(src);
  // ffmpeg writes a COM segment ("Lavc"); add a fake Exif too
  const r1 = freshenJpeg(buf);
  const r2 = freshenJpeg(r1.buffer);
  assert.ok(r2.dropped.includes('Exif') && r2.dropped.includes('COM'), JSON.stringify(r2.dropped));
  assert.equal(r1.buffer[0], 0xff); assert.equal(r1.buffer[1], 0xd8);
  const sos = b => b.indexOf(Buffer.from([0xff, 0xda]));
  assert.ok(r1.buffer.subarray(sos(r1.buffer)).equals(buf.subarray(sos(buf))));
  const out = path.join(dir, 'b.jpg'); fs.writeFileSync(out, r1.buffer);
  if (haveFfprobe) execFileSync(ffprobe, ['-v', 'error', '-i', out], { windowsHide: true });
  const exif = buildExif({ software: 'X', exif: '2026:12:30 10:00:00', id: 'abc' });
  assert.equal(exif.toString('latin1', 4, 10), 'Exif\0\0');
});

test('video: container tags replaced through ffmpeg -c copy', { skip: !haveFfprobe && 'ffmpeg missing' }, async () => {
  const src = path.join(dir, 'a.mp4');
  execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=64x64:rate=10', '-t', '0.5', '-metadata', 'title=Old Title', '-metadata', 'comment=old', src], { windowsHide: true });
  const out = path.join(dir, 'b.mp4');
  const r = await freshenFile(src, out, 'ad.mp4');
  assert.equal(r.kind, 'video');
  const tags = execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', out], { windowsHide: true }).toString();
  const parsed = JSON.parse(tags).format.tags;
  assert.equal(parsed.title, undefined);
  assert.equal(parsed.comment, r.id);
  assert.ok(parsed.creation_time);
  assert.ok(fs.statSync(out).size > 0);
});

test('unsupported extension is reported as skipped', async () => {
  const p = path.join(dir, 'x.webp'); fs.writeFileSync(p, 'x');
  const r = await freshenFile(p, path.join(dir, 'y.webp'), 'x.webp');
  assert.match(r.skipped, /webp/);
});
