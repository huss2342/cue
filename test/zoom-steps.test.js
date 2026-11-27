const test = require('node:test');
const assert = require('node:assert');
const { nextZoom, clamp, MIN, MAX } = require('../renderer/zoom-steps');

test('plus and equals zoom in, minus and underscore zoom out, zero resets', () => {
  assert.strictEqual(nextZoom(1, '+'), 1.1);
  assert.strictEqual(nextZoom(1, '='), 1.1);
  assert.strictEqual(nextZoom(1, '-'), 0.9);
  assert.strictEqual(nextZoom(1, '_'), 0.9);
  assert.strictEqual(nextZoom(1.7, '0'), 1);
});

test('zoom is clamped and free of float drift', () => {
  assert.strictEqual(nextZoom(MAX, '+'), MAX);
  assert.strictEqual(nextZoom(MIN, '-'), MIN);
  let z = 1;
  for (let i = 0; i < 3; i++) z = nextZoom(z, '+');
  assert.strictEqual(z, 1.3);
  assert.strictEqual(clamp(99), MAX);
  assert.strictEqual(clamp(0), MIN);
});

test('non-zoom keys and bad input are ignored safely', () => {
  assert.strictEqual(nextZoom(1, 'a'), null);
  assert.strictEqual(nextZoom(NaN, '+'), 1.1);
});
