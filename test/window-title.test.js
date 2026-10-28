'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { windowTitleForPanes, uniqueWindowTitles } = require('../src/window-title');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('a window is titled after every pane in layout order', () => {
  assert.equal(windowTitleForPanes(['画风']), '画风');
  assert.equal(windowTitleForPanes(['角色参考', '未分类', '全部']), '角色参考 · 未分类 · 全部');
  assert.equal(windowTitleForPanes(['  画风 ', '', null]), '画风');
  assert.equal(windowTitleForPanes([], { fallback: 'Eagle MultiView' }), 'Eagle MultiView');
});

test('the web client keeps the app name after the view names', () => {
  assert.equal(windowTitleForPanes(['画风', '未分类'], { suffix: 'Eagle MultiView' }), '画风 · 未分类 — Eagle MultiView');
  assert.equal(windowTitleForPanes([], { fallback: 'Eagle MultiView', suffix: 'Eagle MultiView' }), 'Eagle MultiView');
});

test('windows with the same title are numbered in the order they were opened', () => {
  assert.deepEqual(uniqueWindowTitles(['画风', '未分类', '画风', '画风']), ['画风', '未分类', '画风 2', '画风 3']);
  assert.deepEqual(uniqueWindowTitles(['全部', '回收站']), ['全部', '回收站']);
});

test('a number never repeats a title another window already has', () => {
  assert.deepEqual(uniqueWindowTitles(['画风', '画风', '画风 2']), ['画风', '画风 3', '画风 2']);
  assert.deepEqual(uniqueWindowTitles(['画风 2', '画风', '画风']), ['画风 2', '画风', '画风 3']);
});

test('the renderer follows pane titles and the main process numbers windows', () => {
  assert.match(html, /<script src="window-title\.js"><\/script>[\s\S]*<script src="renderer\.js"><\/script>/);
  assert.match(renderer, /function renderLocation\(\) \{\n  syncWindowTitle\(\);/);
  assert.match(renderer, /state\.panes\.map\(pane => pane\.viewTitle\)/);
  assert.match(main, /window\.on\('page-title-updated', \(event, title\) => \{\n    event\.preventDefault\(\);/);
  assert.match(main, /windows\.delete\(window\);\n    hub\.removeWatcher\(webContentsId\);\n    refreshWindowTitles\(\);/);
});
