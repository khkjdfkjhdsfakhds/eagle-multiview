'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('folder card multi-select & sidebar shortcut parity end-to-end in Electron', {
  skip: process.platform !== 'darwin' && 'requires macOS Electron pasteboard & window menu',
  timeout: 150000
}, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const output = await promisify(execFile)(require('../test-support/electron-binary.cjs'), [
    '--disable-logging', require.resolve('../test-support/folder-card-multiselect-probe.cjs')
  ], { env, timeout: 140000, maxBuffer: 4 * 1024 * 1024 }).catch(error => {
    throw new Error(`Folder card multi-select probe failed (${error.signal || error.code})\n${error.stdout || ''}\n${error.stderr || ''}`, { cause: error });
  });
  const prefix = 'FOLDER_CARD_MULTISELECT_RESULT ';
  const line = output.stdout.split('\n').find(row => row.startsWith(prefix));
  assert.ok(line, `${output.stdout}\n${output.stderr}`);
  assert.deepEqual(JSON.parse(line.slice(prefix.length)), {
    phases: [
      'clicks and locked guards',
      'mutual exclusion and keys',
      'sorted and search order',
      'inspector and compact bar',
      'real batch menus and drag',
      'shortcut batch ops and drag',
      'mixed selection guards',
      'sidebar parity',
      'pane isolation and remote prune'
    ],
    rendererErrors: [],
    unexpectedEagleCalls: []
  });
});
