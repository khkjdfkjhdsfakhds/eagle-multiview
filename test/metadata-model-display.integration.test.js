'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { assertCleanElectronStderr } = require('../test-support/electron-stderr.cjs');

test('Metadata Viewer displays Model and Model family first, parses stealth models, wraps in 240px, and clears on switch', { timeout: 25000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout, stderr } = await promisify(execFile)(
    require('../test-support/electron-binary.cjs'),
    ['--disable-logging', require.resolve('../test-support/metadata-model-display-probe.cjs')],
    { env, timeout: 22000 }
  );
  assertCleanElectronStderr(assert, stderr, 'metadata model display runner');
  const line = stdout.split('\n').find(row => row.startsWith('METADATA_MODEL_DISPLAY_RESULT '));
  assert.ok(line, stdout);
  const result = JSON.parse(line.slice('METADATA_MODEL_DISPLAY_RESULT '.length));
  assert.equal(result.browserStealthParsed, true);
  assert.equal(result.paramsOrdering, true);
  assert.equal(result.strictUiContract, true);
  assert.equal(result.stealthLoadedInPanel, true);
  assert.equal(result.partialStealthFallback, true);
  assert.equal(result.narrow240Layout, true);
  assert.equal(result.zoom150Layout, true);
  assert.equal(result.clearedOnSwitch, true);
});
