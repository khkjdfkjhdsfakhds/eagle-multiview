'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { eagleThumbnailPath, ThumbnailPaths } = require('../lib/thumbnail-path');
const { loadMain } = require('../test-support/main-data-harness.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-thumbpath-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function writeItemFile(libraryPath, id, fileName) {
  const folder = path.join(libraryPath, 'images', `${id}.info`);
  await fs.mkdir(folder, { recursive: true });
  const filePath = path.join(folder, fileName);
  await fs.writeFile(filePath, 'fixture');
  return filePath;
}

test('thumbnail paths follow Eagle getThumbnailPath, including names Eagle URI-encodes', () => {
  const lib = '/fixture/A.library';
  const at = name => path.join(lib, 'images', 'ID1.info', name);
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name: 'cat', ext: 'png' }), at('cat_thumbnail.png'));
  // The API answers encodeURIComponent(name) with # as %23 and the client
  // decodes it; the local path keeps the raw name.
  for (const name of ['a#b', '100% 猫 ?&=+', 'emoji 🐱 ', 'a%23b', ' café ']) {
    const apiAnswer = `${lib}/images/ID1.info/${encodeURIComponent(name)}_thumbnail.png`.replace(/#/g, '%23');
    assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name, ext: 'jpg' }), decodeURIComponent(apiAnswer));
  }
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name: 'logo', ext: 'svg' }), at('logo.svg'));
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name: 'logo', ext: 'svg', forceThumbnail: true }), at('logo_thumbnail.png'));
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name: 'small', ext: 'gif', noThumbnail: true }), at('small.gif'));
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name: 'small', ext: 'svg', noThumbnail: true, forceThumbnail: true }), at('small.svg'));
  // Unknown or unsafe items are left to Eagle's API.
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', ext: 'png' }), null);
  assert.equal(eagleThumbnailPath(null, { id: 'ID1', name: 'cat', ext: 'png' }), null);
  assert.equal(eagleThumbnailPath(lib, null), null);
  assert.equal(eagleThumbnailPath(lib, { id: 'ID1', name: '../../x', ext: 'png' }), null);
  assert.equal(eagleThumbnailPath(lib, { id: '../ID1', name: 'cat', ext: 'png' }), null);
});

test('thumbnail lookups stat the computed file and ask the API only when it is missing or unknown', async t => {
  const lib = path.join(await fixture(t), 'A.library');
  const items = new Map();
  let library = lib;
  const asked = [];
  let answer = id => null;
  const paths = new ThumbnailPaths({ limit: 2, libraryPath: () => library, getItem: id => items.get(id), apiPath: async id => { asked.push(id); return answer(id); } });

  const a = await writeItemFile(lib, 'A', 'a_thumbnail.png');
  items.set('A', { id: 'A', name: 'a', ext: 'png' });
  assert.equal(await paths.resolve('A'), a);
  assert.equal(await paths.resolve('A'), a);
  assert.deepEqual(asked, []);

  // Not in the main-process cache: Eagle's API answers.
  const b = await writeItemFile(lib, 'B', 'b_thumbnail.png');
  answer = () => b;
  assert.equal(await paths.resolve('B'), b);
  assert.deepEqual(asked, ['B']);

  // Known but its thumbnail not on disk yet: API once, then the cached path
  // is re-checked without asking again.
  items.set('C', { id: 'C', name: 'c', ext: 'png' });
  const c = path.join(lib, 'images', 'C.info', 'c_thumbnail.png');
  answer = () => c;
  assert.equal(await paths.resolve('C'), null);
  assert.equal(await paths.resolve('C'), null);
  assert.deepEqual(asked, ['B', 'C']);
  await writeItemFile(lib, 'C', 'c_thumbnail.png');
  assert.equal(await paths.resolve('C'), c);
  assert.deepEqual(asked, ['B', 'C']);

  // Least recently used is dropped past the limit.
  assert.deepEqual([...paths.paths.keys()], ['B', 'C']);
  assert.equal(await paths.resolve('A'), a);
  assert.deepEqual([...paths.paths.keys()], ['C', 'A']);
});

test('a cached path follows the item when it is renamed, reset or regenerated', async t => {
  const lib = path.join(await fixture(t), 'A.library');
  const items = new Map();
  const asked = [];
  const paths = new ThumbnailPaths({ libraryPath: () => lib, getItem: id => items.get(id), apiPath: async id => { asked.push(id); return null; } });
  const original = await writeItemFile(lib, 'A', 'tiny.png');
  items.set('A', { id: 'A', name: 'tiny', ext: 'png', noThumbnail: true });
  assert.equal(await paths.resolve('A'), original);
  // A custom thumbnail (or refresh) writes _thumbnail.png and clears noThumbnail.
  const thumb = await writeItemFile(lib, 'A', 'tiny_thumbnail.png');
  items.set('A', { id: 'A', name: 'tiny', ext: 'png' });
  assert.equal(await paths.resolve('A'), thumb);
  // Renamed in Eagle: the file moves with the name.
  await fs.rename(thumb, path.join(lib, 'images', 'A.info', 'big_thumbnail.png'));
  items.set('A', { id: 'A', name: 'big', ext: 'png' });
  assert.equal(await paths.resolve('A'), path.join(lib, 'images', 'A.info', 'big_thumbnail.png'));
  assert.deepEqual(asked, []);
});

test('a lookup that outlives a library switch does not fill the new cache', async t => {
  const lib = path.join(await fixture(t), 'A.library');
  let library = lib;
  const b = await writeItemFile(lib, 'B', 'b_thumbnail.png');
  const paths = new ThumbnailPaths({ libraryPath: () => library, apiPath: async () => { library = '/other.library'; return b; } });
  assert.equal(await paths.resolve('B'), b);
  assert.equal(paths.size, 0);
});

test('resolveMediaURL thumb uses the cached item before Eagle and stays off existsSync', async t => {
  const root = await fixture(t);
  const main = loadMain(root);
  const lib = path.join(root, 'Fixture.library');
  main.hub.library = { path: lib, folders: [] };
  const asked = [];
  main.client.thumbnailPath = async id => { asked.push(id); return path.join(lib, 'images', `${id}.info`, 'api_thumbnail.png'); };
  const local = await writeItemFile(lib, 'L', '猫 #1_thumbnail.png');
  main.hub.itemCache.set('L', { id: 'L', name: '猫 #1', ext: 'jpg' });
  assert.equal(await main.resolveMediaURL('thumb', 'L'), pathToFileURL(local).toString());
  const svg = await writeItemFile(lib, 'S', 'logo.svg');
  main.hub.itemCache.set('S', { id: 'S', name: 'logo', ext: 'svg' });
  assert.equal(await main.resolveMediaURL('thumb', 'S'), pathToFileURL(svg).toString());
  assert.deepEqual(asked, []);
  // Unknown to the main process: the API path, as before.
  const api = await writeItemFile(lib, 'U', 'api_thumbnail.png');
  assert.equal(await main.resolveMediaURL('thumb', 'U'), pathToFileURL(api).toString());
  assert.deepEqual(asked, ['U']);
  // The API names a file that is not there: no URL, as before.
  assert.equal(await main.resolveMediaURL('thumb', 'missing'), null);

  const source = await fs.readFile(path.join(__dirname, '..', 'main.js'), 'utf8');
  const body = source.slice(source.indexOf('async function resolveMediaURL('), source.indexOf('async function itemFilePath('));
  assert.ok(body.length > 100);
  assert.doesNotMatch(body, /existsSync/);
});
