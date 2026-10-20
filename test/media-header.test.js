'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readMediaInfo } = require('../lib/media-header');
const media = require('../test-support/media-fixtures.cjs');

async function infoOf(t, name, buffer) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eaglemv-media-header-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, name);
  await fs.writeFile(file, buffer);
  return readMediaInfo(file, path.extname(name).slice(1), buffer.length);
}

test('reads image sizes from the header bytes', async t => {
  assert.deepEqual(await infoOf(t, 'a.png', media.png(1920, 1080)), { width: 1920, height: 1080 });
  assert.deepEqual(await infoOf(t, 'a.gif', media.gif(320, 240)), { width: 320, height: 240 });
  assert.deepEqual(await infoOf(t, 'a.psd', media.psd(4000, 3000)), { width: 4000, height: 3000 });
  assert.deepEqual(await infoOf(t, 'a.psb', media.psd(40000, 30000, 2)), { width: 40000, height: 30000 });
  assert.deepEqual(await infoOf(t, 'x.webp', media.webpVP8X(5000, 4000)), { width: 5000, height: 4000 });
  assert.deepEqual(await infoOf(t, 'l.webp', media.webpVP8L(1023, 77)), { width: 1023, height: 77 });
  assert.deepEqual(await infoOf(t, 'v.webp', media.webpVP8(640, 480)), { width: 640, height: 480 });
});

test('a JPEG turned by EXIF reports the displayed size, like Eagle\'s <img> measurement', async t => {
  assert.deepEqual(await infoOf(t, 'a.jpg', media.jpeg(4000, 3000)), { width: 4000, height: 3000 });
  assert.deepEqual(await infoOf(t, 'b.jpg', media.jpeg(4000, 3000, { orientation: 6 })), { width: 3000, height: 4000 });
  assert.deepEqual(await infoOf(t, 'c.jpeg', media.jpeg(4000, 3000, { orientation: 3, bigEndian: true })), { width: 4000, height: 3000 });
  assert.deepEqual(await infoOf(t, 'd.jpg', media.jpeg(4000, 3000, { orientation: 8, bigEndian: true, padding: 70000 })), { width: 3000, height: 4000 });
});

test('reads video durations from the container header, wherever the movie box sits', async t => {
  assert.deepEqual(await infoOf(t, 'a.mp4', media.mp4(12.5)), { duration: 12.5 });
  assert.deepEqual(await infoOf(t, 'b.mov', media.mp4(367.338, { moovAtEnd: true, mdatBytes: 2 * 1024 * 1024 })), { duration: 367.338 });
  assert.deepEqual(await infoOf(t, 'c.m4v', media.mp4(90, { version: 1, largeMdat: true })), { duration: 90 });
  const webm = await infoOf(t, 'd.webm', media.webm(15.093));
  assert.ok(Math.abs(webm.duration - 15.093) < 1e-9);
});

test('unknown or broken headers give no answer instead of a guess', async t => {
  assert.equal(await infoOf(t, 'a.png', Buffer.from('not really a png at all, just text')), null);
  assert.equal(await infoOf(t, 'a.jpg', media.png(10, 10)), null);
  assert.equal(await infoOf(t, 'a.mp4', Buffer.alloc(64)), null);
  assert.equal(await infoOf(t, 'a.pdf', Buffer.from('%PDF-1.7')), null);
  assert.equal(await readMediaInfo(path.join(os.tmpdir(), 'eaglemv-missing-file.png'), 'png', 10), null);
});
