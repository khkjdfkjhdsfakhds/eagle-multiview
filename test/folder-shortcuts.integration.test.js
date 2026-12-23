'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

test('folder shortcuts through desktop UI, the macOS pasteboard and authenticated LAN RPC', {
  skip: process.platform !== 'darwin' && 'requires the macOS Finder pasteboard',
  timeout: 150000
}, async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const output = await promisify(execFile)(require('../test-support/electron-binary.cjs'), [
    '--disable-logging', require.resolve('../test-support/folder-shortcuts-probe.cjs')
  ], { env, timeout: 140000, maxBuffer: 2 * 1024 * 1024 }).catch(error => {
    throw new Error(`Folder shortcuts probe failed (${error.signal || error.code})\n${error.stdout || ''}\n${error.stderr || ''}`, { cause: error });
  });
  const prefix = 'FOLDER_SHORTCUTS_RESULT ';
  const line = output.stdout.split('\n').find(row => row.startsWith(prefix));
  assert.ok(line, `${output.stdout}\n${output.stderr}`);
  assert.deepEqual(JSON.parse(line.slice(prefix.length)), {
    phases: ['creation', 'clipboard and undo', 'navigation and search', 'real target writes',
      'move and removal', 'conflict and recovery', 'session restore', 'narrow touch layout'],
    rendererErrors: [],
    unexpectedEagleCalls: []
  });
});
