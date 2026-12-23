'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  selectFolderCards,
  classifyFolderSelection,
  pruneFolderCardSelection
} = require('../src/pane-state');

const isLockedBy = locked => key => locked.has(key);

test('plain, Cmd toggle, and Shift range selection on folder cards match file multi-select semantics', () => {
  const ordered = ['folder:a', 'folder:b', 'folder:locked', 'folder:c', 'shortcut:sc_1', 'folder:d'];
  const isLocked = isLockedBy(new Set(['folder:locked']));

  // Plain click selects one and sets anchor
  let res = selectFolderCards(ordered, [], null, 'folder:b', { isLocked });
  assert.deepEqual([...res.selected], ['folder:b']);
  assert.equal(res.anchor, 'folder:b');
  assert.equal(res.rejected, null);

  // Cmd-click adds non-contiguous item and updates anchor
  res = selectFolderCards(ordered, res.selected, res.anchor, 'shortcut:sc_1', { additive: true, isLocked });
  assert.deepEqual([...res.selected], ['folder:b', 'shortcut:sc_1']);
  assert.equal(res.anchor, 'shortcut:sc_1');

  // Shift-click from anchor (sc_1) back to folder:a skips locked and keeps existing selections
  res = selectFolderCards(ordered, res.selected, res.anchor, 'folder:a', { range: true, isLocked });
  assert.deepEqual([...res.selected].sort(), ['folder:a', 'folder:b', 'folder:c', 'shortcut:sc_1'].sort());
  assert.equal(res.anchor, 'shortcut:sc_1');

  // Shift-click on an already selected card removes it (matches selectItem)
  res = selectFolderCards(ordered, res.selected, res.anchor, 'folder:b', { range: true, isLocked });
  assert.deepEqual([...res.selected].sort(), ['folder:a', 'folder:c', 'shortcut:sc_1'].sort());

  // Cmd-click on selected card removes it, even down to empty
  res = selectFolderCards(ordered, ['folder:a'], 'folder:a', 'folder:a', { additive: true, isLocked });
  assert.deepEqual([...res.selected], []);
  assert.equal(res.anchor, null);
});

test('locked folder cards can be single-selected but refuse Cmd/Shift multi-select cleanly', () => {
  const ordered = ['folder:a', 'folder:locked', 'folder:b'];
  const isLocked = isLockedBy(new Set(['folder:locked']));

  // Single click on locked card is allowed
  let res = selectFolderCards(ordered, [], null, 'folder:locked', { isLocked });
  assert.deepEqual([...res.selected], ['folder:locked']);
  assert.equal(res.rejected, null);

  // Adding another card onto an already-selected locked card is refused without losing selection
  res = selectFolderCards(ordered, res.selected, res.anchor, 'folder:b', { additive: true, isLocked });
  assert.equal(res.rejected, 'locked');
  assert.equal(res.changed, false);
  assert.deepEqual([...res.selected], ['folder:locked']);

  // Starting on unlocked then Cmd/Shift-clicking locked is refused
  res = selectFolderCards(ordered, ['folder:a'], 'folder:a', 'folder:locked', { additive: true, isLocked });
  assert.equal(res.rejected, 'locked');
  assert.deepEqual([...res.selected], ['folder:a']);

  res = selectFolderCards(ordered, ['folder:a'], 'folder:a', 'folder:locked', { range: true, isLocked });
  assert.equal(res.rejected, 'locked');
  assert.deepEqual([...res.selected], ['folder:a']);
});

test('classifyFolderSelection distinguishes empty, real, shortcut, and mixed selections', () => {
  const helpers = {
    shortcutIdOf: key => (key.split('/').at(-1)?.startsWith('shortcut:') ? key.split('/').at(-1).slice(9) : null),
    realFolderIdOf: key => {
      const seg = key.split('/').at(-1);
      if (!seg || seg.startsWith('shortcut:')) return null;
      return seg.startsWith('folder:') ? seg.slice(7) : seg;
    }
  };

  assert.equal(classifyFolderSelection([], helpers).kind, 'empty');

  const real = classifyFolderSelection(['folder:a', 'shortcut:sc_1/folder:b'], helpers);
  assert.equal(real.kind, 'real');
  assert.deepEqual(real.realIds, ['a', 'b']);
  assert.deepEqual(real.shortcutIds, []);

  const shortcuts = classifyFolderSelection(['shortcut:sc_1', 'shortcut:sc_2/shortcut:sc_3'], helpers);
  assert.equal(shortcuts.kind, 'shortcut');
  assert.deepEqual(shortcuts.shortcutIds, ['sc_1', 'sc_3']);
  assert.deepEqual(shortcuts.realIds, []);

  const mixed = classifyFolderSelection(['folder:a', 'shortcut:sc_1'], helpers);
  assert.equal(mixed.kind, 'mixed');
  assert.deepEqual(mixed.realIds, ['a']);
  assert.deepEqual(mixed.shortcutIds, ['sc_1']);
});

test('pruneFolderCardSelection drops disappeared cards while preserving surviving ones', () => {
  const pruned = pruneFolderCardSelection(
    ['folder:a', 'folder:gone', 'shortcut:sc_1'],
    'folder:gone',
    new Set(['folder:a', 'shortcut:sc_1', 'folder:c'])
  );
  assert.deepEqual([...pruned.selected], ['folder:a', 'shortcut:sc_1']);
  assert.equal(pruned.anchor, 'folder:a');
  assert.equal(pruned.changed, true);
});

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildModel, folderInstanceKey } = require('../src/folder-shortcuts');
const rendererSource = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');

function extractRendererFn(name) {
  const match = rendererSource.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}\\n`, 'm'));
  assert.ok(match, `expected renderer function ${name}`);
  return match[0];
}

test('pickerEvaluator validates multiple source folders together against every candidate parent', () => {
  const folders = [
    { id: 'rootA', name: 'Root A', children: [{ id: 'childA1', name: 'Child A1', children: [] }] },
    { id: 'rootB', name: 'Root B', children: [] },
    { id: 'dest', name: 'Dest', children: [{ id: 'destChild', name: 'Dest Child', children: [] }] },
    { id: 'dupDest', name: 'Dup Dest', children: [] },
    { id: 'locked', name: 'Locked', password: 'pw', children: [] }
  ];
  const shortcuts = [
    { id: 'sc_1', targetFolderId: 'childA1', parentId: 'dupDest', beforeFolderId: null, createdRevision: 1, modifiedRevision: 1 }
  ];
  const model = buildModel(folders, shortcuts);
  const evaluate = model.pickerEvaluator(['childA1', 'rootB'], true);

  assert.equal(Boolean(evaluate('dest').ok), true, 'common valid destination passes');
  assert.equal(Boolean(evaluate('rootA').ok), false, 'direct parent of one source rejects');
  assert.equal(Boolean(evaluate(null).ok), false, 'root rejected when one source already lives at root');
  assert.equal(Boolean(evaluate('rootB').ok), false, 'self of any source rejects');
  assert.equal(Boolean(evaluate('dupDest').ok), false, 'duplicate shortcut target at destination rejects');
  assert.equal(Boolean(evaluate('locked').ok), false, 'locked destination rejects');
});

test('multi-folder menu, removal, copy, and rename classify real, shortcut, and mixed selections safely', async () => {
  const folders = [
    { id: 'a', name: 'A', iconColor: 'red', children: [] },
    { id: 'b', name: 'B', iconColor: 'red', children: [] },
    { id: 'missingParent', name: 'P', children: [] }
  ];
  const shortcuts = [
    { id: 'sc_a', targetFolderId: 'a', parentId: 'missingParent', beforeFolderId: null, createdRevision: 1, modifiedRevision: 1 },
    { id: 'sc_b', targetFolderId: 'b', parentId: 'missingParent', beforeFolderId: null, createdRevision: 2, modifiedRevision: 2 },
    { id: 'sc_broken', targetFolderId: 'gone', parentId: null, beforeFolderId: null, createdRevision: 3, modifiedRevision: 3 }
  ];
  const model = buildModel(folders, shortcuts);
  const calls = [];
  const state = {
    connected: true,
    activePaneId: 'pane-1',
    library: { path: '/lib', folders },
    currentView: { kind: 'root' },
    selected: new Set(),
    selectedFolderCards: new Set(['a', 'b']),
    get selectedFolderCard() { return this.selectedFolderCards.size === 1 ? [...this.selectedFolderCards][0] : null; },
    set selectedFolderCard(v) { this.selectedFolderCards.clear(); if (v) this.selectedFolderCards.add(v); }
  };
  const context = vm.createContext({
    state,
    document: { activeElement: null },
    window: {
      eagleMV: {
        getFolderShortcuts: () => {},
        copyFolderShortcutClipboard: () => {},
        moveFolder: () => {},
        removeFolder: () => {},
        updateFolderProperties: () => {}
      }
    },
    activePane: () => state,
    folderInstanceKey,
    folderShortcutModel: () => model,
    shortcutRecord: id => shortcuts.find(s => s.id === id) || null,
    isFolderCardLocked: () => false,
    findFolder: (tree, id) => tree.find(f => f.id === id) || null,
    classifyFolderSelection,
    folderMenuColors: ['red', 'blue'],
    eagleColorLabels: { red: '红', blue: '蓝' },
    eagleNamedFolderColors: { red: '#e00', blue: '#00e' },
    escapeHTML: s => String(s),
    uiIcon: () => '',
    keyboardPlatform: { shortcutText: s => s },
    removeFolderShortcuts: ids => { calls.push(['remove-shortcuts', ids]); return true; },
    removeFoldersById: (ids, opts) => { calls.push(['remove-folders', ids, opts]); return true; },
    removeFolderById: (id, opts) => { calls.push(['remove-folder', id, opts]); return true; },
    openFolderBatchRename: ids => { calls.push(['batch-rename', ids]); return true; },
    renameFolderById: id => { calls.push(['rename', id]); return true; },
    renameItem: () => {},
    openItemBatchRename: () => {},
    renameInTagManager: () => {},
    viewFolderSelection: () => state.currentView.selectedFolderIds || null,
    selectedSidebarShortcutSources: () => state.currentView.selectedFolderInstances || [],
    copyFolderShortcutSources: keys => calls.push(['copy-shortcuts', keys]),
    toast: msg => calls.push(['toast', msg])
  });

  for (const name of [
    'folderCardInstanceKey', 'normalizeFolderCardSelection', 'shortcutIdForCard', 'realFolderIdForCard',
    'selectionHasShortcuts', 'selectedFolderCardKeys', 'contextMenuRow', 'multipleFoldersMenuMarkup',
    'multiFolderSelectionMenuMarkup', 'shortcutForRemoval', 'requestFolderRemovalShortcut',
    'copySelectedFolderShortcut', 'renameSelection'
  ]) {
    vm.runInContext(extractRendererFn(name), context);
  }

  // Pure real grid multi-select menu includes create-shortcut, copy, move, batch rename, colors, delete (selectNext: false)
  const realHtml = context.multiFolderSelectionMenuMarkup(['folder:a', 'folder:b'], { selectNext: false });
  assert.match(realHtml, /创建快捷方式到/);
  assert.match(realHtml, /重命名 2 个项目/);
  assert.match(realHtml, /"selectNext":false/);

  // Pure shortcut multi-select (including broken) offers batch removal without Eagle deletion
  const brokenHtml = context.multiFolderSelectionMenuMarkup(['shortcut:sc_a', 'shortcut:sc_broken']);
  assert.match(brokenHtml, /移除 2 个快捷方式/);
  assert.doesNotMatch(brokenHtml, /复制文件夹快捷方式/);

  // Mixed menu blocks rename/delete/move
  const mixedHtml = context.multiFolderSelectionMenuMarkup(['folder:a', 'shortcut:sc_a']);
  assert.match(mixedHtml, /请分别选择真实文件夹或快捷方式/);
  assert.doesNotMatch(mixedHtml, /remove-folder-nodes/);

  // Actions on pure real grid multi-select
  assert.equal(context.requestFolderRemovalShortcut(), true);
  await context.renameSelection();
  context.document.activeElement = { matches: () => true, closest: () => null };
  context.copySelectedFolderShortcut();

  // Duplicate real targets across canonical and projected trail collapse cleanly to single rename
  const dupRealHtml = context.multiFolderSelectionMenuMarkup(['folder:a', 'shortcut:sc_b/folder:a']);
  assert.match(dupRealHtml, /"action":"rename-folder"|"rename-folder"/);
  assert.doesNotMatch(dupRealHtml, /重命名 1 个项目/);
  state.selectedFolderCards = new Set(['folder:a', 'shortcut:sc_b/folder:a']);
  await context.renameSelection();

  // Actions on pure shortcut grid multi-select
  state.selectedFolderCards = new Set(['shortcut:sc_a', 'shortcut:sc_b']);
  assert.equal(context.requestFolderRemovalShortcut(), true);
  assert.equal(await context.renameSelection(), false);

  // Actions on mixed grid selection refuse deletion and rename safely
  state.selectedFolderCards = new Set(['folder:a', 'shortcut:sc_a']);
  assert.equal(context.requestFolderRemovalShortcut(), true);
  assert.equal(await context.renameSelection(), false);

  // Sidebar multi-select Cmd+R batch rename
  state.selectedFolderCards.clear();
  state.currentView = { kind: 'folder', id: 'a', selectedFolderIds: ['a', 'b'] };
  await context.renameSelection();

  // Sidebar multi-shortcut and mixed selections block Cmd+R even when focus is on body or real row,
  // while sidebar multi-shortcut Cmd+Backspace removes shortcuts even when focus leaves #folderTree.
  state.currentView = {
    kind: 'folder',
    id: 'a',
    selectedFolderIds: ['a', 'b'],
    selectedFolderInstances: ['folder:a', 'shortcut:sc_a']
  };
  context.document.activeElement = { dataset: { folderId: 'a' }, closest: sel => sel === '[data-folder-id]' ? { dataset: { folderId: 'a' } } : null };
  assert.equal(await context.renameSelection(), false);

  state.currentView = {
    kind: 'folder',
    id: 'a',
    selectedFolderIds: ['a', 'b'],
    selectedFolderInstances: ['shortcut:sc_a', 'shortcut:sc_b']
  };
  context.document.activeElement = null;
  assert.equal(await context.renameSelection(), false);
  assert.deepEqual(JSON.parse(JSON.stringify(context.shortcutForRemoval())), ['sc_a', 'sc_b']);

  // Mixed active real folder + sidebar broken shortcut refuses removal as mixed rather than removing broken alone
  state.currentView = { kind: 'folder', id: 'a' };
  state.sidebarBrokenFolderKeys = ['shortcut:sc_broken'];
  state.sidebarOnlyBrokenSelection = false;
  assert.equal(context.shortcutForRemoval(), null);
  assert.equal(context.requestFolderRemovalShortcut(), true);

  // Pure broken sidebar shortcut selection removes cleanly without Eagle calls even outside #folderTree
  state.sidebarOnlyBrokenSelection = true;
  assert.equal(context.shortcutForRemoval(), 'sc_broken');
  assert.equal(context.requestFolderRemovalShortcut(), true);

  // Grid asset selection overrides sidebar multi-shortcut view when focus is outside #folderTree
  state.sidebarOnlyBrokenSelection = false;
  state.sidebarBrokenFolderKeys = [];
  state.currentView = {
    kind: 'folder',
    id: 'a',
    selectedFolderIds: ['a', 'b'],
    selectedFolderInstances: ['shortcut:sc_a', 'shortcut:sc_b']
  };
  state.selected = new Set(['asset-1']);
  context.document.activeElement = { matches: () => false, closest: () => null };
  assert.equal(context.shortcutForRemoval(), null);

  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['remove-folders', ['a', 'b'], { paneId: 'pane-1', selectNext: false }],
    ['batch-rename', ['a', 'b']],
    ['copy-shortcuts', ['folder:a', 'folder:b']],
    ['rename', 'a'],
    ['remove-shortcuts', ['sc_a', 'sc_b']],
    ['toast', '选中内容包含快捷方式。请分别选择文件夹，或单独移除快捷方式。'],
    ['batch-rename', ['a', 'b']],
    ['toast', '选中内容包含快捷方式。请分别选择文件夹，或单独移除快捷方式。'],
    ['remove-shortcuts', 'sc_broken']
  ]);
});

test('open menu removal uses expectedRecords snapshot and partial delete keeps surviving folders', async () => {
  const sent = [];
  const notices = [];
  const tree = [{ id: 'a', name: 'A', children: [] }, { id: 'b', name: 'B', children: [] }];
  const paneA = {
    id: 'pane-1',
    currentView: { kind: 'folder', id: 'root' },
    selectedFolderCards: new Set(['a', 'b']),
    folderCardAnchor: 'a'
  };
  const paneB = {
    id: 'pane-2',
    currentView: { kind: 'folder', id: 'b' },
    selectedFolderCards: new Set(),
    folderCardAnchor: null
  };
  const navigated = [];
  const scope = {
    libraryPath: '/lib.library',
    snapshot: {
      revision: 5,
      shortcuts: [
        { id: 'sc_a', modifiedRevision: 4, parentId: 'root' },
        { id: 'sc_b', modifiedRevision: 4, parentId: 'root' }
      ]
    }
  };
  const state = {
    connected: true,
    library: { path: '/lib.library', folders: tree },
    panes: [paneA, paneB],
    activePaneId: 'pane-1',
    selected: new Set(),
    folderShortcuts: scope,
    folderRemovalRedirects: new Map()
  };
  const context = vm.createContext({
    state,
    document: { activeElement: null },
    window: {
      eagleMV: {
        removeFolderShortcuts: async payload => {
          sent.push(payload);
          return { conflict: true, revision: 6, shortcuts: [{ id: 'sc_b', modifiedRevision: 4, parentId: 'root' }] };
        },
        removeFolder: async ({ id }) => (id === 'a' ? { ok: true } : { conflict: true })
      }
    },
    acceptFolderShortcuts: () => {},
    readFolderShortcuts: async () => {},
    toast: msg => notices.push(msg),
    shortcutRecord: id => scope.snapshot.shortcuts.find(r => r.id === id) || null,
    selectionHasShortcuts: keys => Array.isArray(keys) && keys.some(k => String(k).includes('shortcut:')),
    findFolder: (folders, id) => folders.find(f => f.id === id) || null,
    subtreeFolderIds: folder => new Set([folder.id]),
    findFolderPath: (folders, id) => folders.filter(f => f.id === id),
    viewFolderSelection: view => (view || state.currentView).selectedFolderIds || null,
    confirmDiscardChanges: () => true,
    chooseFolderRemoval: async () => ({ isDeleteImages: false }),
    confirm: () => true,
    beginForegroundOperation: () => 'tok',
    endForegroundOperation: () => {},
    setSyncStatus: () => {},
    realFolderIdForCard: k => (k.startsWith('folder:') ? k.slice(7) : k),
    withActivePane: (paneId, fn) => fn(paneId),
    navigate: view => { navigated.push(view); return true; },
    renderInspector: () => {},
    renderGrid: () => {},
    setTimeout: () => {}
  });
  for (const name of ['removeFolderShortcuts', 'removeFoldersById']) {
    vm.runInContext(extractRendererFn(name), context);
  }

  // Open menu removal keeps expectedSnapshot records instead of adopting drifted live snapshot
  const menuSnapshot = {
    revision: 4,
    shortcuts: [
      { id: 'sc_gone', modifiedRevision: 2, parentId: 'root' },
      { id: 'sc_b', modifiedRevision: 4, parentId: 'root' }
    ]
  };
  assert.equal(await context.removeFolderShortcuts(['sc_gone', 'sc_b'], { expectedSnapshot: menuSnapshot }), false);
  assert.equal(sent[0].expectedRecords.length, 2);
  assert.match(notices.at(-1), /请重试/);

  // Partial folder delete prunes confirmed A and leaves failed B selected and unredirected
  assert.equal(await context.removeFoldersById(['a', 'b']), true);
  assert.deepEqual([...paneA.selectedFolderCards], ['b']);
  assert.equal(state.folderRemovalRedirects.has('b'), false);
  assert.equal(state.folderRemovalRedirects.has('a'), true);
  assert.equal(navigated.length, 0);
});
