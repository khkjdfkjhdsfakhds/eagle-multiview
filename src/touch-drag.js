'use strict';
// Touch has no usable HTML5 drag: Android WebView's native session never ends
// (see the dragstart guard in renderer.js). So a finger that holds a card and
// then moves is replayed as dragstart / dragover / drop / dragend events, and
// every existing drop target (reordering, folder cards, the tree, other panes)
// keeps its one code path. The events carry `touchDrag: true`.
(function exposeTouchDrag(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVTouchDrag = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const START_DISTANCE = 10;
  const TICK_MS = 16;
  const EDGE_ZONE = 56;
  const EDGE_MAX_SPEED = 16;

  function ignoreNativeDrag(event, pointerType, active) {
    return !event.touchDrag && (active || event.sourceCapabilities?.firesTouchEvents
      || (event.type === 'dragstart' && pointerType !== 'mouse'));
  }

  // Enough of DataTransfer for this app's handlers, on every browser engine.
  function createTransfer() {
    const store = new Map();
    return {
      effectAllowed: 'all',
      dropEffect: 'copy',
      files: [],
      get types() { return [...store.keys()]; },
      setData(type, value) { store.set(type, String(value)); },
      getData(type) { return store.get(type) ?? ''; },
      clearData(type) { if (type) store.delete(type); else store.clear(); },
      setDragImage() {}
    };
  }

  function dragEvent(type, point, transfer, relatedTarget = null) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: point.x, clientY: point.y, relatedTarget });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });
    Object.defineProperty(event, 'touchDrag', { value: true });
    return event;
  }

  // Pixels per tick to scroll with the finger this close to an edge: negative
  // near the top, positive near the bottom, zero in the middle.
  function edgeSpeed(y, top, bottom, zone = EDGE_ZONE, max = EDGE_MAX_SPEED) {
    const size = Math.min(zone, (bottom - top) / 4);
    if (size <= 0) return 0;
    const depth = y < top + size ? -(top + size - y) : y > bottom - size ? y - (bottom - size) : 0;
    return Math.round(Math.max(-1, Math.min(1, depth / size)) * max);
  }

  function scrollContainer(node) {
    for (let element = node; element && element !== document.documentElement; element = element.parentElement) {
      if (element.scrollHeight <= element.clientHeight + 1) continue;
      const overflow = getComputedStyle(element).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return element;
    }
    return null;
  }

  function makeGhost(card, count) {
    const ghost = document.createElement('div');
    ghost.className = 'touch-drag-ghost';
    const image = card.querySelector('img');
    if (image?.currentSrc || image?.src) {
      const copy = document.createElement('img');
      copy.alt = '';
      copy.draggable = false;
      copy.src = image.currentSrc || image.src;
      ghost.append(copy);
    } else {
      const label = document.createElement('span');
      label.textContent = card.querySelector('.folder-name, .item-name')?.textContent.trim() || card.textContent.trim();
      ghost.append(label);
    }
    if (count > 1) {
      const badge = document.createElement('b');
      badge.textContent = String(count);
      ghost.append(badge);
    }
    document.body.append(ghost);
    return ghost;
  }

  function placeGhost(ghost, point) {
    // Above the finger so it stays visible; below it at the very top.
    const offset = point.y < 130 ? '30%' : '-120%';
    ghost.style.transform = `translate3d(${point.x}px, ${point.y}px, 0) translate(-50%, ${offset})`;
  }

  function create({ count = () => 1, onStart = () => {}, onTick = () => {}, onEnd = () => {} } = {}) {
    let press = null;
    let session = null;

    function hover(current, onlyIfChanged = false) {
      const { point, transfer } = current;
      const hit = document.elementFromPoint(point.x, point.y);
      if (onlyIfChanged && hit === current.over) return;
      if (hit !== current.over) {
        if (current.over?.isConnected) current.over.dispatchEvent(dragEvent('dragleave', point, transfer, hit));
        hit?.dispatchEvent(dragEvent('dragenter', point, transfer, current.over));
        current.over = hit;
      }
      current.accepted = false;
      if (hit) {
        // Browsers start each dragover from a permitted effect; a handler
        // that refuses writes 'none'.
        transfer.dropEffect = 'copy';
        const over = dragEvent('dragover', point, transfer);
        hit.dispatchEvent(over);
        current.accepted = over.defaultPrevented && transfer.dropEffect !== 'none';
      }
      current.ghost.classList.toggle('blocked', !current.accepted);
    }

    function tick(current) {
      const scroller = scrollContainer(current.over);
      let scrolled = false;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        const speed = edgeSpeed(current.point.y, rect.top, rect.bottom);
        const before = scroller.scrollTop;
        if (speed) scroller.scrollTop = before + speed;
        scrolled = scroller.scrollTop !== before;
      }
      onTick(current.point, current.over);
      hover(current, !scrolled);
    }

    const clearArmedLook = () => press?.armed?.card.classList.remove('touch-drag-armed');

    function start(point) {
      const { card } = press.armed;
      clearArmedLook();
      const transfer = createTransfer();
      const event = dragEvent('dragstart', point, transfer);
      card.dispatchEvent(event);
      // Refused (another operation is running, a discarded edit was kept), or
      // nothing here is draggable: the long-press stands as it was.
      if (event.defaultPrevented || !transfer.types.length) {
        press.armed = null;
        return;
      }
      const ghost = makeGhost(card, count());
      const current = { card, transfer, point, ghost, over: null, accepted: false, timer: 0 };
      session = current;
      onStart();
      placeGhost(ghost, point);
      hover(current);
      current.timer = setInterval(() => tick(current), TICK_MS);
    }

    function finish(drop) {
      const current = session;
      if (!current) return;
      if (drop) hover(current);
      session = null;
      clearInterval(current.timer);
      current.ghost.remove();
      const { over, card, point, transfer } = current;
      if (over?.isConnected) over.dispatchEvent(dragEvent(drop && current.accepted ? 'drop' : 'dragleave', point, transfer));
      // dragend belongs to the source, which a re-render may have replaced.
      (card.isConnected ? card : document).dispatchEvent(dragEvent('dragend', point, transfer));
      onEnd();
    }

    function release() {
      if (!press) return;
      clearArmedLook();
      const { target } = press;
      target.removeEventListener('touchmove', handleMove);
      target.removeEventListener('touchend', handleEnd);
      target.removeEventListener('touchcancel', handleCancel);
      press = null;
    }

    function pressPoint(event) {
      const touch = [...event.changedTouches].find(candidate => candidate.identifier === press.id);
      return touch ? { x: touch.clientX, y: touch.clientY } : null;
    }

    function handleMove(event) {
      if (!press?.armed) return;
      if (event.touches.length > 1) {
        finish(false);
        release();
        return;
      }
      if (event.cancelable) event.preventDefault();
      if (press.armed.locked) return;
      const point = pressPoint(event);
      if (!point) return;
      if (session) {
        session.point = point;
        placeGhost(session.ghost, point);
        hover(session);
      } else if (Math.hypot(point.x - press.armed.point.x, point.y - press.armed.point.y) > START_DISTANCE) {
        start(point);
      }
    }

    function handleEnd(event) {
      const point = pressPoint(event);
      if (!point) return;
      if (session) session.point = point;
      finish(true);
      release();
    }

    function handleCancel() {
      finish(false);
      release();
    }

    return {
      // Listeners go on the touched node itself: touch events keep going to
      // it, and only it, even after a virtual grid has removed it. (The grid's
      // scroller has a non-passive touchmove, which keeps these cancelable.)
      track(element) {
        element.addEventListener('touchstart', event => {
          if (event.touches.length !== 1) {
            handleCancel();
            return;
          }
          handleCancel();
          press = { target: event.target, id: event.touches[0].identifier, armed: null };
          press.target.addEventListener('touchmove', handleMove, { passive: false });
          press.target.addEventListener('touchend', handleEnd);
          press.target.addEventListener('touchcancel', handleCancel);
        }, { capture: true, passive: true });
      },
      // The card is picked up: the same finger may now drag it.
      arm(card, point) {
        if (!press?.target.isConnected || !card.contains(press.target)) return;
        press.armed = { card, point, locked: false };
        card.classList.add('touch-drag-armed');
      },
      // The menu opened: this finger can no longer start a drag.
      lock() {
        clearArmedLook();
        if (press?.armed) press.armed.locked = true;
      },
      cancel: handleCancel,
      get active() { return Boolean(session); }
    };
  }

  return { create, edgeSpeed, createTransfer, ignoreNativeDrag, START_DISTANCE };
});
