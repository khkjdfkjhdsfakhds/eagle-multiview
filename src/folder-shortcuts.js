(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(() => require('./manual-order-ui'));
  else root.EagleMVFolderShortcuts = factory(() => root.EagleMVManualOrder);
})(globalThis, function (manualOrder) {
  'use strict';

  const reserved = new Set(['__proto__', 'constructor', 'prototype']);
  const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !reserved.has(id);
  const safeEndpoint = id => id === null || safeId(id);
  const safeRevision = value => Number.isSafeInteger(value) && value >= 0;
  const folderInstanceKey = (id, prefix) => prefix ? `${prefix}/folder:${id}` : `folder:${id}`;
  const shortcutInstanceKey = (id, prefix) => prefix ? `${prefix}/shortcut:${id}` : `shortcut:${id}`;
  const siblingKey = entry => entry.shortcut ? shortcutInstanceKey(entry.shortcut.id) : folderInstanceKey(entry.folder.id);
  const clipboardMarkerPrefix = 'eaglemv-folder-shortcut:v1:';

  function isClipboardMarker(value) {
    if (typeof value !== 'string' || !value.startsWith(clipboardMarkerPrefix)) return false;
    const token = value.slice(clipboardMarkerPrefix.length);
    return token.length > 0 && token.length <= 128 && !/[^A-Za-z0-9_-]/.test(token);
  }

  function markerFromPaste(event) {
    const data = event.clipboardData;
    if (!event.isTrusted || !data || data.files.length || data.types.length !== 1
      || data.types[0] !== 'text/plain') return null;
    const text = data.getData('text/plain');
    return isClipboardMarker(text) ? text : null;
  }

  function normalizeTrail(trail) {
    if (!Array.isArray(trail) || !trail.some(segment => segment?.type === 'shortcut')) return null;
    if (!trail.every(segment => safeId(segment?.id) && (segment.type === 'folder'
      || (segment.type === 'shortcut' && segment.id.startsWith('sc_'))))) return null;
    return trail.map(({ type, id }) => ({ type, id }));
  }

  function trailKey(trail) {
    const firstShortcut = trail?.findIndex(segment => segment.type === 'shortcut') ?? -1;
    return firstShortcut < 0 ? '' : trail.slice(firstShortcut).map(({ type, id }) => `${type}:${id}`).join('/');
  }

  function acceptsSnapshot(scope, snapshot) {
    return Boolean(snapshot && scope.libraryPath && scope.libraryPath === snapshot.libraryPath
      && (!scope.hubInstance || scope.hubInstance === snapshot.hubInstance)
      && safeRevision(snapshot.revision) && Array.isArray(snapshot.shortcuts)
      && (snapshot.libraryEpoch ?? 0) >= (scope.snapshot?.libraryEpoch ?? 0)
      && (!scope.snapshot || snapshot.revision >= scope.snapshot.revision));
  }

  function validRecord(record, revision) {
    return Boolean(record && safeId(record.id) && record.id.startsWith('sc_') && safeId(record.targetFolderId)
      && safeEndpoint(record.parentId) && safeEndpoint(record.beforeFolderId)
      && safeRevision(record.createdRevision) && record.createdRevision > 0
      && safeRevision(record.modifiedRevision) && record.modifiedRevision >= record.createdRevision
      && record.modifiedRevision <= revision);
  }

  function buildModel(folders, records = []) {
    const canonical = new Map();
    const edges = new Map();
    const activeEdges = new Map();
    const incomingShortcuts = new Map();
    const status = new Map();
    const byParent = new Map();
    const stack = (folders || []).slice().reverse().map(folder => ({ folder, parentId: null }));
    while (stack.length) {
      const { folder, parentId } = stack.pop();
      if (!safeId(folder?.id) || canonical.has(folder.id)) continue;
      const locked = Boolean(folder.password || canonical.get(parentId)?.locked);
      canonical.set(folder.id, { folder, parentId, locked });
      if (!edges.has(parentId)) edges.set(parentId, []);
      edges.get(parentId).push(folder.id);
      for (let i = (folder.children?.length || 0) - 1; i >= 0; i -= 1) {
        stack.push({ folder: folder.children[i], parentId: folder.id });
      }
    }

    function reachable(from, neighbors, stopAt) {
      const pending = from.slice().reverse();
      const visited = new Set();
      while (pending.length) {
        const id = pending.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        if (id === stopAt) break;
        for (const next of neighbors(id)) pending.push(next);
      }
      return visited;
    }

    function* childrenOf(id) {
      yield* edges.get(id) || [];
      yield* activeEdges.get(id) || [];
    }

    function createsCycle(targetId, parentId) {
      return reachable([targetId], childrenOf, parentId).has(parentId);
    }

    function folderScope(ids, { descendants = false, shortcuts = true } = {}) {
      const roots = ids.filter(id => canonical.has(id));
      return [...(descendants
        ? reachable(roots, shortcuts ? childrenOf : id => edges.get(id) || [])
        : new Set(roots))];
    }

    function evaluate(targetId, parentId, hasCycle = createsCycle) {
      const target = canonical.get(targetId);
      const parent = canonical.get(parentId);
      if (!target) return { kind: 'broken-target', reason: '原文件夹已失效' };
      if (parentId !== null && !parent) return { kind: 'broken-parent', reason: '挂载文件夹已失效' };
      if (target.locked || parent?.locked) return { kind: 'locked', reason: '受密码保护' };
      if (targetId === parentId) return { kind: 'conflict', reason: '同一文件夹' };
      if (target.parentId === parentId) return { kind: 'conflict', reason: '目标已是直属子文件夹' };
      if (activeEdges.get(parentId)?.has(targetId)) return { kind: 'conflict', reason: '已有同一快捷方式' };
      if (parentId !== null && hasCycle(targetId, parentId)) return { kind: 'conflict', reason: '会形成循环' };
      return { ok: true, kind: 'active' };
    }

    const ordered = records.filter(record => validRecord(record, Number.MAX_SAFE_INTEGER));
    ordered.slice().sort((a, b) => a.createdRevision - b.createdRevision || a.id.localeCompare(b.id)).forEach(record => {
      if (status.has(record.id)) return;
      const result = evaluate(record.targetFolderId, record.parentId);
      status.set(record.id, result);
      if (!result.ok) return;
      if (!activeEdges.has(record.parentId)) activeEdges.set(record.parentId, new Set());
      activeEdges.get(record.parentId).add(record.targetFolderId);
      if (!incomingShortcuts.has(record.targetFolderId)) incomingShortcuts.set(record.targetFolderId, []);
      incomingShortcuts.get(record.targetFolderId).push(record.parentId);
    });
    for (const record of ordered) {
      if (record.parentId !== null && !canonical.has(record.parentId)) continue;
      if (!byParent.has(record.parentId)) byParent.set(record.parentId, []);
      byParent.get(record.parentId).push(record);
    }
    const byId = new Map(ordered.map(record => [record.id, record]));

    function path(id) {
      const result = [];
      while (canonical.has(id)) {
        const entry = canonical.get(id);
        result.push(entry.folder);
        id = entry.parentId;
      }
      return result.reverse();
    }

    function pickerEvaluator(fixedId, fromSource) {
      if (fromSource) {
        if (Array.isArray(fixedId)) {
          const sourceIds = [...new Set(fixedId)].filter(Boolean);
          const descendantSets = sourceIds.map(id => reachable([id], childrenOf));
          return parentId => {
            if (!sourceIds.length) return { kind: 'broken-target', reason: '原文件夹已失效' };
            for (let index = 0; index < sourceIds.length; index += 1) {
              const result = evaluate(sourceIds[index], parentId, (_targetId, parent) => descendantSets[index].has(parent));
              if (!result.ok) return result;
            }
            return { ok: true, kind: 'active' };
          };
        }
        const descendants = reachable([fixedId], childrenOf);
        return parentId => evaluate(fixedId, parentId, (_targetId, parent) => descendants.has(parent));
      }
      const ancestors = reachable([fixedId], parentsOf);
      return targetId => evaluate(targetId, fixedId, target => ancestors.has(target));
    }

    function* parentsOf(id) {
      const entry = canonical.get(id);
      if (entry) yield entry.parentId;
      yield* incomingShortcuts.get(id) || [];
    }

    function entry(parentId, trail, type, id) {
      const shortcut = type === 'shortcut' ? byId.get(id) : null;
      const folderId = shortcut ? shortcut.targetFolderId : id;
      const folder = canonical.get(folderId)?.folder;
      const prefix = trailKey(trail);
      const key = shortcut ? shortcutInstanceKey(id, prefix) : folderInstanceKey(id, prefix);
      const active = shortcut ? status.get(id)?.ok === true : Boolean(folder);
      const nextTrail = trail || shortcut
        ? [...(trail || path(parentId).map(node => ({ type: 'folder', id: node.id }))), { type, id }] : null;
      const view = active ? { kind: 'folder', id: folderId, ...(nextTrail && { shortcutTrail: nextTrail }) } : null;
      return { key, folder, shortcut, view };
    }

    function shortcutEntries(parentId, trail) {
      return (byParent.get(parentId) || []).map(record => entry(parentId, trail, 'shortcut', record.id));
    }

    function entries(parentId, trail, order) {
      const folders = (edges.get(parentId) || []).map(id => canonical.get(id).folder);
      const real = order ? manualOrder().sort(folders, order) : folders;
      if (!byParent.has(parentId)) return real.map(folder => entry(parentId, trail, 'folder', folder.id));
      const liveAnchors = new Set(real.map(folder => folder.id));
      const shortcutsBefore = new Map();
      for (const shortcut of shortcutEntries(parentId, trail)) {
        const anchor = shortcut.shortcut.beforeFolderId;
        const key = liveAnchors.has(anchor) ? anchor : null;
        if (!shortcutsBefore.has(key)) shortcutsBefore.set(key, []);
        shortcutsBefore.get(key).push(shortcut);
      }
      return real.flatMap(folder => [...(shortcutsBefore.get(folder.id) || []), entry(parentId, trail, 'folder', folder.id)])
        .concat(shortcutsBefore.get(null) || []);
    }

    let lastMove;
    function moveCandidate(id, parentId) {
      const record = byId.get(id);
      const source = status.get(id);
      if (!source?.ok) return { ok: false, reason: source?.reason || '快捷方式已移除' };
      if (record.parentId === parentId) {
        if (parentId !== null && (!canonical.has(parentId) || canonical.get(parentId).locked)) {
          return { ok: false, reason: canonical.get(parentId)?.locked ? '受密码保护' : '挂载文件夹已失效' };
        }
        return { ok: true, kind: 'active' };
      }
      if (lastMove?.id !== id) {
        const withoutSource = buildModel(folders, ordered.filter(value => value.id !== id));
        lastMove = { id, evaluate: withoutSource.pickerEvaluator(record.targetFolderId, true) };
      }
      return lastMove.evaluate(parentId);
    }

    let lastMoveGroup;
    function moveCandidates(ids, parentId) {
      const list = Array.isArray(ids) ? ids : [ids];
      const unique = [];
      const seen = new Set();
      for (const id of list) {
        if (safeId(id) && id.startsWith('sc_') && !seen.has(id)) {
          seen.add(id);
          unique.push(id);
        }
      }
      const changing = unique.filter(id => byId.get(id)?.parentId !== parentId);
      const cacheKey = `${unique.join(',')}|${changing.join(',')}`;
      if (lastMoveGroup?.key !== cacheKey) {
        let bad = null;
        const targetIds = new Set();
        const changingTargets = [];
        for (const id of unique) {
          const record = byId.get(id);
          const source = status.get(id);
          if (!record || !source?.ok) {
            bad = { ok: false, reason: source?.reason || '快捷方式已移除' };
            break;
          }
          if (targetIds.has(record.targetFolderId)) {
            bad = { ok: false, reason: '所选快捷方式指向同一原文件夹，不能放到同一位置' };
            break;
          }
          targetIds.add(record.targetFolderId);
          if (record.parentId !== parentId) changingTargets.push(record.targetFolderId);
        }
        if (!bad && !unique.length) bad = { ok: false, reason: '快捷方式已移除' };
        const changingSet = new Set(changing);
        const evaluateFn = bad
          ? (() => bad)
          : !changing.length
            ? (targetParent => (targetParent !== null && (!canonical.has(targetParent) || canonical.get(targetParent).locked)
              ? { ok: false, reason: canonical.get(targetParent)?.locked ? '受密码保护' : '挂载文件夹已失效' }
              : { ok: true, kind: 'active' }))
            : buildModel(folders, ordered.filter(value => !changingSet.has(value.id))).pickerEvaluator(changingTargets, true);
        lastMoveGroup = { key: cacheKey, evaluate: evaluateFn };
      }
      return lastMoveGroup.evaluate(parentId);
    }

    function planMoveMany({ shortcutIds, parentId, placement, destinationTrail }, order) {
      const unique = [];
      const seen = new Set();
      for (const id of shortcutIds || []) {
        if (!safeId(id) || !id.startsWith('sc_') || seen.has(id)) throw new Error('快捷方式移动参数无效');
        seen.add(id);
        unique.push(id);
      }
      if (!unique.length) throw new Error('快捷方式移动参数无效');
      const candidate = moveCandidates(unique, parentId);
      if (!candidate.ok) throw new Error(candidate.reason);
      if (destinationTrail !== undefined) {
        if (destinationTrail.some(seg => seg?.type === 'shortcut' && seen.has(seg.id))) {
          throw new Error('会形成循环');
        }
        if (!resolveTrail({ id: parentId, shortcutTrail: destinationTrail }).valid) {
          throw new Error('拖放路径已变化，请重新拖动');
        }
      }
      const siblings = entries(parentId, null, order);
      const others = siblings.filter(value => !value.shortcut || !seen.has(value.shortcut.id));
      let at = others.length;
      if (placement.position !== 'append') {
        const keys = siblings.map(siblingKey);
        if (keys.length !== placement.siblingOrder.length || keys.some((key, index) => key !== placement.siblingOrder[index])) {
          throw new Error('目标文件夹的兄弟顺序已变化，请重新拖动');
        }
        if (placement.anchor?.type === 'shortcut' && seen.has(placement.anchor.id)) {
          throw new Error('无法以正在移动的快捷方式作为位置参照');
        }
        const anchorKey = `${placement.anchor.type}:${placement.anchor.id}`;
        const anchor = others.findIndex(value => siblingKey(value) === anchorKey);
        if (anchor < 0 || !others[anchor].view || canonical.get(others[anchor].view.id)?.locked) {
          throw new Error('插入位置已失效，请重新拖动');
        }
        at = anchor + Number(placement.position === 'after');
      }
      let noop = unique.every(id => byId.get(id)?.parentId === parentId);
      if (noop) {
        const beforeKeys = siblings.map(siblingKey);
        const movedKeys = unique.map(id => shortcutInstanceKey(id));
        const afterKeys = others.map(siblingKey);
        afterKeys.splice(at, 0, ...movedKeys);
        noop = beforeKeys.length === afterKeys.length && beforeKeys.every((k, i) => k === afterKeys[i]);
      }
      return {
        noop,
        beforeFolderId: others.slice(at).find(value => !value.shortcut)?.folder.id ?? null,
        beforeShortcutId: others[at]?.shortcut?.id
      };
    }

    function planMove({ shortcutId, parentId, placement, destinationTrail }, order) {
      const candidate = moveCandidate(shortcutId, parentId);
      if (!candidate.ok) throw new Error(candidate.reason);
      if (destinationTrail !== undefined && !resolveTrail({ id: parentId, shortcutTrail: destinationTrail }).valid) {
        throw new Error('拖放路径已变化，请重新拖动');
      }
      const siblings = entries(parentId, null, order);
      const from = siblings.findIndex(value => value.shortcut?.id === shortcutId);
      const others = siblings.filter(value => value.shortcut?.id !== shortcutId);
      let at = others.length;
      if (placement.position !== 'append') {
        const keys = siblings.map(siblingKey);
        if (keys.length !== placement.siblingOrder.length || keys.some((key, index) => key !== placement.siblingOrder[index])) {
          throw new Error('目标文件夹的兄弟顺序已变化，请重新拖动');
        }
        const anchorKey = `${placement.anchor.type}:${placement.anchor.id}`;
        const anchor = others.findIndex(value => siblingKey(value) === anchorKey);
        if (anchor < 0 || !others[anchor].view || canonical.get(others[anchor].view.id)?.locked) {
          throw new Error('插入位置已失效，请重新拖动');
        }
        at = anchor + Number(placement.position === 'after');
      }
      return {
        noop: from === at,
        beforeFolderId: others.slice(at).find(value => !value.shortcut)?.folder.id ?? null,
        beforeShortcutId: others[at]?.shortcut?.id
      };
    }

    function* projectedEntries(parentId, trail, { children = entries, matches } = {}) {
      const matchingIds = matches && new Set([...canonical].filter(([, value]) => matches(value.folder)).map(([id]) => id));
      // Prune branches without matches before building instance paths. The
      // same real folder can still yield a match under several ancestors.
      const relevant = matchingIds && reachable([...matchingIds], parentsOf);
      const ancestors = new Set(trail
        ? resolveTrail({ id: parentId, shortcutTrail: trail }).entries.map(entry => entry.view.id)
        : path(parentId).map(folder => folder.id));
      const stack = [{ id: parentId, children: children(parentId, trail)[Symbol.iterator]() }];
      while (stack.length) {
        const next = stack.at(-1).children.next();
        if (next.done) {
          ancestors.delete(stack.pop().id);
          continue;
        }
        const entry = next.value;
        const id = entry.view?.id;
        if (!id || ancestors.has(id) || (relevant && !relevant.has(id))) continue;
        if (!matchingIds || matchingIds.has(id)) yield { entry, depth: stack.length - 1 };
        if (canonical.get(id)?.locked || !(edges.has(id) || activeEdges.has(id))) continue;
        ancestors.add(id);
        stack.push({ id, children: children(id, entry.view.shortcutTrail)[Symbol.iterator]() });
      }
    }

    function resolveTrail(view) {
      const resolved = [];
      const trail = normalizeTrail(view.shortcutTrail);
      let current = { kind: 'root' };
      const visited = new Set();
      for (const { type, id } of trail || []) {
        const parentId = current.id ?? null;
        const parent = type === 'shortcut' ? byId.get(id)?.parentId : canonical.get(id)?.parentId;
        if (parent !== parentId) break;
        const next = entry(parentId, current.shortcutTrail, type, id);
        if (!next.view || canonical.get(next.view.id)?.locked || visited.has(next.view.id)) break;
        visited.add(next.view.id);
        resolved.push(next);
        current = next.view;
      }
      const valid = Boolean(trail && resolved.length === trail.length && current.id === view.id);
      if (!valid && trail && resolved.length === trail.length) {
        resolved.pop();
        current = resolved.at(-1)?.view || { kind: 'root' };
      }
      return { valid, view: current, entries: resolved };
    }

    function viewForInstanceKey(key) {
      const segments = key.split('/').map(segment => {
        const [type, id] = segment.split(':');
        return { type, id };
      });
      const first = segments[0];
      if (first.type === 'folder' && segments.length === 1 && canonical.has(first.id) && !canonical.get(first.id).locked) {
        return { kind: 'folder', id: first.id };
      }
      const mount = byId.get(first.id);
      if (first.type !== 'shortcut' || !mount) return null;
      const last = segments.at(-1);
      const id = last.type === 'shortcut' ? byId.get(last.id)?.targetFolderId : last.id;
      const shortcutTrail = [...path(mount.parentId).map(folder => ({ type: 'folder', id: folder.id })), ...segments];
      const resolved = resolveTrail({ id, shortcutTrail });
      return resolved.valid ? resolved.view : null;
    }

    function writableFolderId(view) {
      const target = canonical.get(view?.id);
      if (view?.kind !== 'folder' || !target || target.locked) return null;
      return !view.shortcutTrail || resolveTrail(view).valid ? view.id : null;
    }

    const cleanableIds = ordered.filter(record => {
      const kind = status.get(record.id)?.kind;
      return kind === 'broken-target' || kind === 'broken-parent';
    }).map(record => record.id);

    return { canonical, status, evaluate, pickerEvaluator, path, entries, shortcutEntries, resolveTrail, viewForInstanceKey, cleanableIds,
      folderScope, projectedEntries, writableFolderId, moveCandidate, moveCandidates, planMove, planMoveMany,
      children: id => byParent.get(id) || [] };
  }

  return { safeId, safeEndpoint, safeRevision, acceptsSnapshot, validRecord, buildModel,
    folderInstanceKey, shortcutInstanceKey, siblingKey, normalizeTrail, trailKey,
    clipboardMarkerPrefix, isClipboardMarker, markerFromPaste };
});
