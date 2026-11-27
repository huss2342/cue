// Gemini model defaults, kept dependency-free so llm.js, store.js and tests share one source.
//
// Fast  = live answers and chat (Smart toggle off): cheap and low latency.
// Smart = hard coding problems and screenshot solves (Smart toggle on).
//
// gemini-2.5-flash was the previous default for both tiers. Google lists it as
// deprecated and reroutes it to a weaker model on 2026-12-01, so a settings file
// still holding exactly that pair is migrated once to the tier-specific defaults.
const GEMINI_DEFAULT_MODELS = Object.freeze({
  fast: 'gemini-3.8-flash',
  smart: 'gemini-3.1-pro-preview'
});

const LEGACY_GEMINI_DEFAULT = 'gemini-2.5-flash';

// Returns the replacement { fast, smart } pair, or null when the saved models are
// anything other than the untouched legacy default (a deliberate choice is kept).
function migrateLegacyGeminiModels(models) {
  if (models && models.fast === LEGACY_GEMINI_DEFAULT && models.smart === LEGACY_GEMINI_DEFAULT) {
    return { fast: GEMINI_DEFAULT_MODELS.fast, smart: GEMINI_DEFAULT_MODELS.smart };
  }
  return null;
}

module.exports = { GEMINI_DEFAULT_MODELS, LEGACY_GEMINI_DEFAULT, migrateLegacyGeminiModels };
