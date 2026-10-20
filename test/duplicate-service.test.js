'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DuplicateIndex, findDuplicateImports, mapWithConcurrency, pairImportedIdsWithFolders } = require('../lib/duplicate-service');

test('pairs imported copies with their original folder memberships', () => {
  assert.deepEqual(pairImportedIdsWithFolders(['copy-a', 'copy-b'], [
    { item: { folders: ['folder-a', 'folder-a', null] } },
    { item: { folders: [] } }
  ]), [{ id: 'copy-a', folders: ['folder-a'] }]);
});

async function addLibraryItem(imagesRoot, { id, name, ext, content }) {
  const directory = path.join(imagesRoot, `${id}.info`);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${name}.${ext}`), content);
  await fs.writeFile(path.join(directory, 'metadata.json'), JSON.stringify({ id, name, ext, size: content.length }));
}

test('finds only byte-identical imports while scanning metadata concurrently', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-duplicates-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const imagesRoot = path.join(root, 'images');
  await fs.mkdir(imagesRoot);
  const duplicateContent = Buffer.from('same-size duplicate');
  const differentContent = Buffer.from('same-size different');
  const mismatchContent = Buffer.from('same-size mismatch!');
  const duplicateSource = path.join(root, 'duplicate.png');
  const distinctSource = path.join(root, 'distinct.png');
  await Promise.all([
    fs.writeFile(duplicateSource, duplicateContent),
    fs.writeFile(distinctSource, differentContent),
    addLibraryItem(imagesRoot, { id: 'duplicate-id', name: 'existing-duplicate', ext: 'png', content: duplicateContent }),
    addLibraryItem(imagesRoot, { id: 'distinct-id', name: 'existing-distinct', ext: 'png', content: differentContent }),
    addLibraryItem(imagesRoot, { id: 'mismatch-id', name: 'same-size-mismatch', ext: 'png', content: mismatchContent })
  ]);

  const index = new DuplicateIndex({ metadataConcurrency: 2 });
  await index.warm(root);
  const result = await findDuplicateImports({
    paths: [duplicateSource, distinctSource],
    libraryPath: root,
    index,
    readConcurrency: 1
  });

  assert.deepEqual(result.sort((left, right) => left.path.localeCompare(right.path)), [
    { path: path.resolve(duplicateSource), id: 'duplicate-id', name: 'existing-duplicate', ext: 'png' },
    { path: path.resolve(distinctSource), id: 'distinct-id', name: 'existing-distinct', ext: 'png' }
  ].sort((left, right) => left.path.localeCompare(right.path)));
  index.invalidate(root);
  assert.equal((await index.recordsFor(root)).length, 3);
});

test('bounds concurrent metadata work', async () => {
  let active = 0;
  let maximum = 0;
  const result = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async value => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    return value;
  });
  assert.equal(maximum, 2);
  assert.deepEqual(result.sort((left, right) => left - right), [1, 2, 3, 4, 5]);
});

// E-04: after the first read, changes only read new item folders.
test('the duplicate index refreshes incrementally after the first full read', async t => {
  const fsSync = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const fsp = require('node:fs/promises');
  const { DuplicateIndex } = require('../lib/duplicate-service');
  const library = fsSync.mkdtempSync(path.join(os.tmpdir(), 'eaglemv-dup-incremental-'));
  t.after(() => fsSync.rmSync(library, { recursive: true, force: true }));
  const addItem = id => {
    const folder = path.join(library, 'images', `${id}.info`);
    fsSync.mkdirSync(folder, { recursive: true });
    fsSync.writeFileSync(path.join(folder, 'metadata.json'), JSON.stringify({ id, name: id, ext: 'png', size: 1 }));
  };
  addItem('A'); addItem('B');
  const index = new DuplicateIndex();
  assert.deepEqual((await index.warm(library)).map(record => record.metadata.id).sort(), ['A', 'B']);

  const realReadFile = fsp.readFile;
  const reads = [];
  t.after(() => { fsp.readFile = realReadFile; });
  fsp.readFile = async (file, ...rest) => { reads.push(path.basename(path.dirname(file))); return realReadFile(file, ...rest); };
  addItem('C');
  fsSync.rmSync(path.join(library, 'images', 'A.info'), { recursive: true });
  index.markStale(library);
  assert.equal(index.peek(library), null, 'a stale snapshot is not offered');
  const refreshed = await index.recordsFor(library);
  assert.deepEqual(refreshed.map(record => record.metadata.id).sort(), ['B', 'C']);
  assert.deepEqual(reads, ['C.info'], 'only the new item folder is read');
  assert.ok(index.peek(library), 'the refreshed snapshot is current');
  // Unchanged: no reads at all.
  reads.length = 0;
  await index.recordsFor(library);
  assert.deepEqual(reads, []);
  // A folder whose metadata was not written yet is read again next time.
  fsSync.mkdirSync(path.join(library, 'images', 'D.info'));
  index.markStale(library);
  await index.recordsFor(library);
  fsSync.writeFileSync(path.join(library, 'images', 'D.info', 'metadata.json'), JSON.stringify({ id: 'D', name: 'D', ext: 'png', size: 1 }));
  index.markStale(library);
  assert.ok((await index.recordsFor(library)).some(record => record.metadata.id === 'D'));
});

// Eagle's getHashID(image) (app.bundle.js), as the import check calls it.
test('library keys follow Eagle\'s getHashID rules', () => {
  const { eagleDuplicateKey } = require('../lib/duplicate-service');
  const fonts = { uniqueID: { en: 'Font:1' }, postScriptName: { en: 'Font-Regular' }, version: { en: 'Version 1.0' } };
  const table = [
    [{ name: 'a', ext: 'jpg', size: 10, width: 4, height: 3 }, 'image-1043jpg'],
    [{ name: 'a', ext: 'png', size: 10, width: 4, height: 3 }, 'image-1043png'],
    [{ name: 'a', ext: 'psd', size: 10, width: 4, height: 3 }, 'image-1043psd'],
    [{ name: 'a', ext: 'docx', size: 10 }, 'image-10undefinedundefineddocx'],
    [{ name: 'a', ext: 'mp4', size: 10, duration: 1.5, width: 4, height: 3 }, 'v-101.5'],
    [{ name: 'a', ext: 'mov', size: 10, duration: 1.5 }, 'v-101.5'],
    [{ name: 'a', ext: 'mp3', size: 10, duration: 2 }, 'ad102mp3'],
    [{ name: 'a', ext: 'wav', size: 10, duration: 2, bpm: 120 }, 'ad102wav120'],
    [{ name: 'a', ext: 'pdf', size: 10, width: 4, height: 3 }, 'pdf-1043'],
    [{ name: 'a', ext: 'ttf', size: 10, fontMetas: fonts }, 'ttf-10Font:1Font-RegularVersion 1.0'],
    [{ name: 'a', ext: 'otf', size: 10 }, ''],
    [{ name: 'a', ext: 'url', size: 10, url: 'https://example.com/' }, 'u-https://example.com/'],
    [{ name: 'a', ext: 'svg', size: 10 }, ''],
    [{ name: 'a', ext: 'tga', size: 10 }, ''],
    [{ name: 'a', ext: 'bmp', size: 10 }, ''],
    [{ name: 'a', ext: 'txt', size: 10 }, ''],
    [{ name: 'a', ext: 'tif', size: 10 }, ''],
    [{ name: 'a', ext: 'tiff', size: 10 }, ''],
    [{ name: 'a', ext: 'zip', size: 10 }, ''],
    [{ name: 'a', ext: 'eps', size: 10 }, ''],
    [{ name: '未命名', ext: 'png', size: 10, width: 4, height: 3 }, ''],
    [{ name: 'Untitled', ext: 'png', size: 10, width: 4, height: 3 }, '']
  ];
  for (const [item, expected] of table) assert.equal(eagleDuplicateKey(item), expected, `${item.name}.${item.ext}`);
});

const media = require('../test-support/media-fixtures.cjs');
const HEAD = 4096000;

async function duplicateLibrary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-dup-rules-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'images'));
  const add = async (id, { name = id, ext, content, ...fields }) => {
    const directory = path.join(root, 'images', `${id}.info`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${name}.${ext}`), content);
    await fs.writeFile(path.join(directory, 'metadata.json'), JSON.stringify({ id, name, ext, size: content.length, tags: ['kept out of the index'], palettes: [{ color: [1, 2, 3] }], ...fields }));
  };
  const input = async (name, content) => {
    const file = path.join(root, name);
    await fs.writeFile(file, content);
    return file;
  };
  const find = async files => (await findDuplicateImports({ paths: files, libraryPath: root, includeDeleted: true })).map(match => `${path.basename(match.path)}=${match.id}`).sort();
  return { root, add, input, find };
}

test('only files Eagle keys are checked: excluded formats and untitled names never prompt', async t => {
  const lib = await duplicateLibrary(t);
  const bytes = Buffer.from('identical bytes in every file');
  const files = [];
  for (const ext of ['txt', 'svg', 'bmp', 'tga', 'tif', 'tiff', 'zip', 'png']) {
    await lib.add(`lib-${ext}`, { ext, content: bytes, width: 1, height: 1 });
    files.push(await lib.input(`in.${ext}`, bytes));
  }
  files.push(await lib.input('未命名.png', bytes));
  assert.deepEqual(await lib.find(files), ['in.png=lib-png']);
});

test('small files: equal size, extension and bytes, like Eagle\'s whole-head comparison', async t => {
  const lib = await duplicateLibrary(t);
  const bytes = media.png(64, 64, { bytes: 4000 });
  await lib.add('same', { ext: 'png', content: bytes, width: 64, height: 64 });
  await lib.add('other-ext', { ext: 'jpg', content: bytes, width: 64, height: 64 });
  await lib.add('other-bytes', { ext: 'png', content: media.png(64, 64, { bytes: 4000, fill: 0x11 }), width: 64, height: 64 });
  await lib.add('trashed', { ext: 'png', content: bytes, width: 64, height: 64, isDeleted: true });
  // Video keys carry no extension: the same clip as .mov matches an .mp4.
  const clip = media.mp4(3);
  await lib.add('clip', { ext: 'mp4', content: clip, duration: 3 });
  const found = await lib.find([await lib.input('in.png', bytes), await lib.input('in.mov', clip)]);
  // Trashed items are still reported here; liveDuplicateImports drops them.
  assert.deepEqual(found, ['in.mov=clip', 'in.png=same', 'in.png=trashed']);
});

test('large images compare header size and the first 4,096,000 bytes, not the whole file', async t => {
  const lib = await duplicateLibrary(t);
  const size = HEAD + 3000000;
  const original = media.png(5000, 4000, { bytes: size });
  // Same head, different tail: Eagle reads only the head, so it still matches.
  const tailChanged = Buffer.from(original); tailChanged[size - 1] = 0;
  await lib.add('match', { ext: 'png', content: tailChanged, width: 5000, height: 4000 });
  await lib.add('wrong-size-field', { ext: 'png', content: original, width: 4000, height: 5000 });
  const headChanged = Buffer.from(original); headChanged[HEAD - 1] = 0;
  await lib.add('head-differs', { ext: 'png', content: headChanged, width: 5000, height: 4000 });
  const turned = media.jpeg(6000, 4000, { orientation: 6, bytes: size });
  await lib.add('turned', { ext: 'jpg', content: turned, width: 4000, height: 6000 });

  const fsp = require('node:fs/promises');
  const realOpen = fsp.open;
  let read = 0;
  t.after(() => { fsp.open = realOpen; });
  const inputs = [await lib.input('big.png', original), await lib.input('big.jpg', turned)];
  fsp.open = async (file, ...rest) => {
    const handle = await realOpen(file, ...rest);
    if (inputs.includes(file)) {
      const realRead = handle.read.bind(handle);
      handle.read = async (...args) => { const result = await realRead(...args); read += result.bytesRead; return result; };
    }
    return handle;
  };
  assert.deepEqual(await lib.find(inputs), ['big.jpg=turned', 'big.png=match']);
  assert.ok(read <= 2 * HEAD + 200000, `read ${read} bytes of the imports`);
});

test('large videos compare the container duration within a tolerance', async t => {
  const lib = await duplicateLibrary(t);
  const clip = media.mp4(15.093, { moovAtEnd: true, mdatBytes: HEAD + 1000 });
  await lib.add('close', { ext: 'mp4', content: clip, duration: 15.092926 });
  await lib.add('far', { ext: 'm4v', content: clip, duration: 15.5 });
  await lib.add('unknown', { ext: 'mov', content: clip });
  // No duration field to compare: the tail stands in, and it matches.
  assert.deepEqual(await lib.find([await lib.input('in.mp4', clip)]), ['in.mp4=close', 'in.mp4=unknown']);
});

test('large files without readable fields also compare the last megabyte', async t => {
  const lib = await duplicateLibrary(t);
  const size = HEAD + 2 * 1024 * 1024;
  const pdf = media.pad(Buffer.from('%PDF-1.7\n'), size);
  const tailChanged = Buffer.from(pdf); tailChanged[size - 10] = 0;
  const middleChanged = Buffer.from(pdf); middleChanged[HEAD + 100] = 0;
  await lib.add('tail-differs', { ext: 'pdf', content: tailChanged, width: 595, height: 842 });
  await lib.add('middle-differs', { ext: 'pdf', content: middleChanged, width: 595, height: 842 });
  // A .png whose header is not PNG falls back the same way.
  const fake = media.pad(Buffer.from('not a png header'), size);
  await lib.add('fake', { ext: 'png', content: fake, width: 10, height: 10 });
  assert.deepEqual(await lib.find([await lib.input('in.pdf', pdf), await lib.input('in.png', fake)]), ['in.pdf=middle-differs', 'in.png=fake']);
});

test('PSD sizes above QuickLook\'s 6000 px are not compared, the tail is', async t => {
  const lib = await duplicateLibrary(t);
  const big = media.psd(6144, 4096, 1, { bytes: HEAD + 5000 });
  // Eagle on macOS 15+ stores the QuickLook thumbnail size, 6000×4000 here.
  await lib.add('quicklook', { ext: 'psd', content: big, width: 6000, height: 4000 });
  const small = media.psd(3000, 2000, 1, { bytes: HEAD + 5000 });
  await lib.add('exact', { ext: 'psd', content: small, width: 3000, height: 2000 });
  await lib.add('stale', { ext: 'psd', content: small, width: 2999, height: 2000 });
  assert.deepEqual(await lib.find([await lib.input('big.psd', big), await lib.input('small.psd', small)]), ['big.psd=quicklook', 'small.psd=exact']);
});

test('the index keeps only the fields the duplicate check reads', async t => {
  const lib = await duplicateLibrary(t);
  await lib.add('A', { ext: 'png', content: media.png(1, 1), width: 1, height: 1 });
  const index = new DuplicateIndex();
  const [record] = await index.warm(lib.root);
  assert.deepEqual(Object.keys(record.metadata).sort(), ['ext', 'height', 'id', 'name', 'size', 'width']);
});
