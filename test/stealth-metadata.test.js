'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { readHeader, extractPayload, decodePayload } = require('../src/stealth-metadata');

function imageWithPayload(magic, payload, bits = payload.length * 8) {
  const width = 128, height = 128, data = new Uint8ClampedArray(width * height * 4).fill(255);
  const length = Buffer.alloc(4); length.writeUInt32BE(bits);
  const bytes = Buffer.concat([Buffer.from(magic), length, payload]);
  bytes.forEach((value, index) => { for (let bit = 0; bit < 8; bit++) {
    const cursor = index * 8 + bit;
    data[((cursor % height) * width + Math.floor(cursor / height)) * 4 + 3] = 254 | ((value >> (7 - bit)) & 1);
  } });
  return { data, width, height };
}

test('stealth alpha reads column-major bytes and compressed/uncompressed UTF-8', async () => {
  const json = JSON.stringify({ Description: '中文提示词 🌅' });
  for (const compressed of [false, true]) {
    const bytes = compressed ? zlib.gzipSync(Buffer.from(json)) : Buffer.from(json);
    const payload = extractPayload(imageWithPayload(compressed ? 'stealth_pngcomp' : 'stealth_pnginfo', bytes));
    assert.equal(await decodePayload(payload), json);
  }
});

test('invalid stealth signatures, lengths and images cannot trigger oversized reads', () => {
  for (const bits of [0, 7, 0xffffffff]) assert.equal(extractPayload(imageWithPayload('stealth_pngcomp', Buffer.alloc(1), bits)), null);
  assert.equal(extractPayload(imageWithPayload('ordinary pixels', Buffer.alloc(1))), null);
  assert.equal(extractPayload({ width: 1, height: 1, data: new Uint8Array(4) }), null);
  assert.equal(extractPayload({ width: 100000, height: 100000, data: new Uint8Array(4) }), null);
});

test('corrupted gzip fails safely and inflated metadata has a bounded size', async () => {
  await assert.rejects(decodePayload({ compressed: true, bytes: new Uint8Array([1, 2, 3]) }));
  assert.equal(await decodePayload({ compressed: true, bytes: zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024 + 1)) }), null);
});

// SD WebUI/Forge RGB mode chains the R, G and B bits of each pixel down the columns.
function rgbImageWithPayload(magic, payload, { width = 64, height = 48, stride = 4 } = {}) {
  const data = new Uint8ClampedArray(width * height * stride).fill(255);
  const length = Buffer.alloc(4); length.writeUInt32BE(payload.length * 8);
  const bytes = Buffer.concat([Buffer.from(magic), length, payload]);
  bytes.forEach((value, index) => { for (let bit = 0; bit < 8; bit++) {
    const cursor = index * 8 + bit, pixel = Math.floor(cursor / 3);
    const offset = ((pixel % height) * width + Math.floor(pixel / height)) * stride + cursor % 3;
    data[offset] = 254 | ((value >> (7 - bit)) & 1);
  } });
  return { data, width, height, stride };
}

test('stealth RGB mode reads SD WebUI payloads from RGBA and RGB pixels', async () => {
  const text = 'castle\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a, Seed: 7';
  for (const stride of [4, 3]) for (const compressed of [false, true]) {
    const bytes = compressed ? zlib.gzipSync(Buffer.from(text)) : Buffer.from(text);
    const payload = extractPayload(rgbImageWithPayload(compressed ? 'stealth_rgbcomp' : 'stealth_rgbinfo', bytes, { stride }));
    assert.equal(await decodePayload(payload), text);
  }
  assert.equal(extractPayload(rgbImageWithPayload('ordinary_pixels', Buffer.from(text))), null);
});

test('the payload can be read from only the leftmost columns of a wide image', async () => {
  const json = JSON.stringify({ Description: 'strip' });
  const full = imageWithPayload('stealth_pnginfo', Buffer.from(json));
  const header = readHeader(full);
  assert.ok(header && header.pixelsNeeded < full.width * full.height);
  const columns = Math.ceil(header.pixelsNeeded / full.height);
  const strip = { width: columns, height: full.height, data: new Uint8ClampedArray(columns * full.height * 4) };
  for (let y = 0; y < full.height; y++) strip.data.set(full.data.subarray(y * full.width * 4, (y * full.width + columns) * 4), y * columns * 4);
  assert.equal(await decodePayload(extractPayload(strip, full.width)), json);
  // A strip too narrow for the payload is refused rather than read past its end.
  const narrow = { width: 2, height: full.height, data: strip.data.slice(0, 2 * full.height * 4) };
  for (let y = 0; y < full.height; y++) narrow.data.set(strip.data.subarray(y * columns * 4, y * columns * 4 + 8), y * 8);
  assert.ok(readHeader(narrow, full.width));
  assert.equal(extractPayload(narrow, full.width), null);
});

test('stealth text parses as NovelAI or SD parameters and object values stay readable', () => {
  const { parseStealthText } = require('../src/novelai-metadata');
  const sd = parseStealthText('castle <lora:detail:0.5>\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a');
  assert.equal(sd.format, 'Automatic1111 / FORGE');
  assert.equal(sd.negative, 'blurry');
  assert.deepEqual(sd.loras, [{ name: 'detail', weight: 0.5 }]);
  const nai = parseStealthText(JSON.stringify({ Software: 'NovelAI', Description: 'p', Comment: JSON.stringify({ uc: 'n', steps: 28, seed: 1, sampler: { name: 'k_euler', smea: true } }) }));
  assert.equal(nai.params.Sampler, '{"name":"k_euler","smea":true}');
  assert.equal(parseStealthText('just words'), null);
});

test('Slice 1: parseNovelAI & parseNovelAIExif support Source, Comment objects, EXIF prefixes, sparse records, and DA-19 guards', () => {
  const { parseNovelAI, parseNovelAIExif } = require('../src/novelai-metadata');

  const withSource = parseNovelAI(
    '1girl',
    { uc: 'lowres', steps: 28, seed: 42, model: 'nai-diffusion-3' },
    'NovelAI',
    'NovelAI Diffusion V5 0ADF9AB7'
  );
  assert.equal(withSource.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(withSource.modelFamily, 'NAI V5 Full');
  assert.deepEqual(Object.keys(withSource.params).slice(0, 2), ['Model', 'Model family']);
  assert.equal(withSource.params.Model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(withSource.params['Model family'], 'NAI V5 Full');

  for (const prefix of ['\0\ufeffASCII\0\0\0', 'UNICODE\0', 'JIS\0\0\0\0\0']) {
    const bundle = {
      Software: 'NovelAI',
      Source: 'NovelAI Diffusion V4.5 B5A2A797',
      Description: '',
      Comment: { steps: 28, seed: 42, sampler: 'k_euler_ancestral' }
    };
    const parsed = parseNovelAIExif(`${prefix}${JSON.stringify(bundle)}`);
    assert.equal(parsed?.format, 'NovelAI');
    assert.equal(parsed.model, 'NovelAI Diffusion V4.5 B5A2A797');
    assert.equal(parsed.modelFamily, 'NAI V4.5 Curated');
    assert.equal(parsed.params.Sampler, 'k_euler_ancestral');
  }

  for (const desc of [undefined, '', '   ']) {
    const sparse = parseNovelAIExif(JSON.stringify({
      Software: 'NovelAI',
      ...(desc !== undefined ? { Description: desc } : {}),
      Comment: JSON.stringify({ steps: 28, seed: 42, sampler: 'k_euler_ancestral' })
    }));
    assert.equal(sparse?.format, 'NovelAI');
    assert.equal(sparse.params.Steps, '28');
  }

  const negatives = [
    ['Notes', '{"steps":3}', '', ''],
    ['', '{}', 'NovelAI', ''],
    ['', '{"steps":28}', 'Unrelated', ''],
    ['', '{"steps":28}', '', ''],
    ['', '{"unrelated":true}', 'NovelAI', ''],
    ['', 'not-json', 'NovelAI', ''],
    [42, '{"steps":28}', 'NovelAI', '']
  ];
  for (const [description, comment, software, source] of negatives) {
    assert.equal(parseNovelAI(description, comment, software, source), null);
  }
  assert.equal(parseNovelAIExif(JSON.stringify({ Software: 'NovelAI', Description: 42, Comment: '{"steps":28}' })), null);
  assert.equal(parseNovelAIExif(JSON.stringify({ Software: 'NovelAI', Description: '', Comment: '{}' })), null);
});

test('Review Fix Slice 2: parseNovelAI recognizes explicit non-placeholder NovelAI model in Software/Source without Description/Comment while preserving DA-19 guards', () => {
  const { parseNovelAI, parseNovelAIExif } = require('../src/novelai-metadata');

  const cases = [
    ['NovelAI Diffusion V5 0ADF9AB7', '', 'NovelAI Diffusion V5 0ADF9AB7', 'NAI V5 Full'],
    ['', 'DiffusionModelMetaName.NAIv5 DB276663', 'DiffusionModelMetaName.NAIv5 DB276663', 'NAI V5 Curated'],
    ['', 'Stable Diffusion XL C1E1DE52', 'Stable Diffusion XL C1E1DE52', 'NAI V3'],
    ['', 'nai-diffusion-4-curated-preview', 'nai-diffusion-4-curated-preview', 'NAI V4 Curated'],
    ['nai-diffusion-furry-3', '', 'nai-diffusion-furry-3', 'NAI V3 Furry'],
    ['NovelAI', 'NovelAI Diffusion V4.5 B5A2A797', 'NovelAI Diffusion V4.5 B5A2A797', 'NAI V4.5 Curated']
  ];
  for (const [software, source, expectedModel, expectedFamily] of cases) {
    const parsed = parseNovelAI(undefined, undefined, software, source);
    assert.deepEqual(parsed, {
      format: 'NovelAI',
      positive: '',
      negative: '',
      characters: [],
      params: { Model: expectedModel, 'Model family': expectedFamily },
      loras: [],
      workflow: null,
      model: expectedModel,
      modelFamily: expectedFamily,
      partial: true
    });
  }

  // Also works when Description/Comment are empty strings or EXIF UserComment JSON bundle
  const exifModelOnly = parseNovelAIExif(JSON.stringify({ Software: 'NovelAI Diffusion V5 0ADF9AB7' }));
  assert.equal(exifModelOnly?.format, 'NovelAI');
  assert.equal(exifModelOnly?.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(exifModelOnly?.modelFamily, 'NAI V5 Full');

  // DA-19 rejections stay intact
  assert.equal(parseNovelAI('', '{}', 'NovelAI', ''), null);
  assert.equal(parseNovelAI(undefined, 'not-json', 'NovelAI', ''), null);
  assert.equal(parseNovelAI(undefined, 'not-json', 'NovelAI Diffusion V5 0ADF9AB7', ''), null);
  assert.equal(parseNovelAI(undefined, undefined, 'NovelAI', ''), null);
  assert.equal(parseNovelAI(undefined, undefined, '', 'Cleaned'), null);
  assert.equal(parseNovelAI(undefined, undefined, 'Stable Diffusion XL', ''), null);
  assert.equal(parseNovelAI(undefined, undefined, 'Adobe Photoshop', 'Stable Diffusion XL'), null);
  assert.equal(parseNovelAIExif(JSON.stringify({ Software: 'NovelAI' })), null);
});

test('Slice 2: parseA1111 handles A1111 paths, Civitai resources, SwarmUI JSON, model hoisting, and UMD browser fallback', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { parseA1111 } = require('../src/novelai-metadata');

  const a1111 = parseA1111('1girl\nNegative prompt: lowres\nSteps: 28, Sampler: Euler a, Model: "checkpoints/hassakuXLIllustrious_v21.safetensors", Seed: 42');
  assert.equal(a1111.model, 'hassakuXLIllustrious_v21');
  assert.equal(a1111.modelFamily, 'Illustrious');
  assert.deepEqual(Object.keys(a1111.params).slice(0, 2), ['Model', 'Model family']);
  assert.equal(a1111.params.Model, 'hassakuXLIllustrious_v21');
  assert.equal(a1111.params['Model family'], 'Illustrious');

  const civitai = parseA1111('anime portrait\nNegative prompt: bad\nSteps: 30, Sampler: DPM++ 2M, Civitai resources: [{"type":"lora","modelName":"Detailer"},{"type":"checkpoint","modelName":"Author/SDXL-Mix","modelVersionName":"v1.0"}]');
  assert.equal(civitai.model, 'Author/SDXL-Mix v1.0');
  assert.equal(civitai.modelFamily, 'SDXL');
  assert.deepEqual(Object.keys(civitai.params).slice(0, 2), ['Model', 'Model family']);

  const swarm = parseA1111(JSON.stringify({
    sui_image_params: {
      prompt: 'cyberpunk street <lora:neon:0.4>',
      negativeprompt: 'blurry',
      model: 'models/unet/z_image/turbo.safetensors',
      steps: 20,
      cfgscale: 6.5,
      seed: 99,
      sampler: 'euler',
      scheduler: 'simple',
      width: 1024,
      height: 1024,
      loras: ['detail_v2'],
      loraweights: [0.75]
    }
  }));
  assert.equal(swarm?.format, 'SwarmUI');
  assert.equal(swarm.positive, 'cyberpunk street <lora:neon:0.4>');
  assert.equal(swarm.negative, 'blurry');
  assert.equal(swarm.model, 'z_image/turbo');
  assert.equal(swarm.modelFamily, 'Z-Image');
  assert.deepEqual(Object.keys(swarm.params).slice(0, 2), ['Model', 'Model family']);
  assert.equal(swarm.params.Steps, '20');
  assert.equal(swarm.params['CFG scale'], '6.5');
  assert.equal(swarm.params.Size, '1024x1024');
  assert.deepEqual(swarm.loras, [{ name: 'detail_v2', weight: 0.75 }, { name: 'neon', weight: 0.4 }]);

  // Browser UMD with and without EagleMVAIModelMetadata loaded
  const naiSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'novelai-metadata.js'), 'utf8');
  const aiSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'ai-model-metadata.js'), 'utf8');

  const winNoModel = {};
  vm.runInContext(naiSource, vm.createContext({ window: winNoModel, globalThis: winNoModel }));
  const fallbackResult = winNoModel.EagleMVNovelAIMetadata.parseA1111('cat\nSteps: 20, Model: flux1-dev.safetensors');
  assert.equal(fallbackResult.format, 'Automatic1111 / FORGE');
  assert.equal(fallbackResult.params.Model, 'flux1-dev.safetensors');

  const winWithModel = {};
  const ctxWithModel = vm.createContext({ window: winWithModel, globalThis: winWithModel });
  vm.runInContext(aiSource, ctxWithModel);
  vm.runInContext(naiSource, ctxWithModel);
  const browserResult = winWithModel.EagleMVNovelAIMetadata.parseA1111('cat\nSteps: 20, Model: checkpoints/flux1-dev.safetensors');
  assert.equal(browserResult.model, 'flux1-dev');
  assert.equal(browserResult.modelFamily, 'FLUX');
  assert.deepEqual(Object.keys(browserResult.params).slice(0, 2), ['Model', 'Model family']);
});

test('Bug 1: model-only NovelAI metadata sets partial=true while complete stealth payloads stay non-partial', () => {
  const { parseNovelAI, parseStealthText } = require('../src/novelai-metadata');

  const modelOnly = parseNovelAI(undefined, undefined, '', 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(modelOnly?.partial, true);
  assert.equal(modelOnly.model, 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(modelOnly.modelFamily, 'NAI V5 Full');

  const stealthNoSource = parseStealthText(JSON.stringify({
    Software: 'NovelAI',
    Description: '1girl, starlight',
    Comment: JSON.stringify({ uc: 'lowres', steps: 28, seed: 42 })
  }));
  assert.equal(stealthNoSource?.format, 'NovelAI');
  assert.equal(Boolean(stealthNoSource.partial), false);
  assert.equal(stealthNoSource.positive, '1girl, starlight');
});
