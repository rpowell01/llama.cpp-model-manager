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
  // Model data
  selectedModel: null,
  currentModelRows: [],
  autoSearchAttempted: new Set(),
  startingIntervals: {},
  isRefreshing: false,
  // Download progress
  downloadProgressState: {},
  // Chat
  chatHistory: {},
  MAX_HISTORY: 100,
  // Archive browser
  searchQuery: '',
  searchMode: 'events',
  journalEventType: 'all',
  journalFromTs: null,
  journalToTs: null,
  convSort: 'updated',
  convQuery: '',
  filePath: null,
  model: null,
  view: 'journal',
  conversationId: null,
  pieceId: null,
  pagination: {
    conversations: { page: 1, pageSize: 50 },
    events: { page: 1, pageSize: 100 },
    files: { page: 1, pageSize: 100 },
    journal: { page: 1, pageSize: 100 },
  },
  // File browser
  pathStack: [],
  browseType: 'directory',
  isLoading: false,
  currentDirHandle: null,
  handleMap: new Map(),
  onSelect: null,
  modal: null,
  rootPathPrefix: '',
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
