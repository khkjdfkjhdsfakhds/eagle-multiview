'use strict';

// Eagle has one main window titled “Eagle”. MultiView names each window after
// what it shows so the Dock menu, the 窗口 menu and Mission Control can tell
// the windows apart.
(function exposeWindowTitle(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EagleMVWindowTitle = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
  // Every pane, in layout order, so focusing another pane keeps the title.
  function windowTitleForPanes(paneTitles, { fallback = '', suffix = '' } = {}) {
    const names = (paneTitles || []).map(title => String(title ?? '').trim()).filter(Boolean);
    if (!names.length) return fallback;
    const title = names.join(' · ');
    return suffix ? `${title} — ${suffix}` : title;
  }

  // Windows showing the same thing become “画风”, “画风 2”… in the order they
  // were opened; a number is never one another window already uses as its name.
  function uniqueWindowTitles(titles) {
    const names = new Set(titles);
    const used = new Set();
    return titles.map(title => {
      let unique = title;
      let count = 1;
      while (used.has(unique) || (unique !== title && names.has(unique))) unique = `${title} ${++count}`;
      used.add(unique);
      return unique;
    });
  }

  return { windowTitleForPanes, uniqueWindowTitles };
});
