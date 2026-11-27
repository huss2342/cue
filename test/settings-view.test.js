const assert = require('node:assert/strict');
const test = require('node:test');

const {
  SECRET_KEY_NAMES,
  sanitizeRendererSettingsPatch,
  toRendererSettings,
} = require('../src/settings-view');

test('renderer settings expose key presence without exposing credentials', () => {
  const source = {
    provider: 'gemini',
    apiKeys: { gemini: 'very-secret', openai: '', ollama: 'http://localhost:11434' },
    resumeText: 'keep editable profile data',
    windowX: 900,
  };

  const view = toRendererSettings(source);
  assert.deepEqual(view.apiKeys, { ollama: 'http://localhost:11434' });
  assert.equal(view.apiKeyConfigured.gemini, true);
  assert.equal(view.apiKeyConfigured.openai, false);
  assert.equal(view.resumeText, source.resumeText);
  assert.equal('windowX' in view, false);
  assert.equal(JSON.stringify(view).includes('very-secret'), false);
  assert.equal(source.apiKeys.gemini, 'very-secret');
});

test('renderer patch accepts known replacement keys and strips renderer metadata', () => {
  const patch = sanitizeRendererSettingsPatch({
    apiKeys: { gemini: 'replacement', unknown: 'drop-me', ollama: 'http://127.0.0.1:11434' },
    apiKeyConfigured: { gemini: true },
    windowX: 12,
    windowHeight: 480,
    smart: true,
  });

  assert.deepEqual(patch.apiKeys, { gemini: 'replacement', ollama: 'http://127.0.0.1:11434' });
  assert.equal('apiKeyConfigured' in patch, false);
  assert.equal('windowX' in patch, false);
  assert.equal('windowHeight' in patch, false);
  assert.equal(patch.smart, true);
  assert.equal(SECRET_KEY_NAMES.includes('gemini'), true);
});
