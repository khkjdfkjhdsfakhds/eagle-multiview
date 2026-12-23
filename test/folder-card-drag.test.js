'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { FolderShortcutStore } = require('../lib/folder-shortcut-store');
const { createFolderShortcutRPC } = require('../lib/folder-shortcut-rpc');
const { buildModel } = require('../src/folder-shortcuts');
const drag = require('../src/drag-drop');
const touch = require('../src/touch-drag');

test('planMoveMany & moveCandidates validate batch shortcut moves atomically', () => {
  const folders = [
    { id: 'p1', name: 'P1', children: [] },
    { id: 'p2', name: 'P2', children: [{ id: 'p2sub', name: 'P2Sub', children: [] }] },
    { id: 'srcHolder', name: 'Holder', children: [{ id: 'srcA', name: 'SrcA', children: [] }] },
    { id: 'srcB', name: 'SrcB', children: [] },
    { id: 'srcC', name: 'SrcC', children: [{ id: 'srcCchild', name: 'CChild', children: [] }] }
  ];
  const shortcuts = [
    { id: 'sc_a', targetFolderId: 'srcA', parentId: 'p1', beforeFolderId: null, createdRevision: 1, modifiedRevision: 1 },
    { id: 'sc_b', targetFolderId: 'srcB', parentId: 'p1', beforeFolderId: null, createdRevision: 2, modifiedRevision: 2 },
    { id: 'sc_dupA', targetFolderId: 'srcA', parentId: null, beforeFolderId: null, createdRevision: 3, modifiedRevision: 3 },
    { id: 'sc_c', targetFolderId: 'srcC', parentId: 'p2', beforeFolderId: null, createdRevision: 4, modifiedRevision: 4 }
  ];
  const model = buildModel(folders, shortcuts);

  // Batch append to empty or populated p2
  const movePlan = model.planMoveMany({
    shortcutIds: ['sc_a', 'sc_b'],
    parentId: 'p2',
    placement: { position: 'before', anchor: { type: 'shortcut', id: 'sc_c' }, siblingOrder: ['folder:p2sub', 'shortcut:sc_c'] }
  });
  assert.equal(movePlan.noop, false);
  assert.equal(movePlan.beforeFolderId, null);
  assert.equal(movePlan.beforeShortcutId, 'sc_c');

  // Reordering in same place is noop
  const noopPlan = model.planMoveMany({
    shortcutIds: ['sc_a', 'sc_b'],
    parentId: 'p1',
    placement: { position: 'append' }
  });
  assert.equal(noopPlan.noop, true);

  // Duplicate target in the same drag batch rejects
  assert.equal(Boolean(model.moveCandidates(['sc_a', 'sc_dupA'], 'p2').ok), false);
  assert.throws(() => model.planMoveMany({
    shortcutIds: ['sc_a', 'sc_dupA'],
    parentId: 'p2',
    placement: { position: 'append' }
  }), /同一原文件夹/);

  // Anchoring on one of the moving shortcuts itself rejects
  assert.throws(() => model.planMoveMany({
    shortcutIds: ['sc_a', 'sc_b'],
    parentId: 'p1',
    placement: { position: 'before', anchor: { type: 'shortcut', id: 'sc_b' }, siblingOrder: ['shortcut:sc_a', 'shortcut:sc_b'] }
  }));

  // Cycle check through a moving shortcut rejects
  assert.equal(Boolean(model.moveCandidates(['sc_a', 'sc_c'], 'srcCchild').ok), false);

  // Valid same-parent reorder must NOT falsely trip cycle via inactive downstream shortcut
  const cycleTree = [
    { id: 'P', name: 'P', children: [{ id: 'pAnchor', name: 'PAnchor', children: [] }] },
    { id: 'X', name: 'X', children: [{ id: 'Z', name: 'Z', children: [] }] },
    { id: 'Y', name: 'Y', children: [] }
  ];
  const cycleShortcuts = [
    { id: 'sc_x', targetFolderId: 'X', parentId: 'P', beforeFolderId: null, createdRevision: 1, modifiedRevision: 1 },
    { id: 'sc_y', targetFolderId: 'Y', parentId: 'P', beforeFolderId: null, createdRevision: 2, modifiedRevision: 2 },
    { id: 'sc_z', targetFolderId: 'P', parentId: 'Z', beforeFolderId: null, createdRevision: 3, modifiedRevision: 3 }
  ];
  const cycleModel = buildModel(cycleTree, cycleShortcuts);
  assert.equal(cycleModel.status.get('sc_z').kind, 'conflict');
  assert.equal(cycleModel.moveCandidates(['sc_x', 'sc_y'], 'P').ok, true);
  assert.equal(cycleModel.planMoveMany({
    shortcutIds: ['sc_x', 'sc_y'],
    parentId: 'P',
    placement: { position: 'before', anchor: { type: 'folder', id: 'pAnchor' }, siblingOrder: ['folder:pAnchor', 'shortcut:sc_x', 'shortcut:sc_y'] }
  }).beforeFolderId, 'pAnchor');
});

test('FolderShortcutStore and RPC execute atomic multi-shortcut move and reject conflicts', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'eaglemv-sc-batchmove-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const libraryPath = path.join(dir, 'Lib.library');
  const store = new FolderShortcutStore(path.join(dir, 'state', 'folder-shortcuts.json'));
  const folders = [
    { id: 'p1', name: 'P1', children: [] },
    { id: 'p2', name: 'P2', children: [{ id: 'p2sub', name: 'P2Sub', children: [] }] },
    { id: 'srcA', name: 'A', children: [] },
    { id: 'srcB', name: 'B', children: [] },
    { id: 'srcC', name: 'C', children: [] }
  ];
  const broadcasts = [];
  const hub = {
    instanceId: 'hub-1',
    libraryEpoch: 1,
    snapshotEpoch: 1,
    snapshotCommitRevision: 1,
    folderTreeDirty: false,
    checkFolderShortcutLibrary() {},
    readFolderShortcutLibrary: async () => {},
    snapshotIsCurrent: () => true,
    folderTreeForShortcuts: async () => folders
  };
  const rpc = createFolderShortcutRPC({
    hub,
    store,
    broadcast: (channel, payload) => broadcasts.push({ channel, payload })
  });

  const c1 = await rpc.create({ sender: { id: 1 } }, { libraryPath, revision: 0, parentId: 'p1', targetFolderIds: ['srcA', 'srcB'] });
  const c2 = await rpc.create({ sender: { id: 1 } }, { libraryPath, revision: c1.revision, parentId: 'p2', targetFolderIds: ['srcC'] });
  const [scA, scB] = c1.shortcuts.filter(s => s.parentId === 'p1').map(s => s.id);
  const scC = c2.shortcuts.find(s => s.parentId === 'p2').id;
  broadcasts.length = 0;

  const moved = await rpc.move({ sender: { id: 2 } }, {
    libraryPath,
    revision: c2.revision,
    shortcutId: scA,
    shortcutIds: [scA, scB],
    baseParentId: 'p1',
    baseParentIds: ['p1', 'p1'],
    parentId: 'p2',
    placement: { position: 'before', anchor: { type: 'shortcut', id: scC }, siblingOrder: ['folder:p2sub', `shortcut:${scC}`] }
  });
  assert.equal(moved.ok, true);
  assert.equal(moved.revision, c2.revision + 1);
  assert.equal(moved.affected.length, 2);
  assert.deepEqual(broadcasts.length, 1);
  const p2Records = moved.shortcuts.filter(s => s.parentId === 'p2').map(s => s.id);
  assert.deepEqual(p2Records, [scA, scB, scC]);

  // Conflict if baseParentIds are stale
  const conflict = await rpc.move({ sender: { id: 2 } }, {
    libraryPath,
    revision: moved.revision,
    shortcutId: scA,
    shortcutIds: [scA, scB],
    baseParentId: 'p1',
    baseParentIds: ['p1', 'p1'],
    parentId: null,
    placement: { position: 'append' }
  });
  assert.equal(conflict.conflict, true);
});

test('drag-drop, manual-order-ui, and feature-ui coordinate multi-folder and multi-shortcut drags', async () => {
  const multiShortcut = {
    shortcutId: 'sc_1',
    shortcutIds: ['sc_1', 'sc_2'],
    libraryPath: '/fixture.library',
    revision: 3,
    baseParentId: 'p1',
    baseParentIds: ['p1', 'p2']
  };
  const transfer = touch.createTransfer();
  drag.writeShortcutDrag(transfer, multiShortcut);
  assert.deepEqual(drag.readShortcutDrag(transfer), multiShortcut);

  // Coordinated multi-drag capture order + external drag + batch shortcut drag
  const calls = [];
  const notices = [];
  const docListeners = new Map();
  const multiDoc = {
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };
  const win2 = { EagleMVDragDrop: drag };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/manual-order-ui.js'), 'utf8'), {
    window: win2, document: multiDoc, setTimeout: fn => fn()
  });
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/feature-ui.js'), 'utf8'), {
    window: win2, document: multiDoc, setTimeout: fn => fn()
  });
  let currentGridSelection = ['f1', 'f2'];
  const folders = [
    { id: 'box', name: 'Box', children: [
      { id: 'f1', name: 'F1', children: [{ id: 'f1c', name: 'F1Child', children: [] }] }
    ] },
    { id: 'f2', name: 'F2', children: [] },
    { id: 'dest', name: 'Dest', children: [] }
  ];
  const feature = win2.createSelectedFeatureUI({
    api: {
      moveFolder: async req => { calls.push(['moveFolder', req]); return { ok: true }; },
      moveFolders: async req => { calls.push(['moveFolders', req]); return { ok: true }; },
      moveFolderShortcut: async () => ({ ok: true })
    },
    context: () => ({
      connected: true,
      libraryPath: '/fixture.library',
      folders,
      gridFolderSelection: () => currentGridSelection,
      gridMixedFolderSelection: () => false,
      folderDropTargetId: n => n.dataset.folderNodeId,
      shortcutDragSource: () => multiShortcut,
      shortcutDragMixed: () => false,
      shortcutDragReason: () => '',
      moveShortcut: (src, tgt) => calls.push(['moveShortcut', src.shortcutIds, tgt.parentId])
    }),
    refresh() {}, canStart: () => true, notify: m => notices.push(m)
  });
  win2.EagleMVManualOrder.attach({
    context: node => ({
      kind: 'folders',
      id: node.dataset.folderNodeId,
      parentId: null,
      scope: 'root',
      libraryPath: '/fixture.library',
      enabled: !currentGridSelection.includes('f1c'),
      ready: true,
      knownIds: ['f1', 'f2', 'dest'],
      revision: 0,
      sourceView: 'root'
    }),
    begin: () => currentGridSelection.includes('f1c') ? [] : currentGridSelection,
    submit: () => {},
    notify: m => notices.push(m),
    onFolderDragStart: payload => feature.setExternalFolderDrag?.(payload)
  });
  feature.attachFolderDrag();

  const dispatch = (type, event) => {
    let stopped = false;
    const ev = {
      ...event,
      preventDefault() { ev.defaultPrevented = true; },
      stopImmediatePropagation() { stopped = true; }
    };
    for (const fn of docListeners.get(type) || []) {
      fn(ev);
      if (stopped) break;
    }
    return ev;
  };
  const makeNode = (dataset, isCard = true) => ({
    dataset,
    marks: new Map(),
    matches: sel => sel.split(',').some(part => {
      const s = part.trim();
      if (s === '.folder-row' || s.startsWith('.folder-row[')) return !isCard && Boolean(dataset.folderNodeId);
      if (s === '.folder-card' || s.startsWith('.folder-card[')) return isCard;
      return s.includes('data-folder-node-id') && Boolean(dataset.folderNodeId);
    }),
    closest(sel) {
      if (sel.includes('.folder-row')) return isCard ? null : this;
      if (sel.includes('[data-shortcut-id]') && !dataset.shortcutId) return null;
      if (sel.includes('[data-folder-node-id]') && !dataset.folderNodeId) return null;
      if (sel.includes('.folder-card') && !isCard) return null;
      return this;
    },
    contains: () => false,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    setAttribute: () => {}, removeAttribute: () => {}
  });

  // Start multi-real-folder drag via manual-order-ui; drop onto center of dest
  const t1 = touch.createTransfer();
  const f1Node = makeNode({ folderNodeId: 'f1', folderInstanceKey: 'folder:f1' }, true);
  const f2Self = makeNode({ folderNodeId: 'f2', folderInstanceKey: 'folder:f2' }, true);
  const destNode = makeNode({ folderNodeId: 'dest', folderInstanceKey: 'folder:dest' }, true);
  const destChildNode = makeNode({ folderNodeId: 'destChild', folderInstanceKey: 'folder:destChild' }, true);
  folders.find(f => f.id === 'dest').children.push({ id: 'destChild', name: 'DestChild', children: [] });
  dispatch('dragstart', { target: f1Node, dataTransfer: t1, clientX: 50, clientY: 50 });
  const parsed = JSON.parse(t1.getData(drag.FOLDER_TYPE));
  assert.deepEqual(parsed.ids, ['f1', 'f2']);

  // Option-drag with 2 real folders on sibling edge must not allow reorder or copy
  const callsBeforeAlt = calls.length;
  dispatch('dragover', { target: f2Self, dataTransfer: t1, altKey: true, clientX: 10, clientY: 50 });
  assert.equal(t1.dropEffect, 'none');
  dispatch('drop', { target: f2Self, dataTransfer: t1, altKey: true, clientX: 10, clientY: 50 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.length, callsBeforeAlt);

  // Re-arm t1 for center drop test
  dispatch('dragstart', { target: f1Node, dataTransfer: t1, clientX: 50, clientY: 50 });

  // Hovering f2 center must be disallowed because f2 is part of active drag batch
  dispatch('dragover', { target: f2Self, dataTransfer: t1, clientX: 50, clientY: 50 });
  assert.equal(t1.dropEffect, 'none');

  // Hovering dest center is allowed and drop calls moveFolders
  dispatch('dragover', { target: destNode, dataTransfer: t1, clientX: 50, clientY: 50 });
  assert.equal(t1.dropEffect, 'move');
  dispatch('drop', { target: destNode, dataTransfer: t1, clientX: 50, clientY: 50 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.some(([op, req]) => op === 'moveFolders' && req.ids.join(',') === 'f1,f2' && req.parentId === 'dest'), true);

  // Dropping batch on outer 25% edge of cross-parent card places as sibling of that parent, never inside the card
  const tEdge = touch.createTransfer();
  dispatch('dragstart', { target: f1Node, dataTransfer: tEdge, clientX: 50, clientY: 50 });
  dispatch('dragover', { target: destChildNode, dataTransfer: tEdge, clientX: 10, clientY: 50 });
  assert.equal(tEdge.dropEffect, 'move');
  dispatch('drop', { target: destChildNode, dataTransfer: tEdge, clientX: 10, clientY: 50 });
  await new Promise(r => setTimeout(r, 10));
  const edgeMove = calls.filter(([op]) => op === 'moveFolders').at(-1)?.[1];
  assert.equal(edgeMove?.parentId, 'dest');
  assert.equal(edgeMove?.anchorId, 'destChild');
  assert.equal(edgeMove?.position, 'before');

  // Batch shortcut drag dispatches once with full shortcutIds array
  const t2 = touch.createTransfer();
  const sc1Node = makeNode({ shortcutId: 'sc_1', folderInstanceKey: 'shortcut:sc_1' }, true);
  dispatch('dragstart', { target: sc1Node, dataTransfer: t2, clientX: 50, clientY: 50 });
  dispatch('drop', { target: destNode, dataTransfer: t2, clientX: 50, clientY: 50 });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.some(([op, ids, pid]) => op === 'moveShortcut' && ids.join(',') === 'sc_1,sc_2' && pid === 'dest'), true);

  // Ancestor + descendant selected in search results: dragging descendant promotes outer ancestor
  currentGridSelection = ['f1', 'f1c'];
  const t3 = touch.createTransfer();
  const f1cNode = makeNode({ folderNodeId: 'f1c', folderInstanceKey: 'folder:f1c' }, true);
  dispatch('dragstart', { target: f1cNode, dataTransfer: t3, clientX: 50, clientY: 50 });
  const promoted = JSON.parse(t3.getData(drag.FOLDER_TYPE));
  assert.equal(promoted.id, 'f1');
  assert.equal(promoted.ids, undefined);
  assert.equal(promoted.baseParentId, 'box');
  dispatch('dragend', { target: f1cNode, dataTransfer: t3 });
});
