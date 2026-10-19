'use strict';

// One id → folder index per folder-tree array, built on first lookup and kept
// for as long as that array lives. Folder trees are replaced, never edited in
// place (overlayFolder and every snapshot build new arrays), so a cached index
// stays exact for its array. Lookups keep the depth-first semantics of the
// recursive walks they replace: the first folder in pre-order wins.
(function exposeFolderIndex(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVFolderIndex = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const indexes = new WeakMap();

  function buildIndex(nodes) {
    const byId = new Map();
    const stack = [];
    for (let index = nodes.length - 1; index >= 0; index -= 1) stack.push({ folder: nodes[index], parent: null });
    while (stack.length) {
      const entry = stack.pop();
      const folder = entry.folder;
      if (!folder || typeof folder !== 'object') continue;
      if (!byId.has(folder.id)) byId.set(folder.id, entry);
      const children = folder.children;
      if (!Array.isArray(children)) continue;
      for (let index = children.length - 1; index >= 0; index -= 1) stack.push({ folder: children[index], parent: entry });
    }
    return byId;
  }

  function folderIndex(nodes) {
    if (!Array.isArray(nodes)) return null;
    let byId = indexes.get(nodes);
    if (!byId) {
      byId = buildIndex(nodes);
      indexes.set(nodes, byId);
    }
    return byId;
  }

  function folderEntry(nodes, id) {
    return folderIndex(nodes)?.get(id) || null;
  }

  function indexedFolder(nodes, id) {
    return folderEntry(nodes, id)?.folder || null;
  }

  // Root → target, like the recursive findFolderPath walks; [] when missing.
  function indexedFolderPath(nodes, id) {
    const path = [];
    for (let entry = folderEntry(nodes, id); entry; entry = entry.parent) path.push(entry.folder);
    return path.reverse();
  }

  function indexedParentId(nodes, id) {
    const entry = folderEntry(nodes, id);
    if (!entry) return undefined;
    return entry.parent ? entry.parent.folder.id : null;
  }

  return { folderIndex, indexedFolder, indexedFolderPath, indexedParentId };
});
