function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function assertRectangle(value, label) {
  if (!value || !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(value[key]))) {
    throw new TypeError(`${label} must be a finite rectangle.`);
  }
}

function assertPoint(value, label) {
  if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)) {
    throw new TypeError(`${label} must be a finite point.`);
  }
}

/**
 * Calculate a frameless-window move or resize from absolute screen coordinates.
 * Keeping this arithmetic outside Electron makes every edge deterministic and
 * testable, including monitors whose coordinates are negative.
 */
function calculateWindowGestureBounds({
  action,
  edge = '',
  startBounds,
  startPoint,
  currentPoint,
  minWidth = 620,
  minHeight = 480,
  maxWidth = 8192,
  maxHeight = 8192,
}) {
  assertRectangle(startBounds, 'startBounds');
  assertPoint(startPoint, 'startPoint');
  assertPoint(currentPoint, 'currentPoint');
  const dx = Math.round(currentPoint.x - startPoint.x);
  const dy = Math.round(currentPoint.y - startPoint.y);

  if (action === 'move') {
    return {
      x: Math.round(startBounds.x + dx),
      y: Math.round(startBounds.y + dy),
      width: Math.round(startBounds.width),
      height: Math.round(startBounds.height),
    };
  }
  if (action !== 'resize' || !/^(?:n|s|e|w|ne|nw|se|sw)$/.test(edge)) {
    throw new TypeError('Unsupported window gesture.');
  }

  let width = startBounds.width;
  let height = startBounds.height;
  let x = startBounds.x;
  let y = startBounds.y;
  if (edge.includes('e')) width = clamp(startBounds.width + dx, minWidth, maxWidth);
  if (edge.includes('s')) height = clamp(startBounds.height + dy, minHeight, maxHeight);
  if (edge.includes('w')) {
    width = clamp(startBounds.width - dx, minWidth, maxWidth);
    x = startBounds.x + startBounds.width - width;
  }
  if (edge.includes('n')) {
    height = clamp(startBounds.height - dy, minHeight, maxHeight);
    y = startBounds.y + startBounds.height - height;
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

module.exports = { calculateWindowGestureBounds };
