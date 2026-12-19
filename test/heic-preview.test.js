'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isHeicPath, createHeicPreviewCache } = require('../lib/heic-preview');

const root = path.join(__dirname, '..');
const renderer = fs.readFileSync(path.join(root, 'src', 'renderer.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eaglemv-heic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeConvert(calls, content = 'jpeg') {
  return async (source, destination) => {
    calls.push(source);
    fs.writeFileSync(destination, content);
  };
}

test('only the HEIF family counts as HEIC', () => {
  for (const name of ['a.heic', 'a.HEIC', 'a.heif', 'a.hif']) assert.ok(isHeicPath(name), name);
  for (const name of ['a.jpg', 'a.tiff', 'heic', '', null]) assert.ok(!isHeicPath(name), String(name));
});

test('a conversion is reused until the original changes', async t => {
  const dir = tempDir(t);
  const source = path.join(dir, 'photo.heic');
  fs.writeFileSync(source, 'one');
  const calls = [];
  const cache = createHeicPreviewCache({ directory: path.join(dir, 'cache'), convert: fakeConvert(calls) });

  const first = await cache.resolve(source);
  assert.strictEqual(fs.readFileSync(first, 'utf8'), 'jpeg');
  assert.strictEqual(await cache.resolve(source), first);
  assert.strictEqual(calls.length, 1);

  fs.writeFileSync(source, 'a different original');
  const second = await cache.resolve(source);
  assert.notStrictEqual(second, first);
  assert.strictEqual(calls.length, 2);
});

test('simultaneous requests for one image convert it once', async t => {
  const dir = tempDir(t);
  const source = path.join(dir, 'photo.heic');
  fs.writeFileSync(source, 'one');
  const calls = [];
  const cache = createHeicPreviewCache({ directory: path.join(dir, 'cache'), convert: fakeConvert(calls) });
  const results = await Promise.all([cache.resolve(source), cache.resolve(source), cache.resolve(source)]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(new Set(results).size, 1);
});

test('no more than two conversions run at once', async t => {
  const dir = tempDir(t);
  let running = 0;
  let peak = 0;
  const cache = createHeicPreviewCache({
    directory: path.join(dir, 'cache'),
    convert: async (source, destination) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, 15));
      fs.writeFileSync(destination, 'jpeg');
      running -= 1;
    }
  });
  const sources = [1, 2, 3, 4, 5, 6].map(index => {
    const source = path.join(dir, `${index}.heic`);
    fs.writeFileSync(source, String(index));
    return source;
  });
  const results = await Promise.all(sources.map(source => cache.resolve(source)));
  assert.ok(results.every(Boolean));
  assert.strictEqual(peak, 2);
});

test('a failed conversion returns null, leaves nothing behind and can retry', async t => {
  const dir = tempDir(t);
  const directory = path.join(dir, 'cache');
  const source = path.join(dir, 'photo.heic');
  fs.writeFileSync(source, 'one');
  let fail = true;
  const cache = createHeicPreviewCache({
    directory,
    convert: async (from, destination) => {
      fs.writeFileSync(destination, 'partial');
      if (fail) throw new Error('corrupt');
    }
  });
  assert.strictEqual(await cache.resolve(source), null);
  assert.deepStrictEqual(fs.readdirSync(directory), []);
  fail = false;
  assert.ok(await cache.resolve(source));
});

test('a missing original resolves to null without converting', async t => {
  const dir = tempDir(t);
  const calls = [];
  const cache = createHeicPreviewCache({ directory: path.join(dir, 'cache'), convert: fakeConvert(calls) });
  assert.strictEqual(await cache.resolve(path.join(dir, 'gone.heic')), null);
  assert.strictEqual(calls.length, 0);
});

test('the size cap evicts the least recently used previews, never the new one', async t => {
  const dir = tempDir(t);
  const directory = path.join(dir, 'cache');
  const cache = createHeicPreviewCache({ directory, convert: fakeConvert([], 'x'.repeat(40)), maxBytes: 100 });
  const make = name => {
    const source = path.join(dir, name);
    fs.writeFileSync(source, name);
    return source;
  };
  const sourceA = make('a.heic');
  const a = await cache.resolve(sourceA);
  const b = await cache.resolve(make('b.heic'));
  fs.utimesSync(a, new Date(1000), new Date(1000));
  fs.utimesSync(b, new Date(2000), new Date(2000));
  await cache.resolve(sourceA); // reading refreshes a, so b is now oldest
  const c = await cache.resolve(make('c.heic'));
  assert.ok(fs.existsSync(a), 'recently read stays');
  assert.ok(!fs.existsSync(b), 'oldest goes');
  assert.ok(fs.existsSync(c), 'new stays');
});

test('sips turns a real HEIC into a full-size JPEG the cache can serve', { skip: process.platform !== 'darwin' }, async t => {
  const dir = tempDir(t);
  const png = path.join(dir, 'source.png');
  const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(png, pixels);
  assert.strictEqual(spawnSync('/usr/bin/sips', ['-z', '1200', '1600', png]).status, 0);
  const heic = path.join(dir, 'photo with space #1.heic');
  assert.strictEqual(spawnSync('/usr/bin/sips', ['-s', 'format', 'heic', png, '--out', heic]).status, 0);

  const cache = createHeicPreviewCache({ directory: path.join(dir, 'cache') });
  const jpeg = await cache.resolve(heic);
  assert.ok(jpeg, 'converted');
  const info = spawnSync('/usr/bin/sips', ['-g', 'format', '-g', 'pixelWidth', '-g', 'pixelHeight', jpeg], { encoding: 'utf8' }).stdout;
  assert.match(info, /format: jpeg/);
  assert.match(info, /pixelWidth: 1600/);
  assert.match(info, /pixelHeight: 1200/);
});

test('the preview route tries the full-size HEIC conversion before Eagle\'s small image', () => {
  const branch = main.slice(main.indexOf("if (kind === 'preview') {"), main.indexOf("return resolveMediaURL('thumb', id);"));
  const conversion = branch.indexOf('getHeicPreviewCache().resolve(filePath)');
  assert.ok(conversion > 0, 'HEIC goes through the conversion cache');
  assert.ok(conversion < branch.indexOf('findPreviewImagePath'), 'and only then the generated stand-in');
  assert.ok(main.includes("path.join(app.getPath('userData'), 'HEIC Previews')"), 'the cache stays in userData');
});

test('HEIC previews open on the thumbnail and swap to the full image', () => {
  assert.ok(renderer.includes("'heic', 'heif', 'hif', 'cr2'"), 'all three extensions use the preview route');
  const opens = renderer.slice(renderer.indexOf('function previewOpensOnThumbnail(item) {'), renderer.indexOf('function pendingOriginalBox'));
  for (const ext of ['heic', 'heif', 'hif']) assert.ok(opens.includes(`'${ext}'`), ext);
});
