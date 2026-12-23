'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  selectFolderCards,
  classifyFolderSelection,
  pruneFolderCardSelection
} = require('../src/pane-state');

const isLockedBy = locked => key => locked.has(key);

test('plain, Cmd toggle, and Shift range selection on folder cards match file multi-select semantics', () => {
  const ordered = ['folder:a', 'folder:b', 'folder:locked', 'folder:c', 'shortcut:sc_1', 'folder:d'];
  const isLocked = isLockedBy(new Set(['folder:locked']));

  // Plain click selects one and sets anchor
  let res = selectFolderCards(ordered, [], null, 'folder:b', { isLocked });
  assert.deepEqual([...res.selected], ['folder:b']);
  assert.equal(res.anchor, 'folder:b');
  assert.equal(res.rejected, null);

  // Cmd-click adds non-contiguous item and updates anchor
  res = selectFolderCards(ordered, res.selected, res.anchor, 'shortcut:sc_1', { additive: true, isLocked });
  assert.deepEqual([...res.selected], ['folder:b', 'shortcut:sc_1']);
  assert.equal(res.anchor, 'shortcut:sc_1');

  // Shift-click from anchor (sc_1) back to folder:a skips locked and keeps existing selections
  res = selectFolderCards(ordered, res.selected, res.anchor, 'folder:a', { range: true, isLocked });
  assert.deepEqual([...res.selected].sort(), ['folder:a', 'folder:b', 'folder:c', 'shortcut:sc_1'].sort());
  assert.equal(res.anchor, 'shortcut:sc_1');

  // Shift-click on an already selected card removes it (matches selectItem)
  res = selectFolderCards(ordered, res.selected, res.anchor, 'folder:b', { range: true, isLocked });
  assert.deepEqual([...res.selected].sort(), ['folder:a', 'folder:c', 'shortcut:sc_1'].sort());

  // Cmd-click on selected card removes it, even down to empty
  res = selectFolderCards(ordered, ['folder:a'], 'folder:a', 'folder:a', { additive: true, isLocked });
  assert.deepEqual([...res.selected], []);
  assert.equal(res.anchor, null);
});

test('locked folder cards can be single-selected but refuse Cmd/Shift multi-select cleanly', () => {
  const ordered = ['folder:a', 'folder:locked', 'folder:b'];
  const isLocked = isLockedBy(new Set(['folder:locked']));

  // Single click on locked card is allowed
  let res = selectFolderCards(ordered, [], null, 'folder:locked', { isLocked });
  assert.deepEqual([...res.selected], ['folder:locked']);
  assert.equal(res.rejected, null);

  // Adding another card onto an already-selected locked card is refused without losing selection
  res = selectFolderCards(ordered, res.selected, res.anchor, 'folder:b', { additive: true, isLocked });
  assert.equal(res.rejected, 'locked');
  assert.equal(res.changed, false);
  assert.deepEqual([...res.selected], ['folder:locked']);

  // Starting on unlocked then Cmd/Shift-clicking locked is refused
  res = selectFolderCards(ordered, ['folder:a'], 'folder:a', 'folder:locked', { additive: true, isLocked });
  assert.equal(res.rejected, 'locked');
  assert.deepEqual([...res.selected], ['folder:a']);

  res = selectFolderCards(ordered, ['folder:a'], 'folder:a', 'folder:locked', { range: true, isLocked });
  assert.equal(res.rejected, 'locked');
  assert.deepEqual([...res.selected], ['folder:a']);
});

test('classifyFolderSelection distinguishes empty, real, shortcut, and mixed selections', () => {
  const helpers = {
    shortcutIdOf: key => (key.split('/').at(-1)?.startsWith('shortcut:') ? key.split('/').at(-1).slice(9) : null),
    realFolderIdOf: key => {
      const seg = key.split('/').at(-1);
      if (!seg || seg.startsWith('shortcut:')) return null;
      return seg.startsWith('folder:') ? seg.slice(7) : seg;
    }
  };

  assert.equal(classifyFolderSelection([], helpers).kind, 'empty');

  const real = classifyFolderSelection(['folder:a', 'shortcut:sc_1/folder:b'], helpers);
  assert.equal(real.kind, 'real');
  assert.deepEqual(real.realIds, ['a', 'b']);
  assert.deepEqual(real.shortcutIds, []);

  const shortcuts = classifyFolderSelection(['shortcut:sc_1', 'shortcut:sc_2/shortcut:sc_3'], helpers);
  assert.equal(shortcuts.kind, 'shortcut');
  assert.deepEqual(shortcuts.shortcutIds, ['sc_1', 'sc_3']);
  assert.deepEqual(shortcuts.realIds, []);

  const mixed = classifyFolderSelection(['folder:a', 'shortcut:sc_1'], helpers);
  assert.equal(mixed.kind, 'mixed');
  assert.deepEqual(mixed.realIds, ['a']);
  assert.deepEqual(mixed.shortcutIds, ['sc_1']);
});

test('pruneFolderCardSelection drops disappeared cards while preserving surviving ones', () => {
  const pruned = pruneFolderCardSelection(
    ['folder:a', 'folder:gone', 'shortcut:sc_1'],
    'folder:gone',
    new Set(['folder:a', 'shortcut:sc_1', 'folder:c'])
  );
  assert.deepEqual([...pruned.selected], ['folder:a', 'shortcut:sc_1']);
  assert.equal(pruned.anchor, 'folder:a');
  assert.equal(pruned.changed, true);
});
