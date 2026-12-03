const assert = require('node:assert/strict');
const test = require('node:test');
const { BatchTranscriber } = require('../src/batch-transcriber');
const { UtteranceSegmenter } = require('../src/utterance-segmenter');

const SAMPLE_RATE = 16000;

// 16-bit mono PCM: a loud tone for speech, zeros for silence.
function pcm(ms, amplitude) {
  const samples = Math.floor(SAMPLE_RATE * ms / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = amplitude ? Math.round(amplitude * Math.sin(i / 3)) : 0;
    buf.writeInt16LE(value, i * 2);
  }
  return buf;
}

function feed(transcriber, channel, buffer, chunkMs = 100) {
  const chunkBytes = Math.floor(SAMPLE_RATE * 2 * chunkMs / 1000);
  for (let i = 0; i < buffer.length; i += chunkBytes) transcriber.push(channel, buffer.subarray(i, i + chunkBytes));
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('speech is sent as whole utterances cut at pauses, not at fixed intervals', async () => {
  const sent = [];
  const transcripts = [];
  const transcriber = new BatchTranscriber({
    transcribe: async (channel, audio) => { sent.push({ channel, ms: audio.length / 32 }); return { text: `utterance ${sent.length}` }; },
    onTranscript: (channel, text) => transcripts.push({ channel, text }),
  });
  // Two 3-second sentences separated by a 1-second pause, preceded by silence.
  feed(transcriber, 'them', Buffer.concat([pcm(600, 0), pcm(3000, 6000), pcm(1000, 0), pcm(3000, 6000), pcm(1000, 0)]));
  await transcriber.settle(1000);

  assert.equal(sent.length, 2, 'one request per sentence, not one every 0.9 s');
  for (const request of sent) {
    assert.equal(request.channel, 'them');
    assert.ok(request.ms >= 3000, `each request holds a whole sentence (got ${request.ms} ms)`);
  }
  assert.deepEqual(transcripts.map((t) => t.text), ['utterance 1', 'utterance 2']);
});

test('settle() sends speech still in progress and waits for it to be transcribed', async () => {
  const gate = deferred();
  const transcripts = [];
  const transcriber = new BatchTranscriber({
    transcribe: async () => { await gate.promise; return { text: 'what is your biggest weakness' }; },
    onTranscript: (channel, text) => transcripts.push(text),
  });
  feed(transcriber, 'them', Buffer.concat([pcm(300, 0), pcm(2000, 6000)])); // still talking: no pause yet
  assert.equal(transcriber.hasPending(), true);

  const settled = transcriber.settle(2000);
  setTimeout(() => gate.resolve(), 50);
  assert.equal(await settled, true);
  assert.deepEqual(transcripts, ['what is your biggest weakness']);
});

test('settle() gives up after its timeout instead of blocking the answer', async () => {
  const transcriber = new BatchTranscriber({ transcribe: () => new Promise(() => {}) });
  feed(transcriber, 'them', Buffer.concat([pcm(300, 0), pcm(1500, 6000), pcm(1000, 0)]));
  const started = Date.now();
  assert.equal(await transcriber.settle(150), false);
  assert.ok(Date.now() - started < 1000);
});

test('settle() returns at once when nothing is pending', async () => {
  const transcriber = new BatchTranscriber({ transcribe: async () => ({ text: 'x' }) });
  assert.equal(transcriber.hasPending(), false);
  assert.equal(await transcriber.settle(5000), true);
});

test('a failed request is reported and listening continues with the next utterance', async () => {
  const errors = [];
  const transcripts = [];
  let calls = 0;
  const transcriber = new BatchTranscriber({
    transcribe: async () => {
      calls += 1;
      if (calls === 1) throw new Error('socket hang up');
      if (calls === 2) return { error: { provider: 'gemini', status: 503, message: 'unavailable' } };
      return { text: 'third time works' };
    },
    onTranscript: (channel, text) => transcripts.push(text),
    onError: (channel, error) => errors.push(error.message),
  });
  const sentence = Buffer.concat([pcm(1500, 6000), pcm(1000, 0)]);
  feed(transcriber, 'you', Buffer.concat([pcm(300, 0), sentence, sentence, sentence]));
  await transcriber.settle(1000);
  assert.deepEqual(errors, ['socket hang up', 'unavailable']);
  assert.deepEqual(transcripts, ['third time works']);
});

test('the two channels are transcribed independently and keep their own order', async () => {
  const transcripts = [];
  let n = 0;
  const transcriber = new BatchTranscriber({
    transcribe: async (channel) => ({ text: `${channel}-${++n}` }),
    onTranscript: (channel, text) => transcripts.push({ channel, text }),
  });
  const sentence = Buffer.concat([pcm(300, 0), pcm(1200, 6000), pcm(1000, 0)]);
  feed(transcriber, 'them', sentence);
  feed(transcriber, 'you', sentence);
  await transcriber.settle(1000);
  assert.deepEqual(transcripts.map((t) => t.channel).sort(), ['them', 'you']);
});

test('nothing is reported after stop()', async () => {
  const gate = deferred();
  const transcripts = [];
  const transcriber = new BatchTranscriber({
    transcribe: async () => { await gate.promise; return { text: 'late' }; },
    onTranscript: (channel, text) => transcripts.push(text),
  });
  feed(transcriber, 'them', Buffer.concat([pcm(300, 0), pcm(1200, 6000), pcm(1000, 0)]));
  transcriber.stop();
  gate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(transcripts, []);
  feed(transcriber, 'them', pcm(1500, 6000));
  assert.equal(transcriber.hasPending(), false);
});

test('UtteranceSegmenter.flush() emits speech so far and keeps collecting the rest', () => {
  const emitted = [];
  const segmenter = new UtteranceSegmenter({ channel: 'them', onUtterance: (ch, audio) => emitted.push(audio.length) });
  const speech = pcm(1500, 6000);
  segmenter.push(pcm(300, 0));
  for (let i = 0; i < speech.length; i += 3200) segmenter.push(speech.subarray(i, i + 3200));
  segmenter.flush();
  assert.equal(emitted.length, 1);
  assert.equal(segmenter.collecting, true, 'still collecting the ongoing utterance');
  const more = pcm(800, 6000);
  for (let i = 0; i < more.length; i += 3200) segmenter.push(more.subarray(i, i + 3200));
  segmenter.stop();
  assert.equal(emitted.length, 2, 'the rest of the utterance is emitted when it ends');
  segmenter.flush(); // nothing collected: no-op
  assert.equal(emitted.length, 2);
});

test('a pause that ends and restarts inside one capture chunk keeps both sentences', () => {
  // Capture chunks are 4096 samples (~256 ms). Silence just long enough to end the first
  // sentence, followed by speech inside the same chunk, used to drop both sentences.
  const emitted = [];
  const segmenter = new UtteranceSegmenter({
    channel: 'them',
    vadOptions: { onsetThreshold: 200, offsetThreshold: 120, silenceFrames: 25 },
    onUtterance: (ch, audio) => emitted.push(audio.length / 32),
  });
  const audio = Buffer.concat([pcm(300, 0), pcm(2000, 6000), pcm(800, 0), pcm(2500, 6000), pcm(1200, 0)]);
  for (let i = 0; i < audio.length; i += 8192) segmenter.push(audio.subarray(i, i + 8192));
  assert.equal(emitted.length, 2, `two utterances (got ${emitted.join(', ')} ms)`);
  assert.ok(emitted[0] >= 2000 && emitted[1] >= 2500, `each keeps its whole sentence (got ${emitted.join(', ')} ms)`);
});

test('a blip too short to be speech is dropped instead of swallowing the silence after it', () => {
  const emitted = [];
  const segmenter = new UtteranceSegmenter({ channel: 'you', onUtterance: (ch, audio) => emitted.push(audio.length / 32) });
  const audio = Buffer.concat([pcm(300, 0), pcm(60, 6000), pcm(3000, 0), pcm(1500, 6000), pcm(1000, 0)]);
  for (let i = 0; i < audio.length; i += 8192) segmenter.push(audio.subarray(i, i + 8192));
  assert.equal(emitted.length, 1);
  assert.ok(emitted[0] < 2500, `only the real sentence and its lead-in (got ${emitted[0]} ms)`);
});
