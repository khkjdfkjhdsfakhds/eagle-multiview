'use strict';
require('./renderer-ui-preload.cjs');
// Items whose original arrives late (see preview-thumbnail-first-probe.cjs).
const item = (id, ext, width, height, extra = {}) => ({ id, name: id, ext, width, height, tags: [], folders: [], ...extra });
const items = [
  item('small', 'png', 400, 300),
  item('large', 'png', 2400, 1600),
  item('nothumb', 'jpg', 400, 300),
  item('broken', 'png', 400, 300),
  item('anim', 'gif', 400, 300),
  item('rotated', 'jpg', 400, 300, { orientation: 6 }),
  // Over the prefetch size guard, so only opening it fetches the original.
  item('late', 'png', 400, 300, { size: 100 * 1024 * 1024 })
];
window.eagleMV.mediaURL = (kind, id) => `eaglemv://${kind}/${id}`;
window.eagleMV.query = async () => ({ data: items, total: items.length, nextOffset: items.length, hasMore: false });
