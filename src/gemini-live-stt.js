// Streaming speech-to-text with Gemini Live (gemini-3.5-transcribe-live), using the same
// Gemini key as the rest of cue. Words arrive about half a second after they are spoken.
//
// Protocol notes (ai.google.dev/gemini-api/docs/live-api/live-transcribe):
// - interimInputTranscription.text is the whole current segment so far; it is rewritten as
//   the speaker goes on, so it is shown as a preview and never stored.
// - inputTranscription.text is one finished segment (VERBATIM mode: append, don't replace).
//   It arrives about half a second after the speaker pauses.
// - audioStreamEnd makes the server finish the current segment at once; the next audio
//   message reopens the stream. settle() uses this when a reply is asked for mid-sentence.
// - A session lasts at most 10 minutes, so a fresh one replaces it before then.
'use strict';

// Gemini Live does not invent words for silence the way Whisper does ("Thank you.",
// "Okay." on noise), so short real replies such as "Okay." are kept: only text with no
// letters or digits at all is dropped.
function isNoise(text) {
  return !/[\p{L}\p{N}]/u.test(text || '');
}

const GEMINI_LIVE_STT_MODEL = 'gemini-3.5-transcribe-live';
const GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const AUDIO_MIME = 'audio/pcm;rate=16000';
const WS_OPEN = 1;

const DEFAULT_TIMINGS = Object.freeze({
  // Replace a session after rotateMs at the first pause, and by hardRotateMs at the latest.
  rotateMs: 8 * 60 * 1000,
  hardRotateMs: 9 * 60 * 1000,
  rotateRetryMs: 5000,
  // A replaced session gets this long to send its last words before it is closed.
  retireCloseMs: 4000,
  retireIdleCloseMs: 1500,
  // A session that ends before living this long counts as a failed connection.
  healthySessionMs: 30000,
  // First reconnect delay after a failure; doubles each time, up to 8 s.
  retryDelayMs: 500,
});
// Audio kept while (re)connecting, so nothing said during a reconnect is lost.
const MAX_PENDING_BYTES = 16000 * 2 * 10;
const MAX_FAILED_CONNECTS = 5;
// Google rejects a bad key with close code 1007 and an unknown model with 1008, each with a
// reason. Those cannot be fixed by reconnecting. Other server reasons below (no access,
// billing, quota) stop live mode too, but only as the server's close reason: local socket
// errors such as "getaddrinfo ENOTFOUND" (no network) are always retried.
const FATAL_CLOSE_CODES = new Set([1007, 1008]);
const FATAL_REASON = /api.?key|permission|unauthori[sz]ed|forbidden|billing|quota|resource.?exhausted/i;
const RETRY_LATER_REASON = /quota|resource.?exhausted/i;

class GeminiLiveSTT {
  constructor(apiKey, options = {}) {
    this.apiKey = apiKey;
    this.model = options.model || GEMINI_LIVE_STT_MODEL;
    this.languageCodes = options.languageCodes || ['en-US'];
    this.vocabulary = (options.vocabulary || []).filter(Boolean).slice(0, 100);
    this.WebSocket = options.WebSocket || null;
    this.now = options.now || Date.now;
    this.timings = { ...DEFAULT_TIMINGS, ...(options.timings || {}) };
    this.onTranscript = options.onTranscript || (() => {});
    this.onInterim = options.onInterim || (() => {});
    this.onError = options.onError || (() => {});
    this.onStatusChange = options.onStatusChange || (() => {});

    this._closed = true;
    this._active = null; // the session audio goes to
    this._next = null; // a replacement that is still connecting
    this._retiring = new Set(); // replaced sessions finishing their last words
    this._pending = [];
    this._pendingBytes = 0;
    this._failedConnects = 0;
    this._reconnectTimer = null;
    this._rotateRetryAt = 0;
    this._settleWaiters = [];
  }

  connect() {
    if (!this._closed) return;
    this._closed = false;
    this._failedConnects = 0;
    this._active = this._open();
  }

  sendAudio(pcm) {
    if (this._closed || !pcm) return;
    const chunk = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
    if (!chunk.length) return;
    this._maybeRotate();
    const session = this._active;
    if (session && session.ready && this._sendAudio(session, chunk)) return;
    this._pending.push(chunk);
    this._pendingBytes += chunk.length;
    while (this._pendingBytes > MAX_PENDING_BYTES && this._pending.length) {
      this._pendingBytes -= this._pending.shift()?.length || 0;
    }
  }

  finishAudio() {
    if (this._closed) return;
    const session = this._active;
    if (session && session.ready && this._send(session, { realtimeInput: { audioStreamEnd: true } })) return;
    if (this._pending.at(-1)) this._pending.push(null);
  }

  // True while words have been heard that are not in a finished segment yet.
  hasPending() {
    return !!this._interimText();
  }

  // Finishes the segment being spoken now, so a reply asked for mid-sentence includes it.
  // Resolves when every heard word is final, or after timeoutMs.
  settle(timeoutMs = 1500) {
    if (!this.hasPending()) return Promise.resolve();
    for (const session of this._sessions()) {
      if (session.ready && session.interim) this._send(session, { realtimeInput: { audioStreamEnd: true } });
    }
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { clearTimeout(timer); resolve(); };
      timer = setTimeout(() => {
        this._settleWaiters = this._settleWaiters.filter((fn) => fn !== done);
        resolve();
      }, timeoutMs);
      this._settleWaiters.push(done);
    });
  }

  disconnect() {
    this._closed = true;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    // Words heard but not finished yet are kept rather than dropped.
    for (const session of this._sessions()) this._keepInterim(session);
    this.onInterim('');
    for (const session of [this._active, this._next, ...this._retiring]) {
      if (session) this._closeSession(session);
    }
    this._active = null;
    this._next = null;
    this._retiring.clear();
    this._pending = [];
    this._pendingBytes = 0;
    this._resolveSettled();
  }

  // ---- internals ----

  _open() {
    const session = {
      ws: null,
      ready: false,
      readyAt: 0,
      openedAt: this.now(),
      interim: '',
      retiring: false,
      closed: false,
      error: '',
      retireTimer: null,
    };
    try {
      const WebSocketImpl = this.WebSocket || require('ws');
      session.ws = new WebSocketImpl(`${GEMINI_LIVE_URL}?key=${encodeURIComponent(this.apiKey)}`);
    } catch (error) {
      session.closed = true;
      setTimeout(() => this._onClose(session, 0, error && error.message), 0);
      return session;
    }
    session.ws.on('open', () => this._send(session, { setup: this._setupMessage() }));
    session.ws.on('message', (data) => this._onMessage(session, data));
    session.ws.on('close', (code, reason) => this._onClose(session, code, reason));
    // 'close' always follows 'error'; keep the reason for it.
    session.ws.on('error', (error) => { session.error = (error && error.message) || String(error); });
    return session;
  }

  _setupMessage() {
    const transcription = { languageCodes: this.languageCodes, mode: 'VERBATIM' };
    if (this.vocabulary.length) transcription.customVocabulary = this.vocabulary;
    return {
      model: `models/${this.model}`,
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: transcription,
    };
  }

  _send(session, message) {
    if (!session || !session.ws || session.ws.readyState !== WS_OPEN) return false;
    try {
      session.ws.send(JSON.stringify(message));
      return true;
    } catch (_) {
      return false;
    }
  }

  _sendAudio(session, chunk) {
    return this._send(session, { realtimeInput: { audio: { data: chunk.toString('base64'), mimeType: AUDIO_MIME } } });
  }

  _onMessage(session, data) {
    let message;
    try { message = JSON.parse(String(data)); } catch (_) { return; }
    if (!message || typeof message !== 'object') return;
    if (message.setupComplete) {
      this._onReady(session);
      return;
    }
    if (message.goAway) {
      if (session === this._active) this._rotate();
      return;
    }
    const content = message.serverContent;
    if (!content) return;
    const final = content.inputTranscription && content.inputTranscription.text;
    const interim = content.interimInputTranscription && content.interimInputTranscription.text;
    if (typeof final === 'string') this._onFinal(session, final);
    if (typeof interim === 'string') this._onInterim(session, interim);
  }

  _onReady(session) {
    if (session.closed || this._closed) return;
    session.ready = true;
    session.readyAt = this.now();
    if (session === this._next) {
      const previous = this._active;
      this._active = session;
      this._next = null;
      if (previous) this._retire(previous);
    }
    if (session !== this._active) return;
    const pending = this._pending;
    this._pending = [];
    this._pendingBytes = 0;
    for (const chunk of pending) {
      if (chunk) this._sendAudio(session, chunk);
      else this._send(session, { realtimeInput: { audioStreamEnd: true } });
    }
    this.onStatusChange('connected');
  }

  _onInterim(session, text) {
    if (session.closed) return;
    session.interim = String(text || '').trim();
    this.onInterim(this._interimText());
  }

  _onFinal(session, text) {
    session.interim = '';
    const clean = String(text || '').trim();
    if (!isNoise(clean)) this.onTranscript(clean);
    this.onInterim(this._interimText());
    this._resolveSettled();
    if (session.retiring) this._closeSession(session);
  }

  _onClose(session, code, reason) {
    if (session.closedHandled) return;
    session.closedHandled = true;
    session.closed = true;
    clearTimeout(session.retireTimer);
    this._retiring.delete(session);
    if (this._keepInterim(session)) this.onInterim(this._interimText());
    this._resolveSettled();
    if (this._closed || session.retiring) return;

    const lived = session.ready ? this.now() - session.readyAt : 0;
    if (lived >= this.timings.healthySessionMs) this._failedConnects = 0;
    else this._failedConnects++;

    if (session === this._next) {
      // A replacement failed to connect; the current session keeps going for now.
      this._next = null;
      this._rotateRetryAt = this.now() + this.timings.rotateRetryMs;
      return;
    }
    if (session !== this._active) return;
    this._active = null;
    this.onStatusChange('disconnected');

    const serverReason = String(reason || '').trim();
    const stop = FATAL_CLOSE_CODES.has(code) || FATAL_REASON.test(serverReason);
    if (stop || this._failedConnects >= MAX_FAILED_CONNECTS) {
      this._closed = true;
      this._pending = [];
      this._pendingBytes = 0;
      const why = serverReason || session.error || `Gemini Live closed the connection (${code})`;
      // fatal: the key or model was rejected, so retrying later would fail the same way.
      // Quota and network trouble pass, so the caller may retry live mode later.
      const fatal = stop && !RETRY_LATER_REASON.test(serverReason);
      this.onError({ provider: 'gemini-live', message: why, status: code || null, fatal });
      return;
    }
    // A healthy session that ended (time limit, server restart) is replaced at once;
    // repeated failures back off.
    const delay = lived >= this.timings.healthySessionMs ? 0 : Math.min(this.timings.retryDelayMs * 2 ** (this._failedConnects - 1), 8000);
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._closed && !this._active) this._active = this._open();
    }, delay);
  }

  _maybeRotate() {
    const session = this._active;
    if (!session || !session.ready || this._next || this.now() < this._rotateRetryAt) return;
    const age = this.now() - session.readyAt;
    if (age >= this.timings.hardRotateMs || (age >= this.timings.rotateMs && !session.interim)) this._rotate();
  }

  _rotate() {
    if (this._closed || this._next) return;
    this._next = this._open();
  }

  _retire(session) {
    session.retiring = true;
    this._retiring.add(session);
    if (!session.interim) {
      session.retireTimer = setTimeout(() => this._closeSession(session), this.timings.retireIdleCloseMs);
      return;
    }
    this._send(session, { realtimeInput: { audioStreamEnd: true } });
    session.retireTimer = setTimeout(() => this._closeSession(session), this.timings.retireCloseMs);
  }

  _closeSession(session) {
    session.retiring = true;
    clearTimeout(session.retireTimer);
    this._retiring.delete(session);
    this._keepInterim(session);
    if (!session.ws) return;
    try { session.ws.close(1000); } catch (_) { /* already closed */ }
  }

  // Publishes a session's unfinished words as a final segment. Returns true if it had any.
  _keepInterim(session) {
    const text = session.interim;
    session.interim = '';
    if (!text) return false;
    if (!isNoise(text)) this.onTranscript(text);
    return true;
  }

  _sessions() {
    return [...this._retiring, this._active].filter(Boolean);
  }

  _interimText() {
    return this._sessions().map((session) => session.interim).filter(Boolean).join(' ');
  }

  _resolveSettled() {
    if (this.hasPending() || !this._settleWaiters.length) return;
    const waiters = this._settleWaiters;
    this._settleWaiters = [];
    for (const done of waiters) done();
  }
}

module.exports = {
  GeminiLiveSTT,
  GEMINI_LIVE_STT_MODEL,
  GEMINI_LIVE_URL,
  DEFAULT_TIMINGS,
};
