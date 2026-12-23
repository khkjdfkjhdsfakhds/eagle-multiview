'use strict';

(function exposeFolderNavigation(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVFolderNavigation = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const { indexedFolder, indexedFolderPath } = typeof module === 'object' && module.exports
    ? require('./folder-index.js')
    : window.EagleMVFolderIndex;

  function findFolder(nodes, id) {
    if (Array.isArray(nodes)) return indexedFolder(nodes, id);
    for (const folder of nodes || []) {
      if (folder.id === id) return folder;
      const child = findFolder(folder.children, id);
      if (child) return child;
    }
    return null;
  }

  function findFolderPath(nodes, id, trail = []) {
    if (Array.isArray(nodes) && !trail.length) return indexedFolderPath(nodes, id);
    for (const folder of nodes || []) {
      const next = [...trail, folder];
      if (folder.id === id) return next;
      const child = findFolderPath(folder.children, id, next);
      if (child.length) return child;
    }
    return [];
  }

  function normalizeView(nodes, view) {
    if (view.kind !== 'folder') return { ...view };
    if (view.shortcutTrail) return { ...view, shortcutTrail: view.shortcutTrail.map(({ type, id }) => ({ type, id })) };
    const folder = findFolder(nodes, view.id);
    const path = findFolderPath(nodes, view.id);
    return {
      ...view,
      parentId: folder?.parent || path.at(-2)?.id || view.parentId || null
    };
  }

  function parentView(nodes, currentView, shortcutModel) {
    if (currentView.kind !== 'folder') return null;
    if (currentView.shortcutTrail) {
      if (!shortcutModel) return null;
      const resolved = shortcutModel.resolveTrail(currentView);
      return resolved.valid ? resolved.entries.at(-2)?.view || { kind: 'root' } : resolved.view;
    }
    const folder = findFolder(nodes, currentView.id);
    const path = findFolderPath(nodes, currentView.id);
    const parentId = folder?.parent || path.at(-2)?.id || (!folder ? currentView.parentId : null);
    if (parentId) return normalizeView(nodes, { kind: 'folder', id: parentId });
    return folder && path.length === 1 ? { kind: 'root' } : null;
  }

  function recordViewNavigation(history, historyIndex, currentView, nextView) {
    let entries = [...(history || [])];
    let index = Number.isInteger(historyIndex) ? historyIndex : -1;
    if (index < 0) {
      entries = [structuredClone(currentView)];
      index = 0;
    } else {
      entries[index] = structuredClone(currentView);
    }
    entries = entries.slice(0, index + 1);
    entries.push(structuredClone(nextView));
    return { history: entries, historyIndex: entries.length - 1 };
  }

  // The source may be one folder or the whole scope a view draws from (a
  // folder plus its descendants while searching): moving leaves all of them.
  function folderMoveDelta(sourceFolderIds, targetFolderId) {
    const sources = (Array.isArray(sourceFolderIds) ? sourceFolderIds : [sourceFolderIds])
      .filter(Boolean).map(String);
    const target = targetFolderId ? String(targetFolderId) : '';
    return {
      add: target ? [target] : [],
      remove: [...new Set(sources)].filter(source => source !== target)
    };
  }

  // Removing from a scope is only an alternative to deleting when the item
  // stays filed somewhere outside it.
  function folderScopeRemovable(itemFolders, scopeFolderIds) {
    const scope = new Set((scopeFolderIds || []).map(String));
    const folders = (Array.isArray(itemFolders) ? itemFolders : []).map(String);
    return folders.some(id => scope.has(id)) && folders.some(id => !scope.has(id));
  }

  function flattenFolders(nodes, trail = []) {
    const results = [];
    for (const folder of nodes || []) {
      const path = [...trail, folder.name || '未命名文件夹'];
      results.push({ id: folder.id, name: folder.name || '未命名文件夹', path: path.join(' / '), depth: trail.length });
      results.push(...flattenFolders(folder.children, path));
    }
    return results;
  }

  function searchFolders(nodes, query = '', { excludeId = null, limit = 100 } = {}) {
    const pageSize = Math.max(1, Number(limit) || 100);
    const all = flattenFolders(nodes).filter(folder => folder.id !== excludeId);
    const keyword = String(query || '').trim().toLocaleLowerCase('zh-CN');
    const matches = keyword
      ? all.filter(folder => folder.path.toLocaleLowerCase('zh-CN').includes(keyword))
      : all;
    return {
      results: matches.slice(0, pageSize),
      total: all.length,
      matched: matches.length,
      truncated: matches.length > pageSize
    };
  }

  function overlayFolder(nodes, id, patch) {
    let changed = false;
    const next = (nodes || []).map(folder => {
      if (folder.id === id) {
        changed = true;
        return { ...folder, ...patch };
      }
      const children = overlayFolder(folder.children, id, patch);
      if (children === folder.children) return folder;
      changed = true;
      return { ...folder, children };
    });
    return changed ? next : nodes;
  }

  function itemFolderLocations(item, nodes) {
    if (!item) return [];
    const folderIds = Array.isArray(item.folders) ? item.folders : [];
    const list = [];
    for (const folderId of folderIds) {
      const folder = findFolder(nodes, folderId);
      if (folder) {
        list.push({ id: folder.id, name: folder.name, password: Boolean(folder.password) });
      }
    }
    return list;
  }

  return { findFolder, findFolderPath, overlayFolder, normalizeView, parentView, recordViewNavigation, folderMoveDelta, folderScopeRemovable, flattenFolders, searchFolders, itemFolderLocations };
});
