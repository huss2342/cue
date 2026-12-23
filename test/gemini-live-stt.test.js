const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { GeminiLiveSTT, GEMINI_LIVE_URL } = require('../src/gemini-live-stt');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// A stand-in for the `ws` WebSocket, driven by the test.
function fakeSockets() {
  const sockets = [];
  class FakeWS extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close(code) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedWith = code;
      setImmediate(() => this.emit('close', code || 1000, Buffer.from('')));
    }
    // test helpers
    open() { this.readyState = 1; this.emit('open'); }
    ready() { this.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} }))); }
    connect() { this.open(); this.ready(); }
    server(message) { this.emit('message', Buffer.from(JSON.stringify(message))); }
    interim(text) { this.server({ serverContent: { interimInputTranscription: { text } } }); }
    final(text) { this.server({ serverContent: { inputTranscription: { text } } }); }
    serverClose(code, reason) { this.readyState = 3; this.emit('close', code, Buffer.from(reason || '')); }
    audio() { return this.sent.filter((m) => m.realtimeInput && m.realtimeInput.audio).map((m) => Buffer.from(m.realtimeInput.audio.data, 'base64')); }
    streamEnds() { return this.sent.filter((m) => m.realtimeInput && m.realtimeInput.audioStreamEnd).length; }
  }
  return { FakeWS, sockets };
}

function makeStt(options = {}) {
  const { FakeWS, sockets } = fakeSockets();
  const events = { finals: [], interims: [], errors: [], statuses: [] };
  let clock = 1_000_000;
  const stt = new GeminiLiveSTT('key with/odd+chars', {
    WebSocket: FakeWS,
    now: () => clock,
    onTranscript: (text) => events.finals.push(text),
    onInterim: (text) => events.interims.push(text),
    onError: (error) => events.errors.push(error),
    onStatusChange: (status) => events.statuses.push(status),
    ...options,
  });
  return { stt, sockets, events, advance: (ms) => { clock += ms; } };
}

const pcm = (byte, length = 3200) => Buffer.alloc(length, byte);

test('sets up a verbatim English transcription session and sends audio buffered before it was ready', () => {
  const { stt, sockets, events } = makeStt({ vocabulary: ['Kubernetes', '', 'Ground Control'] });
  stt.connect();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, `${GEMINI_LIVE_URL}?key=${encodeURIComponent('key with/odd+chars')}`);

  stt.sendAudio(pcm(1)); // before the socket is open
  sockets[0].open();
  assert.deepEqual(sockets[0].sent[0], {
    setup: {
      model: 'models/gemini-3.5-transcribe-live',
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: { languageCodes: ['en-US'], mode: 'VERBATIM', customVocabulary: ['Kubernetes', 'Ground Control'] },
    },
  });
  stt.sendAudio(pcm(2)); // open, but setup not complete yet
  assert.equal(sockets[0].audio().length, 0);

  sockets[0].ready();
  stt.sendAudio(pcm(3));
  assert.deepEqual(sockets[0].audio().map((b) => b[0]), [1, 2, 3]);
  const message = sockets[0].sent.find((m) => m.realtimeInput && m.realtimeInput.audio);
  assert.equal(message.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.deepEqual(events.statuses, ['connected']);
  stt.disconnect();
});

test('shows words as they are spoken and stores each finished segment once', () => {
  const { stt, sockets, events } = makeStt();
  stt.connect();
  sockets[0].connect();
  sockets[0].interim('Thanks');
  sockets[0].interim('Thanks for joining today. So, tell');
  assert.equal(stt.hasPending(), true);
  sockets[0].final('Thanks for joining today. So, tell me about a time you led a team.');
  assert.deepEqual(events.interims, ['Thanks', 'Thanks for joining today. So, tell', '']);
  assert.deepEqual(events.finals, ['Thanks for joining today. So, tell me about a time you led a team.']);
  assert.equal(stt.hasPending(), false);

  sockets[0].final('Okay.'); // a real short reply, not a Whisper-style artifact
  sockets[0].final('   ');
  sockets[0].final('...');
  assert.deepEqual(events.finals.slice(1), ['Okay.']);
  stt.disconnect();
});

test('keeps queued end-of-speech signals between turns when connecting', () => {
  const { stt, sockets } = makeStt();
  stt.connect();
  stt.finishAudio();
  stt.sendAudio(pcm(1));
  stt.finishAudio();
  stt.sendAudio(pcm(2));
  sockets[0].connect();
  stt.finishAudio();
  const inputs = sockets[0].sent.filter((message) => message.realtimeInput);
  assert.deepEqual(inputs.map(({ realtimeInput }) => realtimeInput.audioStreamEnd
    ? 'end'
    : Buffer.from(realtimeInput.audio.data, 'base64')[0]), [1, 'end', 2, 'end']);
  stt.disconnect();
});

test('settle finishes the sentence being spoken so a reply can include it', async () => {
  const { stt, sockets, events } = makeStt();
  stt.connect();
  sockets[0].connect();
  await stt.settle(50); // nothing pending: resolves at once
  assert.equal(sockets[0].streamEnds(), 0);

  sockets[0].interim('How does a hash map');
  const settled = stt.settle(1000);
  assert.equal(sockets[0].streamEnds(), 1);
  sockets[0].final('How does a hash map handle collisions?');
  await settled;
  assert.deepEqual(events.finals, ['How does a hash map handle collisions?']);

  sockets[0].interim('And what about');
  const started = Date.now();
  await stt.settle(30); // no final arrives: gives up after the timeout
  assert.ok(Date.now() - started < 500);
  stt.disconnect();
});

test('a session the server ends is replaced at once, keeping unfinished words and audio', async () => {
  const { stt, sockets, events, advance } = makeStt();
  stt.connect();
  sockets[0].connect();
  advance(60_000); // a healthy, long-lived session
  sockets[0].interim('tell me about');
  sockets[0].serverClose(1011, 'internal error');
  assert.deepEqual(events.finals, ['tell me about']);
  assert.deepEqual(events.statuses, ['connected', 'disconnected']);

  stt.sendAudio(pcm(7)); // said while reconnecting
  await tick(5);
  assert.equal(sockets.length, 2);
  sockets[1].connect();
  assert.deepEqual(sockets[1].audio().map((b) => b[0]), [7]);
  assert.equal(events.errors.length, 0);
  stt.disconnect();
});

test('a rejected key or model stops streaming with one error instead of retrying', async () => {
  const { stt, sockets, events } = makeStt();
  stt.connect();
  sockets[0].open();
  sockets[0].serverClose(1008, 'API key not valid. Please pass a valid API key.');
  await tick(20);
  assert.equal(sockets.length, 1);
  assert.equal(events.errors.length, 1);
  assert.equal(events.errors[0].provider, 'gemini-live');
  assert.match(events.errors[0].message, /API key not valid/);
  assert.equal(events.errors[0].fatal, true);
  stt.sendAudio(pcm(1)); // ignored once stopped
  assert.equal(sockets.length, 1);
});

test('Google rejecting the key (1007) or the model (1008) is fatal', async () => {
  for (const [code, reason] of [[1007, 'API key not valid. Please pass a valid API key.'], [1008, 'models/x is not found for API version v1beta']]) {
    const { stt, sockets, events } = makeStt();
    stt.connect();
    sockets[0].open();
    sockets[0].serverClose(code, reason);
    await tick(20);
    assert.equal(sockets.length, 1);
    assert.equal(events.errors.length, 1);
    assert.equal(events.errors[0].fatal, true);
    assert.equal(events.errors[0].status, code);
  }
});

test('no network ("getaddrinfo ENOTFOUND") is retried, never treated as a rejected key or model', async () => {
  const { stt, sockets, events } = makeStt({ timings: { retryDelayMs: 1 } });
  stt.connect();
  sockets[0].emit('error', new Error('getaddrinfo ENOTFOUND generativelanguage.googleapis.com'));
  sockets[0].serverClose(1006, '');
  await tick(20);
  assert.equal(events.errors.length, 0);
  assert.equal(sockets.length, 2);
  sockets[1].connect();
  assert.deepEqual(events.statuses, ['disconnected', 'connected']);
  stt.disconnect();
});

test('a quota close stops live mode but is not fatal, so cue can retry later', async () => {
  const { stt, sockets, events } = makeStt();
  stt.connect();
  sockets[0].connect();
  sockets[0].serverClose(1011, 'RESOURCE_EXHAUSTED: You exceeded your current quota.');
  await tick(20);
  assert.equal(sockets.length, 1);
  assert.equal(events.errors.length, 1);
  assert.equal(events.errors[0].fatal, false);
});

test('gives up after repeated failed connections so cue can fall back to batch', async () => {
  const { stt, sockets, events } = makeStt({ timings: { retryDelayMs: 1 } });
  stt.connect();
  for (let attempt = 0; attempt < 5; attempt++) {
    sockets[attempt].serverClose(1006, '');
    await tick(30);
  }
  assert.equal(sockets.length, 5);
  assert.equal(events.errors.length, 1);
  assert.equal(events.errors[0].fatal, false);
});

test('replaces a long session at a pause, before the 10 minute limit', async () => {
  const { stt, sockets, events, advance } = makeStt({ timings: { retireIdleCloseMs: 5 } });
  stt.connect();
  sockets[0].connect();
  advance(8 * 60 * 1000 + 1);

  sockets[0].interim('still talking'); // mid-sentence: wait for the pause
  stt.sendAudio(pcm(1));
  assert.equal(sockets.length, 1);
  sockets[0].final('still talking about it.');

  stt.sendAudio(pcm(2)); // at the pause: a replacement starts connecting
  assert.equal(sockets.length, 2);
  stt.sendAudio(pcm(3)); // audio keeps going to the old session until the new one is ready
  sockets[1].connect();
  stt.sendAudio(pcm(4));
  assert.deepEqual(sockets[0].audio().map((b) => b[0]), [1, 2, 3]);
  assert.deepEqual(sockets[1].audio().map((b) => b[0]), [4]);

  await tick(20);
  assert.equal(sockets[0].closedWith, 1000);
  assert.equal(sockets.length, 2); // closing the old session does not trigger a reconnect
  assert.deepEqual(events.finals, ['still talking about it.']);
  assert.equal(events.errors.length, 0);
  stt.disconnect();
});

test('a replaced session still delivers the sentence it was in the middle of', async () => {
  const { stt, sockets, events, advance } = makeStt({ timings: { retireCloseMs: 50 } });
  stt.connect();
  sockets[0].connect();
  advance(9 * 60 * 1000 + 1); // hard limit: rotate even mid-sentence
  sockets[0].interim('so the main');
  stt.sendAudio(pcm(1));
  assert.equal(sockets.length, 2);
  sockets[1].connect();
  assert.equal(sockets[0].streamEnds(), 1); // asked to finish its segment now
  sockets[0].final('so the main idea is');
  sockets[1].final('caching the results.');
  await tick(10);
  assert.deepEqual(events.finals, ['so the main idea is', 'caching the results.']);
  assert.equal(sockets[0].closedWith, 1000);
  stt.disconnect();
});

test('a goAway notice starts a replacement session', () => {
  const { stt, sockets } = makeStt();
  stt.connect();
  sockets[0].connect();
  sockets[0].server({ goAway: { timeLeft: '10s' } });
  assert.equal(sockets.length, 2);
  stt.disconnect();
});

test('disconnect keeps unfinished words, closes every socket and never reconnects', async () => {
  const { stt, sockets, events } = makeStt();
  stt.connect();
  sockets[0].connect();
  sockets[0].interim('one last thing');
  stt.disconnect();
  assert.deepEqual(events.finals, ['one last thing']);
  assert.equal(events.interims.at(-1), '');
  await tick(10);
  assert.equal(sockets[0].closedWith, 1000);
  assert.equal(sockets.length, 1);
  assert.equal(events.errors.length, 0);
});
