const test = require('node:test');
const assert = require('node:assert');
const { wheelToScrollPixels, startChatWheel, PIXELS_PER_NOTCH, MAX_NOTCHES_PER_EVENT } = require('../src/chat-wheel');

const wheel = (overrides) => ({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, direction: 3, rotation: 1, ...overrides });

test('Alt + vertical wheel maps to signed pixels', () => {
  assert.strictEqual(wheelToScrollPixels(wheel({ rotation: 1 })), PIXELS_PER_NOTCH);
  assert.strictEqual(wheelToScrollPixels(wheel({ rotation: -2 })), -2 * PIXELS_PER_NOTCH);
});

test('plain wheel and other modifier combos are ignored', () => {
  assert.strictEqual(wheelToScrollPixels(wheel({ altKey: false })), null);
  assert.strictEqual(wheelToScrollPixels(wheel({ ctrlKey: true })), null);
  assert.strictEqual(wheelToScrollPixels(wheel({ shiftKey: true })), null);
  assert.strictEqual(wheelToScrollPixels(wheel({ metaKey: true })), null);
});

test('horizontal, zero, and malformed wheel events are ignored', () => {
  assert.strictEqual(wheelToScrollPixels(wheel({ direction: 4 })), null);
  assert.strictEqual(wheelToScrollPixels(wheel({ rotation: 0 })), null);
  assert.strictEqual(wheelToScrollPixels(wheel({ rotation: NaN })), null);
  assert.strictEqual(wheelToScrollPixels(null), null);
});

test('a fast flick is capped', () => {
  assert.strictEqual(wheelToScrollPixels(wheel({ rotation: 500 })), MAX_NOTCHES_PER_EVENT * PIXELS_PER_NOTCH);
  assert.strictEqual(wheelToScrollPixels(wheel({ rotation: -500 })), -MAX_NOTCHES_PER_EVENT * PIXELS_PER_NOTCH);
});

function fakeHook() {
  const listeners = {};
  return {
    started: false,
    stopped: false,
    listeners,
    on(name, fn) { listeners[name] = fn; },
    start() { this.started = true; },
    stop() { this.stopped = true; }
  };
}

test('startChatWheel forwards only Alt+wheel and subscribes to wheel events alone', () => {
  const hook = fakeHook();
  const seen = [];
  const handle = startChatWheel({ onScroll: (px) => seen.push(px), loadHook: () => hook });
  assert.strictEqual(handle.active, true);
  assert.strictEqual(hook.started, true);
  assert.deepStrictEqual(Object.keys(hook.listeners), ['wheel'], 'must not listen to key or click events');
  hook.listeners.wheel(wheel({ rotation: 1 }));
  hook.listeners.wheel(wheel({ altKey: false }));
  assert.deepStrictEqual(seen, [PIXELS_PER_NOTCH]);
  handle.stop();
  assert.strictEqual(hook.stopped, true);
});

test('a missing or failing native hook turns the feature off instead of throwing', () => {
  const errors = [];
  const missing = startChatWheel({ onScroll() {}, loadHook: () => { throw new Error('binary missing'); }, log: (e) => errors.push(e.message) });
  assert.strictEqual(missing.active, false);
  assert.deepStrictEqual(errors, ['binary missing']);
  missing.stop();

  const hook = fakeHook();
  hook.start = () => { throw new Error('no accessibility permission'); };
  const failed = startChatWheel({ onScroll() {}, loadHook: () => hook, log: (e) => errors.push(e.message) });
  assert.strictEqual(failed.active, false);
  assert.strictEqual(hook.stopped, true);
});
