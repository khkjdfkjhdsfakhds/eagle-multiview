'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = async virtual => {
  const env = { ...process.env, EAGLEMV_WATERFALL_VIRTUAL: virtual ? '1' : '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await promisify(execFile)(require('../test-support/electron-binary.cjs'), ['--disable-logging', require.resolve('../test-support/waterfall-layout-probe.cjs')], { env, timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
};
test('瀑布流 reads row by row, keeps cards in place on append and relays out on resize (D-10)', { timeout: 30000 }, async () => {
  assert.match(await run(false), /WATERFALL_OK/);
});
test('the virtual 瀑布流 lays out, appends and relays out the same way (perf item 13)', { timeout: 30000 }, async () => {
  assert.match(await run(true), /WATERFALL_OK/);
});
