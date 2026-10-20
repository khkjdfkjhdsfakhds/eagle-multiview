'use strict';

// Reads the few header bytes that hold a file's pixel size or play length, so
// the import duplicate check can compare the same fields Eagle's getHashID
// uses without decoding or reading the whole file. Every reader returns null
// when the layout is not one it knows; the caller then falls back.

const fs = require('node:fs/promises');

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const ISO_VIDEO = new Set(['mp4', 'mov', 'm4v', '3gp', 'f4v']);
const EBML_VIDEO = new Set(['webm', 'mkv']);
const MAX_BOXES = 4096;

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
}

function pngSize(head) {
  if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47 || head.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

function gifSize(head) {
  if (head.length < 10 || !/^GIF8[79]a$/.test(head.toString('latin1', 0, 6))) return null;
  return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
}

function webpSize(head) {
  if (head.length < 30 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = head.toString('latin1', 12, 16);
  if (chunk === 'VP8X') return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
  if (chunk === 'VP8L') {
    if (head[20] !== 0x2f) return null;
    const bits = head.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8 ') {
    if (head[23] !== 0x9d || head[24] !== 0x01 || head[25] !== 0x2a) return null;
    return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

function psdSize(head) {
  if (head.length < 26 || head.toString('latin1', 0, 4) !== '8BPS') return null;
  const version = head.readUInt16BE(4);
  if (version !== 1 && version !== 2) return null;
  return { width: head.readUInt32BE(18), height: head.readUInt32BE(14) };
}

function exifOrientation(segment) {
  // segment starts at "Exif\0\0".
  if (segment.length < 14 || segment.toString('latin1', 0, 6) !== 'Exif\0\0') return 0;
  const tiff = segment.subarray(6);
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return 0;
  const le = order === 'II';
  const u16 = offset => (le ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const u32 = offset => (le ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (u16(2) !== 42) return 0;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return 0;
  const count = u16(ifd);
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > tiff.length) return 0;
    if (u16(entry) === 0x0112) return u16(entry + 8);
  }
  return 0;
}

// Eagle takes a JPEG's size from an <img> tag, which applies the EXIF
// orientation, so turned pictures are stored with width and height swapped.
async function jpegSize(handle, fileSize) {
  const start = await readAt(handle, 0, 2);
  if (start.length < 2 || start[0] !== 0xff || start[1] !== 0xd8) return null;
  let position = 2;
  let orientation = 0;
  for (let guard = 0; guard < MAX_BOXES && position + 4 <= fileSize; guard += 1) {
    const marker = await readAt(handle, position, 4);
    if (marker.length < 4 || marker[0] !== 0xff) return null;
    const type = marker[1];
    if (type === 0xff) { position += 1; continue; }
    if (type === 0xd8 || (type >= 0xd0 && type <= 0xd7) || type === 0x01) { position += 2; continue; }
    if (type === 0xd9 || type === 0xda) return null;
    const length = marker.readUInt16BE(2);
    if (length < 2) return null;
    if (JPEG_SOF.has(type)) {
      const frame = await readAt(handle, position + 4, 5);
      if (frame.length < 5) return null;
      const height = frame.readUInt16BE(1);
      const width = frame.readUInt16BE(3);
      return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
    }
    if (type === 0xe1 && !orientation) orientation = exifOrientation(await readAt(handle, position + 4, Math.min(length - 2, 65533)));
    position += 2 + length;
  }
  return null;
}

// ISO media (mp4/mov): the movie header's duration over its time scale.
async function isoDuration(handle, fileSize) {
  const findBox = async (from, to, name) => {
    let position = from;
    for (let guard = 0; guard < MAX_BOXES && position + 8 <= to; guard += 1) {
      const header = await readAt(handle, position, 16);
      if (header.length < 8) return null;
      let size = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let headerSize = 8;
      if (size === 1) {
        if (header.length < 16) return null;
        size = Number(header.readBigUInt64BE(8));
        headerSize = 16;
      } else if (size === 0) {
        size = to - position;
      }
      if (size < headerSize) return null;
      if (type === name) return { start: position + headerSize, end: Math.min(position + size, to) };
      position += size;
    }
    return null;
  };
  const ftyp = await readAt(handle, 4, 4);
  if (ftyp.toString('latin1') !== 'ftyp') return null;
  const moov = await findBox(0, fileSize, 'moov');
  if (!moov) return null;
  const mvhd = await findBox(moov.start, moov.end, 'mvhd');
  if (!mvhd) return null;
  const body = await readAt(handle, mvhd.start, 32);
  if (body.length < 20) return null;
  const version = body[0];
  let timescale;
  let duration;
  if (version === 1) {
    if (body.length < 32) return null;
    timescale = body.readUInt32BE(20);
    duration = Number(body.readBigUInt64BE(24));
  } else {
    timescale = body.readUInt32BE(12);
    duration = body.readUInt32BE(16);
  }
  return timescale > 0 && duration > 0 ? { duration: duration / timescale } : null;
}

function readVint(buffer, offset, keepMarker) {
  const first = buffer[offset];
  if (!first) return null;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length += 1;
  if (length > 8 || offset + length > buffer.length) return null;
  const mask = 0xff >> length;
  let value = keepMarker ? first : first & mask;
  let allOnes = (first & mask) === mask;
  for (let index = 1; index < length; index += 1) {
    value = value * 256 + buffer[offset + index];
    if (buffer[offset + index] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

// Matroska/WebM: Segment > Info > Duration × TimecodeScale, from the head.
async function ebmlDuration(handle) {
  const head = await readAt(handle, 0, 1024 * 1024);
  if (head.length < 4 || head.readUInt32BE(0) !== 0x1a45dfa3) return null;
  const walk = (from, to, wanted) => {
    let position = from;
    while (position < to) {
      const id = readVint(head, position, true);
      if (!id) return null;
      const size = readVint(head, position + id.length, false);
      if (!size) return null;
      const start = position + id.length + size.length;
      const end = size.unknown ? to : start + size.value;
      if (id.value === wanted) return { start, end: Math.min(end, head.length) };
      if (size.unknown) return null;
      position = end;
    }
    return null;
  };
  const header = walk(0, head.length, 0x1a45dfa3);
  if (!header) return null;
  const segment = walk(header.end, head.length, 0x18538067);
  if (!segment) return null;
  const info = walk(segment.start, segment.end, 0x1549a966);
  if (!info) return null;
  let scale = 1000000;
  let duration = null;
  let position = info.start;
  while (position < info.end) {
    const id = readVint(head, position, true);
    const size = id && readVint(head, position + id.length, false);
    if (!size || size.unknown) return null;
    const start = position + id.length + size.length;
    if (id.value === 0x2ad7b1 && size.value <= 8) scale = head.readUIntBE(start, size.value);
    if (id.value === 0x4489) {
      if (size.value === 4) duration = head.readFloatBE(start);
      else if (size.value === 8) duration = head.readDoubleBE(start);
    }
    position = start + size.value;
  }
  return duration > 0 ? { duration: (duration * scale) / 1e9 } : null;
}

// { width, height } for images, { duration } (seconds) for videos, or null.
async function readMediaInfo(filePath, ext, fileSize) {
  const kind = String(ext || '').toLowerCase();
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    if (kind === 'jpg' || kind === 'jpeg' || kind === 'jfif' || kind === 'jpe') return await jpegSize(handle, fileSize);
    if (ISO_VIDEO.has(kind)) return await isoDuration(handle, fileSize);
    if (EBML_VIDEO.has(kind)) return await ebmlDuration(handle);
    const head = await readAt(handle, 0, 32);
    if (kind === 'png') return pngSize(head);
    if (kind === 'gif') return gifSize(head);
    if (kind === 'webp') return webpSize(head);
    if (kind === 'psd' || kind === 'psb' || kind === 'psdt') return psdSize(head);
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

module.exports = { readMediaInfo };
