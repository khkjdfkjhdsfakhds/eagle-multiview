'use strict';
// The two-folder drag fixture, as the web client unless the probe asks for the
// desktop app (a touch screen on a Mac, where native drags are available).
require('./item-cross-pane-drag-preload.cjs');
if (process.env.EAGLEMV_TOUCH_DRAG_MODE !== 'desktop') {
  window.eagleMV.platform = 'web';
  window.eagleMV.shellApp = null;
  window.eagleMV.capabilities.nativeDrag = false;
}
