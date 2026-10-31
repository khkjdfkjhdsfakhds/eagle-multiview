'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
test('clicking the blank grid moves focus off the search box and the sidebar filter', { timeout: 30000 }, async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/search-blur-probe.cjs')], { env, timeout: 25000 });
  const line = stdout.split('\n').find(row => row.startsWith('SEARCH_BLUR_RESULT '));
  assert.ok(line, stdout);
  const result = JSON.parse(line.slice('SEARCH_BLUR_RESULT '.length));
  assert.deepEqual(result.emptySearch, { focused: 'searchInput', after: 'BODY', value: '' });
  assert.deepEqual(result.typedSearch, { focused: 'searchInput', after: 'BODY', value: 'ab' });
  assert.deepEqual(result.sidebarFilter, { focused: 'sidebarFilterInput', after: 'BODY', value: 'zz' });
});
