'use strict';

const folders = [
  { id: 'mv-folder', name: 'MultiView 文件夹', children: [] },
  { id: 'eagle-folder', name: 'Eagle 文件夹', children: [] },
  { id: 'locked-folder', name: 'Locked 文件夹', password: 'test-only', children: [] }
];

window.__uiTestCalls = [];
window.__uiTestEagleState = { view: { kind: 'folder', id: 'eagle-folder' } };
window.__uiTestLibraryChanged = null;
window.__uiTestEmitFolderRename = name => {
  folders[0].name = name;
  window.__uiTestLibraryChanged?.({
    library: {
      path: '/tmp/EagleMV-UI-Test.library',
      name: '测试资料库',
      folders,
      smartFolders: []
    },
    revision: 1,
    source: 'multiview'
  });
};

// The renderer files a selection through mutateSetBatch (DataHub.mutateSetBatch);
// serve it from this bridge's per-item mutateSet, four at a time, in the batch
// shape. Inlined because sandboxed preloads cannot require local files.
const mutateSetBatch = async ({ ids = [], ...mutation } = {}) => {
  const results = new Array(ids.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const index = cursor++;
      const id = ids[index];
      try {
        const value = await window.eagleMV.mutateSet({ ...mutation, id });
        results[index] = { id, ok: true, item: value?.item ?? value, previous: value?.previous };
      } catch (error) {
        results[index] = { id, ok: false, error: { message: error?.message || '操作失败', code: error?.code || null } };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  return { results };
};
const bridge = {
  platform: 'darwin',
  capabilities: {
    nativeDrag: false,
    hostDialogs: false,
    clipboardFiles: false,
    finder: false,
    openDefault: false,
    openOther: false,
    share: false,
    export: false,
    importLocal: false,
    customThumbnail: false,
    copyPath: false,
    webAccess: false
  },
  mediaURL: (kind, id) => `test://${kind}/${id}`,
  identity: async () => 'ui-test-window',
  connect: async () => ({
    app: { version: 'ui-test' },
    library: { path: '/tmp/EagleMV-UI-Test.library', name: '测试资料库', folders, smartFolders: [] }
  }),
  query: async () => ({ data: [], total: 0, nextOffset: 0, hasMore: false }),
  getTrashItems: async () => ({ data: [], total: 0, nextOffset: 0, hasMore: false }),
  getPins: async () => ({}),
  getTags: async () => [],
  getTagGroups: async () => [],
  getRecentFolders: async () => [],
  getTagColors: async () => ({}),
  initialWindowState: async () => null,
  currentEagleWindowState: async () => window.__uiTestEagleState,
  onLibraryChanged: callback => {
    window.__uiTestLibraryChanged = callback;
    return () => {
      if (window.__uiTestLibraryChanged === callback) window.__uiTestLibraryChanged = null;
    };
  },
  mutateSetBatch,
  prepareNewWindow: () => null,
  newWindow: async data => {
    window.__uiTestCalls.push({ kind: 'new-window', data });
    return true;
  },
  isFullScreen: async () => false,
  confirmClose: () => {},
  cancelClose: () => {}
};

window.eagleMV = new Proxy(bridge, {
  get(target, property) {
    if (property in target) return target[property];
    if (String(property).startsWith('on')) return () => () => {};
    return async () => null;
  }
});
