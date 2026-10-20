'use strict';
// Perf item 13: the geometry computed from item sizes (src/virtual-grid.js)
// against the browser's own layout of all four layouts, in a real renderer.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('virtual grid geometry matches the browser card for card in every layout', { timeout: 90000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/virtual-grid-parity-probe.cjs')], { env, timeout: 85000, maxBuffer: 4 * 1024 * 1024 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_VIRTUAL_PARITY '));
  assert.ok(line, `missing probe result: ${stdout}`);
  const results = JSON.parse(line.slice('EAGLEMV_VIRTUAL_PARITY '.length));
  assert.equal(results.length, 36);
  for (const entry of results) {
    const label = `${entry.mode} ${entry.thumb}px in a ${entry.paneWidth} pane`;
    // Latin, CJK, emoji and Devanagari names all leave the same chrome.
    assert.ok(entry.chromes <= 2, `${label}: ${entry.chromes} card heights around the thumbnail`);
    assert.equal(entry.breaks, 0, `${label}: rows break where the browser breaks them`);
    // Every card is the size the browser gives it, and every row starts the
    // same step below the one before (Blink rounds to 1/64 px).
    assert.ok(entry.size < 0.15, `${label}: card size off by ${entry.size}px`);
    assert.ok(entry.rowGap < 0.1, `${label}: row step off by ${entry.rowGap}px`);
    // Justified rows may still drift by those 1/64 px over ~1200 rows.
    assert.ok(entry.worst < (entry.mode === 'justified' ? 10 : 0.1), `${label}: ${entry.worst}px at card ${entry.at}`);
  }
});
