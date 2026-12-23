'use strict';
const NO_FOLDER_MOVE_VIEW = { show: () => null, settle: () => {}, revert: () => {} };
window.createSelectedFeatureUI = function ({ api, context, refresh, notify, canStart, cloneSortMemory = () => {}, folderMoves = NO_FOLDER_MOVE_VIEW }) {
  let activeDialog = null;
  let moving = false;
  // Drag-and-drop moves run one after another (dropQueue); the next drag may
  // start while earlier ones are still being confirmed.
  let dropQueue = Promise.resolve();
  let queuedDrops = 0;
  let dropEpoch = 0;
  let dropFailure = '';
  const blockedByDrops = () => {
    if (!queuedDrops) return false;
    notify('文件夹正在移动，请稍候再试');
    return true;
  };
  function element(tag, text, attrs = {}) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }
  function dialog(title) {
    if (activeDialog) return null;
    const previousFocus = document.activeElement;
    const node = element('dialog', '', { class: 'feature-dialog', 'aria-label': title });
    node.append(element('h2', title));
    const status = element('p', '', { role: 'status', class: 'feature-status' });
    const body = element('div', '', { class: 'feature-body' });
    const footer = element('div', '', { class: 'feature-footer' });
    const cancel = element('button', '取消', { type: 'button', 'data-feature-cancel': '' });
    footer.append(cancel); node.append(body, status, footer);
    document.body.append(node); activeDialog = node;
    let onCancel = () => {}, locked = false;
    const close = () => { if (!node.open) return; node.close(); node.remove(); activeDialog = null; previousFocus?.focus?.(); };
    cancel.onclick = () => { if (!locked) { onCancel(); close(); } };
    node.addEventListener('cancel', event => { event.preventDefault(); if (!locked) { onCancel(); close(); } });
    node.showModal();
    return { node, body, footer, cancel, status, close, setCancel: fn => { onCancel = fn; },
      lock: value => { locked = value; cancel.disabled = value; } };
  }
  function walk(folders, parent = null, path = [], out = [], visited = new Set(), locked = false) {
    for (const folder of folders || []) {
      if (visited.has(folder.id)) continue;
      visited.add(folder.id);
      const protectedFolder = locked || Boolean(folder.password);
      out.push({ folder, parent, path: [...path, folder.name].join(' / '), locked: protectedFolder });
      walk(folder.children, folder.id, [...path, folder.name], out, visited, protectedFolder);
    }
    return out;
  }
  // One walk per folder tree, looked up by id. Trees are replaced, never
  // edited in place, so an index stays exact for its tree; a drag consults it
  // on every dragover (a fresh walk of ~5,900 folders took ~1.5 ms each).
  const treeIndexes = new WeakMap();
  function treeIndex(folders) {
    const key = folders || [];
    let index = treeIndexes.get(key);
    if (!index) {
      const entries = walk(key);
      const byId = new Map();
      for (const entry of entries) if (!byId.has(entry.folder.id)) byId.set(entry.folder.id, entry);
      index = { entries, byId };
      treeIndexes.set(key, index);
    }
    return index;
  }
  // The folder itself or one of its descendants.
  function withinFolder(byId, folderId, ancestorId) {
    for (let id = folderId; id; id = byId.get(id)?.parent) if (id === ancestorId) return true;
    return false;
  }
  async function moveFolder(id, target = undefined, frozen = null) {
    if (!api.moveFolder || !canStart() || moving || activeDialog || blockedByDrops()) return;
    const ctx = { ...(frozen || context()) };
    const { entries, byId } = treeIndex(ctx.folders);
    if (!byId.has(id)) return;
    const source = { ...byId.get(id) };
    if (target !== undefined && target !== null && !byId.has(target)) {
      notify('目标文件夹已不存在，请刷新后重新选择。'); return;
    }
    if (frozen?.sourceId === id && Object.hasOwn(frozen, 'sourceParentId')) source.parent = frozen.sourceParentId;
    const excluded = new Set(walk([source.folder]).map(entry => entry.folder.id));
    if (target !== undefined && ((!frozen?.placement && target === source.parent) || excluded.has(target))) return;
    const executeMove = async parentId => {
      if (context().libraryPath !== ctx.libraryPath) throw new Error('资源库已切换，请重新选择。');
      const result = await api.moveFolder({ id, parentId, baseParentId: source.parent, libraryPath: ctx.libraryPath, ...frozen?.placement });
      if (context().libraryPath !== ctx.libraryPath) throw new Error('资源库已切换；移动请求针对原库，请回到原库核对结果。');
      if (result?.conflict) throw new Error('文件夹已在其他窗口移动，请刷新后重新选择目标。');
      if (!result?.ok) throw new Error('Eagle 尚未确认移动结果，请先刷新核对。');
      return result;
    };
    const refreshAfterMove = async result => {
      try { await refresh({ afterFolderMove: true }); }
      catch (error) { notify(`文件夹已移动，但视图刷新失败：${error.message}。请刷新核对，不必重复移动。`, 6000); return; }
      notify(result.noop ? '文件夹已在目标位置' : '文件夹已移动');
    };
    // Dragging already selects the destination. Submit on release without
    // a modal, retaining the same API conflict and readback checks as the menu.
    if (target !== undefined) {
      moving = true;
      try {
        notify('正在移动文件夹…');
        await refreshAfterMove(await executeMove(target));
      } catch (error) { notify(error.message, 6000); }
      finally { moving = false; }
      return;
    }
    const form = dialog('移动文件夹本身'); if (!form) return;
    form.body.append(element('p', '保留文件夹及子文件夹、素材归属，仅更改所属层级。'), element('p', source.path));
    const search = element('input', '', { type: 'search', 'aria-label': '搜索目标文件夹', placeholder: '搜索文件夹名称或完整路径' });
    const label = element('label', '目标文件夹');
    const select = element('select', '', { 'aria-label': '目标文件夹' });
    let selectedTarget = target === undefined ? (source.parent || '') : (target || '');
    const renderTargets = () => {
      const query = search.value.trim().toLocaleLowerCase();
      select.replaceChildren(element('option', '资源库根目录', { value: '' }));
      for (const entry of entries) {
        if (excluded.has(entry.folder.id)) continue;
        const matches = entry.path.toLocaleLowerCase().includes(query);
        if (matches || entry.folder.id === selectedTarget) {
          select.append(element('option', matches ? entry.path : `当前选择：${entry.path}`, { value: entry.folder.id }));
        }
      }
      // Filtering never silently changes the destination to root.
      select.value = selectedTarget;
    };
    const submit = element('button', '移动', { type: 'button', 'data-feature-submit': '' });
    // The current parent is not a move; 移动 waits for another target (F-06).
    const syncSubmit = () => { submit.disabled = !frozen?.placement && select.value === (source.parent || ''); };
    search.addEventListener('input', () => { renderTargets(); syncSubmit(); });
    select.addEventListener('change', () => { selectedTarget = select.value; syncSubmit(); });
    renderTargets(); syncSubmit(); label.append(select); form.body.append(search, label);
    form.footer.append(submit);
    // Return submits from the search box or the list; focus starts in search (F-06).
    for (const field of [search, select]) field.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit.click(); }
    });
    search.focus();
    submit.onclick = async () => {
      if (submit.disabled) return;
      const parentId = select.value || null;
      if (context().libraryPath !== ctx.libraryPath) {
        form.status.textContent = '资源库已切换，请关闭后重新选择。';
        submit.disabled = true; select.disabled = true; search.disabled = true; form.cancel.textContent = '关闭';
        return;
      }
      submit.disabled = true; select.disabled = true; search.disabled = true; form.lock(true);
      form.status.textContent = '正在移动并核对 Eagle 层级…';
      moving = true;
      try {
        const result = await executeMove(parentId);
        form.close();
        await refreshAfterMove(result);
      } catch (error) {
        form.status.textContent = error.message;
        // A fresh source snapshot is required for another move attempt.
        form.lock(false); form.cancel.textContent = '关闭';
      } finally { moving = false; }
    };
  }
  // Eagle's moveFolders: several selected folders to one new parent, each
  // with the same conflict check as one; one inside another moves with it.
  async function moveFolders(ids = []) {
    if (!api.moveFolder || !canStart() || moving || activeDialog || blockedByDrops()) return;
    const ctx = { ...context() };
    const { entries, byId } = treeIndex(ctx.folders);
    const picked = new Set(ids);
    const insidePicked = entry => {
      for (let parent = entry.parent; parent; parent = byId.get(parent)?.parent) {
        if (picked.has(parent)) return true;
      }
      return false;
    };
    const sources = entries.filter(entry => picked.has(entry.folder.id) && !insidePicked(entry));
    if (!sources.length) return;
    if (sources.length === 1) return moveFolder(sources[0].folder.id);
    const excluded = new Set(sources.flatMap(source => walk([source.folder]).map(entry => entry.folder.id)));
    const form = dialog('移动文件夹'); if (!form) return;
    form.body.append(element('p', '保留文件夹及子文件夹、素材归属，仅更改所属层级。'), element('p', `已选定 ${ids.length} 个文件夹`));
    const search = element('input', '', { type: 'search', 'aria-label': '搜索目标文件夹', placeholder: '搜索文件夹名称或完整路径' });
    const label = element('label', '目标文件夹');
    const select = element('select', '', { 'aria-label': '目标文件夹' });
    const parents = new Set(sources.map(source => source.parent || ''));
    let selectedTarget = parents.size === 1 ? [...parents][0] : '';
    const renderTargets = () => {
      const query = search.value.trim().toLocaleLowerCase();
      select.replaceChildren(element('option', '资源库根目录', { value: '' }));
      for (const entry of entries) {
        if (excluded.has(entry.folder.id)) continue;
        const matches = entry.path.toLocaleLowerCase().includes(query);
        if (matches || entry.folder.id === selectedTarget) {
          select.append(element('option', matches ? entry.path : `当前选择：${entry.path}`, { value: entry.folder.id }));
        }
      }
      select.value = selectedTarget;
    };
    const submit = element('button', '移动', { type: 'button', 'data-feature-submit': '' });
    // Nothing to move when every folder already sits there (F-06).
    const syncSubmit = () => { submit.disabled = sources.every(source => (source.parent || '') === select.value); };
    search.addEventListener('input', () => { renderTargets(); syncSubmit(); });
    select.addEventListener('change', () => { selectedTarget = select.value; syncSubmit(); });
    renderTargets(); syncSubmit(); label.append(select); form.body.append(search, label);
    form.footer.append(submit);
    for (const field of [search, select]) field.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); submit.click(); }
    });
    search.focus();
    submit.onclick = async () => {
      if (submit.disabled) return;
      const parentId = select.value || null;
      submit.disabled = true; select.disabled = true; search.disabled = true; form.lock(true);
      form.status.textContent = '正在移动并核对 Eagle 层级…';
      moving = true;
      let moved = 0;
      try {
        for (const source of sources) {
          if ((source.parent || null) === parentId) continue;
          if (context().libraryPath !== ctx.libraryPath) throw new Error('资源库已切换，请重新选择。');
          const result = await api.moveFolder({ id: source.folder.id, parentId, baseParentId: source.parent, libraryPath: ctx.libraryPath });
          if (result?.conflict) throw new Error(`“${source.folder.name}”已在其他窗口移动，请刷新后重新选择目标。`);
          if (!result?.ok) throw new Error('Eagle 尚未确认移动结果，请先刷新核对。');
          moved += 1;
        }
        form.close();
        try { await refresh({ afterFolderMove: true }); } catch (error) { notify(`文件夹已移动，但视图刷新失败：${error.message}。请刷新核对，不必重复移动。`, 6000); return; }
        notify(`已移动 ${moved} 个文件夹`);
      } catch (error) {
        form.status.textContent = moved ? `已移动 ${moved} 个；${error.message}` : error.message;
        form.lock(false); form.cancel.textContent = '关闭';
      } finally { moving = false; }
    };
  }
  // Eagle itself has no folder copy. MultiView's copies the whole subtree and
  // the API cannot delete folders afterwards, so every copy asks first and
  // says how much it will create (F-03). Without a target (the context menu)
  // the dialog also picks the destination.
  async function copyFolder(id, target = undefined, frozen = null, placement = null) {
    if (!api.copyFolder || !canStart() || moving || activeDialog || blockedByDrops()) return;
    const ctx = { ...(frozen || context()) };
    const { entries, byId } = treeIndex(ctx.folders);
    const source = byId.get(id);
    if (!source) return;
    if (target !== undefined && target !== null && !byId.has(target)) {
      notify('目标文件夹已不存在，请刷新后重新选择。'); return;
    }
    const excluded = new Set(walk([source.folder]).map(entry => entry.folder.id));
    if (target !== undefined && excluded.has(target)) { notify('不能复制到自身或其子文件夹。'); return; }
    const form = dialog('复制文件夹'); if (!form) return;
    form.body.append(element('p', source.path));
    let select = null, search = null;
    if (target === undefined) {
      search = element('input', '', { type: 'search', 'aria-label': '搜索目标文件夹', placeholder: '搜索文件夹名称或完整路径' });
      const label = element('label', '复制到');
      select = element('select', '', { 'aria-label': '复制到' });
      let selectedTarget = source.parent || '';
      const renderTargets = () => {
        const query = search.value.trim().toLocaleLowerCase();
        select.replaceChildren(element('option', '资源库根目录', { value: '' }));
        for (const entry of entries) {
          if (excluded.has(entry.folder.id)) continue;
          const matches = entry.path.toLocaleLowerCase().includes(query);
          if (matches || entry.folder.id === selectedTarget) {
            select.append(element('option', matches ? entry.path : `当前选择：${entry.path}`, { value: entry.folder.id }));
          }
        }
        select.value = selectedTarget;
      };
      search.addEventListener('input', renderTargets);
      select.addEventListener('change', () => { selectedTarget = select.value; });
      renderTargets(); label.append(select); form.body.append(search, label);
    } else {
      const targetPath = target === null ? '资源库根目录' : entries.find(entry => entry.folder.id === target).path;
      const anchor = placement && entries.find(entry => entry.folder.id === placement.anchorId)?.folder.name;
      form.body.append(element('p', `复制到：${targetPath}${anchor ? `（放在“${anchor}”${placement.position === 'before' ? '之前' : '之后'}）` : ''}`));
    }
    const summary = element('p', '正在统计要复制的内容…', { 'data-copy-summary': '' });
    form.body.append(summary, element('p', '复制无法在 MultiView 中撤销：Eagle 接口不能删除文件夹，多余的副本需要在 Eagle 中手动删除。'));
    const submit = element('button', '复制', { type: 'button', 'data-feature-submit': '' });
    submit.disabled = true; form.footer.append(submit);
    // Return must never start a copy on its own.
    if (target !== undefined) form.cancel.focus();
    let plan = null;
    Promise.resolve(api.copyFolderPlan
      ? api.copyFolderPlan({ sourceId: id, parentId: null, libraryPath: ctx.libraryPath })
      : { ok: true, folderCount: excluded.size, itemCount: null }).then(result => {
      if (!form.node.isConnected || !result?.ok) return;
      plan = result;
      summary.textContent = `将复制 ${result.folderCount} 个文件夹${result.itemCount === null ? '' : `、${result.itemCount} 个素材`}，连同子文件夹层级、排序、置顶、封面和标签。`;
      submit.disabled = false;
    }, error => {
      if (form.node.isConnected) summary.textContent = `无法统计要复制的内容：${error.message}`;
    });
    submit.onclick = async () => {
      if (submit.disabled || !plan) return;
      const parentId = select ? (select.value || null) : target;
      if (context().libraryPath !== ctx.libraryPath) {
        form.status.textContent = '资源库已切换，请关闭后重新选择。';
        submit.disabled = true; form.cancel.textContent = '关闭';
        return;
      }
      submit.disabled = true; form.lock(true);
      if (select) { select.disabled = true; search.disabled = true; }
      form.status.textContent = '正在复制，完成前请勿关闭窗口…';
      moving = true;
      try {
        const result = await api.copyFolder({ sourceId: id, parentId, libraryPath: ctx.libraryPath,
          ...(placement && parentId === target ? { anchorId: placement.anchorId, position: placement.position } : {}) });
        if (!result?.ok) throw new Error('Eagle 尚未确认复制结果，请先刷新核对。');
        form.close();
        // The copies keep the sorts MultiView remembers for their sources.
        cloneSortMemory(ctx.libraryPath, result.folderMap);
        try { await refresh(); }
        catch (error) { notify(`文件夹已复制，但视图刷新失败：${error.message}。请刷新核对。`, 6000); return; }
        notify(`已复制 ${result.folderCount} 个文件夹和 ${result.copiedItems} 个素材${result.placed === false ? '；未能放到指定位置' : ''}`);
      } catch (error) {
        // The copy may be half done; never offer a one-click retry.
        form.status.textContent = error.message;
        form.lock(false); form.cancel.textContent = '关闭';
      } finally { moving = false; }
    };
  }
  // Sidebar order of a set of folders (Eagle sorts dragged folders by where
  // they sit on screen before moving them).
  function sidebarOrder(ctx, ids) {
    const wanted = new Set(ids), rank = new Map();
    const visited = new Set();
    const visit = (folders, parentId) => {
      for (const folder of ctx.folderOrder ? ctx.folderOrder(parentId, folders) : folders || []) {
        if (visited.has(folder.id)) continue;
        visited.add(folder.id);
        if (wanted.has(folder.id)) rank.set(folder.id, rank.size);
        if (rank.size === wanted.size) return;
        visit(folder.children, folder.id);
      }
    };
    visit(ctx.folders, null);
    return [...ids].sort((a, b) => rank.get(a) - rank.get(b));
  }
  // A drop moves at once, as in Eagle: the tree shows the result before the
  // request goes out (folderMoves.show) and puts it back if Eagle does not
  // confirm it. Drops queue behind each other; each one's source parents were
  // read from the tree as it showed the earlier ones, which is what Eagle has
  // once they are confirmed. After a failure the drops still waiting are
  // dropped too rather than sent against a tree that never happened.
  function dropFolders(payload, target, ctx) {
    const ids = payload.ids || [payload.id];
    const baseParentIds = payload.baseParentIds || [payload.baseParentId];
    const placement = target.placement || null;
    const view = folderMoves.show({ ids, baseParentIds, parentId: target.parentId, anchorId: placement?.anchorId ?? null,
      position: placement?.position ?? null, targetSiblingIds: placement?.targetSiblingIds ?? null });
    const epoch = dropEpoch;
    queuedDrops += 1;
    notify('正在移动文件夹…');
    const run = dropQueue.then(async () => {
      if (epoch !== dropEpoch) {
        folderMoves.revert(view);
        notify(`${dropFailure}；之后的移动已取消`, 6000);
        return;
      }
      try {
        if (context().libraryPath !== ctx.libraryPath) throw new Error('资源库已切换，请重新选择。');
        const request = { parentId: target.parentId, libraryPath: ctx.libraryPath, ...placement };
        const result = ids.length === 1
          ? await api.moveFolder({ id: ids[0], baseParentId: baseParentIds[0], ...request })
          : await api.moveFolders({ ids, baseParentIds, ...request });
        if (context().libraryPath !== ctx.libraryPath) throw new Error('资源库已切换；移动请求针对原库，请回到原库核对结果。');
        if (result?.conflict) {
          const name = ids.length > 1 && treeIndex(ctx.folders).byId.get(result.id)?.folder.name;
          throw new Error(name ? `“${name}”已在其他窗口移动，请刷新后重新选择目标。` : '文件夹已在其他窗口移动，请刷新后重新选择目标。');
        }
        if (!result?.ok) throw new Error('Eagle 尚未确认移动结果，请先刷新核对。');
        folderMoves.settle(view);
        notify(result.noop ? '文件夹已在目标位置' : ids.length > 1 ? `已移动 ${ids.length} 个文件夹` : '文件夹已移动');
      } catch (error) {
        dropEpoch += 1;
        dropFailure = error.message;
        folderMoves.revert(view);
        notify(error.message, 6000);
      }
    }).finally(() => { queuedDrops -= 1; });
    dropQueue = run;
    return run;
  }
  const { FOLDER_TYPE, folderDragKind, readShortcutDrag, writeShortcutDrag } = window.EagleMVDragDrop;
  let dragAttached = false;
  let activeFolderDrag = null;
  let activeShortcutDrag = null;
  let shortcutHover = null;
  let highlighted = null;
  let highlightedFeedback = '';
  let dragHint = null;
  const clearFeedback = () => {
    highlighted?.removeAttribute('data-folder-node-drop');
    highlighted?.removeAttribute('data-manual-drop');
    highlighted = null;
    highlightedFeedback = '';
    shortcutHover = null;
    dragHint?.remove();
    dragHint = null;
  };
  // Writes only when the target or its look changes: a dragover fires many
  // times a second, and every attribute write forced the next read to lay
  // the page out again.
  const showFeedback = (node, attribute, value) => {
    const key = `${node.dataset.folderInstanceKey || ''}|${attribute}=${value}`;
    if (highlighted === node && highlightedFeedback === key) return;
    clearFeedback();
    highlighted = node; highlightedFeedback = key;
    node.setAttribute(attribute, value);
  };
  const showDragHint = reason => {
    if (!reason) { dragHint?.remove(); dragHint = null; return; }
    if (!dragHint) {
      dragHint = element('div', '', { class: 'folder-drop-hint', role: 'status' });
      document.body.append(dragHint);
    }
    if (dragHint.textContent !== reason) dragHint.textContent = reason;
  };
  function edgeAt(event, node) {
    const vertical = node.matches('.folder-row');
    const rect = node.getBoundingClientRect();
    const point = vertical ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
    return { position: point <= .25 ? 'before' : point >= .75 ? 'after' : null, orientation: vertical ? 'vertical' : 'horizontal' };
  }
  function attachFolderDrag() {
    if (dragAttached) return;
    dragAttached = true;
    const treeRowAt = (x, y) => document.elementFromPoint(x, y)?.closest?.('#folderTree .folder-row[data-folder-instance-key]') || null;
    // The row ending at most 20px above the pointer. Rows of every depth reach
    // the tree's right edge and stack without gaps, so probing that edge finds
    // it without measuring every row (a fully expanded tree has ~6,000).
    const rowEndingAbove = event => {
      const x = document.querySelector('#folderTree').getBoundingClientRect().right - 2;
      const under = treeRowAt(x, event.clientY);
      const row = under ? treeRowAt(x, under.getBoundingClientRect().top - 1) : treeRowAt(x, event.clientY - 20);
      if (!row) return null;
      const rect = row.getBoundingClientRect();
      return rect.height && event.clientY >= rect.bottom && event.clientY <= rect.bottom + 20 ? row : null;
    };
    const destination = (event, ctx, kind, realSource) => {
      const shortcutDrag = kind === 'shortcut';
      let node = event.target.closest?.('[data-folder-instance-key], [data-folder-node-id], [data-folder-node-root], [data-crumb-folder-id], [data-crumb-root]');
      if (!node && shortcutDrag) {
        if (event.target.closest?.('.folder-row, .item-card, button, input, select, textarea, a, dialog, .context-menu')) return null;
        const tree = event.target.closest?.('#folderTree, .sidebar');
        if (tree) return { node: tree, parentId: null };
        const grid = event.target.closest?.('.grid-scroller');
        const pane = grid?.closest('.content-pane[data-pane-id]');
        const view = pane && ctx.paneDropView?.(pane.dataset.paneId);
        if (!view) return null;
        return { node: pane, parentId: view.id ?? null, destinationTrail: view.shortcutTrail };
      }
      // The space immediately below the final visible child is its after slot.
      if (!node && event.target.closest?.('#folderTree')) node = rowEndingAbove(event);
      if (!node) {
        const pane = event.target.closest?.('.content-pane[data-pane-id]');
        if (!pane) return null;
        const parentId = ctx.paneDestination?.(pane.dataset.paneId);
        return parentId === undefined ? null : { node: pane, parentId };
      }
      if (node.dataset.shortcutId || shortcutDrag && node.dataset.folderInstanceKey) {
        const shortcutTarget = ctx.folderDropTargetId?.(node);
        if (!shortcutTarget) return { node, reason: ctx.folderDropReason?.(node) || '目标文件夹已失效，请重新选择' };
        const { position, orientation } = edgeAt(event, node);
        if (position) {
          return { node, orientation, ...ctx.shortcutSiblingDrop(node, position, shortcutDrag ? null : realSource || {}) };
        }
        return { node, parentId: shortcutTarget, destinationTrail: ctx.folderDropTrail?.(node) };
      }
      if (node.dataset.shortcutTrail && !ctx.folderDropTargetId?.(node)) return null;
      const parentId = node.hasAttribute('data-folder-node-root') || node.hasAttribute('data-crumb-root')
        ? null : node.dataset.crumbFolderId || node.dataset.folderNodeId;
      if (node.matches('.folder-row[data-folder-node-id], .folder-card[data-folder-node-id]')) {
        const { position, orientation } = edgeAt(event, node);
        if (position) {
          if (node.matches('.folder-card')) {
            const edgeReason = ctx.realCardEdgeReason?.(node);
            if (edgeReason) return { node, orientation, reason: edgeReason };
          }
          const { byId } = treeIndex(ctx.folders);
          const entry = byId.get(parentId);
          if (!entry) return null;
          const rawSiblings = entry.parent === null ? ctx.folders : byId.get(entry.parent)?.folder.children || [];
          const siblings = ctx.folderOrder ? ctx.folderOrder(entry.parent, rawSiblings) : rawSiblings;
          return { node, orientation, parentId: entry.parent, placement: { anchorId: parentId,
            position, targetSiblingIds: siblings.map(folder => folder.id),
            baseSiblingIds: rawSiblings.map(folder => folder.id) } };
        }
      }
      return { node, parentId, destinationTrail: ctx.folderDropTrail?.(node) };
    };
    const allowed = (payload, destination, ctx, { copy = false } = {}) => {
      const target = destination.parentId;
      if (!payload || payload.libraryPath !== ctx.libraryPath) return false;
      const { byId } = treeIndex(ctx.folders);
      if (target !== null && (!byId.has(target) || byId.get(target).locked)) return false;
      if (payload.ids) {
        // Several folders (Eagle's moveFolders*): never onto or into one of
        // them, never as their own sibling anchor, and not where all already
        // are. MultiView's Option copy takes one folder only.
        if (copy || !payload.ids.every(id => byId.has(id) && !byId.get(id).locked)) return false;
        if (destination.placement && payload.ids.includes(destination.placement.anchorId)) return false;
        if (!destination.placement && payload.ids.every(id => byId.get(id).parent === target)) return false;
        return !payload.ids.some(id => withinFolder(byId, target, id));
      }
      const source = byId.get(payload.id);
      // A copy may land right next to its source; a move onto itself is a no-op.
      if (!source || source.locked || (!copy && !destination.placement && target === payload.baseParentId)
        || (!copy && destination.placement?.anchorId === payload.id)) return false;
      return !withinFolder(byId, target, source.folder.id);
    };
    document.addEventListener('dragstart', event => {
      activeFolderDrag = null;
      activeShortcutDrag = null;
      clearFeedback();
      const shortcut = event.target.closest?.('[data-shortcut-id][data-folder-instance-key]');
      if (shortcut && event.dataTransfer) {
        event.stopImmediatePropagation();
        const ctx = context();
        const blocked = ctx.shortcutDragBlockReason?.(shortcut);
        if (blocked) {
          event.preventDefault();
          notify(blocked);
          return;
        }
        const source = ctx.shortcutDragSource?.(shortcut);
        if (!source || !api.moveFolderShortcut || activeDialog || moving || !canStart()) {
          event.preventDefault();
          if (!source) notify(ctx.folderDropReason?.(shortcut) || '快捷方式正在更新，请重新拖动');
          return;
        }
        activeShortcutDrag = source;
        ctx.onFolderDragCount?.(source.shortcutIds?.length || 1);
        writeShortcutDrag(event.dataTransfer, source);
        return;
      }
      const sourceNode = event.target.closest?.('[data-folder-node-id]');
      if (!sourceNode || !event.dataTransfer) return;
      const ctx = context();
      const { byId } = treeIndex(ctx.folders);
      const source = byId.get(sourceNode.dataset.folderNodeId);
      if (!source || source.locked || !ctx.libraryPath || activeDialog || moving || !canStart()) { event.preventDefault(); return; }
      activeFolderDrag = { id: source.folder.id, libraryPath: ctx.libraryPath, baseParentId: source.parent };
      // A tree row or grid card that is one of the selected folders drags them all,
      // minus any inside another selected one (it travels with that one), as Eagle.
      const fromTreeRow = Boolean(sourceNode.matches?.('.folder-row'));
      const fromGridCard = Boolean(sourceNode.matches?.('.folder-card'));
      const mixedSelection = fromTreeRow
        ? ctx.mixedFolderSelection
        : fromGridCard
          ? ctx.gridMixedFolderSelection?.(sourceNode)
          : false;
      const rawSelection = fromTreeRow
        ? ctx.folderSelection
        : fromGridCard
          ? ctx.gridFolderSelection?.(sourceNode)
          : null;
      const selection = (rawSelection || []).filter(id => byId.has(id));
      if (mixedSelection && selection.includes(source.folder.id) && (fromTreeRow || fromGridCard)) {
        activeFolderDrag = null;
        event.preventDefault();
        notify('请分别选择真实文件夹或快捷方式');
        return;
      }
      if (selection.length > 1 && selection.includes(source.folder.id)
        && (sourceNode.matches?.('.folder-node > .folder-row') || fromGridCard)) {
        const picked = new Set(selection);
        const outer = selection.filter(id => { for (let parent = byId.get(id).parent; parent; parent = byId.get(parent)?.parent) if (picked.has(parent)) return false; return true; });
        if (outer.length === 1 && outer[0] !== source.folder.id) {
          const lead = byId.get(outer[0]);
          if (lead && !lead.locked) {
            activeFolderDrag = { id: lead.folder.id, libraryPath: ctx.libraryPath, baseParentId: lead.parent };
          }
        } else if (api.moveFolders && outer.length > 1) {
          const ids = fromTreeRow ? sidebarOrder(ctx, outer) : outer;
          Object.assign(activeFolderDrag, { ids, baseParentIds: ids.map(id => byId.get(id).parent) });
        }
      }
      ctx.onFolderDragCount?.(activeFolderDrag.ids?.length || 1);
      event.dataTransfer.setData(FOLDER_TYPE, JSON.stringify(activeFolderDrag));
      event.dataTransfer.effectAllowed = 'copyMove';
      // Only logical-folder drags are captured. Existing item/native-file
      // drag and import handlers receive all their original events unchanged.
      event.stopImmediatePropagation();
    }, true);
    document.addEventListener('dragover', event => {
      const kind = folderDragKind(event.dataTransfer);
      if (!kind) return;
      event.preventDefault(); event.stopImmediatePropagation();
      // Reads (the target and its rect) come before any write.
      const ctx = context();
      const target = destination(event, ctx, kind, event.altKey ? null : activeFolderDrag);
      if (!target) { clearFeedback(); event.dataTransfer.dropEffect = 'none'; return; }
      // Cross-window drag data can be protected until drop, so validate it
      // there; same-window drags can already exclude self and descendants.
      const reason = target.reason || (kind === 'shortcut' ? ctx.shortcutDragReason(activeShortcutDrag, target.parentId, target.placement)
        : target.node.dataset.shortcutId && activeFolderDrag && activeFolderDrag.libraryPath !== ctx.libraryPath
          ? '无法跨资源库移动文件夹' : '');
      const valid = !reason && !moving && !activeDialog && (kind === 'shortcut'
        ? Boolean(api.moveFolderShortcut && ctx.connected)
        : canStart() && (!activeFolderDrag || allowed(activeFolderDrag, target, ctx, { copy: event.altKey })));
      if (valid && target.placement) showFeedback(target.node, 'data-manual-drop', `${target.orientation || 'vertical'}-${target.placement.position}`);
      else showFeedback(target.node, 'data-folder-node-drop', valid ? 'allowed' : 'blocked');
      showDragHint(valid ? '' : reason);
      if (kind === 'shortcut') {
        shortcutHover = valid ? target : null;
        event.dataTransfer.dropEffect = valid ? 'move' : 'none';
      } else {
        event.dataTransfer.dropEffect = valid ? (event.altKey ? 'copy' : 'move') : 'none';
      }
    }, true);
    document.addEventListener('dragleave', event => {
      if (!folderDragKind(event.dataTransfer)) return;
      if (highlighted && !highlighted.contains(event.relatedTarget)) clearFeedback();
      event.stopImmediatePropagation();
    }, true);
    document.addEventListener('drop', event => {
      const kind = folderDragKind(event.dataTransfer);
      if (!kind) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const hovered = shortcutHover;
      clearFeedback();
      if (kind === 'shortcut') {
        activeShortcutDrag = null;
        const source = readShortcutDrag(event.dataTransfer);
        const ctx = context();
        const target = destination(event, ctx, kind);
        const reason = target?.reason || (source && target ? ctx.shortcutDragReason(source, target.parentId, target.placement) : '拖放位置已失效，请重新拖动');
        if (reason) { notify(reason); return; }
        if (!api.moveFolderShortcut || moving || activeDialog || !canStart()) return;
        const confirmed = hovered?.node === target.node && hovered.placement?.position === target.placement?.position
          ? hovered : target;
        setTimeout(() => Promise.resolve().then(() => ctx.moveShortcut(source, confirmed))
          .catch(error => notify(error.message, 4500)), 0);
        return;
      }
      let payload;
      try { payload = JSON.parse(event.dataTransfer.getData(FOLDER_TYPE)); } catch { activeFolderDrag = null; return; }
      activeFolderDrag = null;
      const validParent = value => value === null || typeof value === 'string';
      if (typeof payload?.id !== 'string' || !validParent(payload.baseParentId) ||
          (payload.ids !== undefined && !(Array.isArray(payload.ids) && payload.ids.length > 1 && payload.ids.every(id => typeof id === 'string')
            && Array.isArray(payload.baseParentIds) && payload.baseParentIds.length === payload.ids.length && payload.baseParentIds.every(validParent)
            && api.moveFolders))) return;
      const ctx = context(), target = destination(event, ctx, kind, event.altKey ? {} : payload);
      if (target?.reason) { notify(target.reason); return; }
      if (!target || !allowed(payload, target, ctx, { copy: event.altKey })) {
        if (target?.node.dataset.shortcutId) notify(payload.libraryPath !== ctx.libraryPath
          ? '无法跨资源库移动文件夹' : '无法将真实文件夹拖到这个快捷方式位置');
        return;
      }
      // Release submits once; hover never writes. The source parents remain
      // frozen from dragstart rather than silently rebasing a concurrent move.
      const copy = event.altKey;
      if (!copy && (moving || activeDialog || !canStart())) return;
      // After the drag has ended: the move redraws the tree under the source row.
      setTimeout(() => {
        const current = context();
        const projected = target.node.dataset.shortcutId || target.node.dataset.shortcutTrail;
        if (ctx.libraryPath !== current.libraryPath || (projected && (!current.folderDropTargetId?.(target.node)
          || (!target.placement && current.folderDropTargetId(target.node) !== target.parentId)))) {
          notify('拖放位置已失效，请重新拖动');
          return;
        }
        if (copy) copyFolder(payload.id, target.parentId, ctx, target.placement).catch(error => notify(error.message));
        else dropFolders(payload, target, ctx);
      }, 0);
    }, true);
    document.addEventListener('dragend', event => {
      if (!activeFolderDrag && !activeShortcutDrag && !folderDragKind(event.dataTransfer)) return;
      clearFeedback(); activeFolderDrag = null; activeShortcutDrag = null;
      event.stopImmediatePropagation();
    }, true);
  }
  return { moveFolder, moveFolders, copyFolder, attachFolderDrag, clearFolderDragFeedback: clearFeedback,
    setExternalFolderDrag: payload => { activeFolderDrag = payload || null; } };
};
