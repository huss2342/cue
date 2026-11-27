'use strict';

const SECRET_KEY_NAMES = Object.freeze([
  'openai',
  'anthropic',
  'gemini',
  'deepgram',
  'custom',
  'groq',
  'minimax',
  'azure',
]);

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAIN_OWNED_FIELDS = Object.freeze(['windowX', 'windowY', 'windowWidth', 'windowHeight']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneJsonObject(value) {
  if (Array.isArray(value)) return value.map(cloneJsonObject);
  if (!isPlainObject(value)) return value;
  const clone = {};
  for (const [key, child] of Object.entries(value)) {
    if (!BLOCKED_KEYS.has(key)) clone[key] = cloneJsonObject(child);
  }
  return clone;
}

/**
 * Build the settings view exposed to the sandboxed renderer. Provider secrets
 * stay in the main process; the UI only receives presence flags and can send a
 * replacement value when the user deliberately edits a masked field.
 */
function toRendererSettings(settings) {
  const view = cloneJsonObject(isPlainObject(settings) ? settings : {});
  for (const field of MAIN_OWNED_FIELDS) delete view[field];
  const keys = isPlainObject(settings && settings.apiKeys) ? settings.apiKeys : {};
  view.apiKeys = { ollama: typeof keys.ollama === 'string' ? keys.ollama : '' };
  view.apiKeyConfigured = Object.fromEntries(
    SECRET_KEY_NAMES.map((name) => [name, typeof keys[name] === 'string' && keys[name].trim().length > 0]),
  );
  return view;
}

/** Remove renderer-only metadata and prototype-pollution keys before merging. */
function sanitizeRendererSettingsPatch(patch) {
  if (!isPlainObject(patch)) return {};
  const clean = cloneJsonObject(patch);
  delete clean.apiKeyConfigured;
  for (const field of MAIN_OWNED_FIELDS) delete clean[field];
  if (isPlainObject(clean.apiKeys)) {
    clean.apiKeys = Object.fromEntries(
      Object.entries(clean.apiKeys).filter(([key]) => key === 'ollama' || SECRET_KEY_NAMES.includes(key)),
    );
  }
  return clean;
}

module.exports = {
  SECRET_KEY_NAMES,
  MAIN_OWNED_FIELDS,
  sanitizeRendererSettingsPatch,
  toRendererSettings,
};
