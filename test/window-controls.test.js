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

test('listening is always on: no Listen button, started by main as a user gesture', () => {
  assert.doesNotMatch(html, /id="stop-btn"|listen-label|Start listening/);
  assert.doesNotMatch(renderer, /#stop-btn|\.listen-icon|captureToggle/);
  assert.match(html, /always listening to your mic and your PC's audio/);
  assert.match(renderer, /window\.cueStartListening = async/);
  assert.match(renderer, /cue\.startListening\(\)/);
  assert.match(preload, /captureEnsure: .*capture:ensure/);
  assert.match(preload, /startListening: .*capture:start-listening/);
  assert.match(main, /executeJavaScript\('window\.cueStartListening && window\.cueStartListening\(\)', true\)/);
  assert.match(main, /autoplayPolicy: 'no-user-gesture-required'/);
  assert.match(main, /backgroundThrottling: false/);
});

test('a mic or PC-audio source that drops is reconnected without user action', () => {
  assert.match(renderer, /function listeningWatchdog\(\)/);
  assert.match(renderer, /setInterval\(listeningWatchdog, 2500\)/);
  assert.match(renderer, /addEventListener\('devicechange'/);
  assert.match(renderer, /lastPcmAt\.mic = Date\.now\(\)/);
  assert.match(renderer, /lastPcmAt\.system = Date\.now\(\)/);
  assert.doesNotMatch(renderer, /Start listening again and reselect system audio/);
  assert.match(main, /SYSTEM_AUDIO_RETRY_MS/);
});

test('primary actions explain when to use reply drafting versus Assist', () => {
  assert.match(html, /Reply to the latest question/);
  assert.match(html, /Help with screen \+ conversation/);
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

test('the microphone picker sits in the top bar next to the drag handle', () => {
  const toolbar = html.slice(html.indexOf('id="toolbar"'), html.indexOf('id="panel-wrap"'));
  assert.match(toolbar, /id="move-handle"[\s\S]*id="mic-picker"[\s\S]*<select id="mic-select" aria-label="Microphone cue listens to">/);
  assert.match(styles, /\.tb-mic \{[\s\S]*-webkit-app-region: no-drag/);
});

test('the picked mic is saved, applied at once, and falls back to the default when missing', () => {
  assert.match(renderer, /settings = await cue\.settingsSet\(\{ micDevice: \{ id, label \} \}\)/);
  assert.match(renderer, /deviceId: \{ exact: chosenMicId \}/);
  assert.match(renderer, /picked mic failed .*using the default mic/);
  assert.match(renderer, /\(not connected\)/);
  const change = renderer.slice(renderer.indexOf("micSelect.addEventListener('change'"), renderer.indexOf('// A source can stop without an error'));
  assert.match(change, /stopMic\(\);\s*nextMicTryAt = 0;\s*listeningWatchdog\(\);/);
});

test('What should I say? answers auto-filled interviewer text from the settled live transcript', () => {
  const start = renderer.indexOf('function answerWhatShouldISay()');
  const fn = renderer.slice(start, renderer.indexOf('function stopAnswer()', start));
  assert.match(fn, /const \{ text, wasFromSTT \} = consumeComposerText\(\);/);
  assert.match(fn, /if \(text && !wasFromSTT\) \{\s*runMode\('answerThis', text\);/);
  assert.match(fn, /runMode\('say', ''\);/);
  // main finishes the sentence being spoken before building the answer
  assert.match(main, /stt\.settle\(STREAMING_SETTLE_MS\)/);
  assert.match(main, /if \(mode !== 'leetcode'\) await settleTranscript\(\);/);
});

test('live words are sent in 100 ms chunks and an empty interim clears the preview', () => {
  const worklet = fs.readFileSync(path.join(root, 'renderer', 'audio-worklet-processor.js'), 'utf8');
  assert.match(worklet, /this\._bufferSize = 1600;/);
  const handler = renderer.slice(renderer.indexOf("cue.on('stt:interim'"), renderer.indexOf("cue.on('stt:final'"));
  assert.match(handler, /if \(!text\) \{/);
});

test('when live transcription drops, cue keeps listening in batch, says so, and retries live mode', () => {
  const handler = main.slice(main.indexOf('onError: (err) => {'), main.indexOf('onStatusChange: (ch, status)'));
  assert.match(handler, /if \(!streamingMode\) return;/);
  assert.match(handler, /send\('stt:status', \{ channel: 'all', status: 'batch' \}\);/);
  assert.match(handler, /if \(retry\) scheduleStreamingRetry\(\);/);
  assert.match(handler, /const retry = !err\.fatal;/);
  assert.match(main, /function scheduleStreamingRetry\(\)[\s\S]*?if \(initStreamingSTT\(\)\) \{[\s\S]*?stopBatchTranscriber\(\);/);
  assert.match(main, /cancelStreamingRetry\(\);\s+stopBatchTranscriber\(\);/);
  const sttStatus = renderer.slice(renderer.indexOf("cue.on('stt:status'"), renderer.indexOf("cue.on('vad:state'"));
  assert.match(sttStatus, /status === 'batch'/);
});

test('a live strip above the input box shows what each source hears, word by word', () => {
  const strip = html.indexOf('id="live-strip"');
  assert.ok(strip > html.indexOf('id="action-row"') && strip < html.indexOf('id="composer"'), 'strip sits between the actions and the input box');
  assert.match(html, /data-src="mic"[\s\S]*data-src="system"/);
  assert.match(renderer, /function noteLevel\(source, buffer\)/);
  assert.equal((renderer.match(/noteLevel\('mic'/g) || []).length, 2);
  assert.match(renderer, /function reportSystemAudio\(pcm\)[\s\S]*noteLevel\('system', pcm\)/);
  assert.match(renderer, /setInterval\(paintLiveSources, 150\)/);
  const interim = renderer.slice(renderer.indexOf("cue.on('stt:interim'"), renderer.indexOf("cue.on('stt:final'"));
  assert.match(interim, /showLiveInterim\(channel, text \|\| ''\)/);
  const finals = renderer.slice(renderer.indexOf("cue.on('transcript'"), renderer.indexOf('let statusTimer'));
  assert.match(finals, /showLiveFinal\(channel, text\.trim\(\)\)/);
  // the input box is only for typing now: heard speech is not copied into it
  assert.doesNotMatch(renderer, /autoFillInputFromSTT|showInterimInInput|getOrCreateInterimEl/);
  assert.match(styles, /#input \{ font-size: 14px; max-height: 66px; \}/);
  assert.match(renderer, /Math\.min\(input\.scrollHeight, 66\)/);
});

test('PC audio status exposes diagnostics, retry, and Windows sound settings', () => {
  assert.match(html, /<button[^>]*data-src="system"[^>]*aria-controls="pc-audio-details"/);
  assert.match(html, /id="pc-audio-status" role="status"/);
  assert.match(renderer, /systemRetry\.addEventListener\('click',[\s\S]*cue\.startListening\(true\)/);
  assert.match(renderer, /soundSettings\.addEventListener\('click',[\s\S]*cue\.openSoundSettings\(\)/);
});

test('a new answer opens at its top and streaming text does not pull the view down', () => {
  const start = renderer.slice(renderer.indexOf("cue.on('llm:start'"), renderer.indexOf("cue.on('llm:token'"));
  assert.match(start, /group\.classList\.add\('latest'\);\s*sizeLatestResponse\(\);\s*requestAnimationFrame\(\(\) => scrollToResponseTop\(group\)\);/);
  assert.match(renderer, /if \(shouldFollow && !activeResponseGroup\) messages\.scrollTop = messages\.scrollHeight;/);
  assert.match(renderer, /new ResizeObserver\(sizeLatestResponse\)\.observe\(messages\)/);
});
