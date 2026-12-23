'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const shortcuts = require('../src/folder-shortcuts');
const quickSwitch = require('../src/quick-switch');

const renderer = fs.readFileSync(require.resolve('../src/renderer.js'), 'utf8');
const styles = fs.readFileSync(require.resolve('../src/styles.css'), 'utf8');
const libraryPath = '/fixture.library';
const folders = [{ id: 'parent', name: 'Parent' }, { id: 'target', name: 'Target', children: [{ id: 'child', name: 'Child' }] }];
const record = (id, parentId, targetFolderId) => ({
  id, parentId, targetFolderId, beforeFolderId: null, createdRevision: 1, modifiedRevision: 1
});
const mount = record('sc_mount', 'parent', 'target');
const mounted = shortcuts.buildModel(folders, [mount]).viewForInstanceKey('shortcut:sc_mount');

function rendererContext(globals, ...names) {
  const context = vm.createContext({ structuredClone, ...globals });
  for (const name of names) {
    const source = renderer.match(new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?^}\\n', 'm'))[0];
    vm.runInContext(source, context);
  }
  return context;
}

function pickerFixture(extraFolders = []) {
  const elements = new Map();
  const document = {};
  const element = id => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        value: '', closest: () => null,
        addEventListener(type, listener) { listeners[type] = listener; },
        fire(type, init) { listeners[type]?.({ target: this, preventDefault() {}, ...init }); },
        focus() { document.activeElement = this; },
        showModal() {}, close() {}
      });
    }
    return elements.get(id);
  };
  const rows = element('#folderShortcutPickerRows');
  rows.children = [];
  rows.contains = node => rows.children.includes(node);
  rows.querySelector = selector => {
    const id = selector.match(/^\[data-shortcut-choice="([^"]*)"\]/)?.[1];
    return rows.children.find(row => (id === undefined || row.dataset.shortcutChoice === id)
      && (!selector.includes(':not') || row.dataset.shortcutChoice)
      && (!selector.includes('aria-disabled="false"') || row.getAttribute('aria-disabled') === 'false')) || null;
  };
  Object.defineProperty(rows, 'innerHTML', { set(markup) {
    rows.children = [...markup.matchAll(/data-shortcut-choice="([^"]*)" aria-pressed="([^"]+)" aria-disabled="([^"]+)"/g)]
      .map(([, id, pressed, disabled]) => {
        const attributes = { 'aria-pressed': pressed, 'aria-disabled': disabled };
        const row = {
          dataset: { shortcutChoice: id }, closest: () => row, isConnected: true,
          getAttribute: name => attributes[name], setAttribute: (name, value) => { attributes[name] = String(value); },
          hasAttribute: name => name === 'data-shortcut-choice',
          focus() { document.activeElement = row; },
          click() { rows.fire('click', { target: row }); }
        };
        return row;
      });
  } });
  const dialog = element('#folderShortcutPicker');
  const search = element('#folderShortcutPickerSearch');
  const state = { library: { path: libraryPath,
    folders: [folders[0], { id: 'originals', name: 'Originals', children: [folders[1]] }, ...extraFolders] },
    folderShortcuts: { libraryPath, snapshot: { shortcuts: [] } } };
  const filterSizes = [];
  const submitted = [];
  const context = rendererContext({
    state, document, $: element, escapeHTML: String, CSS: { escape: String }, paneRoot: () => null,
    submitFolderShortcutPicker: () => submitted.push(state.folderShortcutPicker.selected),
    window: { EagleMVFolderShortcuts: shortcuts, EagleMVQuickSwitch: {
      filter(entries, ...args) { filterSizes.push(entries.length); return quickSwitch.filter(entries, ...args); }
    } }
  }, 'folderShortcutModel', 'shortcutEndpointLabel', 'pickerChoice', 'renderFolderShortcutPicker',
  'bindFolderShortcutPicker', 'openFolderShortcutPicker', 'closeFolderShortcutPicker');
  context.bindFolderShortcutPicker();
  const open = () => context.openFolderShortcutPicker(true, 'target', {});
  open();
  const choice = id => rows.querySelector('[data-shortcut-choice="' + id + '"]');
  return { context, open, state, search, choice, filterSizes, submitted,
    input(value, init) { search.value = value; search.fire('input', init); },
    enter(target = search) { dialog.fire('keydown', { key: 'Enter', target }); } };
}

test('picker Enter prefers a matched folder and only chooses root for a matching or empty search', () => {
  const picker = pickerFixture();
  picker.input('  Parent  ');
  assert.ok(picker.choice(''), 'root stays visible');
  picker.enter();
  picker.input('not-a-match');
  assert.ok(picker.choice(''));
  picker.enter();
  picker.input('根目录');
  picker.enter();
  picker.input('');
  picker.enter();
  picker.input('not-a-match');
  picker.enter(picker.choice(''));
  picker.input('child');
  picker.enter(picker.choice('child'));
  assert.deepEqual(picker.submitted, ['parent', null, null, null], 'disabled focused rows cannot submit');
});

test('picker retains matching rows and defers a 6,400-folder search during IME composition', () => {
  const picker = pickerFixture(Array.from({ length: 6400 }, (_, i) => ({ id: 'extra-' + i, name: 'Extra ' + i })));
  picker.input('Parent');
  const parent = picker.choice('parent');
  const root = picker.choice('');
  const before = picker.filterSizes.length;
  root.click();
  parent.click();
  assert.equal(picker.choice('parent'), parent);
  assert.equal(picker.choice(''), root);
  assert.equal(parent.getAttribute('aria-pressed'), 'true');
  assert.equal(root.getAttribute('aria-pressed'), 'false');
  picker.state.folderShortcutPicker.message = 'Status changed';
  picker.context.renderFolderShortcutPicker();
  assert.equal(picker.choice('parent'), parent);
  for (const busy of [true, false]) {
    picker.state.folderShortcutPicker.busy = busy;
    picker.context.renderFolderShortcutPicker();
    assert.equal(picker.choice('parent').getAttribute('aria-disabled'), String(busy));
  }
  assert.equal(picker.filterSizes.length, before);
  picker.search.fire('compositionstart');
  picker.input('Extra', { isComposing: true });
  picker.input('Extra 6399');
  assert.equal(picker.filterSizes.length, before);
  picker.enter();
  assert.deepEqual(picker.submitted, []);
  picker.search.fire('compositionend');
  assert.equal(picker.filterSizes.length, before + 2);
  assert.ok(picker.choice('extra-6399'));
  picker.input('Extra 6399');
  assert.equal(picker.filterSizes.length, before + 2, 'the final input does not repeat the filter');
  picker.search.fire('compositionstart');
  picker.context.closeFolderShortcutPicker();
  picker.open();
  picker.input('Parent');
  assert.ok(picker.choice('parent'), 'a new picker accepts input after a canceled composition');
});

test('shortcut models are reused until the folder, shortcut or library identity changes', () => {
  let builds = 0;
  const state = { library: { path: libraryPath, folders },
    folderShortcuts: { libraryPath, snapshot: { shortcuts: [mount] } } };
  const { folderShortcutModel } = rendererContext({ state, window: { EagleMVFolderShortcuts: {
    buildModel(...args) { builds += 1; return shortcuts.buildModel(...args); }
  } } }, 'folderShortcutModel');
  const model = folderShortcutModel();
  assert.equal(folderShortcutModel(), model);
  state.folderShortcuts.snapshot = { shortcuts: [] };
  assert.equal(folderShortcutModel().status.has(mount.id), false);
  state.folderShortcuts.snapshot.shortcuts = [mount];
  assert.equal(folderShortcutModel().status.get(mount.id).ok, true);
  state.library.folders = [...folders];
  assert.notEqual(folderShortcutModel(), model);
  state.library.path = '/another.library';
  assert.equal(folderShortcutModel().status.has(mount.id), false);
  state.library.path = '/third.library';
  folderShortcutModel();
  assert.equal(builds, 6);
  assert.doesNotMatch(renderer, /state\.folderShortcuts\.model = null/);
});

test('toggling a stale mounted row redraws the tree and leaves that DOM node untouched', () => {
  let renders = 0;
  const model = shortcuts.buildModel(folders);
  const row = { dataset: { folderInstanceKey: 'shortcut:sc_mount', targetFolderId: 'target',
    shortcutTrail: JSON.stringify(mounted.shortcutTrail) },
    get parentElement() { assert.fail('a fallback ancestor must never be reconciled into the clicked row'); } };
  const { toggleFolder } = rendererContext({
    state: { expandedFolders: new Set() }, folderShortcutModel: () => model,
    sidebarFilterKeyword: () => '', renderFolderTree: () => { renders += 1; }
  }, 'toggleFolder', 'descriptorFromTarget');
  toggleFolder(row);
  assert.equal(renders, 1);
});

test('shortcut updates invalidate stats before refreshing the inspector without an item selection', () => {
  const scope = { libraryPath, hubInstance: 'hub', snapshot: { libraryPath, hubInstance: 'hub', revision: 1, shortcuts: [mount] } };
  const pane = { id: 'pane', selected: new Set(), currentView: { kind: 'folder', id: 'parent' } };
  const state = { library: { path: libraryPath, folders }, folderShortcuts: scope, panes: [pane] };
  const categoryStatsCache = new Map([['old', { count: 2 }]]);
  const events = [];
  let redirected = false;
  const context = rendererContext({
    state, categoryStatsRevision: 3, categoryStatsCache, window: { EagleMVFolderShortcuts: shortcuts },
    reconcileShortcutViews: () => redirected, renderFolderTree: () => events.push('tree'),
    shortcutIdForCard: () => null, folderCardInstanceKey: () => null, folderSearchActive: () => false,
    withActivePane: (_id, fn) => fn(), activePane: () => pane, renderResultCount() {},
    renderGrid: () => events.push('grid'), refreshPanesForFolderTree: () => events.push('panes'),
    renderInspector: () => events.push(['inspector', context.categoryStatsRevision, categoryStatsCache.size]),
    renderFolderShortcutPicker() {}
  }, 'acceptFolderShortcuts', 'folderShortcutModel');
  const payload = { ...scope.snapshot, revision: 2, shortcuts: [] };
  context.acceptFolderShortcuts(payload);
  assert.deepEqual(events, ['tree', 'grid', 'panes', ['inspector', 4, 0]]);
  pane.selected.add('item');
  context.acceptFolderShortcuts({ ...payload, revision: 3, shortcuts: [mount] });
  assert.equal(context.categoryStatsRevision, 5);
  assert.deepEqual(events.slice(4), ['tree', 'grid', 'panes']);
  pane.selected.clear();
  redirected = true;
  categoryStatsCache.set('old', { count: 3 });
  context.acceptFolderShortcuts({ ...scope.snapshot, revision: 4 });
  assert.deepEqual(events.slice(7), ['tree', 'panes', ['inspector', 6, 0]]);
});

test('cross-pane and new-window actions preserve the mounted location and reject a stale reveal', async () => {
  const source = { id: 'left', currentView: structuredClone(mounted), query: {}, items: [] };
  const target = { id: 'right', selected: new Set(), refreshToken: 0 };
  const state = { activePaneId: source.id, currentView: source.currentView, connected: true, operationTracker: new Map(),
    library: { path: libraryPath, folders } };
  let model = shortcuts.buildModel(folders, [mount]);
  let opened;
  const toasts = [];
  const context = rendererContext({
    state, $: () => ({ dataset: { layout: 'vertical2' } }), paneById: id => id === 'left' ? source : target,
    shortcutRecord: id => id === mount.id ? mount : null, createQuery: () => ({}), cloneQuery: structuredClone,
    findFolder: (_folders, id) => model.canonical.get(id)?.folder, folderShortcutModel: () => model,
    activatePane: id => { state.activePaneId = id; return true; },
    navigate: (view, { query }) => { Object.assign(target, { currentView: view, query }); return true; },
    descriptorKey: JSON.stringify, refresh: async () => { target.refreshToken += 1; },
    saveSessionState() {}, requestAnimationFrame() {}, toast: message => toasts.push(message),
    hasCapability: () => true, window: { eagleMV: { newWindow: data => { opened = data; } } }
  }, 'capturePaneReveal', 'revealInPane', 'openSelectionInNewWindow');
  const trail = JSON.stringify(mounted.shortcutTrail);
  for (const kind of ['folder', 'sidebar', 'folder-shortcut']) {
    const contextData = context.capturePaneReveal({ kind, paneId: source.id, folderId: 'wrong', shortcutId: mount.id,
      focusOrigin: { dataset: { shortcutTrail: trail, targetFolderId: 'target' } } });
    assert.deepEqual(structuredClone(contextData.view), mounted);
    assert.equal(await context.revealInPane(contextData, target.id), true);
    assert.deepEqual(structuredClone(target.currentView), mounted);
  }
  assert.equal(context.capturePaneReveal({ kind: 'folder-shortcut', paneId: source.id, shortcutId: mount.id }).view.id, 'target');
  assert.doesNotThrow(() => context.capturePaneReveal({ kind: 'folder', paneId: source.id, folderId: 'target',
    focusOrigin: { dataset: { shortcutTrail: '{' } } }));
  const saved = context.capturePaneReveal({ kind: 'workspace', paneId: source.id });
  context.openSelectionInNewWindow(['item']);
  source.currentView.shortcutTrail[1].id = 'changed';
  assert.deepEqual(saved.view, mounted);
  assert.deepEqual(opened.view, mounted);
  model = shortcuts.buildModel(folders);
  assert.equal(await context.revealInPane(saved, target.id), false);
  assert.deepEqual(toasts, ['目标文件夹不可用或已加密']);
});

test('shortcut menu paste rechecks the destination before and after reading the clipboard', async () => {
  const scope = { libraryPath };
  const calls = [];
  const state = { library: { path: libraryPath }, folderShortcuts: scope, connected: true };
  let model = shortcuts.buildModel([{ id: 'parent', children: [folders[1]] }], [mount]);
  assert.equal(model.status.get(mount.id).kind, 'conflict');
  let finishRead;
  const context = rendererContext({
    state, folderShortcutModel: () => model,
    window: { eagleMV: { readFolderShortcutClipboard: () => {
      calls.push('read');
      return new Promise(resolve => { finishRead = resolve; });
    } } },
    toast: (...args) => calls.push(structuredClone(args)),
    blockingSurfaceOpen: () => assert.fail('stale destination reached the paste path')
  }, 'contextMenuAriaLabel', 'pasteFolderShortcutFromMenu', 'folderShortcutScopeCurrent');
  const data = { shortcutId: mount.id, folderShortcutScope: scope };
  const warning = ['此快捷方式已失效或移除', 4000, { preserveUndo: true }];
  assert.equal(context.contextMenuAriaLabel('folder-shortcut'), '文件夹快捷方式操作菜单');
  await context.pasteFolderShortcutFromMenu('target', data);
  assert.deepEqual(calls, [warning]);
  model = shortcuts.buildModel(folders, [mount]);
  const pending = context.pasteFolderShortcutFromMenu('target', data);
  model = shortcuts.buildModel(folders);
  finishRead(null);
  await pending;
  assert.deepEqual(calls, [warning, 'read', warning]);
});

test('new-document creation cannot write through a stale shortcut trail', async () => {
  const pane = { currentView: mounted };
  const toasts = [];
  const model = shortcuts.buildModel(folders);
  const context = rendererContext({
    state: { connected: true, library: { path: libraryPath }, operationTracker: new Map() },
    newFileTypes: { txt: { label: 'TXT' } }, paneById: () => pane, descriptorKey: JSON.stringify,
    folderShortcutModel: () => model, toast: message => toasts.push(message),
    beginForegroundOperation: () => assert.fail('stale trail started a write')
  }, 'createNewDocument');
  assert.equal(await context.createNewDocument('txt', { folderId: 'target' }), false);
  assert.deepEqual(toasts, ['新建位置已失效，请重新选择']);
});

test('desktop shortcut status is inline and touch status uses two lines', () => {
  const rule = selector => styles.slice(styles.indexOf('\n' + selector + ' {')).split('}')[0];
  const label = rule('.folder-shortcut-label');
  const status = rule('.folder-shortcut-status');
  assert.match(label, /flex-direction: row/);
  assert.match(label, /align-items: baseline/);
  assert.match(label, /gap: 6px/);
  assert.match(label, /line-height: normal/);
  assert.match(rule('.folder-tree .folder-row .folder-shortcut-label .folder-name'), /text-overflow: ellipsis/);
  assert.match(status, /max-width: 55%/);
  assert.match(status, /white-space: nowrap/);
  assert.match(rule(':where(.touch-ui) .folder-shortcut-label'), /flex-direction: column/);
  assert.match(rule(':where(.touch-ui) .folder-shortcut-status'), /max-width: none/);
});

test('tree markup and reconciliation seed the ancestor guard for canonical and mounted branches', () => {
  const model = shortcuts.buildModel(folders, [mount]);
  const repeated = { key: 'repeat', view: { kind: 'folder', id: 'parent' } };
  const context = rendererContext({
    state: { expandedFolders: new Set() }, folderShortcutModel: () => model,
    orderedTreeEntries: () => [repeated], folderTreeHasChildren: () => false,
    folderTreeRowHTML: () => assert.fail('ancestor rendered as a child')
  }, 'folderTreeAncestors', 'folderTreeNodesHTML', 'folderTreeNodeHTML', 'reconcileFolderTreeLevel', 'reconcileFolderTreeNode');
  for (const [id, trail] of [['parent'], [mounted.id, mounted.shortcutTrail]]) {
    assert.deepEqual(structuredClone(context.folderTreeNodesHTML(id, trail)), { html: '', rows: 0 });
    assert.equal(context.reconcileFolderTreeLevel({ firstElementChild: null }, null, id, trail), 0);
  }
});

test('/ caps expansion of a diamond graph, skips ancestors and retains independent branches', () => {
  const pairs = Array.from({ length: 15 }, (_, i) => ['left' + i, 'right' + i]);
  const roots = pairs.flat().map(id => ({ id }));
  const records = pairs.slice(0, -1).flatMap((pair, i) => pair.flatMap(parent =>
    pairs[i + 1].map(target => record('sc_' + parent + '_' + target, parent, target))));
  const model = shortcuts.buildModel(roots, records);
  assert.equal([...model.status.values()].every(status => status.ok), true);
  const entries = model.entries;
  let traversals = 0;
  model.entries = (id, trail) => {
    assert.ok(++traversals <= 20001, 'diamond traversal exceeded the expansion budget');
    const children = entries(id, trail);
    if (id !== 'left0') return children;
    // Simulate a corrupt projection pointing back to its own ancestor.
    return [{ key: 'repeated', folder: roots[0], view: { kind: 'folder', id } }, ...children];
  };
  const state = { library: { folders: roots }, currentView: { kind: 'all' }, expandedFolders: new Set() };
  let located = false;
  const context = rendererContext({
    state, folderShortcutModel: () => model, folderInstanceKey: id => 'folder:' + id,
    sidebarFilterKeyword: () => '', folderTreeHasChildren: folder => Boolean(folder.children?.length || model.children(folder.id).length),
    renderFolderTree() {}, revealViewPath() {}, revealActiveTreeRow: () => { located = true; }, toast() {}
  }, 'locateCurrentFolder');
  context.locateCurrentFolder();
  assert.ok(located);
  assert.ok(state.expandedFolders.size <= 20000);
  assert.equal(state.expandedFolders.has('repeated'), false);
  assert.ok(state.expandedFolders.has('shortcut:sc_left0_left1/shortcut:sc_left1_left2'));
  assert.ok(state.expandedFolders.has('shortcut:sc_left0_right1/shortcut:sc_right1_left2'));
});

test('/ ignores an invalid trail when choosing its expand or collapse reference', () => {
  const roots = [{ id: 'first', children: [{ id: 'first-child' }] }, { id: 'ancestor', children: folders }];
  const validModel = shortcuts.buildModel(roots, [mount]);
  const view = validModel.viewForInstanceKey('shortcut:sc_mount/folder:child');
  const model = shortcuts.buildModel(roots);
  const state = { library: { folders: roots }, currentView: view, expandedFolders: new Set(['folder:ancestor']) };
  let located = false;
  const context = rendererContext({
    state, folderShortcutModel: () => model, folderInstanceKey: id => 'folder:' + id,
    sidebarFilterKeyword: () => '', folderTreeHasChildren: folder => Boolean(folder.children?.length || model.children(folder.id).length),
    renderFolderTree() {}, revealActiveTreeRow: () => { located = true; }, toast() {},
    $: () => ({ scrollTop: 0 })
  }, 'locateCurrentFolder');
  context.locateCurrentFolder();
  assert.ok(located);
  assert.ok(state.expandedFolders.has('folder:first'));
});
