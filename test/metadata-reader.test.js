'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { readMetadataBuffer, readPngChunks, parseA1111 } = require('../lib/metadata-reader');

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, typeBuffer, data, Buffer.alloc(4)]);
}

function pngWithText(chunks) {
  const encoded = chunks.map(({ type = 'tEXt', key, value }) => {
    if (type === 'zTXt') return pngChunk(type, Buffer.concat([Buffer.from(`${key}\0\0`, 'latin1'), zlib.deflateSync(Buffer.from(value))]));
    return pngChunk(type, Buffer.concat([Buffer.from(`${key}\0`, 'latin1'), Buffer.from(value)]));
  });
  return Buffer.concat([PNG_SIGNATURE, ...encoded, pngChunk('IEND', Buffer.alloc(0))]);
}

function tiffWithExifComment(comment, byteOrder = 'II') {
  const raw = Buffer.concat([Buffer.from('ASCII\0\0\0', 'ascii'), Buffer.from(comment), Buffer.from([0])]);
  const tiff = Buffer.alloc(44 + raw.length);
  const write16 = byteOrder === 'II' ? tiff.writeUInt16LE.bind(tiff) : tiff.writeUInt16BE.bind(tiff);
  const write32 = byteOrder === 'II' ? tiff.writeUInt32LE.bind(tiff) : tiff.writeUInt32BE.bind(tiff);
  tiff.write(byteOrder, 0, 'ascii');
  write16(42, 2);
  write32(8, 4);
  write16(1, 8);
  write16(0x8769, 10);
  write16(4, 12);
  write32(1, 14);
  write32(26, 18);
  write32(0, 22);
  write16(1, 26);
  write16(0x9286, 28);
  write16(7, 30);
  write32(raw.length, 32);
  write32(44, 36);
  write32(0, 40);
  raw.copy(tiff, 44);
  return tiff;
}

function jpegWithExifComment(comment) {
  const tiff = tiffWithExifComment(comment);
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(exif.length + 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), size, exif, Buffer.from([0xff, 0xd9])]);
}

function webpWithExifComment(comment) {
  const tiff = tiffWithExifComment(comment, 'MM');
  const chunkSize = Buffer.alloc(4);
  chunkSize.writeUInt32LE(tiff.length);
  const padding = tiff.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  const body = Buffer.concat([Buffer.from('WEBPEXIF', 'ascii'), chunkSize, tiff, padding]);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), riffSize, body]);
}

test('parses Automatic1111 prompts, parameters, and LoRA tokens', () => {
  const metadata = parseA1111('portrait <lora:detail:0.75>\nNegative prompt: blurry\nSteps: 28, Sampler: Euler a, CFG scale: 7, Seed: 42');
  assert.equal(metadata.format, 'Automatic1111 / FORGE');
  assert.equal(metadata.positive, 'portrait <lora:detail:0.75>');
  assert.equal(metadata.negative, 'blurry');
  assert.equal(metadata.params.Seed, '42');
  assert.deepEqual(metadata.loras, [{ name: 'detail', weight: 0.75 }]);
});

test('reads compressed PNG text and parses NovelAI metadata', () => {
  const buffer = pngWithText([
    { key: 'Description', value: 'masterpiece, 1girl' },
    { type: 'zTXt', key: 'Comment', value: JSON.stringify({ uc: 'lowres', steps: 28, scale: 5, seed: 123, sampler: 'k_euler' }) }
  ]);
  assert.equal(JSON.parse(readPngChunks(buffer).Comment).seed, 123);
  const metadata = readMetadataBuffer(buffer, 'png');
  assert.equal(metadata.format, 'NovelAI');
  assert.equal(metadata.positive, 'masterpiece, 1girl');
  assert.equal(metadata.negative, 'lowres');
  assert.equal(metadata.params.Sampler, 'k_euler');
});

test('parses ComfyUI prompt graph', () => {
  const prompt = {
    1: { class_type: 'CLIPTextEncode', inputs: { text: 'sunset city' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'blurry' } },
    3: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
    4: { class_type: 'KSampler', inputs: { positive: ['1', 0], negative: ['2', 0], steps: 20, cfg: 7, seed: 99, sampler_name: 'euler' } }
  };
  const buffer = pngWithText([{ key: 'prompt', value: JSON.stringify(prompt) }, { key: 'workflow', value: JSON.stringify({ nodes: [] }) }]);
  const metadata = readMetadataBuffer(buffer, 'png');
  assert.equal(metadata.format, 'ComfyUI');
  assert.equal(metadata.positive, 'sunset city');
  assert.equal(metadata.negative, 'blurry');
  assert.equal(metadata.model, 'model');
  assert.equal(metadata.modelFamily, '其它模型');
  assert.equal(metadata.params.Model, 'model');
  assert.equal(metadata.params['Model family'], '其它模型');
});

test('parses NovelAI metadata bundle from JPEG EXIF UserComment', () => {
  const bundle = JSON.stringify({ Description: 'novelai prompt', Comment: JSON.stringify({ uc: 'bad hands', steps: 24, seed: 456 }) });
  const metadata = readMetadataBuffer(jpegWithExifComment(bundle), 'jpg');
  assert.equal(metadata.format, 'NovelAI');
  assert.equal(metadata.positive, 'novelai prompt');
  assert.equal(metadata.negative, 'bad hands');
  assert.equal(metadata.params.Seed, '456');
});

test('parses NovelAI metadata bundle from WebP EXIF UserComment', () => {
  const bundle = JSON.stringify({ Description: 'webp prompt', Comment: JSON.stringify({ uc: 'webp negative', steps: 20, seed: 2304848398 }) });
  const metadata = readMetadataBuffer(webpWithExifComment(bundle), 'webp');
  assert.equal(metadata.format, 'NovelAI');
  assert.equal(metadata.positive, 'webp prompt');
  assert.equal(metadata.negative, 'webp negative');
  assert.equal(metadata.params.Seed, '2304848398');
});

test('returns null for an image without supported generation metadata', () => {
  assert.equal(readMetadataBuffer(pngWithText([]), 'png'), null);
});

test('NovelAI character captions survive PNG, JPEG and WebP in their original order', () => {
  const data = { uc: 'global negative', steps: 28, seed: 42, v4_prompt: { caption: {
    base_caption: 'global positive', char_captions: [
      { char_caption: 'blue jacket, standing', centers: [{ x: 0.2, y: 0.5 }] },
      { char_caption: 'red hat, sitting' }
    ]
  } }, v4_negative_prompt: { caption: { char_captions: [{ char_caption: 'character negative' }] } } };
  const comment = JSON.stringify(data);
  const bundle = JSON.stringify({ Software: 'NovelAI', Comment: comment });
  for (const [buffer, ext] of [
    [pngWithText([{ key: 'Software', value: 'NovelAI' }, { key: 'Comment', value: comment }]), 'png'],
    [jpegWithExifComment(bundle), 'jpg'], [webpWithExifComment(bundle), 'webp']
  ]) {
    const metadata = readMetadataBuffer(buffer, ext);
    assert.equal(metadata.positive, 'global positive');
    assert.equal(metadata.negative, 'global negative');
    assert.deepEqual(metadata.characters, [
      { index: 1, positive: 'blue jacket, standing' },
      { index: 2, positive: 'red hat, sitting' }
    ]);
  }
});

test('NovelAI empty or malformed characters are ignored without renumbering later characters', () => {
  for (const characters of [null, {}, [null, { char_caption: 7 }, { char_caption: '' }, { char_caption: 'valid' }]]) {
    const metadata = readMetadataBuffer(pngWithText([
      { key: 'Software', value: 'NovelAI' },
      { key: 'Comment', value: JSON.stringify({ prompt: 'fallback prompt', v4_prompt: { caption: { char_captions: characters } }, v4_negative_prompt: { caption: { base_caption: 'fallback negative' } } }) }
    ]), 'png');
    assert.equal(metadata.positive, 'fallback prompt');
    assert.equal(metadata.negative, 'fallback negative');
    assert.deepEqual(metadata.characters, Array.isArray(characters) ? [{ index: 4, positive: 'valid' }] : []);
  }
});

test('DA-19: ordinary image descriptions and comments do not claim NovelAI provenance', () => {
  for (const entries of [
    [{ key: 'Description', value: 'A family photograph' }],
    [{ key: 'Comment', value: 'Edited and exported by a camera app' }],
    [{ key: 'Description', value: 'Notes' }, { key: 'Comment', value: '{"steps":3}' }]
  ]) assert.equal(readMetadataBuffer(pngWithText(entries), 'png'), null);
  assert.equal(readMetadataBuffer(pngWithText([
    { key: 'Software', value: 'NovelAI' }, { key: 'Description', value: 'a landscape' }
  ]), 'png').format, 'NovelAI');
  assert.equal(readMetadataBuffer(jpegWithExifComment(JSON.stringify({ Description: 'ordinary notes', Comment: 'camera' })), 'jpg'), null);
});

test('DA-20: LoRA zero and negative weights survive every supported metadata format', () => {
  const expected = [0, -0.5, 1];
  const a1111 = parseA1111('<lora:off:0> <lora:negative:-0.5> <lora:default:invalid>\nSteps: 20');
  assert.deepEqual(a1111.loras.map(lora => lora.weight), expected);
  const comfy = readMetadataBuffer(pngWithText([{ key: 'prompt', value: JSON.stringify({
    1: { class_type: 'LoraLoader', inputs: { lora_name: 'off', strength_model: 0 } },
    2: { class_type: 'LoraLoader', inputs: { lora_name: 'negative', strength_model: -0.5 } },
    3: { class_type: 'LoraLoader', inputs: { lora_name: 'default' } }
  }) }]), 'png');
  assert.deepEqual(comfy.loras.map(lora => lora.weight), expected);
  const invoke = readMetadataBuffer(pngWithText([{ key: 'invokeai_metadata', value: JSON.stringify({
    loras: [{ name: 'off', weight: 0 }, { name: 'negative', strength: -0.5 }, { name: 'default', weight: 'invalid' }]
  }) }]), 'png');
  assert.deepEqual(invoke.loras.map(lora => lora.weight), expected);
});

test('E-02: a PNG decompression bomb and huge parameters cannot stall the reader', () => {
  const zlib = require('node:zlib');
  const { readPngChunks, parseA1111 } = require('../lib/metadata-reader');
  const chunk = (type, data) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, 'ascii');
    return Buffer.concat([header, data, Buffer.alloc(4)]);
  };
  const bomb = Buffer.concat([Buffer.from('bomb\0\0'), zlib.deflateSync(Buffer.alloc(64 * 1024 * 1024, 0x41))]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('zTXt', bomb),
    chunk('tEXt', Buffer.concat([Buffer.from('huge\0'), Buffer.alloc(2 * 1024 * 1024, 0x42)])),
    chunk('tEXt', Buffer.from('parameters\0a cat\nSteps: 20, Sampler: Euler')),
    chunk('IEND', Buffer.alloc(0))
  ]);
  let started = Date.now();
  const chunks = readPngChunks(png);
  assert.ok(Date.now() - started < 1000, 'bounded inflate');
  assert.equal(chunks.bomb, undefined);
  assert.equal(chunks.huge, undefined);
  assert.equal(chunks.parameters, 'a cat\nSteps: 20, Sampler: Euler');

  const long = `a cat\nSteps: 20, ${'x, '.repeat(60000)}Sampler: Euler, Model hash: abc`;
  started = Date.now();
  const parsed = parseA1111(long);
  assert.ok(Date.now() - started < 1000, `linear parameter split took ${Date.now() - started}ms`);
  assert.equal(parsed.params.Steps.startsWith('20'), true);
  assert.equal(parsed.params.Sampler, 'Euler');
  assert.equal(parsed.params['Model hash'], 'abc');
});

test('E-03: a hung image decoder is killed instead of holding an index worker forever', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { decodeToPam } = require('../lib/stealth-metadata-reader');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'eaglemv-decoder-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const decoder = path.join(directory, 'magick');
  fs.writeFileSync(decoder, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
  // The image is piped to the decoder, so it has to exist.
  const image = path.join(directory, 'a[1].png');
  fs.writeFileSync(image, Buffer.alloc(16));
  const started = Date.now();
  await assert.rejects(decodeToPam(decoder, 'png', image, { timeoutMs: 200 }), /timed out/);
  assert.ok(Date.now() - started < 5000);
});

// E-02 余项: a PNG is read chunk by chunk without loading its image data.
test('readMetadata reads PNG text chunks before and after the image data without loading it', async t => {
  const fsSync = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { readMetadata, readPngTextChunks } = require('../lib/metadata-reader');
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'eaglemv-png-stream-'));
  t.after(() => fsSync.rmSync(dir, { recursive: true, force: true }));
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = pngChunk('IHDR', Buffer.alloc(13));
  const idat = pngChunk('IDAT', Buffer.alloc(8 * 1024 * 1024, 7));
  const parameters = pngChunk('tEXt', Buffer.from('parameters\0after idat\nNegative prompt: late\nSteps: 9, Seed: 5'));
  const file = path.join(dir, 'late.png');
  fsSync.writeFileSync(file, Buffer.concat([signature, ihdr, idat, parameters, pngChunk('IEND', Buffer.alloc(0))]));
  const metadata = await readMetadata(file, 'png');
  assert.equal(metadata.positive, 'after idat');
  assert.equal(metadata.negative, 'late');
  const slices = await readPngTextChunks(file);
  assert.ok(slices.buffer.length < 4096, 'the image data is skipped, not read');
  // The plain-text fallback still searches the head of the file.
  const custom = pngChunk('daTa', Buffer.from('head text\nSteps: 3, Sampler: Euler'));
  const fallbackFile = path.join(dir, 'fallback.png');
  fsSync.writeFileSync(fallbackFile, Buffer.concat([signature, ihdr, custom, idat, pngChunk('IEND', Buffer.alloc(0))]));
  assert.equal((await readMetadata(fallbackFile, 'png'))?.params.Steps, '3');
  // A non-PNG still goes through the whole-file path.
  const jpgFile = path.join(dir, 'plain.jpg');
  fsSync.writeFileSync(jpgFile, Buffer.from('not an image'));
  assert.equal(await readPngTextChunks(jpgFile), null);
  assert.equal(await readMetadata(jpgFile, 'jpg'), null);
});

test('Slice 1: NovelAI PNG extracts Source, Comment model_name+hash, and hoists Model and Model family', () => {
  const fromSource = readMetadataBuffer(pngWithText([
    { key: 'Software', value: 'NovelAI' },
    { key: 'Source', value: 'NovelAI Diffusion V5 0ADF9AB7' },
    { key: 'Description', value: '1girl, castle' },
    { key: 'Comment', value: JSON.stringify({ uc: 'lowres', steps: 28, seed: 42, model: 'nai-diffusion-3' }) }
  ]), 'png');
  assert.equal(fromSource.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(fromSource.modelFamily, 'NAI V5 Full');
  assert.deepEqual(Object.keys(fromSource.params).slice(0, 2), ['Model', 'Model family']);

  const fromModelName = readMetadataBuffer(pngWithText([
    { key: 'Software', value: 'NovelAI' },
    { key: 'Description', value: '1girl' },
    { key: 'Comment', value: JSON.stringify({ uc: 'bad', steps: 28, seed: 7, model_name: 'NovelAI Diffusion V5', model_hash: '70AB5786' }) }
  ]), 'png');
  assert.equal(fromModelName.model, 'NovelAI Diffusion V5 70AB5786');
  assert.equal(fromModelName.modelFamily, 'NAI V5 Full Turbo');
  assert.equal(fromModelName.params.Model, 'NovelAI Diffusion V5 70AB5786');
  assert.equal(fromModelName.params['Model family'], 'NAI V5 Full Turbo');
});

function encodeUtf16BE(text) {
  const le = Buffer.from(text, 'utf16le');
  le.swap16();
  return le;
}

function buildTiffFromTags({ byteOrder = 'II', ifd0 = [], exifIfd = [], cyclicExif = false } = {}) {
  const little = byteOrder === 'II';
  const write16 = (buf, val, off) => little ? buf.writeUInt16LE(val, off) : buf.writeUInt16BE(val, off);
  const write32 = (buf, val, off) => little ? buf.writeUInt32LE(val, off) : buf.writeUInt32BE(val, off);
  const hasExifSub = exifIfd.length > 0 || cyclicExif;
  const ifd0Entries = [...ifd0];
  if (hasExifSub) ifd0Entries.push({ tag: 0x8769, type: 4, count: 1, inlineOffsetPlaceholder: true });

  const ifd0Offset = 8;
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  const exifOffset = ifd0Offset + ifd0Size;
  const exifSize = exifIfd.length > 0 ? 2 + exifIfd.length * 12 + 4 : 0;
  let dataCursor = exifOffset + exifSize;

  const chunks = [];
  const header = Buffer.alloc(8);
  header.write(byteOrder, 0, 'ascii');
  write16(header, 42, 2);
  write32(header, ifd0Offset, 4);
  chunks.push(header);

  const encodeIfd = entries => {
    const table = Buffer.alloc(2 + entries.length * 12 + 4);
    write16(table, entries.length, 0);
    entries.forEach((entry, idx) => {
      const base = 2 + idx * 12;
      write16(table, entry.tag, base);
      write16(table, entry.type ?? 2, base + 2);
      if (entry.inlineOffsetPlaceholder) {
        write32(table, 1, base + 4);
        write32(table, cyclicExif ? ifd0Offset : exifOffset, base + 8);
        return;
      }
      const bytes = Buffer.isBuffer(entry.bytes) ? entry.bytes : Buffer.from(String(entry.value ?? '') + '\0', 'utf8');
      const count = entry.count ?? bytes.length;
      write32(table, count, base + 4);
      if (bytes.length <= 4) {
        bytes.copy(table, base + 8);
      } else {
        write32(table, dataCursor, base + 8);
        chunks.push(bytes);
        dataCursor += bytes.length;
      }
    });
    return table;
  };

  const ifd0Buf = encodeIfd(ifd0Entries);
  const exifBuf = exifIfd.length > 0 ? encodeIfd(exifIfd) : Buffer.alloc(0);
  return Buffer.concat([header, ifd0Buf, exifBuf, ...chunks.slice(1)]);
}

function jpegFromTiff(tiff, extraSegments = []) {
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(exif.length + 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
    size,
    exif,
    ...extraSegments,
    Buffer.from([0xff, 0xd9])
  ]);
}

function webpFromChunks(riffChunks) {
  const parts = riffChunks.map(({ fourcc, data }) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    const pad = data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
    return Buffer.concat([Buffer.from(fourcc, 'ascii'), size, data, pad]);
  });
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...parts]);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), riffSize, body]);
}

test('Slice 3: EXIF parser handles UTF-16BE UserComment (BOM/zero-byte/CJK), JIS, zeros, XP*, Software/Artist, and IFD cycles', () => {
  // 1. piexif-style UTF-16BE without BOM inside UNICODE\0
  const naiBundle = JSON.stringify({
    Software: 'NovelAI',
    Source: 'NovelAI Diffusion V5 0ADF9AB7',
    Description: 'sakura',
    Comment: JSON.stringify({ uc: 'bad', steps: 28, seed: 101 })
  });
  const beComment = Buffer.concat([Buffer.from('UNICODE\0', 'ascii'), encodeUtf16BE(naiBundle)]);
  const beWebp = webpFromChunks([{ fourcc: 'EXIF', data: buildTiffFromTags({ byteOrder: 'II', exifIfd: [{ tag: 0x9286, type: 7, bytes: beComment }] }) }]);
  const beParsed = readMetadataBuffer(beWebp, 'webp');
  assert.equal(beParsed?.format, 'NovelAI');
  assert.equal(beParsed.positive, 'sakura');
  assert.equal(beParsed.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(beParsed.modelFamily, 'NAI V5 Full');

  // 2. Pure CJK UTF-16BE without BOM (commonCharScore picks BE over LE)
  const cjkPayload = '一二三四五六七八九十\nSteps: 20, Model: ponyDiffusionV6XL.safetensors';
  const cjkBeBytes = Buffer.concat([Buffer.from('UNICODE\0', 'ascii'), encodeUtf16BE(cjkPayload)]);
  const cjkJpeg = jpegFromTiff(buildTiffFromTags({ byteOrder: 'II', exifIfd: [{ tag: 0x9286, type: 7, bytes: cjkBeBytes }] }));
  const cjkParsed = readMetadataBuffer(cjkJpeg, 'jpg');
  assert.equal(cjkParsed?.format, 'Automatic1111 / FORGE');
  assert.equal(cjkParsed.positive, '一二三四五六七八九十');
  assert.equal(cjkParsed.model, 'ponyDiffusionV6XL');
  assert.equal(cjkParsed.modelFamily, 'Pony');

  // 3. UTF-16BE with BOM & 8-byte zero prefix + UTF-16LE BOM
  const bomPayload = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xfe, 0xff]), encodeUtf16BE('moon\nSteps: 12, Sampler: Euler')]);
  const bomJpeg = jpegFromTiff(buildTiffFromTags({ exifIfd: [{ tag: 0x9286, type: 7, bytes: bomPayload }] }));
  assert.equal(readMetadataBuffer(bomJpeg, 'jpg')?.positive, 'moon');

  // 4. JIS\0\0\0\0\0 Shift-JIS UserComment
  const jisBytes = Buffer.concat([Buffer.from('JIS\0\0\0\0\0', 'ascii'), Buffer.from([0x8d, 0x95, 0x94, 0xaf]), Buffer.from('\nSteps: 20, Model: flux1-dev.safetensors', 'ascii')]);
  const jisJpeg = jpegFromTiff(buildTiffFromTags({ exifIfd: [{ tag: 0x9286, type: 7, bytes: jisBytes }] }));
  const jisParsed = readMetadataBuffer(jisJpeg, 'jpg');
  assert.equal(jisParsed?.positive, '黒髪');
  assert.equal(jisParsed.modelFamily, 'FLUX');

  // 5. XPComment UTF-16LE tag (0x9C9C)
  const xpBytes = Buffer.from('dragon\nSteps: 22, Model: models/unet/krea2/turbo.safetensors\0', 'utf16le');
  const xpJpeg = jpegFromTiff(buildTiffFromTags({ ifd0: [{ tag: 0x9c9c, type: 1, bytes: xpBytes }] }));
  const xpParsed = readMetadataBuffer(xpJpeg, 'jpg');
  assert.equal(xpParsed?.positive, 'dragon');
  assert.equal(xpParsed.model, 'krea2/turbo');
  assert.equal(xpParsed.modelFamily, 'Krea 2');

  // 6. EXIF Software + ImageDescription + Artist fallback without UserComment
  const exifOnlyWebp = webpFromChunks([{
    fourcc: 'EXIF',
    data: buildTiffFromTags({
      byteOrder: 'MM',
      ifd0: [
        { tag: 0x010d, value: 'TitleText' },
        { tag: 0x010e, value: '1girl, clouds' },
        { tag: 0x0131, value: 'NovelAI' },
        { tag: 0x013b, value: 'Stable Diffusion XL 9CC2F394' }
      ]
    })
  }]);
  const exifOnlyParsed = readMetadataBuffer(exifOnlyWebp, 'webp');
  assert.equal(exifOnlyParsed?.format, 'NovelAI');
  assert.equal(exifOnlyParsed.positive, '1girl, clouds');
  assert.equal(exifOnlyParsed.model, 'Stable Diffusion XL 9CC2F394');
  assert.equal(exifOnlyParsed.modelFamily, 'NAI V3 Furry');

  // 7. Cyclic ExifIFD pointer must terminate cleanly without hanging
  const cyclicJpeg = jpegFromTiff(buildTiffFromTags({ cyclicExif: true }));
  assert.equal(readMetadataBuffer(cyclicJpeg, 'jpg'), null);
});

function jpegSegment(marker, payload) {
  const size = Buffer.alloc(2);
  size.writeUInt16BE(payload.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), size, payload]);
}

function jpegXmpSegment(xml) {
  return jpegSegment(0xe1, Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'ascii'), Buffer.from(xml, 'utf8')]));
}

test('Slice 4: JPEG APP0/0xFF-padding/RST/COM/XMP, WebP trailing EXIF+XMP, CasRand Forge layout, ComfyUI-before-A1111, and InvokeAI model', () => {
  // 1. CasRand Forge JPEG layout: 0xFF padding, APP0, RST0 standalone marker, EXIF UserComment (no Source), XMP with photoshop:Source & entities, COM ignored when UserComment present, SOS stops scan
  const casrandUserComment = JSON.stringify({
    Title: 'Castle',
    Description: '1girl &amp; knight',
    Software: 'NovelAI',
    Comment: JSON.stringify({ uc: 'lowres', steps: 28, seed: 77, sampler: 'k_euler' })
  });
  const casrandTiff = buildTiffFromTags({
    ifd0: [
      { tag: 0x010e, value: '1girl & knight' },
      { tag: 0x0131, value: 'NovelAI' }
    ],
    exifIfd: [
      { tag: 0x9286, type: 7, bytes: Buffer.concat([Buffer.from('ASCII\0\0\0', 'ascii'), Buffer.from(casrandUserComment, 'utf8')]) }
    ]
  });
  const casrandXmp = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
    <x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
      <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">
        <dc:description><rdf:Alt><rdf:li xml:lang="x-default">1girl &amp; knight</rdf:li></rdf:Alt></dc:description>
        <xmp:CreatorTool>NovelAI</xmp:CreatorTool>
        <photoshop:Source>NovelAI Diffusion V5 0ADF9AB7</photoshop:Source>
        <photoshop:Instructions>lowres</photoshop:Instructions>
      </rdf:Description>
    </rdf:RDF></x:xmpmeta>`;
  const casrandJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, Buffer.from('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00', 'latin1')),
    Buffer.from([0xff, 0xff, 0xd0]), // extra 0xFF pad + RST0 standalone marker
    jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), casrandTiff])),
    jpegXmpSegment(casrandXmp),
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x02, 0x03]), // SOS followed by fake COM
    jpegSegment(0xfe, Buffer.from('Steps: 99, Sampler: FakeAfterSOS', 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  const casrandParsed = readMetadataBuffer(casrandJpeg, 'jpg');
  assert.equal(casrandParsed?.format, 'NovelAI');
  assert.equal(casrandParsed.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(casrandParsed.modelFamily, 'NAI V5 Full');
  assert.equal(casrandParsed.negative, 'lowres');

  // 2. XMP-only fallback (no EXIF) with XML entities unescaped
  const xmpOnlyJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegXmpSegment(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">
      <rdf:Description>
        <dc:description><rdf:Alt><rdf:li xml:lang="x-default">&lt;1girl&gt;, &quot;smile&quot; &amp; sky</rdf:li></rdf:Alt></dc:description>
        <xmp:CreatorTool>NovelAI</xmp:CreatorTool>
        <photoshop:Source>NovelAI Diffusion V4.5 4BDE2A90</photoshop:Source>
        <photoshop:Instructions>bad &amp; blurry</photoshop:Instructions>
      </rdf:Description>
    </rdf:RDF>`),
    Buffer.from([0xff, 0xd9])
  ]);
  const xmpOnlyParsed = readMetadataBuffer(xmpOnlyJpeg, 'jpg');
  assert.equal(xmpOnlyParsed?.format, 'NovelAI');
  assert.equal(xmpOnlyParsed.positive, '<1girl>, "smile" & sky');
  assert.equal(xmpOnlyParsed.negative, 'bad & blurry');
  assert.equal(xmpOnlyParsed.model, 'NovelAI Diffusion V4.5 4BDE2A90');
  assert.equal(xmpOnlyParsed.modelFamily, 'NAI V4.5 Full');

  // 3. JPEG COM holding ComfyUI prompt: JSON + XMP attribute holding A1111 parameters (ComfyUI wins when prompt has class_type)
  const comfyPrompt = JSON.stringify({
    1: { class_type: 'CLIPTextEncode', inputs: { text: 'comfy sky' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'ugly' } },
    3: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'flux1-dev.safetensors' } },
    4: { class_type: 'KSampler', inputs: { positive: ['1', 0], negative: ['2', 0], steps: 20, cfg: 7, seed: 1, sampler_name: 'euler' } }
  });
  const comJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegXmpSegment('<rdf:Description parameters="a1111 prompt&#10;Steps: 10, Sampler: Euler"/>'),
    jpegSegment(0xfe, Buffer.from(`prompt: ${comfyPrompt}`, 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  const comParsed = readMetadataBuffer(comJpeg, 'jpg');
  assert.equal(comParsed?.format, 'ComfyUI');
  assert.equal(comParsed.positive, 'comfy sky');

  // 4. WebP with VP8 chunk first, then trailing XMP and trailing EXIF chunks
  const trailingWebp = webpFromChunks([
    { fourcc: 'VP8 ', data: Buffer.alloc(16, 0x11) },
    { fourcc: 'XMP ', data: Buffer.from('<rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"><photoshop:Source>NovelAI Diffusion V5 70AB5786</photoshop:Source></rdf:Description>', 'utf8') },
    {
      fourcc: 'EXIF',
      data: buildTiffFromTags({
        ifd0: [
          { tag: 0x0131, value: 'NovelAI' },
          { tag: 0x010e, value: 'trailing webp' }
        ]
      })
    }
  ]);
  const trailingParsed = readMetadataBuffer(trailingWebp, 'webp');
  assert.equal(trailingParsed?.format, 'NovelAI');
  assert.equal(trailingParsed.positive, 'trailing webp');
  assert.equal(trailingParsed.model, 'NovelAI Diffusion V5 70AB5786');
  assert.equal(trailingParsed.modelFamily, 'NAI V5 Full Turbo');

  // 5. InvokeAI populates model, modelFamily, and hoisted params
  const invoke = readMetadataBuffer(pngWithText([{
    key: 'invokeai_metadata',
    value: JSON.stringify({
      positive_prompt: 'forest',
      negative_prompt: 'fog',
      steps: 25,
      cfg_scale: 7,
      seed: 12,
      model: { name: 'checkpoints/hassakuXLIllustrious_v21.safetensors' }
    })
  }]), 'png');
  assert.equal(invoke?.format, 'InvokeAI');
  assert.equal(invoke.model, 'hassakuXLIllustrious_v21');
  assert.equal(invoke.modelFamily, 'Illustrious');
  assert.deepEqual(Object.keys(invoke.params).slice(0, 2), ['Model', 'Model family']);

  // 6. Empty workflow {"nodes":[]} alongside A1111 parameters falls through to A1111
  const emptyWorkflowA1111 = readMetadataBuffer(pngWithText([
    { key: 'workflow', value: JSON.stringify({ nodes: [] }) },
    { key: 'parameters', value: 'sunset\nSteps: 20, Sampler: Euler a, Model: flux1-dev.safetensors' }
  ]), 'png');
  assert.equal(emptyWorkflowA1111?.format, 'Automatic1111 / FORGE');
  assert.equal(emptyWorkflowA1111.model, 'flux1-dev');
  assert.equal(emptyWorkflowA1111.modelFamily, 'FLUX');
});

test('Review Fix Slice 2: EXIF Software-only and XMP photoshop:Source-only (including DiffusionModelMetaName.NAIv5 without Software) parse NovelAI metadata', () => {
  // 1. JPEG with only EXIF Software carrying explicit NAI model (no Description, no Comment)
  const exifSoftwareOnlyJpeg = jpegFromTiff(buildTiffFromTags({
    ifd0: [{ tag: 0x0131, value: 'NovelAI Diffusion V5 0ADF9AB7' }]
  }));
  const swOnly = readMetadataBuffer(exifSoftwareOnlyJpeg, 'jpg');
  assert.equal(swOnly?.format, 'NovelAI');
  assert.equal(swOnly.positive, '');
  assert.equal(swOnly.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(swOnly.modelFamily, 'NAI V5 Full');

  // 2. JPEG with only XMP photoshop:Source (no dc:description, no xmp:CreatorTool)
  const xmpSourceOnlyJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegXmpSegment('<rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"><photoshop:Source>Stable Diffusion XL C1E1DE52</photoshop:Source></rdf:Description>'),
    Buffer.from([0xff, 0xd9])
  ]);
  const srcOnly = readMetadataBuffer(xmpSourceOnlyJpeg, 'jpg');
  assert.equal(srcOnly?.format, 'NovelAI');
  assert.equal(srcOnly.model, 'Stable Diffusion XL C1E1DE52');
  assert.equal(srcOnly.modelFamily, 'NAI V3');

  // 3. XMP photoshop:Source: "DiffusionModelMetaName.NAIv5 DB276663" + dc:description WITHOUT Software
  const xmpMetaNameJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegXmpSegment(`<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">
      <dc:description><rdf:Alt><rdf:li xml:lang="x-default">starry shrine, 1girl</rdf:li></rdf:Alt></dc:description>
      <photoshop:Source>DiffusionModelMetaName.NAIv5 DB276663</photoshop:Source>
    </rdf:Description>`),
    Buffer.from([0xff, 0xd9])
  ]);
  const metaNameParsed = readMetadataBuffer(xmpMetaNameJpeg, 'jpg');
  assert.equal(metaNameParsed?.format, 'NovelAI');
  assert.equal(metaNameParsed.positive, 'starry shrine, 1girl');
  assert.equal(metaNameParsed.model, 'DiffusionModelMetaName.NAIv5 DB276663');
  assert.equal(metaNameParsed.modelFamily, 'NAI V5 Curated');

  // 4. Placeholder Software ("NovelAI") alone without Description/Comment stays null
  const placeholderOnlyJpeg = jpegFromTiff(buildTiffFromTags({
    ifd0: [{ tag: 0x0131, value: 'NovelAI' }]
  }));
  assert.equal(readMetadataBuffer(placeholderOnlyJpeg, 'jpg'), null);
});

function jpegExtendedXmpSegments(xml, { guid = '0123456789abcdef0123456789abcdef', chunkSize = 120, reverseOrder = false } = {}) {
  const full = Buffer.from(xml, 'utf8');
  const prefix = Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'ascii');
  const guidBuf = Buffer.from(guid, 'ascii');
  const segments = [];
  for (let offset = 0; offset < full.length; offset += chunkSize) {
    const slice = full.subarray(offset, Math.min(full.length, offset + chunkSize));
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(full.length, 0);
    hdr.writeUInt32BE(offset, 4);
    segments.push(jpegSegment(0xe1, Buffer.concat([prefix, guidBuf, hdr, slice])));
  }
  return reverseOrder ? segments.reverse() : segments;
}

test('Review Fix Slice 4: JPEG ExtendedXMP assembly and non-0xE1 APPx metadata segments (while skipping binary headers)', () => {
  // 1) Multi-chunk ExtendedXMP (even out-of-order) carrying ComfyUI workflow & prompt
  const comfyPromptJson = JSON.stringify({
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'models/checkpoints/flux1-dev.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'extended xmp sky' } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'bad clouds' } },
    4: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], steps: 25, cfg: 4, seed: 88, sampler_name: 'euler' } }
  });
  const xmlEscapedPrompt = comfyPromptJson.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const extXml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description prompt="${xmlEscapedPrompt}"/></rdf:RDF></x:xmpmeta>`;
  const extJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegXmpSegment('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmpNote:HasExtendedXMP="0123456789abcdef0123456789abcdef"/></rdf:RDF></x:xmpmeta>'),
    ...jpegExtendedXmpSegments(extXml, { chunkSize: 90, reverseOrder: true }),
    Buffer.from([0xff, 0xd9])
  ]);
  const extParsed = readMetadataBuffer(extJpeg, 'jpg');
  assert.equal(extParsed?.format, 'ComfyUI');
  assert.equal(extParsed.positive, 'extended xmp sky');
  assert.equal(extParsed.negative, 'bad clouds');
  assert.equal(extParsed.model, 'flux1-dev');
  assert.equal(extParsed.modelFamily, 'FLUX');

  // 2) Crafted ExtendedXMP claiming > 4 MB total size is safely ignored
  const oversizedHdr = Buffer.alloc(8);
  oversizedHdr.writeUInt32BE(8 * 1024 * 1024, 0);
  oversizedHdr.writeUInt32BE(0, 4);
  const oversizedExtJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe1, Buffer.concat([
      Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'ascii'),
      Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'ascii'),
      oversizedHdr,
      Buffer.from(`<rdf:Description prompt="${xmlEscapedPrompt}"/>`, 'utf8')
    ])),
    Buffer.from([0xff, 0xd9])
  ]);
  assert.equal(readMetadataBuffer(oversizedExtJpeg, 'jpg'), null);

  // 3) Non-0xE1 APPx segments: APP15 JSON, APP12 A1111, APP2 XMP
  const app15Comfy = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xef, Buffer.from(comfyPromptJson, 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  const app15Parsed = readMetadataBuffer(app15Comfy, 'jpg');
  assert.equal(app15Parsed?.format, 'ComfyUI');
  assert.equal(app15Parsed.positive, 'extended xmp sky');

  const app12A1111 = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xec, Buffer.from('app12 portrait\nNegative prompt: blurry\nSteps: 22, Sampler: Euler a, Model: ponyDiffusionV6XL.safetensors', 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  const app12Parsed = readMetadataBuffer(app12A1111, 'jpg');
  assert.equal(app12Parsed?.format, 'Automatic1111 / FORGE');
  assert.equal(app12Parsed.positive, 'app12 portrait');
  assert.equal(app12Parsed.modelFamily, 'Pony');

  const app2Xmp = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe2, Buffer.from('http://ns.adobe.com/xap/1.0/\0<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"><rdf:Description><photoshop:Source>NovelAI Diffusion V5 0ADF9AB7</photoshop:Source></rdf:Description></rdf:RDF>', 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  const app2Parsed = readMetadataBuffer(app2Xmp, 'jpg');
  assert.equal(app2Parsed?.format, 'NovelAI');
  assert.equal(app2Parsed.model, 'NovelAI Diffusion V5 0ADF9AB7');

  // 4) Pure binary APPx headers (ICC_PROFILE, Photoshop 3.0, JFIF, Adobe, Ducky, MPF) are skipped even if payload contains marker text
  const binarySkipped = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, Buffer.from(`JFIF\0${comfyPromptJson}`, 'utf8')),
    jpegSegment(0xe2, Buffer.from('ICC_PROFILE\0http://ns.adobe.com/xap/1.0/\0<rdf:Description xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"><photoshop:Source>NovelAI Diffusion V5 0ADF9AB7</photoshop:Source></rdf:Description>', 'utf8')),
    jpegSegment(0xed, Buffer.from(`Photoshop 3.0\0${JSON.stringify({ Software: 'NovelAI', Source: 'NovelAI Diffusion V5 0ADF9AB7', Description: 'fake', Comment: JSON.stringify({ uc: 'bad', steps: 20, seed: 1 }) })}`, 'utf8')),
    jpegSegment(0xee, Buffer.from(`Adobe\0${comfyPromptJson}`, 'utf8')),
    jpegSegment(0xec, Buffer.from(`Ducky\0${JSON.stringify({ sui_image_params: { prompt: 'fake', steps: 20, model: 'flux1-dev.safetensors' } })}`, 'utf8')),
    jpegSegment(0xe2, Buffer.from('MPF\0{"Comment":"{\\"uc\\":\\"bad\\",\\"steps\\":20,\\"seed\\":1}","Software":"NovelAI","Description":"fake"}', 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  assert.equal(readMetadataBuffer(binarySkipped, 'jpg'), null);
  const binaryWithSteps = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe2, Buffer.from('ICC_PROFILE\0fake\nSteps: 99, Sampler: Euler', 'utf8')),
    jpegSegment(0xed, Buffer.from('Photoshop 3.0\0fake\nSteps: 99, Sampler: Euler', 'utf8')),
    Buffer.from([0xff, 0xd9])
  ]);
  assert.equal(readMetadataBuffer(binaryWithSteps, 'jpg', { scanBuffer: Buffer.alloc(0) }), null);
});

test('Bug 5: non-NovelAI photoshop:Source (e.g. "Original scan") does not overwrite explicit NovelAI CreatorTool/Software model', () => {
  const webp = webpFromChunks([
    {
      fourcc: 'XMP ',
      data: Buffer.from(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <rdf:Description>
          <photoshop:Source>Original scan</photoshop:Source>
          <xmp:CreatorTool>NovelAI Diffusion V5 0ADF9AB7</xmp:CreatorTool>
          <dc:description><rdf:Alt><rdf:li xml:lang="x-default">1girl, lantern</rdf:li></rdf:Alt></dc:description>
          <photoshop:Instructions>lowres</photoshop:Instructions>
        </rdf:Description>
      </rdf:RDF></x:xmpmeta>`, 'utf8')
    }
  ]);
  const parsed = readMetadataBuffer(webp, 'webp');
  assert.equal(parsed?.format, 'NovelAI');
  assert.equal(parsed.positive, '1girl, lantern');
  assert.equal(parsed.negative, 'lowres');
  assert.equal(parsed.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(parsed.modelFamily, 'NAI V5 Full');

  // Direct parseNovelAI / extractNovelAIModel with non-NovelAI Source also prefers explicit Software model
  const { parseNovelAI } = require('../src/novelai-metadata');
  const direct = parseNovelAI('1girl', { steps: 28, seed: 1 }, 'NovelAI Diffusion V5 0ADF9AB7', 'Original scan');
  assert.equal(direct?.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(direct?.modelFamily, 'NAI V5 Full');
});

test('Bug 6: oversized XMP field list (150k <rdf:li> tags) does not throw RangeError or abort EXIF parsing', () => {
  const giantList = '<rdf:li>tag</rdf:li>'.repeat(150000);
  const giantXmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description><dc:subject><rdf:Bag>${giantList}</rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>`;
  const naiBundle = JSON.stringify({
    Software: 'NovelAI',
    Source: 'NovelAI Diffusion V5 0ADF9AB7',
    Description: 'survived xmp flood',
    Comment: JSON.stringify({ uc: 'blurry', steps: 28, seed: 42 })
  });
  const exifBytes = buildTiffFromTags({
    exifIfd: [{ tag: 0x9286, type: 7, bytes: Buffer.concat([Buffer.from('ASCII\0\0\0', 'ascii'), Buffer.from(naiBundle, 'utf8')]) }]
  });

  const webp = webpFromChunks([
    { fourcc: 'XMP ', data: Buffer.from(giantXmp, 'utf8') },
    { fourcc: 'EXIF', data: exifBytes }
  ]);
  const parsedWebp = readMetadataBuffer(webp, 'webp');
  assert.equal(parsedWebp?.format, 'NovelAI');
  assert.equal(parsedWebp.positive, 'survived xmp flood');
  assert.equal(parsedWebp.negative, 'blurry');
  assert.equal(parsedWebp.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(parsedWebp.modelFamily, 'NAI V5 Full');

  // Same resilience when JPEG carries oversized XMP in ExtendedXMP (standard APP1 max is 64KB) + EXIF
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...jpegExtendedXmpSegments(giantXmp, { chunkSize: 32000 }),
    jpegSegment(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), exifBytes])),
    Buffer.from([0xff, 0xd9])
  ]);
  const parsedJpeg = readMetadataBuffer(jpeg, 'jpg');
  assert.equal(parsedJpeg?.format, 'NovelAI');
  assert.equal(parsedJpeg.positive, 'survived xmp flood');
  assert.equal(parsedJpeg.model, 'NovelAI Diffusion V5 0ADF9AB7');
});

test('Bug 1 reader seam: PNG with public Source-only returns partial=true while complete PNG stays non-partial', () => {
  const partialPng = readMetadataBuffer(pngWithText([
    { key: 'Source', value: 'NovelAI Diffusion V5 0ADF9AB7' }
  ]), 'png');
  assert.equal(partialPng?.format, 'NovelAI');
  assert.equal(partialPng.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(partialPng.modelFamily, 'NAI V5 Full');
  assert.equal(partialPng.partial, true);

  const completePng = readMetadataBuffer(pngWithText([
    { key: 'Software', value: 'NovelAI' },
    { key: 'Source', value: 'NovelAI Diffusion V5 0ADF9AB7' },
    { key: 'Description', value: '1girl, meadow' }
  ]), 'png');
  assert.equal(Boolean(completePng?.partial), false);
});
