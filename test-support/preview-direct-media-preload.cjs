'use strict';
require('./renderer-ui-preload.cjs');
// Audio items whose file:// URL the probe controls (see preview-direct-media-probe.cjs).
const item = (id, ext) => ({ id, name: id, ext, width: 0, height: 0, tags: [], folders: [], duration: 1 });
const items = ['direct', 'nopath', 'slow', 'next', 'missing'].map(id => item(id, 'wav'));
const files = JSON.parse(process.argv.find(arg => arg.startsWith('--eaglemv-test-files='))?.slice('--eaglemv-test-files='.length) || '{}');
window.__fileURLCalls = [];
window.eagleMV.mediaURL = (kind, id) => `eaglemv://${kind}/${id}`;
window.eagleMV.query = async () => ({ data: items, total: items.length, nextOffset: items.length, hasMore: false });
window.eagleMV.fileURL = async id => {
  window.__fileURLCalls.push(id);
  if (id === 'slow') await new Promise(resolve => setTimeout(resolve, 300));
  return files[id] || null;
};
