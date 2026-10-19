'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { folderIndex, indexedFolder, indexedFolderPath, indexedParentId } = require('../src/folder-index');
const { findFolder, findFolderPath, overlayFolder } = require('../src/folder-navigation');
const { findFolderInTree } = require('../src/pane-state');
const sortMemory = require('../src/sort-memory');

// The recursive walks the index replaces: first match in depth-first pre-order.
function walkFind(nodes, id) {
  for (const folder of nodes || []) {
    if (folder.id === id) return folder;
    const child = walkFind(folder.children, id);
    if (child) return child;
  }
  return null;
}
function walkPath(nodes, id, trail = []) {
  for (const folder of nodes || []) {
    const next = [...trail, folder];
    if (folder.id === id) return next;
    const child = walkPath(folder.children, id, next);
    if (child.length) return child;
  }
  return [];
}

function buildTree() {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  let next = 0;
  const make = depth => Array.from({ length: depth > 5 ? 0 : 1 + Math.floor(random() * 4) }, () => {
    const id = `F${next++}`;
    return { id, name: id, children: make(depth + 1) };
  });
  const tree = make(0);
  // A repeated id: the walk returns the first one in pre-order.
  tree.at(-1).children.push({ id: 'F1', name: 'duplicate', children: [] });
  return tree;
}

test('indexed lookups match the recursive walks for every folder, duplicates and misses', () => {
  const tree = buildTree();
  const ids = [];
  const collect = nodes => nodes.forEach(folder => { ids.push(folder.id); collect(folder.children); });
  collect(tree);
  assert.ok(ids.length > 50);
  for (const id of [...ids, 'missing', '', undefined]) {
    assert.equal(indexedFolder(tree, id), walkFind(tree, id), String(id));
    assert.deepEqual(indexedFolderPath(tree, id), walkPath(tree, id), String(id));
    assert.equal(findFolder(tree, id), walkFind(tree, id));
    assert.deepEqual(findFolderPath(tree, id), walkPath(tree, id));
    assert.deepEqual(sortMemory.findFolderPath(tree, id), id ? walkPath(tree, id) : []);
    assert.equal(findFolderInTree(tree, id), id ? walkFind(tree, id) : null);
  }
  assert.equal(indexedFolder(tree, 'F1').name, 'F1');
  const path = walkPath(tree, ids.at(-2));
  assert.equal(indexedParentId(tree, ids.at(-2)), path.length > 1 ? path.at(-2).id : null);
  assert.equal(indexedParentId(tree, tree[0].id), null);
  assert.equal(indexedParentId(tree, 'missing'), undefined);
});

test('one index per tree array; a replaced tree gets its own', () => {
  const tree = buildTree();
  assert.equal(folderIndex(tree), folderIndex(tree));
  const renamed = overlayFolder(tree, 'F3', { name: 'renamed' });
  assert.notEqual(renamed, tree);
  assert.equal(findFolder(renamed, 'F3').name, 'renamed');
  assert.equal(findFolder(tree, 'F3').name, 'F3');
  assert.equal(folderIndex(null), null);
  assert.equal(findFolderInTree(null, 'F3'), null);
});

test('tolerates holes and non-array children like the walks did', () => {
  const tree = [null, { id: 'a', children: 'bad' }, { id: 'b', children: [{ id: 'c' }] }];
  assert.equal(findFolderInTree(tree, 'c').id, 'c');
  assert.equal(findFolderInTree(tree, 'a').id, 'a');
  assert.deepEqual(indexedFolderPath(tree, 'c').map(folder => folder.id), ['b', 'c']);
});

test('the renderer loads the folder index before every module that uses it', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
  const position = name => html.indexOf(`<script src="${name}"></script>`);
  assert.ok(position('folder-index.js') > 0);
  for (const name of ['folder-navigation.js', 'pane-state.js', 'sort-memory.js', 'renderer.js']) {
    assert.ok(position('folder-index.js') < position(name), name);
  }
});
