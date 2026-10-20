'use strict';
// Perf item 10: a three-level tree (with colours, a locked folder, counts and
// a nested smart folder) for the incremental folder-tree probe.
require('./renderer-ui-preload.cjs');
const folders = [];
for (let a = 0; a < 6; a += 1) {
  const children = [];
  for (let b = 0; b < 4; b += 1) {
    const grandchildren = [];
    for (let c = 0; c < 3; c += 1) grandchildren.push({ id: `F${a}-${b}-${c}`, name: `F${a}-${b}-${c}`, imageCount: c, children: [] });
    children.push({ id: `F${a}-${b}`, name: `F${a}-${b}`, imageCount: b, descendantImageCount: b + 3, children: grandchildren, ...(b === 1 ? { iconColor: 'red' } : {}) });
  }
  folders.push({ id: `F${a}`, name: `F${a}`, imageCount: a, descendantImageCount: a + 30, children, ...(a === 2 ? { password: 'test-only' } : {}) });
}
const library = {
  path: '/tmp/EagleMV-UI-Test.library',
  name: '测试资料库',
  folders,
  smartFolders: [{ id: 'S0', name: 'S0', imageCount: 2, children: [{ id: 'S0-0', name: 'S0-0', children: [] }] }],
  quickAccess: [{ type: 'folder', id: 'F1-1' }]
};
window.__treeLibrary = library;
window.eagleMV.connect = async () => ({ app: { version: 'ui-test' }, library: structuredClone(library) });
