const COMPACT_LAYOUT = Object.freeze({
  width: 540,
  hud: Object.freeze({
    collapsedHeight: 186,
    expandedHeight: 210
  }),
  topStrip: Object.freeze({
    collapsedHeight: 60,
    expandedHeight: 200
  }),
  taskbar: Object.freeze({ width: 470, height: 48, trayGap: 300 }),
  scale: Object.freeze({
    min: 0.46,
    max: 1.25
  })
});

function taskbarBounds(displayBounds, savedX) {
  const { width, height, trayGap } = COMPACT_LAYOUT.taskbar;
  const right = displayBounds.x + displayBounds.width;
  const x = Number.isFinite(savedX) ? savedX : right - width - trayGap;
  return {
    x: Math.max(displayBounds.x, Math.min(right - width, Math.round(x))),
    y: displayBounds.y + displayBounds.height - height,
    width,
    height
  };
}

module.exports = { COMPACT_LAYOUT, taskbarBounds };
