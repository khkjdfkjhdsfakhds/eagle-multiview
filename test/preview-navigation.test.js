'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const renderer = fs.readFileSync(path.join(root, 'src', 'renderer.js'), 'utf8');

test('preview up and down follow the source grid geometry', () => {
  const helper = renderer.slice(
    renderer.indexOf('function previewDirectionalItemId(key)'),
    renderer.indexOf('// --- Preview view options')
  );
  // The open item's card is found in the active source grid, painted or not
  // (a virtual grid knows where it is from its layout).
  assert.ok(helper.includes('itemCardBox(paneId, state.previewId)'),
    'the open item is located in the active source grid');
  assert.ok(helper.includes('gridCardBoxes(paneId, { around: current, folders: false })'),
    'folders are excluded because preview navigation moves only between items');
  assert.ok(helper.includes('directionalBox(gridCardBoxes(paneId, { around: current, folders: false }), current, key)?.id'),
    'vertical preview navigation shares the grid spatial-neighbour rule');
  assert.ok(helper.includes("if (!nextId && key === 'ArrowDown' && state.hasMore)"),
    'moving down can load the next page before retrying');
});

test('plain preview arrows route horizontal and vertical movement separately', () => {
  const handler = renderer.slice(
    renderer.indexOf("document.addEventListener('keydown'"),
    renderer.indexOf('// --- Web access settings')
  );
  assert.ok(handler.includes("['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)"));
  assert.match(handler, /if \(event\.key === 'ArrowLeft'\)\s*\{?\s*movePreview\(-1\);/);
  assert.match(handler, /else if \(event\.key === 'ArrowRight'\)\s*\{?\s*movePreview\(1\);/);
  assert.match(handler, /else\s*\{?\s*movePreviewVertically\(event\.key\);/);
  assert.match(handler, /previewOpen && !editable && !primaryKey && !event\.shiftKey && !event\.altKey/,
    'modified arrow shortcuts must not also move the preview');
});

test('grid and preview use one directional-card ranking rule', () => {
  const ranking = renderer.slice(
    renderer.indexOf('function directionalBox(boxes, current, key)'),
    renderer.indexOf('function gridCardBoxes(')
  );
  assert.ok(ranking.includes("key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1"));
  assert.ok(ranking.includes('Math.abs(primary) + secondary * 2'),
    'nearby candidates in the requested direction are ranked by primary and cross-axis distance');
  assert.ok(renderer.includes('directionalBox(gridCardBoxes(paneId, { around: current }), current, key) || current'),
    'ordinary grid keyboard movement uses the same rule');
});
