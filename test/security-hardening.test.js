const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const mainSource = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const rendererSource = fs.readFileSync(path.join(root, 'renderer', 'renderer.js'), 'utf8');
const preloadSource = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const permissionsPreloadSource = fs.readFileSync(path.join(root, 'permissions-preload.js'), 'utf8');
const appLinkSource = fs.readFileSync(path.join(root, 'src', 'applink.js'), 'utf8');
const packageJson = require('../package.json');
const builder = require('../electron-builder.cjs');

test('ships under cue identity rather than impersonating another product', () => {
  assert.doesNotMatch(mainSource, /MicrosoftEdgeUpdate|Microsoft Edge Update|Microsoft Corporation/);
  assert.ok(!packageJson.scripts.postinstall, 'postinstall must not rewrite the Electron executable identity');
  assert.ok(!fs.existsSync(path.join(root, 'scripts', 'rename-electron.js')));
});

test('sandboxes every BrowserWindow renderer and packages source in ASAR', () => {
  const browserWindowCount = (mainSource.match(/new BrowserWindow\s*\(/g) || []).length;
  const sandboxCount = (mainSource.match(/sandbox:\s*true/g) || []).length;
  assert.ok(browserWindowCount >= 2, 'expected main and permissions windows');
  assert.equal(sandboxCount, browserWindowCount);
  assert.equal(builder.asar, true);
});

test('renderer has a working quit control and does not evict answers after twenty responses', () => {
  assert.match(rendererSource, /#quit-btn[\s\S]*addEventListener\(['"]click['"]/);
  assert.doesNotMatch(rendererSource, /MAX_RESPONSES|responseCount\s*>/);
});

test('external navigation is deny-by-default', () => {
  assert.match(mainSource, /setWindowOpenHandler\(\(\)\s*=>\s*\(\{\s*action:\s*['"]deny['"]/);
  assert.match(mainSource, /ALLOWED_EXTERNAL_PANES/);
  assert.doesNotMatch(mainSource, /open-pane['"],\s*\([^)]*\)\s*=>\s*\{?\s*shell\.openExternal/);
});

test('system audio uses only supported platform paths and rejects dead tracks', () => {
  assert.match(mainSource, /if \(isWindows\) streams\.audio = ['"]loopback['"]/);
  assert.match(mainSource, /useSystemPicker:\s*isMac/);
  assert.doesNotMatch(mainSource, /else\s+\w+\.audio\s*=\s*['"]loopback/);
  assert.match(rendererSource, /track\.readyState === ['"]live['"]/);
});

test('capture startup remains cancellable while browser media promises are pending', () => {
  const micStart = rendererSource.slice(
    rendererSource.indexOf('async function startMic()'),
    rendererSource.indexOf('// ---- capture: system/meeting audio'),
  );
  assert.match(micStart, /attempt\.stream\s*=\s*await navigator\.mediaDevices\.getUserMedia/);
  assert.match(micStart, /if \(attempt\.cancelled \|\| !captureActive\) return;/);
  assert.match(micStart, /finally\s*\{[\s\S]*disposeMicAttempt\(attempt\)/);

  const micStop = rendererSource.slice(
    rendererSource.indexOf('function stopMic()'),
    rendererSource.indexOf('// ---- capture: system/meeting audio'),
  );
  assert.match(micStop, /micStartAttempt\.cancelled\s*=\s*true/);
  assert.match(micStop, /disposeMicAttempt\(micStartAttempt\)/);

  const systemStart = rendererSource.slice(
    rendererSource.indexOf('async function startSystemAudio()'),
    rendererSource.indexOf('function stopSystemAudio()'),
  );
  const supportCheck = systemStart.indexOf("typeof navigator.mediaDevices?.getDisplayMedia !== 'function'");
  const startingFlag = systemStart.indexOf('sysStarting = true');
  assert.ok(supportCheck >= 0 && startingFlag > supportCheck, 'capability check must run before sysStarting is set');
});

test('settings autosave preserves API-key edits made while a save is pending', () => {
  assert.match(rendererSource, /secretEditRevision/);
  assert.match(rendererSource, /while \(settingsSaveInFlight\)/);
  assert.match(rendererSource, /field\.dataset\.secretRevision === revision/);
  assert.doesNotMatch(rendererSource, /if \(changedSecretProviders\.length\) fillSecretKeyInputs\(\)/);
  assert.match(rendererSource, /if \(scrim\.classList\.contains\(['"]hidden['"]\)\) openSettings\(\)/);
});

test('active streams re-arm the renderer busy failsafe', () => {
  const appendToken = rendererSource.slice(
    rendererSource.indexOf('function appendToken'),
    rendererSource.indexOf('function finalizeAi'),
  );
  assert.match(appendToken, /if \(busy\) armBusyFailsafe\(\)/);
});

test('permissions window has a separate least-privilege preload and IPC scope', () => {
  assert.ok(builder.files.includes('permissions-preload.js'));
  assert.doesNotMatch(permissionsPreloadSource, /settingsGet|settingsSet|pickProfileDocument|captureToggle|micPcm|systemPcm|appLinkState/);
  assert.doesNotMatch(preloadSource, /permissionsCheck|permissionsContinue/);
  assert.match(mainSource, /function isTrustedMainSender/);
  assert.match(mainSource, /function isTrustedPermissionsSender/);
  assert.match(mainSource, /ipcMain\.handle\(['"]permissions:check['"][\s\S]*?requirePermissionsSender\(event\)/);
  assert.match(mainSource, /ipcMain\.handle\(['"]settings:get['"][\s\S]*?requireMainSender\(event\)/);
});

test('AppLink consent responses are bound to the intended window and main frame', () => {
  assert.match(appLinkSource, /event\.sender !== expectedWebContents/);
  assert.match(appLinkSource, /event\.senderFrame !== expectedMainFrame/);
  assert.match(appLinkSource, /event\.senderFrame\.url !== expectedUrl/);
});

test('release assets contain valid cue PNG and multi-resolution ICO headers', () => {
  const png = fs.readFileSync(path.join(root, 'build-resources', 'icon.png'));
  const ico = fs.readFileSync(path.join(root, 'build-resources', 'icon.ico'));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.readUInt16LE(4) >= 7);
});
