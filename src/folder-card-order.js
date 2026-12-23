'use strict';

// 顺序应用到文件夹 (MultiView only; Eagle always lists folder cards in its
// folder-tree order): the grid's folder cards follow the pane's sort as far as
// a folder has the property. Display only — nothing is written to Eagle.
//
// A folder has a name, a modificationTime, and a creation time encoded in its
// id (Eagle ids start with Date.now() in base 36). Sorts by a property folders
// lack (size, resolution, rating, type) keep Eagle's order, and so does a sort
// the caller already ordered the folders by (自定义顺序). Ties keep the order
// the folders came in, since Array#sort is stable.
(function exposeFolderCardOrder(root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('./pane-state') : root.EagleMVPanestate);
  if (node) module.exports = api;
  if (root) root.EagleMVFolderCardOrder = api;
})(typeof window !== 'undefined' ? window : globalThis, paneState => {
  const ascending = (left, right) => (left > right ? 1 : left < right ? -1 : 0);

  function createdTime(folder) {
    const stamp = parseInt(String(folder?.id ?? '').slice(0, 8), 36);
    // Ids from another scheme fall back to the modification time.
    return stamp > 1e12 && stamp < Date.now() + 864e5 ? stamp : Number(folder?.modificationTime) || 0;
  }

  const keys = {
    name: folder => String(folder?.name ?? ''),
    newest: folder => Number(folder?.modificationTime) || 0,
    added: createdTime,
    created: createdTime
  };
  // Names compare exactly as the items' 名称 sort does.
  const compareKey = (sort, a, b) => (sort === 'name' ? paneState.compareBySort('name', 'asc', a, b) : ascending(keys[sort](a), keys[sort](b)));

  // A folder view's "Eagle 顺序" is the folder's own Eagle sort; mapped onto
  // the folder properties, with Eagle's direction rule (eagle-order.js): the
  // dates run newest first when sortIncrease is true, names A→Z.
  const eagleKeys = { NAME: 'name', MTIME: 'newest', BTIME: 'created', IMPORT: 'created', CREATEDATE: 'created' };

  function effectiveSort({ sort, sortDir, eagleOrder }) {
    if (sort === 'default') {
      if (!eagleOrder) return null;
      if (eagleOrder.orderBy === 'RANDOM') return { sort: 'random' };
      const key = eagleKeys[eagleOrder.orderBy];
      if (!key) return null;
      const forward = key === 'name' ? 'asc' : 'desc';
      return { sort: key, dir: eagleOrder.increase ? forward : (forward === 'asc' ? 'desc' : 'asc') };
    }
    if (sort === 'random') return { sort };
    if (!keys[sort]) return null;
    return { sort, dir: paneState.effectiveSortDir(sort, sortDir) };
  }

  function sortFolders(folders, { sort, sortDir, seed, eagleOrder = null } = {}) {
    const list = Array.isArray(folders) ? folders : [];
    const order = effectiveSort({ sort, sortDir, eagleOrder });
    if (!order) return list;
    if (order.sort === 'random') return [...list].sort((a, b) => paneState.compareBySort('random', 'auto', a, b, { seed }));
    const sign = order.dir === 'desc' ? -1 : 1;
    return [...list].sort((a, b) => sign * compareKey(order.sort, a, b));
  }

  function sortFolderEntries(entries, { sort, sortDir, seed, eagleOrder = null } = {}) {
    const order = effectiveSort({ sort, sortDir, eagleOrder });
    if (!order) return entries;
    const sign = order.dir === 'desc' ? -1 : 1;
    const mixed = entries.some(entry => entry.shortcut);
    const usable = entry => !entry.shortcut || Boolean(entry.view);
    const identity = entry => entry.key.startsWith('folder:') ? entry.folder.id : entry.key;
    return [...entries].sort((a, b) => {
      // Unavailable entries stay visible at the end even if their old
      // target can no longer supply the requested sort property.
      const difference = Number(usable(b)) - Number(usable(a));
      if (difference || !usable(a)) return difference || ascending(a.key, b.key);
      if (order.sort === 'random') {
        return paneState.compareBySort('random', 'auto', { id: identity(a) }, { id: identity(b) }, { seed })
          || (mixed ? ascending(a.key, b.key) : 0);
      }
      return sign * compareKey(order.sort, a.folder, b.folder) || (mixed ? ascending(a.key, b.key) : 0);
    });
  }

  return { createdTime, effectiveSort, sortFolders, sortFolderEntries };
});
