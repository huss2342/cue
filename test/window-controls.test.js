const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
const renderer = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'renderer', 'styles.css'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('top bar explains listening instead of showing an unlabeled square', () => {
  assert.match(html, /class="listen-label">Listen</);
  assert.match(renderer, /label\.textContent = active \? 'Stop listening' : 'Listen'/);
  assert.match(renderer, /aria-label['"], active \? 'Stop listening' : 'Start listening'/);
});

test('primary actions explain when to use reply drafting versus Assist', () => {
  assert.match(html, /Reply to the latest question/);
  assert.match(html, /Help with screen \+ conversation/);
  assert.match(html, /Listen<\/strong> captures the conversation/);
});

test('move and resize use explicit trusted gestures rather than mouse passthrough', () => {
  assert.match(html, /id="move-handle"/);
  assert.match(html, /id="resize-grip"/);
  assert.match(preload, /windowGesture: .*window:gesture/);
  assert.match(main, /ipcMain\.on\(['"]window:gesture['"]/);
  assert.match(main, /isTrustedMainSender\(event\)/);
  assert.doesNotMatch(preload, /setIgnoreMouse/);
  assert.doesNotMatch(main, /setIgnoreMouseEvents/);
  assert.match(styles, /\.resize-grip[\s\S]*cursor:\s*nwse-resize/);
});

test('collapsed mode shrinks the native window and restores its full bounds', () => {
  assert.match(preload, /setWindowCollapsed: .*window:set-collapsed/);
  assert.match(main, /ipcMain\.on\(['"]window:set-collapsed['"]/);
  assert.match(main, /height:\s*64/);
  assert.match(main, /expandedWindowBounds/);
});
