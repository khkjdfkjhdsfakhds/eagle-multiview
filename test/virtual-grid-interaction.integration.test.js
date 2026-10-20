'use strict';
// Perf item 13: interactions that found cards in the DOM work from the
// computed layout in a virtual grid (test-support/virtual-grid-interaction-probe.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('virtual grid: arrow keys, preview ↑/↓, box selection, reveal, picker anchor and web drags', { timeout: 90000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/virtual-grid-interaction-probe.cjs')], { env, timeout: 85000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_VIRTUAL_INTERACTION '));
  assert.ok(line, `missing probe result: ${stdout}`);
  const out = JSON.parse(line.slice('EAGLEMV_VIRTUAL_INTERACTION '.length));
  // Arrow keys and preview ↑/↓ reach the same card as in the plain grid,
  // in all four layouts.
  assert.equal(out.targetCount, 4 * 24 * 6);
  assert.equal(out.sameTargets, out.targetCount, `different targets: ${JSON.stringify(out.mismatch)}`);
  assert.deepEqual(out.downTwelve, { id: out.downTwelve.id, visible: true, focused: true, notFirst: true });
  assert.deepEqual(out.nearOffscreen, { moved: true, visible: true }, 'within Eagle\'s recycle threshold ↓ moves and scrolls back');
  assert.deepEqual(out.farVertical, { stayed: true, scroll: 0 }, 'beyond it ↑/↓ do nothing, as in Eagle');
  assert.deepEqual(out.farRight, { moved: true, visible: true }, '→ moves from the far card');
  assert.deepEqual(out.lastCard, { id: true, visible: true }, 'with nothing selected ↑ goes to the last card of the view');
  assert.deepEqual(out.shiftDown, { size: 11, edgeVisible: true });
  // The box spans rows that were never painted: they are selected too.
  assert.ok(out.marquee.selected > out.marquee.painted, `selected ${out.marquee.selected} of ${out.marquee.painted} painted`);
  assert.equal(out.marquee.selected, out.marquee.expected);
  assert.equal(out.marquee.firstIn, true);
  assert.deepEqual(out.reveal, { card: true, visible: true, focused: true });
  assert.deepEqual(out.pickerVirtual, out.pickerFlex, 'the folder picker opens at the same place');
  assert.deepEqual(out.dragPinned, { connected: true, pinned: true }, 'a web drag keeps its source card');
  assert.deepEqual(out.dragReleased, { pinned: 0, connected: false }, 'and lets it go when the drag ends');
});
