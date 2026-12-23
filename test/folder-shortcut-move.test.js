'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const drag = require('../src/drag-drop');
const touch = require('../src/touch-drag');
const { buildModel } = require('../src/folder-shortcuts');

const payload = { shortcutId: 'sc_shared', libraryPath: '/fixture.library', revision: 4, baseParentId: 'mount' };

test('synthetic touch transfer carries only the shortcut identity and cannot route it to a folder or item handler', () => {
  const transfer = touch.createTransfer();
  drag.writeShortcutDrag(transfer, payload);
  assert.deepEqual(transfer.types, [drag.SHORTCUT_TYPE]);
  assert.equal(transfer.effectAllowed, 'move');
  assert.equal(drag.folderDragKind(transfer), 'shortcut');
  assert.deepEqual(drag.readShortcutDrag(transfer), payload);
  transfer.setData(drag.FOLDER_TYPE, JSON.stringify({ id: 'real' }));
  transfer.setData(drag.ITEM_TYPE, JSON.stringify(['asset']));
  transfer.setData('Files', '');
  assert.equal(drag.folderDragKind(transfer), 'shortcut');
  assert.equal(drag.classifyDrop(transfer, ['asset']), 'unsupported');
  assert.equal(drag.resolveDrop(transfer, { sessionIds: ['asset'] }).kind, 'unsupported');
  assert.equal(drag.readShortcutDrag({ getData: () => JSON.stringify(payload) }), null);
  transfer.setData(drag.SHORTCUT_TYPE, JSON.stringify({ ...payload, shortcutId: 'real' }));
  assert.equal(drag.readShortcutDrag(transfer), null);
});

test('only unambiguous real anchors are available at the edge of a virtual row', () => {
  const records = [
    { id: 'sc_first', targetFolderId: 'source', parentId: 'mount', beforeFolderId: 'second', createdRevision: 1, modifiedRevision: 1 },
    { id: 'sc_next', targetFolderId: 'other', parentId: 'mount', beforeFolderId: 'second', createdRevision: 2, modifiedRevision: 2 }
  ];
  const model = buildModel([{ id: 'mount', children: [{ id: 'first' }, { id: 'second' }] },
    { id: 'source' }, { id: 'other' }], records);
  const { realFolderEdge } = drag;
  const siblings = model.entries('mount');
  assert.deepEqual(realFolderEdge(siblings, 'shortcut:sc_first', 'before', ['moving']),
    { anchorId: 'second', position: 'before', targetSiblingIds: ['first', 'second'] });
  assert.equal(realFolderEdge(siblings, 'shortcut:sc_first', 'after', ['moving']), null);
  assert.equal(realFolderEdge(siblings, 'shortcut:sc_next', 'before', ['moving']), null);
  assert.equal(realFolderEdge(siblings, 'shortcut:sc_first', 'before', ['second']), null);
  assert.equal(realFolderEdge(siblings, 'shortcut:sc_first', 'before', [], id => id === 'second'), null);
});

test('native touch events cannot double-submit a synthesized folder or item drag', () => {
  assert.equal(touch.ignoreNativeDrag({ type: 'dragstart' }, 'touch', false), true);
  assert.equal(touch.ignoreNativeDrag({ type: 'drop' }, 'touch', true), true);
  assert.equal(touch.ignoreNativeDrag({ type: 'drop', sourceCapabilities: { firesTouchEvents: true } }, 'touch', false), true);
  assert.equal(touch.ignoreNativeDrag({ type: 'drop', touchDrag: true }, 'touch', true), false);
  assert.equal(touch.ignoreNativeDrag({ type: 'drop' }, 'mouse', false), false);
});

function featureDragWindow(libraryPath) {
  const handlers = new Map();
  const jobs = [];
  const calls = [];
  const warnings = [];
  const window = { EagleMVDragDrop: drag };
  const document = { addEventListener: (type, handler) => handlers.set(type, handler) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/feature-ui.js'), 'utf8'), {
    window, document, setTimeout: job => jobs.push(job)
  });
  const siblings = ['shortcut:sc_shared', 'shortcut:sc_end'];
  window.createSelectedFeatureUI({
    api: { moveFolderShortcut() {}, moveFolder: async request => { calls.push(request); return { ok: true }; } },
    context: () => ({
      connected: true, libraryPath, folders: [{ id: 'real' }, { id: 'target' }],
      shortcutDragSource: () => payload,
      shortcutDragReason: source => source && source.libraryPath !== libraryPath ? '跨资源库' : '',
      folderDropTargetId: () => 'target',
      shortcutSiblingDrop: (node, position, realSource) => realSource ? { reason: '没有明确的真实锚点' }
        : { parentId: 'mount', placement: { position, anchor: { type: 'shortcut', id: node.dataset.shortcutId }, siblingOrder: siblings } },
      moveShortcut: (source, target) => calls.push({ shortcutId: source.shortcutId, placement: target.placement })
    }),
    refresh() {}, canStart: () => true, notify: message => warnings.push(message)
  }).attachFolderDrag();
  return { calls, warnings, send(type, target, transfer, clientX = 10, altKey = false) {
    handlers.get(type)({ target, dataTransfer: transfer, clientX, altKey, preventDefault() {}, stopImmediatePropagation() {} });
  }, async flush() {
    for (const job of jobs.splice(0)) await job();
  } };
}

function dragNode(dataset) {
  const marks = new Map();
  return {
    dataset, marks, matches: () => false,
    closest(selector) { return selector.startsWith('[data-shortcut-id]') && !dataset.shortcutId ? null : this; },
    getBoundingClientRect: () => ({ left: 0, width: 100 }),
    setAttribute: (key, value) => marks.set(key, value), removeAttribute: key => marks.delete(key)
  };
}

test('a shortcut drag can cross windows, highlights its exact card, and dispatches one shortcut move', async () => {
  const origin = featureDragWindow(payload.libraryPath);
  const destination = featureDragWindow(payload.libraryPath);
  const foreign = featureDragWindow('/other.library');
  const source = dragNode({ shortcutId: 'sc_shared', folderInstanceKey: 'shortcut:sc_shared' });
  const first = dragNode({ shortcutId: 'sc_end', folderInstanceKey: 'shortcut:sc_path1/shortcut:sc_end' });
  const second = dragNode({ shortcutId: 'sc_end', folderInstanceKey: 'shortcut:sc_path2/shortcut:sc_end' });
  const transfer = touch.createTransfer();
  origin.send('dragstart', source, transfer);
  destination.send('dragover', first, transfer);
  assert.equal(first.marks.get('data-manual-drop'), 'horizontal-before');
  destination.send('dragover', second, transfer, 98, true);
  assert.equal(first.marks.size, 0);
  assert.equal(second.marks.get('data-manual-drop'), 'horizontal-after');
  assert.equal(transfer.dropEffect, 'move');
  foreign.send('drop', second, transfer);
  assert.deepEqual(foreign.warnings, ['跨资源库']);
  assert.deepEqual(foreign.calls, []);
  destination.send('drop', second, transfer, 98, true);
  await destination.flush();
  assert.equal(second.marks.size, 0);
  assert.deepEqual(destination.calls, [{ shortcutId: 'sc_shared',
    placement: { anchor: { type: 'shortcut', id: 'sc_end' }, position: 'after', siblingOrder: ['shortcut:sc_shared', 'shortcut:sc_end'] } }]);
});

test('real-folder dragging to a shortcut center dispatches the real target ID and still advertises Option copy', async () => {
  const host = featureDragWindow(payload.libraryPath);
  const source = dragNode({ folderNodeId: 'real', folderInstanceKey: 'folder:real' });
  const target = dragNode({ shortcutId: 'sc_end', folderInstanceKey: 'shortcut:sc_end' });
  const transfer = touch.createTransfer();
  host.send('dragstart', source, transfer);
  host.send('dragover', target, transfer, 50, true);
  assert.equal(transfer.dropEffect, 'copy');
  host.send('drop', target, transfer, 50);
  await host.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(host.calls)), [
    { id: 'real', baseParentId: null, libraryPath: payload.libraryPath, parentId: 'target' }
  ]);
  host.send('drop', target, transfer, 10);
  await host.flush();
  assert.equal(host.calls.length, 1);
  assert.equal(host.warnings.at(-1), '没有明确的真实锚点');
});

test('touch can dismiss a menu press, cancel an auto-scrolling drag, and complete the next drag once', () => {
  class Node extends EventTarget {
    isConnected = true;
    classList = { add() {}, remove() {}, toggle() {} };
    style = {};
    parentElement = null;
    scrollTop = 0;
    scrollHeight = 300;
    clientHeight = 100;
    getBoundingClientRect() { return { top: 0, bottom: 100 }; }
    contains(node) { return node === this; }
    querySelector() { return null; }
    append() {}
    remove() {}
  }
  class MouseEvent extends Event {
    constructor(type, options) {
      super(type, options);
      this.clientX = options.clientX;
      this.clientY = options.clientY;
    }
  }
  const tracker = new Node();
  const source = new Node();
  const destination = new Node();
  source.textContent = 'Shortcut';
  const calls = [];
  const timers = new Set();
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/touch-drag.js'), 'utf8'), {
    window, MouseEvent, document: { elementFromPoint: () => destination, createElement: () => new Node(), body: new Node() },
    getComputedStyle: () => ({ overflowY: 'auto' }),
    setInterval: run => { timers.add(run); return run; },
    clearInterval: run => timers.delete(run)
  });
  const engine = window.EagleMVTouchDrag.create();
  engine.track(tracker);
  source.addEventListener('dragstart', event => drag.writeShortcutDrag(event.dataTransfer, payload));
  destination.addEventListener('dragover', event => event.preventDefault());
  destination.addEventListener('drop', event => calls.push(drag.readShortcutDrag(event.dataTransfer)));
  const finger = (node, type, clientY) => {
    const event = new Event(type, { cancelable: true });
    const contact = { identifier: 1, clientX: 10, clientY };
    Object.defineProperties(event, { changedTouches: { value: [contact] },
      touches: { value: ['touchend', 'touchcancel'].includes(type) ? [] : [contact] } });
    // A real touchstart bubbles from the touched element to the tracker.
    if (type === 'touchstart') Object.defineProperty(event, 'target', { value: source });
    node.dispatchEvent(event);
  };
  const arm = () => { finger(tracker, 'touchstart', 40); engine.arm(source, { x: 10, y: 40 }); };
  arm();
  engine.lock();
  finger(source, 'touchmove', 95);
  finger(source, 'touchend', 95);
  assert.equal(engine.active, false);
  arm();
  finger(source, 'touchmove', 95);
  for (const tick of timers) tick();
  assert.ok(destination.scrollTop > 0);
  finger(source, 'touchcancel', 95);
  assert.deepEqual(calls, []);
  assert.equal(timers.size, 0);
  arm();
  finger(source, 'touchmove', 95);
  finger(source, 'touchend', 95);
  assert.deepEqual(calls, [payload]);
  assert.equal(engine.active, false);
  assert.equal(timers.size, 0);
});
