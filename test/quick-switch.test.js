'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { score, searchStrings, rank, highlight, cartesianProduct } = require('../src/quick-switch.js');

const names = list => list.map(entry => entry.name);

test('names match by Eagle string_score: letters in order, best first', () => {
  assert.equal(score('mountain', 'mountain'), 1);
  assert.equal(score('mountain', 'xyz'), 0);
  assert.equal(score('mountain', 'nm'), 0, 'letters out of order do not match');
  assert.ok(score('mountain', 'mou') > score('mountain', 'mtn'), 'a run from the start beats scattered letters');
  const folders = [{ name: 'Summer Trip' }, { name: 'Mountain' }, { name: 'other' }];
  assert.deepEqual(names(rank(folders, 'mt')), ['Mountain', 'Summer Trip']);
  assert.deepEqual(names(rank(folders, 'MOUN')), ['Mountain'], 'case does not matter');
  assert.deepEqual(names(rank(folders, 'st')), ['Summer Trip'], 'acronyms across words score');
});

test('Chinese names match by their pinyin, full or by initials, and spaces in the keyword are ignored', () => {
  const folders = [{ name: '猫图' }, { name: '动物 猫' }, { name: '貓咪' }, { name: '风景' }];
  assert.deepEqual(names(rank(folders, '猫')), ['猫图', '动物 猫']);
  assert.deepEqual(names(rank(folders, 'mao')), ['猫图', '貓咪', '动物 猫']);
  assert.deepEqual(names(rank(folders, 'mt')), ['猫图']);
  assert.deepEqual(names(rank(folders, 'mao tu')), ['猫图']);
  assert.deepEqual(names(rank(folders, 'fj')), ['风景']);
  // Polyphones offer every reading (行: xing / hang).
  assert.deepEqual(names(rank([{ name: '银行' }], 'yinhang')), ['银行']);
  assert.deepEqual(names(rank([{ name: '行走' }], 'xingzou')), ['行走']);
});

test('accents fold, long names skip pinyin, and an empty keyword keeps the list as it is', () => {
  assert.deepEqual(names(rank([{ name: 'Café' }], 'cafe')), ['Café']);
  const long = '猫'.repeat(30);
  assert.deepEqual(searchStrings(long, 'm'), [long]);
  assert.deepEqual(names(rank([{ name: long }], 'mao')), []);
  const list = [{ name: 'b' }, { name: 'a' }];
  assert.deepEqual(rank(list, ''), list);
  assert.notEqual(rank(list, ''), list, 'a copy, so callers may prepend to it');
});

test('equal scores keep the tree order', () => {
  const list = [{ name: 'ab', id: 1 }, { name: 'ab', id: 2 }, { name: 'ab', id: 3 }];
  assert.deepEqual(rank(list, 'ab').map(entry => entry.id), [1, 2, 3]);
});

test('highlight bolds the keyword letters in order, or gives up when they are not all there', () => {
  assert.deepEqual(highlight('Mountain', 'mt'), [
    { text: 'M', bold: true }, { text: 'oun', bold: false }, { text: 't', bold: true }, { text: 'ain', bold: false }
  ]);
  assert.equal(highlight('猫图', 'mao'), null, 'a pinyin match is shown unbolded');
  assert.deepEqual(highlight('Café', 'e'), [{ text: 'Caf', bold: false }, { text: 'é', bold: true }]);
});

test('pinyin readings are capped at ten combinations, as in Eagle', () => {
  const many = Array.from({ length: 4 }, () => ['a', 'b', 'c']);
  assert.equal(cartesianProduct(many).length, 10);
  assert.deepEqual(cartesianProduct([]), [[]]);
  assert.ok(searchStrings('行行行行', 'x').length <= 11);
});

test('the panel ships with the vendored pinyin table and its licence notice', () => {
  const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const html = read('src/index.html');
  assert.ok(html.indexOf('vendor/pinyinlite_full.min.js') < html.indexOf('quick-switch.js'));
  assert.ok(html.indexOf('quick-switch.js') < html.indexOf('renderer.js'));
  assert.match(read('src/vendor/pinyinlite_full.min.js'), /^\/\*! pinyinlite 1\.2\.1 .*MIT License/);
  assert.match(read('THIRD_PARTY_NOTICES.md'), /pinyinlite/);
  assert.match(read('main.js'), /label: '切换文件夹', accelerator: 'CmdOrCtrl\+J', click: send\('quick-switch'\)/);
});
