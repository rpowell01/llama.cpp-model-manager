/**
 * Application state management (ES6 module).
 *
 * Template-injected constants (HOST, FLAVOR, CACHE_VERSION) are set by the
 * Flask route that renders this file. All mutable state lives on the exported
 * `state` object so importing modules can read and update it live (ES6
 * imported bindings are otherwise read-only).
 */

// Template-injected configuration (set by the Flask route serving this file).
const HOST = "{{ host }}";
const FLAVOR = "{{ flask_port }}";
const CACHE_VERSION = "{{ cache_version }}";

export const state = {
  HOST,
  FLAVOR,
  CACHE_VERSION,
  selectedModel: null,
  currentModelRows: [], // Cache of model data from latest refresh
  autoSearchAttempted: new Set(), // Track auto-search attempts per model (web-iet)
  startingIntervals: {}, // Track auto-refresh intervals for models in 'starting' state (web-rev)
  downloadProgressState: {}, // Download progress state - preserved across refreshes
  chatHistory: {}, // Chat message history per model
  MAX_HISTORY: 100, // Cap chat history to 100 messages per model to prevent memory growth
  isRefreshing: false,
};

// Load saved chat histories from localStorage
for (let i = 0; i < localStorage.length; i++) {
  const key = localStorage.key(i);
  if (key && key.startsWith('chat_history_')) {
    const modelName = key.slice('chat_history_'.length);
    try {
      const saved = JSON.parse(localStorage.getItem(key));
      if (Array.isArray(saved)) {
        state.chatHistory[modelName] = saved;
      }
    } catch (e) {
      console.error('Failed to parse saved chat history for model', modelName, e);
    }
  }
}

// Cap chat history to 100 messages per model to prevent memory growth
for (const model in state.chatHistory) {
  if (state.chatHistory[model].length > state.MAX_HISTORY) {
    state.chatHistory[model] = state.chatHistory[model].slice(-state.MAX_HISTORY);
    localStorage.setItem(
      'chat_history_' + model,
      JSON.stringify(state.chatHistory[model]),
    );
  }
}
