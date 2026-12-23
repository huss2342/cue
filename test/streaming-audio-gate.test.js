const assert = require('node:assert/strict');
const test = require('node:test');
const { StreamingAudioGate } = require('../src/streaming-audio-gate');
const { OpenAIRealtimeSTT, DeepgramStreamingSTT } = require('../src/stt-streaming');

const FRAME_BYTES = 480 * 2;

function frames(count, amplitude = 0) {
  const pcm = Buffer.alloc(count * FRAME_BYTES);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(amplitude, offset);
  return pcm;
}

test('keeps idle noise and brief spikes local, preserving speech onset and finalizing once per turn', () => {
  const gate = new StreamingAudioGate({ silenceFrames: 18 });
  const sent = [];
  const stream = {
    sendAudio: (pcm) => sent.push(pcm),
    finishAudio: () => sent.push('end')
  };
  gate.push(frames(100, 70), stream);
  gate.push(frames(1, 2200), stream);
  gate.push(frames(100), stream);
  assert.deepEqual(sent, []);

  const firstWords = frames(8, 1400);
  const secondWords = frames(6, 900);
  const audio = Buffer.concat([firstWords, frames(40), secondWords, frames(40)]);
  // Deliberately split a VAD frame across PCM messages.
  gate.push(audio.subarray(0, FRAME_BYTES * 2 + 84), stream);
  assert.deepEqual(sent, []);
  gate.push(audio.subarray(FRAME_BYTES * 2 + 84), stream);
  gate.push(frames(100), stream);

  assert.deepEqual(sent, [
    Buffer.concat([frames(6), firstWords, frames(18)]), 'end',
    Buffer.concat([frames(6), secondWords, frames(18)]), 'end'
  ]);
});

test('OpenAI keeps queued turns in order and commits only when speech was sent', () => {
  const stt = new OpenAIRealtimeSTT('test');
  const sent = [];
  stt.ws = { readyState: 1, send: (event) => sent.push(JSON.parse(event).type) };
  stt.finishAudio();
  stt.sendAudio(frames(8, 1200));
  stt.finishAudio();
  stt.sendAudio(frames(6, 1600));
  stt.finishAudio();
  stt.connected = true;
  stt._handleEvent({ type: 'session.created' });
  assert.deepEqual(sent, []);
  stt._handleEvent({ type: 'session.updated' });
  stt.finishAudio();
  assert.deepEqual(sent, [
    'input_audio_buffer.append', 'input_audio_buffer.commit',
    'input_audio_buffer.append', 'input_audio_buffer.commit'
  ]);
});

test('Deepgram publishes remaining words when a Finalize result arrives', () => {
  const transcripts = [];
  const stt = new DeepgramStreamingSTT('test', { onTranscript: (text) => transcripts.push(text) });
  const sent = [];
  stt.ws = { readyState: 1, send: (event) => sent.push(JSON.parse(event)) };
  stt.finishAudio();
  stt._handleMessage({
    type: 'Results',
    from_finalize: true,
    is_final: true,
    channel: { alternatives: [{ transcript: 'Audio is working.' }] }
  });
  assert.deepEqual(sent, [{ type: 'Finalize' }]);
  assert.deepEqual(transcripts, ['Audio is working.']);
});
