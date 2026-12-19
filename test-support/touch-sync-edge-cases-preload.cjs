'use strict';

const { ipcRenderer } = require('electron');

const makeImageItem = (id, name, folderId, btimeBase, index, extra = {}) => ({
  id,
  name,
  ext: 'png',
  width: 800,
  height: 600,
  size: 4096 + index,
  star: 0,
  tags: [],
  folders: [folderId],
  btime: btimeBase + index * 1000,
  ...extra
});

const folderA = { id: 'folder-a', name: '文件夹A', children: [] };
const folderB = { id: 'folder-b', name: '文件夹B', children: [] };
const folderTxt = { id: 'folder-txt', name: '图文混合', children: [] };
const folderM5 = { id: 'folder-m5', name: '延迟原图', children: [] };
const folderL2 = { id: 'folder-l2', name: '预取重试', children: [] };

const itemsA = Array.from({ length: 6 }, (_, index) =>
  makeImageItem(`a-${index + 1}`, `A图 ${index + 1}`, 'folder-a', 1700000000000, index)
);
const itemsAPage2 = Array.from({ length: 2 }, (_, index) =>
  makeImageItem(`a-${index + 7}`, `A图 ${index + 7}`, 'folder-a', 1700000006000, index)
);

const itemsBPage1 = Array.from({ length: 4 }, (_, index) =>
  makeImageItem(`b-${index + 1}`, `B图 ${index + 1}`, 'folder-b', 1700000010000, index)
);
const itemsBPage2 = Array.from({ length: 2 }, (_, index) =>
  makeImageItem(`b-${index + 5}`, `B图 ${index + 5}`, 'folder-b', 1700000014000, index)
);

const itemsTxt = [
  makeImageItem('img-1', '图文 1', 'folder-txt', 1700000020000, 0),
  {
    id: 'note-2',
    name: '笔记 2',
    ext: 'txt',
    width: 0,
    height: 0,
    size: 64,
    star: 0,
    tags: [],
    folders: ['folder-txt'],
    btime: 1700000021000
  },
  makeImageItem('img-3', '图文 3', 'folder-txt', 1700000022000, 2)
];

const itemsM5 = Array.from({ length: 2 }, (_, index) =>
  makeImageItem(`m5-${index + 1}`, `M5图 ${index + 1}`, 'folder-m5', 1700000030000, index)
);

const itemsL2 = Array.from({ length: 3 }, (_, index) =>
  makeImageItem(`l2-${index + 1}`, `L2图 ${index + 1}`, 'folder-l2', 1700000040000, index)
);

const rootItems = [...itemsA, ...itemsBPage1];
const allKnownItems = [...itemsA, ...itemsAPage2, ...itemsBPage1, ...itemsBPage2, ...itemsTxt, ...itemsM5, ...itemsL2];

const textStore = {
  'note-2': '第一行测试文本：左滑或右滑都不应切走\n第二行测试文本：下滑也不应关闭预览\n第三行测试文本：保留正常文本编辑能力\n'
};

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const edgeControl = {
  mediaBase: process.env.EAGLEMV_EDGE_MEDIA_BASE || '',
  folderAPage2Enabled: false,
  folderAPage2DelayMs: 20,
  folderBHasMore: false,
  folderBPage2Mode: 'success',
  folderBPage2DelayMs: 60,
  queryCalls: [],
  resetQueryCalls() {
    this.queryCalls.length = 0;
  },
  setTextContent(id, content) {
    textStore[id] = String(content);
  },
  setMediaRule: rule => ipcRenderer.invoke('edge:set-media-rule', rule),
  getMediaStats: pathKey => ipcRenderer.invoke('edge:get-media-stats', pathKey),
  resetMediaStats: () => ipcRenderer.invoke('edge:reset-media-stats')
};

window.__edgeControl = edgeControl;

const resolveTargetFolder = spec => {
  if (spec?.folderId) return spec.folderId;
  if (Array.isArray(spec?.folderIds) && spec.folderIds.length === 1) return spec.folderIds[0];
  return null;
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
  // src/index.html CSP permits eaglemv:, which the probe proxies over real HTTP to EAGLEMV_EDGE_MEDIA_BASE.
  mediaURL: (kind, id) => `eaglemv://${kind}/${id}`,
  identity: async () => 'touch-sync-edge-cases-window',
  connect: async () => ({
    app: { version: 'touch-sync-edge-cases-test' },
    library: {
      path: '/tmp/EagleMV-Touch-Edge-Cases-Test.library',
      name: '触屏边界测试库',
      folders: [folderA, folderB, folderTxt, folderM5, folderL2],
      smartFolders: []
    }
  }),
  query: async spec => {
    const folderId = resolveTargetFolder(spec);
    const offset = Number(spec?.offset) || 0;
    edgeControl.queryCalls.push({ folderId, offset, limit: spec?.limit ?? null });

    if (folderId === 'folder-a') {
      if (offset >= 6) {
        if (!edgeControl.folderAPage2Enabled) {
          return { data: [], total: itemsA.length, nextOffset: itemsA.length, hasMore: false };
        }
        if (edgeControl.folderAPage2DelayMs > 0) await wait(edgeControl.folderAPage2DelayMs);
        const total = itemsA.length + itemsAPage2.length;
        return { data: itemsAPage2, total, nextOffset: total, hasMore: false };
      }
      const hasMore = Boolean(edgeControl.folderAPage2Enabled);
      const total = hasMore ? itemsA.length + itemsAPage2.length : itemsA.length;
      return { data: itemsA, total, nextOffset: itemsA.length, hasMore };
    }

    if (folderId === 'folder-b') {
      if (offset >= 4) {
        if (edgeControl.folderBPage2DelayMs > 0) await wait(edgeControl.folderBPage2DelayMs);
        if (edgeControl.folderBPage2Mode === 'fail') {
          return { error: { message: '模拟第2页加载失败', code: 'E_PAGE2_FAIL' } };
        }
        if (edgeControl.folderBPage2Mode === 'throw') {
          throw new Error('模拟第2页请求异常');
        }
        const total = itemsBPage1.length + itemsBPage2.length;
        return { data: itemsBPage2, total, nextOffset: total, hasMore: false };
      }
      const hasMore = Boolean(edgeControl.folderBHasMore);
      const total = hasMore ? itemsBPage1.length + itemsBPage2.length : itemsBPage1.length;
      return { data: itemsBPage1, total, nextOffset: itemsBPage1.length, hasMore };
    }

    if (folderId === 'folder-txt') {
      return { data: itemsTxt, total: itemsTxt.length, nextOffset: itemsTxt.length, hasMore: false };
    }
    if (folderId === 'folder-m5') {
      return { data: itemsM5, total: itemsM5.length, nextOffset: itemsM5.length, hasMore: false };
    }
    if (folderId === 'folder-l2') {
      return { data: itemsL2, total: itemsL2.length, nextOffset: itemsL2.length, hasMore: false };
    }

    return { data: rootItems, total: rootItems.length, nextOffset: rootItems.length, hasMore: false };
  },
  getItem: async id => allKnownItems.find(item => item.id === id) || null,
  readText: async ({ id }) => {
    const content = textStore[id] ?? '';
    return {
      content,
      fingerprint: { size: content.length, hash: `txt-base-${id}-${content.length}` }
    };
  },
  saveText: async ({ id, content }) => {
    textStore[id] = content;
    return {
      status: 'saved',
      fingerprint: { size: content.length, hash: `txt-saved-${id}-${content.length}` }
    };
  },
  getTextDraft: async () => null,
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
