'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EagleClient } = require('../lib/eagle-client');

class RecordingClient extends EagleClient {
  constructor() {
    super('http://unused');
    this.calls = [];
  }

  async request(path, options = {}) {
    this.calls.push({ path, options });
    return { data: [], total: 0 };
  }
}

test('folder queries request only the directly assigned folder', async () => {
  const client = new RecordingClient();
  await client.queryItems({ folderId: 'parent', offset: 0, limit: 160 });
  assert.equal(client.calls[0].path, '/api/v2/item/get');
  assert.deepEqual(client.calls[0].options.body.folders, ['parent']);
  assert.equal('folderIds' in client.calls[0].options.body, false);
});

test('library root requests only unfiled root items', async () => {
  const client = new RecordingClient();
  await client.queryItems({ unfiled: true, offset: 0, limit: 160 });
  assert.equal(client.calls[0].options.body.isUnfiled, true);
  assert.equal('folders' in client.calls[0].options.body, false);
});

test('all-items view has no folder restriction', async () => {
  const client = new RecordingClient();
  await client.queryItems({ offset: 0, limit: 160 });
  assert.equal('folders' in client.calls[0].options.body, false);
  assert.equal('isUnfiled' in client.calls[0].options.body, false);
});

test('uses Eagle full-text search for an unscoped search', async () => {
  const client = new RecordingClient();
  await client.queryItems({ search: 'cat OR dog -watermark', offset: 10, limit: 20 });
  assert.equal(client.calls[0].path, '/api/v2/item/query');
  assert.deepEqual(client.calls[0].options.body, { query: 'cat OR dog -watermark', offset: 10, limit: 20 });
});

test('applies folder and metadata constraints to full-text results', async () => {
  const client = new RecordingClient();
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    if (path === '/api/v2/item/query') {
      const offset = options.body.offset;
      return offset ? { data: [], total: 2 } : {
        data: [
          { id: 'keep', folders: ['folder-1'], ext: 'png', star: 4, tags: ['ref'], width: 100, height: 100 },
          { id: 'drop', folders: ['folder-2'], ext: 'png', star: 4, tags: ['ref'], width: 100, height: 100 }
        ],
        total: 2
      };
    }
    throw new Error(`unexpected ${path}`);
  };
  const page = await client.queryItems({ search: 'cat', folderId: 'folder-1', ext: 'png', rating: 4, tags: ['ref'], shape: 'square', offset: 0, limit: 10 });
  assert.deepEqual(page.data.map(item => item.id), ['keep']);
  assert.equal(page.total, 1);
  assert.equal(client.calls.length, 1);
});

test('constrained full-text search returns the first usable page without scanning the entire library', async () => {
  const client = new RecordingClient();
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    const start = options.body.offset;
    return {
      data: Array.from({ length: 1000 }, (_, index) => ({
        id: `item-${start + index}`,
        folders: ['folder-1'],
        tags: ['ref']
      })),
      total: 10000
    };
  };
  const page = await client.queryItems({ search: 'cat', folderId: 'folder-1', tags: ['ref'], offset: 0, limit: 160 });
  assert.equal(client.calls.length, 1);
  assert.equal(page.data.length, 160);
  assert.equal(page.total, 1000);
  assert.equal(page.estimated, true);
  assert.equal(page.hasMore, true);
});

test('later constrained search pages stop once enough matching rows are collected', async () => {
  const client = new RecordingClient();
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return {
      data: Array.from({ length: 1000 }, (_, index) => ({ id: `item-${index}`, folders: ['folder-1'] })),
      total: 5000
    };
  };
  const page = await client.queryItems({ search: 'cat', folderId: 'folder-1', offset: 160, limit: 20 });
  assert.equal(client.calls.length, 1);
  assert.deepEqual(page.data.map(item => item.id), Array.from({ length: 20 }, (_, index) => `item-${160 + index}`));
  assert.equal(page.nextOffset, 180);
  assert.equal(page.estimated, true);
});

test('derives Eagle panoramic shapes when full-text filtering locally', () => {
  assert.equal(EagleClient.matchesSearchConstraints({ id: 'wide', width: 2400, height: 900 }, { shape: 'panoramic-landscape' }), true);
  assert.equal(EagleClient.matchesSearchConstraints({ id: 'tall', width: 900, height: 2400 }, { shape: 'panoramic-portrait' }), true);
  assert.equal(EagleClient.matchesSearchConstraints({ id: 'normal', width: 1600, height: 900 }, { shape: 'panoramic-landscape' }), false);
});

test('format filters forward a typed extension to Eagle', async () => {
  const client = new RecordingClient();
  await client.queryItems({ ext: 'heic', offset: 0, limit: 160 });
  assert.equal(client.calls[0].options.body.ext, 'heic');
});

test('forwards Eagle v2 untagged and metadata filters', async () => {
  const client = new RecordingClient();
  // 方形 means the same in the API as in the filter menu; 竖图 does not
  // (the menu's includes 细长竖图), so that one scans (see below).
  await client.queryItems({ isUntagged: true, annotation: 'note', url: 'example', shape: 'square', offset: 0, limit: 160 });
  assert.deepEqual(client.calls[0].options.body, {
    offset: 0,
    limit: 160,
    annotation: 'note',
    url: 'example',
    shape: 'square',
    isUntagged: true
  });
  client.calls = [];
  await client.queryItems({ shape: 'portrait', offset: 0, limit: 160 });
  assert.equal('shape' in client.calls[0].options.body, false);
  assert.equal(client.calls[0].options.body.limit, 1000, 'scanned');
});

test('random view uses Eagle random ordering endpoint', async () => {
  const client = new RecordingClient();
  await client.queryItems({ random: true, offset: 0, limit: 12, search: 'cat', ext: 'png', tags: ['ref', 'blue'], tagLogic: 'AND' });
  assert.match(client.calls[0].path, /^\/api\/item\/list\?/);
  assert.match(client.calls[0].path, /orderBy=RANDOM/);
  assert.match(client.calls[0].path, /keyword=cat/);
  assert.match(client.calls[0].path, /ext=png/);
  assert.match(client.calls[0].path, /tags=ref%2Cblue/);
});

test('random view applies rating consistently to returned items', async () => {
  const client = new RecordingClient();
  client.request = async () => [
    { id: 'one', star: 1 },
    { id: 'two', star: 4 },
    { id: 'three', star: 4 }
  ];
  const page = await client.queryItems({ random: true, rating: 4 });
  assert.deepEqual(page.data.map(item => item.id), ['two', 'three']);
  assert.equal(page.total, 2);
});

test('random view applies metadata and shape filters consistently', async () => {
  const client = new RecordingClient();
  client.request = async () => [
    { id: 'keep', annotation: 'approved', url: 'example.test', width: 2400, height: 900, tags: [] },
    { id: 'drop', annotation: 'draft', url: 'other.test', width: 1600, height: 900, tags: ['tag'] }
  ];
  const page = await client.queryItems({ random: true, annotation: 'approved', url: 'example', shape: 'panoramic-landscape', isUntagged: true });
  assert.deepEqual(page.data.map(item => item.id), ['keep']);
});

test('recent folders use Eagle recent-folder endpoint', async () => {
  const client = new RecordingClient();
  await client.listRecentFolders();
  assert.equal(client.calls[0].path, '/api/folder/listRecent');
});

test('current Eagle folder uses the selected-folder Web API filter', async () => {
  const client = new RecordingClient();
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: [{ id: 'folder-current', name: 'Current folder' }], total: 1 };
  };

  assert.deepEqual(await client.selectedFolder(), { id: 'folder-current', name: 'Current folder' });
  assert.deepEqual(client.calls, [{
    path: '/api/v2/folder/get',
    options: { method: 'POST', body: { isSelected: true, limit: 1 } }
  }]);
});

test('tag management uses Eagle v2 mutation endpoints', async () => {
  const client = new RecordingClient();
  await client.renameTag('old', 'new');
  await client.mergeTag('source', 'target');
  await client.createTagGroup('People');
  await client.updateTagGroup('group-1', { name: 'Characters' });
  await client.addTagsToGroup('group-1', ['portrait']);
  await client.removeTagsFromGroup('group-1', ['portrait']);
  await client.removeTagGroup('group-1');
  assert.deepEqual(client.calls.map(call => [call.path, call.options.body]), [
    ['/api/v2/tag/update', { originalName: 'old', name: 'new' }],
    ['/api/v2/tag/merge', { source: 'source', target: 'target' }],
    ['/api/v2/tagGroup/create', { name: 'People' }],
    ['/api/v2/tagGroup/update', { id: 'group-1', name: 'Characters' }],
    ['/api/v2/tagGroup/addTags', { groupId: 'group-1', tags: ['portrait'] }],
    ['/api/v2/tagGroup/removeTags', { groupId: 'group-1', tags: ['portrait'] }],
    ['/api/v2/tagGroup/remove', { id: 'group-1' }]
  ]);
});

test('smart folder management uses Eagle v2 endpoints', async () => {
  const client = new RecordingClient();
  const conditions = [{ match: 'AND', rules: [{ property: 'type', method: 'equal', value: 'png' }] }];
  await client.listSmartFolders();
  await client.createSmartFolder({ name: 'PNG references', conditions });
  await client.updateSmartFolder('smart-1', { name: 'PNG' });
  await client.removeSmartFolder('smart-1');
  assert.deepEqual(client.calls.map(call => call.path), [
    '/api/v2/smartFolder/get?limit=1000&offset=0',
    '/api/v2/smartFolder/create',
    '/api/v2/smartFolder/update',
    '/api/v2/smartFolder/remove'
  ]);
  assert.deepEqual(client.calls[1].options.body, { name: 'PNG references', conditions });
});

test('comments and custom thumbnails use Eagle v2 endpoints', async () => {
  const client = new RecordingClient();
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    if (path.includes('getComments')) return { data: [{ id: 'comment-1', annotation: 'Face' }] };
    return { id: 'comment-1' };
  };
  assert.deepEqual(await client.getComments('item-1'), [{ id: 'comment-1', annotation: 'Face' }]);
  await client.addComment('item-1', { annotation: 'Face', x: 10, y: 20, width: 30, height: 40 });
  await client.updateComment('item-1', 'comment-1', { annotation: 'Updated' });
  await client.removeComment('item-1', 'comment-1');
  await client.setCustomThumbnail('item-1', '/tmp/thumb.png', 100, 80);
  assert.deepEqual(client.calls.map(call => call.path), [
    '/api/v2/item/getComments?id=item-1',
    '/api/v2/item/addComment',
    '/api/v2/item/updateComment',
    '/api/v2/item/removeComment',
    '/api/v2/item/setCustomThumbnail'
  ]);
  assert.deepEqual(client.calls[1].options.body, { id: 'item-1', annotation: 'Face', x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(client.calls[2].options.body, { id: 'item-1', commentId: 'comment-1', annotation: 'Updated' });
  assert.deepEqual(client.calls[4].options.body, { itemId: 'item-1', filePath: '/tmp/thumb.png', width: 100, height: 80 });
});

test('does not send unsupported trash filters that Eagle would silently ignore', async () => {
  const client = new RecordingClient();
  await client.queryItems({ deleted: true, offset: 0, limit: 160 });
  assert.equal('isDeleted' in client.calls[0].options.body, false);
});

test('batch import uses Eagle local-path API with the target folder', async () => {
  const client = new RecordingClient();
  await client.addItems(['/tmp/a.png', '/tmp/b.txt'], 'folder-1');
  assert.equal(client.calls[0].path, '/api/item/addFromPaths');
  assert.equal(client.calls[0].options.method, 'POST');
  assert.deepEqual(client.calls[0].options.body, {
    paths: ['/tmp/a.png', '/tmp/b.txt'],
    folderId: 'folder-1'
  });
});

test('an import into a folder with auto tags sends per-file items carrying them (P1-10)', async () => {
  const client = new RecordingClient();
  await client.addItems(['/tmp/a.png', '/tmp/b.txt'], 'folder-1', ['人物', '近景']);
  assert.equal(client.calls[0].path, '/api/item/addFromPaths');
  assert.deepEqual(client.calls[0].options.body, {
    items: [{ path: '/tmp/a.png', tags: ['人物', '近景'] }, { path: '/tmp/b.txt', tags: ['人物', '近景'] }],
    folderId: 'folder-1'
  });
});

test('single unfiled import omits a folder assignment', async () => {
  const client = new RecordingClient();
  await client.addItems(['/tmp/a.png'], null);
  assert.deepEqual(client.calls[0].options.body, { paths: ['/tmp/a.png'] });
});

test('folder rename uses the Eagle folder rename endpoint', async () => {
  const client = new RecordingClient();
  await client.updateFolder('folder-1', { name: '新名称' });
  assert.equal(client.calls[0].path, '/api/folder/rename');
  assert.equal(client.calls[0].options.method, 'POST');
  assert.deepEqual(client.calls[0].options.body, { folderId: 'folder-1', newName: '新名称' });
});

test('surfaces Eagle response details instead of a generic HTTP status', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ status: 'error', message: 'local path handler failed' }), {
    status: 500,
    headers: { 'Content-Type': 'application/json' }
  });
  try {
    await assert.rejects(() => new EagleClient('http://unused').appInfo(), /Eagle API 500：local path handler failed/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('locateItemIndex scans ids only, 1000 per page, in the query order', async () => {
  class PagedClient extends EagleClient {
    constructor() { super('http://unused'); this.calls = []; }
    async request(path, options = {}) {
      this.calls.push(options.body);
      const ids = Array.from({ length: 2500 }, (_, index) => ({ id: `item-${index}` }));
      const { offset, limit } = options.body;
      return { data: ids.slice(offset, offset + limit), total: ids.length };
    }
  }
  const client = new PagedClient();
  assert.equal(await client.locateItemIndex({ folderId: 'F' }, 'item-2100'), 2100);
  assert.deepEqual(client.calls.map(body => body.offset), [0, 1000, 2000]);
  assert.ok(client.calls.every(body => body.limit === 1000 && body.fields?.join() === 'id' && body.folders?.join() === 'F'));
  assert.equal(await new PagedClient().locateItemIndex({}, 'missing'), -1);
  assert.equal(await new PagedClient().locateItemIndex({ search: 'cat' }, 'item-1'), null, 'search order is not the API order');
  assert.equal(await new PagedClient().locateItemIndex({ random: true }, 'item-1'), null);
});

test('getItem still finds items in the trash, so a delete can be undone', async () => {
  // Eagle 4's v2 item/get leaves trashed items out even when asked by id;
  // restoring one (undo delete, 恢复素材) reads it first for the conflict check.
  class TrashClient extends EagleClient {
    constructor(info) { super('http://unused'); this.info = info; this.paths = []; }
    async request(path) {
      this.paths.push(path.split('?')[0]);
      if (path.startsWith('/api/v2/item/get')) return { data: [], total: 0 };
      if (this.info) return this.info;
      throw new Error('Eagle API 请求失败');
    }
  }
  const trashed = new TrashClient({ id: 'T1', name: 'cat', isDeleted: true });
  assert.deepEqual(await trashed.getItem('T1'), { id: 'T1', name: 'cat', isDeleted: true });
  assert.deepEqual(trashed.paths, ['/api/v2/item/get', '/api/item/info']);
  await assert.rejects(new TrashClient(null).getItem('gone'), /素材不存在/);
  await assert.rejects(new TrashClient({ id: 'other' }).getItem('T1'), /素材不存在/);
});

test('tags, tag groups and smart folders page through every record (B2-02)', async () => {
  const client = new RecordingClient();
  const tags = Array.from({ length: 2345 }, (_, index) => ({ name: `tag-${index}`, imageCount: index }));
  client.request = async path => {
    client.calls.push({ path });
    const url = new URL(path, 'http://unused');
    const offset = Number(url.searchParams.get('offset') || 0);
    const limit = Number(url.searchParams.get('limit') || 1000);
    const source = url.pathname === '/api/v2/tag/get' ? tags : [];
    return { data: source.slice(offset, offset + limit), total: source.length, offset, limit };
  };
  const listed = await client.listTags();
  assert.equal(listed.length, 2345);
  assert.deepEqual(listed.at(-1), { name: 'tag-2344', imageCount: 2344 });
  assert.deepEqual(client.calls.map(call => call.path), [
    '/api/v2/tag/get?limit=1000&offset=0',
    '/api/v2/tag/get?limit=1000&offset=1000',
    '/api/v2/tag/get?limit=1000&offset=2000'
  ]);
  assert.deepEqual(await client.listTagGroups(), []);
  assert.deepEqual(await client.listSmartFolders(), []);
});

test('viewStats sums size over every page, reading only id and size', async () => {
  const client = new RecordingClient();
  const rows = Array.from({ length: 2300 }, (_, index) => ({ id: `i${index}`, size: index % 3 }));
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    const { offset, limit } = options.body;
    return { data: rows.slice(offset, offset + limit), total: rows.length };
  };
  const stats = await client.viewStats({ folderId: 'f-1', search: '  ' });
  assert.deepEqual(stats, { count: 2300, size: rows.reduce((sum, row) => sum + row.size, 0) });
  assert.equal(client.calls.length, 3);
  for (const call of client.calls) {
    assert.equal(call.path, '/api/v2/item/get');
    assert.deepEqual(call.options.body.fields, ['id', 'size']);
    assert.deepEqual(call.options.body.folders, ['f-1']);
    assert.equal(call.options.body.limit, 1000);
  }
});

test('viewStats leaves searches, random and client-filtered views alone', async () => {
  const client = new RecordingClient();
  assert.equal(await client.viewStats({ search: 'cat' }), null);
  assert.equal(await client.viewStats({ random: true }), null);
  assert.equal(await client.viewStats({ color: '#ff0000' }), null);
  assert.equal(client.calls.length, 0);
});

test('viewStats counts a folder with its subfolders by matching folders locally', async () => {
  const client = new RecordingClient();
  const rows = [
    { id: 'a', size: 1, folders: ['parent'] },
    { id: 'b', size: 2, folders: ['child'] },
    { id: 'c', size: 4, folders: ['elsewhere'] },
    { id: 'd', size: 8, folders: ['child', 'elsewhere'] }
  ];
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: rows.slice(options.body.offset, options.body.offset + options.body.limit), total: rows.length };
  };
  const stats = await client.viewStats({ folderId: 'parent', folderIds: ['parent', 'child'] });
  assert.deepEqual(stats, { count: 3, size: 11 });
  assert.equal('folders' in client.calls[0].options.body, false);
  assert.deepEqual(client.calls[0].options.body.fields, ['id', 'size', 'folders']);
});

test('viewFacets counts formats, folders (with 未分类) and months over the view', async () => {
  const client = new RecordingClient();
  const may = new Date(2026, 4, 3).getTime();
  const june = new Date(2026, 5, 9).getTime();
  const rows = [
    { id: 'a', ext: 'PNG', folders: ['f1'], modificationTime: may },
    { id: 'b', ext: 'png', folders: ['f1', 'f2'], modificationTime: june, mtime: may },
    { id: 'c', ext: 'mp4', folders: [], modificationTime: june }
  ];
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: rows.slice(options.body.offset, options.body.offset + options.body.limit), total: rows.length };
  };
  assert.deepEqual(await client.viewFacets({}), {
    total: 3,
    exts: { png: 2, mp4: 1 },
    folders: { f1: 2, f2: 1, NoFolders: 1 },
    addedMonths: { '2026/05': 1, '2026/06': 2 },
    modifiedMonths: { '2026/05': 2, '2026/06': 1 },
    ratings: { 0: 3 },
    shapes: {}
  });
  assert.deepEqual(client.calls[0].options.body.fields, ['id', 'ext', 'folders', 'modificationTime', 'mtime', 'star', 'width', 'height']);
  assert.equal(await client.viewFacets({ search: 'cat' }), null);
});

test('viewFacets counts ratings and Eagle\'s shapes', async () => {
  const client = new RecordingClient();
  const rows = [
    { id: 'a', star: 5, width: 400, height: 300 },
    { id: 'b', width: 3000, height: 1000 },
    { id: 'c', star: 5, width: 900, height: 1600 },
    { id: 'd', width: 10, height: 10 },
    { id: 'e' }
  ];
  client.request = async (_path, options = {}) => ({ data: rows.slice(options.body.offset, options.body.offset + options.body.limit), total: rows.length });
  const facets = await client.viewFacets({});
  assert.deepEqual(facets.ratings, { 5: 2, 0: 3 });
  assert.deepEqual(facets.shapes, { landscape: 1, '4:3': 1, 'panoramic-landscape': 1, portrait: 1, '9:16': 1, square: 1 });
});

test('viewItemIds lists a plain view by id, 1000 per request (P6-02)', async () => {
  const client = new RecordingClient();
  const rows = Array.from({ length: 2500 }, (_, index) => ({ id: `i${index}` }));
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: rows.slice(options.body.offset, options.body.offset + options.body.limit), total: rows.length };
  };
  const ids = await client.viewItemIds({ folderId: 'f1' });
  assert.equal(ids.length, 2500);
  assert.equal(ids[2499], 'i2499');
  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls[0].options.body.fields, ['id']);
  assert.deepEqual(client.calls[0].options.body.folders, ['f1']);
  assert.equal(await client.viewItemIds({ random: true }), null);
});

test('viewItemIds matches subfolders and client-side filters locally', async () => {
  const client = new RecordingClient();
  const rows = [
    { id: 'a', folders: ['parent'], palettes: [] },
    { id: 'b', folders: ['child'] },
    { id: 'c', folders: ['elsewhere'] }
  ];
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: rows.slice(options.body.offset, options.body.offset + options.body.limit), total: rows.length };
  };
  assert.deepEqual(await client.viewItemIds({ folderId: 'parent', folderIds: ['parent', 'child'] }), ['a', 'b']);
  assert.deepEqual(client.calls[0].options.body.fields, ['id', 'folders']);
  client.calls = [];
  const searchRows = [{ id: 'x', name: 'cat', ext: 'png' }, { id: 'y', name: 'cat', ext: 'jpg' }];
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: searchRows.slice(options.body.offset, options.body.offset + options.body.limit), total: searchRows.length };
  };
  assert.deepEqual(await client.viewItemIds({ search: 'cat', ext: ['png'] }), ['x']);
  assert.equal(client.calls[0].path, '/api/v2/item/query');
});

test('selectionSummary reads the inspector fields in chunks of 1000', async () => {
  const client = new RecordingClient();
  const ids = Array.from({ length: 1500 }, (_, index) => `i${index}`);
  client.request = async (path, options = {}) => {
    client.calls.push({ path, options });
    return { data: options.body.ids.map(id => ({ id, name: id === 'i0' ? 'other' : 'same', size: 2, tags: ['t', id], folders: ['f'], star: 3 })) };
  };
  const summary = await client.selectionSummary(ids);
  assert.equal(client.calls.length, 2);
  assert.deepEqual(client.calls[0].options.body.fields, ['id', 'name', 'size', 'star', 'tags', 'folders', 'annotation', 'url']);
  assert.equal(summary.count, 1500);
  assert.equal(summary.size, 3000);
  assert.deepEqual(summary.tags, ['t']);
  assert.deepEqual(summary.folders, ['f']);
  assert.deepEqual(summary.star, { value: 3, mixed: false });
  assert.deepEqual(summary.annotation, { value: '', mixed: false });
  assert.deepEqual(summary.name, { value: '', mixed: true }, 'names differ, so the name field shows 多个名称');
});
