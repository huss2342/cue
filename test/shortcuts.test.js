const test = require('node:test');
const assert = require('node:assert');
const { DEFAULTS, resolveShortcuts, findConflicts, isValid } = require('../src/shortcuts');

test('defaults cover the core actions', () => {
  assert.strictEqual(DEFAULTS.assist, 'CommandOrControl+Return');
  assert.strictEqual(DEFAULTS.say, 'CommandOrControl+Shift+Return');
  assert.ok(DEFAULTS.leetcode);
  assert.ok(DEFAULTS.quit);
  assert.strictEqual(DEFAULTS.smart, 'CommandOrControl+Shift+M');
  assert.strictEqual(DEFAULTS.scrollUp, 'CommandOrControl+Shift+Up');
  assert.strictEqual(DEFAULTS.scrollDown, 'CommandOrControl+Shift+Down');
});

test('resolveShortcuts merges overrides', () => {
  const map = resolveShortcuts({ leetcode: 'CommandOrControl+L' });
  assert.strictEqual(map.leetcode, 'CommandOrControl+L');
  assert.strictEqual(map.assist, DEFAULTS.assist);
});

test('findConflicts detects duplicate accelerators', () => {
  const map = resolveShortcuts({ leetcode: 'CommandOrControl+Return' });
  const conflicts = findConflicts(map);
  assert.ok(conflicts.some(([a, b]) => (a === 'assist' && b === 'leetcode') || (a === 'leetcode' && b === 'assist')));
});

test('no conflicts in the default set', () => {
  assert.strictEqual(findConflicts(resolveShortcuts()).length, 0);
});

test('isValid accepts good accelerators and rejects junk', () => {
  assert.ok(isValid('CommandOrControl+Return'));
  assert.ok(isValid('Shift+Q'));
  assert.ok(isValid('F1'));
  assert.strictEqual(isValid(''), false);
  assert.strictEqual(isValid('++'), false);
  assert.strictEqual(isValid(null), false);
});

test('formatAccelerator renders platform key labels', () => {
  const { formatAccelerator } = require('../renderer/shortcut-format');
  assert.deepStrictEqual(formatAccelerator('CommandOrControl+Shift+Return', false), ['Ctrl', 'Shift', '↵']);
  assert.deepStrictEqual(formatAccelerator('CommandOrControl+Shift+Return', true), ['⌘', '⇧', '↵']);
  assert.deepStrictEqual(formatAccelerator('CommandOrControl+Shift+/', false), ['Ctrl', 'Shift', '/']);
  assert.deepStrictEqual(formatAccelerator('CommandOrControl+h', true), ['⌘', 'H']);
  assert.deepStrictEqual(formatAccelerator('', false), []);
  assert.deepStrictEqual(formatAccelerator(null, false), []);
});
