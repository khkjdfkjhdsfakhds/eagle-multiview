'use strict';
// Perf batch 2, item 8: a paged fixture view (offset/limit honoured like the
// hub) and hooks to send items-changed and query-invalidated as main would.
require('./renderer-ui-preload.cjs');
const pad = number => String(number).padStart(4, '0');
const items = Array.from({ length: 1000 }, (_, index) => ({
  id: `g-${pad(index)}`, name: `G ${pad(index)}`, ext: index === 7 ? 'gif' : 'png',
  width: 100, height: 100 + (index % 5) * 20, folders: ['mv-folder'], tags: [], modificationTime: 100000 - index
}));
const clone = value => JSON.parse(JSON.stringify(value));
const probe = window.__gridIncremental = { items, queries: [], itemsChanged: null, queryInvalidated: null };
window.eagleMV.mediaURL = (kind, id) => `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==#${kind}-${id}`;
window.eagleMV.query = async (query = {}) => {
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(500, Math.max(1, Number(query.limit) || 160));
  probe.queries.push({ offset, limit });
  const data = items.slice(offset, offset + limit);
  return { data: clone(data), total: items.length, nextOffset: offset + data.length, hasMore: offset + data.length < items.length };
};
window.eagleMV.onItemsChanged = callback => { probe.itemsChanged = callback; return () => {}; };
window.eagleMV.onQueryInvalidated = callback => { probe.queryInvalidated = callback; return () => {}; };
