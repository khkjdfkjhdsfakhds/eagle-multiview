'use strict';

const folderA = { id: 'folder-a', name: '文件夹A', children: [] };
const folderB = { id: 'folder-b', name: '文件夹B', children: [] };

const itemsA = Array.from({ length: 6 }, (_, index) => ({
  id: `a-${index + 1}`,
  name: `A图 ${index + 1}`,
  ext: 'png',
  width: 800,
  height: 600,
  size: 1000 + index,
  star: 0,
  folders: ['folder-a'],
  btime: 1700000000000 + index * 1000
}));

const itemsB = Array.from({ length: 6 }, (_, index) => ({
  id: `b-${index + 1}`,
  name: `B图 ${index + 1}`,
  ext: 'png',
  width: 800,
  height: 600,
  size: 2000 + index,
  star: 0,
  folders: ['folder-b'],
  btime: 1700000010000 + index * 1000
}));

const allItems = [...itemsA, ...itemsB];

const svgDataUrl = (kind, id) => {
  const fill = kind === 'thumb' ? '#2c4257' : '#355c7d';
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="${fill}"/><text x="60" y="120" fill="#fff" font-size="48">${id}:${kind}</text></svg>`
  );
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
  mediaURL: (kind, id) => svgDataUrl(kind, id),
  identity: async () => 'touch-sync-panes-test-window',
  connect: async () => ({
    app: { version: 'touch-sync-panes-test' },
    library: {
      path: '/tmp/EagleMV-Touch-Sync-Test.library',
      name: '触屏同步测试库',
      folders: [folderA, folderB],
      smartFolders: []
    }
  }),
  query: async spec => {
    const serialized = JSON.stringify(spec || {});
    const list = serialized.includes('folder-a')
      ? itemsA
      : serialized.includes('folder-b')
        ? itemsB
        : allItems;
    return { data: list, total: list.length, nextOffset: list.length, hasMore: false };
  },
  getItem: async id => allItems.find(item => item.id === id) || null,
  getTrashItems: async () => ({ data: [], total: 0, nextOffset: 0, hasMore: false }),
  getPins: async () => ({}),
  getTags: async () => [],
  getTagGroups: async () => [],
  getRecentFolders: async () => [],
  getTagColors: async () => ({}),
  initialWindowState: async () => null,
  currentEagleWindowState: async () => ({ view: { kind: 'root' } }),
  newWindow: async () => true,
  isFullScreen: async () => false
};

window.eagleMV = new Proxy(bridge, {
  get(target, property) {
    if (property in target) return target[property];
    if (String(property).startsWith('on')) return () => () => {};
    return async () => null;
  }
});
