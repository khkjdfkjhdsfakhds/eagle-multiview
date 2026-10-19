'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const renderer = fs.readFileSync(path.join(root, 'src', 'renderer.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'src', 'styles.css'), 'utf8');
const indexHTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

test('the preview carries its own rating row', () => {
  assert.ok(indexHTML.includes('id="modalRating"'));
  assert.ok(renderer.includes('function renderPreviewRating(item)'));
  assert.ok(renderer.includes('function ratePreviewItem(rating)'));
  // Repainted from one place, so it can never disagree with the item shown.
  assert.ok(renderer.includes('  renderPreviewRating(item);\n  pingPreviewHUD();'));
  assert.ok(renderer.includes("if (state.previewId) updatePreviewChrome("), 'a rating repaints the row');
  assert.ok(styles.includes('.modal-star.filled { color: #ffce69; }'));
});

test('clicking a lit star clears the rating, as Eagle does', () => {
  assert.ok(renderer.includes("ratePreviewItem(value === Number(event.currentTarget.dataset.rating || 0) ? 0 : value);"));
  assert.ok(renderer.includes("row.dataset.rating = String(rating);"), 'the current rating is readable from the row');
});

test('rating from the preview targets the previewed item, not the selection', () => {
  assert.ok(renderer.includes('if (previewOpen) {\n        ratePreviewItem(rating);\n      } else {'));
  assert.ok(renderer.includes('setSelectionRating({ ids: [state.previewId], rating });'));
});

test('operations that leave items on screen keep the selection', () => {
  // Rating and tag-adding remove nothing from the view, so the selection
  // survives; only failures are singled out, mirroring mutateSelectionSet's
  // keepSelection (which tag *removal* already used — the two were
  // inconsistent). Trash and move still clear, because their items leave;
  // undoing a delete selects the items that came back, as Eagle's 撤销 does.
  // (B2-01: each only applies while the selection is still the one the
  // operation started from — see batch-selection.integration.test.js.)
  const keep = renderer.match(/(?:const next = |settleBatchSelection\(pane, selectionBefore, )outcome\.failed\.length\n\s+\? outcome\.failed\n\s+: idsStillSelectable\(pane, ids\)\)?;/g) || [];
  assert.strictEqual(keep.length, 3, '评分、批量加标签与批量改注释/链接各一处');
  const clears = renderer.match(/settleBatchSelection\(pane, selectionBefore, outcome\.failed\)/g) || [];
  assert.strictEqual(clears.length, 1, '废纸篓仍然清空');
  // A move clears too, unless its items already left this pane as it was
  // sent (hideLeavingItems), which also picked the next item.
  assert.ok(renderer.includes('settleBatchSelection(pane, selectionBefore, outcome.failed.length || !hiddenHere ? outcome.failed : [...selectionBefore]);'));
});

test('preview view options: transparent backing and grayscale', () => {
  assert.ok(indexHTML.includes('id="previewBackground"'));
  assert.ok(indexHTML.includes('id="previewGrayscale"'));
  assert.ok(renderer.includes('function cyclePreviewBackground()'));
  assert.ok(renderer.includes('function togglePreviewGrayscale()'));
  // Four states, cycling, with the button chip showing the current one.
  assert.ok(renderer.includes("{ key: 'none'") && renderer.includes("{ key: 'checker'")
    && renderer.includes("{ key: 'white'") && renderer.includes("{ key: 'black'"));
  assert.ok(renderer.includes('PREVIEW_BACKGROUNDS[(index + 1) % PREVIEW_BACKGROUNDS.length]'));
  // Classes live on the modal, so swapping images keeps the setting.
  assert.ok(renderer.includes("modal.classList.toggle(`bg-${option.key}`, option.key === background)"));
  assert.ok(renderer.includes("modal.classList.toggle('preview-grayscale', grayscale)"));
  // The backing paints the image's own box, not the whole modal.
  assert.ok(styles.includes('.preview-modal.bg-checker .preview-image {'));
  assert.ok(styles.includes('.preview-modal.preview-grayscale .preview-image { filter: grayscale(1); }'));
  assert.ok(!styles.includes('.preview-modal.bg-checker .modal-media'), 'the modal itself must not take the backing');
  // Remembered, and only a known background is restored.
  assert.ok(renderer.includes("const PREVIEW_VIEW_KEY = 'eaglemv.previewView';"));
  assert.ok(renderer.includes('PREVIEW_BACKGROUNDS.some(option => option.key === stored?.background)'));
  // B and G are preview-scoped like S.
  for (const [letter, fn] of [['b', 'cyclePreviewBackground()'], ['g', 'togglePreviewGrayscale()']]) {
    const line = renderer.split('\n').find(text => text.includes(`event.key.toLowerCase() === '${letter}'`) && text.includes('previewOpen'));
    assert.ok(line, `${letter} binding exists`);
    assert.ok(line.includes('!editable') && line.includes('!primaryKey'), `${letter} is plain and not while typing`);
    assert.ok(renderer.includes(`      ${fn};`), `${letter} calls ${fn}`);
  }
});
