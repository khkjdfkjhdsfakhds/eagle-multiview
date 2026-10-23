'use strict';

// The rows of the 添加至文件夹 dialog, as Eagle's AddToFolderController
// builds them (getFolderList + renderFolderList + filterFolders).
//
// Without a keyword: the recent folders (up to 8) between separators, the
// 全部分类 (N) label, then the tree, where a folder shows when every
// ancestor is expanded. With a keyword: every folder in tree order whose name
// or pinyin scores above 0, whose parent has its children forced open, or
// that has a descendant whose name holds the keyword's letters in order (that
// ancestor is expanded too, as in Eagle); then a 新增文件夹 row unless a row
// already has exactly that name.
(function exposeAddToFolder(root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVAddToFolder = api;
})(typeof window !== 'undefined' ? window : globalThis, root => {
  const matcher = () => root?.EagleMVQuickSwitch
    || (typeof module === 'object' && module.exports ? require('./quick-switch.js') : null);

  const ROW_SIZE = { separator: 8, label: 25, folder: 27, recent: 28, create: 28 };
  const RECENT_LIMIT = 8;

  // tree: [{ id, name, parentId, depth, guides, folder }] in sidebar order.
  function buildRows({ tree = [], recent = [], keyword = '', expanded = new Set(), showChildren = new Set() } = {}) {
    const list = Array.isArray(tree) ? tree : [];
    const hasChildren = new Set(list.filter(entry => entry.parentId).map(entry => entry.parentId));
    const folderRow = entry => ({
      type: 'folder',
      size: ROW_SIZE.folder,
      id: entry.id,
      name: entry.name,
      entry,
      depth: entry.depth,
      guides: entry.guides || [],
      hasChildren: hasChildren.has(entry.id),
      expanded: expanded.has(entry.id)
    });
    const rows = [];
    if (!keyword) {
      const recentRows = recent.slice(0, RECENT_LIMIT).map(folder => ({ type: 'recent', size: ROW_SIZE.recent, id: folder.id, name: folder.name, folder }));
      if (recentRows.length) rows.push({ type: 'separator', size: ROW_SIZE.separator }, ...recentRows);
      rows.push({ type: 'separator', size: ROW_SIZE.separator }, { type: 'label', size: ROW_SIZE.label, count: list.length });
      const open = new Set();
      for (const entry of list) {
        const visible = !entry.parentId || open.has(entry.parentId);
        if (!visible) continue;
        rows.push(folderRow(entry));
        if (expanded.has(entry.id)) open.add(entry.id);
      }
      return rows;
    }
    rows.push({ type: 'separator', size: ROW_SIZE.separator });
    const quick = matcher();
    const word = quick.fold(keyword).replace(/ /g, '');
    const parentOf = new Map(list.map(entry => [entry.id, entry.parentId]));
    // Folders holding a descendant whose name has the keyword's letters in order.
    const holders = new Set();
    for (const entry of list) {
      const pinyin = entry.folder?.pinyin;
      const nameHit = quick.highlight(entry.name, keyword) !== null;
      const pinyinHit = Boolean(pinyin) && keyword.length > 3 && quick.highlight(pinyin, keyword) !== null;
      if (!nameHit && !pinyinHit) continue;
      for (let id = entry.parentId; id && !holders.has(id); id = parentOf.get(id)) holders.add(id);
    }
    for (const entry of list) {
      const own = Math.max(...quick.searchStrings(entry.name, keyword).map(text => quick.score(text, word)));
      const forced = Boolean(entry.parentId && showChildren.has(entry.parentId));
      if (holders.has(entry.id)) expanded.add(entry.id);
      if (own > 0 || forced || holders.has(entry.id)) rows.push(folderRow(entry));
    }
    if (!rows.some(row => row.type === 'folder' && row.name === keyword)) rows.push({ type: 'create', size: ROW_SIZE.create, name: keyword });
    return rows;
  }

  // Rows the keyboard and pointer can land on.
  function selectable(row) {
    return row?.type === 'folder' || row?.type === 'recent' || row?.type === 'create';
  }

  // Eagle's selectPrevFolder/selectNextFolder: step over separators and the
  // label, stopping at either end.
  function step(rows, index, delta) {
    let next = index;
    for (;;) {
      const candidate = next + delta;
      if (candidate < 0 || candidate >= rows.length) return selectable(rows[next]) ? next : index;
      next = candidate;
      if (selectable(rows[next])) return next;
    }
  }

  function firstSelectable(rows) {
    const index = rows.findIndex(selectable);
    return index === -1 ? 0 : index;
  }

  // Top offset of each row, plus the total height, for the virtual list.
  function offsets(rows) {
    const tops = new Array(rows.length);
    let top = 0;
    rows.forEach((row, index) => { tops[index] = top; top += row.size; });
    return { tops, height: top };
  }

  // Index of the row at a given y (binary search over the offsets).
  function rowAt(tops, y) {
    let low = 0;
    let high = tops.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (tops[mid] <= y) low = mid;
      else high = mid - 1;
    }
    return Math.max(0, low);
  }

  // Eagle's eagle.inspector.calculateFolders: the folders every item is in.
  function sharedFolders(items) {
    const list = (items || []).filter(item => item && Array.isArray(item.folders));
    if (!list.length) return [];
    const counts = new Map();
    for (const item of list) for (const id of new Set(item.folders)) counts.set(id, (counts.get(id) || 0) + 1);
    return [...counts].filter(([, count]) => count === list.length).map(([id]) => id);
  }

  // What saving writes, as Eagle's save(): checked folders are added; with
  // 添加后，从当前文件夹移除 the current folder goes, and so does every folder
  // the items all shared that is no longer checked. A removal wins over an
  // addition of the same folder.
  function saveDelta({ checked = [], existing = [], removeFromCurrent = false, currentScope = [] } = {}) {
    const checkedSet = new Set(checked);
    const remove = new Set(existing.filter(id => !checkedSet.has(id)));
    if (removeFromCurrent) for (const id of currentScope) remove.add(id);
    const add = checked.filter(id => !remove.has(id));
    return { add, remove: [...remove] };
  }

  return { ROW_SIZE, RECENT_LIMIT, buildRows, selectable, step, firstSelectable, offsets, rowAt, sharedFolders, saveDelta };
});
