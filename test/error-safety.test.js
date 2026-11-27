const assert = require('node:assert/strict');
const test = require('node:test');

const { providerErrorDiagnostic, safeErrorMessage } = require('../src/error-safety');

test('redacts exact provider credentials and common key formats', () => {
  const exact = 'minimax-secret-value';
  const safe = safeErrorMessage(
    new Error(`Request failed for ${exact}; Authorization: Bearer sk-exampleSecret12345; token=gsk_exampleSecret12345`),
    { secrets: [exact] },
  );
  assert.doesNotMatch(safe, /minimax-secret|sk-example|gsk_example/);
  assert.match(safe, /\[redacted\]/);
});

test('bounds and flattens provider errors before logging or display', () => {
  const safe = safeErrorMessage(new Error('line one\nline two ' + 'x'.repeat(1000)), { maxLength: 80 });
  assert.equal(safe.includes('\n'), false);
  assert.equal(safe.length, 80);
  assert.match(safe, /…$/);
});

test('provider diagnostics use fixed categories and never retain reflected private content', () => {
  const privateText = 'Mann Bellani resume and private interview transcript';
  const generic = providerErrorDiagnostic(new Error(`400 ${privateText}`));
  assert.deepEqual(generic, { code: 'provider_error', message: 'The AI provider request failed.' });
  assert.equal(JSON.stringify(generic).includes(privateText), false);

  const quota = providerErrorDiagnostic(new Error(`429 quota exceeded: ${privateText}`));
  assert.deepEqual(quota, {
    code: 'provider_quota',
    message: 'The AI provider request failed because its usage limit was reached.',
  });
  assert.equal(JSON.stringify(quota).includes(privateText), false);
});
