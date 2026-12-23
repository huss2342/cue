const { app, BrowserWindow, ipcMain, globalShortcut, screen, session, desktopCapturer, shell, dialog, systemPreferences, powerMonitor } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const os = require('os');
const store = require('./src/store');
const { captureScreenshot } = require('./src/screen');
const { createSTT } = require('./src/stt');
const { BatchTranscriber } = require('./src/batch-transcriber');
const { parseDocumentFile } = require('./src/resume');
const { createLLM, resolveModel } = require('./src/llm');
const { startChatWheel } = require('./src/chat-wheel');

const EXPANDED_MIN_WIDTH = 620;
const EXPANDED_MIN_HEIGHT = 480;
const { MODES } = require('./src/prompts');
const { rms16 } = require('./src/wav');
const { createStreamingSTT } = require('./src/stt-streaming');
const { StreamingAudioGate } = require('./src/streaming-audio-gate');
const { buildInterviewContext, detectCategory } = require('./src/interview-context');
const { startAppLink, stopAppLink, recordEvent, appLinkConsentState, revokeAppLinkCaller } = require('./src/applink');
const { DEFAULTS: DEFAULT_SHORTCUTS, resolveShortcuts, findConflicts, isValid: isValidShortcut } = require('./src/shortcuts');
const { toRendererSettings, sanitizeRendererSettingsPatch } = require('./src/settings-view');
const { providerErrorDiagnostic, safeErrorMessage } = require('./src/error-safety');
const { calculateWindowGestureBounds } = require('./src/window-gesture');
const { startWindowsLoopback } = require('./src/windows-loopback');

const MAIN_RENDERER_PATH = path.join(__dirname, 'renderer', 'index.html');
const PERMISSIONS_RENDERER_PATH = path.join(__dirname, 'renderer', 'permissions.html');
const MAIN_RENDERER_URL = pathToFileURL(MAIN_RENDERER_PATH).href;
const PERMISSIONS_RENDERER_URL = pathToFileURL(PERMISSIONS_RENDERER_PATH).href;

const { WhisperModelManager } = require('./src/whisper-model-manager');
const { requireWhisperModel } = require('./src/whisper-model-catalog');
const { locateWhisperRuntime } = require('./src/whisper-runtime');
const { LocalWhisperTranscriber } = require('./src/local-whisper-transcriber');

let win = null;
let isQuitting = false;
let rendererReadyToClose = false;
let rendererClosePending = false;
let rendererCloseTimer = null;
let permissionsTransitioning = false;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();

app.on('second-instance', () => {
  const target = win && !win.isDestroyed() ? win : permWin;
  if (!target || target.isDestroyed()) return;
  if (!target.isVisible()) target.show();
  target.moveTop();
  target.focus();
});
// Which global shortcuts cue actually holds. `globalShortcut.register` returns
// false when another application already owns the combination, and nothing used
// to look at that — so the only symptom was a key that did nothing. Iris reads
// this and can say which key is taken instead of guessing from a screenshot.
const shortcutState = { assist: false, say: false, leetcode: false, smart: false, scrollUp: false, scrollDown: false, hide: false, quit: false };
let activeShortcuts = {}; // accelerator actually in use per action, for the UI legend
let chatWheel = { active: false, stop() {} }; // Alt + wheel anywhere scrolls the chat
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';

// -------- Windows version helpers --------
// WDA_EXCLUDEFROMCAPTURE (setContentProtection) requires Windows 10 build 19041+.
// os.release() returns the NT kernel version e.g. "10.0.19041" or "10.0.22000" (Win11).
function getWindowsBuild() {
  if (!isWindows) return 0;
  const parts = os.release().split('.').map(Number);
  return parts[2] || 0; // third segment is the build number
}
const WIN_BUILD = getWindowsBuild();
const WIN_SUPPORTS_CONTENT_PROTECTION = !isWindows || WIN_BUILD >= 19041;

let permWin = null;
let activeWindowGesture = null;
let expandedWindowBounds = null;
let windowCollapsed = false;
let persistWindowBoundsNow = () => {};

// -------- capture / transcript state --------
const state = { capturing: false, busy: false, transcribing: { you: false, them: false } };
let sttDisabled = false; // set when the key can't reach any speech model (stops retry spam)
const transcript = []; // { channel, text, ts } — capped at MAX_TRANSCRIPT_TURNS
const MAX_TRANSCRIPT_TURNS = 200; // ~30–40 minutes of conversation at normal pace
const STREAM_INACTIVITY_MS = 25000; // abort a stalled LLM stream so state.busy can't wedge forever
const RMS_GATE = 180;
let whisperModelManager = null;
let localWhisperTranscriber = null;
let activeWhisperModelId = null;
let desiredCaptureState = false;
let captureTransition = Promise.resolve(false);
let stopNativeLoopback = null;

function stopWindowsSystemAudio() {
  stopNativeLoopback?.();
  stopNativeLoopback = null;
}

// -------- streaming STT state --------
let streamingSTT = { you: null, them: null }; // streaming STT instances per channel
let streamingMode = false; // true when using WebSocket streaming STT
const audioGates = {
  you: new StreamingAudioGate({
    onsetThreshold: 220,
    offsetThreshold: 130,
    silenceFrames: 18,       // ~540ms silence before end
    onVADState: (state) => send('vad:state', { channel: 'you', speaking: state === 'speech' })
  }),
  them: new StreamingAudioGate({
    onsetThreshold: 200,
    offsetThreshold: 120,
    silenceFrames: 20,       // ~600ms for remote audio (more forgiving)
    onVADState: (state) => send('vad:state', { channel: 'them', speaking: state === 'speech' })
  })
};

function pushTranscript(turn) {
  transcript.push(turn);
  if (transcript.length > MAX_TRANSCRIPT_TURNS) transcript.splice(0, transcript.length - MAX_TRANSCRIPT_TURNS);
}

function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }

function isTrustedMainSender(event) {
  if (!event || !event.sender || event.sender.isDestroyed()) return false;
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  if (win && !win.isDestroyed() && event.sender === win.webContents) {
    return event.senderFrame.url === MAIN_RENDERER_URL;
  }
  return false;
}

function isTrustedPermissionsSender(event) {
  if (!event || !event.sender || event.sender.isDestroyed()) return false;
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  if (permWin && !permWin.isDestroyed() && event.sender === permWin.webContents) {
    return event.senderFrame.url === PERMISSIONS_RENDERER_URL;
  }
  return false;
}

function isTrustedSender(event) {
  return isTrustedMainSender(event) || isTrustedPermissionsSender(event);
}

function requestQuit() {
  if (isQuitting) return;
  isQuitting = true;
  app.quit();
}

function prepareRendererQuit() {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
    rendererReadyToClose = true;
    isQuitting = false;
    requestQuit();
    return;
  }
  if (rendererReadyToClose || rendererClosePending) return;
  rendererClosePending = true;
  send('app:prepare-quit', {});
  // If the renderer is unresponsive, closing must still work. Normal save
  // failures explicitly cancel this timer through app:quit-cancelled.
  rendererCloseTimer = setTimeout(() => {
    rendererReadyToClose = true;
    rendererClosePending = false;
    isQuitting = false;
    requestQuit();
  }, 5000);
}

function handleStartupFailure(error) {
  const message = error && error.message ? error.message : String(error);
  console.error('[cue] startup failed:', message);
  dialog.showErrorBox(
    'cue could not start safely',
    `${message}\n\nYour existing settings files were left in place. Restart cue after unlocking your OS credential store, or restore cue-data.json from cue-data.json.bak.`
  );
  requestQuit();
}

function getWhisperRuntime() {
  return locateWhisperRuntime({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    platform: process.platform,
    architecture: process.arch,
    environment: process.env
  });
}

function publishTranscript(channel, text) {
  if (!text || !text.trim()) return;
  const turn = { channel, text: text.trim(), ts: Date.now() };
  pushTranscript(turn);
  send('transcript', turn);
  send('stt:final', { channel, text: turn.text });
}

async function startLocalWhisper(settings) {
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  const localSettings = settings.localWhisper || {};
  const model = requireWhisperModel(localSettings.modelId || 'base.en');
  const runtime = getWhisperRuntime();
  if (!runtime.available) throw new Error(runtime.message);
  activeWhisperModelId = model.id;
  let transcriber = null;
  try {
    const modelPath = await whisperModelManager.verifyInstalledModel(model.id).catch((error) => {
      if (error.code === 'ENOENT') {
        throw new Error(`Download the ${model.id} model in Settings → Audio before listening.`);
      }
      throw error;
    });

    transcriber = new LocalWhisperTranscriber({
      sessionOptions: {
        executablePath: runtime.executablePath,
        runtimeDirectory: runtime.runtimeDirectory,
        modelPath,
        language: model.englishOnly ? 'en' : (localSettings.language || 'auto'),
        threads: Number(localSettings.threads) || 0,
        tinydiarize: model.tinydiarize
      },
      onTranscript: publishTranscript,
      onSpeechState: (channel, speaking, durationMs) => {
        send('vad:state', { channel, speaking, durationMs });
      },
      onStatus: (status) => send('stt:status', { provider: 'local', ...status }),
      onError: (error) => {
        sttDisabled = true;
        console.log('[local-whisper] error', error && error.message);
        send('stt:status', { provider: 'local', status: 'error' });
        send('status', { message: `Local transcription error: ${error.message}. Audio was not sent to a cloud fallback.` });
      }
    });

    localWhisperTranscriber = transcriber;
    await transcriber.start();
  } catch (error) {
    if (localWhisperTranscriber === transcriber) localWhisperTranscriber = null;
    activeWhisperModelId = null;
    if (transcriber) await transcriber.forceStop().catch(() => {});
    throw error;
  }
}

async function getWhisperOverview() {
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  const runtime = getWhisperRuntime();
  const models = await whisperModelManager.listModels();
  return {
    runtime: {
      available: runtime.available,
      version: runtime.version,
      target: runtime.target,
      message: runtime.message || null
    },
    models
  };
}

// -------- window --------
function createWindow() {
  rendererReadyToClose = false;
  rendererClosePending = false;
  clearTimeout(rendererCloseTimer);
  rendererCloseTimer = null;
  activeWindowGesture = null;
  expandedWindowBounds = null;
  windowCollapsed = false;
  const savedSettings = store.getSettings();
  const primary = screen.getPrimaryDisplay();
  const hasSavedPosition = Number.isFinite(savedSettings.windowX) && Number.isFinite(savedSettings.windowY);
  const display = hasSavedPosition
    ? screen.getDisplayNearestPoint({ x: savedSettings.windowX, y: savedSettings.windowY })
    : primary;
  const { workArea } = display;
  const savedWidth = Number.isFinite(savedSettings.windowWidth) ? savedSettings.windowWidth : 720;
  const savedHeight = Number.isFinite(savedSettings.windowHeight) ? savedSettings.windowHeight : 680;
  const W = Math.max(620, Math.min(workArea.width, savedWidth));
  const H = Math.max(480, Math.min(workArea.height, savedHeight));
  const visibleEdge = 120;
  let startX = hasSavedPosition ? savedSettings.windowX : Math.round(workArea.x + (workArea.width - W) / 2);
  let startY = hasSavedPosition ? savedSettings.windowY : workArea.y + 6;
  startX = Math.max(workArea.x - W + visibleEdge, Math.min(startX, workArea.x + workArea.width - visibleEdge));
  startY = Math.max(workArea.y, Math.min(startY, workArea.y + workArea.height - 48));

  const winOptions = {
    width: W,
    height: H,
    x: startX,
    y: startY,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    // Native resizing shows OS resize cursors on the window edges, visible on screen
    // share. Resizing goes through the in-app corner grip (window:gesture) instead.
    resizable: false,
    minWidth: EXPANDED_MIN_WIDTH,
    minHeight: EXPANDED_MIN_HEIGHT,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // cue listens from launch, with no click: audio contexts must start without a
      // gesture, and capture must keep running while the overlay is hidden.
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false
    }
  };

  // Fix 1: On Windows, set type:'toolbar' which sets WS_EX_TOOLWINDOW.
  // This removes the window from Alt+Tab AND the taskbar entirely.
  // On macOS, this is not needed (dock hiding + Mission Control handle it).
  if (isWindows) {
    winOptions.type = 'toolbar';
  }

  win = new BrowserWindow(winOptions);
  win.setMenuBarVisibility(false);

  // Fix 2: Only call setContentProtection if the OS supports it.
  // On Windows, WDA_EXCLUDEFROMCAPTURE requires build 19041+ (Windows 10 May 2020 Update).
  // On older builds we skip it silently to avoid a no-op and send a warning to the renderer.
  const shouldProtect = !process.env.CUE_NO_PROTECT;
  if (shouldProtect) {
    if (WIN_SUPPORTS_CONTENT_PROTECTION) {
      win.setContentProtection(true);
    } else {
      // Will notify the renderer after it loads
      console.log(`[cue] Windows build ${WIN_BUILD} < 19041 — setContentProtection not supported. Window may appear in screen shares.`);
    }
  }

  win.setAlwaysOnTop(true, 'screen-saver', 1);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  keepOverlayOnTop(win);
  if (isMac && typeof win.setHiddenInMissionControl === 'function') win.setHiddenInMissionControl(true);

  win.loadFile(MAIN_RENDERER_PATH);

  let boundsSaveTimer = null;
  const persistWindowBounds = () => {
    if (!win || win.isDestroyed()) return;
    const liveBounds = win.getBounds();
    const savedBounds = windowCollapsed && expandedWindowBounds
      ? { ...expandedWindowBounds, x: liveBounds.x, y: liveBounds.y }
      : liveBounds;
    try {
      store.setSettings({
        windowX: savedBounds.x,
        windowY: savedBounds.y,
        windowWidth: savedBounds.width,
        windowHeight: savedBounds.height,
      });
    } catch (error) {
      recordEvent({ level: 'error', event: 'settings_save_failed', msg: error.message, frame: 'persistWindowBounds' });
      send('status', { message: 'cue could not save its window position. Your existing settings were left untouched.' });
    }
  };
  persistWindowBoundsNow = persistWindowBounds;
  const saveWindowBounds = () => {
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(persistWindowBounds, 250);
  };
  win.on('move', saveWindowBounds);
  win.on('moved', saveWindowBounds);
  win.on('resize', saveWindowBounds);
  win.on('close', (event) => {
    clearTimeout(boundsSaveTimer);
    persistWindowBounds();
    if (rendererReadyToClose || win.webContents.isDestroyed()) return;
    event.preventDefault();
    prepareRendererQuit();
  });

  win.setTitle('cue');
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== MAIN_RENDERER_URL) event.preventDefault();
  });

  win.webContents.on('did-finish-load', () => {
    win.showInactive();
    win.setTitle('cue');
    // Warn about missing content protection on old Windows builds
    if (isWindows && shouldProtect && !WIN_SUPPORTS_CONTENT_PROTECTION) {
      send('status', {
        message: `Heads up: your Windows version (build ${WIN_BUILD}) does not support screen-share hiding. Upgrade to Windows 10 build 19041+ or Windows 11 to enable invisibility in screen shares.`
      });
    }
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    stopWindowsSystemAudio();
    console.log('[cue] renderer gone', JSON.stringify(d));
    recordEvent({ level: 'fatal', event: 'renderer_gone', code: d && d.reason, msg: 'renderer process ended: ' + JSON.stringify(d), frame: 'BrowserWindow' });
  });
  win.on('closed', () => {
    stopWindowsSystemAudio();
    clearTimeout(rendererCloseTimer);
    rendererCloseTimer = null;
    rendererClosePending = false;
    activeWindowGesture = null;
    expandedWindowBounds = null;
    windowCollapsed = false;
    persistWindowBoundsNow = () => {};
    win = null;
  });
}

// Windows does not keep a topmost window topmost on its own: another app that
// also asks for HWND_TOPMOST lands above it, and locking, sleeping, a display
// change or a show after hide can drop cue back into the normal z-order. So the
// topmost flag is reasserted on every event that can lose it, plus a light
// periodic moveTop() (SetWindowPos without activation, so it never steals focus).
const TOPMOST_REASSERT_MS = 1500;
function keepOverlayOnTop(target) {
  const reassert = () => {
    if (!target || target.isDestroyed() || !target.isVisible()) return;
    if (!target.isAlwaysOnTop()) target.setAlwaysOnTop(true, 'screen-saver', 1);
    target.moveTop();
  };
  const hardReassert = () => {
    if (!target || target.isDestroyed()) return;
    // Toggling forces Windows to re-apply WS_EX_TOPMOST even when Electron's
    // cached state still says the window is on top.
    target.setAlwaysOnTop(false);
    target.setAlwaysOnTop(true, 'screen-saver', 1);
    target.moveTop();
  };
  target.on('blur', reassert);
  target.on('show', hardReassert);
  target.on('restore', hardReassert);
  const onDisplayChange = () => hardReassert();
  screen.on('display-metrics-changed', onDisplayChange);
  screen.on('display-added', onDisplayChange);
  screen.on('display-removed', onDisplayChange);
  const onPowerChange = () => setTimeout(hardReassert, 500);
  powerMonitor.on('resume', onPowerChange);
  powerMonitor.on('unlock-screen', onPowerChange);
  const timer = isWindows ? setInterval(reassert, TOPMOST_REASSERT_MS) : null;
  target.on('closed', () => {
    if (timer) clearInterval(timer);
    screen.removeListener('display-metrics-changed', onDisplayChange);
    screen.removeListener('display-added', onDisplayChange);
    screen.removeListener('display-removed', onDisplayChange);
    powerMonitor.removeListener('resume', onPowerChange);
    powerMonitor.removeListener('unlock-screen', onPowerChange);
  });
}

// -------- batch transcription (providers without a streaming API) --------
// Audio is cut at natural pauses and sent one utterance at a time (src/batch-transcriber.js).
// A failed request never turns listening off on its own: a rate limit waits and retries,
// a network or server error retries once, and only a rejected key or model (which needs
// the user to change a setting) stops transcription.
const STT_RATE_LIMIT_WAIT_MS = 15000;
const STT_NOTICE_INTERVAL_MS = 60000;
const TRANSCRIPT_SETTLE_MS = 4000;
// Clips shorter than this are a cough or a click, not words, and speech models invent
// whole sentences for them. (Utterances include ~300 ms of lead-in, so "yes" still passes.)
const STT_MIN_UTTERANCE_BYTES = 16000 * 2 * 0.5;
const STREAMING_SETTLE_MS = 1500;
const STREAMING_RETRY_MS = 30000;
let streamingRetryTimer = null;
let batchTranscriber = null;
let sttPausedUntil = 0;
let lastSttNoticeAt = 0;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function transcribeUtterance(channel, pcm) {
  if (sttDisabled) return null;
  if (pcm.length < STT_MIN_UTTERANCE_BYTES || rms16(pcm) < RMS_GATE) return null; // a blip or near-silence
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = sttPausedUntil - Date.now();
    if (wait > 0) await sleep(wait);
    if (sttDisabled || !batchTranscriber) return null;
    const settings = store.getSettings();
    const stt = createSTT(settings);
    if (!stt.available) {
      if (!sttDisabled) {
        sttDisabled = true;
        send('status', { message: 'No transcription key set. Add an OpenAI (Whisper), Deepgram, or Gemini key in Settings to enable listening. Screen/LeetCode features work without it.' });
      }
      return null;
    }
    const res = await stt.transcribe(pcm);
    if (!res.error) return res;
    if (handleSttError(res.error, settings) !== 'retry') return null;
  }
  return null;
}

function handleSttError(err, settings) {
  const secrets = Object.values(settings.apiKeys || {});
  const safeMessage = safeErrorMessage(err, { secrets, fallback: 'The transcription provider returned an error.' });
  const diagnostic = providerErrorDiagnostic(err);
  const status = Number(err && err.status);
  console.log('[stt] error', err.provider, err.status, err.code, safeMessage);
  recordEvent({
    level: 'error',
    event: 'stt_rejected',
    code: diagnostic.code,
    msg: diagnostic.message,
    frame: 'handleSttError',
    context: { provider: err.provider, status: Number.isFinite(status) ? status : null, alreadyDisabled: sttDisabled },
  });
  const signal = `${err.code || ''} ${err.message || ''}`;
  const needsUserFix = status === 401 || status === 403 || status === 404 || err.code === 'model_not_found';
  if (needsUserFix) {
    if (!sttDisabled) {
      sttDisabled = true;
      send('status', { message: `Transcription off: your ${err.provider} key or model was rejected. Update it in Settings to resume.` });
    }
    return 'disabled';
  }
  const now = Date.now();
  const rateLimited = status === 429 || /RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit/i.test(signal);
  if (rateLimited) sttPausedUntil = Math.max(sttPausedUntil, now + STT_RATE_LIMIT_WAIT_MS);
  if (now - lastSttNoticeAt > STT_NOTICE_INTERVAL_MS) {
    lastSttNoticeAt = now;
    send('status', {
      message: rateLimited
        ? `${err.provider} is rate-limiting transcription. cue keeps listening and retries automatically.`
        : `Transcription hiccup (${err.provider}): ${safeMessage}. cue keeps listening and retries automatically.`
    });
  }
  return 'retry';
}

function startBatchTranscriber() {
  if (batchTranscriber) return;
  sttPausedUntil = 0;
  batchTranscriber = new BatchTranscriber({
    transcribe: transcribeUtterance,
    onTranscript: (channel, text, endedAt) => {
      const clean = String(text || '').trim();
      if (clean.length <= 1 || /^[?!.,;:\-…]+$/.test(clean)) return;
      const turn = { channel, text: clean, ts: endedAt || Date.now() };
      pushTranscript(turn);
      send('transcript', turn);
    },
    onError: (channel, error) => {
      const currentSettings = store.getSettings();
      const message = safeErrorMessage(error, { secrets: Object.values(currentSettings.apiKeys || {}) });
      const diagnostic = providerErrorDiagnostic(error);
      console.log('[stt] error', message);
      recordEvent({ level: 'error', event: 'stt_failed', code: diagnostic.code, msg: diagnostic.message, frame: 'transcribeUtterance', context: { channel } });
    },
  });
}

function stopBatchTranscriber() {
  if (!batchTranscriber) return;
  batchTranscriber.stop();
  batchTranscriber = null;
}

// Waits briefly for words that were just spoken to reach the transcript, so a reply
// requested right after the interviewer stops talking is built from their question.
async function settleTranscript() {
  // Streaming: finish the sentence being spoken right now (about 0.3 s with Gemini Live).
  const streams = Object.values(streamingSTT).filter((stt) => stt && stt.hasPending && stt.hasPending());
  if (streams.length) {
    try {
      await Promise.all(streams.map((stt) => stt.settle(STREAMING_SETTLE_MS)));
    } catch (_) { /* best effort: answer with what was transcribed */ }
  }
  if (!batchTranscriber || !batchTranscriber.hasPending()) return;
  try {
    await batchTranscriber.settle(TRANSCRIPT_SETTLE_MS);
  } catch (_) { /* best effort: answer with what was transcribed */ }
}

// -------- streaming STT setup --------
function initStreamingSTT() {
  const settings = store.getSettings();
  streamingMode = false;

  ['you', 'them'].forEach((channel) => {
    audioGates[channel].reset();
    const sttInstance = createStreamingSTT(settings, channel, {
      onTranscript: (ch, text) => {
        const turn = { channel: ch, text, ts: Date.now() };
        pushTranscript(turn);
        send('transcript', turn);
        send('stt:final', { channel: ch, text });
      },
      onInterim: (ch, text) => {
        send('stt:interim', { channel: ch, text });
      },
      onError: (err) => {
        if (!streamingMode) return; // the other channel already handled this failure
        const safeMessage = safeErrorMessage(err, { secrets: Object.values(settings.apiKeys || {}) });
        console.log('[streaming-stt] error', err.provider, safeMessage);
        const batchFallbackAvailable = createSTT(settings).available;
        stopStreamingSTT(); // close WebSockets and clear keep-alive intervals
        if (batchFallbackAvailable) {
          // A rejected key or model will not fix itself; anything else (network, server
          // trouble) is retried, so live transcription comes back on its own.
          const retry = !err.fatal;
          send('status', {
            message: `Live transcription (${err.provider}) stopped: ${safeMessage}. cue keeps transcribing sentence by sentence` +
              (retry ? ` and retries live mode in ${Math.round(STREAMING_RETRY_MS / 1000)} s.` : '.')
          });
          send('stt:status', { channel: 'all', status: 'batch' });
          startBatchTranscriber();
          if (retry) scheduleStreamingRetry();
        } else if (!sttDisabled) {
          sttDisabled = true;
          send('status', { message: `Transcription stopped (${err.provider}): ${safeMessage}. The selected provider has no batch fallback.` });
        }
        streamingMode = false;
      },
      onStatusChange: (ch, status) => {
        send('stt:status', { channel: ch, status });
        if (status === 'connected') {
          console.log(`[streaming-stt] ${ch} channel connected`);
        }
      }
    });

    if (sttInstance.type === 'streaming' && sttInstance.instance) {
      streamingMode = true;
      streamingSTT[channel] = sttInstance.instance;
      sttInstance.instance.connect();
    }
  });

  return streamingMode;
}

// After live transcription fell back to batch, try live again a little later.
function scheduleStreamingRetry() {
  if (streamingRetryTimer) return;
  streamingRetryTimer = setTimeout(() => {
    streamingRetryTimer = null;
    if (!state.capturing || streamingMode || localWhisperTranscriber || sttDisabled) return;
    if (initStreamingSTT()) {
      console.log('[streaming-stt] retrying live transcription');
      stopBatchTranscriber();
    }
  }, STREAMING_RETRY_MS);
}

function cancelStreamingRetry() {
  clearTimeout(streamingRetryTimer);
  streamingRetryTimer = null;
}

function stopStreamingSTT() {
  ['you', 'them'].forEach((channel) => {
    if (streamingSTT[channel]) {
      streamingSTT[channel].disconnect();
      streamingSTT[channel] = null;
    }
  });
  streamingMode = false;
}

// -------- audio routing (streaming or batch) --------
function routeAudio(channel, pcmBuffer) {
  const buf = Buffer.from(pcmBuffer);
  if (buf.length % 2 !== 0) return;

  if (localWhisperTranscriber) {
    localWhisperTranscriber.push(channel, buf);
    return;
  }

  if (streamingMode && streamingSTT[channel]) {
    audioGates[channel].push(buf, streamingSTT[channel]);
  } else {
    audioGates[channel].vad.processChunk(buf);
    if (batchTranscriber) batchTranscriber.push(channel, buf);
  }
}

// -------- capture toggle --------
// Mic + system audio are both captured in the RENDERER (getUserMedia for the mic,
// getDisplayMedia loopback for system audio) so they run inside cue's own process
// and use cue's own Screen-Recording grant — no separate helper binary to authorize.
async function setCapturing(active) {
  if (active === state.capturing) return state.capturing;

  if (active) {
    sttDisabled = false; // reset on re-enable
    const settings = store.getSettings();
    if ((settings.sttProvider || 'auto') === 'local') {
      try {
        await startLocalWhisper(settings);
        state.capturing = true;
        console.log('[cue] capture started, mode: local');
        send('capture:state', { active: true, streaming: false, mode: 'local' });
        return true;
      } catch (error) {
        state.capturing = false;
        desiredCaptureState = false;
        if (error.code === 'STARTUP_CANCELLED') {
          send('stt:status', { provider: 'local', status: 'off' });
          send('capture:state', { active: false, streaming: false, mode: 'local' });
          return false;
        }
        send('stt:status', { provider: 'local', status: 'error' });
        send('status', { message: `Local transcription could not start: ${error.message} No audio was sent to a cloud provider.` });
        send('capture:state', { active: false, streaming: false, mode: 'local' });
        return false;
      }
    }

    state.capturing = true;
    // Try streaming first, fall back to batch
    const streaming = initStreamingSTT();
    if (!streaming) {
      startBatchTranscriber();
    }
    console.log('[cue] capture started, mode:', streaming ? 'streaming' : 'batch');
    send('capture:state', { active: true, streaming: streamingMode, mode: streaming ? 'streaming' : 'batch' });
    return true;
  }

  state.capturing = false;
  stopWindowsSystemAudio();
  cancelStreamingRetry();
  stopBatchTranscriber();
  stopStreamingSTT();
  audioGates.you.reset(); audioGates.them.reset();
  const stoppingLocalTranscriber = localWhisperTranscriber;
  localWhisperTranscriber = null;
  send('capture:state', { active: false, streaming: false, mode: stoppingLocalTranscriber ? 'local' : 'off' });
  if (stoppingLocalTranscriber) {
    send('stt:status', { provider: 'local', status: 'stopping' });
    try {
      await stoppingLocalTranscriber.stop();
    } catch (error) {
      console.log('[local-whisper] stop error', error && error.message);
    } finally {
      activeWhisperModelId = null;
    }
  }
  return false;
}

// -------- feature runner --------
const CANCELLED_MESSAGE = 'Stopped by user.';
let cancelActiveRun = null;
async function runFeature(mode, userText) {
  if (state.busy) return;
  const def = MODES[mode];
  if (!def) return;
  const safeUserText = typeof userText === 'string' ? userText.slice(0, 50_000) : '';
  state.busy = true;
  // Words spoken a moment ago may still be on their way to the transcript; wait for
  // them (briefly) so the answer is about the question that was just asked.
  if (mode !== 'leetcode') await settleTranscript();
  if (mode === 'say' && !safeUserText && !transcript.some((turn) => turn.channel === 'them' && turn.text)) {
    state.busy = false;
    send('status', { message: 'No interviewer question has been heard yet. Wait for the question, or paste it, then choose “What should I say?”' });
    send('llm:done', {});
    return;
  }
  let streamSettled = false; // drop stray tokens from a stream we've already abandoned
  // User-initiated stop. Providers expose no abort signal, so cancelling frees the UI and drops
  // any further tokens; the provider request is simply left to finish unobserved.
  let cancelled = false;
  let rejectCancel = () => {};
  const cancelPromise = new Promise((_res, reject) => { rejectCancel = reject; });
  cancelPromise.catch(() => {}); // never an unhandled rejection if cancel lands outside the race
  cancelActiveRun = () => { cancelled = true; rejectCancel(new Error(CANCELLED_MESSAGE)); };
  try {
    const settings = store.getSettings();
    const llm = createLLM(settings);
    const userBubble = def.userBubble !== null
      ? def.userBubble
      : (mode === 'ask' ? safeUserText
        : mode === 'answerThis' ? `"${safeUserText.slice(0, 60)}${safeUserText.length > 60 ? '…' : ''}"`
          : mode === 'assist' && safeUserText ? safeUserText.slice(0, 120) + (safeUserText.length > 120 ? '…' : '')
            : null);
    const categoryTranscript = safeUserText && mode === 'answerThis'
      ? [...transcript, { channel: 'them', text: safeUserText, ts: Date.now() }]
      : transcript;
    const category = mode !== 'leetcode' ? detectCategory(categoryTranscript) : null;
    send('llm:start', { userBubble, small: !!def.small, category, mode });

    if (!llm.ready) {
      const message = llm.configurationError || ('Complete the ' + settings.provider + ' provider settings. Model: ' + (llm.model || 'unset') + '.');
      send('llm:error', { message });
      return;
    }

    let imageDataUrl = null;
    if (def.needsScreen) {
      try {
        imageDataUrl = await captureScreenshot(win && !win.isDestroyed() ? win.getBounds() : null);
        if (!imageDataUrl) throw new Error('No screen source was available.');
      }
      catch (e) {
        recordEvent({ level: 'error', event: 'screen_capture_failed', msg: e && e.message ? e.message : String(e), frame: 'captureScreenshot', context: { mode } });
        const message = process.platform === 'darwin'
          ? 'Screen capture needs permission — grant Screen Recording to cue in System Settings.'
          : process.platform === 'win32'
            ? 'Screen capture failed. Make sure cue is not blocked by Windows privacy or security software, then try again.'
            : 'Screen capture failed. Check your desktop capture permissions, then try again.';
        send('status', { message });
      }
    }

    const settingsForPrompt = store.getSettings();
    const contextBlock = buildInterviewContext(settingsForPrompt, mode, transcript);
    const system = def.buildSystem ? def.buildSystem(contextBlock, settingsForPrompt.aiRules || '') : (def.system || '');
    const built = def.build({ transcript, userText: safeUserText });

    // Watchdog: a provider that stalls mid-stream would otherwise hang the await forever,
    // leaving state.busy = true and wedging every later question until an app restart.
    let watchdog = null;
    let rearm = () => {};
    const stalled = new Promise((_res, reject) => {
      rearm = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => reject(new Error('the model stopped responding (timed out). Please try again.')), STREAM_INACTIVITY_MS);
      };
      rearm();
    });
    if (cancelled) throw new Error(CANCELLED_MESSAGE);
    try {
      await Promise.race([
        llm.stream({
          system,
          turns: [{ role: 'user', text: built }],
          imageDataUrl,
          // Live answers ask for a faster, lighter-thinking model call; coding solves do not.
          quick: mode !== 'leetcode',
          onToken: (t) => {
            if (streamSettled) return;
            rearm();
            const text = def.plainText ? t.replace(/`/g, '') : t;
            if (text) send('llm:token', { text });
          }
        }),
        stalled,
        cancelPromise
      ]);
    } finally {
      streamSettled = true;
      clearTimeout(watchdog);
    }
    send('llm:done', {});
  } catch (e) {
    if (cancelled) {
      // Keep whatever already streamed; the renderer finalizes it as a normal answer.
      send('llm:done', { cancelled: true });
      return;
    }
    const currentSettings = store.getSettings();
    const message = safeErrorMessage(e, { secrets: Object.values(currentSettings.apiKeys || {}) });
    const diagnostic = providerErrorDiagnostic(e);
    recordEvent({ level: 'error', event: 'llm_failed', code: diagnostic.code, msg: diagnostic.message, frame: 'runFeature', context: { mode, provider: currentSettings.provider } });
    send('llm:error', { message });
  } finally {
    streamSettled = true;
    cancelActiveRun = null;
    state.busy = false;
  }
}

// -------- IPC --------
function requireMainSender(event) {
  if (!isTrustedMainSender(event)) throw new Error('Unauthorized IPC sender.');
}

function requirePermissionsSender(event) {
  if (!isTrustedPermissionsSender(event)) throw new Error('Unauthorized IPC sender.');
}

ipcMain.handle('settings:get', (event) => {
  requireMainSender(event);
  return toRendererSettings(store.getSettings());
});
ipcMain.handle('settings:set', (event, patch) => {
  requireMainSender(event);
  sttDisabled = false;
  return toRendererSettings(store.setSettings(sanitizeRendererSettingsPatch(patch)));
});
ipcMain.handle('capture:state', (event) => {
  requireMainSender(event);
  return { active: state.capturing };
});
// Always-on listening: the renderer asks for capture to be on at launch and whenever a
// source dropped. Idempotent, unlike capture:toggle.
ipcMain.handle('capture:ensure', (event) => {
  requireMainSender(event);
  desiredCaptureState = true;
  captureTransition = captureTransition
    .catch(() => state.capturing)
    .then(() => setCapturing(true));
  return captureTransition;
});
// PC-audio (loopback) capture goes through getDisplayMedia, which Chromium only allows
// inside a user gesture. Running the renderer's start function as a gesture lets cue
// start and restart it with no click. Throttled so a failing device cannot spin.
const SYSTEM_AUDIO_RETRY_MS = 8000;
let lastSystemAudioRequestAt = 0;
function startListeningInRenderer(immediate) {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const now = Date.now();
  if (!immediate && now - lastSystemAudioRequestAt < SYSTEM_AUDIO_RETRY_MS) return;
  lastSystemAudioRequestAt = now;
  win.webContents
    .executeJavaScript('window.cueStartListening && window.cueStartListening()', true)
    .catch((error) => console.log('[cue] start listening failed', error && error.message));
}
ipcMain.on('capture:start-listening', (event, immediate) => {
  if (!isTrustedMainSender(event)) return;
  startListeningInRenderer(immediate === true);
});
ipcMain.handle('audio:open-sound-settings', async (event) => {
  requireMainSender(event);
  if (!isWindows) return false;
  await shell.openExternal('ms-settings:sound');
  return true;
});
ipcMain.handle('audio:loopback-start', (event) => {
  requireMainSender(event);
  if (!isWindows || !state.capturing) return false;
  stopWindowsSystemAudio();
  const stop = startWindowsLoopback({
    onPcm: (pcm) => {
      if (stopNativeLoopback !== stop || !state.capturing) return;
      send('audio:loopback', { rms: rms16(pcm) });
      routeAudio('them', pcm);
    },
    onError: (message) => {
      if (stopNativeLoopback !== stop) return;
      stopNativeLoopback = null;
      send('audio:loopback', { error: message });
    }
  });
  stopNativeLoopback = stop;
  return true;
});
ipcMain.on('audio:loopback-stop', (event) => {
  if (isTrustedMainSender(event)) stopWindowsSystemAudio();
});
ipcMain.handle('whisper:models', (event) => {
  requireMainSender(event);
  return getWhisperOverview();
});
ipcMain.handle('whisper:model-download', async (event, modelId) => {
  requireMainSender(event);
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  const result = await whisperModelManager.download(modelId, (progress) => send('whisper:download-progress', progress));
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('whisper:model-cancel', (event, modelId) => {
  requireMainSender(event);
  if (!whisperModelManager) return false;
  return whisperModelManager.cancelDownload(modelId);
});
ipcMain.handle('whisper:model-delete', async (event, modelId) => {
  requireMainSender(event);
  requireWhisperModel(modelId);
  if (activeWhisperModelId === modelId) {
    throw new Error('Stop listening before deleting the active model.');
  }
  const result = await whisperModelManager.deleteModel(modelId);
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('whisper:model-import', async (event, modelId) => {
  requireMainSender(event);
  if (!whisperModelManager) throw new Error('The local Whisper model manager is not ready.');
  requireWhisperModel(modelId);
  if (activeWhisperModelId === modelId) {
    throw new Error('Stop listening before replacing the active model.');
  }
  const selection = await dialog.showOpenDialog(win, {
    title: `Import ggml-${modelId}.bin`,
    properties: ['openFile'],
    filters: [{ name: 'whisper.cpp model', extensions: ['bin'] }]
  });
  if (selection.canceled || !selection.filePaths[0]) return { cancelled: true };
  const result = await whisperModelManager.importModel(modelId, selection.filePaths[0]);
  send('whisper:models-changed', { modelId });
  return result;
});
ipcMain.handle('platform:info', (event) => {
  requireMainSender(event);
  return {
    platform: process.platform,
    winBuild: WIN_BUILD,
    winSupportsContentProtection: WIN_SUPPORTS_CONTENT_PROTECTION,
    chatWheelActive: chatWheel.active,
    shortcuts: Object.fromEntries(Object.entries(activeShortcuts).map(([name, accelerator]) => [name, { accelerator, registered: !!shortcutState[name] }]))
  };
});
ipcMain.handle('transcript:clear', (event) => {
  requireMainSender(event);
  transcript.splice(0, transcript.length);
  return { ok: true };
});
ipcMain.on('ask', (event, payload) => {
  if (!isTrustedMainSender(event) || !payload || typeof payload !== 'object') return;
  if (typeof payload.mode !== 'string' || !MODES[payload.mode]) return;
  runFeature(payload.mode, typeof payload.text === 'string' ? payload.text : '');
});
ipcMain.on('ask:cancel', (event) => {
  if (!isTrustedMainSender(event)) return;
  if (cancelActiveRun) cancelActiveRun();
});
ipcMain.on('mic:pcm', (event, arrayBuffer) => {
  if (!isTrustedMainSender(event) || !state.capturing || !arrayBuffer || arrayBuffer.byteLength > 2_000_000) return;
  routeAudio('you', arrayBuffer);
});
ipcMain.on('system:pcm', (event, arrayBuffer) => {
  if (!isTrustedMainSender(event) || !state.capturing || !arrayBuffer || arrayBuffer.byteLength > 2_000_000) return;
  routeAudio('them', arrayBuffer);
});
ipcMain.on('window:gesture', (event, payload) => {
  if (!isTrustedMainSender(event) || !win || win.isDestroyed() || !payload || typeof payload !== 'object') return;
  const point = { x: Number(payload.screenX), y: Number(payload.screenY) };
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  if (payload.phase === 'start') {
    const action = payload.action;
    const edge = typeof payload.edge === 'string' ? payload.edge : '';
    if (action !== 'move' && action !== 'resize') return;
    if (action === 'resize' && (windowCollapsed || !/^(?:n|s|e|w|ne|nw|se|sw)$/.test(edge))) return;
    // The window is non-resizable at rest (no edge resize cursors), but Windows
    // won't shrink a non-resizable window via setBounds. Allow it for the drag only.
    if (action === 'resize') win.setResizable(true);
    activeWindowGesture = {
      action,
      edge,
      startPoint: point,
      startBounds: win.getBounds(),
    };
    return;
  }
  if (!activeWindowGesture) return;
  if (payload.phase === 'move') {
    const { workArea } = screen.getDisplayNearestPoint(point);
    const bounds = calculateWindowGestureBounds({
      ...activeWindowGesture,
      currentPoint: point,
      minWidth: EXPANDED_MIN_WIDTH,
      minHeight: EXPANDED_MIN_HEIGHT,
      maxWidth: workArea.width,
      maxHeight: workArea.height,
    });
    win.setBounds(bounds, false);
    if (windowCollapsed && expandedWindowBounds) {
      expandedWindowBounds.x = bounds.x;
      expandedWindowBounds.y = bounds.y;
    }
    return;
  }
  if (payload.phase === 'end' || payload.phase === 'cancel') {
    if (activeWindowGesture.action === 'resize') win.setResizable(false);
    activeWindowGesture = null;
    persistWindowBoundsNow();
  }
});
ipcMain.on('window:set-collapsed', (event, collapsed) => {
  if (!isTrustedMainSender(event) || typeof collapsed !== 'boolean' || !win || win.isDestroyed()) return;
  if (collapsed === windowCollapsed) return;
  activeWindowGesture = null;
  if (collapsed) {
    expandedWindowBounds = win.getBounds();
    windowCollapsed = true;
    win.setMinimumSize(620, 64);
    win.setBounds({ ...expandedWindowBounds, height: 64 }, false);
    return;
  }
  const liveBounds = win.getBounds();
  const restoreBounds = expandedWindowBounds
    ? { ...expandedWindowBounds, x: liveBounds.x, y: liveBounds.y }
    : { ...liveBounds, height: 680 };
  windowCollapsed = false;
  expandedWindowBounds = null;
  win.setMinimumSize(EXPANDED_MIN_WIDTH, EXPANDED_MIN_HEIGHT);
  win.setBounds(restoreBounds, false);
});
const ALLOWED_EXTERNAL_PANES = new Set([
  'ms-settings:privacy-microphone',
  'ms-settings:privacy-screenrecorder',
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
]);
ipcMain.on('open-pane', (event, url) => {
  if (!isTrustedSender(event) || typeof url !== 'string' || !ALLOWED_EXTERNAL_PANES.has(url)) return;
  shell.openExternal(url).catch(() => {});
});
ipcMain.on('app:quit', (event) => {
  if (!isTrustedSender(event)) return;
  clearTimeout(rendererCloseTimer);
  rendererCloseTimer = null;
  rendererClosePending = false;
  rendererReadyToClose = true;
  // app.quit() may already have been cancelled by the close interceptor.
  isQuitting = false;
  requestQuit();
});
ipcMain.on('app:quit-cancelled', (event) => {
  if (!isTrustedMainSender(event)) return;
  clearTimeout(rendererCloseTimer);
  rendererCloseTimer = null;
  rendererClosePending = false;
  isQuitting = false;
});
ipcMain.on('log', (event, msg) => {
  if (!isTrustedSender(event) || typeof msg !== 'string') return;
  console.log('[renderer]', msg.slice(0, 2000).replace(/[\r\n]+/g, ' '));
});
// -------- resume / job-description file import --------
// The dialog runs in MAIN and is filtered to pdf/docx; the renderer never supplies a path.
// The parsed text is RETURNED to the renderer, which drops it into the existing
// #resume-text / #job-description textareas so settings keep a single source of truth.
async function pickAndParseDocument() {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'Resume / Job description', extensions: ['pdf', 'docx'] }]
  });
  if (res.canceled || !res.filePaths.length) return null;
  const filePath = res.filePaths[0];
  const text = await parseDocumentFile(filePath);
  return { fileName: path.basename(filePath), text };
}
ipcMain.handle('profile:pickDocument', async (event) => {
  requireMainSender(event);
  try {
    const picked = await pickAndParseDocument();
    if (!picked) return { canceled: true };
    return { canceled: false, fileName: picked.fileName, text: picked.text };
  } catch (e) {
    return { canceled: false, error: (e && e.message) || String(e) };
  }
});
ipcMain.handle('applink:state', (event) => {
  requireMainSender(event);
  return appLinkConsentState();
});
ipcMain.handle('applink:revoke', (event, callerId) => {
  requireMainSender(event);
  if (typeof callerId !== 'string' || callerId.length > 512) return false;
  return revokeAppLinkCaller(callerId);
});

// -------- permissions IPC --------
ipcMain.handle('permissions:check', (event) => {
  requirePermissionsSender(event);
  return getPermissionStatus();
});
ipcMain.on('permissions:continue', async (event) => {
  if (!isTrustedPermissionsSender(event) || permissionsTransitioning) return;
  permissionsTransitioning = true;
  try {
    const status = await getPermissionStatus();
    if (status.mic !== 'granted' || status.screen !== 'granted') return;
    const permissionWindow = permWin;
    // Create the real window before closing the gate. Closing the only window
    // first can fire window-all-closed and terminate the process mid-transition.
    launchApp();
    if (permissionWindow && !permissionWindow.isDestroyed()) permissionWindow.close();
  } catch (error) {
    handleStartupFailure(error);
  } finally {
    permissionsTransitioning = false;
  }
});

// -------- shortcuts --------
// Flip between the Fast and Smart model tiers from anywhere, then tell the window
// so the pill and a toast show which model the next answer will use.
function toggleSmartModel() {
  try {
    const next = !store.getSettings().smart;
    const updated = store.setSettings({ smart: next });
    send('smart:changed', { smart: !!updated.smart, model: resolveModel(updated), provider: updated.provider });
  } catch (error) {
    recordEvent({ level: 'warn', event: 'smart_toggle_failed', msg: error && error.message ? error.message : String(error), frame: 'toggleSmartModel' });
  }
}

function registerShortcuts() {
  const shortcuts = resolveShortcuts(store.getSettings().shortcuts);
  const handlers = {
    assist: () => {
      if (win && !win.isDestroyed() && win.isFocused()) send('shortcut:assist', {});
      else runFeature('assist', '');
    },
    say: () => {
      if (win && !win.isDestroyed() && win.isFocused()) send('shortcut:say', {});
      else runFeature('say', '');
    },
    leetcode: () => runFeature('leetcode', ''),
    smart: toggleSmartModel,
    // The wheel only reaches cue while the pointer is over it. These let the chat be
    // scrolled while another app (a browser, an editor) has focus.
    scrollUp: () => send('chat:scroll', { direction: -1 }),
    scrollDown: () => send('chat:scroll', { direction: 1 }),
    hide: () => send('hide:toggle', {}),
    quit: prepareRendererQuit,
  };
  for (const name of Object.keys(handlers)) {
    if (!isValidShortcut(shortcuts[name])) shortcuts[name] = DEFAULT_SHORTCUTS[name];
  }
  activeShortcuts = Object.fromEntries(Object.keys(handlers).map((name) => [name, shortcuts[name]]));
  const conflicts = findConflicts(Object.fromEntries(Object.keys(handlers).map((name) => [name, shortcuts[name]])));
  const conflicted = new Set(conflicts.flatMap(([a, b]) => [a, b]));
  for (const [name, handler] of Object.entries(handlers)) {
    try {
      shortcutState[name] = !conflicted.has(name) && globalShortcut.register(shortcuts[name], handler);
    } catch (_) {
      shortcutState[name] = false;
    }
  }
  for (const [name, wasRegistered] of Object.entries(shortcutState)) {
    if (!wasRegistered) {
      recordEvent({ level: 'warn', event: 'shortcut_unavailable', msg: 'another application holds the ' + name + ' shortcut', frame: 'registerShortcuts', context: { shortcut: name } });
    }
  }
}

// -------- permissions --------
// systemPreferences.getMediaAccessStatus('screen') is unreliable: it can return
// 'not-determined' or 'denied' even after the user has granted Screen Recording,
// especially in dev mode (unsigned / no proper app bundle).  As a fallback we
// actually attempt a capture and inspect the thumbnail — if it contains any
// non-zero pixel data, macOS is giving us real screen content, i.e. granted.
async function verifyScreenAccess() {
  const sysStatus = systemPreferences.getMediaAccessStatus('screen');
  if (sysStatus === 'granted') return 'granted';

  // Fallback: try an actual capture and check the thumbnail for real pixels.
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 16, height: 16 },
    });
    if (sources.length > 0) {
      const bmp = sources[0].thumbnail.toBitmap();
      // toBitmap() returns raw RGBA bytes; any non-zero byte means real content
      if (bmp && bmp.some(byte => byte !== 0)) return 'granted';
    }
  } catch (_) {}

  return sysStatus;  // return the original system status if fallback didn't help
}

async function getPermissionStatus() {
  if (process.platform !== 'darwin') return { mic: 'granted', screen: 'granted' };
  return {
    mic: systemPreferences.getMediaAccessStatus('microphone'),
    screen: await verifyScreenAccess(),
  };
}

async function requestPermissions() {
  if (process.platform !== 'darwin') return true;

  // Trigger the macOS microphone permission dialog (first-use only)
  const micStatus = systemPreferences.getMediaAccessStatus('microphone');
  if (micStatus !== 'granted') {
    await systemPreferences.askForMediaAccess('microphone');
  }

  // Trigger the macOS screen-recording permission dialog (first-use only).
  // There is no askForMediaAccess('screen'), but attempting to enumerate
  // sources via desktopCapturer will cause macOS to prompt the user.
  const screenStatus = await verifyScreenAccess();
  if (screenStatus !== 'granted') {
    try { await desktopCapturer.getSources({ types: ['screen'] }); } catch (_) {}
  }

  const status = await getPermissionStatus();
  return status.mic === 'granted' && status.screen === 'granted';
}

function createPermissionsWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const W = 500, H = 540;
  permWin = new BrowserWindow({
    width: W,
    height: H,
    x: Math.round(workArea.x + (workArea.width - W) / 2),
    y: Math.round(workArea.y + (workArea.height - H) / 2),
    frame: false,
    transparent: true,
    hasShadow: true,
    resizable: false,
    skipTaskbar: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'permissions-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    }
  });
  permWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  permWin.webContents.on('will-navigate', (event, url) => {
    if (url !== PERMISSIONS_RENDERER_URL) event.preventDefault();
  });
  permWin.loadFile(PERMISSIONS_RENDERER_PATH);
  permWin.webContents.on('did-finish-load', () => permWin.show());
  permWin.on('closed', () => { permWin = null; });
}

// -------- launch (called after permissions are confirmed) --------
function launchApp() {
  if (isMac && app.dock) app.dock.hide();

  whisperModelManager = new WhisperModelManager({ userDataPath: app.getPath('userData') });

  const allowMedia = (permission) => permission === 'media' || permission === 'microphone' || permission === 'audioCapture' || permission === 'display-capture' || permission === 'screen';
  const isCueContents = (contents) => !!(
    contents && (
      (win && !win.isDestroyed() && contents === win.webContents) ||
      (permWin && !permWin.isDestroyed() && contents === permWin.webContents)
    )
  );
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(isCueContents(contents) && allowMedia(permission));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission) => {
    return isCueContents(contents) && allowMedia(permission);
  });

  // Windows supports programmatic loopback. On macOS 15+, Electron's native
  // picker must own the request end-to-end; custom-handler loopback can return
  // an already-ended silent track while appearing successful.
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!win || win.isDestroyed() || !request.frame || request.frame !== win.webContents.mainFrame) {
      callback({});
      return;
    }
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (!sources.length) return callback({});
      const streams = { video: sources[0] };
      if (isWindows) streams.audio = 'loopback';
      callback(streams);
    }).catch(() => callback({}));
  }, { useSystemPicker: isMac });

  // Started before the shortcuts so their registration failures are recorded.
  startAppLink({
    snapshot: () => ({
      state,
      transcript,
      settings: store.getSettings(),
      sttDisabled,
      shortcuts: { ...shortcutState },
      windowAlive: !!(win && !win.isDestroyed()),
    }),
    setCapturing,
    // Looked up rather than captured: the window is recreated on 'activate',
    // so a reference taken at startup goes stale.
    getWindow: () => win,
  });

  createWindow();
  registerShortcuts();
  chatWheel.stop();
  chatWheel = startChatWheel({
    onScroll: (pixels) => send('chat:scroll', { pixels }),
    log: (error) => recordEvent({ level: 'warn', event: 'chat_wheel_unavailable', msg: error && error.message ? error.message : String(error), frame: 'startChatWheel' })
  });
}

// -------- lifecycle --------
app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  app.setName('cue');
  process.title = 'cue';

  if (isMac) {
    const allGranted = await requestPermissions();
    if (!allGranted) {
      // Show the permissions gate — the dock stays visible so the user can find the app
      createPermissionsWindow();
      app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createPermissionsWindow(); });
      return;
    }
  }

  launchApp();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch(handleStartupFailure);

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  chatWheel.stop();
  desiredCaptureState = false;
  state.capturing = false;
  stopWindowsSystemAudio();
  cancelStreamingRetry();
  stopBatchTranscriber();
  stopStreamingSTT();
  // Best effort, deliberately not blocking the quit: the library also removes
  // the instance file from a `process.on('exit')` handler, and a file left
  // behind is harmless anyway because readers check whether the PID is alive.
  // Delaying shutdown to tidy a directory would be the wrong trade.
  stopAppLink();
  if (whisperModelManager?.activeDownload) {
    whisperModelManager.cancelDownload(whisperModelManager.activeDownload.modelId);
  }
  if (localWhisperTranscriber) localWhisperTranscriber.forceStop().catch(() => {});
});
app.on('window-all-closed', (e) => {
  // Don't quit while the permissions window is open — the user may be in System Settings
  if (permWin) { e.preventDefault(); return; }
  requestQuit();
});
