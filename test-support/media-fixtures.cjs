'use strict';
// Minimal synthetic media headers for the duplicate-check tests. Only the
// bytes the header readers look at are real; `bytes` pads the file (with a
// fill byte) so tests can make files larger than Eagle's 4,096,000-byte head.

function pad(buffer, bytes, fill = 0x5a) {
  if (!bytes || bytes <= buffer.length) return buffer;
  return Buffer.concat([buffer, Buffer.alloc(bytes - buffer.length, fill)]);
}

function u32be(value) { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; }
function u16be(value) { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; }

function png(width, height, { bytes = 0, fill } = {}) {
  const head = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    u32be(13), Buffer.from('IHDR'), u32be(width), u32be(height), Buffer.from([8, 6, 0, 0, 0]), u32be(0)
  ]);
  return pad(head, bytes, fill);
}

function gif(width, height, { bytes = 0 } = {}) {
  const head = Buffer.alloc(13);
  head.write('GIF89a', 0, 'latin1');
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  return pad(head, bytes);
}

function psd(width, height, version = 1, { bytes = 0 } = {}) {
  const head = Buffer.alloc(26);
  head.write('8BPS', 0, 'latin1');
  head.writeUInt16BE(version, 4);
  head.writeUInt16BE(3, 12);
  head.writeUInt32BE(height, 14);
  head.writeUInt32BE(width, 18);
  head.writeUInt16BE(8, 22);
  head.writeUInt16BE(3, 24);
  return pad(head, bytes);
}

function riff(chunk, body) {
  const data = Buffer.concat([Buffer.from(chunk, 'latin1'), Buffer.alloc(4), body]);
  data.writeUInt32LE(body.length, 4);
  const head = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), data]);
  head.writeUInt32LE(head.length - 8, 4);
  return head;
}

function webpVP8X(width, height) {
  const body = Buffer.alloc(10);
  body.writeUIntLE(width - 1, 4, 3);
  body.writeUIntLE(height - 1, 7, 3);
  return riff('VP8X', body);
}

function webpVP8L(width, height) {
  const body = Buffer.alloc(10);
  body[0] = 0x2f;
  body.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1);
  return riff('VP8L', body);
}

function webpVP8(width, height) {
  const body = Buffer.alloc(10);
  body[3] = 0x9d; body[4] = 0x01; body[5] = 0x2a;
  body.writeUInt16LE(width, 6);
  body.writeUInt16LE(height, 8);
  return riff('VP8 ', body);
}

function exif(orientation, bigEndian) {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  const w16 = (v, o) => (bigEndian ? tiff.writeUInt16BE(v, o) : tiff.writeUInt16LE(v, o));
  const w32 = (v, o) => (bigEndian ? tiff.writeUInt32BE(v, o) : tiff.writeUInt32LE(v, o));
  tiff.write(bigEndian ? 'MM' : 'II', 0, 'latin1');
  w16(42, 2); w32(8, 4); w16(1, 8);
  w16(0x0112, 10); w16(3, 12); w32(1, 14); w16(orientation, 18);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
}

function segment(type, body) {
  return Buffer.concat([Buffer.from([0xff, type]), u16be(body.length + 2), body]);
}

// SOI, optional APP1 EXIF, optional large APP2 padding, SOF0, then filler.
function jpeg(width, height, { orientation = 0, bigEndian = false, padding = 0, bytes = 0, fill } = {}) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (orientation) parts.push(segment(0xe1, exif(orientation, bigEndian)));
  for (let left = padding; left > 0; left -= 65000) parts.push(segment(0xe2, Buffer.alloc(Math.min(left, 65000), 1)));
  const sof = Buffer.alloc(15);
  sof[0] = 8; sof.writeUInt16BE(height, 1); sof.writeUInt16BE(width, 3); sof[5] = 3;
  parts.push(segment(0xc0, sof));
  parts.push(segment(0xda, Buffer.alloc(10)));
  return pad(Buffer.concat(parts), bytes, fill);
}

function box(type, body) {
  return Buffer.concat([u32be(body.length + 8), Buffer.from(type, 'latin1'), body]);
}

function mp4(seconds, { version = 0, moovAtEnd = false, largeMdat = false, mdatBytes = 64, timescale = 1000, fill = 0x33 } = {}) {
  const ftyp = box('ftyp', Buffer.concat([Buffer.from('isom'), u32be(0), Buffer.from('isommp41')]));
  const duration = Math.round(seconds * timescale);
  let mvhdBody;
  if (version === 1) {
    mvhdBody = Buffer.alloc(32 + 80);
    mvhdBody[0] = 1;
    mvhdBody.writeUInt32BE(timescale, 20);
    mvhdBody.writeBigUInt64BE(BigInt(duration), 24);
  } else {
    mvhdBody = Buffer.alloc(20 + 80);
    mvhdBody.writeUInt32BE(timescale, 12);
    mvhdBody.writeUInt32BE(duration, 16);
  }
  const moov = box('moov', box('mvhd', mvhdBody));
  let mdat;
  if (largeMdat) {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(1, 0);
    header.write('mdat', 4, 'latin1');
    header.writeBigUInt64BE(BigInt(16 + mdatBytes), 8);
    mdat = Buffer.concat([header, Buffer.alloc(mdatBytes, fill)]);
  } else {
    mdat = box('mdat', Buffer.alloc(mdatBytes, fill));
  }
  return Buffer.concat(moovAtEnd ? [ftyp, mdat, moov] : [ftyp, moov, mdat]);
}

function ebml(id, body) {
  // 8-byte size vint for simplicity.
  const size = Buffer.alloc(8);
  size[0] = 0x01;
  size.writeUIntBE(body.length, 2, 6);
  return Buffer.concat([id, size, body]);
}

function webm(seconds, { bytes = 0 } = {}) {
  const header = ebml(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), ebml(Buffer.from([0x42, 0x82]), Buffer.from('webm')));
  const scale = Buffer.concat([Buffer.from([0x2a, 0xd7, 0xb1, 0x83]), Buffer.from([0x0f, 0x42, 0x40])]);
  const durationValue = Buffer.alloc(8);
  durationValue.writeDoubleBE(seconds * 1000);
  const duration = Buffer.concat([Buffer.from([0x44, 0x89, 0x88]), durationValue]);
  const info = ebml(Buffer.from([0x15, 0x49, 0xa9, 0x66]), Buffer.concat([scale, duration]));
  const segment = Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), info]);
  return pad(Buffer.concat([header, segment]), bytes);
}

module.exports = { png, gif, psd, webpVP8X, webpVP8L, webpVP8, jpeg, mp4, webm, pad };
