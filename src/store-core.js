'use strict';

const fs = require('fs');
const path = require('path');

const STORE_VERSION = 2;
const STORE_META_KEY = '__cue_store';
const SECURE_PAYLOAD_KEY = '__cue_secure_payload';
const BACKUP_SUFFIX = '.bak';

// These values either grant paid service access or describe the user. Keep the
// complete group in one encrypted payload so no field is accidentally left in
// clear text when new providers are added under apiKeys.
const SENSITIVE_FIELDS = Object.freeze([
  'apiKeys',
  // Legacy profile keys used by older cue builds. Keep them protected while
  // preserving them for compatibility with any caller that still reads them.
  'context',
  'resumeContext',
  'resumeText',
  'jobDescription',
  'projectBrief',
  'starStories',
  'whyCompany',
  'whyLeaving',
  'workStyle',
  'salaryTarget',
  'questionsToAsk',
  'aiRules',
]);

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

class SettingsStoreError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SettingsStoreError';
    this.code = code;
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function copyObject(value) {
  const out = {};
  for (const key of Object.keys(value || {})) {
    if (!BLOCKED_KEYS.has(key)) out[key] = value[key];
  }
  return out;
}

function deepMerge(base, override, maxAiRulesChars = 2000) {
  const safeBase = isPlainObject(base) ? base : {};
  const out = copyObject(safeBase);
  if (!isPlainObject(override)) return out;

  for (const key of Object.keys(override)) {
    if (BLOCKED_KEYS.has(key)) continue;
    const incoming = override[key];
    if (isPlainObject(incoming) && isPlainObject(safeBase[key])) {
      out[key] = deepMerge(safeBase[key], incoming, maxAiRulesChars);
    } else if (key === 'aiRules' && typeof incoming === 'string') {
      out[key] = incoming.slice(0, maxAiRulesChars);
    } else {
      out[key] = incoming;
    }
  }
  return out;
}

function protectorAvailable(protector) {
  if (!protector || typeof protector.encrypt !== 'function' || typeof protector.decrypt !== 'function') return false;
  try {
    return typeof protector.isAvailable === 'function' ? protector.isAvailable() === true : true;
  } catch {
    return false;
  }
}

function createSafeStorageProtector(safeStorage, platform = process.platform) {
  return {
    id: 'electron-safe-storage-v1',
    isAvailable() {
      if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function') return false;
      if (!safeStorage.isEncryptionAvailable()) return false;
      // Electron's basic_text Linux fallback uses a hard-coded password. Treat
      // that as plaintext, not as encryption, and migrate later when a real
      // Secret Service/KWallet backend becomes available.
      if (platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function') {
        return safeStorage.getSelectedStorageBackend() !== 'basic_text';
      }
      return true;
    },
    encrypt(plainText) {
      return safeStorage.encryptString(plainText);
    },
    decrypt(cipherText) {
      return safeStorage.decryptString(cipherText);
    },
  };
}

function encodeDocument(settings, protector) {
  if (!isPlainObject(settings)) {
    throw new SettingsStoreError('Settings must be an object.', 'INVALID_SETTINGS');
  }

  const document = {};
  const sensitive = {};
  for (const key of Object.keys(settings)) {
    if (BLOCKED_KEYS.has(key) || key === STORE_META_KEY || key === SECURE_PAYLOAD_KEY) continue;
    if (SENSITIVE_FIELDS.includes(key)) sensitive[key] = settings[key];
    else document[key] = settings[key];
  }

  if (protectorAvailable(protector)) {
    let cipherText;
    try {
      cipherText = protector.encrypt(JSON.stringify(sensitive));
    } catch {
      throw new SettingsStoreError('Secure settings encryption failed.', 'ENCRYPT_FAILED');
    }
    if (!Buffer.isBuffer(cipherText) && !(cipherText instanceof Uint8Array)) {
      throw new SettingsStoreError('Secure settings encryption returned invalid data.', 'ENCRYPT_FAILED');
    }
    document[STORE_META_KEY] = {
      version: STORE_VERSION,
      protection: protector.id || 'safe-storage-v1',
    };
    document[SECURE_PAYLOAD_KEY] = Buffer.from(cipherText).toString('base64');
  } else {
    for (const key of Object.keys(sensitive)) document[key] = sensitive[key];
    document[STORE_META_KEY] = { version: STORE_VERSION, protection: 'plaintext' };
  }

  return document;
}

function parseSecurePayload(encoded, protector) {
  if (!protectorAvailable(protector)) {
    throw new SettingsStoreError(
      'Protected settings cannot be opened because secure storage is unavailable.',
      'SECURE_STORAGE_UNAVAILABLE',
    );
  }
  if (typeof encoded !== 'string' || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new SettingsStoreError('Protected settings are damaged.', 'DECRYPT_FAILED');
  }

  let plainText;
  try {
    plainText = protector.decrypt(Buffer.from(encoded, 'base64'));
  } catch {
    throw new SettingsStoreError('Protected settings could not be decrypted.', 'DECRYPT_FAILED');
  }

  let secure;
  try {
    secure = JSON.parse(plainText);
  } catch {
    throw new SettingsStoreError('Protected settings are damaged.', 'DECRYPT_FAILED');
  }
  if (!isPlainObject(secure)) {
    throw new SettingsStoreError('Protected settings are damaged.', 'DECRYPT_FAILED');
  }
  return copyObject(secure);
}

function decodeDocument(document, protector) {
  if (!isPlainObject(document)) {
    throw new SettingsStoreError('Settings file does not contain an object.', 'INVALID_DOCUMENT');
  }

  const meta = document[STORE_META_KEY];
  if (meta === undefined) {
    // Version 1 was the unmarked, plaintext object. Do not discard fields that
    // newer builds may have added; encoding below only moves known secrets.
    return { settings: copyObject(document), needsMigration: true };
  }
  if (!isPlainObject(meta) || !Number.isInteger(meta.version) || typeof meta.protection !== 'string') {
    throw new SettingsStoreError('Settings metadata is damaged.', 'INVALID_DOCUMENT');
  }
  if (meta.version > STORE_VERSION) {
    throw new SettingsStoreError('Settings were created by a newer version of cue.', 'UNSUPPORTED_VERSION');
  }

  const settings = {};
  for (const key of Object.keys(document)) {
    if (BLOCKED_KEYS.has(key) || key === STORE_META_KEY || key === SECURE_PAYLOAD_KEY) continue;
    settings[key] = document[key];
  }

  if (meta.protection === 'plaintext') {
    return {
      settings,
      needsMigration: meta.version < STORE_VERSION || protectorAvailable(protector),
    };
  }

  const secure = parseSecurePayload(document[SECURE_PAYLOAD_KEY], protector);
  for (const key of SENSITIVE_FIELDS) {
    // Never accept a clear-text shadow for a protected field.
    delete settings[key];
    if (Object.prototype.hasOwnProperty.call(secure, key)) settings[key] = secure[key];
  }
  return { settings, needsMigration: meta.version < STORE_VERSION };
}

function serializeSettings(settings, protector) {
  return JSON.stringify(encodeDocument(settings, protector), null, 2) + '\n';
}

function ensurePrivateDirectory(fsImpl, directory) {
  fsImpl.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(directory, 0o700); } catch { /* Best effort on Windows and unusual filesystems. */ }
}

let temporarySequence = 0;
function atomicWriteFile(filePath, contents, fsImpl = fs) {
  const directory = path.dirname(filePath);
  ensurePrivateDirectory(fsImpl, directory);
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${++temporarySequence}.tmp`,
  );
  let descriptor = null;
  try {
    descriptor = fsImpl.openSync(temporary, 'wx', 0o600);
    fsImpl.writeFileSync(descriptor, contents, { encoding: 'utf8' });
    fsImpl.fsyncSync(descriptor);
    fsImpl.closeSync(descriptor);
    descriptor = null;
    try { fsImpl.chmodSync(temporary, 0o600); } catch { /* Best effort. */ }
    fsImpl.renameSync(temporary, filePath);
    try { fsImpl.chmodSync(filePath, 0o600); } catch { /* Best effort. */ }

    // Persist the directory entry on filesystems that support directory fsync.
    try {
      const directoryFd = fsImpl.openSync(directory, 'r');
      try { fsImpl.fsyncSync(directoryFd); } finally { fsImpl.closeSync(directoryFd); }
    } catch { /* Not supported on Windows. */ }
  } catch (error) {
    if (descriptor !== null) {
      try { fsImpl.closeSync(descriptor); } catch { /* Already closed. */ }
    }
    try { fsImpl.unlinkSync(temporary); } catch { /* Never mask the original error. */ }
    throw new SettingsStoreError('Settings could not be saved.', 'WRITE_FAILED');
  }
}

function readJsonDocument(filePath, fsImpl) {
  let raw;
  try {
    raw = fsImpl.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { missing: true };
    throw new SettingsStoreError('Settings could not be read.', 'READ_FAILED');
  }
  try {
    return { missing: false, document: JSON.parse(raw) };
  } catch {
    throw new SettingsStoreError('Settings file is not valid JSON.', 'INVALID_JSON');
  }
}

function nextCorruptPath(filePath, fsImpl) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${filePath}.corrupt-${stamp}`;
  let suffix = 0;
  while (fsImpl.existsSync(candidate)) candidate = `${filePath}.corrupt-${stamp}-${++suffix}`;
  return candidate;
}

function createSettingsStore({
  filePath,
  defaults,
  protector = null,
  normalizeBaseUrl = (value) => value,
  maxAiRulesChars = 2000,
  fsImpl = fs,
} = {}) {
  if (!filePath) throw new TypeError('createSettingsStore requires filePath');
  if (!isPlainObject(defaults)) throw new TypeError('createSettingsStore requires defaults');

  const backupPath = filePath + BACKUP_SUFFIX;
  let data = null;

  function mergedSettings(settings) {
    return deepMerge(defaults, settings, maxAiRulesChars);
  }

  function writePair(nextSettings, previousSettings = nextSettings) {
    // The backup is a freshly encoded mirror, never a byte-for-byte copy of a
    // legacy plaintext primary. Write it first so a crash while replacing the
    // primary still leaves a complete, current recovery source.
    const nextDocument = serializeSettings(nextSettings, protector);
    atomicWriteFile(backupPath, nextDocument, fsImpl);
    try {
      atomicWriteFile(filePath, nextDocument, fsImpl);
    } catch (error) {
      // A failed primary commit must not make a rejected update become the only
      // recovery snapshot. Roll the mirror back while leaving the authoritative
      // primary untouched; never mask the original write failure.
      try {
        atomicWriteFile(backupPath, serializeSettings(previousSettings, protector), fsImpl);
      } catch { /* The valid primary remains authoritative. */ }
      throw error;
    }
  }

  function loadDecoded(sourcePath) {
    const read = readJsonDocument(sourcePath, fsImpl);
    if (read.missing) return { missing: true };
    const decoded = decodeDocument(read.document, protector);
    return {
      missing: false,
      settings: mergedSettings(decoded.settings),
      needsMigration: decoded.needsMigration,
    };
  }

  function recoverFromBackup(primaryFailure, primaryWasMissing) {
    let backup;
    try {
      backup = loadDecoded(backupPath);
    } catch {
      throw new SettingsStoreError(
        'cue settings are damaged and the backup could not be opened. Existing files were left untouched.',
        'RECOVERY_FAILED',
      );
    }
    if (backup.missing) {
      throw new SettingsStoreError(
        'cue settings are damaged and no backup is available. Existing files were left untouched.',
        'RECOVERY_FAILED',
      );
    }

    if (!primaryWasMissing) {
      const corruptPath = nextCorruptPath(filePath, fsImpl);
      try {
        fsImpl.renameSync(filePath, corruptPath);
        try { fsImpl.chmodSync(corruptPath, 0o600); } catch { /* Best effort. */ }
      } catch {
        throw new SettingsStoreError(
          'cue settings are damaged and could not be preserved for recovery. Existing files were left untouched.',
          'RECOVERY_FAILED',
        );
      }
    }

    try {
      atomicWriteFile(filePath, serializeSettings(backup.settings, protector), fsImpl);
    } catch {
      throw new SettingsStoreError(
        'cue recovered settings from backup but could not restore the primary file.',
        'RECOVERY_FAILED',
      );
    }
    return backup.settings;
  }

  function load() {
    if (data) return data;

    let primary;
    try {
      primary = loadDecoded(filePath);
    } catch (error) {
      data = recoverFromBackup(error, false);
      return data;
    }

    if (primary.missing) {
      const backupRead = readJsonDocument(backupPath, fsImpl);
      if (!backupRead.missing) {
        try {
          const decodedBackup = decodeDocument(backupRead.document, protector);
          const recovered = mergedSettings(decodedBackup.settings);
          atomicWriteFile(filePath, serializeSettings(recovered, protector), fsImpl);
          data = recovered;
          return data;
        } catch {
          throw new SettingsStoreError(
            'The primary settings file is missing and the backup could not be opened. Existing files were left untouched.',
            'RECOVERY_FAILED',
          );
        }
      }
      data = mergedSettings({});
      return data;
    }

    if (primary.needsMigration) {
      // A valid legacy file is backed up and replaced only after both encrypted
      // snapshots have been fully written and synced.
      writePair(primary.settings);
    }
    data = primary.settings;
    return data;
  }

  return {
    filePath,
    backupPath,
    getSettings() {
      return load();
    },
    setSettings(patch) {
      const current = load();
      const safePatch = isPlainObject(patch) ? patch : {};
      const nextSettings = deepMerge(current, safePatch, maxAiRulesChars);
      // Legacy builds accepted any Custom-provider URL. Preserve an unchanged
      // legacy value so it cannot block unrelated settings updates; newly
      // entered values still have to satisfy the current transport policy.
      if (
        Object.prototype.hasOwnProperty.call(safePatch, 'baseUrl') &&
        safePatch.baseUrl !== current.baseUrl
      ) {
        nextSettings.baseUrl = normalizeBaseUrl(safePatch.baseUrl);
      }
      writePair(nextSettings, current);
      data = nextSettings;
      return data;
    },
  };
}

module.exports = {
  BACKUP_SUFFIX,
  SECURE_PAYLOAD_KEY,
  SENSITIVE_FIELDS,
  STORE_META_KEY,
  STORE_VERSION,
  SettingsStoreError,
  atomicWriteFile,
  createSafeStorageProtector,
  createSettingsStore,
  decodeDocument,
  deepMerge,
  encodeDocument,
  protectorAvailable,
};
