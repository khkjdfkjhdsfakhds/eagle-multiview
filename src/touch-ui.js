'use strict';

// 触控尺寸: finger-sized controls (bigger hit areas, taller rows) whenever the
// interface is being used by touch. The styles hang off `html.touch-ui`.
//
// A phone or tablet (primary pointer coarse) always has it. A screen that also
// has a trackpad — the touchscreen MacBook Pro — gets it only while it is
// being touched, the way macOS grows its own controls under a fingertip: the
// first touch switches it on, using the mouse or trackpad again switches it
// off. Either change waits for the gesture to end, so nothing moves under a
// finger or cursor between its press and its click.
//
// The menu's 始终 / 关闭 override the detection, for screens whose touches
// arrive as plain mouse clicks and for anyone who simply prefers one size.
(function exposeTouchUI(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVTouchUI = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  const STORAGE_KEY = 'eaglemv.touchSize';
  const MODES = ['auto', 'on', 'off'];
  const CLASS_NAME = 'touch-ui';
  // Mouse travel (CSS px) that counts as "back on the trackpad"; a nudge of
  // the trackpad while reaching for the screen should not shrink everything.
  const MOUSE_RETURN_DISTANCE = 24;

  const normalizeMode = value => (MODES.includes(value) ? value : 'auto');

  function touchUIActive({ mode, coarse, lastInput }) {
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    return Boolean(coarse) || lastInput === 'touch';
  }

  function install({
    target = globalThis.window,
    element = globalThis.document?.documentElement,
    // Reading localStorage itself throws where site data is blocked.
    storage = (() => { try { return globalThis.localStorage; } catch { return null; } })(),
    coarseQuery = globalThis.matchMedia?.('(pointer: coarse)'),
    defer = callback => setTimeout(callback, 0),
    onChange = () => {}
  } = {}) {
    const listeners = new Set([onChange]);
    const notify = (...args) => { for (const listener of listeners) listener(...args); };
    let mode = 'auto';
    try { mode = normalizeMode(storage?.getItem(STORAGE_KEY)); } catch {}
    let lastInput = null;
    let active = null;
    let mouseTravel = 0;
    let mouseFrom = null;
    let pending = null;

    const apply = ({ silent = false } = {}) => {
      const next = touchUIActive({ mode, coarse: coarseQuery?.matches, lastInput });
      if (next === active) return;
      active = next;
      element?.classList.toggle(CLASS_NAME, next);
      if (!silent) notify(next);
    };
    // Switch only after the press that caused it has produced its click.
    const settle = input => {
      pending = input;
      defer(() => {
        if (pending !== input) return;
        pending = null;
        lastInput = input;
        apply();
      });
    };

    target?.addEventListener('pointerup', event => {
      if (event.pointerType === 'touch') settle('touch');
      else if (event.pointerType === 'mouse' && lastInput === 'touch') settle('mouse');
    }, true);
    target?.addEventListener('pointercancel', event => {
      // A touch that turned into a scroll or a pinch.
      if (event.pointerType === 'touch') settle('touch');
    }, true);
    target?.addEventListener('pointermove', event => {
      if (event.pointerType !== 'mouse' || lastInput !== 'touch') { mouseFrom = null; mouseTravel = 0; return; }
      // No button held: a drag in progress keeps its sizes until it lands.
      if (event.buttons) return;
      if (mouseFrom) mouseTravel += Math.hypot(event.clientX - mouseFrom.x, event.clientY - mouseFrom.y);
      mouseFrom = { x: event.clientX, y: event.clientY };
      if (mouseTravel >= MOUSE_RETURN_DISTANCE) {
        mouseTravel = 0;
        mouseFrom = null;
        settle('mouse');
      }
    }, { capture: true, passive: true });
    // Touch scrolling fires no wheel events; a trackpad or mouse wheel does.
    target?.addEventListener('wheel', () => {
      if (lastInput === 'touch') settle('mouse');
    }, { capture: true, passive: true });
    coarseQuery?.addEventListener?.('change', () => apply());
    target?.addEventListener('storage', event => {
      if (event.key !== STORAGE_KEY) return;
      mode = normalizeMode(event.newValue);
      apply({ silent: true });
      notify(active, { modeChanged: true });
    });
    // The page is still starting up: nothing to lay out again yet.
    apply({ silent: true });

    return {
      get mode() { return mode; },
      get active() { return active; },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      setMode(next) {
        mode = normalizeMode(next);
        try {
          if (mode === 'auto') storage?.removeItem(STORAGE_KEY);
          else storage?.setItem(STORAGE_KEY, mode);
        } catch {}
        apply({ silent: true });
        notify(active, { modeChanged: true });
      }
    };
  }

  // The page loads this in <head> and installs it there, before the first
  // paint; the renderer subscribes to it later.
  const current = typeof window !== 'undefined' && typeof document !== 'undefined' && !(typeof module === 'object' && module.exports)
    ? install()
    : null;

  return { STORAGE_KEY, MODES, CLASS_NAME, MOUSE_RETURN_DISTANCE, normalizeMode, touchUIActive, install, current };
});
