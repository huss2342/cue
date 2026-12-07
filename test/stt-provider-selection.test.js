const assert = require('node:assert/strict');
const test = require('node:test');
const { createSTT } = require('../src/stt');
const { createStreamingSTT } = require('../src/stt-streaming');

const callbacks = {
  onTranscript() {},
  onInterim() {},
  onError() {},
  onStatusChange() {}
};

test('explicit local mode never constructs a cloud fallback', () => {
  const settings = {
    sttProvider: 'local',
    apiKeys: { openai: 'openai-key', gemini: 'gemini-key', deepgram: 'deepgram-key' }
  };
  assert.equal(createSTT(settings).available, false);
  assert.deepEqual(createStreamingSTT(settings, 'you', callbacks), {
    type: 'batch',
    provider: 'local',
    instance: null
  });
});

test('explicit cloud selection does not cross-fallback to another provider', () => {
  const openai = createSTT({
    sttProvider: 'openai',
    apiKeys: { openai: 'openai-key', gemini: 'gemini-key' }
  });
  const gemini = createSTT({
    sttProvider: 'gemini',
    apiKeys: { openai: 'openai-key', gemini: 'gemini-key' }
  });
  assert.deepEqual(openai.providers, ['openai']);
  assert.deepEqual(gemini.providers, ['gemini']);
});

test('a Gemini key alone streams with Gemini Live instead of batch transcription', () => {
  const selected = createStreamingSTT({ sttProvider: 'auto', apiKeys: { gemini: 'gemini-key' } }, 'them', callbacks);
  assert.equal(selected.type, 'streaming');
  assert.equal(selected.provider, 'gemini-live');
  assert.equal(selected.instance.model, 'gemini-3.5-transcribe-live');
});

test('explicit Gemini selection streams with Gemini Live; Deepgram still wins on auto', () => {
  const gemini = createStreamingSTT({ sttProvider: 'gemini', apiKeys: { gemini: 'gemini-key', deepgram: 'deepgram-key' } }, 'you', callbacks);
  assert.equal(gemini.provider, 'gemini-live');
  const auto = createStreamingSTT({ sttProvider: 'auto', apiKeys: { gemini: 'gemini-key', deepgram: 'deepgram-key' } }, 'you', callbacks);
  assert.equal(auto.provider, 'deepgram');
});
