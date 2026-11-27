const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const html = read('renderer/index.html');
const permissionsHtml = read('renderer/permissions.html');
const renderer = read('renderer/renderer.js');
const preload = read('preload.js');
const styles = read('renderer/styles.css');

test('no native tooltips: no title attributes in either window', () => {
  assert.doesNotMatch(html, /\stitle="/);
  assert.doesNotMatch(permissionsHtml, /\stitle="/);
});

test('no native tooltips: the renderer never assigns element.title', () => {
  assert.doesNotMatch(renderer, /\.title\s*=(?!=)/);
  assert.doesNotMatch(renderer, /setAttribute\(\s*['"]title['"]/);
});

test('the cursor never changes on hover', () => {
  assert.match(styles, /\*,\s*\*::before,\s*\*::after\s*\{\s*cursor:\s*default\s*!important;\s*\}/);
  assert.doesNotMatch(renderer, /style\.cursor|setProperty\(\s*['"]cursor/);
});

test('Ctrl +/- zooms the response text only, not the whole window', () => {
  assert.match(styles, /\.ai-text\s*\{\s*zoom:\s*var\(--ai-zoom,\s*1\);\s*\}/);
  assert.match(renderer, /setProperty\('--ai-zoom'/);
  assert.doesNotMatch(preload, /webFrame|setZoomFactor/);
  assert.doesNotMatch(renderer, /cue\.setZoom/);
});

test('main window is not natively resizable, so edges never show resize cursors', () => {
  const main = read('main.js');
  const options = main.slice(main.indexOf('const winOptions = {'), main.indexOf('win = new BrowserWindow(winOptions)'));
  assert.match(options, /resizable:\s*false/);
  assert.doesNotMatch(options, /resizable:\s*true/);
});

test('grip resize re-enables native resizing only for the drag, with explicit min size', () => {
  const main = read('main.js');
  assert.match(main, /if \(action === 'resize'\) win\.setResizable\(true\)/);
  assert.match(main, /activeWindowGesture\.action === 'resize'\) win\.setResizable\(false\)/);
  assert.match(main, /minWidth: EXPANDED_MIN_WIDTH,\s*minHeight: EXPANDED_MIN_HEIGHT/);
  assert.doesNotMatch(main, /DBGGESTURE/);
});
