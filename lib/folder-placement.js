'use strict';

// Run inside Eagle through its HTTP script endpoint; Eagle owns persistence.
// Places one or more folders (ids, in the order they appear in the sidebar)
// next to anchorId among parentId's children, as Eagle's moveFoldersAsSibling
// does when several selected folders are dropped on a row's edge.
function folderPlacementScript(input) {
  return `(() => {
    const p = ${JSON.stringify(input)};
    const s = typeof $bodyScope === 'object' ? $bodyScope : null;
    if (!s || s.libraryPath !== p.libraryPath || typeof s.saveFolder !== 'function'
      || typeof s.updateSidebarList !== 'function' || typeof s.calculateImageBinding !== 'function') return false;
    const locate = (nodes, id, parent = null) => {
      for (const folder of nodes || []) {
        if (folder.id === id) return {folder, nodes, parent};
        const found = locate(folder.children, id, folder.id);
        if (found) return found;
      }
    };
    const parent = p.parentId === null ? null : locate(s.folders, p.parentId)?.folder;
    const target = p.parentId === null ? s.folders : parent?.children;
    if (!Array.isArray(target) || !Array.isArray(p.ids) || !p.ids.length) return false;
    const sources = p.ids.map(id => locate(s.folders, id));
    if (sources.some((source, index) => !source || source.parent !== p.baseParentIds[index]
      || p.parentId === source.folder.id || locate(source.folder.children, p.parentId))) return false;
    if (JSON.stringify(target.map(f => f.id)) !== JSON.stringify(p.baseSiblingIds)
      || p.ids.includes(p.anchorId) || !target.some(f => f.id === p.anchorId)) return false;
    const byId = new Map(target.map(folder => [folder.id, folder]));
    for (const source of sources) byId.set(source.folder.id, source.folder);
    const ids = p.targetSiblingIds.filter(folderId => !p.ids.includes(folderId));
    ids.splice(ids.indexOf(p.anchorId) + (p.position === 'after' ? 1 : 0), 0, ...p.ids);
    const desired = ids.map(folderId => byId.get(folderId));
    const arriving = sources.filter(source => source.nodes !== target).length;
    if (desired.length !== target.length + arriving || desired.some(folder => !folder)) return false;
    for (const source of sources) source.nodes.splice(source.nodes.indexOf(source.folder), 1);
    target.splice(0, target.length, ...desired);
    for (const source of sources) source.folder.parent = p.parentId;
    s.updateSidebarList();
    s.calculateImageBinding({ignoreSort: true});
    s.saveFolder();
    s.$evalAsync?.();
    return true;
  })()`;
}

module.exports = { folderPlacementScript };
