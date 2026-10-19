'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('the search and text filters wait for an IME composition to end, like Eagle', { timeout: 30000 }, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/search-composition-probe.cjs')], { env, timeout: 25000 });
  const line = stdout.split('\n').find(entry => entry.startsWith('EAGLEMV_SEARCH_COMPOSITION '));
  assert.ok(line, `missing search composition result: ${stdout}`);
  const result = JSON.parse(line.slice('EAGLEMV_SEARCH_COMPOSITION '.length));
  assert.deepEqual(result.duringComposition, { searches: [], query: '' }, 'half-typed pinyin neither updates the query nor searches');
  assert.deepEqual(result.afterCompositionEnd, { searches: ['猫'], query: '猫' }, 'the committed text searches once');
  assert.deepEqual(result.plainTyping, { searches: ['猫a'], query: '猫a' }, 'typing outside a composition still searches after the debounce');
  assert.deepEqual(result.annotationDuring, { searches: 0, query: '' });
  assert.deepEqual(result.annotationAfter, { searches: 1, query: '注' });
});
