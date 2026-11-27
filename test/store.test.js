'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const {
  SECURE_PAYLOAD_KEY,
  STORE_META_KEY,
  STORE_VERSION,
  SettingsStoreError,
  atomicWriteFile,
  createSafeStorageProtector,
  createSettingsStore,
  decodeDocument,
  protectorAvailable,
} = require('../src/store-core');

const DEFAULTS = {
  provider: 'openai',
  smart: false,
  responseDetail: 'balanced',
  textSize: 'comfortable',
  onboarded: false,
  baseUrl: '',
  apiKeys: { openai: '', gemini: '' },
  resumeText: '',
  jobDescription: '',
  starStories: '',
  whyCompany: '',
  whyLeaving: '',
  workStyle: '',
  salaryTarget: '',
  questionsToAsk: '',
  aiRules: '',
  windowX: null,
  windowY: null,
  windowWidth: null,
  windowHeight: null,
  shortcuts: {},
};

function temporaryStore(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-store-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    filePath: path.join(directory, 'cue-data.json'),
  };
}

function testProtector(initiallyAvailable = true) {
  let available = initiallyAvailable;
  return {
    id: 'test-safe-storage-v1',
    isAvailable: () => available,
    setAvailable: (value) => { available = value; },
    encrypt(plainText) {
      // A deterministic reversible stand-in for OS cryptography. The extra
      // reversal ensures neither the JSON nor individual secrets appear in the
      // persisted test fixture before the outer base64 encoding.
      return Buffer.from(Buffer.from(plainText, 'utf8').toString('base64').split('').reverse().join(''), 'utf8');
    },
    decrypt(cipherText) {
      const base64 = Buffer.from(cipherText).toString('utf8').split('').reverse().join('');
      return Buffer.from(base64, 'base64').toString('utf8');
    },
  };
}

function makeStore(filePath, protector, normalizeBaseUrl = (value) => String(value || '').trim().replace(/\/+$/, '')) {
  return createSettingsStore({
    filePath,
    defaults: DEFAULTS,
    protector,
    normalizeBaseUrl,
    maxAiRulesChars: 20,
  });
}

function readDocument(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

test('migrates the legacy plaintext file in place without changing caller-visible settings', (context) => {
  const { filePath } = temporaryStore(context);
  const protector = testProtector();
  const legacy = {
    provider: 'gemini',
    apiKeys: { openai: '', gemini: 'gemini-secret-value' },
    context: 'legacy personal profile',
    resumeContext: 'legacy resume context',
    resumeText: 'private resume material',
    jobDescription: 'private target role',
    futureSetting: { enabled: true, nested: 'preserve me' },
  };
  fs.writeFileSync(filePath, JSON.stringify(legacy, null, 2), { mode: 0o666 });

  const settings = makeStore(filePath, protector).getSettings();

  assert.equal(settings.apiKeys.gemini, legacy.apiKeys.gemini);
  assert.equal(settings.resumeText, legacy.resumeText);
  assert.equal(settings.jobDescription, legacy.jobDescription);
  assert.deepEqual(settings.futureSetting, legacy.futureSetting);
  assert.equal(settings.responseDetail, 'balanced');
  assert.equal(settings.textSize, 'comfortable');
  assert.equal(settings.onboarded, false);
  assert.equal(settings.windowWidth, null);
  assert.equal(settings.windowHeight, null);
  assert.deepEqual(settings.shortcuts, {});

  for (const persistedPath of [filePath, filePath + '.bak']) {
    const raw = fs.readFileSync(persistedPath, 'utf8');
    assert.equal(raw.includes(legacy.apiKeys.gemini), false);
    assert.equal(raw.includes(legacy.resumeText), false);
    assert.equal(raw.includes(legacy.jobDescription), false);
    assert.equal(raw.includes(legacy.context), false);
    assert.equal(raw.includes(legacy.resumeContext), false);
    const document = JSON.parse(raw);
    assert.equal(document[STORE_META_KEY].version, STORE_VERSION);
    assert.equal(document[STORE_META_KEY].protection, protector.id);
    assert.equal(typeof document[SECURE_PAYLOAD_KEY], 'string');

    const decoded = decodeDocument(document, protector);
    assert.equal(decoded.settings.apiKeys.gemini, legacy.apiKeys.gemini);
    assert.deepEqual(decoded.settings.futureSetting, legacy.futureSetting);
  }

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(filePath)).mode & 0o777, 0o700);
  }
});

test('uses a marked plaintext fallback, then encrypts it when secure storage becomes available', (context) => {
  const { filePath } = temporaryStore(context);
  const protector = testProtector(false);
  const secret = 'temporarily-plaintext-secret';
  fs.writeFileSync(filePath, JSON.stringify({ apiKeys: { gemini: secret }, resumeText: 'resume' }));

  const first = makeStore(filePath, protector).getSettings();
  assert.equal(first.apiKeys.gemini, secret);
  let document = readDocument(filePath);
  assert.equal(document[STORE_META_KEY].version, STORE_VERSION);
  assert.equal(document[STORE_META_KEY].protection, 'plaintext');
  assert.equal(fs.readFileSync(filePath, 'utf8').includes(secret), true);

  protector.setAvailable(true);
  const second = makeStore(filePath, protector).getSettings();
  assert.equal(second.apiKeys.gemini, secret);
  document = readDocument(filePath);
  assert.equal(document[STORE_META_KEY].protection, protector.id);
  assert.equal(fs.readFileSync(filePath, 'utf8').includes(secret), false);
  assert.equal(fs.readFileSync(filePath + '.bak', 'utf8').includes(secret), false);
});

test('keeps a current encrypted snapshot and recovers it without discarding the corrupt primary', (context) => {
  const { directory, filePath } = temporaryStore(context);
  const protector = testProtector();
  fs.writeFileSync(filePath, JSON.stringify({
    apiKeys: { gemini: 'original-key' },
    resumeText: 'original resume',
    futureSetting: 'still here',
  }));

  const store = makeStore(filePath, protector);
  store.getSettings();
  store.setSettings({ apiKeys: { gemini: 'new-key' }, resumeText: 'new resume' });
  const corruptBytes = '{"incomplete":';
  fs.writeFileSync(filePath, corruptBytes);

  const recovered = makeStore(filePath, protector).getSettings();
  assert.equal(recovered.apiKeys.gemini, 'new-key');
  assert.equal(recovered.resumeText, 'new resume');
  assert.equal(recovered.futureSetting, 'still here');
  assert.equal(fs.readFileSync(filePath, 'utf8').includes('original-key'), false);

  const preserved = fs.readdirSync(directory).filter((name) => name.startsWith('cue-data.json.corrupt-'));
  assert.equal(preserved.length, 1);
  assert.equal(fs.readFileSync(path.join(directory, preserved[0]), 'utf8'), corruptBytes);
});

test('does not replace a corrupt primary with defaults when no valid backup exists', (context) => {
  const { filePath } = temporaryStore(context);
  const corruptBytes = '{"apiKeys":{"gemini":"do-not-overwrite"}';
  fs.writeFileSync(filePath, corruptBytes);

  const store = makeStore(filePath, testProtector());
  assert.throws(
    () => store.getSettings(),
    (error) => error instanceof SettingsStoreError && error.code === 'RECOVERY_FAILED',
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), corruptBytes);
  assert.equal(fs.existsSync(filePath + '.bak'), false);
});

test('recovers a missing primary from the encrypted backup', (context) => {
  const { filePath } = temporaryStore(context);
  const protector = testProtector();
  const store = makeStore(filePath, protector);
  store.setSettings({ apiKeys: { gemini: 'recoverable-key' }, resumeText: 'recoverable resume' });
  fs.unlinkSync(filePath);

  const recovered = makeStore(filePath, protector).getSettings();
  assert.equal(recovered.apiKeys.gemini, 'recoverable-key');
  assert.equal(recovered.resumeText, 'recoverable resume');
  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.readFileSync(filePath, 'utf8').includes('recoverable-key'), false);
});

test('an atomic rename failure leaves the previous file byte-for-byte intact', (context) => {
  const { directory, filePath } = temporaryStore(context);
  fs.writeFileSync(filePath, 'previous contents');
  const failingFs = new Proxy(fs, {
    get(target, property) {
      if (property === 'renameSync') return () => { throw new Error('simulated rename failure'); };
      return target[property];
    },
  });

  assert.throws(
    () => atomicWriteFile(filePath, 'replacement contents', failingFs),
    (error) => error instanceof SettingsStoreError && error.code === 'WRITE_FAILED',
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'previous contents');
  assert.deepEqual(fs.readdirSync(directory), ['cue-data.json']);
});

test('Linux basic_text is not treated as encrypted safe storage', () => {
  let encryptionCalls = 0;
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'basic_text',
    encryptString: () => { encryptionCalls += 1; return Buffer.from('not-secure'); },
    decryptString: () => '',
  };
  const protector = createSafeStorageProtector(fakeSafeStorage, 'linux');

  assert.equal(protectorAvailable(protector), false);
  assert.equal(encryptionCalls, 0);
});

test('write failures do not mutate the in-memory settings returned to callers', (context) => {
  const { filePath } = temporaryStore(context);
  const realFs = fs;
  let failWrites = false;
  const conditionalFs = new Proxy(realFs, {
    get(target, property) {
      if (property === 'renameSync') {
        return (from, to) => {
          if (failWrites && to === filePath) throw new Error('simulated primary write failure');
          return target.renameSync(from, to);
        };
      }
      return target[property];
    },
  });
  const store = createSettingsStore({
    filePath,
    defaults: DEFAULTS,
    protector: testProtector(),
    fsImpl: conditionalFs,
  });
  const before = store.setSettings({ resumeText: 'kept value' });
  failWrites = true;

  assert.throws(() => store.setSettings({ resumeText: 'failed value' }), SettingsStoreError);
  assert.equal(store.getSettings(), before);
  assert.equal(store.getSettings().resumeText, 'kept value');

  failWrites = false;
  fs.unlinkSync(filePath);
  const recovered = createSettingsStore({
    filePath,
    defaults: DEFAULTS,
    protector: testProtector(),
    fsImpl: conditionalFs,
  }).getSettings();
  assert.equal(recovered.resumeText, 'kept value');
});

test('legacy Custom URLs do not block unrelated updates but changed unsafe URLs are rejected', (context) => {
  const { filePath } = temporaryStore(context);
  const legacyBaseUrl = 'http://192.168.1.40:8080/v1';
  fs.writeFileSync(filePath, JSON.stringify({ baseUrl: legacyBaseUrl, smart: false }));
  const validateBaseUrl = (value) => {
    const normalized = String(value || '').trim().replace(/\/+$/, '');
    if (/^http:\/\/(?!localhost(?::|\/|$)|127\.)/i.test(normalized)) {
      throw new Error('Remote Base URLs must use HTTPS.');
    }
    return normalized;
  };
  const store = makeStore(filePath, testProtector(), validateBaseUrl);

  assert.equal(store.getSettings().baseUrl, legacyBaseUrl);
  const updated = store.setSettings({ smart: true, baseUrl: legacyBaseUrl });
  assert.equal(updated.smart, true);
  assert.equal(updated.baseUrl, legacyBaseUrl);

  assert.throws(
    () => store.setSettings({ baseUrl: 'http://api.example.com/v1' }),
    /Remote Base URLs must use HTTPS/,
  );
  assert.equal(store.getSettings().baseUrl, legacyBaseUrl);

  const secured = store.setSettings({ baseUrl: ' https://api.example.com/v1/// ' });
  assert.equal(secured.baseUrl, 'https://api.example.com/v1');
});
