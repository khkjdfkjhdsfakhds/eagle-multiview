'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('desktop video/audio previews play the file directly and fall back to the stream', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/preview-direct-media-probe.cjs')], { env, timeout: 25000 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_DIRECT_MEDIA '));
  assert.ok(line, `missing direct media result: ${stdout}`);
  const r = JSON.parse(line.slice('EAGLEMV_DIRECT_MEDIA '.length));
  assert.equal(r.direct.src, r.files.direct, 'the file:// URL plays (a path with spaces, # and CJK)');
  assert.ok(r.direct.ready >= 1 && !r.direct.error, 'the page CSP and web security let the file load');
  assert.equal(r.nopath.src, 'eaglemv://original/nopath', 'no file path: the protocol stream as before');
  assert.equal(r.missing.src, 'eaglemv://original/missing', 'an unplayable file:// URL falls back to the stream');
  assert.ok(r.missing.ready >= 1);
  assert.equal(r.switched.src, r.files.next, 'a late file URL for the previous item never lands on the next one');
  assert.deepEqual(r.streamed.filter(entry => entry.startsWith('original/')), ['original/nopath', 'original/missing'], 'originals with a path are not streamed');
});

test('web clients keep streaming video/audio from /media', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');
  assert.ok(renderer.includes('const source = isWebClient ? `src="${url}"` : `data-media-item="${escapeHTML(item.id)}" data-media-stream="${url}"`;'));
});
