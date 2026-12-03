// Upgrade-safe settings store. The public API intentionally remains synchronous
// because every existing caller expects getSettings()/setSettings() to return a
// plain object, while sensitive values are encrypted on disk when the OS offers
// a real credential-backed safeStorage implementation.
const path = require('path');
const { app, safeStorage } = require('electron');
const { normalizeBaseUrl } = require('./openai-compatible');
const { createSafeStorageProtector, createSettingsStore } = require('./store-core');
const { migrateLegacyGeminiModels } = require('./gemini-models');

const FILE = path.join(app.getPath('userData'), 'cue-data.json');

// Cap on the user's custom response rules. Generous but bounded: anything longer
// should live in a real prompt file, not in a settings field.
const MAX_AI_RULES_CHARS = 2000;

const DEFAULTS = {
  provider: 'openai',
  sttProvider: 'auto',
  // Microphone picked in the top bar. Empty id = the Windows default. The label is
  // kept so the choice survives the device getting a new id (another USB port).
  micDevice: { id: '', label: '' },
  localWhisper: {
    modelId: 'base.en',
    language: 'auto',
    threads: 0
  },
  smart: false,
  responseDetail: 'balanced',
  textSize: 'comfortable',
  onboarded: false,
  baseUrl: '',
  minimaxRegion: 'global_en',
  apiKeys: { openai: '', anthropic: '', gemini: '', deepgram: '', custom: '', ollama: '', groq: '', minimax: '' , azure: '' },
  azureEndpoint: '',
  // Tab 2: Profile
  resumeText: '',
  jobDescription: '',
  // Brief on the one project the user demos on a screen share, so answers about
  // what is on screen come from the real architecture, not a guess.
  projectBrief: '',
  // Tab 3: Interview Prep
  starStories: '',       // 3-5 behavioral STAR stories in plain English
  whyCompany: '',        // Why do you want to work here?
  whyLeaving: '',        // Why are you leaving your current job?
  workStyle: '',         // How you work, decision-making style, values
  // Tab 4: Q&A
  salaryTarget: '',      // e.g. "$150k-$180k base + equity"
  questionsToAsk: '',    // Questions to ask the interviewer
  // Tab 5: Style — custom response rules
  // The user writes how the AI should write: e.g. "no em-dashes", "use bullet
  // points", "casual tone". Applied to every LLM mode EXCEPT LeetCode (kept
  // strict for coding problems).
  aiRules: '',
  // Window position
  windowX: null,
  windowY: null,
  windowWidth: null,
  windowHeight: null,
  shortcuts: {},
  models: {
    openai: { fast: 'gpt-4o-mini', smart: 'gpt-4o' },
    anthropic: { fast: 'claude-3-5-haiku-latest', smart: 'claude-3-5-sonnet-latest' },
    // Kept in sync with GEMINI_DEFAULT_MODELS in src/gemini-models.js (a test enforces it).
    // Fast = live answers, Smart = hard coding / screenshot solves. The earlier
    // gemini-2.0-flash default was retired on 2026-03-03 and gemini-2.5-flash is
    // deprecated (rerouted 2026-12-01).
    gemini: { fast: 'gemini-3.8-flash', smart: 'gemini-3.1-pro-preview' },
    custom: { fast: '', smart: '' },
    ollama: { fast: 'llama3.2', smart: 'llama3.3' },
    groq: { fast: 'llama-3.1-8b-instant', smart: 'llama-3.3-70b-versatile' },
    minimax: { fast: 'MiniMax-M2.7', smart: 'MiniMax-M3' },
    azure: { fast: 'gpt-4o-mini', smart: 'gpt-4o' }
  }
};

const settingsStore = createSettingsStore({
  filePath: FILE,
  defaults: DEFAULTS,
  protector: createSafeStorageProtector(safeStorage),
  normalizeBaseUrl,
  maxAiRulesChars: MAX_AI_RULES_CHARS,
});

// One-time upgrade of the untouched legacy Gemini default pair. Runs lazily on the
// first read so a damaged settings file still surfaces through the normal startup path.
let geminiModelsChecked = false;
function getSettings() {
  const settings = settingsStore.getSettings();
  if (geminiModelsChecked) return settings;
  geminiModelsChecked = true;
  const migrated = migrateLegacyGeminiModels(settings.models && settings.models.gemini);
  if (!migrated) return settings;
  try {
    return settingsStore.setSettings({ models: { gemini: migrated } });
  } catch (_) {
    return settings; // createLLM falls back per tier; try again next launch
  }
}

module.exports = {
  MAX_AI_RULES_CHARS,
  getSettings,
  setSettings: (patch) => settingsStore.setSettings(patch),
};
