'use strict';
// Perf batch 2, item 7: a held mutateSetBatch, so a probe can look at the
// source view while the batch is in flight and then answer it with failures.
require('./renderer-ui-preload.cjs');
const items = [
  ...Array.from({ length: 6 }, (_, index) => ({ id: `s-${index}`, name: `S ${index}`, ext: 'png', width: 10, height: 10, folders: ['mv-folder'], tags: [], modificationTime: 100 - index })),
  ...Array.from({ length: 2 }, (_, index) => ({ id: `d-${index}`, name: `D ${index}`, ext: 'png', width: 10, height: 10, folders: ['eagle-folder'], tags: [], modificationTime: 50 - index }))
];
const clone = value => JSON.parse(JSON.stringify(value));
const probe = window.__batchMove = { batches: [], singles: 0, mutates: [], queries: 0, hold: false, failIds: [], reject: null, release: null };
window.eagleMV.mediaURL = () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
window.eagleMV.query = async (query = {}) => {
  probe.queries += 1;
  const folderId = query.folderId || query.folderIds?.[0] || null;
  const data = folderId ? items.filter(item => item.folders.includes(folderId)) : items;
  return { data: clone(data), total: data.length, nextOffset: data.length, hasMore: false };
};
window.eagleMV.getItem = async id => clone(items.find(item => item.id === id));
window.eagleMV.mutateSet = async () => { probe.singles += 1; throw new Error('per-item mutateSet must not be used'); };
window.eagleMV.mutateSetBatch = async ({ ids, field, add = [], remove = [] }) => {
  probe.batches.push(clone({ ids, field, add, remove }));
  if (probe.hold) await new Promise(resolve => { probe.release = resolve; });
  if (probe.reject) throw new Error(probe.reject);
  return {
    results: ids.map(id => {
      if (probe.failIds.includes(id)) return { id, ok: false, error: { message: 'fixture failure', code: null } };
      const item = items.find(candidate => candidate.id === id);
      const before = clone(item[field] || []);
      item[field] = [...new Set([...before.filter(value => !remove.includes(value)), ...add])];
      return { id, ok: true, item: clone(item), previous: { [field]: before } };
    })
  };
};
window.eagleMV.mutate = async payload => {
  probe.mutates.push(clone(payload));
  Object.assign(items.find(item => item.id === payload.id), clone(payload.patch));
  return { ok: true, item: clone(items.find(item => item.id === payload.id)) };
};
