/**
 * Initialization and Event Listeners (ES6 module)
 * Sets up all DOM event handlers and initial application state
 */

import { he, safeId } from './core.js';
import { state } from './state.js';
import { initPerformanceGraph, loadModelMetrics, cleanup as cleanupPerformanceGraph } from './performance-graph.js';
import { ModalManager } from './chat.js';
import { refresh, selectModel, getSelectedModelId, closePanel } from './model-manager.js';
import { TILE_SORT_ORDERS, renderTiles, updateTilePrefs, showPerformanceModal, lastTileRows, lastTileDlMap } from './ui-controls.js';
import { openAddModelModal } from './add-model.js';
import { updateModelRepo, selectBestRepo } from './hf-integration.js';

// Wait for DOM to be ready
document.addEventListener('DOMContentLoaded', function() {
  init();
});

function init() {
  console.log('Initializing application...');

  // Theme switching
  initTheme();

  // Console log panel minimize/restore
  initLogPanel();

  // Hardware info bar expand/collapse
  initHardwarePanel();

  // Console log search
  initLogSearch();

  // Search input debounce
  initSearchDebounce();

  // Tile sort order and speculative model visibility
  initTileControls();

  // Button event listeners (Refresh, Shutdown, Add Model, panel close)
  initButtonListeners();

  // Modal initializations
  initHfModal();
  initChatModal();
  initKiloConfigModal();
  initGlobalConfigModal();
  initAgentConfigModal();

  // Performance graph modal: wire up chart listeners and the toolbar button
  initPerformanceGraph();
  const performanceBtn = document.getElementById('performanceBtn');
  if (performanceBtn) {
    performanceBtn.addEventListener('click', showPerformanceModal);
  }

  // Restore chat input from localStorage (if needed)
  restoreChatInputs();

// Initial refresh with retry logic
  console.log('Calling initial refresh...');
  const maxRetries = 3;
    const retryDelay = 1000;
    
    function attemptRefresh(attempt) {
      return refresh().catch(err => {
        console.error(`Initial refresh attempt ${attempt} failed:`, err);
        if (attempt < maxRetries) {
          console.log(`Retrying in ${retryDelay}ms... (attempt ${attempt + 1}/${maxRetries})`);
          return new Promise(resolve => setTimeout(resolve, retryDelay))
            .then(() => attemptRefresh(attempt + 1));
        }
        throw err;
      });
    }
    
    attemptRefresh(1).catch(err => {
      console.error('All initial refresh attempts failed:', err);
      // Hide loading spinner even on failure
      const loadingEl = document.getElementById('loading');
      if (loadingEl) loadingEl.style.display = 'none';
    });
  }

// ──────────────────────────────────────────────────────────────
// Theme Switching
// ──────────────────────────────────────────────────────────────
function initTheme() {
  const themeSelector = document.getElementById('themeSelector');
  if (!themeSelector) {
    console.warn('Theme selector not found');
    return;
  }

  const savedTheme = localStorage.getItem('theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  themeSelector.value = savedTheme;

  themeSelector.addEventListener('change', function() {
    const theme = this.value;
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
  });
}

// ──────────────────────────────────────────────────────────────
// Console Log Panel Minimize/Restore
// ──────────────────────────────────────────────────────────────
function initLogPanel() {
  const log = document.getElementById('log');
  const toggleBtn = document.getElementById('log-toggle');
  if (!log || !toggleBtn) {
    console.warn('Console log panel or toggle button not found');
    return;
  }

  const LOG_MIN_KEY = 'consoleLogMinimized';

  function applyState(minimized) {
    log.classList.toggle('minimized', minimized);
    document.body.classList.toggle('log-minimized', minimized);
    toggleBtn.setAttribute('aria-expanded', String(!minimized));
    const label = minimized ? 'Restore console log' : 'Minimize console log';
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.title = label;
    // ▴ when minimized (click to expand), ▾ when expanded (click to minimize)
    toggleBtn.innerHTML = minimized ? '&#9652;' : '&#9662;';
  }

  applyState(localStorage.getItem(LOG_MIN_KEY) === 'true');

  toggleBtn.addEventListener('click', function() {
    const minimized = !log.classList.contains('minimized');
    applyState(minimized);
    localStorage.setItem(LOG_MIN_KEY, String(minimized));
  });
}

// ──────────────────────────────────────────────────────────────
// Hardware Info Bar Expand/Collapse
// ──────────────────────────────────────────────────────────────
function initHardwarePanel() {
  const bar = document.getElementById('hardware-info');
  const header = document.getElementById('hardware-header');
  const toggleBtn = document.getElementById('hardware-toggle');
  if (!bar || !header || !toggleBtn) {
    console.warn('Hardware info bar or toggle button not found');
    return;
  }

  const HW_COLLAPSED_KEY = 'hardwareInfoCollapsed';

  function applyState(collapsed) {
    bar.classList.toggle('collapsed', collapsed);
    toggleBtn.setAttribute('aria-expanded', String(!collapsed));
    const label = collapsed ? 'Expand hardware info' : 'Collapse hardware info';
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.title = label;
    // ▾ when expanded (click to collapse), ▸ when collapsed (click to expand)
    toggleBtn.innerHTML = collapsed ? '&#9656;' : '&#9662;';
  }

  // Default to collapsed on first visit; remember the user's choice afterwards
  const stored = localStorage.getItem(HW_COLLAPSED_KEY);
  applyState(stored === null ? true : stored === 'true');

  function toggle() {
    const collapsed = !bar.classList.contains('collapsed');
    applyState(collapsed);
    localStorage.setItem(HW_COLLAPSED_KEY, String(collapsed));
  }

  header.addEventListener('click', toggle);
  toggleBtn.addEventListener('click', function(e) {
    e.stopPropagation();
    toggle();
  });
}

// ──────────────────────────────────────────────────────────────
// Console Log Search
// ──────────────────────────────────────────────────────────────
function initLogSearch() {
  const searchInput = document.getElementById('log-search-input');
  const prevBtn = document.getElementById('log-search-prev');
  const nextBtn = document.getElementById('log-search-next');
  const logContent = document.querySelector('.log-content');
  const statusEl = document.getElementById('log-search-status');
  const log = document.getElementById('log');

  if (!searchInput || !prevBtn || !nextBtn || !logContent) {
    console.warn('Log search elements not found');
    return;
  }

  let matches = [];
  let currentMatchIndex = -1;
  let lastSearchTerm = '';

  function updateStatus() {
    if (!statusEl) return;
    if (matches.length === 0) {
      statusEl.textContent = '';
      statusEl.classList.remove('visible');
    } else {
      statusEl.textContent = `${currentMatchIndex + 1} of ${matches.length}`;
      statusEl.classList.add('visible');
    }
  }

  // Observer to invalidate search when new logs are added
  let contentObserver = null;

  function setupContentObserver() {
    if (contentObserver) contentObserver.disconnect();
    contentObserver = new MutationObserver(() => {
      // New logs prepended - invalidate search state
      matches = [];
      currentMatchIndex = -1;
      lastSearchTerm = '';
      clearHighlight(logContent);
      updateStatus();
    });
    contentObserver.observe(logContent, { childList: true, subtree: true, characterData: true });
  }

  function findAllOccurrences(term) {
    matches = [];
    if (!term) return;

    const text = logContent.textContent;
    const lowerText = text.toLocaleLowerCase();
    const lowerTerm = term.toLocaleLowerCase();
    let index = 0;

    while ((index = lowerText.indexOf(lowerTerm, index)) !== -1) {
      matches.push(index);
      index += lowerTerm.length;
    }
  }

  function findOccurrence(direction) {
    const searchTerm = searchInput.value.trim();
    if (!searchTerm) {
      // Empty/whitespace term: clear any stale highlight and reset search
      // state instead of leaving a previous highlight visible.
      clearHighlight(logContent);
      matches = [];
      currentMatchIndex = -1;
      lastSearchTerm = '';
      updateStatus();
      return;
    }

    // If searching while minimized, expand the log panel
    if (log && log.classList.contains('minimized')) {
      log.classList.remove('minimized');
      document.body.classList.remove('log-minimized');
      const toggleBtn = document.getElementById('log-toggle');
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', 'true');
        toggleBtn.setAttribute('aria-label', 'Minimize console log');
        toggleBtn.title = 'Minimize console log';
        toggleBtn.innerHTML = '&#9662;';
      }
    }

    // If search term changed, find all occurrences
    if (searchTerm !== lastSearchTerm) {
      lastSearchTerm = searchTerm;
      findAllOccurrences(searchTerm);
      currentMatchIndex = direction === 'next' ? -1 : matches.length;
    }

    if (matches.length === 0) {
      clearHighlight(logContent);
      updateStatus();
      return;
    }

    if (direction === 'next') {
      currentMatchIndex = (currentMatchIndex + 1) % matches.length;
    } else {
      currentMatchIndex = (currentMatchIndex - 1 + matches.length) % matches.length;
    }

    const index = matches[currentMatchIndex];
    highlightAtIndex(logContent, searchTerm, index);
    updateStatus();
  }

  function highlightAtIndex(container, term, startIndex) {
    // Disconnect observer while highlighting - splitText/insertBefore trigger
    // childList mutations which would otherwise fire the observer and
    // immediately clear the highlights we are creating
    if (contentObserver) contentObserver.disconnect();

    try {
      const termLength = term.length;
      // Guard against an empty term: indexOf advances by lowerTerm.length,
      // which is 0 for an empty term and would infinite-loop. findOccurrence()
      // trims and returns early on an empty term so this is unreachable via
      // the UI, but highlightAtIndex duplicates the search logic and must be
      // robust on its own.
      if (termLength === 0) return;

      const text = container.textContent;
      const lowerText = text.toLocaleLowerCase();
      const lowerTerm = term.toLocaleLowerCase();

      // NOTE (Unicode limitation): match indices are computed on lowerText but
      // applied as offsets into the original text, and matchEnd uses the
      // original term.length. Characters whose lowercase form changes length
      // (e.g. U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE -> "i\u0307") desync
      // these offsets and can highlight the wrong text.
      // findAllOccurrences() and highlightAtIndex() both use toLocaleLowerCase()
      // so they at least agree with each other; a fully offset-correct fold
      // requires remapping lowercased positions back to original-text positions.

      // Find all match indices in the full concatenated text
      const matchIndices = [];
      let idx = 0;
      while ((idx = lowerText.indexOf(lowerTerm, idx)) !== -1) {
        matchIndices.push(idx);
        idx += lowerTerm.length;
      }

      if (matchIndices.length === 0) return;

      // Find which match index corresponds to our startIndex. If startIndex is
      // not a recorded match (should not happen via findOccurrence), bail out
      // rather than silently highlighting match 0 and desyncing the current
      // match from the status count.
      let matchIdx = matchIndices.findIndex(m => m === startIndex);
      if (matchIdx === -1) return;

      // Remove any previous highlights and normalize (merges adjacent text
      // nodes so the offset map below matches container.textContent exactly)
      clearHighlight(container);

      // Collect text nodes ONCE with their offsets in the concatenated text.
      // The TreeWalker enumerates text nodes in document order - the same
      // order as textContent concatenation.
      const nodes = [];
      const walker = document.createTreeWalker(
        container,
        NodeFilter.SHOW_TEXT,
        null,
        false
      );
      let currentOffset = 0;
      let n = walker.nextNode();
      while (n) {
        const len = n.textContent.length;
        nodes.push({ node: n, start: currentOffset, end: currentOffset + len });
        currentOffset += len;
        n = walker.nextNode();
      }

      // Process matches from LAST to FIRST. splitText only affects the node
      // being split, so earlier (lower-offset) matches and their node offsets
      // remain valid.
      let targetSpan = null;
      let nodeIdx = nodes.length - 1;
      for (let m = matchIndices.length - 1; m >= 0; m--) {
        const matchPos = matchIndices[m];
        const matchEnd = matchPos + termLength;
        const isTarget = (m === matchIdx);

        // Skip nodes that start at or after matchEnd: they cannot overlap this
        // match or any subsequent (lower-position) match. Because matches are
        // processed in descending position, nodeIdx only ever moves backward,
        // making the overall scan O(nodes + matches) instead of
        // O(matches x nodes).
        while (nodeIdx >= 0 && nodes[nodeIdx].start >= matchEnd) nodeIdx--;

        // Scan overlapping nodes downward from nodeIdx. Nodes at or below
        // nodeIdx have start < matchEnd (guaranteed by the skip above); stop
        // once a node ends at or before matchPos since no lower node can
        // overlap either.
        for (let i = nodeIdx; i >= 0; i--) {
          const info = nodes[i];
          if (info.end <= matchPos) break; // no more overlaps going downward

          const nodeText = info.node.textContent;
          const localStart = Math.max(0, matchPos - info.start);
          const localEnd = Math.min(nodeText.length, matchEnd - info.start);
          if (localEnd <= localStart) continue;

          // splitText(offset): node keeps text BEFORE offset and returns a
          // new node containing text FROM offset onward.
          const matchText = info.node.splitText(localStart);        // matchText = [localStart, nodeEnd)
          matchText.splitText(localEnd - localStart);               // matchText = exactly the match, discard remainder

          // Wrap the MATCH text (matchText) in a highlight span
          const highlightSpan = document.createElement('span');
          highlightSpan.className = isTarget ? 'log-search-highlight current' : 'log-search-highlight';
          matchText.parentNode.insertBefore(highlightSpan, matchText);
          highlightSpan.appendChild(matchText);

          if (isTarget) targetSpan = highlightSpan;
        }
      }

      // Scroll the target match into view exactly once, after all highlights
      // are in place, instead of once per fragment inside the loop.
      if (targetSpan) {
        targetSpan.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } finally {
      // Reconnect the observer after highlighting is complete
      setupContentObserver();
    }
  }



  function clearHighlight(container) {
    const highlights = container.querySelectorAll('.log-search-highlight');
    highlights.forEach(h => {
      const parent = h.parentNode;
      if (parent) {
        // Replace highlight span with its text content
        while (h.firstChild) {
          parent.insertBefore(h.firstChild, h);
        }
        parent.removeChild(h);
      }
    });
    // Normalize to merge adjacent text nodes and prevent fragmentation
    container.normalize();
  }

  searchInput.addEventListener('input', () => {
    clearHighlight(logContent);
    matches = [];
    currentMatchIndex = -1;
    lastSearchTerm = '';
    updateStatus();
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      findOccurrence(e.shiftKey ? 'previous' : 'next');
    } else if (e.key === 'Escape') {
      searchInput.value = '';
      clearHighlight(logContent);
      matches = [];
      currentMatchIndex = -1;
      lastSearchTerm = '';
      updateStatus();
      searchInput.blur();
    }
  });

  nextBtn.addEventListener('click', () => findOccurrence('next'));
  prevBtn.addEventListener('click', () => findOccurrence('previous'));

  // Clear button: clears search and returns view to most recent log entry (top)
  const clearBtn = document.getElementById('log-search-clear');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      clearHighlight(logContent);
      matches = [];
      currentMatchIndex = -1;
      lastSearchTerm = '';
      updateStatus();
      searchInput.focus();
      // Scroll to top to show most recent log entry
      logContent.scrollTop = 0;
    });
  }

  // Setup observer for dynamic content
  setupContentObserver();
}

// ──────────────────────────────────────────────────────────────
// Search Input Debounce
// ──────────────────────────────────────────────────────────────
function initSearchDebounce() {
  let searchTimeout;
  const searchInput = document.getElementById('search');
  if (!searchInput) {
    console.warn('Search input not found');
    return;
  }

  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(refresh, 300);
  });
}

// ──────────────────────────────────────────────────────────────
// Tile Controls (sort order, speculative model visibility)
// ──────────────────────────────────────────────────────────────
function initTileControls() {
  // Load tile preferences from localStorage
  const TILE_PREFS_KEY = 'tile_prefs';
  function loadTilePrefs() {
    const fallback = { sortOrder: 'name', hideAuxModels: false, hideModel: false };
    try {
      const raw = localStorage.getItem(TILE_PREFS_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return {
        sortOrder: parsed?.sortOrder || fallback.sortOrder,
        hideAuxModels: !!parsed?.hideAuxModels,
        hideModel: !!parsed?.hideModel,
      };
    } catch (e) {
      console.warn('Failed to load tile preferences:', e);
      return fallback;
    }
  }
  
  const tilePrefs = loadTilePrefs();

  const sortSelect = document.getElementById('tileSortOrder');
  const hideAuxCheckbox = document.getElementById('hideAuxModels');

  // Populate sort dropdown from TILE_SORT_ORDERS (defined in ui-controls.js)
  if (sortSelect && typeof TILE_SORT_ORDERS !== 'undefined') {
    sortSelect.innerHTML = TILE_SORT_ORDERS.map(
      (o) => `<option value="${o.value}">${o.label}</option>`
    ).join('');
    sortSelect.value = tilePrefs.sortOrder;
    sortSelect.addEventListener('change', function() {
      updateTilePrefs({ sortOrder: this.value });
    });
  } else if (sortSelect) {
    console.warn('Tile sort order control found but TILE_SORT_ORDERS not defined');
  } else {
    console.warn('Tile sort order control not found');
  }

  if (hideAuxCheckbox) {
    hideAuxCheckbox.checked = tilePrefs.hideAuxModels;
    hideAuxCheckbox.addEventListener('change', function() {
      updateTilePrefs({ hideAuxModels: this.checked });
    });
  } else {
    console.warn('Hide auxiliary models control not found');
  }

  const hideModelCheckbox = document.getElementById('hideModel');
  if (hideModelCheckbox) {
    hideModelCheckbox.checked = tilePrefs.hideModel;
    hideModelCheckbox.addEventListener('change', function() {
      updateTilePrefs({ hideModel: this.checked });
      // Re-render tiles with new hideModel preference
      if (renderTiles) {
        renderTiles(lastTileRows, lastTileDlMap, document.getElementById('search').value.toLowerCase());
      }
    });
  } else {
     console.warn('Hide marked models control not found');
    }
  // Setup event listeners for per-tile "Hide Model" checkboxes
  setupHideModelListeners();
}

// ──────────────────────────────────────────────────────────────
// Button Listeners
// ──────────────────────────────────────────────────────────────
function initButtonListeners() {
  // Refresh button
  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', refresh);
  }

  // Shutdown button
  const shutdownBtn = document.getElementById('shutdownBtn');
  if (shutdownBtn) {
    shutdownBtn.addEventListener('click', async function() {
      if (!confirm('Shutdown the web application? This will stop the Flask server.')) {
        return;
      }
      try {
        const res = await fetch('/api/shutdown', { method: 'POST' });
        const data = await res.json();
        console.log('Shutdown response:', data);
        alert('Server shutting down...');
      } catch (e) {
        console.error('Shutdown error:', e);
      }
    });
  }

  // Add model button
  const addModelBtn = document.getElementById('addModelBtn');
  if (addModelBtn) {
    addModelBtn.addEventListener('click', openAddModelModal);
  }

  // Add model modal close buttons
  const addModelModalClose = document.getElementById('add-model-modal-close');
  const addModelModalCancel = document.getElementById('add-model-modal-cancel');
  if (addModelModalClose) {
    addModelModalClose.addEventListener('click', () => ModalManager.close('add-model-modal'));
  }
  if (addModelModalCancel) {
    addModelModalCancel.addEventListener('click', () => ModalManager.close('add-model-modal'));
  }

  // Panel close button
  const panelCloseBtn = document.getElementById('panel-close');
  if (panelCloseBtn) {
    panelCloseBtn.addEventListener('click', closePanel);
  }
}

// ──────────────────────────────────────────────────────────────
// Hugging Face Modal
// ──────────────────────────────────────────────────────────────
function initHfModal() {
  let currentRepoSearchModel = null;
  const hfModal = document.getElementById('hf-repo-modal');
  const hfModalCancel = document.getElementById('hf-modal-cancel');

  // Register cleanup to reset state when modal closes
  ModalManager.register('hf-repo-modal', () => {
    currentRepoSearchModel = null;
  });

  // Cancel button uses ModalManager
  if (hfModalCancel) {
    hfModalCancel.addEventListener('click', () => {
      ModalManager.close('hf-repo-modal');
    });
  }

  // Close modal on outside click is handled by ModalManager

  // Attach click handlers to "Find on Hugging Face" buttons (event delegation)
  document.addEventListener('click', function(e) {
    if (e.target && e.target.id && e.target.id.startsWith('hf-find-btn-')) {
      const modelName = e.target.getAttribute('data-model');
      if (!modelName) return;
      const safeId = modelName.replace(/[^a-zA-Z0-9]/g, '_');
      const statusEl = document.getElementById(`hf-search-status-${safeId}`);
      if (statusEl) statusEl.textContent = 'Searching Hugging Face...';

      fetch('/api/hf-repo-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelName })
      })
      .then(resp => resp.json())
      .then(data => {
        if (data.error) {
          throw new Error(data.error);
        }
        if (!data.results || data.results.length === 0) {
          if (statusEl) statusEl.textContent = 'No matching GGUF repository found on Hugging Face.';
          return;
        }
        if (statusEl) statusEl.textContent = '';
        // Auto-select best repo based on downloads and likes
        const best = selectBestRepo(data.results);
        if (statusEl) {
          statusEl.textContent = `Selected: ${best.repo} (↓${best.downloads.toLocaleString()} ♥${best.likes.toLocaleString()})`;
        }
        updateModelRepo(modelName, best.repo);
      })
      .catch(err => {
        if (statusEl) statusEl.textContent = 'Error: ' + err.message;
      });
    }
  });
}

// ──────────────────────────────────────────────────────────────
// Chat Modal
// ──────────────────────────────────────────────────────────────
function initChatModal() {
  const chatModal = document.getElementById('chat-modal');
  const chatCloseBtn = document.getElementById('chat-modal-close');

   if (chatCloseBtn) {
     chatCloseBtn.addEventListener('click', () => ModalManager.close('chat-modal'));
   }

   // Register chat modal
   ModalManager.register('chat-modal', () => {
     // Cleanup handler for when modal closes
   });

   // Performance Graph Modal - close button listener (at init, like chat-modal)
   const perfCloseBtn = document.getElementById('performance-graph-modal-close');
   if (perfCloseBtn) {
     perfCloseBtn.addEventListener('click', () => ModalManager.close('performance-graph-modal'));
   }

   // Register performance graph modal (cleanup only)
   ModalManager.register('performance-graph-modal', () => {
     if (typeof cleanupPerformanceGraph === 'function') {
       cleanupPerformanceGraph();
     }
   });

  // Clear chat button handler (event delegation for dynamic button)
  if (chatModal) {
    chatModal.addEventListener('click', function(e) {
      if (e.target && e.target.id === 'chat-modal-clear') {
        const modelName = chatModal.getAttribute('data-model-name');
        if (modelName) {
          if (state.chatHistory[modelName]) {
            state.chatHistory[modelName] = [];
          }
          const safeId = modelName.replace(/[^a-zA-Z0-9]/g, '_');
          const messagesDiv = document.getElementById(`chat-messages-${safeId}`);
          if (messagesDiv) {
            messagesDiv.innerHTML = '';
          }
          const input = document.getElementById(`chat-input-${safeId}`);
          if (input) {
            input.value = '';
          }
          // Reset performance metrics to placeholder
          const ppEl = document.getElementById(`chat-pp-${safeId}`);
          const tgEl = document.getElementById(`chat-tg-${safeId}`);
          const pgEl = document.getElementById(`chat-pg-${safeId}`);
          if (ppEl) ppEl.textContent = '-';
          if (tgEl) tgEl.textContent = '-';
          if (pgEl) pgEl.textContent = '-';
          localStorage.removeItem('chat_input_' + modelName);
          localStorage.removeItem('chat_history_' + modelName);
        }
      }
    });
  }

  // Global function to open chat modal (called by tile button)
  function openChatModal(modelName) {
    // Store model name on modal for later use
    chatModal.setAttribute('data-model-name', modelName);

    // Render chat UI in modal
    renderChatInModal(modelName);

    // Open modal using manager
    ModalManager.open('chat-modal');
  };
}

// ──────────────────────────────────────────────────────────────
// Kilo Code Config Modal
// ──────────────────────────────────────────────────────────────
function initKiloConfigModal() {
  const closeBtn = document.getElementById('kilo-config-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      ModalManager.close('kilo-config-modal');
    });
  }

  // Click outside is handled by ModalManager when modal is opened via ModalManager.open

  const copyBtn = document.getElementById('kilo-config-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const contentEl = document.getElementById('kilo-config-content');
      const content = contentEl ? contentEl.textContent : '';
      if (!content) return;
      try {
        await navigator.clipboard.writeText(content);
        const originalText = copyBtn.textContent;
        copyBtn.textContent = 'Copied!';
        copyBtn.style.background = 'var(--green)';
        setTimeout(() => {
          copyBtn.textContent = originalText;
          copyBtn.style.background = '';
        }, 1500);
      } catch (err) {
        // Fallback for older browsers
        try {
          const textArea = document.createElement('textarea');
          textArea.value = content;
          textArea.style.position = 'fixed';
          document.body.appendChild(textArea);
          textArea.select();
          const successful = document.execCommand('copy');
          if (successful) {
            const originalText = copyBtn.textContent;
            copyBtn.textContent = 'Copied!';
            setTimeout(() => {
              copyBtn.textContent = originalText;
            }, 1500);
          } else {
            throw new Error('Copy command failed');
          }
        } catch (e) {
          alert('Failed to copy to clipboard. Please copy manually.');
        }
        if (textArea && textArea.parentNode) {
          document.body.removeChild(textArea);
        }
      }
    });
  }
}

// ──────────────────────────────────────────────────────────────
// Global Configuration Modal
// ──────────────────────────────────────────────────────────────
function openGlobalConfigModal() {
  ModalManager.open('global-config-modal');
}

function initGlobalConfigModal() {
  const closeBtn = document.getElementById('global-config-modal-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => ModalManager.close('global-config-modal'));
  }

  const globalConfigBtn = document.getElementById('globalConfigBtn');
  if (globalConfigBtn) {
    globalConfigBtn.addEventListener('click', openGlobalConfigModal);
  }

  // Tab switching logic with proper styling
  const tabButtons = document.querySelectorAll('.global-config-tab');
  const tabContents = document.querySelectorAll('.global-config-tab-content');
  
  function activateTab(tabId) {
    tabButtons.forEach(b => {
      b.classList.remove('active');
      b.style.background = 'var(--surface)';
      b.style.color = 'var(--text)';
      b.style.border = '1px solid var(--border)';
    });
    tabContents.forEach(c => c.style.display = 'none');
    
    const activeBtn = document.querySelector('.global-config-tab[data-tab="' + tabId + '"]');
    if (activeBtn) {
      activeBtn.classList.add('active');
      activeBtn.style.background = 'var(--blue)';
      activeBtn.style.color = '#fff';
      activeBtn.style.border = 'none';
    }
    const content = document.getElementById('global-config-' + tabId);
    if (content) content.style.display = 'block';
  }
  
  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.dataset.tab;
      activateTab(tabId);
      loadTabContent(tabId);
    });
  });

  // Load content for a specific tab
  async function loadTabContent(tabId) {
    if (tabId === 'platform-backend') {
      await loadPlatformBackendTab();
    } else if (tabId === 'metrics-export') {
      await loadMetricsExportTab();
    } else if (tabId === 'mnemonic-default') {
      await loadMnemonicDefaultTab();
    }
  }

  // Platform/Backend tab
  async function loadPlatformBackendTab() {
    // Load current versions
    try {
      const resp = await fetch('/api/current-versions');
      const data = await resp.json();
      if (data.llama?.tag) {
        const el = document.getElementById('platform-backend-version-llama-tag');
        if (el) el.textContent = data.llama.tag;
      }
      if (data.llama?.commit) {
        const el = document.getElementById('platform-backend-version-llama-commit');
        if (el) el.textContent = ' (' + data.llama.commit.substring(0, 8) + ')';
      }
      if (data.mnemonic?.version) {
        const el = document.getElementById('platform-backend-version-mnemonic-ver');
        if (el) el.textContent = data.mnemonic.version;
      }
      if (data.mnemonic?.commit) {
        const el = document.getElementById('platform-backend-version-mnemonic-commit');
        if (el) el.textContent = ' (' + data.mnemonic.commit.substring(0, 8) + ')';
      }
    } catch (e) {
      console.error('Failed to load versions:', e);
    }

    // Load platform/backend config and populate global defaults
    try {
      const resp = await fetch('/api/platform-backend-config');
      const config = await resp.json();
      
      // Populate global default dropdown
      const globalDefaultSelect = document.getElementById('platform-backend-global-default-options');
      if (globalDefaultSelect) {
        const globalDefault = config.global_default || 'auto';
        const combinations = [
          'auto', 'linux:vulkan', 'linux:sycl', 'linux:openvino', 'linux:cuda', 'linux:rocm',
          'windows:vulkan', 'windows:sycl', 'windows:openvino', 'windows:cuda', 'windows:directml'
        ];
        globalDefaultSelect.innerHTML = combinations.map(c => 
          '<label style="display: flex; align-items: center; gap: 0.25rem; cursor: pointer;">' +
          '<input type="radio" name="global_default" value="' + c + '" ' + (c === globalDefault ? 'checked' : '') + '>' +
          '<span>' + c + '</span>' +
          '</label>'
        ).join('');
      }

      // Populate individual platform/backend fields
      const fieldsContainer = document.getElementById('platform-backend-config-fields');
      if (fieldsContainer) {
        const platforms = ['linux', 'windows'];
        const backends = ['vulkan', 'sycl', 'openvino', 'cuda', 'rocm', 'directml'];
        let html = '<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(250px, 1fr)); gap: 0.75rem;">';
        for (const platform of platforms) {
          for (const backend of backends) {
            const displayKey = platform + ':' + backend;
            const configKey = platform + '-' + backend; // API uses hyphens
            // Skip invalid combinations (cuda/rocm/directml only on linux/windows respectively)
            if ((backend === 'cuda' || backend === 'rocm') && platform === 'windows') continue;
            if (backend === 'directml' && platform === 'linux') continue;
            
            const value = config[configKey] || '';
            const escapedValue = he(value);
            html += '<div style="padding: 0.5rem; border: 1px solid var(--surface2); border-radius: 4px; background: var(--surface);">' +
              '<label style="display: block; font-weight: 600; margin-bottom: 0.25rem; color: var(--text);">' + displayKey + '</label>' +
              '<input type="text" name="pb-' + displayKey + '" value="' + escapedValue + '" placeholder="directory path" ' +
              'style="width: 100%; padding: 0.4rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);">' +
              '</div>';
          }
        }
        html += '</div>';
        fieldsContainer.innerHTML = html;
      }
    } catch (e) {
      console.error('Failed to load platform/backend config:', e);
    }
  }

  // Metrics Export tab
  async function loadMetricsExportTab() {
    try {
      const resp = await fetch('/api/export-config');
      const config = await resp.json();
      const enabledEl = document.getElementById('export-config-enabled');
      const intervalEl = document.getElementById('export-config-interval');
      const modelsEl = document.getElementById('export-config-models');
      const retentionEl = document.getElementById('export-config-retention');
      if (enabledEl) enabledEl.checked = config.enabled || false;
      if (intervalEl) intervalEl.value = config.interval_seconds || 60;
      if (modelsEl) modelsEl.value = (config.models || []).join(', ');
      if (retentionEl) retentionEl.value = config.retention_days !== undefined ? config.retention_days : 7;
    } catch (e) {
      console.error('Failed to load export config:', e);
    }
  }

  // Mnemonic Default tab
  async function loadMnemonicDefaultTab() {
    try {
      const resp = await fetch('/api/mnemonic-default-config-override');
      const config = await resp.json();
      // The tab content area should have a textarea or pre element for the JSON
      const container = document.getElementById('global-config-mnemonic-default');
      if (container) {
        // Check if we already have a form, if not create one
        if (!container.querySelector('#mnemonic-config-form')) {
          const jsonText = he(JSON.stringify(config, null, 2));
          container.innerHTML = 
            '<form id="mnemonic-config-form" style="display: flex; flex-direction: column; gap: 1rem;">' +
            '<textarea id="mnemonic-config-json" style="flex: 1; min-height: 300px; padding: 0.75rem; ' +
            'border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text); ' +
            'font-family: monospace; font-size: 0.85rem; resize: vertical;">' + 
            jsonText + 
            '</textarea>' +
            '<div style="display: flex; gap: 0.5rem; justify-content: flex-end;">' +
            '<button type="button" id="mnemonic-config-refresh" style="padding: 0.5rem 1rem; border: 1px solid var(--border); background: var(--bg-primary); color: var(--fg-primary); border-radius: 4px; cursor: pointer;">Refresh</button>' +
            '<button type="submit" id="mnemonic-config-save" style="padding: 0.5rem 1rem; background: var(--blue); color: #fff; border: none; border-radius: 4px; cursor: pointer;">Save changes</button>' +
            '</div>' +
            '<div id="mnemonic-config-status" style="font-size: 0.85rem; min-height: 1.2rem;"></div>' +
            '</form>';
        } else {
          const textarea = container.querySelector('#mnemonic-config-json');
          if (textarea) textarea.value = JSON.stringify(config, null, 2);
        }
      }
    } catch (e) {
      console.error('Failed to load mnemonic default config:', e);
    }
  }

  // Form submit handlers
  // Platform/Backend config form
  const pbForm = document.getElementById('platform-backend-config-form');
  if (pbForm) {
    pbForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const statusEl = document.getElementById('platform-backend-config-status');
      const submitBtn = document.getElementById('platform-backend-config-save');
      const originalText = submitBtn?.textContent;
      
      const formData = new FormData(pbForm);
      const data = {};
      
      // Global default
      const globalDefault = formData.get('global_default');
      if (globalDefault) data.global_default = globalDefault;
      
      // Individual fields - convert colon to hyphen for API
      for (const [key, value] of formData.entries()) {
        if (key.startsWith('pb-')) {
          data[key.substring(3).replace(':', '-')] = value;
        }
      }
      
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving...'; }
      try {
        const resp = await fetch('/api/platform-backend-config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        });
        const result = await resp.json();
        if (result.error) {
          if (statusEl) { statusEl.textContent = 'Error: ' + result.error; statusEl.style.color = 'var(--red)'; }
        } else {
          if (statusEl) { statusEl.textContent = 'Saved successfully'; statusEl.style.color = 'var(--green)'; }
          setTimeout(() => { if (statusEl) statusEl.textContent = ''; }, 3000);
        }
      } catch (e) {
        if (statusEl) { statusEl.textContent = 'Error: ' + e; statusEl.style.color = 'var(--red)'; }
      } finally {
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = originalText; }
      }
    });
  }

  // Platform/Backend refresh button
  const pbRefresh = document.getElementById('platform-backend-config-refresh');
  if (pbRefresh) {
    pbRefresh.addEventListener('click', loadPlatformBackendTab);
  }

  // Metrics Export form
  const exportForm = document.getElementById('export-config-form');
  if (exportForm) {
    exportForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const statusEl = document.getElementById('export-config-status');
      const submitBtn = document.getElementById('export-config-save');
      const originalText = submitBtn?.textContent;
      
      const enabled = document.getElementById('export-config-enabled')?.checked || false;
      const interval = parseInt(document.getElementById('export-config-interval')?.value || '60', 10);
      const modelsStr = document.getElementById('export-config-models')?.value || '';
      const models = modelsStr.split(',').map(s => s.trim()).filter(s => s);
      const retention = parseInt(document.getElementById('export-config-retention')?.value || '7', 10);
      
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving...'; }
      try {
        const resp = await fetch('/api/export-config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled, interval_seconds: interval, models, retention_days: retention })
        });
        const result = await resp.json();
        if (result.error) {
          if (statusEl) { statusEl.textContent = 'Error: ' + result.error; statusEl.style.color = 'var(--red)'; }
        } else {
          if (statusEl) { statusEl.textContent = 'Saved successfully'; statusEl.style.color = 'var(--green)'; }
          setTimeout(() => { if (statusEl) statusEl.textContent = ''; }, 3000);
        }
      } catch (e) {
        if (statusEl) { statusEl.textContent = 'Error: ' + e; statusEl.style.color = 'var(--red)'; }
      } finally {
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = originalText; }
      }
    });
  }

  // Export refresh button
  const exportRefresh = document.getElementById('export-config-refresh');
  if (exportRefresh) {
    exportRefresh.addEventListener('click', loadMetricsExportTab);
  }

  // Mnemonic Default form (event delegation since form is created dynamically)
  const mnemonicContainer = document.getElementById('global-config-mnemonic-default');
  if (mnemonicContainer) {
    mnemonicContainer.addEventListener('submit', async (e) => {
      if (e.target.id !== 'mnemonic-config-form') return;
      e.preventDefault();
      const statusEl = document.getElementById('mnemonic-config-status');
      const submitBtn = document.getElementById('mnemonic-config-save');
      const originalText = submitBtn?.textContent;
      
      const textarea = document.getElementById('mnemonic-config-json');
      let config;
      try {
        config = JSON.parse(textarea?.value || '{}');
      } catch (parseErr) {
        if (statusEl) { statusEl.textContent = 'Invalid JSON: ' + parseErr.message; statusEl.style.color = 'var(--red)'; }
        return;
      }
      
      if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Saving...'; }
      try {
        const resp = await fetch('/api/mnemonic-default-config-override', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(config)
        });
        const result = await resp.json();
        if (result.error) {
          if (statusEl) { statusEl.textContent = 'Error: ' + result.error; statusEl.style.color = 'var(--red)'; }
        } else {
          if (statusEl) { statusEl.textContent = 'Saved successfully'; statusEl.style.color = 'var(--green)'; }
          setTimeout(() => { if (statusEl) statusEl.textContent = ''; }, 3000);
        }
      } catch (e) {
        if (statusEl) { statusEl.textContent = 'Error: ' + e; statusEl.style.color = 'var(--red)'; }
      } finally {
        if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = originalText; }
      }
    });
    
    // Mnemonic refresh button (event delegation)
    mnemonicContainer.addEventListener('click', async (e) => {
      if (e.target.id === 'mnemonic-config-refresh') {
        await loadMnemonicDefaultTab();
      }
    });
  }

  // llama.cpp Backend Updater
  const pbUpdateBtn = document.getElementById('platform-backend-update-btn');
  const pbUpdateStatus = document.getElementById('platform-backend-update-status');
  const pbUpdateProgressWrap = document.getElementById('platform-backend-update-progress-wrap');
  const pbUpdateProgressBar = document.getElementById('platform-backend-update-progress-bar');
  const pbUpdateTag = document.getElementById('platform-backend-update-tag');

  if (pbUpdateBtn) {
    pbUpdateBtn.addEventListener('click', async () => {
      if (pbUpdateStatus) { pbUpdateStatus.textContent = 'Checking for updates...'; pbUpdateStatus.style.color = 'var(--text2)'; }
      if (pbUpdateProgressWrap) pbUpdateProgressWrap.style.display = 'block';
      if (pbUpdateProgressBar) pbUpdateProgressBar.style.width = '10%';
      
      try {
        const resp = await fetch('/api/llama-update-backends', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ release_tag: null })
        });
        const text = await resp.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          if (pbUpdateStatus) { 
            pbUpdateStatus.textContent = 'Error: Server returned HTML (status ' + resp.status + ')'; 
            pbUpdateStatus.style.color = 'var(--red)'; 
          }
          console.error('Non-JSON response:', text.substring(0, 500));
          return;
        }
        if (resp.ok) {
          if (pbUpdateStatus) { pbUpdateStatus.textContent = 'Update started'; pbUpdateStatus.style.color = 'var(--green)'; }
          pollLlamaUpdateStatus();
        } else {
          if (pbUpdateStatus) { pbUpdateStatus.textContent = 'Error: ' + (data.error || 'Update failed'); pbUpdateStatus.style.color = 'var(--red)'; }
        }
      } catch (e) {
        if (pbUpdateStatus) { pbUpdateStatus.textContent = 'Error: ' + e; pbUpdateStatus.style.color = 'var(--red)'; }
      } finally {
        // Don't hide progress wrap yet - wait for polling to complete
      }
    });
  }

  // Poll llama.cpp backend update status
  function pollLlamaUpdateStatus() {
    const checkStatus = async () => {
      try {
        const resp = await fetch('/api/llama-update-status');
        const statusData = await resp.json();
        
        if (pbUpdateProgressBar) pbUpdateProgressBar.style.width = (statusData.progress || 0) + '%';
        if (statusData.message && pbUpdateStatus) {
          pbUpdateStatus.textContent = statusData.message;
        }
        
        if (statusData.running) {
          setTimeout(checkStatus, 2000);
        } else {
          if (pbUpdateProgressWrap) pbUpdateProgressWrap.style.display = 'none';
          if (statusData.result?.success) {
            if (pbUpdateStatus) { 
              pbUpdateStatus.textContent = 'Backend update completed!'; 
              pbUpdateStatus.style.color = 'var(--green)'; 
            }
            if (pbUpdateTag && statusData.result?.tag) {
              pbUpdateTag.textContent = 'Updated to: ' + statusData.result.tag;
            }
          } else {
            if (pbUpdateStatus) { 
              pbUpdateStatus.textContent = 'Update failed: ' + (statusData.result?.errors?.[0] || 'Unknown error'); 
              pbUpdateStatus.style.color = 'var(--red)'; 
            }
          }
        }
      } catch (e) {
        if (pbUpdateStatus) { pbUpdateStatus.textContent = 'Error polling status: ' + e; pbUpdateStatus.style.color = 'var(--red)'; }
      }
    };
    checkStatus();
  }

  // Mnemonic Proxy Version Check
  const mpCheckBtn = document.getElementById('mnemonic-proxy-check-btn');
  const mpUpdateStatus = document.getElementById('mnemonic-proxy-update-status');
  const mpUpdateProgressWrap = document.getElementById('mnemonic-proxy-update-progress-wrap');
  const mpUpdateProgressBar = document.getElementById('mnemonic-proxy-update-progress-bar');
  const mpUpdateTag = document.getElementById('mnemonic-proxy-update-tag');

  if (mpCheckBtn) {
    mpCheckBtn.addEventListener('click', async () => {
      if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Checking latest version...'; mpUpdateStatus.style.color = 'var(--text2)'; }
      if (mpUpdateProgressWrap) mpUpdateProgressWrap.style.display = 'block';
      if (mpUpdateProgressBar) mpUpdateProgressBar.style.width = '50%';
      
      try {
        const resp = await fetch('/api/mnemonic-latest-release');
        const text = await resp.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          if (mpUpdateStatus) { 
            mpUpdateStatus.textContent = 'Error: Server returned HTML (status ' + resp.status + ')'; 
            mpUpdateStatus.style.color = 'var(--red)'; 
          }
          console.error('Non-JSON response:', text.substring(0, 500));
          return;
        }
        if (data.tag) {
          if (mpUpdateTag) mpUpdateTag.textContent = 'Latest: ' + data.tag;
          const currentEl = document.getElementById('platform-backend-version-mnemonic-ver');
          if (currentEl && currentEl.textContent && currentEl.textContent !== '—') {
            if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Current: ' + currentEl.textContent; mpUpdateStatus.style.color = 'var(--text2)'; }
          } else {
            if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Latest version fetched'; mpUpdateStatus.style.color = 'var(--green)'; }
          }
        } else if (data.error) {
          if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Error: ' + data.error; mpUpdateStatus.style.color = 'var(--red)'; }
        } else {
          if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Failed to check version'; mpUpdateStatus.style.color = 'var(--red)'; }
        }
      } catch (e) {
        if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Error: ' + e; mpUpdateStatus.style.color = 'var(--red)'; }
      } finally {
        if (mpUpdateProgressWrap) mpUpdateProgressWrap.style.display = 'none';
      }
    });
  }

  // Mnemonic Proxy Update
  const mpUpdateBtn = document.getElementById('mnemonic-proxy-update-btn');
  if (mpUpdateBtn) {
    mpUpdateBtn.addEventListener('click', async () => {
      if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Starting update...'; mpUpdateStatus.style.color = 'var(--text2)'; }
      if (mpUpdateProgressWrap) mpUpdateProgressWrap.style.display = 'block';
      if (mpUpdateProgressBar) mpUpdateProgressBar.style.width = '10%';
      
      try {
        const resp = await fetch('/api/mnemonic-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ release_tag: null })
        });
        const text = await resp.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          // Response is not JSON - likely HTML error page
          if (mpUpdateStatus) { 
            mpUpdateStatus.textContent = 'Error: Server returned HTML (status ' + resp.status + '). Check if endpoint exists.'; 
            mpUpdateStatus.style.color = 'var(--red)'; 
          }
          console.error('Non-JSON response:', text.substring(0, 500));
          return;
        }
        if (resp.ok) {
          if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Update started'; mpUpdateStatus.style.color = 'var(--green)'; }
          // Poll for update completion
          pollMnemonicUpdateStatus();
        } else {
          if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Error: ' + (data.error || 'Update failed'); mpUpdateStatus.style.color = 'var(--red)'; }
        }
      } catch (e) {
        if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Error: ' + e; mpUpdateStatus.style.color = 'var(--red)'; }
      } finally {
        // Don't hide progress wrap yet - wait for polling to complete
      }
    });
  }

  // Poll mnemonic update status
  function pollMnemonicUpdateStatus() {
    const checkStatus = async () => {
      try {
        const resp = await fetch('/api/mnemonic-update-status');
        const statusData = await resp.json();
        
        if (mpUpdateProgressBar) mpUpdateProgressBar.style.width = (statusData.progress || 0) + '%';
        if (statusData.message && mpUpdateStatus) {
          mpUpdateStatus.textContent = statusData.message;
        }
        
        if (statusData.running) {
          // Still running, check again in 2 seconds
          setTimeout(checkStatus, 2000);
        } else {
          // Update completed
          if (mpUpdateProgressWrap) mpUpdateProgressWrap.style.display = 'none';
          if (statusData.result?.success) {
            if (mpUpdateStatus) { 
              mpUpdateStatus.textContent = 'Update completed successfully!'; 
              mpUpdateStatus.style.color = 'var(--green)'; 
            }
            // Fetch latest version to show new version
            try {
              const verResp = await fetch('/api/mnemonic-latest-release');
              const verData = await verResp.json();
              if (verData.tag && mpUpdateTag) {
                mpUpdateTag.textContent = 'Updated to: ' + verData.tag;
              }
            } catch {}
          } else {
            if (mpUpdateStatus) { 
              mpUpdateStatus.textContent = 'Update failed: ' + (statusData.result?.errors?.[0] || 'Unknown error'); 
              mpUpdateStatus.style.color = 'var(--red)'; 
            }
          }
        }
      } catch (e) {
        if (mpUpdateStatus) { mpUpdateStatus.textContent = 'Error polling status: ' + e; mpUpdateStatus.style.color = 'var(--red)'; }
      }
    };
    checkStatus();
  }

  // Load initial tab content (Metrics Export is default active)
  loadTabContent('metrics-export');

  ModalManager.register('global-config-modal', () => {
    // Cleanup handler for when modal closes
  });
}

window.openGlobalConfigModal = openGlobalConfigModal;

// ──────────────────────────────────────────────────────────────
// Agent Config Modal (with dropdown for multiple agents)
// ──────────────────────────────────────────────────────────────
function openAgentConfigModal(modelDataOrName, modelName) {
  const modal = document.getElementById('agent-config-modal');
  const contentEl = document.getElementById('agent-config-content');
  const statusEl = document.getElementById('agent-config-status');
  const reminderEl = document.getElementById('agent-config-reminder');
  const modelIdEl = document.getElementById('agent-model-id');
  const proxyUrlEl = document.getElementById('agent-proxy-url');
  const selectEl = document.getElementById('agent-select');
  const copyBtn = document.getElementById('agent-config-copy');
  
  if (!modal || !contentEl || !statusEl || !reminderEl || !modelIdEl || !proxyUrlEl || !selectEl) {
    console.error('Agent config modal elements not found');
    return;
  }
  
  // Handle both calling conventions:
  // 1. openAgentConfigModal(modelName) - called from tile button with just model name
  // 2. openAgentConfigModal(modelData, modelName) - called from properties panel with full data
  let modelData;
  let resolvedModelName;
  
  if (typeof modelDataOrName === 'string') {
    // Called with just model name - look up data from state
    resolvedModelName = modelDataOrName;
    modelData = state.currentModelRows?.find(r => r.model === resolvedModelName);
    if (!modelData) {
      console.warn('Model data not found for:', resolvedModelName);
      modelData = { port: 8080 };
    }
  } else {
    // Called with modelData and modelName
    modelData = modelDataOrName;
    resolvedModelName = modelName;
  }
  
  // Reset modal state
  contentEl.textContent = '';
  statusEl.textContent = '';
  reminderEl.style.display = 'none';
  reminderEl.textContent = '';
  
  // Set model ID (read-only)
  modelIdEl.value = resolvedModelName;
  
  // Set proxy URL from model's mnemonic proxy port (if enabled) or llama.cpp port (if not)
  const mnemonicProxyEnabled = modelData.mnemonic_proxy?.enabled || false;
  const proxyPort = mnemonicProxyEnabled
    ? (modelData.mnemonic_proxy?.port || 8096)
    : (modelData.port || 8080);
  const host = state.HOST || 'localhost';
  proxyUrlEl.value = `http://${host}:${proxyPort}`;
  
  // Update label to indicate source
  const proxyUrlLabel = document.querySelector('label[for="agent-proxy-url"]');
  if (proxyUrlLabel) {
    proxyUrlLabel.textContent = mnemonicProxyEnabled
      ? 'Mnemonic Proxy URL (auto-filled from model\'s proxy port)'
      : 'llama.cpp Server URL (mnemonic proxy not enabled)';
  }
  
  // Populate agent dropdown
  if (typeof window.ProxyAgentConfig !== 'undefined' && window.ProxyAgentConfig.getSupportedAgents) {
    const agents = window.ProxyAgentConfig.getSupportedAgents();
    selectEl.innerHTML = '<option value="">-- Select an agent --</option>' +
      agents.map(a => `<option value="${a.type}">${a.name} (${a.description})</option>`).join('');
  }
  
  // Handle agent selection change
  function updateConfig() {
    const agentType = selectEl.value;
    if (!agentType) {
      contentEl.textContent = '';
      reminderEl.style.display = 'none';
      return;
    }
    
    try {
      const proxyUrl = proxyUrlEl.value;
      const modelId = resolvedModelName;
      const context = modelData.ctx_size;
      const mmproj = modelData.mmproj;
      
      const result = window.ProxyAgentConfig.generateConfig(agentType, proxyUrl, modelId, context, mmproj);
      
      contentEl.textContent = result.config;
      
      // Show reminder
      reminderEl.textContent = result.reminder;
      reminderEl.style.display = 'block';
      
      statusEl.textContent = `Generated ${result.agentName} configuration`;
      statusEl.style.color = 'var(--green)';
    } catch (err) {
      console.error('Error generating agent config:', err);
      contentEl.textContent = 'Error generating configuration: ' + err.message;
      statusEl.textContent = 'Error: ' + err.message;
      statusEl.style.color = 'var(--red)';
      reminderEl.style.display = 'none';
    }
  }
  
  selectEl.onchange = updateConfig;
  
  // Copy button handler
  copyBtn.onclick = async () => {
    const content = contentEl.textContent;
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      const originalText = copyBtn.textContent;
      copyBtn.textContent = 'Copied!';
      copyBtn.style.background = 'var(--green)';
      setTimeout(() => {
        copyBtn.textContent = originalText;
        copyBtn.style.background = '';
      }, 1500);
    } catch (err) {
      // Fallback for older browsers
      try {
        const textArea = document.createElement('textarea');
        textArea.value = content;
        textArea.style.position = 'fixed';
        textArea.style.opacity = '0';
        document.body.appendChild(textArea);
        textArea.select();
        const successful = document.execCommand('copy');
        if (successful) {
          const originalText = copyBtn.textContent;
          copyBtn.textContent = 'Copied!';
          setTimeout(() => {
            copyBtn.textContent = originalText;
          }, 1500);
        } else {
          throw new Error('Copy command failed');
        }
      } catch (e) {
        alert('Failed to copy to clipboard. Please copy manually.');
      }
      if (textArea && textArea.parentNode) {
        document.body.removeChild(textArea);
      }
    }
  };
  
  ModalManager.open('agent-config-modal');
}

function initAgentConfigModal() {
  const closeBtn = document.getElementById('agent-config-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => ModalManager.close('agent-config-modal'));
  }

  ModalManager.register('agent-config-modal', () => {
    // Cleanup handler for when modal closes
  });
}

window.openAgentConfigModal = openAgentConfigModal;

// ──────────────────────────────────────────────────────────────
// Restore Chat Inputs
// ──────────────────────────────────────────────────────────────
function restoreChatInputs() {
  // This is handled in state.js via localStorage iteration
  // But we can also restore any draft inputs if needed
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith('chat_input_')) {
      // Draft inputs will be restored when chat modal opens
      // No action needed here
    }
  }
}
