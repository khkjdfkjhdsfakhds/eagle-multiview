'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');

function loadFunctions(context, names) {
  for (const name of names) {
    const definition = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}\\n`, 'm'))[0];
    vm.runInContext(definition, context);
  }
}

function keyboardFixture() {
  const calls = [];
  const state = { connected: true, activePaneId: 'pane-1', currentView: { kind: 'root' } };
  const document = { activeElement: null };
  const context = vm.createContext({
    state, document,
    viewFolderSelection: () => state.currentView.selectedFolderIds,
    removeFolderShortcuts: id => calls.push(['shortcut', id]),
    removeFolderById: id => calls.push(['Eagle folder', id]),
    shortcutRecord: id => id === 'sc_short' ? { id, targetFolderId: 'real' } : null,
    toast: message => calls.push(['notice', message]),
    window: { eagleMV: { removeFolder: () => assert.fail('Eagle removeFolder called for mixed selection') } },
    findFolder: (_tree, id) => id === 'real' ? { id } : null
  });
  loadFunctions(context, ['shortcutIdForCard', 'realFolderIdForCard', 'selectionHasShortcuts', 'shortcutForRemoval',
    'requestFolderRemovalShortcut', 'removeFoldersById']);
  return { context, state, document, calls };
}

test('delete on a shortcut card or focused shortcut only removes the local record', () => {
  const { context, state, document, calls } = keyboardFixture();
  state.selectedFolderCard = 'shortcut:sc_1/shortcut:sc_2';
  assert.equal(context.requestFolderRemovalShortcut(), true);
  state.selectedFolderCard = 'folder:real';
  document.activeElement = { closest: selector => selector.includes('data-shortcut-id')
    ? { dataset: { shortcutId: 'sc_broken', targetFolderId: 'real' } } : null };
  assert.equal(context.requestFolderRemovalShortcut(), true);
  document.activeElement = null;
  assert.equal(context.requestFolderRemovalShortcut(), true);
  state.selectedFolderCard = 'real';
  assert.equal(context.requestFolderRemovalShortcut(), true);
  assert.deepEqual(calls, [['shortcut', 'sc_2'], ['shortcut', 'sc_broken'], ['Eagle folder', 'real'], ['Eagle folder', 'real']]);
});

test('bulk removal refuses mixed input and a mixed sidebar selection before looking up real folders', async () => {
  const { context, state, calls } = keyboardFixture();
  assert.equal(await context.removeFoldersById(['real', 'shortcut:sc_short']), false);
  assert.equal(await context.removeFoldersById(['real', 'sc_short']), false);
  state.currentView = { kind: 'folder', id: 'real', selectedFolderIds: ['real'],
    selectedFolderInstances: ['folder:real', 'shortcut:sc_short'] };
  assert.equal(await context.removeFoldersById(['real']), false);
  assert.deepEqual(calls.map(([type]) => type), ['notice', 'notice', 'notice']);
});

test('the macOS trash accelerator gives shortcut focus priority and respects text editing', () => {
  const { context, state, document, calls } = keyboardFixture();
  let editable = false;
  Object.assign(context, {
    $: () => ({ classList: { contains: () => true } }),
    selectedActionIds: () => ['asset'],
    addToFolderOpen: () => false,
    isEditableElement: () => editable,
    setTrash: ids => calls.push(['Eagle assets', ids])
  });
  state.selected = new Set(['asset']);
  document.activeElement = { closest: selector => selector.includes('data-shortcut-id')
    ? { dataset: { shortcutId: 'sc_focused' } } : null };
  loadFunctions(context, ['runMenuCommand']);
  context.runMenuCommand({ command: 'trash' });
  editable = true;
  context.runMenuCommand({ command: 'trash' });
  editable = false;
  document.activeElement = null;
  context.runMenuCommand({ command: 'trash' });
  assert.deepEqual(calls, [['shortcut', 'sc_focused'], ['Eagle assets', ['asset']]]);
});

test('a broken grid card and tree row can only be selected as shortcuts', () => {
  const { buildModel } = require('../src/folder-shortcuts');
  const record = { id: 'sc_broken', targetFolderId: 'missing', parentId: null, beforeFolderId: null,
    createdRevision: 1, modifiedRevision: 1 };
  const model = buildModel([], [record]);
  const context = vm.createContext({
    folderShortcutModel: () => model,
    escapeHTML: value => String(value),
    state: { folderTreeRows: new Map(), selectedFolderCard: 'shortcut:sc_broken' },
    eagleIcon: () => '',
    folderTreeToggle: () => ''
  });
  loadFunctions(context, ['folderCardInstanceKey', 'folderShortcutRowHTML', 'folderShortcutCardMarkup', 'shortcutAttributes',
    'folderShortcutBadge', 'shortcutPresentation', 'folderTrailAttribute', 'folderDropTargetId']);
  const [entry] = model.shortcutEntries(null);
  for (const html of [context.folderShortcutCardMarkup(entry), context.folderShortcutRowHTML(entry, false, false)]) {
    assert.match(html, /data-shortcut-id="sc_broken"/);
    assert.match(html, /data-folder-instance-key="shortcut:sc_broken"/);
    assert.match(html, /data-target-folder-id="missing"/);
    assert.match(html, /folder-shortcut-unavailable/);
    assert.match(html, /原文件夹已失效/);
    assert.doesNotMatch(html, /data-folder-node-id=|data-shortcut-trail=|\bdisabled\b/);
  }
  assert.equal(context.folderDropTargetId({ dataset: { shortcutId: record.id, targetFolderId: record.targetFolderId } }), null);
});
