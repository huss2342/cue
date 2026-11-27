const assert = require('node:assert/strict');
const test = require('node:test');

const { calculateWindowGestureBounds } = require('../src/window-gesture');

const startBounds = { x: 100, y: 80, width: 720, height: 680 };
const startPoint = { x: 300, y: 200 };

test('moves a frameless window using absolute cursor deltas', () => {
  assert.deepEqual(calculateWindowGestureBounds({
    action: 'move', startBounds, startPoint, currentPoint: { x: 345, y: 170 },
  }), { x: 145, y: 50, width: 720, height: 680 });
});

test('resizes from the southeast corner and respects the minimum size', () => {
  assert.deepEqual(calculateWindowGestureBounds({
    action: 'resize', edge: 'se', startBounds, startPoint, currentPoint: { x: 420, y: 300 },
  }), { x: 100, y: 80, width: 840, height: 780 });
  assert.deepEqual(calculateWindowGestureBounds({
    action: 'resize', edge: 'se', startBounds, startPoint, currentPoint: { x: -500, y: -500 },
  }), { x: 100, y: 80, width: 620, height: 480 });
});

test('keeps the opposite corner fixed when resizing north or west', () => {
  assert.deepEqual(calculateWindowGestureBounds({
    action: 'resize', edge: 'nw', startBounds, startPoint, currentPoint: { x: 350, y: 250 },
  }), { x: 150, y: 130, width: 670, height: 630 });
});

test('rejects malformed gestures', () => {
  assert.throws(() => calculateWindowGestureBounds({
    action: 'resize', edge: 'sideways', startBounds, startPoint, currentPoint: startPoint,
  }), /Unsupported/);
});
