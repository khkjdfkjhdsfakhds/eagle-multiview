'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { edgeSpeed, createTransfer } = require('../src/touch-drag.js');

test('edgeSpeed scrolls only near an edge, faster closer to it', () => {
  assert.equal(edgeSpeed(400, 0, 800), 0);
  assert.ok(edgeSpeed(40, 0, 800) < 0);
  assert.ok(edgeSpeed(5, 0, 800) < edgeSpeed(40, 0, 800));
  assert.ok(edgeSpeed(760, 0, 800) > 0);
  assert.ok(edgeSpeed(795, 0, 800) > edgeSpeed(760, 0, 800));
  assert.equal(edgeSpeed(-50, 0, 800), -16);
  assert.equal(edgeSpeed(10, 20, 20), 0);
});

test('createTransfer stores data the way drop handlers read it', () => {
  const transfer = createTransfer();
  transfer.setData('application/x', '["a"]');
  assert.deepEqual(Array.from(transfer.types), ['application/x']);
  assert.equal(transfer.getData('application/x'), '["a"]');
  assert.equal(transfer.getData('missing'), '');
  assert.equal(transfer.files.length, 0);
  transfer.dropEffect = 'none';
  assert.equal(transfer.dropEffect, 'none');
});

for (const [mode, label] of [
  ['tablet', 'tablet: reorder images and folder cards, file into folders and the other pane'],
  ['desktop', 'touch screen with native drags: reorders without starting a native session'],
  ['phone', 'phone: holding at the screen edge opens the folder drawer for the drop']
]) {
  test(label, { timeout: 60000 }, async () => {
    const env = { ...process.env, EAGLEMV_TOUCH_DRAG_MODE: mode };
    delete env.ELECTRON_RUN_AS_NODE;
    const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/touch-drag-probe.cjs')], { env, timeout: 55000, maxBuffer: 4 * 1024 * 1024 });
    assert.match(stdout, /TOUCH_DRAG_OK/);
  });
}
