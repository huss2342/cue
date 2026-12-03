const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { OPTIONAL_API_KEY_PLACEHOLDER } = require('../src/openai-compatible');

let capturedClientOptions = null;
let capturedCompletionRequest = null;
let geminiRequests = [];
let geminiFailOnThinkingLevel = false;
const originalModuleLoad = Module._load;

Module._load = function loadWithOpenAIStub(request, parent, isMain) {
  if (request === '@google/genai') {
    return {
      GoogleGenAI: class FakeGoogleGenAI {
        constructor() {
          this.models = {
            generateContentStream: async (req) => {
              geminiRequests.push(JSON.parse(JSON.stringify(req)));
              if (geminiFailOnThinkingLevel && req.config.thinkingConfig) {
                throw new Error('got status: 400. Thinking level LOW is not supported for this model.');
              }
              return [{ text: 'ok' }];
            }
          };
        }
      }
    };
  }
  if (request === 'openai') {
    return class FakeOpenAI {
      constructor(clientOptions) {
        capturedClientOptions = clientOptions;
        this.chat = {
          completions: {
            create: async (completionRequest) => {
              capturedCompletionRequest = completionRequest;
              return [{ choices: [{ delta: { content: 'ok' } }] }];
            }
          }
        };
      }
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

const {
  createLLM,
  formatProviderErrorMessage,
  isQuotaError,
  isRateLimitError,
  normalizeAzureBaseURL,
  normalizeOllamaBaseURL,
  CURRENT_GEMINI_DEFAULT,
  GEMINI_DEFAULT_MODELS,
  resolveModel,
  RESPONSE_DETAIL_TOKENS,
  resolveResponseDetail
} = require('../src/llm');

test.after(() => {
  Module._load = originalModuleLoad;
});

function createCustomSettings(overrides = {}) {
  return {
    provider: 'custom',
    smart: false,
    baseUrl: 'http://127.0.0.1:18789/v1',
    apiKeys: { custom: 'gateway-token' },
    models: { custom: { fast: 'openclaw/default', smart: 'openclaw/default' } },
    ...overrides
  };
}

test.beforeEach(() => {
  capturedClientOptions = null;
  capturedCompletionRequest = null;
  geminiRequests = [];
  geminiFailOnThinkingLevel = false;
});

function geminiSettings(overrides = {}) {
  return {
    provider: 'gemini',
    smart: false,
    apiKeys: { gemini: 'test-key' },
    models: { gemini: { fast: 'gemini-3.8-flash', smart: 'gemini-3.1-pro-preview' } },
    ...overrides
  };
}

async function streamGeminiOnce(settings, params = {}) {
  const tokens = [];
  const text = await createLLM(settings).stream({
    system: 'Be brief.', turns: [{ role: 'user', text: 'Hi' }], onToken: (t) => tokens.push(t), ...params
  });
  return { text, tokens };
}

test('live Fast-tier Gemini 3 answers ask for LOW thinking to cut time to first word', async () => {
  await streamGeminiOnce(geminiSettings(), { quick: true });
  assert.equal(geminiRequests.length, 1);
  assert.deepEqual(geminiRequests[0].config.thinkingConfig, { thinkingLevel: 'LOW' });
});

test('Smart tier, coding solves and older Gemini models keep the default thinking level', async () => {
  await streamGeminiOnce(geminiSettings({ smart: true }), { quick: true });
  await streamGeminiOnce(geminiSettings(), { quick: false });
  await streamGeminiOnce(geminiSettings(), {});
  await streamGeminiOnce(geminiSettings({ models: { gemini: { fast: 'gemini-2.5-flash', smart: 'gemini-2.5-pro' } } }), { quick: true });
  assert.equal(geminiRequests.length, 4);
  for (const req of geminiRequests) assert.equal(req.config.thinkingConfig, undefined);
});

test('a Gemini model that rejects the thinking level is asked again at its default', async () => {
  geminiFailOnThinkingLevel = true;
  const { text, tokens } = await streamGeminiOnce(geminiSettings(), { quick: true });
  assert.equal(text, 'ok');
  assert.deepEqual(tokens, ['ok']);
  assert.equal(geminiRequests.length, 2);
  assert.deepEqual(geminiRequests[0].config.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.equal(geminiRequests[1].config.thinkingConfig, undefined);
});

test('routes the Custom provider through the configured OpenAI-compatible endpoint', async () => {
  const receivedTokens = [];
  const llm = createLLM(createCustomSettings());

  assert.equal(llm.ready, true);
  assert.equal(llm.model, 'openclaw/default');

  const response = await llm.stream({
    system: 'Be concise.',
    turns: [{ role: 'user', text: 'Hello' }],
    onToken: (token) => receivedTokens.push(token)
  });

  assert.deepEqual(capturedClientOptions, {
    apiKey: 'gateway-token',
    baseURL: 'http://127.0.0.1:18789/v1'
  });
  assert.equal(capturedCompletionRequest.model, 'openclaw/default');
  assert.equal(response, 'ok');
  assert.deepEqual(receivedTokens, ['ok']);
});

test('response detail defaults to balanced and uses the larger balanced budget', async () => {
  const llm = createLLM(createCustomSettings());
  await llm.stream({ system: '', turns: [], onToken: () => {} });

  assert.equal(llm.responseDetail, 'balanced');
  assert.equal(llm.maxTokens, 2400);
  assert.equal(capturedCompletionRequest.max_tokens, 2400);
});

test('response detail maps concise, balanced, and detailed to provider token budgets', async () => {
  assert.deepEqual(RESPONSE_DETAIL_TOKENS, { concise: 1200, balanced: 2400, detailed: 4000 });

  for (const [responseDetail, expectedTokens] of Object.entries(RESPONSE_DETAIL_TOKENS)) {
    const llm = createLLM(createCustomSettings({ responseDetail }));
    await llm.stream({ system: '', turns: [], onToken: () => {} });
    assert.equal(llm.responseDetail, responseDetail);
    assert.equal(llm.maxTokens, expectedTokens);
    assert.equal(capturedCompletionRequest.max_tokens, expectedTokens);
  }
});

test('unknown response detail values safely fall back to balanced', () => {
  assert.equal(resolveResponseDetail('verbose'), 'balanced');
  assert.equal(resolveResponseDetail(undefined), 'balanced');
  assert.equal(createLLM(createCustomSettings({ responseDetail: 'verbose' })).maxTokens, 2400);
});

test('Ollama receives the response budget as num_predict', async (context) => {
  const originalFetch = global.fetch;
  let requestBody = null;
  context.after(() => { global.fetch = originalFetch; });
  global.fetch = async (_url, init) => {
    requestBody = JSON.parse(init.body);
    return {
      ok: true,
      body: (async function* () {
        yield Buffer.from('{"message":{"content":"ok"},"done":true}\n');
      })()
    };
  };

  const llm = createLLM({
    provider: 'ollama',
    smart: false,
    responseDetail: 'detailed',
    apiKeys: { ollama: 'http://localhost:11434' },
    models: { ollama: { fast: 'llama3.2', smart: 'llama3.3' } }
  });
  await llm.stream({ system: '', turns: [{ role: 'user', text: 'hello' }], onToken: () => {} });

  assert.equal(requestBody.options.num_predict, 4000);
});

test('Ollama refuses remote HTTP before sending private context', async (context) => {
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  context.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => { fetchCalls += 1; throw new Error('must not be called'); };

  const llm = createLLM({
    provider: 'ollama',
    smart: false,
    apiKeys: { ollama: 'http://192.168.1.40:11434' },
    models: { ollama: { fast: 'llama3.2', smart: 'llama3.3' } },
  });

  assert.equal(llm.ready, false);
  assert.match(llm.configurationError, /Remote Ollama URLs must use HTTPS/);
  await assert.rejects(
    () => llm.stream({ system: 'private resume text', turns: [{ role: 'user', text: 'private transcript' }], onToken: () => {} }),
    /Remote Ollama URLs must use HTTPS/,
  );
  assert.equal(fetchCalls, 0);
});

test('Ollama permits loopback HTTP and remote HTTPS but rejects credential-bearing URLs', () => {
  assert.equal(normalizeOllamaBaseURL('http://127.0.0.1:11434///'), 'http://127.0.0.1:11434');
  assert.equal(normalizeOllamaBaseURL('https://ollama.example.com/'), 'https://ollama.example.com');
  assert.throws(() => normalizeOllamaBaseURL('https://user:secret@ollama.example.com'), /embedded credentials/);
  assert.throws(() => normalizeOllamaBaseURL('https://ollama.example.com?token=secret'), /query string/);
});

test('allows an unauthenticated local Custom endpoint', async () => {
  const llm = createLLM(createCustomSettings({ apiKeys: { custom: '' } }));
  await llm.stream({ system: '', turns: [], onToken: () => {} });

  assert.equal(capturedClientOptions.apiKey, OPTIONAL_API_KEY_PLACEHOLDER);
});

test('does not apply the Custom Base URL to official OpenAI requests', async () => {
  const llm = createLLM({
    provider: 'openai',
    smart: false,
    baseUrl: 'http://127.0.0.1:18789/v1',
    apiKeys: { openai: 'official-openai-key' },
    models: { openai: { fast: 'gpt-4o-mini', smart: 'gpt-4o' } }
  });

  await llm.stream({ system: '', turns: [], onToken: () => {} });

  assert.deepEqual(capturedClientOptions, { apiKey: 'official-openai-key' });
});

test('reports incomplete Custom endpoint settings without making a request', () => {
  const llm = createLLM(createCustomSettings({ baseUrl: '' }));

  assert.equal(llm.ready, false);
  assert.match(llm.configurationError, /Set a Base URL/);
  assert.equal(capturedClientOptions, null);
});

test('requires a model for the Custom provider', () => {
  const llm = createLLM(createCustomSettings({
    models: { custom: { fast: '', smart: '' } }
  }));

  assert.equal(llm.ready, false);
  assert.match(llm.configurationError, /Set a Fast or Smart model/);
});

// ---- MiniMax (PR #22) -----------------------------------------------------
// MiniMax is OpenAI-compatible and region-split, so these assert the regional
// gateway selection rather than any new transport.

function minimaxSettings(overrides) {
  return Object.assign({
    provider: 'minimax',
    smart: true,
    apiKeys: { minimax: 'test-key' },
    models: { minimax: { fast: 'MiniMax-M2.7', smart: 'MiniMax-M3' } }
  }, overrides || {});
}

test('selects the MiniMax model for the active tier and reports readiness', () => {
  const smart = createLLM(minimaxSettings({ smart: true }));
  assert.equal(smart.provider, 'minimax');
  assert.equal(smart.model, 'MiniMax-M3');
  assert.equal(smart.ready, true);

  const fast = createLLM(minimaxSettings({ smart: false }));
  assert.equal(fast.model, 'MiniMax-M2.7');
});

test('routes MiniMax to the global OpenAI-compatible endpoint by default', async () => {
  capturedClientOptions = null;
  const llm = createLLM(minimaxSettings({ minimaxRegion: 'global_en' }));
  await llm.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(capturedClientOptions.baseURL, 'https://api.minimax.io/v1');
  assert.equal(capturedClientOptions.apiKey, 'test-key');
});

test('routes MiniMax to the China endpoint when that region is selected', async () => {
  capturedClientOptions = null;
  const llm = createLLM(minimaxSettings({ minimaxRegion: 'cn_zh' }));
  await llm.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(capturedClientOptions.baseURL, 'https://api.minimaxi.com/v1');
});

test('falls back to the global endpoint for an unknown region', async () => {
  capturedClientOptions = null;
  const llm = createLLM(minimaxSettings({ minimaxRegion: 'unknown' }));
  await llm.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(capturedClientOptions.baseURL, 'https://api.minimax.io/v1');
});

// ---- Gemini 404/429 error mapping ------------------------------------------
// Reproduces the exact bug-report clusters: "Error: got status: 404 Not Found.
// {"error":{"message":"exception parsing response","code":404,"status":"Not
// Found"}}" (dead/misspelled model) and 429 quota exhaustion, and asserts they
// come out as actionable in-app messages instead of the raw provider JSON.

function geminiApiError({ status, body }) {
  const err = new Error(`got status: ${status}. ${JSON.stringify(body)}`);
  err.name = 'ApiError';
  err.status = status; // matches @google/genai's ApiError shape
  return err;
}

test('formatProviderErrorMessage: maps a Gemini 404 to an actionable "model unavailable" message', () => {
  const error = geminiApiError({
    status: 404,
    body: { error: { message: 'exception parsing response', code: 404, status: 'Not Found' } }
  });
  const message = formatProviderErrorMessage(error, 'gemini', 'gemini-2.0-flash');
  assert.match(message, /Gemini/);
  assert.match(message, /model "gemini-2\.0-flash"/);
  assert.match(message, /unavailable \(404\)/);
  assert.match(message, /Settings/);
  assert.doesNotMatch(message, /exception parsing response/);
});

test('formatProviderErrorMessage: 404 message still works without a model id', () => {
  const error = geminiApiError({ status: 404, body: { error: { message: 'not found', code: 404 } } });
  const message = formatProviderErrorMessage(error, 'openai');
  assert.match(message, /OpenAI model is unavailable \(404\)/);
});

test('formatProviderErrorMessage: maps a Gemini 429 to a free-tier quota message', () => {
  const error = geminiApiError({
    status: 429,
    body: { error: { message: 'You exceeded your current quota', code: 429, status: 'RESOURCE_EXHAUSTED' } }
  });
  const message = formatProviderErrorMessage(error, 'gemini', 'gemini-2.5-flash');
  assert.match(message, /Gemini free-tier quota exhausted \(429/);
  assert.match(message, /billing/);
  assert.doesNotMatch(message, /RESOURCE_EXHAUSTED/);
});

test('formatProviderErrorMessage: surfaces retry-after when the 429 body carries a RetryInfo delay', () => {
  const error = geminiApiError({
    status: 429,
    body: {
      error: {
        message: 'Resource exhausted',
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '38s' }]
      }
    }
  });
  const message = formatProviderErrorMessage(error, 'gemini');
  assert.match(message, /Wait about 38s/);
});

test('formatProviderErrorMessage: 429 without a retry delay falls back to a generic wait hint', () => {
  const error = new Error('429 Too Many Requests');
  error.status = 429;
  const message = formatProviderErrorMessage(error, 'openai');
  assert.match(message, /Wait a moment/);
});

test('formatProviderErrorMessage: an OpenAI-style quota 429 (no numeric status) is still recognized', () => {
  // Matches the literal text one of the bug reports pasted in.
  const error = new Error('429 You exceeded your current quota, please check your plan and billing details.');
  const message = formatProviderErrorMessage(error, 'openai');
  assert.match(message, /OpenAI free-tier quota exhausted/);
});

test('formatProviderErrorMessage: an unrecognized error passes its raw message through unchanged', () => {
  const error = new Error('socket hang up');
  assert.equal(formatProviderErrorMessage(error, 'anthropic'), 'socket hang up');
});

test('isQuotaError: agrees with formatProviderErrorMessage on what counts as quota', () => {
  // A 429 whose body says nothing about quota is a rate limit, not exhaustion:
  // classifying it as quota purely because the status was 429 produced a false
  // "free-tier quota exhausted" message on accounts that had plenty of credit.
  assert.equal(isQuotaError(geminiApiError({ status: 429, body: {} })), false);
  assert.equal(isRateLimitError(geminiApiError({ status: 429, body: {} })), true);
  assert.equal(isQuotaError(geminiApiError({ status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED' } } })), true);
  assert.equal(isQuotaError(geminiApiError({ status: 404, body: {} })), false);
  assert.equal(isQuotaError(new Error('insufficient_quota')), true);
});

// ---- Genuine rate limit vs. quota exhaustion ---------------------------------
// A plain per-minute/RPM rate limit is NOT an account-exhaustion signal and must
// not be reported as "free-tier quota exhausted". Anthropic has no quota concept
// at all: every Anthropic 429 is a rate_limit_error.

function anthropicRateLimitError() {
  // Shape matches @anthropic-ai/sdk's RateLimitError: status 429, with error.error
  // holding the parsed {type:'error', error:{type:'rate_limit_error', ...}} envelope.
  const body = { type: 'error', error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your per-minute rate limit.' } };
  const e = new Error(`429 ${JSON.stringify(body)}`);
  e.status = 429;
  e.error = body;
  return e;
}

function openaiRateLimitExceededError() {
  // Shape matches the openai SDK's APIError for an RPM burst: code
  // 'rate_limit_exceeded', NOT 'insufficient_quota'.
  const body = { message: 'Rate limit reached for gpt-4o-mini on requests per min (RPM): Limit 3, Used 3, Requested 1.', type: 'requests', code: 'rate_limit_exceeded' };
  const e = new Error(`429 ${JSON.stringify({ error: body })}`);
  e.status = 429;
  e.code = 'rate_limit_exceeded';
  e.error = body;
  return e;
}

test('isQuotaError: an Anthropic rate_limit_error is not quota', () => {
  assert.equal(isQuotaError(anthropicRateLimitError()), false);
});

test('isQuotaError: an OpenAI rate_limit_exceeded burst is not quota', () => {
  assert.equal(isQuotaError(openaiRateLimitExceededError()), false);
});

test('formatProviderErrorMessage: rate limits get their own message, never "quota exhausted"', () => {
  for (const [error, provider] of [[anthropicRateLimitError(), 'anthropic'], [openaiRateLimitExceededError(), 'openai']]) {
    const message = formatProviderErrorMessage(error, provider);
    assert.doesNotMatch(message, /free-tier quota exhausted/i);
    assert.match(message, /rate-limiting/i);
  }
});

test('formatProviderErrorMessage: a genuine OpenAI insufficient_quota error still shows quota-exhausted', () => {
  const body = { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' };
  const e = new Error(`429 ${JSON.stringify({ error: body })}`);
  e.status = 429;
  e.code = 'insufficient_quota';
  e.error = body;
  assert.match(formatProviderErrorMessage(e, 'openai'), /OpenAI free-tier quota exhausted/);
});

test('formatProviderErrorMessage: a bare 429 with no upstream body is a rate limit, not quota exhaustion', () => {
  const message = formatProviderErrorMessage({ status: 429 }, 'gemini');
  assert.doesNotMatch(message, /free-tier quota exhausted/i);
  assert.match(message, /rate-limiting/i);
  assert.equal(isQuotaError({ status: 429 }), false);
});

test('isRateLimitError: a genuine quota error is never also a rate limit, and non-429s are neither', () => {
  const quota = new Error('429 You exceeded your current quota, please check your plan and billing details.');
  assert.equal(isQuotaError(quota), true);
  assert.equal(isRateLimitError(quota), false);
  assert.equal(isRateLimitError(new Error('socket hang up')), false);
  assert.equal(isRateLimitError(geminiApiError({ status: 404, body: {} })), false);
});

// ---- Gemini model selection / self-healing migration -----------------------

function geminiSettings(overrides) {
  return Object.assign({
    provider: 'gemini',
    smart: false,
    apiKeys: { gemini: 'test-key' }
  }, overrides || {});
}

test('createLLM: falls back to the per-tier Gemini default when no model is configured', () => {
  const fast = createLLM(geminiSettings({ models: {} }));
  assert.equal(fast.model, GEMINI_DEFAULT_MODELS.fast);
  assert.equal(fast.ready, true);
  const smart = createLLM(geminiSettings({ models: {}, smart: true }));
  assert.equal(smart.model, GEMINI_DEFAULT_MODELS.smart);
});

test('createLLM: a fresh install (store.js DEFAULTS shape) resolves Fast and Smart separately', () => {
  const models = { gemini: { fast: GEMINI_DEFAULT_MODELS.fast, smart: GEMINI_DEFAULT_MODELS.smart } };
  assert.equal(createLLM(geminiSettings({ models })).model, GEMINI_DEFAULT_MODELS.fast);
  assert.equal(createLLM(geminiSettings({ models, smart: true })).model, GEMINI_DEFAULT_MODELS.smart);
});

test('createLLM: self-heals a settings file saved with the retired gemini-2.0-flash default', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-2.0-flash', smart: 'gemini-2.0-flash' } }
  }));
  assert.equal(llm.model, GEMINI_DEFAULT_MODELS.fast);
});

test('createLLM: self-heals a legacy gemini-1.5-* model into the matching tier default', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-1.5-flash', smart: 'gemini-1.5-pro' } },
    smart: true
  }));
  assert.equal(llm.model, GEMINI_DEFAULT_MODELS.smart);
});

test('resolveModel matches createLLM for the active tier', () => {
  const settings = geminiSettings({ models: { gemini: { fast: 'a-fast', smart: 'a-smart' } } });
  assert.equal(resolveModel(settings), 'a-fast');
  assert.equal(resolveModel({ ...settings, smart: true }), 'a-smart');
  assert.equal(resolveModel({ provider: 'openai', smart: false, models: {} }), 'gpt-4o-mini');
});

test('createLLM: leaves a user-chosen current Gemini model alone', () => {
  const llm = createLLM(geminiSettings({
    models: { gemini: { fast: 'gemini-3.5-flash', smart: 'gemini-3.5-flash' } }
  }));
  assert.equal(llm.model, 'gemini-3.5-flash');
});

test('normalizeAzureBaseURL requires a credential-safe HTTPS endpoint', () => {
  assert.equal(
    normalizeAzureBaseURL('https://example-resource.cognitiveservices.azure.com/'),
    'https://example-resource.cognitiveservices.azure.com/openai/v1'
  );
  assert.throws(() => normalizeAzureBaseURL('http://example-resource.openai.azure.com'), /must use HTTPS/);
  assert.throws(() => normalizeAzureBaseURL('https://user:secret@example.com'), /must not contain credentials/);
  assert.throws(() => normalizeAzureBaseURL('https://example.com/path?api-key=secret'), /query string/);
});

test('createLLM refuses an insecure Azure endpoint before sending a credential', () => {
  const llm = createLLM({
    provider: 'azure',
    smart: false,
    azureEndpoint: 'http://example-resource.openai.azure.com',
    apiKeys: { azure: 'secret' },
    models: { azure: { fast: 'gpt-4o-mini', smart: 'gpt-4o' } },
  });
  assert.equal(llm.ready, false);
  assert.match(llm.configurationError, /must use HTTPS/);
});
