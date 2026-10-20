'use strict';
// A paged fixture view for the virtual grid probes (perf item 13): mixed
// aspect ratios (portraits, panoramas, squares, clamped extremes) and names
// in Latin, CJK, emoji and Devanagari, whose fonts have different line boxes.
require('./renderer-ui-preload.cjs');
const pad = number => String(number).padStart(5, '0');
const count = Number(process.env.EAGLEMV_VIRTUAL_COUNT || 1200);
const sizes = [[100, 100], [300, 200], [200, 300], [1000, 150], [120, 800], [160, 90], [90, 160], [400, 410], [640, 480], [33, 777]];
const scripts = index => [`V ${pad(index)}`, `素材 ${pad(index)}`, `🎨 ${pad(index)}`, `नमस्ते ${pad(index)}`][index % 4];
const items = Array.from({ length: count }, (_, index) => {
  const [width, height] = sizes[(index * 7 + (index >> 3)) % sizes.length];
  const name = process.env.EAGLEMV_VIRTUAL_NAMES === 'latin' ? `V ${pad(index)}` : scripts(index);
  return {
    id: `v-${pad(index)}`, name, ext: index === 7 ? 'gif' : 'png', width, height, size: 1000 + index,
    folders: ['mv-folder'], tags: index % 5 ? [] : ['风景', 'tag ' + index], star: index % 6,
    modificationTime: 1e9 - index, btime: 1e9 - index
  };
});
const clone = value => JSON.parse(JSON.stringify(value));
window.__virtualGrid = { items };
window.eagleMV.mediaURL = (kind, id) => `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==#${kind}-${id}`;
window.eagleMV.query = async (query = {}) => {
  const offset = Math.max(0, Number(query.offset) || 0);
  const limit = Math.min(500, Math.max(1, Number(query.limit) || 160));
  const data = items.slice(offset, offset + limit);
  return { data: clone(data), total: items.length, nextOffset: offset + data.length, hasMore: offset + data.length < items.length };
};
