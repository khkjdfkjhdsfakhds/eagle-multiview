'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { isClipboardMarker, markerFromPaste } = require('../src/folder-shortcuts');

const marker = 'eaglemv-folder-shortcut:v1:6f166b49-e055-449c-ad86-1ee75febe060';
const renderer = fs.readFileSync(require.resolve('../src/renderer.js'), 'utf8');

function loadRendererFunctions(context, ...names) {
  for (const name of names) {
    const definition = renderer.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}\\n`, 'm'))[0];
    vm.runInContext(definition, context);
  }
}

function paste({ text = marker, types = ['text/plain'], files = [], isTrusted = true } = {}) {
  return { isTrusted, clipboardData: { types, files, getData: type => type === 'text/plain' ? text : '' } };
}

test('only an entire opaque marker is eligible for shortcut paste', () => {
  assert.equal(isClipboardMarker(marker), true);
  for (const text of [`${marker}\n`, ` ${marker}`, `see ${marker}`, `(${marker})`,
    'eaglemv-folder-shortcut:v1:', 'eaglemv-folder-shortcut:v1:/folder/path', 'https://example.com']) {
    assert.equal(isClipboardMarker(text), false, text);
  }
});

test('device paste requires a trusted event with only plain text', () => {
  assert.equal(markerFromPaste(paste()), marker);
  for (const event of [paste({ isTrusted: false }), paste({ files: [{}] }),
    paste({ types: ['text/plain', 'text/html'] }), paste({ types: ['text/plain', 'image/png'] }),
    paste({ types: ['text/plain', 'Files'] }), paste({ types: ['text/plain', 'text/uri-list'] }),
    paste({ text: `before ${marker}` }), { isTrusted: true, clipboardData: null }]) {
    assert.equal(markerFromPaste(event), null);
  }
});

test('menu copy falls back to folders only when workspace copy has no items', () => {
  const calls = [];
  let items = [];
  let editable = false;
  let preview = false;
  const context = vm.createContext({
    state: { selected: new Set(), selectedFolderCard: 'folder:source', previewId: null },
    window: { eagleMVMenuFocus: () => ({ nativeCopy: editable }) },
    $: () => ({ classList: { contains: () => !preview } }),
    selectedActionIds: ({ includePreview } = {}) => includePreview ? ['preview'] : items,
    addToFolderOpen: () => false, blockingSurfaceOpen: () => false,
    hasCapability: () => true,
    copySelectedFiles: async ids => { calls.push(ids); },
    copySelectedFolderShortcut: () => { calls.push('folder'); }
  });
  loadRendererFunctions(context, 'runMenuCommand');
  const copy = () => context.runMenuCommand({ command: 'copy-items' });
  copy();
  items = ['asset'];
  copy();
  preview = true;
  copy();
  editable = true;
  copy();
  assert.deepEqual(calls, ['folder', ['asset'], ['preview']]);
});

test('native paste freezes the destination, with live desktop overrides routed to import', async () => {
  const scope = { libraryPath: '/fixture.library' };
  const state = { folderShortcuts: scope, library: { path: scope.libraryPath }, activePaneId: 'left',
    currentView: { kind: 'folder', id: 'parent' } };
  const calls = [];
  const bridge = { platform: 'darwin', pasteFolderShortcutClipboard() {}, pathForFile: file => file.path };
  let editable = false;
  let complete;
  const context = vm.createContext({
    state, window: { eagleMV: bridge }, document: { querySelector: () => null },
    $: () => ({ classList: { contains: () => true } }),
    isEditableElement: () => editable, blockingSurfaceOpen: () => false, hasCapability: () => true,
    isClipboardMarker, markerFromPaste, viewFolderSelection: () => false,
    importTargetFolderId: () => state.currentView.id, folderShortcutScopeCurrent: () => true,
    importFiles: (files, source, target) => calls.push(['import', source, target.folderId, files?.[0], target.clipboardText]),
    pasteFolderShortcut: (text, id) => {
      calls.push(['paste', text, id]);
      return new Promise(resolve => { complete = resolve; });
    }
  });
  loadRendererFunctions(context, 'handleWorkspacePaste', 'shortcutPasteParent');
  const run = data => context.handleWorkspacePaste({ ...paste(data), preventDefault() {} });
  run();
  state.currentView = { kind: 'folder', id: 'other' };
  complete(false);
  await Promise.resolve();
  run({ files: [{ path: '/fixture/finder.png' }] });
  assert.deepEqual(calls, [
    ['paste', marker, 'parent'],
    ['import', 'clipboard', 'parent', undefined, undefined],
    ['import', 'paste-files', 'other', '/fixture/finder.png', '']
  ]);
  for (const kind of ['all', 'trash', 'smart', 'tags', 'recent', 'random', 'unfiled', 'untagged']) {
    state.currentView = { kind };
    run();
  }
  bridge.platform = 'web';
  state.currentView = { kind: 'root' };
  run({ types: ['text/plain', 'text/html'] });
  run({ isTrusted: false });
  editable = true;
  run();
  assert.equal(calls.length, 3);
  editable = false;
  run();
  assert.deepEqual(calls.at(-1), ['paste', marker, null]);
  complete(true);
});

test('a failed paste preserves the only undo slot and its original deadline', async () => {
  const scope = { libraryPath: '/fixture.library', snapshot: { revision: 1 } };
  const state = { connected: true, library: { path: scope.libraryPath }, folderShortcuts: scope };
  const toastElement = {
    classList: { add() {}, toggle() {}, remove() {}, contains: () => true },
    append(link) { this.link = link; }
  };
  const document = {
    querySelector: () => null,
    createElement: () => ({ addEventListener(_type, callback) { this.click = callback; } })
  };
  const calls = [];
  let clock = 1000;
  let editable = false;
  let conflict = false;
  const bridge = {
    async pasteFolderShortcutClipboard() {
      if (conflict) throw new Error('请重新复制快捷方式');
      return { affected: [{ id: 'sc_one', parentId: null, modifiedRevision: 2 },
        { id: 'sc_two', parentId: null, modifiedRevision: 2 }] };
    },
    async removeFolderShortcuts(payload) {
      calls.push(structuredClone(payload));
      return { ok: true };
    }
  };
  const context = vm.createContext({
    state, document, window: { eagleMV: bridge }, $: () => toastElement, Date: { now: () => clock },
    setTimeout() {}, clearTimeout() {}, acceptFolderShortcuts() {},
    isEditableElement: () => editable, blockingSurfaceOpen: () => false
  });
  vm.runInContext('let undoSlot = null; const UNDO_GRACE_MS = 5000;', context);
  loadRendererFunctions(context, 'toast', 'runUndo', 'folderShortcutScopeCurrent', 'pasteFolderShortcut', 'undoFolderShortcutPaste');
  const apply = () => context.pasteFolderShortcut(marker, null, scope);
  await apply();
  const firstLink = toastElement.link;
  clock = 9000;
  conflict = true;
  await apply();
  assert.equal(toastElement.textContent, '请重新复制快捷方式');
  editable = true;
  assert.equal(context.runUndo(), false);
  editable = false;
  firstLink.click();
  assert.equal(context.runUndo(), false);
  await Promise.resolve();
  assert.deepEqual(calls, [{ libraryPath: scope.libraryPath, expectedRecords: [
    { id: 'sc_one', parentId: null, modifiedRevision: 2 }, { id: 'sc_two', parentId: null, modifiedRevision: 2 }
  ] }]);
  conflict = false;
  await apply();
  conflict = true;
  clock = 17999;
  await apply();
  clock = 18001;
  assert.equal(context.runUndo(), false);
});
