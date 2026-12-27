/**
 * UI rendering - tiles and panels (ES6 module)
 */

import { he, safeId, jsEscape, portUrl, fmtGb, logHtml } from './core.js';
import { ModalManager } from './chat.js';
import { normalizeModelName, getSpecDraftModels } from './model-manager.js';
import { state } from './state.js';

/**
 * Tile display preferences.
 *
 * `sortOrder` controls the tile ordering:
 *   - "name"        alphabetical (default)
 *   - "speed"       Speed rating, highest first
 *   - "coding"      Coding rating, highest first
 *   - "speed-coding" Speed rating first, Coding rating as tie-breaker
 *
 * `hideAuxModels` hides tiles for auxiliary file types (speculative decoding,
 * multimodal projector, PLE ngram table) that are not primary models.
 *
 * Persisted in localStorage so the choice survives a page reload.
 */
const TILE_PREFS_KEY = "tile_prefs";
const HIDDEN_MODELS_CACHE_KEY = "hidden_models_cache";

// Single source of truth for sort orders - values and their labels
export const TILE_SORT_ORDERS = [
  { value: "name", label: "Alphabetical (A–Z)" },
  { value: "speed", label: "Speed rating (high → low)" },
  { value: "coding", label: "Coding rating (high → low)" },
  { value: "speed-coding", label: "Speed + Coding (high → low)" },
];

const TILE_SORT_VALUES = TILE_SORT_ORDERS.map((o) => o.value);

function loadTilePrefs() {
  const fallback = { sortOrder: "name", hideAuxModels: false, hideModel: false };
  try {
    const raw = localStorage.getItem(TILE_PREFS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return {
      sortOrder: TILE_SORT_VALUES.includes(parsed?.sortOrder)
        ? parsed.sortOrder
        : fallback.sortOrder,
      hideAuxModels: !!parsed?.hideAuxModels,
      hideModel: !!parsed?.hideModel,
    };
  } catch (e) {
    console.warn("Failed to load tile preferences:", e);
    return fallback;
  }
}

let tilePrefs = loadTilePrefs();

// Track active benchmark for Esc key cancellation
let activeBenchmarkCancelHandler = null;

/**
 * Set the active benchmark cancel handler for Esc key support.
 * @param {Function|null} handler - Function to call when Esc is pressed during benchmark
 */
function setActiveBenchmarkCancelHandler(handler) {
  activeBenchmarkCancelHandler = handler;
}

// Global Esc key handler for cancelling benchmarks
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && activeBenchmarkCancelHandler) {
    // Only trigger if a benchmark is running and not in an input field
    const activeElement = document.activeElement;
    const isInput = activeElement && (activeElement.tagName === "INPUT" || activeElement.tagName === "TEXTAREA" || activeElement.isContentEditable);
    if (!isInput) {
      e.preventDefault();
      activeBenchmarkCancelHandler();
    }
  }
});

/**
 * Format a number with locale formatting, then escape for HTML output.
 * Uses the global `he` from core.js for escaping.
 * @param {number|null|undefined} num - Number to format and escape
 * @returns {string} HTML-escaped formatted number, or 'N/A' for null/undefined
 */
function heNum(num) {
  if (num === null || num === undefined) return 'N/A';
  return he(Number(num).toLocaleString());
}

/**
 * Proxy health badge types and their display properties
 */
const PROXY_HEALTH_BADGES = {
  error: { label: 'Error', color: 'var(--red)', bg: 'var(--red)20', border: 'var(--red)', icon: '❌' },
  guard: { label: 'Guard Active', color: 'var(--orange)', bg: 'var(--orange)20', border: 'var(--orange)', icon: '🛡️' },
  low_reuse: { label: 'Low Reuse', color: 'var(--orange)', bg: 'var(--orange)20', border: 'var(--orange)', icon: '🎭' },
  archive_ok: { label: 'Archive OK', color: 'var(--green)', bg: 'var(--green)20', border: 'var(--green)', icon: '💾' },
  idle: { label: 'Idle', color: 'var(--text2)', bg: 'var(--surface2)', border: 'var(--surface3)', icon: '⏸️' },
};

/**
 * Fetch recent journal events for a model from the archive API.
 * @param {string} model - Model name
 * @param {number} limit - Number of events to fetch (default: 50)
 * @returns {Promise<Array>} Array of journal events
 */
async function fetchProxyJournalEvents(model, limit = 50) {
  try {
    const resp = await fetch(`/api/proxy/archive/journal?model=${encodeURIComponent(model)}&limit=${limit}`);
    const data = await resp.json();
    
    // Handle wrapped response format {success: true, data: {...}}
    const payload = (data && data.success && data.data) ? data.data : data;
    
    if (payload.error) {
      console.warn(`Journal fetch error for ${model}:`, payload.error);
      return [];
    }
    
    // Transform events: API returns event_type, but code expects event
    const events = (payload.events || []).map(e => ({ ...e, event: e.event_type }));
    return events;
  } catch (e) {
    console.warn(`Failed to fetch journal for ${model}:`, e);
    return [];
  }
}

/**
 * Compute proxy health badge state from journal events.
 * Priority order: error > guard > low_reuse > archive_ok > idle
 * @param {Array} events - Journal events (most recent first or last)
 * @returns {Object} Badge state: { type, label, color, bg, border, icon }
 */
function computeProxyHealthBadge(events) {
  if (!events || events.length === 0) {
    return PROXY_HEALTH_BADGES.idle;
  }

  // Analyze last 50 events (most recent)
  const recentEvents = events.slice(-50);

  // 1. Check for errors (highest priority)
  // Note: client_disconnected is a normal event, not an error
  const hasError = recentEvents.some(e => 
    e.event === 'error' || 
    e.event === 'proxy_error'
  );
  if (hasError) {
    return PROXY_HEALTH_BADGES.error;
  }

  // 2. Check for guard/window_guard events
  const hasGuard = recentEvents.some(e => 
    e.event === 'guard' || 
    e.event === 'window_guard'
  );
  if (hasGuard) {
    return PROXY_HEALTH_BADGES.guard;
  }

  // 3. Check for low mask reuse (mask_reuse gap)
  const requestEvents = recentEvents.filter(e => 
    e.event === 'request' && e.virtual_tokens && e.prompt_tokens
  );
  if (requestEvents.length > 0) {
    const gaps = requestEvents.map(e => {
      const virtual = e.virtual_tokens || 0;
      const active = e.prompt_tokens || 0;
      return virtual > 0 ? ((virtual - active) / virtual) * 100 : 0;
    });
    const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (avgGap > 50) { // More than 50% gap = low reuse
      return PROXY_HEALTH_BADGES.low_reuse;
    }
  }

  // 4. Check for successful kv_archive
  const hasArchiveSuccess = recentEvents.some(e => 
    (e.event === 'kv_archive' || e.event === 'archive_save') && e.success !== false
  );
  if (hasArchiveSuccess) {
    return PROXY_HEALTH_BADGES.archive_ok;
  }

  // 5. Default to idle
  return PROXY_HEALTH_BADGES.idle;
}

/**
 * Render proxy health badge HTML for a model.
 * @param {Object} modelData - Model data row (with mnemonic_proxy info)
 * @param {Array} journalEvents - Optional pre-fetched journal events
 * @returns {string} HTML for the badge
 */
function renderProxyHealthBadge(modelData, journalEvents = null) {
  const proxy = modelData.mnemonic_proxy || {};
  if (!proxy.enabled) {
    return ''; // No badge if proxy not enabled
  }

  const badge = journalEvents ? computeProxyHealthBadge(journalEvents) : PROXY_HEALTH_BADGES.idle;
  
  return `
    <span class="proxy-health-badge" 
          style="display: inline-flex; align-items: center; gap: 0.25rem; 
                 padding: 0.15rem 0.5rem; border-radius: 4px; 
                 font-size: 0.65rem; font-weight: 600; text-transform: uppercase;
                 background: ${badge.bg}; border: 1px solid ${badge.border}; color: ${badge.color};
                 white-space: nowrap;"
          title="Proxy health: ${badge.label}${journalEvents ? ` (from ${journalEvents.length} events)` : ' (no events)'}">
      ${badge.icon} ${badge.label}
    </span>
  `;
}

/**
 * Fetch and update proxy health badge for a specific model tile.
 * @param {string} modelName - Model name
 * @param {HTMLElement} badgeContainer - Container element to update
 */
async function updateProxyHealthBadge(modelName, badgeContainer) {
  if (!badgeContainer) return;
  
  const events = await fetchProxyJournalEvents(modelName, 50);
  const badge = computeProxyHealthBadge(events);
  
  badgeContainer.innerHTML = `
    <span class="proxy-health-badge" 
          style="display: inline-flex; align-items: center; gap: 0.25rem; 
                 padding: 0.15rem 0.5rem; border-radius: 4px; 
                 font-size: 0.65rem; font-weight: 600; text-transform: uppercase;
                 background: ${badge.bg}; border: 1px solid ${badge.border}; color: ${badge.color};
                 white-space: nowrap;"
          title="Proxy health: ${badge.label} (from ${events.length} events)">
      ${badge.icon} ${badge.label}
    </span>
  `;
}

// Store active badge update intervals for cleanup
const proxyBadgeIntervals = new Map();

/**
 * Start auto-refresh for proxy health badges on all visible tiles.
 * Runs every 5 seconds.
 */
function startProxyBadgeAutoRefresh() {
  // Clear any existing intervals
  stopProxyBadgeAutoRefresh();
  
  const interval = setInterval(async () => {
    const tiles = document.querySelectorAll('.tile[data-model]');
    for (const tile of tiles) {
      const modelName = tile.dataset.model;
      if (!modelName) continue;
      
      // Only fetch journal for models where proxy is actually RUNNING (chip has class "ok")
      const proxyChip = tile.querySelector('.proxy-status .chip');
      if (!proxyChip || !proxyChip.classList.contains('ok')) {
        continue; // Proxy is not running, skip journal fetch
      }
      
      const badgeContainer = tile.querySelector('.proxy-health-badge-container');
      if (badgeContainer) {
        await updateProxyHealthBadge(modelName, badgeContainer);
      }
    }
  }, 5000);
  
  proxyBadgeIntervals.set('global', interval);
}

/**
 * Stop all proxy badge auto-refresh intervals.
 */
function stopProxyBadgeAutoRefresh() {
  for (const [key, interval] of proxyBadgeIntervals) {
    clearInterval(interval);
  }
  proxyBadgeIntervals.clear();
}

// Expose globally for use in model-manager.js
window.startProxyBadgeAutoRefresh = startProxyBadgeAutoRefresh;
window.stopProxyBadgeAutoRefresh = stopProxyBadgeAutoRefresh;
window.fetchProxyJournalEvents = fetchProxyJournalEvents;
window.computeProxyHealthBadge = computeProxyHealthBadge;
window.renderProxyHealthBadge = renderProxyHealthBadge;
window.updateProxyHealthBadge = updateProxyHealthBadge;

/**
 * Fetch and update proxy health badges for all visible tiles with enabled proxy.
 * Called after renderTiles completes.
 */
async function updateAllProxyHealthBadges() {
  const tiles = document.querySelectorAll('.tile[data-model]');
  for (const tile of tiles) {
    const modelName = tile.dataset.model;
    if (!modelName) continue;
    
    const proxy = tile.querySelector('.proxy-status');
    if (!proxy) continue; // No proxy enabled for this model
    
    // Only fetch journal for models where proxy is actually RUNNING (chip has class "ok")
    const proxyChip = tile.querySelector('.proxy-status .chip');
    if (!proxyChip || !proxyChip.classList.contains('ok')) {
      continue; // Proxy is not running, skip journal fetch
    }
    
    const badgeContainer = tile.querySelector('.proxy-health-badge-container');
    if (badgeContainer) {
      await updateProxyHealthBadge(modelName, badgeContainer);
    }
  }
  
  // Start auto-refresh if not already running
  startProxyBadgeAutoRefresh();
}

window.updateAllProxyHealthBadges = updateAllProxyHealthBadges;

// Context and YaRN values are persisted in token counts. Keep dropdown option
// values in the same unit so a saved value is not interpreted as kilobytes when
// the properties panel is rendered again.
const CONTEXT_SIZE_OPTIONS = [
  { value: 4096, text: "4 KB (4096)" },
  { value: 8192, text: "8 KB (8192)" },
  { value: 16384, text: "16 KB (16384)" },
  { value: 32768, text: "32 KB (32768)" },
  { value: 65536, text: "64 KB (65536)" },
  { value: 131072, text: "128 KB (131072)" },
  { value: 262144, text: "256 KB (262144)" },
];

const YARN_ORIG_CTX_OPTIONS = [
  { value: 0, text: "Auto (model default)" },
  ...CONTEXT_SIZE_OPTIONS,
];

// Older versions of the dropdown sent KB values to the API even though the
// persisted model metadata uses token counts. Treat those small legacy values
// as KB when loading so they can be corrected on the next save.
const LEGACY_CONTEXT_KB_VALUES = new Set([4, 8, 16, 32, 64, 128, 256]);

/**
 * Convert a persisted context value to tokens.
 * @param {*} storedValue - Value loaded from model metadata
 * @param {number} fallbackValue - Value to use when the stored value is invalid
 * @returns {number} Context size in tokens
 */
function normalizeContextTokenValue(storedValue, fallbackValue) {
  const numericValue = Number(storedValue);
  if (!Number.isFinite(numericValue) || numericValue < 0) {
    return fallbackValue;
  }
  if (LEGACY_CONTEXT_KB_VALUES.has(numericValue)) {
    return numericValue * 1024;
  }
  return numericValue;
}

/**
 * Build context dropdown options while preserving the currently stored value.
 * @param {*} storedValue - Value loaded from model metadata
 * @returns {Array<{value: number, text: string}>} Dropdown options
 */
function getContextSizeOptions(storedValue) {
  const tokenValue = normalizeContextTokenValue(storedValue, 4096);
  const options = [...CONTEXT_SIZE_OPTIONS];
  if (!options.some((option) => option.value === tokenValue)) {
    options.push({ value: tokenValue, text: `${tokenValue} tokens (custom)` });
  }
  return options;
}

/**
 * Build YaRN original-context dropdown options while preserving the stored value.
 * @param {*} storedValue - Value loaded from model metadata
 * @returns {Array<{value: number, text: string}>} Dropdown options
 */
function getYarnOrigCtxOptions(storedValue) {
  const tokenValue = normalizeContextTokenValue(storedValue, 0);
  const options = [...YARN_ORIG_CTX_OPTIONS];
  if (!options.some((option) => option.value === tokenValue)) {
    options.push({ value: tokenValue, text: `${tokenValue} tokens (custom)` });
  }
  return options;
}

/**
 * Select the option matching a persisted context value.
 * @param {Array<{value: number, text: string}>} options - Dropdown options
 * @param {*} storedValue - Value loaded from model metadata
 * @param {number} fallbackValue - Option value to use when no match exists
 * @returns {number} Selected option value
 */
function getSelectedContextOptionValue(options, storedValue, fallbackValue) {
  const tokenValue = normalizeContextTokenValue(storedValue, fallbackValue);
  return options.some((option) => option.value === tokenValue)
    ? tokenValue
    : fallbackValue;
}

// Last rows/map handed to renderTiles, so a sort or visibility change can
// re-render without another round trip to the server.
export let lastTileRows = [];
export let lastTileDlMap = {};

/**
 * Sort model rows for tile display.
 * @param {Array} rows - Rows to sort in place
 * @param {string} order - One of TILE_SORT_VALUES
 */
function sortModelRows(rows, order) {
  const ratingOf = (r, field) => {
    const v = Number(r[field]);
    return Number.isFinite(v) ? v : 0;
  };
  const byName = (a, b) => {
    const modelCompare = normalizeModelName(a.model).localeCompare(
      normalizeModelName(b.model),
    );
    if (modelCompare !== 0) return modelCompare;
    const aFilename =
      a.filename || (a.model_path ? a.model_path.split("/").pop() : a.model);
    const bFilename =
      b.filename || (b.model_path ? b.model_path.split("/").pop() : b.model);
    return aFilename.localeCompare(bFilename);
  };

  const comparators = {
    name: byName,
    speed: (a, b) => ratingOf(b, "rating_speed") - ratingOf(a, "rating_speed"),
    coding: (a, b) => ratingOf(b, "rating_coding") - ratingOf(a, "rating_coding"),
    "speed-coding": (a, b) =>
      ratingOf(b, "rating_speed") - ratingOf(a, "rating_speed") ||
      ratingOf(b, "rating_coding") - ratingOf(a, "rating_coding"),
  };

  const cmp = comparators[order];
  if (!cmp) {
    console.warn(`Unknown sort order "${order}", falling back to alphabetical`);
    rows.sort(byName);
    return;
  }
  rows.sort((a, b) => cmp(a, b) || byName(a, b));
}

/**
 * Determine whether a model's Start/Stop actions should be enabled.
 *
 * Shared by the tile grid and the properties panel so the two views cannot
 * disagree. They previously duplicated this rule and drifted apart: the panel
 * omitted the missing-file check on Start and treated "starting" as
 * not-stoppable, while the tile did the opposite.
 *
 * Speculative decoding models are managed by their parent model, so they must
 * not be started or stopped independently.
 *
 * @param {Object} r - Model data row from /api/status
 * @returns {{canStart: boolean, canStop: boolean}}
 */
export function modelActionState(r) {
  const running = r.status && r.status.startsWith("running");
  const starting = r.status === "starting";
  const spec = r.speculative_decoding_model || r.mmproj_model || r.ngram_table_model;
  return {
    canStart: !(running || starting || !r.file_exists || spec),
    canStop: !((!running && !starting) || spec),
  };
}

/**
 * Render all model tiles
 * @param {Array} rows - Model data rows from API
 * @param {Object} dlMap - Download status map
 * @param {string} query - Search query for filtering
 */
export function renderTiles(rows, dlMap, query) {
  const grid = document.getElementById("tile-grid");
  if (!grid) return;

  // Remember the inputs so tile preferences can be re-applied without refetching
  lastTileRows = rows;
  lastTileDlMap = dlMap;
  window.lastTileRows = rows;
  window.lastTileDlMap = dlMap;
  window.lastQuery = query;

  // Track which models have their "Hide Model" checkbox checked
  // This persists across renders and page reloads via localStorage
  if (!window.hiddenModelsCache) {
    try {
      const stored = localStorage.getItem(HIDDEN_MODELS_CACHE_KEY);
      window.hiddenModelsCache = stored ? new Set(JSON.parse(stored)) : new Set();
    } catch (e) {
      console.warn("Failed to load hidden models cache from localStorage:", e);
      window.hiddenModelsCache = new Set();
    }
  }
  const hiddenModels = window.hiddenModelsCache;
  // Update the hidden model count display
  updateHiddenModelCount();

  // Deduplicate: keep the first occurrence of each normalized model name
  const seen = new Set();
  const deduplicated = [];
  for (const r of rows) {
    const normalized = normalizeModelName(r.model);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      deduplicated.push(r);
    }
  }

  const filtered = deduplicated.filter((r) => {
    if (tilePrefs.hideAuxModels && (r.speculative_decoding_model || r.mmproj_model || r.ngram_table_model)) return false;
    const q = query.toLowerCase();
    const modelMatch = r.model.toLowerCase().includes(q) || String(r.port).includes(q);

    // If hideModel is enabled, filter out models marked as hidden
    const isHidden = hiddenModels.has(normalizeModelName(r.model));
    if (tilePrefs.hideModel && isHidden) return false;

    return modelMatch;
  });

  // Sort by the selected order (alphabetical by default)
  sortModelRows(filtered, tilePrefs.sortOrder);

  const html = filtered
    .map((r) => {
      // Set hideModel property based on hiddenModelsCache for checkbox state
      r.hideModel = hiddenModels.has(normalizeModelName(r.model));
      const running = r.status && r.status.startsWith("running");
      const starting = r.status === "starting";
      const isSpec = !!r.speculative_decoding_model;
      const isMmproj = !!r.mmproj_model;
      const isNgramTable = !!r.ngram_table_model;
      const { canStart, canStop } = modelActionState(r);
      const statusChip = running
        ? '<span class="chip ok">● running</span>'
        : starting
          ? '<span class="chip warn">● starting</span>'
          : r.file_exists
            ? '<span class="chip ok">● stopped</span>'
            : '<span class="chip bad">[x] missing</span>';

      // Mnemonic-proxy status
      const proxy = r.mnemonic_proxy || {};
      const proxyEnabled = proxy.enabled === true;
      const proxyRunning = proxy.running === true;
      const proxyPort = proxy.proxy_port || proxy.port || 8096;
      const proxyMcpEnabled = proxy.mcp_enabled === true;
      const proxyMcpPort = proxy.mcp_port || proxy.mcp?.port || 8133;
      const proxyMcpRunning = proxy.mcp?.running === true;
      const proxyDataDir = proxy.data_dir || '';

      // Define proxy variables with defaults (used in section2 template)
      const proxyStatusClass = proxyRunning ? "ok" : "warn";
      const proxyStatusText = proxyRunning ? "● proxy running" : "● proxy stopped";
      const proxyMcpStatus = proxyMcpEnabled ? ` MCP:${proxyMcpPort}${proxyMcpRunning ? " running" : " stopped"}` : "";
      const canStartProxy = running && !proxyRunning;
      const canStopProxy = running && proxyRunning;
      
      // Initial health badge (idle) - will be updated asynchronously
      const initialBadge = PROXY_HEALTH_BADGES.idle;
      const badgeHtml = `
        <span class="proxy-health-badge-container" style="display: inline-flex;">
          <span class="proxy-health-badge" 
                style="display: inline-flex; align-items: center; gap: 0.25rem; 
                       padding: 0.15rem 0.5rem; border-radius: 4px; 
                       font-size: 0.65rem; font-weight: 600; text-transform: uppercase;
                       background: ${initialBadge.bg}; border: 1px solid ${initialBadge.border}; color: ${initialBadge.color};
                       white-space: nowrap;"
                title="Proxy health: ${initialBadge.label} (loading...)">
            ${initialBadge.icon} ${initialBadge.label}
          </span>
        </span>
      `;

      const dl = dlMap[r.model] || {};
      const partial = r.partial_download || 0;

      // Check if there's an active download - use dl from API or stored progress state
      const apiProgress = dlMap[r.model];
      let dlProgress = apiProgress && apiProgress.status ? apiProgress : {};
      // Prefer client-side progress state for any active or recent download status
      if (
        state.downloadProgressState[r.model] &&
        ["downloading", "complete", "error"].includes(
          state.downloadProgressState[r.model].status,
        )
      ) {
        dlProgress = state.downloadProgressState[r.model];
      }

      // Use dlProgress (which includes client-side state) for button display
      let dlHtml = "";
      if (dlProgress.status === "downloading") {
        dlHtml =
          '<button class="download" disabled>⬇ ' +
          (dlProgress.progress || 0) +
          "%</button>";
      } else if (dlProgress.status === "complete") {
        // File is now downloaded, show Re-download button
        const force = r.file_exists ? "true" : "false";
        dlHtml =
          '<button class="download" onclick="downloadWithResume(\'' +
          jsEscape(r.model) +
          "', false, 0, " +
          force +
          ')">⬇ Re-download</button>';
      } else if (dlProgress.status === "error") {
        dlHtml =
          '<button class="download" onclick="retryDownload(\'' +
          jsEscape(r.model) +
          "', true)\">🔄 Retry</button>";
      } else if (partial > 0) {
        dlHtml =
          '<button class="download" onclick="resumeDownload(\'' +
          jsEscape(r.model) +
          "', " +
          partial +
          ')">[Start] Resume</button>';
      } else {
        const force = r.file_exists ? "true" : "false";
        dlHtml =
          '<button class="download" onclick="downloadWithResume(\'' +
          jsEscape(r.model) +
          "', false, 0, " +
          force +
          ')">⬇ ' +
          (r.file_exists ? "Re-download" : "Download") +
          "</button>";
      }

      const portCell = r.file_exists
        ? '<span class="port-cell">' +
          '<a class="actions btn-goto" style="padding:.3rem .7rem;border-radius:4px;font-size:.8rem;color:#fff;background:var(--blue);text-decoration:none" href="' +
          portUrl(r.port) +
          '" target="_blank">:' +
          r.port +
          "</a>" +
          '<button class="btn-edit-port" data-model="' +
          he(r.model) +
          '" onclick="event.stopPropagation(); editPortInline(this.dataset.model, ' +
          r.port +
          ')" title="Edit port">✏</button>' +
          "</span>"
        : '<span class="chip bad">-</span>';

      const showProgress = dlProgress.status === "downloading";

      const progressHtml = showProgress
        ? '<div id="progress-' +
          safeId(r.model) +
          '" class="download-progress" style="margin-top: .5rem; padding: .5rem; background: var(--surface2); border-radius: 4px;">' +
          '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: .25rem;">' +
          '<strong style="font-size: .85rem;">Download Progress</strong>' +
          '<span id="progress-text-' +
          safeId(r.model) +
          '" style="font-size: .75rem;">' +
          (dlProgress.progress || 0) +
          "%</span>" +
          "</div>" +
          '<div style="background: var(--surface); border-radius: 4px; height: 6px; overflow: hidden;">' +
          '<div id="progress-bar-' +
          safeId(r.model) +
          '" style="background: var(--btn-download); height: 100%; width: ' +
          (dlProgress.progress || 0) +
          '%; transition: width 0.2s;"></div>' +
          "</div>" +
          '<div id="progress-details-' +
          safeId(r.model) +
          '" style="font-size: .7rem; color: var(--text2); margin-top: .25rem;">' +
          (dlProgress.speed_mbps ? dlProgress.speed_mbps + " MB/s" : "") +
          "</div>" +
          "</div>"
        : "";

      // Build three-section tile layout:
      // Section 1: Model properties, status, action buttons
      // Section 2: Mnemonic Proxy / MCP properties, status, action buttons
      // Section 3: Ratings and Comments
      
      // Model action buttons (moved into section1) - wrapped in .actions for CSS styling
      const modelActionButtons = `
        <div class="actions tile-section-actions">
          ${dlHtml}
          <button class="run" onclick="act('${jsEscape(r.model)}', 'start')" ${canStart ? "" : "disabled"}>\u25B6 Start</button>
          <button class="stop" onclick="act('${jsEscape(r.model)}', 'stop')" ${canStop ? "" : "disabled"}>\u25A0 Stop</button>
          <button class="chat" onclick="window.open('http://127.0.0.1:${r.port}?model=' + encodeURIComponent('${jsEscape(r.model)}'), '_blank')" ${canStop ? "" : "disabled"} title="Chat with model">Chat</button>
          <button class="add" onclick="downloadModel('${jsEscape(r.model)}', true, '${jsEscape(r.repo || '')}')">\u2795 Add Variant</button>
          <button class="del" onclick="promptDeleteModel('${jsEscape(r.model)}')">\u274C Delete</button>
          <button class="agent-config" onclick="event.stopPropagation(); openAgentConfigModal('${jsEscape(r.model)}')" title="Generate agent config for this model">🤖 Config</button>
        </div>`;

      const section1 = `
        <div class="tile-section tile-section-model">
          <div class="tile-section-header">Model</div>
          <div class="tile-section-content">
            <b>${jsEscape(r.model)}</b>
            ${isSpec
              ? '<span class="chip spec" title="Speculative decoding model - used only as a draft model, not as a primary model">⚡ spec</span>'
              : ""}
            ${isMmproj
              ? '<span class="chip mmproj" title="Multimodal projector (mmproj) file - auxiliary file, not a primary model">🖼️ mmproj</span>'
              : ""}
            ${isNgramTable
              ? '<span class="chip ngram" title="Per-layer embedding / ngram table file - auxiliary file, not a primary model">🧮 ngram</span>'
              : ""}
            ${statusChip}
          </div>
          <div class="tile-section-content">
            <code title="${jsEscape(r.model_path)}">${jsEscape(r.model_path ? r.model_path.split("/").pop() : r.filename)}</code>
            <div>${fmtGb(r.file_size_gb)} · ${r.status || "-"}${r.pid ? " · pid " + r.pid : ""}</div>
            ${portCell}
          </div>
          ${modelActionButtons}
        </div>`;

      const section2 = proxyEnabled ? `
        <div class="tile-section tile-section-proxy">
          <div class="tile-section-header">Mnemonic Proxy</div>
          <div class="tile-section-content">
            <div class="proxy-status">
              <div class="proxy-status-row">
                <span class="chip ${proxyStatusClass}" title="Mnemonic-proxy on port ${proxyPort}${proxyMcpStatus}">${proxyStatusText} :${proxyPort}${proxyMcpStatus}</span>
                ${badgeHtml}
              </div>
              <div class="proxy-actions-row">
                <button class="actions-btn run" onclick="event.stopPropagation(); toggleProxy('${jsEscape(r.model)}', true)" title="Start mnemonic-proxy" ${canStartProxy ? "" : "disabled"}>▶ Start</button>
                <button class="actions-btn stop" onclick="event.stopPropagation(); toggleProxy('${jsEscape(r.model)}', false)" title="Stop mnemonic-proxy" ${canStopProxy ? "" : "disabled"}>■ Stop</button>
                <button class="actions-btn goto" onclick="event.stopPropagation(); showProxyMetrics('${jsEscape(r.model)}')" title="View proxy metrics">📊 Metrics</button>
                <button class="actions-btn goto" onclick="event.stopPropagation(); window.ArchiveBrowser?.open('${jsEscape(r.model)}')" title="Open Archive Browser">📚 Archive</button>
              </div>
            </div>
          </div>
        </div>` : '';

      const section3 = `
        <div class="tile-section tile-section-ratings">
          <div class="tile-section-header">Ratings</div>
          <div class="tile-section-content">
            <div class="rating-row speed">
              <span class="rating-label">Speed</span>
              <span class="rating-stars">
                <span class="star ${(r.rating_speed || 0) >= 1 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_speed || 0) >= 2 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_speed || 0) >= 3 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_speed || 0) >= 4 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_speed || 0) >= 5 ? 'filled' : ''}">★</span>
              </span>
            </div>
            <div class="rating-row coding">
              <span class="rating-label">Coding</span>
              <span class="rating-stars">
                <span class="star ${(r.rating_coding || 0) >= 1 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_coding || 0) >= 2 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_coding || 0) >= 3 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_coding || 0) >= 4 ? 'filled' : ''}">★</span>
                <span class="star ${(r.rating_coding || 0) >= 5 ? 'filled' : ''}">★</span>
              </span>
            </div>
          </div>
          ${r.comment ? `<div class="tile-comment">${he(r.comment)}</div>` : ""}
          <div class="hide-model-chip">
            <input type="checkbox" class="hide-model-input" ${r.hideModel ? "checked" : ""} data-model="${normalizeModelName(r.model)}">
            <label for="hide-model-${normalizeModelName(r.model)}">Hide Model</label>
          </div>
        </div>`;

      return (
        '<div class="tile ' +
        (running ? "running" : "") +
        (isSpec ? " spec-model" : "") +
        '" data-model="' +
        jsEscape(r.model) +
        '" onclick="selectModel(\'' +
        jsEscape(r.model) +
        '\')"' +
        (running && r.port ? 
          ' onmouseenter="showMetricsTooltip(this, \'' + jsEscape(r.model) + '\', ' + r.port + ')"' +
          ' onmouseleave="hideMetricsTooltip(this)"' : '') +
        '>' +
        section1 +
        section2 +
        section3 +
        "</div>"
      );
    })
    .join("");

  grid.innerHTML = html;

  // Bind context menu to proxy status chips for Archive Browser access
  bindProxyStatusContextMenus();

  // Fetch and update proxy health badges for all tiles with enabled proxy
  updateAllProxyHealthBadges();

  // Attach event listeners to newly created "Hide Model" checkboxes
  setupHideModelListeners();
}

/**
 * Bind context menu to proxy status chips for Archive Browser access
 */
function bindProxyStatusContextMenus() {
  document.querySelectorAll('.proxy-status .chip').forEach(chip => {
    // Remove any existing context menu handler
    chip.oncontextmenu = null;
    
    chip.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      
      // Find the model name from the tile
      const tile = chip.closest('.tile');
      if (!tile) return;
      const modelName = tile.dataset.model;
      if (!modelName) return;
      
      // Remove any existing context menu
      const existingMenu = document.getElementById('proxy-status-context-menu');
      if (existingMenu) existingMenu.remove();
      
      // Create context menu
      const menu = document.createElement('div');
      menu.id = 'proxy-status-context-menu';
      menu.style.cssText = `
        position: fixed;
        top: ${e.clientY}px;
        left: ${e.clientX}px;
        background: var(--surface);
        border: 1px solid var(--surface2);
        border-radius: 6px;
        box-shadow: 0 4px 12px rgba(0,0,0,0.3);
        z-index: 2000;
        min-width: 180px;
        padding: 0.25rem 0;
      `;
      
      const openArchiveItem = document.createElement('div');
      openArchiveItem.textContent = '📚 Open Archive Browser';
      openArchiveItem.style.cssText = `
        padding: 0.5rem 1rem;
        cursor: pointer;
        color: var(--text);
        font-size: 0.85rem;
      `;
      openArchiveItem.addEventListener('mouseenter', () => {
        openArchiveItem.style.background = 'var(--surface2)';
      });
      openArchiveItem.addEventListener('mouseleave', () => {
        openArchiveItem.style.background = 'transparent';
      });
      const closeMenu = (ev) => {
        if (!menu.contains(ev.target)) {
          menu.remove();
          document.removeEventListener('click', closeMenu);
        }
      };
      const closeMenuCleanup = () => {
        menu.remove();
        document.removeEventListener('click', closeMenu);
      };
      
      openArchiveItem.addEventListener('click', () => {
        closeMenuCleanup();
        if (window.ArchiveBrowser) {
          window.ArchiveBrowser.open(modelName);
        }
      });
      
      menu.appendChild(openArchiveItem);
      document.body.appendChild(menu);
      
      // Close menu on click outside (reuse closeMenu from above)
      setTimeout(() => document.addEventListener('click', closeMenu), 0);
    });
  });
}

/**
 * Persist the current tile preferences to localStorage
 */
function saveTilePrefs() {
  try {
    localStorage.setItem(TILE_PREFS_KEY, JSON.stringify(tilePrefs));
  } catch (e) {
    console.warn("Failed to save tile preferences:", e);
  }
}

/**
 * Re-render the tile grid using the cached rows.
 * Used when the sort order or the speculative-model visibility changes so
 * the change is reflected without another server round trip.
 */
function rerenderTiles() {
  const searchInput = document.getElementById("search");
  const query = searchInput ? searchInput.value.toLowerCase() : "";
  renderTiles(lastTileRows, lastTileDlMap, query);
}

/**
 * Apply a new tile preference and re-render.
 * @param {Object} changes - Partial preferences to merge in
 */
export function updateTilePrefs(changes) {
  tilePrefs = { ...tilePrefs, ...changes };
  saveTilePrefs();
  rerenderTiles();
}

/**
 * Render the properties panel for a model
 * @param {Object} data - Model data row
 * @param {string} modelName - Model name
 */
/**
 * Initialize browse button event handlers
 * @param {HTMLElement} container - Container element to search for browse buttons
 */
function initBrowseButtons(container) {
  container.querySelectorAll(".browse-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const field = btn.dataset.field;
      const browseType = btn.dataset.browseType;
      const input = container.querySelector(`.meta-input[data-field="${field}"]`);
      
      if (!input) return;
      
      try {
        let result;
        
        // Try Electron API first (for Electron apps) - returns full paths
        if (window.electronAPI && typeof window.electronAPI.selectDirectory === 'function') {
          if (browseType === "directory") {
            result = await window.electronAPI.selectDirectory();
          } else if (browseType === "file") {
            result = await window.electronAPI.selectFile({ filters: [{ name: "All Files", extensions: ["*"] }] });
          } else if (browseType === "model-file") {
            result = await window.electronAPI.selectFile({ filters: [{ name: "GGUF Files", extensions: ["gguf"] }] });
          }
          
          if (result && !result.canceled && result.filePaths && result.filePaths.length > 0) {
            input.value = result.filePaths[0];
          }
        } 
        // Use custom File Browser module for File System Access API
        // This maintains an in-memory path stack to return full paths
        else if ('showDirectoryPicker' in window) {
          if (window.FileBrowser && typeof window.FileBrowser.openWithStartPath === 'function') {
            // Use current input value as start path hint (may contain full path like C:/folder)
            const startPath = input.value || undefined;
            window.FileBrowser.openWithStartPath({
              type: browseType,
              startPath: startPath,
              onSelect: (fullPath, entry) => {
                input.value = fullPath;
                // Trigger change event so any listeners know the value changed
                input.dispatchEvent(new Event('change', { bubbles: true }));
              }
            });
          } else {
            // Fallback if FileBrowser module not loaded
            console.warn('FileBrowser module not available, falling back to native picker');
            if (browseType === "directory" && 'showDirectoryPicker' in window) {
              const dirHandle = await window.showDirectoryPicker();
              result = { canceled: false, filePaths: [dirHandle.name] };
            } else if ((browseType === "file" || browseType === "model-file") && 'showOpenFilePicker' in window) {
              const options = browseType === "model-file" 
                ? { types: [{ description: "GGUF Files", accept: { "model/gguf": [".gguf"] } }] }
                : { types: [{ description: "All Files", accept: { "*/*": ["*"] } }] };
              const fileHandles = await window.showOpenFilePicker(options);
              if (fileHandles.length > 0) {
                const file = await fileHandles[0].getFile();
                result = { canceled: false, filePaths: [file.name] };
              }
            }
            
            if (result && !result.canceled && result.filePaths && result.filePaths.length > 0) {
              input.value = result.filePaths[0];
            }
          }
        }
        // Last resort: prompt for manual path entry (user must enter full path)
        else {
          const message = browseType === "directory" 
            ? "Enter full directory path:" 
            : browseType === "model-file" 
              ? "Enter full path to GGUF model file:" 
              : "Enter full file path:";
          const path = prompt(message, input.value);
          if (path) {
            result = { canceled: false, filePaths: [path] };
            input.value = result.filePaths[0];
          }
        }
      } catch (err) {
        console.error("Browse error:", err);
        logHtml('<b>Browse error:</b> ' + err, 'red');
      }
    });
  });
}

window.initBrowseButtons = initBrowseButtons;

async function renderPanelProperties(data, modelName) {
  const content = document.getElementById("panel-content");
  if (!content) return;

  const running = data.status && data.status.startsWith("running");
  const { canStart, canStop } = modelActionState(data);
  const modelSafeId = safeId(modelName);

  // Store original values for cancel functionality
  window.originalModelMeta = { ...data };

  let html = "";

         // Action buttons (Start/Stop) at the top
         html += `<div class="panel-section collapsed">
           <div class="panel-item full-width" style="display: flex; justify-content: flex-end; gap: 0.5rem; margin-bottom: 1rem; flex-wrap: wrap;">
              <button type="button" class="btn-primary" id="start-model-${modelSafeId}" style="padding: 0.5rem 1rem;" ${canStart ? "" : "disabled"}>
                ▶ Start
              </button>
              <button type="button" class="btn-danger" id="stop-model-${modelSafeId}" style="padding: 0.5rem 1rem;" ${canStop ? "" : "disabled"}>
                ■ Stop
              </button>
           </div>
         </div>`;

// Basic Configuration
  html += `<div class="panel-section collapsed">
    <h3>Basic Configuration</h3>
    <div class="panel-grid">`;
    
    const addItem = (label, value, isCode = false, isHtml = false, browseType = null) => {
      const escapedLabel = he(label);
      let escapedValue;
      if (isHtml) {
        escapedValue = value;
      } else if (isCode) {
        escapedValue = `<code>${he(value)}</code>`;
      } else {
        escapedValue = he(value);
      }
      
      let browseBtn = "";
      if (browseType) {
        browseBtn = `<button type="button" class="browse-btn" data-field="${he(label.toLowerCase().replace(/\s+/g, '_'))}" data-browse-type="${browseType}">📁</button>`;
      }
      
      html += `<div class="panel-item">
        <span class="label">${escapedLabel}</span>
        <span class="value" ${browseType ? 'style="display: flex; gap: 0.25rem; align-items: center;"' : ''}>
          ${escapedValue}
          ${browseBtn}
        </span>
      </div>`;
    };

    const addEditable = (
      label,
      field,
      value,
      inputType = "number",
      step = 1,
      min,
      max,
      hint = "",
    ) => {
      let input;
      const escapedLabel = he(label);
      const escapedValue = he(String(value));
      const hintAttr = hint ? ` title="${he(hint)}"` : "";
      if (inputType === "checkbox") {
        input = `<input type="checkbox" class="meta-input" data-field="${he(field)}" ${value ? "checked" : ""}>`;
      } else if (inputType === "text") {
        input = `<input type="text" class="meta-input" data-field="${he(field)}" value="${escapedValue}">`;
      } else {
        const minAttr = min !== undefined ? `min="${he(String(min))}"` : "";
        const maxAttr = max !== undefined ? `max="${he(String(max))}"` : "";
        input = `<input type="number" class="meta-input" data-field="${he(field)}" value="${escapedValue}" step="${step}" ${minAttr} ${maxAttr}>`;
      }
      html += `<div class="panel-item">
        <span class="label"${hintAttr}>${escapedLabel}</span>
        <span class="value">${input}</span>
      </div>`;
    };

    /**
     * Add an editable field with a browse button for file/directory selection
     * @param {string} label - Field label
     * @param {string} field - Field name
     * @param {string} value - Current value
     * @param {string} browseType - Type of browse: 'file', 'directory', 'model-file'
     * @param {string} hint - Optional tooltip text shown on hover
     */
    const addEditableWithBrowse = (
      label,
      field,
      value,
      browseType = "file",
      hint = ""
    ) => {
      const escapedLabel = he(label);
      const escapedValue = he(String(value));
      const hintAttr = hint ? ` title="${he(hint)}"` : "";
      let browseBtn;
      
      if (browseType === "file") {
        browseBtn = `<button type="button" class="browse-btn" data-field="${he(field)}" data-browse-type="file">📁</button>`;
      } else if (browseType === "directory") {
        browseBtn = `<button type="button" class="browse-btn" data-field="${he(field)}" data-browse-type="directory">📁</button>`;
      } else if (browseType === "model-file") {
        browseBtn = `<button type="button" class="browse-btn" data-field="${he(field)}" data-browse-type="model-file">📁</button>`;
      }
      
      html += `<div class="panel-item">
        <span class="label"${hintAttr}>${he(label)}</span>
        <span class="value" style="display: flex; gap: 0.25rem; align-items: center;">
          <input type="text" class="meta-input" data-field="${he(field)}" value="${escapedValue}" style="flex: 1;">
          ${browseBtn}
        </span>
      </div>`;
    };

    addItem("Model Name", modelName);
    // Reset to Default Parameters button (placed after Model Name)
    html += `<div class="panel-item">
      <span class="label"></span>
      <span class="value" style="display:flex; justify-content:flex-start;">
        <button type="button" id="resetPropsToDefaultsBtn" class="btn-goto" style="padding: 0.35rem 0.9rem; font-size: 0.8rem;">Set to Default Parameters</button>
      </span>
    </div>`;
    
    // Bind Host dropdown
    const bindHostVal = data.bind_host || "0.0.0.0";
    let bindHostSelect = `<select class="meta-input" data-field="bind_host">`;
    [["0.0.0.0", "0.0.0.0 (All interfaces - LAN accessible)"], ["127.0.0.1", "127.0.0.1 (Localhost only)"]].forEach(([val, label]) => {
      bindHostSelect += `<option value="${val}" ${bindHostVal === val ? "selected" : ""}>${label}</option>`;
    });
    bindHostSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label" title="Network interface to bind llama-server to">Bind Host</span>
      <span class="value">${bindHostSelect}</span>
    </div>`;
    
    addEditable("Port", "port", data.port, "number", 1, 0);
    // Reuse Port checkbox
    const reusePortVal = data.reuse_port !== undefined ? data.reuse_port : true;
    html += `<div class="panel-item">
      <span class="label">Reuse Port</span>
      <span class="value">
        <label style="display: flex; align-items: center; gap: 0.5rem; cursor: pointer;">
          <input type="checkbox" class="meta-input" data-field="reuse_port" ${reusePortVal ? "checked" : ""}>
          <span>Allow multiple sockets to bind to the same port (SO_REUSEPORT)</span>
        </label>
      </span>
    </div>`;
    
    // Note: Hugging Face Repo, Filename, Expected Size are typically static/model info
    // These would come from data but aren't in the standard model metadata API
    // For now, we'll show them as static info if available
    if (data.repo) {
      addItem("Hugging Face Repo", data.repo);
    }
    if (data.filename) {
      addItem("Filename", data.filename, false, false, "model-file");
    }
    if (data.file_size_gb) {
      addItem("Expected Size (GB)", fmtGb(data.file_size_gb));
    }
    
    // Log Verbosity
    addEditable("Log Verbosity", "log_verbosity", data.log_verbosity !== undefined ? data.log_verbosity : 3, "number", 1, 0);

    // llama.cpp Platform dropdown
    const platformVal = data.llama_cpp_platform || "auto";
    let platformSelect = `<select class="meta-input" data-field="llama_cpp_platform">`;
    ["auto", "windows", "linux"].forEach((val) => {
      const displayVal = val === "auto" ? "Auto-detect" : val.charAt(0).toUpperCase() + val.slice(1);
      platformSelect += `<option value="${val}" ${platformVal === val ? "selected" : ""}>${displayVal}</option>`;
    });
    platformSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label" title="Select llama.cpp platform (windows/linux) for this model">llama.cpp Platform</span>
      <span class="value">${platformSelect}</span>
    </div>`;

    // llama.cpp Backend dropdown
    const backendVal = data.llama_cpp_backend || "auto";
    let backendSelect = `<select class="meta-input" data-field="llama_cpp_backend">`;
    ["auto", "vulkan", "sycl", "openvino"].forEach((val) => {
      const displayVal = val === "auto" ? "Auto-detect" : val.toUpperCase();
      backendSelect += `<option value="${val}" ${backendVal === val ? "selected" : ""}>${displayVal}</option>`;
    });
    backendSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label" title="Select llama.cpp backend (vulkan/sycl/openvino) for this model">Backend</span>
      <span class="value">${backendSelect}</span>
    </div>`;

    // Multimodal projector file
    addEditableWithBrowse("Multimodal Projector File", "mmproj", data.mmproj || "", "file");
    addEditable("Use Multimodal Projector Auto", "mmproj_auto", data.mmproj_auto !== false, "checkbox");
    addEditable("Multimodal Projector Offload", "mmproj_offload", data.mmproj_offload !== false, "checkbox");
    
    html += `</div></div>`;

  // Performance & Threading
  html += `<div class="panel-section collapsed">
    <h3>Performance & Threading</h3>
    <div class="panel-grid">`;
    
    addEditable("Threads", "threads", data.threads, "number", 1, 0, undefined, "Set to -1 to let llama.cpp auto-assign the optimal number of threads based on hardware.");
    addEditable("Threads Batch", "threads_batch", data.threads_batch, "number", 1, 0, undefined, "Set to -1 to let llama.cpp auto-assign the optimal batch thread count based on hardware.");
    addEditable("Timeout", "timeout", data.timeout, "number", 1, 0);
    
    // Parallel dropdown with "auto" option
    const parallelVal = data.parallel == null ? "1" : String(data.parallel);
    let parallelSelect = `<select class="meta-input" data-field="parallel">`;
    [1, 2, 3, 4, 5, 6, 7, 8, "auto"].forEach((val) => {
      const valStr = String(val);
      const displayVal = val === "auto" ? "auto (set --kv-unified=true)" : val;
      parallelSelect += `<option value="${valStr}" ${parallelVal === valStr ? "selected" : ""}>${displayVal}</option>`;
    });
    parallelSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Parallel</span>
      <span class="value">${parallelSelect}</span>
    </div>`;
    
    addEditable("UBatch Size", "ubatch_size", data.ubatch_size, "number", 1, 1, undefined, "Set to -1 to let llama.cpp auto-assign the optimal ubatch size based on available memory.");
    addEditable("Batch Size", "batch_size", data.batch_size, "number", 1, 1);
    
    html += `</div></div>`;

  // Memory Management
  html += `<div class="panel-section collapsed">
    <h3>Memory Management</h3>
    <div class="panel-grid">`;
    
    // Load Mode dropdown (replaces Use MLock and No MMap checkboxes)
    const loadModeVal = data.load_mode == null ? "auto" : data.load_mode;
    let loadModeSelect = `<select class="meta-input" data-field="load_mode">`;
    ["auto", "none", "mmap", "mlock", "mmap+mlock", "dio"].forEach((val) => {
      loadModeSelect += `<option value="${val}" ${loadModeVal === val ? "selected" : ""}>${val}</option>`;
    });
    loadModeSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Load Mode</span>
      <span class="value">${loadModeSelect}</span>
    </div>`;
    
    addEditable("NUMA Aware", "numa", data.numa, "checkbox");
    
    // NUMA Mode dropdown
    const numaVal = data.numa_value == null ? "distribute" : data.numa_value;
    let numaSelect = `<select class="meta-input" data-field="numa_value">`;
    ["distribute", "isolate", "numactl"].forEach((val) => {
      numaSelect += `<option value="${val}" ${numaVal === val ? "selected" : ""}>${val}</option>`;
    });
    numaSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">NUMA Mode</span>
      <span class="value">${numaSelect}</span>
    </div>`;
    
    addEditable("CPU Affinity", "cpu_affinity", data.cpu_affinity, "text");
    addEditable("CPU Strict Mode", "cpu_strict", data.cpu_strict, "checkbox");
    
    // Lazy Load Mode dropdown
    const lazyModeVal = data.lazy_mode == null ? "auto" : data.lazy_mode;
    let lazyModeSelect = `<select class="meta-input" data-field="lazy_mode">`;
    ["auto", "on", "off"].forEach((val) => {
      lazyModeSelect += `<option value="${val}" ${lazyModeVal === val ? "selected" : ""}>${val}</option>`;
    });
    lazyModeSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Lazy Load Mode</span>
      <span class="value">${lazyModeSelect}</span>
    </div>`;
    
    // PLE (Per-Layer Embedding) file browser
    addEditableWithBrowse("PLE (Per-Layer Embedding)", "ple", data.ple || "", "file");
    
    html += `</div></div>`;

  // GPU & Acceleration
  html += `<div class="panel-section collapsed">
    <h3>GPU & Acceleration</h3>
    <div class="panel-grid">`;
    
    addEditable("GPU Layers (0=CPU only)", "gpu_layers", data.gpu_layers, "number", 1, 0);
    
    // CPU MoE - checkbox that disables n-cpu-moe when checked
    const cpuMoe = data.cpu_moe ?? false;
    const nCpuMoe = data.n_cpu_moe ?? 0;
    const moeCacheMib = data.moe_cache_mib ?? 0;
    const moeCacheCpuShare = data.moe_cache_cpu_share ?? 0;
    html += `<div class="panel-item">
      <span class="label">CPU MoE (all layers)</span>
      <span class="value">
        <input type="checkbox" class="meta-input" data-field="cpu_moe" ${cpuMoe ? "checked" : ""}>
      </span>
    </div>`;
    html += `<div class="panel-item" id="n-cpu-moe-row" style="${cpuMoe ? 'display:none;' : ''}">
      <span class="label">N CPU MoE (layers)</span>
      <span class="value">
        <input type="number" class="meta-input" data-field="n_cpu_moe" value="${he(String(nCpuMoe))}" step="1" min="0">
      </span>
    </div>`;
    html += `<div class="panel-item" id="moe-cache-mib-row" style="${(!cpuMoe && nCpuMoe === 0) ? 'display:none;' : ''}">
      <span class="label" title="Set to -1 to let --moe-cache-fit auto-pick this value. When --moe-cache-fit is enabled, this parameter is ignored if set to -1.">MoE Cache (MiB)</span>
      <span class="value">
        <input type="number" class="meta-input" data-field="moe_cache_mib" value="${he(String(moeCacheMib))}" step="1" min="-1" placeholder="-1 = auto-pick">
      </span>
    </div>`;

    html += `<div class="panel-item" id="moe-cache-cpu-share-row" style="${(!cpuMoe && nCpuMoe === 0) ? 'display:none;' : ''}">
      <span class="label" title="Set to -1 to let --moe-cache-fit auto-pick this value. When --moe-cache-fit is enabled, this parameter stays at 0 unless explicitly given.">MoE Cache CPU Share</span>
      <span class="value">
        <input type="number" class="meta-input" data-field="moe_cache_cpu_share" value="${he(String(moeCacheCpuShare))}" step="0.05" min="-1" max="1" placeholder="-1 = auto-pick">
      </span>
    </div>`;

    // --moe-cache-fit: boolean toggle
    const moeCacheFit = data.moe_cache_fit ?? false;
    html += `<div class="panel-item" id="moe-cache-fit-row">
      <span class="label" title="Enable auto-fitting of MoE cache parameters. When enabled, --moe-cache-fit will automatically assign values for MoE Cache (MiB) and MoE Cache CPU Share based on available resources.">MoE Cache Fit (--moe-cache-fit)</span>
      <span class="value">
        <input type="checkbox" class="meta-input" data-field="moe_cache_fit" ${moeCacheFit ? 'checked' : ''}>
      </span>
    </div>`;

    // --fit: on/off toggle
    const fit = data.fit ?? "on";
    html += `<div class="panel-item" id="fit-row">
      <span class="label">Fit (adjust to fit device memory)</span>
      <span class="value">
        <select class="meta-input" data-field="fit">
          <option value="on" ${fit === "on" ? "selected" : ""}>on</option>
          <option value="off" ${fit === "off" ? "selected" : ""}>off</option>
        </select>
      </span>
    </div>`;

    // Fit Target input
    const fitTargetVal = data.fit_target == null ? "1024" : data.fit_target;
    html += `<div class="panel-item">
      <span class="label" title="Target margin per device for --fit. Comma-separated values for multi-device (e.g., 1024,2048). Default: 1024 MiB.">Fit Target (MiB)</span>
      <span class="value">
        <input type="text" class="meta-input" data-field="fit_target" value="${fitTargetVal}">
      </span>
    </div>`;

    
    // Flash Attn dropdown
    const flashVal = data.flash_attn == null ? "off" : data.flash_attn;
    const isFlashSelected = (val) =>
      flashVal === val;
    let flashSelect = `<select class="meta-input" data-field="flash_attn">`;
    ["off", "auto", "on"].forEach((val) => {
      flashSelect += `<option value="${val}" ${isFlashSelected(val) ? "selected" : ""}>${val}</option>`;
    });
    flashSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Flash Attn</span>
      <span class="value">${flashSelect}</span>
    </div>`;
    
addEditableWithBrowse("Slot Save Path", "slot_save_path", data.slot_save_path, "directory",
      "Required: directory where KV cache slots are saved/loaded for cache reload");
    addEditable("Cache Reuse (tokens)", "cache_reuse", data.cache_reuse, "number", 1, 1, undefined,
      "Required: number of tokens to reuse from cached slot (must be > 0 for cache reload)");
    addEditable("Keep (tokens from initial prompt)", "keep", data.keep, "number", 1, 0, undefined,
      "Required: tokens to keep from prompt start (must be > 0 for cache reload)");
    addEditable("SWA Full (for SWA models)", "swa_full", data.swa_full, "checkbox", undefined, undefined, undefined,
      "Must be OFF (false) for cache reload - SWA breaks cache persistence (see llama.cpp PR #13194)");
    
    // Chat template file with browse button
    
    html += `</div></div>`;

  // Context & RoPE/YaRN
  html += `<div class="panel-section collapsed">
    <h3>Context & RoPE / YaRN</h3>
    <div class="panel-grid">`;
    
    // Context Size dropdown. Option values are token counts to match the
    // persisted models.json values and prevent reloads from resetting to 4K.
    const ctxSizeOptions = getContextSizeOptions(data.ctx_size);
    const selectedCtxSize = getSelectedContextOptionValue(
      ctxSizeOptions,
      data.ctx_size,
      4096,
    );
    
    html += `<div class="panel-item">
      <span class="label">Context Size</span>
      <span class="value">
        <select class="meta-input ctx_size-select" data-field="ctx_size">
          ${ctxSizeOptions.map(option => 
            `<option value="${option.value}" ${option.value === selectedCtxSize ? 'selected' : ''}>${option.text}</option>`
          ).join('')}
        </select>
      </span>
    </div>`;
    addEditable("RoPE Freq Base", "rope_freq_base", data.rope_freq_base, "number", 0.1, 1);
    addEditable("RoPE Freq Scale", "rope_freq_scale", data.rope_freq_scale, "number", 0.1, 0.1);
    
    // RoPE Scaling Type dropdown
    const ropeScalingVal = data.rope_scaling_type == null ? "none" : data.rope_scaling_type;
    let ropeScalingSelect = `<select class="meta-input" data-field="rope_scaling_type">`;
    ["none", "linear", "yarn"].forEach((val) => {
      ropeScalingSelect += `<option value="${val}" ${ropeScalingVal === val ? "selected" : ""}>${val}</option>`;
    });
    ropeScalingSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">RoPE Scaling Type</span>
      <span class="value">${ropeScalingSelect}</span>
    </div>`;
    
    addEditable("RoPE Scale (context factor)", "rope_scale", data.rope_scale, "number", 0.1, 0.1);
    // YaRN Orig Context dropdown. Zero is a valid value that lets llama.cpp
    // use the model's original context size, so it is shown as Auto.
    const yarnOrigCtxOptions = getYarnOrigCtxOptions(data.yarn_orig_ctx);
    const selectedYarnOrigCtx = getSelectedContextOptionValue(
      yarnOrigCtxOptions,
      data.yarn_orig_ctx,
      0,
    );
    
    html += `<div class="panel-item">
      <span class="label">YaRN Orig Context</span>
      <span class="value">
        <select class="meta-input yarn_orig_ctx-select" data-field="yarn_orig_ctx">
          ${yarnOrigCtxOptions.map(option => 
            `<option value="${option.value}" ${option.value === selectedYarnOrigCtx ? 'selected' : ''}>${option.text}</option>`
          ).join('')}
        </select>
      </span>
    </div>`;
    addEditable("YaRN Ext Factor", "yarn_ext_factor", data.yarn_ext_factor, "number", 0.1);
    addEditable("YaRN Attn Factor", "yarn_attn_factor", data.yarn_attn_factor, "number", 0.1, 0.1);
    addEditable("YaRN Beta Slow", "yarn_beta_slow", data.yarn_beta_slow, "number", 0.1, 0.1);
    addEditable("YaRN Beta Fast", "yarn_beta_fast", data.yarn_beta_fast, "number", 0.1, 0.1);
    
    html += `</div></div>`;

  // KV Cache
  html += `<div class="panel-section collapsed">
    <h3>KV Cache</h3>
    <div class="panel-grid">`;
    
    // KV Cache Type K dropdown
    const kvCacheKVal = data.cache_type_k == null ? "f16" : data.cache_type_k;
    let kvCacheKSelect = `<select class="meta-input" data-field="cache_type_k">`;
    ["f16", "fp8", "q4_0", "q4_1", "q5_0", "q5_1", "q8_0", "dq1_5", "dq2_5", "iq2_XXS", "iq2_xs", "iq3_xl", "xq4_0", "xq8_0", "xxq3_2", "xxq4_0", "yyxq3_2", "xxq4_0_sfp"].forEach((val) => {
      kvCacheKSelect += `<option value="${val}" ${kvCacheKVal === val ? "selected" : ""}>${val}</option>`;
    });
    kvCacheKSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">KV Cache Type K</span>
      <span class="value">${kvCacheKSelect}</span>
    </div>`;
    
    // KV Cache Type V dropdown
    const kvCacheVVal = data.cache_type_v == null ? "f16" : data.cache_type_v;
    let kvCacheVSelect = `<select class="meta-input" data-field="cache_type_v">`;
    ["f16", "fp8", "q4_0", "q4_1", "q5_0", "q5_1", "q8_0", "dq1_5", "dq2_5", "iq2_XXS", "iq2_xs", "iq3_xl", "xq4_0", "xq8_0", "xxq3_2", "xxq4_0", "yyxq3_2", "xxq4_0_sfp"].forEach((val) => {
      kvCacheVSelect += `<option value="${val}" ${kvCacheVVal === val ? "selected" : ""}>${val}</option>`;
    });
    kvCacheVSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">KV Cache Type V</span>
      <span class="value">${kvCacheVSelect}</span>
    </div>`;
    
    html += `</div></div>`;

  // Speculative Decoding
  html += `<div class="panel-section collapsed">
    <h3>Speculative Decoding</h3>
    <div class="panel-grid">`;
    
    // Spec Type multi-select (comma-separated list)
    const specTypeVal = data.spec_type == null ? "none" : data.spec_type;
    const specTypeOptions = ["none", "draft-simple", "draft-eagle3", "draft-mtp", "draft-dflash", "draft-dspark", "ngram-simple", "ngram-map-k", "ngram-map-k4v", "ngram-mod", "ngram-cache"];
    const selectedValues = specTypeVal === "none" ? ["none"] : specTypeVal.split(",").map(v => v.trim());
    let specTypeSelect = `<select class="meta-input" data-field="spec_type" multiple style="min-height: 120px;">`;
    specTypeOptions.forEach((val) => {
      specTypeSelect += `<option value="${val}" ${selectedValues.includes(val) ? "selected" : ""}>${val}</option>`;
    });
    specTypeSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Spec Type</span>
      <span class="value">${specTypeSelect}</span>
      <small style="color: var(--muted); display: block; margin-top: 0.25rem;">Hold Ctrl/Cmd to select multiple (comma-separated)</small>
    </div>`;
    
    // Draft Model Path select: options are the speculative-decoding candidates plus
    // the model's current value. The current value stays selectable even when it is
    // not a candidate, so saving unrelated fields cannot clear the draft model path.
    // Option values use model_path_for_binary (Windows form, e.g. C:/llama.cpp-models/...)
    // because llama-server.exe runs in a Windows context, not WSL.
    const currentDraftPath = String(data.spec_draft_model || "");
    const specDraftChoices = [{ path: "", label: "None" }];
    getSpecDraftModels().forEach(r => {
      const path = String(r.model_path_for_binary || r.model_path || "");
      if (!path || specDraftChoices.some(c => c.path === path)) return;
      specDraftChoices.push({ path, label: r.filename || path || r.model || "Unknown" });
    });
    if (currentDraftPath && !specDraftChoices.some(c => c.path === currentDraftPath)) {
      specDraftChoices.push({ path: currentDraftPath, label: currentDraftPath });
    }
    const specDraftOptions = specDraftChoices.map(c =>
      `<option value="${he(c.path)}" ${c.path === currentDraftPath ? "selected" : ""}>${he(String(c.label))}</option>`
    ).join("");
    html += `<div class="panel-item">
      <span class="label">Draft Model Path</span>
      <span class="value">
        <select class="meta-input" data-field="spec_draft_model">
          ${specDraftOptions}
        </select>
      </span>
    </div>`;
    addEditable("Draft HF Repo", "spec_draft_hf_repo", data.spec_draft_hf_repo, "text");
    addEditable("Draft N Max", "spec_draft_n_max", data.spec_draft_n_max, "number", 1, 0);
    addEditable("Draft N Min", "spec_draft_n_min", data.spec_draft_n_min, "number", 1, 0);
    addEditable("Draft P Split", "spec_draft_p_split", data.spec_draft_p_split, "number", 0.01, 0, 1);
    addEditable("Draft P Min", "spec_draft_p_min", data.spec_draft_p_min, "number", 0.01, 0, 1);
    addEditable("Draft NGL", "spec_draft_ngl", data.spec_draft_ngl, "text");
    
    // Draft model sampling parameters
    addEditable("Draft Temp", "spec_draft_temp", data.spec_draft_temp, "number", 0.1, 0, 2);
    addEditable("Draft Top P", "spec_draft_top_p", data.spec_draft_top_p, "number", 0.01, 0, 1);
    addEditable("Draft Min P", "spec_draft_min_p", data.spec_draft_min_p, "number", 0.01, 0, 1);
    addEditable("Draft Typical", "spec_draft_typical", data.spec_draft_typical, "number", 0.01, 0, 1);
    
    // Ngram Simple settings
    addEditable("Ngram Size N (lookup)", "spec_ngram_size_n", data.spec_ngram_size_n, "number", 1, 0);
    addEditable("Ngram Size M (draft)", "spec_ngram_size_m", data.spec_ngram_size_m, "number", 1, 0);
    addEditable("Ngram Min Hits", "spec_ngram_min_hits", data.spec_ngram_min_hits, "number", 1, 1);
    
    // Ngram-mod settings
    addEditable("Ngram-mod N Match", "spec_ngram_mod_n_match", data.spec_ngram_mod_n_match, "number", 1, 0);
    addEditable("Ngram-mod N Min", "spec_ngram_mod_n_min", data.spec_ngram_mod_n_min, "number", 1, 0);
    addEditable("Ngram-mod N Max", "spec_ngram_mod_n_max", data.spec_ngram_mod_n_max, "number", 1, 0);
    
    // Draft model KV cache types
    const draftKCacheVal = data.spec_draft_type_k == null ? "f16" : data.spec_draft_type_k;
    let draftKCacheSelect = `<select class="meta-input" data-field="spec_draft_type_k">`;
    ["f16", "q4_0", "q8_0"].forEach((val) => {
      draftKCacheSelect += `<option value="${val}" ${draftKCacheVal === val ? "selected" : ""}>${val}</option>`;
    });
    draftKCacheSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Draft KV Cache Type K</span>
      <span class="value">${draftKCacheSelect}</span>
    </div>`;
    
    const draftVCacheVal = data.spec_draft_type_v == null ? "f16" : data.spec_draft_type_v;
    let draftVCacheSelect = `<select class="meta-input" data-field="spec_draft_type_v">`;
    ["f16", "q4_0", "q8_0"].forEach((val) => {
      draftVCacheSelect += `<option value="${val}" ${draftVCacheVal === val ? "selected" : ""}>${val}</option>`;
    });
    draftVCacheSelect += `</select>`;
    html += `<div class="panel-item">
      <span class="label">Draft KV Cache Type V</span>
      <span class="value">${draftVCacheSelect}</span>
    </div>`;
    
    // Warmup settings
    addEditable("Enable Warmup", "warmup_enabled", data.warmup_enabled, "checkbox");
    
    html += `</div></div>`;

  // Mnemonic Proxy Configuration
  const mp = data.mnemonic_proxy || {};
  // Auto-populate defaults based on model name
  const defaultDataDir = mp.data_dir || `./data/${modelName}`;
  const defaultSlotDir = mp.slot_dir || data.slot_save_path || "";
  html += `<div class="panel-section collapsed">
    <h3>Mnemonic Proxy (Context Management)</h3>
    <div class="panel-grid">`;
    
    addEditable("Enable Proxy", "mnemonic_proxy.enabled", mp.enabled !== undefined ? mp.enabled : false, "checkbox");
    addEditable("Proxy Port", "mnemonic_proxy.port", mp.port !== undefined ? mp.port : 8096, "number", 1, 1);
    addEditableWithBrowse("Data Directory", "mnemonic_proxy.data_dir", defaultDataDir, "directory",
      "Proxy data directory (journal, metrics, etc.)");
    addEditableWithBrowse("Slot Directory", "mnemonic_proxy.slot_dir", defaultSlotDir, "directory",
      "Proxy slot directory for KV cache persistence (falls back to model's slot_save_path)");
    addEditableWithBrowse("Tokenizer Path", "mnemonic_proxy.tokenizer_path", mp.tokenizer_path || "", "file",
      "Optional: tokenizer file for accurate token counting");
    
    // Config Override (JSON)
    const configOverride = mp.config_override || {};
    html += `<div class="panel-item">
      <span class="label">Config Override (JSON)
        <button type="button" class="btn btn-small refresh-config-override" title="Refresh from default config file" style="margin-left: 8px; padding: 2px 8px; font-size: 0.75rem;">Refresh</button>
      </span>
      <span class="value">
        <textarea class="meta-input" data-field="mnemonic_proxy.config_override" rows="4" style="width: 100%; font-family: monospace; font-size: 0.85rem;">${he(JSON.stringify(configOverride, null, 2))}</textarea>
      </span>
    </div>`;
    
    addEditable("Enable MCP Server", "mnemonic_proxy.mcp_enabled", mp.mcp_enabled !== undefined ? mp.mcp_enabled : false, "checkbox");
    addEditable("MCP Port", "mnemonic_proxy.mcp_port", mp.mcp_port !== undefined ? mp.mcp_port : 8133, "number", 1, 1);
    
    // Open in Archive button (only show if proxy is enabled)
    const proxyEnabled = mp.enabled === true;
    html += `<div class="panel-item" id="archive-browser-btn-container" style="${proxyEnabled ? '' : 'display: none;'}">
      <span class="label"></span>
      <span class="value">
        <button type="button" class="btn-goto" id="open-archive-browser-${modelSafeId}" style="padding: 0.5rem 1rem;" title="Open Archive Browser for this model">
          📚 Open in Archive Browser
        </button>
      </span>
    </div>`;
    
    html += `</div></div>`;

  // Agent/Tool Parameters
  html += `<div class="panel-section collapsed">
    <h3>Agent/Tool Parameters</h3>
    <div class="panel-grid">`;
    
    addEditable("Jinja Tool Parsing", "jinja", data.jinja, "checkbox");
    addEditable("Reasoning Preserve", "reasoning_preserve", data.reasoning_preserve, "checkbox");
    
    // Custom model start parameter string (new field)
    addEditable("Custom model start parameter string", "custom_model_start_param", data.custom_model_start_param || "", "text");
    
    // Chat Template File with browse button (moved below Reasoning Preserve)
    addEditableWithBrowse("Chat Template File", "chat_template_file", data.chat_template_file, "file");
    
    // Custom HTTP Header for Kilo Code Config
    addEditable("Custom Header Key", "custom_header_key", data.custom_header_key || "", "text");
    addEditable("Custom Header Value", "custom_header_value", data.custom_header_value || "", "text");
    
    // Use Generation Parameters checkbox
    const useGenParams = data.use_generation_params ?? true;
    addEditable("Use Generation Parameters", "use_generation_params", useGenParams, "checkbox");
    
    // Generation / Sampling Parameters (wrapped in a container for show/hide)
    html += `<div class="panel-item" id="generation-params-container" style="${useGenParams ? '' : 'display: none;'}">`;
    html += `<span class="label">Generation Parameters</span>
      <span class="value"><em style="color: var(--muted); font-size: 0.85rem;">Configure sampling parameters below</em></span>
    </div>`;
    
    const genParamsHtml = `
      <div class="panel-item generation-param" data-field="temperature">
        <span class="label">Temperature (--temp)</span>
        <span class="value"><input type="number" class="meta-input" data-field="temperature" value="${data.temperature !== undefined ? data.temperature : ''}" step="0.1" min="0" max="2" placeholder="0.7 (server default)"></span>
      </div>
      <div class="panel-item generation-param" data-field="top_k">
        <span class="label">Top-K (--top-k)</span>
        <span class="value"><input type="number" class="meta-input" data-field="top_k" value="${data.top_k !== undefined ? data.top_k : ''}" step="1" min="0" placeholder="40 (server default)"></span>
      </div>
      <div class="panel-item generation-param" data-field="top_p">
        <span class="label">Top-P (--top-p)</span>
        <span class="value"><input type="number" class="meta-input" data-field="top_p" value="${data.top_p !== undefined ? data.top_p : ''}" step="0.01" min="0" max="1" placeholder="0.9 (server default)"></span>
      </div>
      <div class="panel-item generation-param" data-field="min_p">
        <span class="label">Min-P (--min-p)</span>
        <span class="value"><input type="number" class="meta-input" data-field="min_p" value="${data.min_p !== undefined ? data.min_p : ''}" step="0.01" min="0" max="1" placeholder="0.05 (server default)"></span>
      </div>
      <div class="panel-item generation-param" data-field="repeat_penalty">
        <span class="label">Repeat Penalty (--repeat-penalty)</span>
        <span class="value"><input type="number" class="meta-input" data-field="repeat_penalty" value="${data.repeat_penalty !== undefined ? data.repeat_penalty : ''}" step="0.01" min="0" max="2" placeholder="1.1 (server default)"></span>
      </div>
      <div class="panel-item generation-param" data-field="presence_penalty">
        <span class="label">Presence Penalty (--presence-penalty)</span>
        <span class="value"><input type="number" class="meta-input" data-field="presence_penalty" value="${data.presence_penalty !== undefined ? data.presence_penalty : ''}" step="0.01" min="0" max="2" placeholder="0.0 (server default)"></span>
      </div>
      
      <div class="panel-item generation-param" data-field="reasoning">
        <span class="label">Reasoning (--reasoning)</span>
        <span class="value">
          <select class="meta-input" data-field="reasoning">
            <option value="auto" ${(data.reasoning ?? "auto") === "auto" ? "selected" : ""}>auto (server default)</option>
            <option value="on" ${(data.reasoning ?? "auto") === "on" ? "selected" : ""}>on</option>
            <option value="off" ${(data.reasoning ?? "auto") === "off" ? "selected" : ""}>off</option>
          </select>
        </span>
      </div>
      <div class="panel-item generation-param" data-field="reasoning_effort">
        <span class="label">Reasoning Effort (--reasoning-effort)</span>
        <span class="value">
          <select class="meta-input" data-field="reasoning_effort">
            <option value="default" ${(data.reasoning_effort ?? "default") === "default" ? "selected" : ""}>default (server default)</option>
            <option value="minimal" ${(data.reasoning_effort ?? "default") === "minimal" ? "selected" : ""}>minimal</option>
            <option value="low" ${(data.reasoning_effort ?? "default") === "low" ? "selected" : ""}>low</option>
            <option value="medium" ${(data.reasoning_effort ?? "default") === "medium" ? "selected" : ""}>medium</option>
            <option value="high" ${(data.reasoning_effort ?? "default") === "high" ? "selected" : ""}>high</option>
            <option value="xhigh" ${(data.reasoning_effort ?? "default") === "xhigh" ? "selected" : ""}>xhigh</option>
            <option value="max" ${(data.reasoning_effort ?? "default") === "max" ? "selected" : ""}>max</option>
          </select>
        </span>
      </div>
      <div class="panel-item generation-param" data-field="reasoning_budget">
        <span class="label">Reasoning Budget (--reasoning-budget)</span>
        <span class="value"><input type="number" class="meta-input" data-field="reasoning_budget" value="${data.reasoning_budget !== undefined ? data.reasoning_budget : ''}" step="1" min="-1" placeholder="-1 (disabled, server default)"></span>
      </div>
      <div class="panel-item generation-param" data-field="reasoning_budget_message">
        <span class="label">Reasoning Budget Message (--reasoning-budget-message)</span>
        <span class="value"><input type="text" class="meta-input" data-field="reasoning_budget_message" value="${he(String(data.reasoning_budget_message ?? ""))}" placeholder="(empty, server default)"></span>
      </div>
    `;
    
html += genParamsHtml;
    
    // Reset to Defaults button for generation parameters
    html += `<div class="panel-item generation-param" style="margin-top: 0.5rem;">
      <span class="label"></span>
      <span class="value">
        <button type="button" class="btn-secondary" id="reset-gen-params-${modelSafeId}" style="padding: 0.375rem 0.75rem; font-size: 0.85rem;">
          🔄 Reset Generation Parameters to Server Defaults
        </button>
      </span>
    </div>`;
    
    html += `</div></div>`;

  // Overthinking Penalty
  const overthinkingWords = Array.isArray(data.overthinking_penalty_words)
    ? data.overthinking_penalty_words
    : [];
  html += `<div class="panel-section collapsed">
    <h3>Overthinking Penalty</h3>
    <div class="panel-grid">`;
  addEditable(
    "Enable Overthinking Penalty",
    "overthinking_penalty_enabled",
    data.overthinking_penalty_enabled === true,
    "checkbox",
    undefined,
    undefined,
    undefined,
    "Resolve the configured entries with this model's tokenizer and apply --logit-bias at startup",
  );
  html += `<div class="panel-item full-width" id="overthinking-penalty-settings">
    <span class="label">Penalized Token Strings</span>
    <span class="value">
      <textarea class="meta-input" data-field="overthinking_penalty_words" rows="12" spellcheck="false"
        title="One exact string per line. Leading and trailing spaces are significant; multi-token entries are skipped.">${he(overthinkingWords.join("\n"))}</textarea>
      <small style="color: var(--muted); display: block; margin-top: 0.35rem;">
        One exact string per line; leading spaces are significant. Each entry must tokenize to one token to be applied.
      </small>
    </span>
    <span class="label" style="margin-top: 0.75rem;">Logit Bias (negative values penalize)</span>
    <span class="value">
      <input type="number" class="meta-input" data-field="overthinking_penalty_bias"
        value="${he(String(data.overthinking_penalty_bias ?? -2.0))}" step="0.1" max="0">
    </span>
    <span class="label" style="margin-top: 0.75rem;">Resolved --logit-bias</span>
    <span class="value">
      <textarea rows="4" readonly spellcheck="false" title="Generated and cached when the model starts">${he(String(data.logit_bias || "Not resolved yet; generated on model start"))}</textarea>
      <small style="color: var(--muted); display: block; margin-top: 0.35rem;">
        Resolved with the llama-tokenize binary beside the selected llama-server. Cached IDs invalidate when the model, tokenizer, or entries change.
      </small>
    </span>
  </div>`;
  html += `</div></div>`;

  // Running Statistics section
  if (running) {
    html += `<div class="panel-section collapsed">
      <h3>Running Statistics</h3>
      <div class="panel-grid">`;
    addItem("Status", '<span class="chip ok">● running</span>', false, true);
    if (data.pid) addItem("PID", `<code>${data.pid}</code>`, false, true);
    html += `</div></div>`;
  }

  // Hugging Face Metadata section
  html += `<div class="panel-section collapsed">
    <h3>Model Information</h3>
    <div class="panel-grid">`;

  // Auxiliary file-type categorization flags
  addEditable("Speculative Decoding Model", "speculative_decoding_model", data.speculative_decoding_model, "checkbox");
  addEditable("Multimodal Projector (mmproj)", "mmproj_model", data.mmproj_model, "checkbox");
  addEditable("Per-Layer Embedding / Ngram Table", "ngram_table_model", data.ngram_table_model, "checkbox");

  html += `</div>`; // close panel-grid

  if (!data.repo) {
    html += `<div id="hf-metadata-missing" style="text-align: center; padding: 1rem 0;">
       <p style="margin-bottom: 0.75rem; color: var(--muted);">Hugging Face repository not configured.</p>
       <button id="hf-find-btn-${modelSafeId}" class="btn-primary" data-model="${modelName}">Find on Hugging Face</button>
       <div id="hf-search-status-${modelSafeId}" style="margin-top: 0.5rem; font-size: 0.875rem; color: var(--muted);"></div>
     </div>`;
  }

  html += `
    <div id="hf-metadata-loading" class="loading" style="display: none;">Loading Hugging Face data...</div>
    <div id="hf-metadata-content" style="display: none;"></div>
    <div id="hf-metadata-error" class="error" style="display: none;"></div>
  </div>`;

  // Performance Benchmarking section
  html += `<div class="panel-section collapsed">
    <h3>Performance Benchmarking</h3>
    <div class="panel-grid">
      <div class="panel-item full-width" style="display: flex; justify-content: flex-end; gap: 0.5rem; margin-bottom: 1rem; flex-wrap: wrap;">
        <button type="button" class="btn-secondary" id="quick-optimize-${modelSafeId}" style="padding: 0.5rem 1rem;">
          ⚡ Quick Optimize (Heuristics)
        </button>
        <button type="button" class="btn-primary" id="optimize-settings-${modelSafeId}" style="padding: 0.5rem 1rem;">
          ⚙️ Optimize Settings (Empirical Benchmarks)
        </button>
        <button type="button" class="btn-primary" id="deep-sweep-${modelSafeId}" style="padding: 0.5rem 1rem;">
          🔍 Deep Sweep (Batched Bench)
        </button>
        <button type="button" class="btn-secondary" id="view-history-${modelSafeId}" style="padding: 0.5rem 1rem;">
          📊 View Historical Benchmark Results
        </button>
        <button type="button" class="btn-primary" id="schedule-benchmark-${modelSafeId}" style="padding: 0.5rem 1rem; background: var(--purple, #a855f7);">
          📅 Schedule for Later
        </button>
      </div>
      <div class="panel-item full-width" style="margin-top: 0.5rem;">
        <div style="display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; font-size: 0.85rem;">
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer;">
            <span>Max benchmark duration:</span>
            <input type="number" id="max-duration-${modelSafeId}" value="0" min="0" max="3600" step="10" style="width: 70px;">
            <span>seconds (0 = no timeout)</span>
          </label>
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer;">
            <span>Target:</span>
            <select id="optimize-target-${modelSafeId}" style="width: 120px;">
              <option value="balanced">Balanced</option>
              <option value="throughput">Throughput</option>
              <option value="latency">Latency</option>
            </select>
          </label>
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer;">
            <input type="checkbox" id="bench-current-config-${modelSafeId}" style="width: 16px; height: 16px;">
            <span>Run benchmark using currently defined property values</span>
          </label>
        </div>
      </div>
      <!-- Platform/Backend Selection for Benchmarking -->
      <div class="panel-item full-width" style="margin-top: 0.5rem; padding: 0.75rem; background: var(--surface2); border-radius: 6px; border: 1px solid var(--surface3);">
        <div style="display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; font-size: 0.85rem;">
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; font-weight: 600; color: var(--text);">
            <span>Platform:</span>
            <select id="bench-platform-${modelSafeId}" style="width: 130px; padding: 0.35rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);">
              <option value="auto">Auto (use model config)</option>
              <option value="windows">Windows</option>
              <option value="linux">Linux</option>
            </select>
          </label>
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; font-weight: 600; color: var(--text);">
            <span>Backend:</span>
            <select id="bench-backend-${modelSafeId}" style="width: 130px; padding: 0.35rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);">
              <option value="auto">Auto (use model config)</option>
              <option value="vulkan">Vulkan</option>
              <option value="sycl">SYCL</option>
              <option value="openvino">OpenVINO</option>
              <option value="cuda">CUDA</option>
              <option value="rocm">ROCm</option>
              <option value="directml">DirectML</option>
            </select>
          </label>
          <span style="color: var(--text2); font-size: 0.75rem; margin-left: auto;">
            Overrides model's Basic Configuration for this benchmark run
          </span>
        </div>
      </div>
      <!-- Scheduling Configuration -->
      <div class="panel-item full-width" id="schedule-config-${modelSafeId}" style="margin-top: 0.5rem; display: none; padding: 1rem; background: var(--surface2); border-radius: 8px; border: 1px solid var(--surface3);">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem;">
          <h4 style="margin: 0; color: var(--text);">Schedule Benchmark</h4>
          <button type="button" id="close-schedule-config-${modelSafeId}" class="btn-secondary" style="padding: 0.25rem 0.5rem; font-size: 0.75rem;">✕ Close</button>
        </div>
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 1rem; margin-bottom: 1rem;">
          <div>
            <label style="display: block; margin-bottom: 0.35rem; font-weight: 600; color: var(--text);">When to Run</label>
            <input type="datetime-local" id="schedule-datetime-${modelSafeId}" style="width: 100%; padding: 0.5rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);">
          </div>
          <div>
            <label style="display: block; margin-bottom: 0.35rem; font-weight: 600; color: var(--text);">Recurrence</label>
            <select id="schedule-recurrence-${modelSafeId}" style="width: 100%; padding: 0.5rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);">
              <option value="once">One-time</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </div>
          <div>
            <label style="display: block; margin-bottom: 0.35rem; font-weight: 600; color: var(--text);">Timezone</label>
            <select id="schedule-timezone-${modelSafeId}" style="width: 100%; padding: 0.5rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);"></select>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; margin-bottom: 1rem; padding: 0.75rem; background: var(--surface); border-radius: 4px; border: 1px solid var(--surface2);">
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; font-size: 0.85rem;">
            <input type="checkbox" id="schedule-run-when-idle-${modelSafeId}" style="width: 16px; height: 16px;">
            <span>Run when system idle (uses idle detection)</span>
          </label>
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; font-size: 0.85rem;">
            <input type="checkbox" id="schedule-enabled-${modelSafeId}" style="width: 16px; height: 16px;" checked>
            <span>Enabled</span>
          </label>
        </div>
        <div style="margin-bottom: 1rem;">
          <label style="display: block; margin-bottom: 0.35rem; font-weight: 600; color: var(--text);">Benchmark Type</label>
          <select id="schedule-benchmark-type-${modelSafeId}" style="width: 100%; padding: 0.5rem; border-radius: 4px; border: 1px solid var(--surface2); background: var(--surface); color: var(--text);">
            <option value="optimize">⚙️ Optimize Settings (Empirical Benchmarks)</option>
            <option value="deep_sweep">🔍 Deep Sweep (Batched Bench)</option>
          </select>
          <div style="font-size: 0.75rem; color: var(--text2); margin-top: 0.25rem;">
            <span style="font-weight: 600;">Optimize Settings:</span> Runs empirical benchmarks with llama-bench to find optimal settings.
            <br><span style="font-weight: 600;">Deep Sweep:</span> Runs batched benchmarks with llama-batched-bench across parameter grids (ctx_size, batch_size, threads, cache_type, parallel).
          </div>
        </div>
        <div style="margin-bottom: 1rem;">
          <label style="display: flex; align-items: center; gap: 0.35rem; cursor: pointer; font-size: 0.85rem;">
            <input type="checkbox" id="schedule-current-config-${modelSafeId}" style="width: 16px; height: 16px;">
            <span>Run benchmark using currently defined property values</span>
          </label>
        </div>
        <div id="schedule-warning-${modelSafeId}" style="margin-bottom: 1rem; padding: 0.75rem; background: var(--orange, #f59e0b)15; border: 1px solid var(--orange, #f59e0b); border-radius: 4px; font-size: 0.8rem; color: var(--orange, #f59e0b); display: none;">
          ⚠️ <strong>Resource Warning:</strong> Scheduled benchmarks will start llama.cpp server processes which consume significant CPU/GPU/RAM. Ensure adequate resources are available at the scheduled time.
        </div>
        <div style="display: flex; gap: 0.5rem; justify-content: flex-end;">
          <button type="button" class="btn-secondary" id="schedule-cancel-${modelSafeId}" style="padding: 0.5rem 1rem;">Cancel</button>
          <button type="button" class="btn-primary" id="schedule-save-${modelSafeId}" style="padding: 0.5rem 1rem; background: var(--purple, #a855f7);">💾 Save Schedule</button>
        </div>
      </div>
      <!-- Scheduled Benchmarks List -->
      <div class="panel-item full-width" id="scheduled-benchmarks-${modelSafeId}" style="margin-top: 0.5rem; display: none;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem;">
          <h4 style="margin: 0; color: var(--text);">Scheduled Benchmarks</h4>
          <button type="button" class="btn-secondary" id="refresh-scheduled-${modelSafeId}" style="padding: 0.25rem 0.5rem; font-size: 0.75rem;">↻ Refresh</button>
        </div>
        <div id="scheduled-list-${modelSafeId}" style="max-height: 300px; overflow-y: auto;">
          <div style="text-align: center; color: var(--text2); padding: 2rem;">Loading scheduled benchmarks...</div>
        </div>
      </div>
      <div class="panel-item full-width" id="optimize-progress-${modelSafeId}" style="margin-top: 0.5rem; display: none;">
        <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
          <div id="optimize-spinner-${modelSafeId}" style="width: 18px; height: 18px; border: 2px solid var(--surface2); border-top-color: var(--blue); border-radius: 50%; animation: spin 1s linear infinite;"></div>
          <span id="optimize-progress-text-${modelSafeId}" style="font-size: 0.85rem; color: var(--text);">Starting benchmark...</span>
          <span id="optimize-progress-pct-${modelSafeId}" style="font-size: 0.85rem; color: var(--blue); font-weight: 600; min-width: 45px;">0%</span>
          <span id="optimize-eta-${modelSafeId}" style="font-size: 0.75rem; color: var(--muted);"></span>
          <button type="button" id="optimize-cancel-${modelSafeId}" class="btn-secondary" style="padding: 0.25rem 0.75rem; font-size: 0.8rem;">Cancel</button>
        </div>
        <div id="optimize-progress-bar-container-${modelSafeId}" style="margin-top: 0.5rem; background: var(--surface); border-radius: 4px; height: 8px; overflow: hidden; display: block;">
          <div id="optimize-progress-bar-${modelSafeId}" style="background: var(--blue); height: 100%; width: 0%; transition: width 0.3s;"></div>
        </div>
        <div id="optimize-phase-badges-${modelSafeId}" style="margin-top: 0.35rem; display: flex; gap: 0.5rem; flex-wrap: wrap; font-size: 0.7rem;"></div>
        <div id="optimize-current-config-${modelSafeId}" style="margin-top: 0.35rem; font-size: 0.7rem; color: var(--text2); font-family: monospace; display: none;"></div>
        <div id="optimize-throughput-${modelSafeId}" style="margin-top: 0.35rem; font-size: 0.7rem; color: var(--green); font-weight: 500; display: none;"></div>
        <div id="optimize-details-${modelSafeId}" style="margin-top: 0.35rem; font-size: 0.75rem; color: var(--muted); display: block;"></div>
      </div>
    </div>
  </div>`;

  // User Ratings & Comments section
  html += `<div class="panel-section collapsed">
    <h3>User Ratings & Comments</h3>
    <div class="panel-grid">`;
  
  // Speed rating (0-5 stars) with editable input
  const speedVal = data.rating_speed;
  let speedStars = '';
  for (let i = 1; i <= 5; i++) {
    speedStars += `<span class="${i <= speedVal ? 'filled' : ''}">★</span>`;
  }
  html += `<div class="rating-row">
    <span class="label">Speed Rating:</span>
    <div class="rating-input">
      ${speedStars}
    </div>
    <input type="number" min="0" max="5" value="${speedVal || 0}"
      class="meta-input" data-field="rating_speed"
      style="width: 50px; text-align: center;" title="Speed rating (0-5)">
  </div>`;

  // Coding rating (0-5 stars) with editable input
  const codingVal = data.rating_coding;
  let codingStars = '';
  for (let i = 1; i <= 5; i++) {
    codingStars += `<span class="${i <= codingVal ? 'filled' : ''}">★</span>`;
  }
  html += `<div class="rating-row">
    <span class="label">Coding Skills Rating:</span>
    <div class="rating-input">
      ${codingStars}
    </div>
    <input type="number" min="0" max="5" value="${codingVal || 0}"
      class="meta-input" data-field="rating_coding"
      style="width: 50px; text-align: center;" title="Coding rating (0-5)">
  </div>`;
  
    // Comment text area
    html += `<div class="rating-row full-width">
      <label for="model-comment-${modelSafeId}" class="label">Your Comments:</label>
      <textarea id="model-comment-${modelSafeId}" 
        class="meta-input text" 
        data-field="comment" 
        rows="3" 
        placeholder="Share your thoughts about this model...">${he(data.comment || "")}</textarea>
    </div>`;

  // Close User Ratings & Comments panel-section
  html += `</div></div>`;

  // Kilo Code Configuration section
  html += `<div class="panel-section collapsed">
      <h3>Coding Agent Integration</h3>
     <div class="panel-grid">
       <div class="panel-item full-width">
         <button id="generate-config-${modelSafeId}" class="btn-primary">📋 Generate Coding Agent Config</button>
         <p style="margin-top: 0.5rem; font-size: 0.85rem; color: var(--text2);">
           Generate provider configuration for connecting this model to your coding assistant.
         </p>
       </div>
     </div>
   </div>`;
  // Add the previously removed Save/Cancel buttons after Kilo Code section
  html += `<div class="panel-item full-width" style="margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--surface2);">
     <button type="button" class="btn-cancel" id="meta-cancel-${modelSafeId}" style="padding: 0.5rem 1rem;">Cancel</button>
     <button type="button" class="btn-primary" id="meta-save-${modelSafeId}" style="padding: 0.5rem 1rem;">Save</button>
   </div>`;

  content.innerHTML = html;

// Toggle panels
content.querySelectorAll('.panel-section h3').forEach(h3 => {
  h3.addEventListener('click', () => {
    const section = h3.parentElement;
    section.classList.toggle('collapsed');
  });
});

  // Initialize browse buttons
  initBrowseButtons(content);

  // Initialize Use Generation Parameters checkbox toggle
  const useGenParamsCheckbox = content.querySelector('.meta-input[data-field="use_generation_params"]');
  const genParamsContainer = content.querySelector('#generation-params-container');
  if (useGenParamsCheckbox && genParamsContainer) {
    const toggleGenParams = () => {
      const show = useGenParamsCheckbox.checked;
      genParamsContainer.style.display = show ? '' : 'none';
      // Also hide/show all generation-param items
      content.querySelectorAll('.generation-param').forEach(el => {
        el.style.display = show ? '' : 'none';
      });
    };
    useGenParamsCheckbox.addEventListener('change', toggleGenParams);
    // Initial state
    toggleGenParams();
  }

  // Initialize benchmark platform/backend dropdowns with model's configured values
  const benchPlatformSelect = content.querySelector(`#bench-platform-${modelSafeId}`);
  const benchBackendSelect = content.querySelector(`#bench-backend-${modelSafeId}`);
  if (benchPlatformSelect && data.llama_cpp_platform) {
    benchPlatformSelect.value = data.llama_cpp_platform;
  }
  if (benchBackendSelect && data.llama_cpp_backend) {
    benchBackendSelect.value = data.llama_cpp_backend;
  }

  // Show overthinking settings only when the feature is enabled.
  const overthinkingEnabledCheckbox = content.querySelector('.meta-input[data-field="overthinking_penalty_enabled"]');
  const overthinkingSettings = content.querySelector('#overthinking-penalty-settings');
  if (overthinkingEnabledCheckbox && overthinkingSettings) {
    const toggleOverthinkingSettings = () => {
      overthinkingSettings.style.display = overthinkingEnabledCheckbox.checked ? '' : 'none';
    };
    overthinkingEnabledCheckbox.addEventListener('change', toggleOverthinkingSettings);
    toggleOverthinkingSettings();
  }

  // Reset to Default Parameters button handler
  const resetBtn = content.querySelector('#resetPropsToDefaultsBtn');
  if (resetBtn) {
    resetBtn.addEventListener('click', async () => await resetPropertiesToDefaults(content, modelName));
  }

  /**
   * Reset all properties panel fields to their default values
   * @param {HTMLElement} content - The panel content container
   * @param {string} modelName - The model name (used for slot paths)
   */
  async function resetPropertiesToDefaults(content, modelName) {
    // Default values from config.py DEFAULTS
    const defaults = {
      // Basic Configuration
      'port': 9931,
      'bind_host': '0.0.0.0',
      'reuse_port': true,
      'log_verbosity': 4,
      'llama_cpp_platform': 'auto',
      'llama_cpp_backend': 'auto',
      
      // Performance & Threading
      'threads': 16,
      'threads_batch': 16,
      'timeout': 3600,
      'parallel': '1',
      'ubatch_size': 4096,
      'batch_size': 32768,
      
      // Memory Management
      'load_mode': 'auto',
      'numa': true,
      'numa_value': 'distribute',
       'cpu_affinity': 'auto',
       'cpu_strict': true,
       // Memory Management (extended)
       'lazy_mode': 'auto',
       'ple': '',
       
       // GPU & Acceleration
      'gpu_layers': 99,
      'cpu_moe': false,
      'n_cpu_moe': 0,
      'moe_cache_mib': 0,
'moe_cache_fit': false,
'moe_cache_cpu_share': 0.0,
'fit': 'on',
'fit_target': '1024',
      'flash_attn': 'on',
      
      // KV Cache
      'cache_type_k': 'f16',
      'cache_type_v': 'f16',
      
      // Context & RoPE/YaRN
      'ctx_size': 131072,
      'rope_freq_base': 10000.0,
      'rope_freq_scale': 1.0,
      'rope_scaling_type': 'none',
      'rope_scale': 1.0,
      'yarn_orig_ctx': 0,
      'yarn_ext_factor': -1.0,
      'yarn_attn_factor': 1.0,
      'yarn_beta_slow': 1.0,
      'yarn_beta_fast': 32.0,
      
      // Speculative Decoding
      'spec_type': 'ngram-mod',
      'spec_draft_model': '',
      'spec_draft_hf_repo': '',
      'spec_draft_n_max': 8,
      'spec_draft_n_min': 3,
      'spec_draft_p_split': 0.10,
      'spec_draft_p_min': 0.00,
      'spec_draft_ngl': 'auto',
      'spec_draft_temp': 0.0,
      'spec_draft_top_p': 1.0,
      'spec_draft_min_p': 0.0,
      'spec_draft_typical': 1.0,
      'spec_ngram_size_n': 12,
      'spec_ngram_size_m': 48,
      'spec_ngram_min_hits': 1,
      'spec_ngram_mod_n_match': 24,
      'spec_ngram_mod_n_min': 48,
      'spec_ngram_mod_n_max': 64,
      'spec_draft_type_k': 'f16',
      'spec_draft_type_v': 'f16',
      
      // Warmup
      'warmup_enabled': false,
      'warmup_message': '// TODO: add two numbers def add(a, b):',
      'warmup_max_tokens': 10,
      
      // Slot KV Cache Persistence
      'slot_save_path': `./data/${modelName}/slots`,
      'cache_reuse': 32768,
      'keep': 32768,
      'swa_full': false,
      
      // Custom model start parameter string
      'custom_model_start_param': '',
      
      // Chat template
      'chat_template_file': '',
      
      // Multimodal projector
      'mmproj': '',
      'mmproj_auto': true,
      'mmproj_offload': true,
      'mmproj_model': false,
      'ngram_table_model': false,
      
      // Generation / Sampling parameters
      'use_generation_params': false,
      'temperature': 0.7,
      'top_k': 40,
      'top_p': 0.9,
      'min_p': 0.05,
      'repeat_penalty': 1.1,
      'presence_penalty': 0.0,
      'reasoning': 'auto',
      'reasoning_effort': 'default',
      'reasoning_budget': -1,
      'reasoning_budget_message': '',

      // Overthinking logit penalty
      'overthinking_penalty_enabled': false,
      'overthinking_penalty_words': [
        ' perhaps', ' maybe', ' wait', ' Wait', ' actually',
        ' hold', ' Hmm', ' hmm', ' Alternatively', ' alternatively',
        ' However', ' however', ' instead', ' Instead', ' But',
        ' but', ' though', ' although', ' yet', ' rather',
        ' unless', ' otherwise', ' nonetheless', ' nevertheless', ' regardless',
        ' still', ' anyway', ' Or', ' or', ' either',
        ' whether', ' uncertain', ' unsure', ' possibly', ' might',
        ' could', ' another', ' different', ' reconsider', ' rethink',
        ' backtrack', ' retry', ' revisit', ' doubt', ' confused',
        ' wrong', ' mistake', ' error', ' incorrect',
      ],
      'overthinking_penalty_bias': -2.0,
      
      // Intel/AMD GPU Options
      'sycl': false,
      'grp_attn': false,
      'grp_attn_n': 8,
      
      // Mnemonic Proxy
      'mnemonic_proxy.enabled': false,
      'mnemonic_proxy.port': 8096,
      'mnemonic_proxy.data_dir': `./data/${modelName}`,
      'mnemonic_proxy.slot_dir': `./data/${modelName}/slots`,
      'mnemonic_proxy.tokenizer_path': '',
      // mnemonic_proxy.config_override will be fetched from API
      'mnemonic_proxy.mcp_enabled': false,
      'mnemonic_proxy.mcp_port': 8133,
    };
    
    // Fetch mnemonic default config override from API
    let mnemonicConfigOverride = {"mask_anchor": true, "autosave": true, "window_estimate_slack": 0.15};
    try {
      const resp = await fetch('/api/mnemonic-default-config-override');
      if (resp.ok) {
        mnemonicConfigOverride = await resp.json();
      }
    } catch (e) {
      console.warn('Failed to fetch mnemonic default config, using fallback:', e);
    }
    
    // Set each field to its default value
    Object.entries(defaults).forEach(([field, value]) => {
      const input = content.querySelector(`.meta-input[data-field="${field}"]`);
      if (input) {
        if (input.type === 'checkbox') {
          input.checked = value;
        } else if (input.multiple) {
          // Handle multi-select (spec_type)
          const values = Array.isArray(value) ? value : String(value).split(',').map(v => v.trim());
          Array.from(input.options).forEach(opt => {
            opt.selected = values.includes(opt.value);
          });
        } else if (input.tagName === 'SELECT') {
          input.value = value;
        } else if (field === 'overthinking_penalty_words') {
          input.value = value.join('\n');
        } else if (input.tagName === 'TEXTAREA') {
          input.value = JSON.stringify(value, null, 2);
        } else {
          input.value = value;
        }
      }
    });
    
    // Set mnemonic proxy config override from fetched API
    const mnemonicConfigTextarea = content.querySelector('.meta-input[data-field="mnemonic_proxy.config_override"]');
    if (mnemonicConfigTextarea) {
      mnemonicConfigTextarea.value = JSON.stringify(mnemonicConfigOverride, null, 2);
    }
    
    // Trigger change event for Use Generation Parameters to update visibility
    const useGenParamsCheckbox = content.querySelector('.meta-input[data-field="use_generation_params"]');
    if (useGenParamsCheckbox) {
      useGenParamsCheckbox.dispatchEvent(new Event('change'));
    }
    
    // Trigger change event for CPU MoE to update N CPU MoE visibility
    const cpuMoeCheckbox = content.querySelector('.meta-input[data-field="cpu_moe"]');
    if (cpuMoeCheckbox) {
      cpuMoeCheckbox.dispatchEvent(new Event('change'));
    }

    const overthinkingEnabledCheckbox = content.querySelector('.meta-input[data-field="overthinking_penalty_enabled"]');
    if (overthinkingEnabledCheckbox) {
      overthinkingEnabledCheckbox.dispatchEvent(new Event('change'));
    }
    
    logHtml('<b>Properties reset to default parameters</b>', 'green');
  }

  // Initialize CPU MoE checkbox toggle (shows/hides N CPU MoE field and MoE Cache field)
  const cpuMoeCheckbox = content.querySelector('.meta-input[data-field="cpu_moe"]');
  const nCpuMoeRow = content.querySelector('#n-cpu-moe-row');
  const moeCacheMibRow = content.querySelector('#moe-cache-mib-row');
  const moeCacheCpuShareRow = content.querySelector('#moe-cache-cpu-share-row');
  if (cpuMoeCheckbox && nCpuMoeRow && moeCacheMibRow && moeCacheCpuShareRow) {
    const toggleCpuMoe = () => {
      const cpuMoeChecked = cpuMoeCheckbox.checked;
      const nCpuMoeInput = content.querySelector('.meta-input[data-field="n_cpu_moe"]');
      const nCpuMoeVal = nCpuMoeInput ? parseInt(nCpuMoeInput.value, 10) || 0 : 0;
      const showNcpuMoe = !cpuMoeChecked; // Show n_cpu_moe when cpu_moe is FALSE
      const showMoeCache = cpuMoeChecked || nCpuMoeVal > 0; // Show moe_cache_mib when cpu_moe is TRUE or n_cpu_moe > 0
      nCpuMoeRow.style.display = showNcpuMoe ? '' : 'none';
      moeCacheMibRow.style.display = showMoeCache ? '' : 'none';
      moeCacheCpuShareRow.style.display = showMoeCache ? '' : 'none';
    };
    cpuMoeCheckbox.addEventListener('change', toggleCpuMoe);
    // Also listen for changes to n_cpu_moe to update moe_cache_mib visibility
    const nCpuMoeInput = content.querySelector('.meta-input[data-field="n_cpu_moe"]');
    if (nCpuMoeInput) {
      nCpuMoeInput.addEventListener('input', toggleCpuMoe);
      nCpuMoeInput.addEventListener('change', toggleCpuMoe);
    }
    // Initial state
    toggleCpuMoe();
  }

  // Reset Generation Parameters button handler
  const resetGenParamsBtn = document.getElementById(`reset-gen-params-${modelSafeId}`);
  if (resetGenParamsBtn) {
    resetGenParamsBtn.addEventListener("click", () => {
      // Clear all generation parameter inputs (empty = use server defaults)
      const genParamFields = [
        "temperature", "top_k", "top_p", "min_p", 
        "repeat_penalty", "presence_penalty",
        "reasoning_budget", "reasoning_budget_message"
      ];
      genParamFields.forEach(field => {
        const input = content.querySelector(`.meta-input[data-field="${field}"]`);
        if (input) {
          input.value = "";
        }
      });
      // Reset dropdowns to server defaults
      const reasoningSelect = content.querySelector(`.meta-input[data-field="reasoning"]`);
      if (reasoningSelect) reasoningSelect.value = "auto";
      const reasoningEffortSelect = content.querySelector(`.meta-input[data-field="reasoning_effort"]`);
      if (reasoningEffortSelect) reasoningEffortSelect.value = "default";
    });
  }

  // Attach meta input listeners (no auto-save - values collected on Save)
  content.closest(".properties-panel").dataset.modelName = modelName;

  // Save button handler
  const saveBtn = document.getElementById(`meta-save-${modelSafeId}`);
  if (saveBtn) {
    saveBtn.addEventListener("click", async () => {
      const panel = document.getElementById("properties-panel");
      const model = panel.dataset.modelName;
      if (!model) return;

      const payload = { model };
      let hasChanges = false;
      const mnemonicProxyFields = {};

      content.querySelectorAll(".meta-input").forEach((input) => {
        const field = input.dataset.field;
        let value;
        if (input.multiple) {
          // Handle multi-select: get all selected options
          value = Array.from(input.selectedOptions).map(opt => opt.value).join(",");
        } else if (input.type === "checkbox") {
          value = input.checked;
        } else {
          value = input.value;
        }
        if (field === "overthinking_penalty_words") {
          // Preserve leading/trailing spaces: they are part of the token string.
          value = value.split(/\r?\n/).filter(word => word.trim().length > 0);
        }
        const numericFields = [
          "threads", "threads_batch", "timeout",
          "ubatch_size", "gpu_layers", "batch_size",
          "ctx_size", "rope_freq_base", "rope_freq_scale",
          "rope_scale", "yarn_orig_ctx", "yarn_ext_factor",
          "yarn_attn_factor", "yarn_beta_slow", "yarn_beta_fast",
          "spec_draft_n_max", "spec_draft_n_min", "spec_draft_p_split",
          "spec_draft_p_min", "spec_ngram_size_n", "spec_ngram_size_m",
          "spec_ngram_min_hits",
          "spec_ngram_mod_n_match", "spec_ngram_mod_n_min", "spec_ngram_mod_n_max",
          "grp_attn_n",
          "rating_speed", "rating_coding",
          // MoE CPU offloading
          "n_cpu_moe",
          // Generation / Sampling parameters
          "temperature", "top_k", "top_p", "min_p",
          "repeat_penalty", "presence_penalty",
          "reasoning_budget", "overthinking_penalty_bias",
          // Mnemonic Proxy numeric fields
          "mnemonic_proxy.port", "mnemonic_proxy.mcp_port"
        ];
        if (numericFields.includes(field)) {
          // If empty string, treat as null (to clear the field)
          value = value === "" ? null : Number(value);
        }

        // Handle mnemonic_proxy nested object fields
        if (field.startsWith("mnemonic_proxy.")) {
          const subField = field.substring("mnemonic_proxy.".length);
          const originalMP = window.originalModelMeta?.mnemonic_proxy || {};
          const originalValue = originalMP[subField];
          
          // Special handling for config_override (JSON)
          if (subField === "config_override") {
            try {
              value = value ? JSON.parse(value) : {};
            } catch (e) {
              console.warn("Invalid JSON in config_override:", e);
              value = {};
            }
          }
          
          // Always collect the current value from UI for mnemonic_proxy fields
          mnemonicProxyFields[subField] = value;
          
          const isChanged = JSON.stringify(value) !== JSON.stringify(originalValue);
          if (isChanged) {
            hasChanges = true;
          }
          return; // Skip normal field processing
        }

        // Only include changed values
        const originalValue = window.originalModelMeta?.[field];
        // For parallel field, compare as strings since it can be "auto" or numeric
        const isChanged = field === "parallel"
          ? String(value) !== String(originalValue)
          : field === "overthinking_penalty_words"
            ? JSON.stringify(value) !== JSON.stringify(originalValue)
            : value !== originalValue;
        
        // For generation parameters:
        // - Empty string/null means "use server default" - send null to clear the field
        // - Only include if changed (including clearing a previously set value)
        const genParamFields = ["temperature", "top_k", "top_p", "min_p", "repeat_penalty", "presence_penalty", "reasoning", "reasoning_effort", "reasoning_budget", "reasoning_budget_message"];
        const isGenParam = genParamFields.includes(field);
        const isGenParamCleared = isGenParam && (value === "" || value === null);
        
        if (isChanged) {
          // For cleared generation params, send null to delete the field
          payload[field] = isGenParamCleared ? null : value;
          hasChanges = true;
        }
      });

      // Add mnemonic_proxy object if any fields changed
      if (Object.keys(mnemonicProxyFields).length > 0) {
        payload.mnemonic_proxy = mnemonicProxyFields;
      }

      if (!hasChanges) {
        alert("No changes to save");
        return;
      }

      // Check if model is currently running
      const running = data.status && data.status.startsWith("running");

      saveBtn.disabled = true;
      saveBtn.textContent = "Saving…";

      try {
        const resp = await fetch("/api/update-model-meta", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          const err = await resp.json().catch(() => ({}));
          alert(`Error saving changes: ${err.error || "unknown"}`);
        } else {
          // Update original values - deep merge for mnemonic_proxy to preserve unchanged fields
          if (payload.mnemonic_proxy && window.originalModelMeta.mnemonic_proxy) {
            window.originalModelMeta.mnemonic_proxy = {
              ...window.originalModelMeta.mnemonic_proxy,
              ...payload.mnemonic_proxy
            };
            // Remove mnemonic_proxy from payload so it doesn't get shallow-merged again
            const { mnemonic_proxy, ...restPayload } = payload;
            Object.assign(window.originalModelMeta, restPayload);
          } else {
            Object.assign(window.originalModelMeta, payload);
          }
          
          // Force refresh models cache by re-reading models.json
          try {
            const refreshResp = await fetch("/api/refresh-models", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
            });
            if (refreshResp.ok) {
              const refreshData = await refreshResp.json();
              if (refreshData.status === "refreshed") {
                console.log("Models cache refreshed:", refreshData.count, "models loaded");
              } else {
                console.warn("Models cache refresh returned unexpected status:", refreshData);
              }
            } else {
              const err = await refreshResp.json().catch(() => ({}));
              console.warn("Failed to refresh models cache:", err.error || "unknown");
            }
          } catch (refreshErr) {
            console.warn("Failed to refresh models cache:", refreshErr);
          }

          // If model is running, ask if user wants to restart with new settings
          if (running) {
            const shouldRestart = confirm(
              "Changes saved successfully.\n\n" +
              "The model is currently running. Some changes (like threads, GPU layers, context size, " +
              "KV cache settings, etc.) require a restart to take effect.\n\n" +
              "Do you want to restart the model now with the new settings?\n\n" +
              "Note: Slot persistence (slot_save_path, cache_reuse) will be preserved if configured."
            );
            
            if (shouldRestart) {
              saveBtn.disabled = true;
              saveBtn.textContent = "Restarting…";
              
              try {
                // Stop the model
                const stopResp = await fetch("/api/stop", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ model }),
                });
                const stopData = await stopResp.json();
                if (!stopResp.ok || !stopData.success) {
                  throw new Error(stopData.error || "Failed to stop model");
                }
                
                // Wait a bit for the model to fully stop
                await new Promise(resolve => setTimeout(resolve, 1500));
                
                // Start the model with new settings
                const startResp = await fetch("/api/start", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ model }),
                });
                const startData = await startResp.json();
                if (!startResp.ok) {
                  throw new Error(startData.error || "Failed to start model");
                }
                
                alert("Model restarted successfully with new settings!");
                // Refresh the UI to show updated status in both panel and tile grid
                if (typeof refresh === "function") {
                  await refresh(false);
                }
              } catch (restartErr) {
                console.error("Failed to restart model:", restartErr);
                alert(`Model changes saved, but restart failed: ${restartErr.message}\n\nYou can manually start the model from the panel.`);
                // Still refresh UI to show current state
                if (typeof refresh === "function") {
                  try { await refresh(false); } catch (e) { console.warn("Refresh after restart failure:", e); }
                }
              } finally {
                saveBtn.disabled = false;
                saveBtn.textContent = "Save";
              }
            } else {
              alert("Changes saved successfully. Restart the model manually for changes to take effect.");
              // Still refresh the UI to show updated values
              if (typeof refresh === "function") {
                try { await refresh(false); } catch (e) { console.warn("Refresh after save:", e); }
              }
            }
          } else {
            alert("Changes saved successfully");
            // Auto-refresh model configuration to reflect changes
            if (typeof refresh === "function") {
              try { await refresh(false); } catch (e) { console.warn("Refresh after save:", e); }
            }
          }
        }
      } catch (err) {
        console.error("Failed to update meta", err);
        alert("Network error while saving");
      } finally {
        if (saveBtn.textContent === "Saving…" || saveBtn.textContent === "Restarting…") {
          saveBtn.disabled = false;
          saveBtn.textContent = "Save";
        }
      }
    });
  }

  // Cancel button handler
  const cancelBtn = document.getElementById(`meta-cancel-${modelSafeId}`);
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      // Restore original values in the form
      content.querySelectorAll(".meta-input").forEach((input) => {
        const field = input.dataset.field;
        const originalValue = window.originalModelMeta?.[field];
        if (originalValue !== undefined) {
          if (input.type === "checkbox") {
            input.checked = originalValue;
          } else if (input.tagName === "SELECT") {
            input.value = originalValue;
          } else {
            input.value = originalValue;
          }
        }
      });
    });
  }

  // Refresh config override button handler
  const refreshConfigOverrideBtn = content.querySelector(".refresh-config-override");
  if (refreshConfigOverrideBtn) {
    refreshConfigOverrideBtn.addEventListener("click", async () => {
      const btn = refreshConfigOverrideBtn;
      const originalText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Loading…";
      try {
        const resp = await fetch("/api/mnemonic-default-config-override");
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const defaultConfig = await resp.json();
        const textarea = content.querySelector('.meta-input[data-field="mnemonic_proxy.config_override"]');
        if (textarea) {
          textarea.value = JSON.stringify(defaultConfig, null, 2);
        }
        btn.textContent = "Refreshed!";
        setTimeout(() => {
          btn.textContent = originalText;
          btn.disabled = false;
        }, 1500);
      } catch (err) {
        console.error("Failed to load default config override:", err);
        alert("Failed to load default config override: " + err.message);
        btn.textContent = originalText;
        btn.disabled = false;
      }
    });
  }

  // Attach generate config button listener
  const configBtn = document.getElementById(`generate-config-${modelSafeId}`);
  if (configBtn) {
    configBtn.addEventListener("click", () => {
      // Read current mmproj value from UI input (may have been changed but not saved yet)
      const mmprojInput = content.querySelector('.meta-input[data-field="mmproj"]');
      const mmprojAutoInput = content.querySelector('.meta-input[data-field="mmproj_auto"]');
      const mmprojOffloadInput = content.querySelector('.meta-input[data-field="mmproj_offload"]');
      const currentData = { ...data };
      if (mmprojInput) currentData.mmproj = mmprojInput.value;
      if (mmprojAutoInput) currentData.mmproj_auto = mmprojAutoInput.checked;
      if (mmprojOffloadInput) currentData.mmproj_offload = mmprojOffloadInput.checked;
      openAgentConfigModal(currentData, modelName);
    });
  }

  // Attach Open in Archive Browser button listener
  const openArchiveBtn = document.getElementById(`open-archive-browser-${modelSafeId}`);
  if (openArchiveBtn) {
    openArchiveBtn.addEventListener("click", () => {
      if (window.ArchiveBrowser) {
        window.ArchiveBrowser.open(modelName);
      }
    });
  }

  // Toggle Archive Browser button visibility based on proxy enabled checkbox
  const proxyEnabledCheckbox = content.querySelector('.meta-input[data-field="mnemonic_proxy.enabled"]');
  const archiveBtnContainer = document.getElementById(`archive-browser-btn-container`);
  if (proxyEnabledCheckbox && archiveBtnContainer) {
    const toggleArchiveBtn = () => {
      archiveBtnContainer.style.display = proxyEnabledCheckbox.checked ? '' : 'none';
    };
    proxyEnabledCheckbox.addEventListener('change', toggleArchiveBtn);
    // Initial state
    toggleArchiveBtn();
  }

  // Attach optimize settings button listener (Empirical Benchmarks)
  const optimizeBtn = document.getElementById(`optimize-settings-${modelSafeId}`);
  if (optimizeBtn) {
    optimizeBtn.addEventListener("click", async () => {
      await runOptimization(modelName, modelSafeId, content, true);
    });
  }

  // Attach quick optimize button listener (Heuristics)
  const quickOptimizeBtn = document.getElementById(`quick-optimize-${modelSafeId}`);
  if (quickOptimizeBtn) {
    quickOptimizeBtn.addEventListener("click", async () => {
      await runOptimization(modelName, modelSafeId, content, false);
    });
  }

  // Attach view history button listener
  const viewHistoryBtn = document.getElementById(`view-history-${modelSafeId}`);
  if (viewHistoryBtn) {
    viewHistoryBtn.addEventListener("click", async () => {
      await viewHistoricalBenchmarks(modelName, modelSafeId);
    });
  }

  // Attach deep sweep button listener
  const deepSweepBtn = document.getElementById(`deep-sweep-${modelSafeId}`);
  if (deepSweepBtn) {
    deepSweepBtn.addEventListener("click", async () => {
      await runDeepSweep(modelName, modelSafeId, content);
    });
  }

  // Attach schedule benchmark button listener
  const scheduleBenchmarkBtn = document.getElementById(`schedule-benchmark-${modelSafeId}`);
  const scheduleConfigDiv = document.getElementById(`schedule-config-${modelSafeId}`);
  const closeScheduleConfigBtn = document.getElementById(`close-schedule-config-${modelSafeId}`);
  const scheduleCancelBtn = document.getElementById(`schedule-cancel-${modelSafeId}`);
  const scheduleSaveBtn = document.getElementById(`schedule-save-${modelSafeId}`);
  const scheduledBenchmarksDiv = document.getElementById(`scheduled-benchmarks-${modelSafeId}`);
  const scheduledListDiv = document.getElementById(`scheduled-list-${modelSafeId}`);
  const refreshScheduledBtn = document.getElementById(`refresh-scheduled-${modelSafeId}`);

  if (scheduleBenchmarkBtn && scheduleConfigDiv) {
    scheduleBenchmarkBtn.addEventListener("click", () => {
      scheduleConfigDiv.style.display = scheduleConfigDiv.style.display === "none" ? "block" : "none";
      if (scheduleConfigDiv.style.display === "block") {
        // Initialize datetime-local with current time + 5 minutes
        const now = new Date();
        now.setMinutes(now.getMinutes() + 5);
        const scheduleDatetimeInput = document.getElementById(`schedule-datetime-${modelSafeId}`);
        if (scheduleDatetimeInput) {
          scheduleDatetimeInput.value = now.toISOString().slice(0, 16);
        }
        // Populate timezone dropdown
        populateTimezoneDropdown(`schedule-timezone-${modelSafeId}`);
        // Load scheduled benchmarks
        loadScheduledBenchmarks(modelName, modelSafeId);
        scheduledBenchmarksDiv.style.display = "block";
      }
    });
  }

  if (closeScheduleConfigBtn && scheduleConfigDiv) {
    closeScheduleConfigBtn.addEventListener("click", () => {
      scheduleConfigDiv.style.display = "none";
    });
  }

  if (scheduleCancelBtn && scheduleConfigDiv) {
    scheduleCancelBtn.addEventListener("click", () => {
      scheduleConfigDiv.style.display = "none";
    });
  }

  if (scheduleSaveBtn) {
    scheduleSaveBtn.addEventListener("click", async () => {
      await saveScheduledBenchmark(modelName, modelSafeId, content);
    });
  }

  if (refreshScheduledBtn) {
    refreshScheduledBtn.addEventListener("click", () => {
      loadScheduledBenchmarks(modelName, modelSafeId);
    });
  }

  // Phase badge icons and labels (shared)
  const phaseIcons = {
    "initializing": "⏳",
    "warmup": "🔥",
    "benchmarking": "⚡",
    "batched_bench": "📊",
    "deep_sweep": "🔬",
    "complete": "✅",
    "cancelled": "❌",
    "idle": "⏸️",
  };
  const phaseLabels = {
    "initializing": "Initializing",
    "warmup": "Warmup",
    "benchmarking": "Benchmarking",
    "batched_bench": "Batched Bench",
    "deep_sweep": "Deep Sweep",
    "complete": "Complete",
    "cancelled": "Cancelled",
    "idle": "Idle",
  };
  
  function formatConfig(config) {
    if (!config || Object.keys(config).length === 0) return "";
    const parts = [];
    if (config.n_gpu_layers !== undefined) parts.push(`ngl=${config.n_gpu_layers}`);
    if (config.gpu_layers !== undefined) parts.push(`ngl=${config.gpu_layers}`);
    if (config.batch_size !== undefined) parts.push(`batch=${config.batch_size}`);
    if (config.threads !== undefined) parts.push(`threads=${config.threads}`);
    if (config.cache_type_k !== undefined) parts.push(`cache=${config.cache_type_k}`);
    if (config.ctx_size !== undefined) parts.push(`ctx=${config.ctx_size}`);
    return parts.join(", ");
  }
  
  function updatePhaseBadges(phaseBadgesEl, phase) {
    if (!phaseBadgesEl) return;
    const icon = phaseIcons[phase] || "⏳";
    const label = phaseLabels[phase] || phase;
    phaseBadgesEl.innerHTML = `<span style="display: inline-flex; align-items: center; gap: 0.25rem; padding: 0.15rem 0.5rem; border-radius: 3px; background: var(--surface2); border: 1px solid var(--surface3); font-size: 0.65rem; font-weight: 600;">${icon} ${label}</span>`;
  }

  /**
   * Populate timezone dropdown with common timezones
   * @param {string} selectId - ID of the select element
   */
  function populateTimezoneDropdown(selectId) {
    const select = document.getElementById(selectId);
    if (!select) return;

    const timezones = [
      { value: "local", label: "Local System Time" },
      { value: "UTC", label: "UTC" },
      { value: "America/New_York", label: "Eastern Time (ET)" },
      { value: "America/Chicago", label: "Central Time (CT)" },
      { value: "America/Denver", label: "Mountain Time (MT)" },
      { value: "America/Los_Angeles", label: "Pacific Time (PT)" },
      { value: "Europe/London", label: "London (GMT/BST)" },
      { value: "Europe/Paris", label: "Paris (CET/CEST)" },
      { value: "Europe/Berlin", label: "Berlin (CET/CEST)" },
      { value: "Asia/Tokyo", label: "Tokyo (JST)" },
      { value: "Asia/Shanghai", label: "Shanghai (CST)" },
      { value: "Australia/Sydney", label: "Sydney (AEST/AEDT)" },
    ];

    // Try to detect local timezone
    let localTZ = "local";
    try {
      localTZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch (e) {
      // Fallback to local
    }

    select.innerHTML = timezones.map(tz =>
      `<option value="${tz.value}" ${tz.value === localTZ ? "selected" : ""}>${tz.label}${tz.value !== "local" ? ` (${tz.value})` : ""}</option>`
    ).join("");
  }

  /**
   * Load scheduled benchmarks for a model
   * @param {string} modelName - Model name
   * @param {string} modelSafeId - Safe ID for DOM elements
   */
  async function loadScheduledBenchmarks(modelName, modelSafeId) {
    const scheduledListDiv = document.getElementById(`scheduled-list-${modelSafeId}`);
    if (!scheduledListDiv) return;

    scheduledListDiv.innerHTML = '<div style="text-align: center; color: var(--text2); padding: 1rem;">Loading...</div>';

    try {
      const resp = await fetch(`/api/benchmark-schedules?model=${encodeURIComponent(modelName)}`, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
      });

      const result = await resp.json();

      if (!resp.ok) {
        throw new Error(result.error || "Failed to load scheduled benchmarks");
      }

      renderScheduledBenchmarks(result.schedules || [], modelName, modelSafeId);
    } catch (err) {
      console.error("Failed to load scheduled benchmarks:", err);
      scheduledListDiv.innerHTML = `<div style="text-align: center; color: var(--red); padding: 1rem;">Error: ${err.message}</div>`;
    }
  }

  /**
   * Render scheduled benchmarks list
   * @param {Array} scheduled - Array of scheduled benchmark objects
   * @param {string} modelName - Model name
   * @param {string} modelSafeId - Safe ID for DOM elements
   */
  function renderScheduledBenchmarks(scheduled, modelName, modelSafeId) {
    const scheduledListDiv = document.getElementById(`scheduled-list-${modelSafeId}`);
    if (!scheduledListDiv) return;

    if (!scheduled || scheduled.length === 0) {
      scheduledListDiv.innerHTML = '<div style="text-align: center; color: var(--text2); padding: 2rem;">No scheduled benchmarks</div>';
      return;
    }

    const statusColors = {
      pending: "var(--blue)",
      running: "var(--green)",
      completed: "var(--text2)",
      failed: "var(--red)",
      cancelled: "var(--orange)",
    };

    const statusIcons = {
      pending: "⏳",
      running: "🔄",
      completed: "✅",
      failed: "❌",
      cancelled: "🚫",
    };

    scheduledListDiv.innerHTML = scheduled.map(s => {
      const nextRun = s.next_run ? new Date(s.next_run).toLocaleString() : "N/A";
      const status = s.status || "pending";
      const recurrenceLabel = s.schedule_type ? s.schedule_type.charAt(0).toUpperCase() + s.schedule_type.slice(1) : "One-time";
      const createdAt = s.created_at ? new Date(s.created_at).toLocaleString() : "N/A";
      const hasHistory = s.history && s.history.length > 0;
      const lastRun = s.last_run ? new Date(s.last_run).toLocaleString() : "Never";
      const runCount = s.run_count || 0;

      return `
        <div class="scheduled-benchmark-item" data-schedule-id="${s.schedule_id}" style="
          display: flex; flex-direction: column; gap: 0.5rem;
          padding: 0.75rem; background: var(--surface); border: 1px solid var(--surface2);
          border-radius: 6px; margin-bottom: 0.5rem;
          border-left: 3px solid ${statusColors[status] || statusColors.pending};
        ">
          <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
            <span style="font-size: 1.2rem;">${statusIcons[status] || "⏳"}</span>
            <strong style="color: ${statusColors[status] || statusColors.pending}; text-transform: capitalize;">${status}</strong>
            <span style="color: var(--text2); font-size: 0.8rem;">${recurrenceLabel}</span>
            <span style="color: var(--text2); font-size: 0.8rem;">Next: ${nextRun}</span>
            <span style="color: var(--muted); font-size: 0.7rem; margin-left: auto;">Created: ${createdAt}</span>
          </div>
          <div style="font-size: 0.75rem; color: var(--text2); font-family: monospace; padding-left: 2rem;">
            Target: ${s.target || "balanced"} | Max Duration: ${s.max_duration_sec || 0}s${s.timezone ? ` | Timezone: ${s.timezone}` : ""}
            ${s.run_when_idle ? " | Run when idle" : ""}
          </div>
          <div style="font-size: 0.7rem; color: var(--text3); padding-left: 2rem;">
            Runs: ${runCount} | Last: ${lastRun} ${hasHistory ? "| History: " + s.history.length + " entries" : ""}
          </div>
          <div style="display: flex; gap: 0.5rem; justify-content: flex-end; padding-left: 2rem;">
            ${status === "pending" ? `
              <button type="button" class="btn-danger cancel-scheduled-btn" data-schedule-id="${s.schedule_id}" style="padding: 0.25rem 0.5rem; font-size: 0.75rem;">🗑️ Cancel</button>
            ` : ""}
            <button type="button" class="btn-secondary view-scheduled-btn" data-schedule-id="${s.schedule_id}" style="padding: 0.25rem 0.5rem; font-size: 0.75rem;">👁 View Details</button>
            ${hasHistory ? `
              <button type="button" class="btn-primary view-results-btn" data-schedule-id="${s.schedule_id}" style="padding: 0.25rem 0.5rem; font-size: 0.75rem;">📊 View Results</button>
            ` : ""}
          </div>
        </div>
      `;
    }).join("");

    // Attach event listeners
    scheduledListDiv.querySelectorAll(".cancel-scheduled-btn").forEach(btn => {
      btn.addEventListener("click", async () => {
        await cancelScheduledBenchmark(modelName, modelSafeId, btn.dataset.scheduleId);
      });
    });

    scheduledListDiv.querySelectorAll(".view-scheduled-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        viewScheduledBenchmarkDetails(modelName, modelSafeId, btn.dataset.scheduleId);
      });
    });

    scheduledListDiv.querySelectorAll(".view-results-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        viewScheduledBenchmarkResults(modelName, modelSafeId, btn.dataset.scheduleId);
      });
    });
  }

  /**
   * Format the run_at time string for the given schedule type.
   * Backend expects different formats for each schedule_type:
   * - once: ISO 8601 datetime (e.g., "2026-12-08T14:30:00Z")
   * - daily: "HH:MM" (e.g., "14:30")
   * - weekly: "DAY HH:MM" where DAY is Mon,Tue,Wed,Thu,Fri,Sat,Sun (e.g., "Mon 14:30")
   * - monthly: "DD HH:MM" where DD is 1-31 (e.g., "15 14:30")
   * @param {string} isoDateTime - ISO datetime string from datetime-local input
   * @param {string} scheduleType - "once", "daily", "weekly", or "monthly"
   * @returns {string} Formatted run_at string for the backend
   */
  function formatRunAtForScheduleType(isoDateTime, scheduleType) {
    const date = new Date(isoDateTime);
    if (isNaN(date.getTime())) return isoDateTime;
    
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const timeStr = `${hours}:${minutes}`;
    
    switch (scheduleType) {
      case "once":
        // Return ISO 8601 with Z suffix
        return date.toISOString();
      case "daily":
        // Just HH:MM
        return timeStr;
      case "weekly":
        // DAY HH:MM (e.g., "Mon 14:30")
        const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
        return `${dayNames[date.getDay()]} ${timeStr}`;
      case "monthly":
        // DD HH:MM (e.g., "15 14:30")
        return `${date.getDate()} ${timeStr}`;
      default:
        return isoDateTime;
    }
}
  
  /**
   * Save a scheduled benchmark
   * @param {string} modelName - Model name
   * @param {string} modelSafeId - Safe ID for DOM elements
   * @param {HTMLElement} content - Panel content container
   */
  async function saveScheduledBenchmark(modelName, modelSafeId, content) {
    const scheduleDatetimeInput = document.getElementById(`schedule-datetime-${modelSafeId}`);
    const scheduleRecurrenceSelect = document.getElementById(`schedule-recurrence-${modelSafeId}`);
    const scheduleTimezoneSelect = document.getElementById(`schedule-timezone-${modelSafeId}`);
    const scheduleRunWhenIdleCheckbox = document.getElementById(`schedule-run-when-idle-${modelSafeId}`);
    const scheduleEnabledCheckbox = document.getElementById(`schedule-enabled-${modelSafeId}`);
    const maxDurationInput = document.getElementById(`max-duration-${modelSafeId}`);
    const targetSelect = document.getElementById(`optimize-target-${modelSafeId}`);
    const benchCurrentConfigCheckbox = document.getElementById(`bench-current-config-${modelSafeId}`);
    const scheduleConfigDiv = document.getElementById(`schedule-config-${modelSafeId}`);
    const scheduleSaveBtn = document.getElementById(`schedule-save-${modelSafeId}`);

    if (!scheduleDatetimeInput || !scheduleRecurrenceSelect || !scheduleTimezoneSelect) return;

    const scheduledTime = scheduleDatetimeInput.value;
    if (!scheduledTime) {
      alert("Please select a date and time for the scheduled benchmark.");
      return;
    }

    // Validate scheduled time is in the future
    const scheduledDate = new Date(scheduledTime);
    const now = new Date();
    if (scheduledDate <= now) {
      alert("Scheduled time must be in the future.");
      return;
    }

    // Build current config if checkbox is checked
    let currentConfig = null;
    if (benchCurrentConfigCheckbox && benchCurrentConfigCheckbox.checked) {
      currentConfig = {};
      content.querySelectorAll(".meta-input").forEach((input) => {
        const field = input.dataset.field;
        if (field) {
          let value;
          if (input.type === "checkbox") {
            value = input.checked;
          } else if (input.tagName === "SELECT") {
            value = input.value;
          } else {
            value = input.value;
            if (value !== "" && !isNaN(value)) {
              value = parseFloat(value);
            }
          }
          const fieldMap = {
            "gpu_layers": "n_gpu_layers",
            "threads_batch": "threads_batch",
            "flash_attn": "flash_attn",
            "cache_type_k": "cache_type_k",
            "cache_type_v": "cache_type_v",
            "numa": "numa",
            "numa_value": "numa_value",
            "cpu_affinity": "cpu_affinity",
            "cpu_strict": "cpu_strict",
            "batch_size": "batch_size",
            "ubatch_size": "ubatch_size",
            "threads": "threads",
            "ctx_size": "ctx_size",
            "parallel": "parallel",
            "spec_type": "spec_type",
            "spec_draft_n_max": "spec_draft_n_max",
            "cache_reuse": "cache_reuse",
            "cache_ram": "cache_ram",
            "swa_full": "swa_full",
          };
          const mappedField = fieldMap[field] || field;
          currentConfig[mappedField] = value;
        }
      });
    }

    const requestBody = {
      model: modelName,
      schedule_type: scheduleRecurrenceSelect.value,
      run_at: formatRunAtForScheduleType(scheduledTime, scheduleRecurrenceSelect.value),
      run_when_idle: scheduleRunWhenIdleCheckbox ? scheduleRunWhenIdleCheckbox.checked : false,
      enabled: scheduleEnabledCheckbox ? scheduleEnabledCheckbox.checked : true,
      max_duration_sec: parseInt(maxDurationInput.value, 10) || 0,
      optimization_target: targetSelect.value || "balanced",
      test_current_config: benchCurrentConfigCheckbox ? benchCurrentConfigCheckbox.checked : false,
      current_config: currentConfig,
    };

    // Get the "Run benchmark using currently defined property values" checkbox from scheduling section
    const scheduleCurrentConfigCheckbox = document.getElementById(`schedule-current-config-${modelSafeId}`);
    if (scheduleCurrentConfigCheckbox && scheduleCurrentConfigCheckbox.checked) {
      requestBody.test_current_config = true;
    }

    // Get platform and backend selection for benchmarking
    const benchPlatformSelect = document.getElementById(`bench-platform-${modelSafeId}`);
    const benchBackendSelect = document.getElementById(`bench-backend-${modelSafeId}`);
    if (benchPlatformSelect && benchPlatformSelect.value !== "auto") {
      requestBody.platform = benchPlatformSelect.value;
    }
    if (benchBackendSelect && benchBackendSelect.value !== "auto") {
      requestBody.backend = benchBackendSelect.value;
    }

    scheduleSaveBtn.disabled = true;
    scheduleSaveBtn.textContent = "Saving...";

    try {
      const resp = await fetch("/api/benchmark-schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      const result = await resp.json();

      if (!resp.ok) {
        throw new Error(result.error || "Failed to schedule benchmark");
      }

      alert("Benchmark scheduled successfully!");
      scheduleConfigDiv.style.display = "none";
      loadScheduledBenchmarks(modelName, modelSafeId);
    } catch (err) {
      console.error("Failed to schedule benchmark:", err);
      alert(`Failed to schedule benchmark: ${err.message}`);
    } finally {
      scheduleSaveBtn.disabled = false;
      scheduleSaveBtn.textContent = "💾 Save Schedule";
    }
  }
  
  /**
   * Save a scheduled benchmark
   const scheduleDatetimeInput = document.getElementById(`schedule-datetime-${modelSafeId}`);
    const scheduleRecurrenceSelect = document.getElementById(`schedule-recurrence-${modelSafeId}`);
    const scheduleTimezoneSelect = document.getElementById(`schedule-timezone-${modelSafeId}`);
    const scheduleRunWhenIdleCheckbox = document.getElementById(`schedule-run-when-idle-${modelSafeId}`);
    const scheduleEnabledCheckbox = document.getElementById(`schedule-enabled-${modelSafeId}`);
    const maxDurationInput = document.getElementById(`max-duration-${modelSafeId}`);
    const targetSelect = document.getElementById(`optimize-target-${modelSafeId}`);
    const benchCurrentConfigCheckbox = document.getElementById(`bench-current-config-${modelSafeId}`);
    const scheduleConfigDiv = document.getElementById(`schedule-config-${modelSafeId}`);
    const scheduleSaveBtn = document.getElementById(`schedule-save-${modelSafeId}`);

    if (!scheduleDatetimeInput || !scheduleRecurrenceSelect || !scheduleTimezoneSelect) return;

    const scheduledTime = scheduleDatetimeInput.value;
    if (!scheduledTime) {
      alert("Please select a date and time for the scheduled benchmark.");
      return;
    }

    // Validate scheduled time is in the future
    const scheduledDate = new Date(scheduledTime);
    const now = new Date();
    if (scheduledDate <= now) {
      alert("Scheduled time must be in the future.");
      return;
    }

    // Build current config if checkbox is checked
    let currentConfig = null;
    if (benchCurrentConfigCheckbox && benchCurrentConfigCheckbox.checked) {
      currentConfig = {};
      content.querySelectorAll(".meta-input").forEach((input) => {
        const field = input.dataset.field;
        if (field) {
          let value;
          if (input.type === "checkbox") {
            value = input.checked;
          } else if (input.tagName === "SELECT") {
            value = input.value;
          } else {
            value = input.value;
            if (value !== "" && !isNaN(value)) {
              value = parseFloat(value);
            }
          }
          const fieldMap = {
            "gpu_layers": "n_gpu_layers",
            "threads_batch": "threads_batch",
            "flash_attn": "flash_attn",
            "cache_type_k": "cache_type_k",
            "cache_type_v": "cache_type_v",
            "numa": "numa",
            "numa_value": "numa_value",
            "cpu_affinity": "cpu_affinity",
            "cpu_strict": "cpu_strict",
            "batch_size": "batch_size",
            "ubatch_size": "ubatch_size",
            "threads": "threads",
            "ctx_size": "ctx_size",
            "parallel": "parallel",
            "spec_type": "spec_type",
            "spec_draft_n_max": "spec_draft_n_max",
            "cache_reuse": "cache_reuse",
            "cache_ram": "cache_ram",
            "swa_full": "swa_full",
          };
          const mappedField = fieldMap[field] || field;
          currentConfig[mappedField] = value;
        }
      });
    }

    const requestBody = {
      model: modelName,
      schedule_type: scheduleRecurrenceSelect.value,
      run_at: formatRunAtForScheduleType(scheduledTime, scheduleRecurrenceSelect.value),
      run_when_idle: scheduleRunWhenIdleCheckbox ? scheduleRunWhenIdleCheckbox.checked : false,
      enabled: scheduleEnabledCheckbox ? scheduleEnabledCheckbox.checked : true,
      max_duration_sec: parseInt(maxDurationInput.value, 10) || 0,
      optimization_target: targetSelect.value || "balanced",
      test_current_config: benchCurrentConfigCheckbox ? benchCurrentConfigCheckbox.checked : false,
      current_config: currentConfig,
    };

    // Get platform and backend selection for benchmarking
    const benchPlatformSelect = document.getElementById(`bench-platform-${modelSafeId}`);
    const benchBackendSelect = document.getElementById(`bench-backend-${modelSafeId}`);
    if (benchPlatformSelect && benchPlatformSelect.value !== "auto") {
      requestBody.platform = benchPlatformSelect.value;
    }
    if (benchBackendSelect && benchBackendSelect.value !== "auto") {
      requestBody.backend = benchBackendSelect.value;
    }

    scheduleSaveBtn.disabled = true;
    scheduleSaveBtn.textContent = "Saving...";

    try {
      const resp = await fetch("/api/benchmark-schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      const result = await resp.json();

      if (!resp.ok) {
        throw new Error(result.error || "Failed to schedule benchmark");
      }

      alert("Benchmark scheduled successfully!");
      scheduleConfigDiv.style.display = "none";
      loadScheduledBenchmarks(modelName, modelSafeId);
    } catch (err) {
      console.error("Failed to schedule benchmark:", err);
      alert(`Failed to schedule benchmark: ${err.message}`);
    } finally {
      scheduleSaveBtn.disabled = false;
      scheduleSaveBtn.textContent = "💾 Save Schedule";
    }
  }

  /**
   * Cancel a scheduled benchmark
   * @param {string} modelName - Model name
   * @param {string} modelSafeId - Safe ID for DOM elements
   * @param {string} scheduleId - Schedule ID to cancel
   */
  async function cancelScheduledBenchmark(modelName, modelSafeId, scheduleId) {
    if (!confirm("Are you sure you want to cancel this scheduled benchmark?")) {
      return;
    }

    try {
      const resp = await fetch("/api/benchmark-schedule/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelName, schedule_id: scheduleId }),
      });

      const result = await resp.json();

      if (!resp.ok) {
        throw new Error(result.error || "Failed to cancel scheduled benchmark");
      }

      alert("Scheduled benchmark cancelled.");
      loadScheduledBenchmarks(modelName, modelSafeId);
    } catch (err) {
      console.error("Failed to cancel scheduled benchmark:", err);
      alert(`Failed to cancel scheduled benchmark: ${err.message}`);
    }
  }

  /**
   * View scheduled benchmark details
   * @param {string} modelName - Model name
   * @param {string} modelSafeId - Safe ID for DOM elements
   * @param {string} scheduleId - Schedule ID to view
   */
  async function viewScheduledBenchmarkDetails(modelName, modelSafeId, scheduleId) {
    try {
      const resp = await fetch(`/api/benchmark-schedules/${scheduleId}`, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
      });

      const schedule = await resp.json();

      if (!resp.ok) {
        throw new Error(schedule.error || "Failed to load scheduled benchmark");
      }

      const details = `
Scheduled Benchmark Details:
- ID: ${schedule.schedule_id}
- Status: ${schedule.status}
- Recurrence: ${schedule.schedule_type || "once"}
- Next Run: ${schedule.next_run ? new Date(schedule.next_run).toLocaleString() : "N/A"}
- Timezone: ${schedule.timezone || "local"}
- Run When Idle: ${schedule.run_when_idle ? "Yes" : "No"}
- Enabled: ${schedule.enabled !== false ? "Yes" : "No"}
- Max Duration: ${schedule.max_duration_sec || 0} seconds
- Target: ${schedule.optimization_target || "balanced"}
- Run Count: ${schedule.run_count || 0}
- Last Run: ${schedule.last_run ? new Date(schedule.last_run).toLocaleString() : "Never"}
- Created: ${schedule.created_at ? new Date(schedule.created_at).toLocaleString() : "N/A"}
- Updated: ${schedule.updated_at ? new Date(schedule.updated_at).toLocaleString() : "N/A"}
- Last Run Total Duration: ${schedule.last_result?.total_duration_sec ? schedule.last_result.total_duration_sec.toFixed(1) + "s" : "N/A"}
- Last Run Benchmark Duration: ${schedule.last_result?.duration_sec ? schedule.last_result.duration_sec.toFixed(1) + "s" : "N/A"}
      `.trim();

      alert(details);
    } catch (err) {
      console.error("Failed to view scheduled benchmark details:", err);
      alert(`Failed to load details: ${err.message}`);
    }
  }

  /**
   * View scheduled benchmark results/history
   * @param {string} modelName - Model name
   * @param {string} modelSafeId - Safe ID for DOM elements
   * @param {string} scheduleId - Schedule ID to view
   */
  async function viewScheduledBenchmarkResults(modelName, modelSafeId, scheduleId) {
    try {
      const resp = await fetch(`/api/benchmark-schedules/${scheduleId}`, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
      });

      const schedule = await resp.json();

      if (!resp.ok) {
        throw new Error(schedule.error || "Failed to load scheduled benchmark");
      }

      const history = schedule.history || [];
      if (history.length === 0) {
        alert("No execution history available for this schedule.");
        return;
      }

      let details = `Scheduled Benchmark Results (${schedule.model}):\nSchedule ID: ${schedule.schedule_id}\nTotal Runs: ${history.length}\n\n`;

      // Show last 5 runs
      const recentRuns = history.slice(-5).reverse();
      recentRuns.forEach((run, idx) => {
        const date = new Date(run.timestamp * 1000).toLocaleString();
        const status = run.status || "unknown";
        const result = run.result || {};
        const configsTested = result.configs_tested || 0;
        const configsSuccessful = result.configs_successful || 0;
        const duration = result.duration_sec || 0;
        const attempt = run.attempt || 1;
        // Platform and backend from the run
        const platform = run.platform || result.platform || "N/A";
        const backend = run.backend || result.backend || "N/A";
        // Total runtime for the entire run (including warmup, etc.)
        const totalRuntime = run.total_runtime_sec || result.total_runtime_sec || duration;
        
        details += `--- Run ${history.length - idx} (${date}) ---\n`;
        details += `Status: ${status}\n`;
        details += `Platform: ${platform}\n`;
        details += `Backend: ${backend}\n`;
        details += `Configs Tested: ${configsTested} (${configsSuccessful} successful)\n`;
        details += `Benchmark Duration: ${duration.toFixed(1)}s\n`;
        details += `Total Runtime: ${totalRuntime.toFixed(1)}s\n`;
        details += `Attempt: ${attempt}\n`;
        
        if (result.optimal_settings) {
          const opt = result.optimal_settings;
          const gpuLayers = opt.n_gpu_layers || opt.gpu_layers || "N/A";
          const threads = opt.threads || "N/A";
          const batchSize = opt.batch_size || "N/A";
          details += `Best Config: GPU Layers: ${gpuLayers}, Threads: ${threads}, Batch: ${batchSize}\n`;
        }
        
        if (result.error) {
          details += `Error: ${result.error}\n`;
        }
        details += "\n";
      });

      if (history.length > 5) {
        details += `... and ${history.length - 5} more runs`;
      }

      alert(details);
    } catch (err) {
      console.error("Failed to view scheduled benchmark results:", err);
      alert(`Failed to load results: ${err.message}`);
    }
  }

  /**
   * Connect to SSE progress stream and update UI elements.
   * Returns a cleanup function to close the connection.
   * @param {string} modelName - Model name
   * @param {Object} ui - UI elements object
   * @param {Function} onComplete - Callback when stream ends (phase complete/cancelled)
   * @returns {Function} Cleanup function
   */
  function connectProgressStream(modelName, ui, onComplete) {
    const {
      progressText, progressPctEl, etaEl, progressBar,
      phaseBadgesEl, currentConfigEl, throughputEl, detailsEl
    } = ui;
    
    let eventSource = null;
    let lastProgressPhase = "";
    let isClosed = false;
    
    function handleProgress(progress) {
      if (isClosed) return;
      
      // Update progress bar
      const pct = progress.progress_pct || 0;
      if (progressBar) progressBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      if (progressPctEl) progressPctEl.textContent = `${Math.round(pct)}%`;
      
      // Update ETA
      if (etaEl && progress.eta_sec > 0) {
        const eta = progress.eta_sec;
        if (eta < 60) {
          etaEl.textContent = `ETA: ${Math.round(eta)}s`;
        } else {
          etaEl.textContent = `ETA: ${Math.round(eta / 60)}m ${Math.round(eta % 60)}s`;
        }
      } else if (etaEl) {
        etaEl.textContent = "";
      }
      
      // Update phase badge
      if (progress.phase && progress.phase !== lastProgressPhase) {
        lastProgressPhase = progress.phase;
        updatePhaseBadges(phaseBadgesEl, progress.phase);
      }
      
      // Update progress text
      if (progressText) {
        const current = progress.current_config_index || 0;
        const total = progress.total_configs || 0;
        if (total > 0) {
          progressText.textContent = `${phaseLabels[progress.phase] || progress.phase}: ${current}/${total} configs`;
        } else {
          progressText.textContent = phaseLabels[progress.phase] || progress.phase;
        }
      }
      
      // Update current config
      if (currentConfigEl && progress.current_config && Object.keys(progress.current_config).length > 0) {
        currentConfigEl.textContent = `Config: ${formatConfig(progress.current_config)}`;
      }
      
      // Update throughput (best so far)
      if (throughputEl && progress.best_result) {
        const best = progress.best_result;
        const tg = best.tg_avg || best.batched_throughput || 0;
        const pp = best.pp_avg || 0;
        const current = progress.current_result ? (progress.current_result.tg_avg || progress.current_result.batched_throughput || 0) : 0;
        if (tg > 0 || current > 0) {
          let throughputHtml = "";
          if (tg > 0) throughputHtml += `Best: ${tg.toFixed(1)} tok/s`;
          if (pp > 0 && tg > 0) throughputHtml += ` | PP: ${pp.toFixed(1)} tok/s`;
          if (current > 0) throughputHtml += ` | Current: ${current.toFixed(1)} tok/s`;
          throughputEl.innerHTML = throughputHtml;
        }
      }
      
      // Update details with elapsed time
      if (detailsEl && progress.elapsed_sec > 0) {
        detailsEl.textContent = `Elapsed: ${Math.round(progress.elapsed_sec)}s`;
      }
      
      // Check if stream should close
      if (progress.phase === "complete" || progress.phase === "cancelled" || progress.phase === "error" || progress.phase === "idle") {
        close();
        if (onComplete) onComplete(progress);
      }
    }
    
    function close() {
      if (isClosed) return;
      isClosed = true;
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    }
    
    // Create EventSource connection
    const url = `/api/benchmark-progress-stream/${encodeURIComponent(modelName)}`;
    eventSource = new EventSource(url);
    
    eventSource.onmessage = (event) => {
      try {
        const progress = JSON.parse(event.data);
        handleProgress(progress);
      } catch (e) {
        console.warn("Failed to parse SSE progress:", e);
      }
    };
    
    eventSource.onerror = (err) => {
      // EventSource automatically reconnects, but we can handle fatal errors
      if (eventSource.readyState === EventSource.CLOSED) {
        // Connection closed permanently
        close();
        if (onComplete) onComplete({ phase: "error", error: "Connection closed" });
      }
    };
    
    // Return cleanup function
    return close;
  }

  // Shared optimization logic
  async function runOptimization(modelName, modelSafeId, content, useEmpirical) {
    const statusEl = document.getElementById(`optimize-status-${modelSafeId}`);
    const progressContainer = document.getElementById(`optimize-progress-${modelSafeId}`);
    const progressText = document.getElementById(`optimize-progress-text-${modelSafeId}`);
    const progressPctEl = document.getElementById(`optimize-progress-pct-${modelSafeId}`);
    const etaEl = document.getElementById(`optimize-eta-${modelSafeId}`);
    const progressBarContainer = document.getElementById(`optimize-progress-bar-container-${modelSafeId}`);
    const progressBar = document.getElementById(`optimize-progress-bar-${modelSafeId}`);
    const phaseBadgesEl = document.getElementById(`optimize-phase-badges-${modelSafeId}`);
    const currentConfigEl = document.getElementById(`optimize-current-config-${modelSafeId}`);
    const throughputEl = document.getElementById(`optimize-throughput-${modelSafeId}`);
    const detailsEl = document.getElementById(`optimize-details-${modelSafeId}`);
    const cancelBtn = document.getElementById(`optimize-cancel-${modelSafeId}`);
    const maxDurationInput = document.getElementById(`max-duration-${modelSafeId}`);
    const targetSelect = document.getElementById(`optimize-target-${modelSafeId}`);
    const benchCurrentConfigCheckbox = document.getElementById(`bench-current-config-${modelSafeId}`);

    const btn = useEmpirical ? optimizeBtn : quickOptimizeBtn;
    btn.disabled = true;
    btn.textContent = useEmpirical ? "[Optimize] Benchmarking…" : "[Quick] Computing…";
    
    if (statusEl) {
      statusEl.textContent = "";
      statusEl.style.color = "var(--muted)";
    }
    
    // Show progress UI for empirical mode
    if (useEmpirical) {
      progressContainer.style.display = "block";
      progressBarContainer.style.display = "block";
      detailsEl.style.display = "block";
      if (phaseBadgesEl) phaseBadgesEl.style.display = "flex";
      if (currentConfigEl) currentConfigEl.style.display = "block";
      if (throughputEl) throughputEl.style.display = "block";
      progressText.textContent = "Initializing benchmark...";
      if (progressPctEl) progressPctEl.textContent = "0%";
      if (etaEl) etaEl.textContent = "";
      progressBar.style.width = "0%";
      detailsEl.textContent = "";
      if (phaseBadgesEl) phaseBadgesEl.innerHTML = "";
      if (currentConfigEl) currentConfigEl.textContent = "";
      if (throughputEl) throughputEl.textContent = "";
    }

    // Create abort controller for cancellation
    const abortController = new AbortController();
    let isCancelled = false;

    // Register Esc key handler for this benchmark
    const cancelHandler = async () => {
      // Show confirmation dialog for long-running benchmarks
      const confirmCancel = confirm(
        "Are you sure you want to cancel this benchmark?\n\n" +
        "Partial results will be saved and you can resume later."
      );
      if (!confirmCancel) return;
      
      isCancelled = true;
      progressText.textContent = "Cancelling...";
      cancelBtn.disabled = true;
      cancelBtn.textContent = "Cancelling...";
      
      // Abort the main fetch request to stop waiting for optimization response
      abortController.abort();
      
      // Signal cancellation to the server
      try {
        const resp = await fetch("/api/benchmark-cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: modelName }),
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data.success) {
            log("Benchmark cancelled on server");
            // Store partial results for potential resume
            if (data.partial_results) {
              window.lastPartialResults = data.partial_results;
              window.lastPartialModel = modelName;
            }
          } else {
            log("Failed to cancel benchmark on server: " + data.message);
          }
        } else {
          log("Failed to cancel benchmark: " + (await resp.text()));
        }
      } catch (err) {
        log("Error cancelling benchmark: " + err);
      } finally {
        // Reset cancel button text
        if (cancelBtn) {
          cancelBtn.disabled = false;
          cancelBtn.textContent = "Cancel";
        }
      }
    };

    // Setup cancel button
    if (cancelBtn) {
      cancelBtn.onclick = cancelHandler;
    }

    // Register global Esc key handler
    setActiveBenchmarkCancelHandler(cancelHandler);

    try {
      // Determine which endpoint to call
      const endpoint = useEmpirical ? "/api/benchmark-optimize" : "/api/optimize-settings";
      
      // Build request body
      const requestBody = { model: modelName };
      if (useEmpirical) {
        requestBody.max_duration_sec = parseInt(maxDurationInput.value, 10);
        if (isNaN(requestBody.max_duration_sec)) {
          requestBody.max_duration_sec = 0;
        }
        requestBody.target = targetSelect.value || "balanced";
        
        // Get platform and backend selection for benchmarking
        const benchPlatformSelect = document.getElementById(`bench-platform-${modelSafeId}`);
        const benchBackendSelect = document.getElementById(`bench-backend-${modelSafeId}`);
        if (benchPlatformSelect && benchPlatformSelect.value !== "auto") {
          requestBody.platform = benchPlatformSelect.value;
        }
        if (benchBackendSelect && benchBackendSelect.value !== "auto") {
          requestBody.backend = benchBackendSelect.value;
        }
        
        // Check if "Run benchmark using currently defined property values" is checked
        if (benchCurrentConfigCheckbox && benchCurrentConfigCheckbox.checked) {
          // Read current form values from the panel
          const currentConfig = {};
          content.querySelectorAll(".meta-input").forEach((input) => {
            const field = input.dataset.field;
            if (field) {
              let value;
              if (input.type === "checkbox") {
                value = input.checked;
              } else if (input.tagName === "SELECT") {
                value = input.value;
              } else {
                value = input.value;
                // Try to convert to number if it looks like a number
                if (value !== "" && !isNaN(value)) {
                  value = parseFloat(value);
                }
              }
              // Map field names to optimizer parameter names
              const fieldMap = {
                "gpu_layers": "n_gpu_layers",
                "threads_batch": "threads_batch",
                "flash_attn": "flash_attn",
                "cache_type_k": "cache_type_k",
                "cache_type_v": "cache_type_v",
                "numa": "numa",
                "numa_value": "numa_value",
                "cpu_affinity": "cpu_affinity",
                "cpu_strict": "cpu_strict",
                "batch_size": "batch_size",
                "ubatch_size": "ubatch_size",
                "threads": "threads",
                "ctx_size": "ctx_size",
                "parallel": "parallel",
                "spec_type": "spec_type",
                "spec_draft_n_max": "spec_draft_n_max",
                "cache_reuse": "cache_reuse",
                "cache_ram": "cache_ram",
                "swa_full": "swa_full",
              };
              const mappedField = fieldMap[field] || field;
              currentConfig[mappedField] = value;
            }
          });
          requestBody.test_current_config = true;
          requestBody.current_config = currentConfig;
        }
      }

      const fetchPromise = fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: abortController.signal,
      });

      // Connect to SSE progress stream for empirical mode
      let closeProgressStream = null;
      let streamCompleted = false;
      let finalProgress = null;
      
      if (useEmpirical) {
        const ui = {
          progressText, progressPctEl, etaEl, progressBar,
          phaseBadgesEl, currentConfigEl, throughputEl, detailsEl
        };
        
        closeProgressStream = connectProgressStream(modelName, ui, (progress) => {
          streamCompleted = true;
          finalProgress = progress;
          // If cancelled or idle (idle comes after cancellation), hide progress UI and reset cancel button
          if ((progress.phase === "cancelled" || progress.phase === "idle") && cancelBtn) {
            cancelBtn.disabled = false;
            cancelBtn.textContent = "Cancel";
            // Hide all progress UI elements
            progressContainer.style.display = "none";
            progressBarContainer.style.display = "none";
            if (phaseBadgesEl) phaseBadgesEl.style.display = "none";
            if (currentConfigEl) currentConfigEl.style.display = "none";
            if (throughputEl) throughputEl.style.display = "none";
          }
        });
      }

      const resp = await fetchPromise;
      
      // Wait for SSE stream to complete (or fallback to final poll if not using SSE)
      if (useEmpirical && !streamCompleted) {
        // Fallback: wait a bit for stream to complete
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      
      // Clean up SSE connection if still open
      if (closeProgressStream) {
        closeProgressStream();
      }
      
      const result = await resp.json();
      
      if (!resp.ok) {
        throw new Error(result.error || "Failed to optimize settings");
      }
      
      // Handle cancelled results with partial data
      if (result.cancelled) {
        const completed = result.completed_configs || 0;
        const total = result.total_configs || 0;
        const partialResults = result.partial_results || (result.benchmark_results ? { benchmark_results: result.benchmark_results } : null);
        
        if (statusEl) {
          statusEl.textContent = `Optimization cancelled - ${completed} of ${total} configs completed`;
          statusEl.style.color = "var(--orange)";
        }
        if (useEmpirical) {
          progressText.textContent = `Cancelled (${completed}/${total} completed)`;
          detailsEl.textContent = "Partial results saved. Click 'View Partial Results' to see what was completed.";
          // Hide progress container to stop spinner
          progressContainer.style.display = "none";
          // Reset cancel button
          cancelBtn.disabled = false;
          cancelBtn.textContent = "Cancel";
        }
        
        // Unregister Esc key handler
        setActiveBenchmarkCancelHandler(null);
        
        // Show modal with partial results and resume option
        if (partialResults) {
          showCancelledResultsModal(result, partialResults, completed, total, modelName, modelSafeId, useEmpirical);
        } else {
          alert(`Optimization cancelled after ${completed} of ${total} configurations.\nPartial results have been saved and can be resumed.`);
        }
        return; // Early return - don't apply settings
      }
      
      const settings = result.optimal_settings;
      const hardware = result.hardware_info || result.hardware;

      // Populate form fields with optimal settings
      let updatedCount = 0;
      content.querySelectorAll(".meta-input").forEach((input) => {
        const field = input.dataset.field;
        if (settings.hasOwnProperty(field)) {
          const value = settings[field];
          if (input.type === "checkbox") {
            input.checked = Boolean(value);
          } else if (input.tagName === "SELECT") {
            input.value = String(value);
          } else {
            input.value = value;
          }
          updatedCount++;
        }
      });

      // Note: do NOT update originalModelMeta here - save should compare
      // against the pre-optimization baseline so changes are detected

      // Build status message
      let statusMsg = "";
      if (useEmpirical) {
        const bestResult = result.benchmark_results && result.benchmark_results.length > 0 
          ? result.benchmark_results.reduce((best, r) => (r.tg_avg > best.tg_avg ? r : best), result.benchmark_results[0])
          : null;
        
        const cachedStr = result.cached ? " (cached)" : "";
        const fallbackStr = result.fallback_reason ? ` ⚠ Fallback: ${result.fallback_reason}` : "";
        const throughputStr = bestResult ? `Best: ${bestResult.tg_avg.toFixed(1)} tok/s` : "";
        const configStr = bestResult && bestResult.config ? ` (gpu_layers=${bestResult.config.n_gpu_layers || bestResult.config.gpu_layers}, batch=${bestResult.config.batch_size})` : "";
        
        statusMsg = `Empirical optimization complete${cachedStr}! ${throughputStr}${configStr}. Applied ${updatedCount} settings. Duration: ${result.duration_sec}s.${fallbackStr}`;
      } else {
        statusMsg = `Heuristic optimization complete! Applied ${updatedCount} settings based on: ${hardware.cpu_count_logical} CPUs, ${hardware.memory_total_gb}GB RAM${hardware.total_gpu_vram_gb ? `, ${hardware.total_gpu_vram_gb}GB GPU VRAM` : ""}${hardware.has_nvidia_gpu ? " (NVIDIA)" : ""}${hardware.has_amd_gpu ? " (AMD)" : ""}`;
      }

      if (statusEl) {
        statusEl.textContent = statusMsg;
        statusEl.style.color = result.fallback_reason ? "var(--orange)" : "var(--green)";
      }

      // Show summary alert with option to view full results
      if (useEmpirical && result.benchmark_results && result.benchmark_results.length > 0) {
        const viewDetails = confirm(
          `${statusMsg}\n\nClick OK to view detailed benchmark results, or Cancel to continue.`
        );
        if (viewDetails) {
          showBenchmarkResultsModal(result);
        }
      } else if (!useEmpirical) {
        alert(`Optimization complete! Applied ${updatedCount} settings. Review and click Save to persist.`);
      }
      
      // Hide progress UI on successful completion
      if (useEmpirical) {
        progressContainer.style.display = "none";
        progressBarContainer.style.display = "none";
        if (phaseBadgesEl) phaseBadgesEl.style.display = "none";
        if (currentConfigEl) currentConfigEl.style.display = "none";
        if (throughputEl) throughputEl.style.display = "none";
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel";
      }
      
        } catch (err) {
          // Clean up SSE connection on error
          if (closeProgressStream) {
            closeProgressStream();
          }
          
          console.error("Optimization failed", err);
          
          if (err.name === "AbortError" || isCancelled) {
            if (statusEl) {
              statusEl.textContent = "Optimization cancelled by user";
              statusEl.style.color = "var(--orange)";
            }
            if (useEmpirical) {
              progressText.textContent = "Cancelled";
              detailsEl.textContent = "";
              // Hide progress container and all related UI to stop spinner
              progressContainer.style.display = "none";
              progressBarContainer.style.display = "none";
              if (phaseBadgesEl) phaseBadgesEl.style.display = "none";
              if (currentConfigEl) currentConfigEl.style.display = "none";
              if (throughputEl) throughputEl.style.display = "none";
              cancelBtn.disabled = false;
              cancelBtn.textContent = "Cancel";
            }
          } else {
            if (statusEl) {
              statusEl.textContent = `Error: ${err.message}`;
              statusEl.style.color = "var(--red)";
            }
            if (useEmpirical) {
              progressText.textContent = `Error: ${err.message}`;
              detailsEl.textContent = "";
            }
            alert(`Optimization failed: ${err.message}`);
          }
        } finally {
          // Ensure SSE connection is closed
          if (closeProgressStream) {
            closeProgressStream();
          }
          
          // Unregister Esc key handler
          setActiveBenchmarkCancelHandler(null);
          
          btn.disabled = false;
          btn.textContent = useEmpirical ? "[Optimize] Optimize Settings (Empirical Benchmarks)" : "[Quick] Quick Optimize (Heuristics)";
          
          if (useEmpirical) {
            progressContainer.style.display = "none";
            cancelBtn.disabled = false;
            cancelBtn.textContent = "Cancel";
          }
        }
      }

  // View historical benchmarks without running new ones
  async function viewHistoricalBenchmarks(modelName, modelSafeId) {
    const btn = document.getElementById(`view-history-${modelSafeId}`);
    if (btn) {
      btn.disabled = true;
      btn.textContent = "[History] Loading…";
    }
    
    try {
      const resp = await fetch("/api/benchmark-history", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelName }),
      });
      
      const result = await resp.json();
      
      if (!resp.ok) {
        throw new Error(result.error || "Failed to load benchmark history");
      }
      
      // Show the results modal with cached data
      showBenchmarkResultsModal(result);
      
    } catch (err) {
      console.error("Failed to load benchmark history", err);
      alert(`Failed to load benchmark history: ${err.message}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "[History] View Historical Benchmark Results";
      }
    }
  }

  // Deep sweep using llama-batched-bench native sweep capability
  async function runDeepSweep(modelName, modelSafeId, content) {
    const btn = document.getElementById(`deep-sweep-${modelSafeId}`);
    const statusEl = document.getElementById(`optimize-status-${modelSafeId}`);
    const progressContainer = document.getElementById(`optimize-progress-${modelSafeId}`);
    const progressText = document.getElementById(`optimize-progress-text-${modelSafeId}`);
    const progressPctEl = document.getElementById(`optimize-progress-pct-${modelSafeId}`);
    const etaEl = document.getElementById(`optimize-eta-${modelSafeId}`);
    const progressBarContainer = document.getElementById(`optimize-progress-bar-container-${modelSafeId}`);
    const progressBar = document.getElementById(`optimize-progress-bar-${modelSafeId}`);
    const phaseBadgesEl = document.getElementById(`optimize-phase-badges-${modelSafeId}`);
    const currentConfigEl = document.getElementById(`optimize-current-config-${modelSafeId}`);
    const throughputEl = document.getElementById(`optimize-throughput-${modelSafeId}`);
    const detailsEl = document.getElementById(`optimize-details-${modelSafeId}`);
    const cancelBtn = document.getElementById(`optimize-cancel-${modelSafeId}`);
    const maxDurationInput = document.getElementById(`max-duration-${modelSafeId}`);
    const targetSelect = document.getElementById(`optimize-target-${modelSafeId}`);

    if (btn) {
      btn.disabled = true;
      btn.textContent = "[Deep Sweep] Deep Sweep Running…";
    }

    if (statusEl) {
      statusEl.textContent = "";
      statusEl.style.color = "var(--muted)";
    }

    // Show progress UI
    progressContainer.style.display = "block";
    progressBarContainer.style.display = "block";
    detailsEl.style.display = "block";
    if (phaseBadgesEl) phaseBadgesEl.style.display = "flex";
    if (currentConfigEl) currentConfigEl.style.display = "block";
    if (throughputEl) throughputEl.style.display = "block";
    progressText.textContent = "Initializing deep sweep...";
    if (progressPctEl) progressPctEl.textContent = "0%";
    if (etaEl) etaEl.textContent = "";
    progressBar.style.width = "0%";
    detailsEl.textContent = "";
    if (phaseBadgesEl) phaseBadgesEl.innerHTML = "";
    if (currentConfigEl) currentConfigEl.textContent = "";
    if (throughputEl) throughputEl.textContent = "";

    // Create abort controller for cancellation
    const abortController = new AbortController();
    let isCancelled = false;

    // Register Esc key handler for this benchmark
    const cancelHandler = async () => {
      // Show confirmation dialog for long-running benchmarks
      const confirmCancel = confirm(
        "Are you sure you want to cancel this deep sweep?\n\n" +
        "Partial results will be saved and you can resume later."
      );
      if (!confirmCancel) return;
      
      isCancelled = true;
      progressText.textContent = "Cancelling...";
      cancelBtn.disabled = true;
      cancelBtn.textContent = "Cancelling...";
      
      // Abort the main fetch request to stop waiting for optimization response
      abortController.abort();
      
      // Signal cancellation to the server
      try {
        const resp = await fetch("/api/benchmark-cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: modelName }),
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data.success) {
            log("Deep sweep cancelled on server");
            // Store partial results for potential resume
            if (data.partial_results) {
              window.lastPartialResults = data.partial_results;
              window.lastPartialModel = modelName;
            }
          } else {
            log("Failed to cancel deep sweep on server: " + data.message);
          }
        } else {
          log("Failed to cancel deep sweep: " + (await resp.text()));
        }
      } catch (err) {
        log("Error cancelling deep sweep: " + err);
      } finally {
        // Reset cancel button text
        if (cancelBtn) {
          cancelBtn.disabled = false;
          cancelBtn.textContent = "Cancel";
        }
      }
    };

    // Setup cancel button
    if (cancelBtn) {
      cancelBtn.onclick = cancelHandler;
    }

    // Register global Esc key handler
    setActiveBenchmarkCancelHandler(cancelHandler);

    try {
      // Build request body
      const requestBody = {
        model: modelName,
        max_duration_sec: parseInt(maxDurationInput.value, 10) || 0,
        target: targetSelect.value || "throughput",
      };

      // Check if "Run benchmark using currently defined property values" is checked
      const benchCurrentConfigCheckbox = document.getElementById(`bench-current-config-${modelSafeId}`);
      const useCurrentConfig = benchCurrentConfigCheckbox && benchCurrentConfigCheckbox.checked;

      // Get platform and backend selection for benchmarking
      let platformValue = null;
      let backendValue = null;

      if (useCurrentConfig) {
        // Use model's configured platform and backend from basic configuration
        // Scope to current model's panel to avoid picking up other models' dropdowns
        const basicPlatformSelect = content.querySelector('select[data-field="llama_cpp_platform"]');
        const basicBackendSelect = content.querySelector('select[data-field="llama_cpp_backend"]');
        
        // If basic config is "auto", fall back to global default
        if (basicPlatformSelect && basicPlatformSelect.value !== "auto") {
          platformValue = basicPlatformSelect.value;
        }
        if (basicBackendSelect && basicBackendSelect.value !== "auto") {
          backendValue = basicBackendSelect.value;
        }
        
        // If basic config is "auto", fall back to global default
        if (!platformValue || !backendValue) {
          const config = await fetch("/api/platform-backend-config").then(r => r.json()).catch(() => ({}));
          if (config.global_default) {
            const [globalPlatform, globalBackend] = config.global_default.split("-");
            platformValue = platformValue || globalPlatform;
            backendValue = backendValue || globalBackend;
          }
        }
      } else {
        // Use benchmarking section dropdowns
        const benchPlatformSelect = document.getElementById(`bench-platform-${modelSafeId}`);
        const benchBackendSelect = document.getElementById(`bench-backend-${modelSafeId}`);
        
        // If dropdowns are "auto", fall back to model's basic config, then global default
        if (benchPlatformSelect && benchPlatformSelect.value !== "auto") {
          platformValue = benchPlatformSelect.value;
        } else {
          // Fall back to model's basic config
          const basicPlatformSelect = content.querySelector('select[data-field="llama_cpp_platform"]');
          if (basicPlatformSelect && basicPlatformSelect.value !== "auto") {
            platformValue = basicPlatformSelect.value;
          }
        }
        
        if (benchBackendSelect && benchBackendSelect.value !== "auto") {
          backendValue = benchBackendSelect.value;
        } else {
          // Fall back to model's basic config
          const basicBackendSelect = content.querySelector('select[data-field="llama_cpp_backend"]');
          if (basicBackendSelect && basicBackendSelect.value !== "auto") {
            backendValue = basicBackendSelect.value;
          }
        }
        
        // If still not determined, fall back to global default
        if (!platformValue || !backendValue) {
          const config = await fetch("/api/platform-backend-config").then(r => r.json()).catch(() => ({}));
          if (config.global_default) {
            const [globalPlatform, globalBackend] = config.global_default.split("-");
            platformValue = platformValue || globalPlatform;
            backendValue = backendValue || globalBackend;
          }
        }
      }

      // Add platform/backend to request body if determined
      if (platformValue) requestBody.platform = platformValue;
      if (backendValue) requestBody.backend = backendValue;

      const fetchPromise = fetch("/api/benchmark-deep-sweep", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: abortController.signal,
      });

      // Connect to SSE progress stream for deep sweep
      let closeProgressStream = null;
      let streamCompleted = false;
      let finalProgress = null;
      
      const ui = {
        progressText, progressPctEl, etaEl, progressBar,
        phaseBadgesEl, currentConfigEl, throughputEl, detailsEl
      };
      
      closeProgressStream = connectProgressStream(modelName, ui, (progress) => {
        streamCompleted = true;
        finalProgress = progress;
        // If cancelled or idle (idle comes after cancellation), hide progress UI and reset cancel button
        if ((progress.phase === "cancelled" || progress.phase === "idle") && cancelBtn) {
          cancelBtn.disabled = false;
          cancelBtn.textContent = "Cancel";
          // Hide all progress UI elements
          progressContainer.style.display = "none";
          progressBarContainer.style.display = "none";
          if (phaseBadgesEl) phaseBadgesEl.style.display = "none";
          if (currentConfigEl) currentConfigEl.style.display = "none";
          if (throughputEl) throughputEl.style.display = "none";
        }
      });

      const resp = await fetchPromise;
      
      // Wait for SSE stream to complete
      if (!streamCompleted) {
        // Fallback: wait a bit for stream to complete
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      
      // Clean up SSE connection if still open
      if (closeProgressStream) {
        closeProgressStream();
      }
      
      const result = await resp.json();

      if (!resp.ok) {
        throw new Error(result.error || "Deep sweep failed");
      }
      
      // Handle cancelled results with partial data
      if (result.cancelled) {
        const completed = result.completed_configs || result.completed_runs || 0;
        const total = result.total_configs || result.total_runs || 0;
        const partialResults = result.partial_results || (result.all_results ? { benchmark_results: result.all_results } : null);
        
        if (statusEl) {
          statusEl.textContent = `Deep sweep cancelled - ${completed} of ${total} configs completed`;
          statusEl.style.color = "var(--orange)";
        }
        progressText.textContent = `Cancelled (${completed}/${total} completed)`;
        detailsEl.textContent = "Partial results saved. Click 'View Partial Results' to see what was completed.";
        
        // Unregister Esc key handler
        setActiveBenchmarkCancelHandler(null);
        
        // Show modal with partial results and resume option
        if (partialResults) {
          showCancelledResultsModal(result, partialResults, completed, total, modelName, modelSafeId, true);
        } else {
          alert(`Deep sweep cancelled after ${completed} of ${total} configurations.\nPartial results have been saved and can be resumed.`);
        }
        return; // Early return - don't apply settings
      }

      const elapsedSec = Math.floor((Date.now() - startTime) / 1000);
      progressBar.style.width = "100%";
      if (progressPctEl) progressPctEl.textContent = "100%";
      progressText.textContent = "Deep sweep complete!";
      detailsEl.textContent = `Completed ${result.completed_runs}/${result.total_runs} runs in ${elapsedSec}s`;

      // Build status message
      const bestConfig = result.best_config || {};
      const bestScore = result.best_score || 0;
      const throughputStr = bestScore > 0 ? `Best throughput: ${bestScore.toFixed(1)} tok/s` : "";
      const configStr = bestConfig ? 
        ` (ctx=${bestConfig.ctx_size}, batch=${bestConfig.batch_size}, threads=${bestConfig.threads}, cache=${bestConfig.cache_type_k})` : "";

      let statusMsg = `Deep sweep complete! ${throughputStr}${configStr}. ` +
        `${result.completed_runs}/${result.total_runs} successful. Duration: ${elapsedSec}s.`;

      if (statusEl) {
        statusEl.textContent = statusMsg;
        statusEl.style.color = result.failed_runs > 0 ? "var(--orange)" : "var(--green)";
      }

      // Show summary with option to view details
      const viewDetails = confirm(
        `${statusMsg}\n\nClick OK to view detailed sweep results, or Cancel to continue.`
      );
      if (viewDetails) {
        showDeepSweepResultsModal(result);
      }
      
      // Hide progress UI on successful completion
      progressContainer.style.display = "none";
      progressBarContainer.style.display = "none";
      if (phaseBadgesEl) phaseBadgesEl.style.display = "none";
      if (currentConfigEl) currentConfigEl.style.display = "none";
      if (throughputEl) throughputEl.style.display = "none";
      cancelBtn.disabled = false;
      cancelBtn.textContent = "Cancel";

    } catch (err) {
      // Clean up SSE connection on error
      if (closeProgressStream) {
        closeProgressStream();
      }

      console.error("Deep sweep failed", err);

      if (err.name === "AbortError" || isCancelled) {
        if (statusEl) {
          statusEl.textContent = "Deep sweep cancelled by user";
          statusEl.style.color = "var(--orange)";
        }
        progressText.textContent = "Cancelled";
        detailsEl.textContent = "";
        // Hide progress container and all related UI to stop spinner
        progressContainer.style.display = "none";
        progressBarContainer.style.display = "none";
        if (phaseBadgesEl) phaseBadgesEl.style.display = "none";
        if (currentConfigEl) currentConfigEl.style.display = "none";
        if (throughputEl) throughputEl.style.display = "none";
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel";
      } else {
        if (statusEl) {
          statusEl.textContent = `Error: ${err.message}`;
          statusEl.style.color = "var(--red)";
        }
        progressText.textContent = `Error: ${err.message}`;
        detailsEl.textContent = "";
        alert(`Deep sweep failed: ${err.message}`);
      }
    } finally {
      // Ensure SSE connection is closed
      if (closeProgressStream) {
        closeProgressStream();
      }
      
      // Unregister Esc key handler
      setActiveBenchmarkCancelHandler(null);
      
      if (btn) {
        btn.disabled = false;
        btn.textContent = "[Deep Sweep] Deep Sweep (Batched Bench)";
      }
      progressContainer.style.display = "none";
      cancelBtn.disabled = false;
      cancelBtn.textContent = "Cancel";
    }
  }

  // Modal to display deep sweep results
  async function showDeepSweepResultsModal(result) {
    // Remove existing modal if any
    const existingModal = document.getElementById("deep-sweep-results-modal");
    if (existingModal) {
      existingModal.remove();
    }

    // Create the modal element
    const modal = document.createElement("div");
    modal.id = "deep-sweep-results-modal";
    modal.className = "benchmark-modal";
    modal.style.cssText = "position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 10000;";
    document.body.appendChild(modal);

    const model = result.model || "Unknown";
    const target = result.optimization_target || "balanced";
    
    // Fetch persisted results from the benchmark history API
    try {
      const fetchPromise = fetch(`/api/benchmark-history`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      });
      const historyResponse = await fetchPromise;
      const history = await historyResponse.json();
      
      let allResults, successfulResults, failedResults, optimalSettings, optimizationTarget, elapsedSec, modelMaxContext;
      
      if (history.error) {
        console.error("Failed to fetch deep sweep history for model", model, history.error);
        // Fall back to using the transient result if history fetch fails
        allResults = result.all_results || [];
        successfulResults = allResults.filter(r => r.success);
        failedResults = allResults.filter(r => !r.success);
        optimalSettings = result.best_config || {};
        optimizationTarget = target;
        elapsedSec = result.elapsed_sec;
        modelMaxContext = result.model_max_context;
      } else {
        // Use persisted results from cache
        optimalSettings = history.optimal_settings || {};
        allResults = history.benchmark_results || [];
        successfulResults = allResults.filter(r => r.success);
        failedResults = allResults.filter(r => !r.success);
        optimizationTarget = history.optimization_target || target;
        elapsedSec = history.elapsed_sec;
        modelMaxContext = result.model_max_context;
      }
      
      // Sort by batched_throughput descending
      successfulResults.sort((a, b) => (b.batched_throughput || 0) - (a.batched_throughput || 0));
      failedResults.sort((a, b) => (b.batched_throughput || 0) - (a.batched_throughput || 0));
      
      // Calculate statistics
      const throughputValues = successfulResults.map(r => r.batched_throughput || 0).sort((a, b) => a - b);
      const bestThroughput = throughputValues.length > 0 ? throughputValues[throughputValues.length - 1] : 0;
      const worstThroughput = throughputValues.length > 0 ? throughputValues[0] : 0;
      const meanThroughput = throughputValues.length > 0 
        ? throughputValues.reduce((a, b) => a + b, 0) / throughputValues.length 
        : 0;
      const medianThroughput = throughputValues.length > 0
        ? throughputValues[Math.floor(throughputValues.length / 2)]
        : 0;
      const stdDevThroughput = throughputValues.length > 1
        ? Math.sqrt(throughputValues.reduce((sum, val) => sum + Math.pow(val - meanThroughput, 2), 0) / (throughputValues.length - 1))
        : 0;

      // Calculate latency statistics (lower is better)
      const latencyValues = successfulResults
        .map(r => r.latency_p50)
        .filter(v => v != null)
        .sort((a, b) => a - b);
      const bestLatency = latencyValues.length > 0 ? latencyValues[0] : 0;  // lowest latency = best
      const worstLatency = latencyValues.length > 0 ? latencyValues[latencyValues.length - 1] : 0;  // highest latency = worst

      // Group results by ctx_size
      const resultsByCtx = {};
      allResults.forEach(r => {
        const ctxSize = r.config?.ctx_size || 'unknown';
        if (!resultsByCtx[ctxSize]) resultsByCtx[ctxSize] = [];
        resultsByCtx[ctxSize].push(r);
      });

      // Sort ctx sizes (numeric)
      const sortedCtxSizes = Object.keys(resultsByCtx).sort((a, b) => {
        const na = parseInt(a) || 0;
        const nb = parseInt(b) || 0;
        return na - nb;
      });

      // Generate sparkline data (throughput by config index)
      const sparklineData = successfulResults.map((r, idx) => ({ x: idx, y: r.batched_throughput || 0 }));

      // Function to determine cell color class based on value relative to best/worst
      function getCellClass(value, best, worst, higherIsBetter = true) {
        if (value == null || best === worst) return '';
        const normalized = (value - worst) / (best - worst);
        if (higherIsBetter) {
          if (normalized >= 0.8) return 'cell-best';
          if (normalized >= 0.5) return 'cell-good';
          return 'cell-poor';
        } else {
          if (normalized <= 0.2) return 'cell-best';
          if (normalized <= 0.5) return 'cell-good';
          return 'cell-poor';
        }
      }

      // Function to calculate relative performance
      function getRelativePerf(value, baseline, best) {
        if (value == null || baseline == null) return '';
        const vsBaseline = ((value - baseline) / baseline) * 100;
        const vsBest = best > 0 ? ((value - best) / best) * 100 : 0;
        
        if (value === best) {
          return `<span class="relative-perf positive">+${vsBaseline.toFixed(1)}% vs baseline</span>`;
        }
        return `<span class="relative-perf negative">${vsBest.toFixed(1)}% vs best</span>`;
      }

      // Build results HTML with grouped tables
      let resultsHtml = '';
      if (allResults.length > 0) {
        // Summary stats panel
        resultsHtml += `
          <div class="benchmark-summary" style="margin-bottom: 1rem;">
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Configs Tested</span>
              <span class="benchmark-summary-value">${allResults.length}</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Successful</span>
              <span class="benchmark-summary-value">${successfulResults.length}</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Failed</span>
              <span class="benchmark-summary-value" style="color: var(--red);">${failedResults.length}</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Best Throughput</span>
              <span class="benchmark-summary-value best">${bestThroughput.toFixed(1)} tok/s</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Mean Throughput</span>
              <span class="benchmark-summary-value">${meanThroughput.toFixed(1)} tok/s</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Median Throughput</span>
              <span class="benchmark-summary-value">${medianThroughput.toFixed(1)} tok/s</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Std Dev</span>
              <span class="benchmark-summary-value">${stdDevThroughput.toFixed(1)} tok/s</span>
            </div>
          </div>
        `;

        // Toolbar with actions
        resultsHtml += `
          <div class="benchmark-modal-toolbar" style="margin-bottom: 1rem;">
            <button class="btn btn-primary" id="apply-best-settings-btn" title="Apply the best configuration to this model">
              ✨ Apply Best Settings
            </button>
            <button class="btn btn-copy" id="copy-json-btn" title="Copy all results as JSON">
              📋 Copy JSON
            </button>
            <button class="btn btn-copy" id="copy-csv-btn" title="Copy all results as CSV">
              📊 Copy CSV
            </button>
            <button class="btn btn-secondary" id="toggle-all-groups-btn" title="Expand/collapse all context size groups">
              📁 Toggle All Groups
            </button>
          </div>
        `;

        // Build grouped tables
        sortedCtxSizes.forEach((ctxSize, groupIdx) => {
          const groupResults = resultsByCtx[ctxSize];
          const groupSuccessful = groupResults.filter(r => r.success && r.batched_throughput != null);
          const groupBest = groupSuccessful.length > 0 
            ? Math.max(...groupSuccessful.map(r => r.batched_throughput || 0)) 
            : 0;
          const groupWorst = groupSuccessful.length > 0 
            ? Math.min(...groupSuccessful.map(r => r.batched_throughput || 0)) 
            : 0;

          // Sort group results by batched_throughput descending
          groupResults.sort((a, b) => (b.batched_throughput || 0) - (a.batched_throughput || 0));

          const groupId = `ctx-group-${ctxSize.replace(/[^a-zA-Z0-9]/g, '_')}`;
          
          resultsHtml += `
            <div class="ctx-group" id="${groupId}">
              <div class="ctx-group-header" data-group="${groupId}-body">
                <div>
                  <span class="ctx-group-title">Context Size: ${ctxSize}</span>
                  <span class="ctx-group-count"> (${groupResults.length} configs, ${groupSuccessful.length} successful)</span>
                  ${groupBest > 0 ? `<span class="best-config-badge">Best: ${groupBest.toFixed(1)} tok/s</span>` : ''}
                </div>
                <span class="expand-icon">▼</span>
              </div>
              <div class="ctx-group-body" id="${groupId}-body">
                <table class="benchmark-table">
                  <thead>
                    <tr>
                      <th data-sort="rank">Rank</th>
                      <th data-sort="batched_throughput" class="sort-numeric">Batched Throughput (tok/s)</th>
                      <th data-sort="pp_avg" class="sort-numeric">PP Avg</th>
                      <th data-sort="tg_avg" class="sort-numeric">TG Avg</th>
                      <th data-sort="latency_p50" class="sort-numeric">Latency P50 (ms)</th>
                      <th data-sort="ctx_size">Ctx Size</th>
                      <th data-sort="batch_size">Batch</th>
                      <th data-sort="threads">Threads</th>
                      <th data-sort="cache_type_k">Cache</th>
                      <th data-sort="parallel_sweep">Parallel Sweep</th>
                      <th data-sort="status">Status</th>
                    </tr>
                  </thead>
                  <tbody>
          `;

          groupResults.forEach((r, idx) => {
            const c = r.config || {};
            const pr = r.parallel_results || [];
            const sweepInfo = pr.length > 0 ? 
              pr.map(p => `pl=${p.parallel}:${p.throughput?.toFixed(0) || 0}`).join(", ") :
              "N/A";
            const isBest = r.success && (r.batched_throughput || 0) === groupBest && groupBest > 0;
            const rowClass = r.success ? (isBest ? 'best-row' : '') : 'failed';
            
            // Throughput cell with relative performance
            let throughputCell = 'N/A';
            let relativePerf = '';
            if (r.success && r.batched_throughput != null) {
              throughputCell = r.batched_throughput.toFixed(1);
              relativePerf = getRelativePerf(r.batched_throughput, worstThroughput, bestThroughput);
            }
            
            const throughputCellClass = r.success ? getCellClass(r.batched_throughput, bestThroughput, worstThroughput, true) : '';
            const ppCellClass = r.success ? getCellClass(r.pp_avg, bestThroughput, worstThroughput, true) : '';
            const tgCellClass = r.success ? getCellClass(r.tg_avg, bestThroughput, worstThroughput, true) : '';
            // For latency (lower is better), bestLatency is lowest, worstLatency is highest.
            // getCellClass normalization assumes best > worst, so swap for lower-is-better metrics.
            const latencyCellClass = r.success && r.latency_p50 ? getCellClass(r.latency_p50, worstLatency, bestLatency, false) : '';

            // Sparkline canvas (will be drawn after DOM insertion)
            const sparklineId = `sparkline-${groupId}-${idx}`;

            // Error tooltip for failed configs
            let statusCell = r.success 
              ? '<span style="color: var(--green);">✓</span>' 
              : `<span class="error-tooltip" data-error="${he(r.error || 'Unknown error')}" style="color: var(--red);">✗</span>`;

            resultsHtml += `
              <tr class="${rowClass}" data-config='${he(JSON.stringify(r.config || {}))}'>
                <td style="text-align: center;">${isBest ? "🥇 1" : idx + 1}</td>
                <td class="${throughputCellClass}" style="text-align: right;">${throughputCell}${relativePerf}</td>
                <td class="${ppCellClass}" style="text-align: right;">${r.success && r.pp_avg != null ? r.pp_avg.toFixed(1) : 'N/A'}</td>
                <td class="${tgCellClass}" style="text-align: right;">${r.success && r.tg_avg != null ? r.tg_avg.toFixed(1) : 'N/A'}</td>
                <td class="${latencyCellClass}" style="text-align: right;">${r.success && r.latency_p50 != null ? r.latency_p50.toFixed(1) : 'N/A'}</td>
                <td style="text-align: center;">${c.ctx_size || "N/A"}</td>
                <td style="text-align: center;">${c.batch_size || "N/A"}</td>
                <td style="text-align: center;">${c.threads || "N/A"}</td>
                <td style="text-align: center;">${c.cache_type_k || "N/A"}</td>
                <td style="text-align: center; font-size: 0.7rem;">${sweepInfo}</td>
                <td style="text-align: center;">${statusCell}</td>
              </tr>
            `;
          });

          resultsHtml += `
                  </tbody>
                </table>
              </div>
            </div>
          `;
        });
      } else {
        resultsHtml = '<p style="color: var(--muted); text-align: center; padding: 2rem;">No benchmark results available</p>';
      }

      // Build sweep config display if available
      const sweepConfigHtml = result.sweep_config ? `
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.75rem;">
          <strong>Sweep Configuration:</strong>
          <pre style="margin: 0.5rem 0; font-size: 0.7rem; max-height: 200px; overflow: auto;">${JSON.stringify(result.sweep_config, null, 2)}</pre>
        </div>
      ` : "";
      
      // Ctx groups display
      const ctxGroupsHtml = result.ctx_groups && result.ctx_groups.length > 0 ? `
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.8rem;">
          <strong>Context Groups Tested:</strong> ${result.ctx_groups.map(c => (c/1024).toFixed(0)+"k").join(" > ")}
        </div>
      ` : "";

      modal.innerHTML = `
        <div class="benchmark-modal" style="max-width: 1200px; max-height: 90vh; overflow: auto; width: 95%;">
          <div class="benchmark-modal-header">
            <h2>Deep Sweep Results: ${model}</h2>
            <button class="benchmark-modal-close" id="close-deep-sweep-modal" aria-label="Close">&times;</button>
          </div>
          <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
            <strong>Model max context:</strong> ${modelMaxContext ? (modelMaxContext/1024).toFixed(0) + "k" : "N/A"} |
            <strong>Target:</strong> ${optimizationTarget} |
            <strong>Total runs:</strong> ${allResults.length} | 
            <strong>Successful:</strong> ${successfulResults.length} | 
            <strong>Failed:</strong> ${failedResults.length} | 
            <strong>Elapsed:</strong> ${elapsedSec ? elapsedSec.toFixed(1) + "s" : "N/A"}
          </div>
          ${ctxGroupsHtml}
          <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
            <strong>Best configuration:</strong>
            <pre style="margin: 0.5rem 0; font-size: 0.75rem;">${JSON.stringify(optimalSettings, null, 2)}</pre>
          </div>
          ${sweepConfigHtml}
          <div>
            <strong>All Deep Sweep Results (${allResults.length} configurations tested):</strong>
            ${resultsHtml}
          </div>
        </div>
      `;

      // Initialize modal functionality
      initializeDeepSweepModal(modal, result, {
        successfulResults,
        failedResults,
        bestThroughput,
        worstThroughput,
        meanThroughput,
        medianThroughput,
        stdDevThroughput,
        bestLatency,
        worstLatency,
        sparklineData,
        resultsByCtx,
        sortedCtxSizes,
        optimalSettings
      });
      
    } catch (err) {
      console.error("Error fetching deep sweep history", err);
      // Fall back to using the transient result if history fetch fails
      const allResults = result.all_results || [];
      const successfulResults = allResults.filter(r => r.success);
      const failedResults = allResults.filter(r => !r.success);
      successfulResults.sort((a, b) => (b.batched_throughput || 0) - (a.batched_throughput || 0));
      
      // Simple fallback rendering
      const resultsHtml = successfulResults.length > 0 ? 
        `<table class="benchmark-table" style="width: 100%; border-collapse: collapse; font-size: 0.75rem; margin-top: 1rem;">
          <thead>
            <tr style="background: var(--surface2);">
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Rank</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Throughput (tok/s)</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">PP Avg</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">TG Avg</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Latency P50 (ms)</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Ctx Size</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Batch</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Threads</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Cache</th>
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Parallel Sweep</th>
            </tr>
          </thead>
          <tbody>
            ${successfulResults.map((r, idx) => {
              const c = r.config || {};
              const pr = r.parallel_results || [];
              const sweepInfo = pr.length > 0 ? 
                pr.map(p => `pl=${p.parallel}:${p.throughput?.toFixed(0) || 0}`).join(", ") :
                "N/A";
              const isBest = idx === 0;
              const rowStyle = isBest ? "background: rgba(0,200,0,0.1); font-weight: bold;" : "";
              return `
              <tr style="${rowStyle}">
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${isBest ? "🥇 1" : idx + 1}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${(r.batched_throughput || 0).toFixed(1)}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${(r.pp_avg || 0).toFixed(1)}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${(r.tg_avg || 0).toFixed(1)}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${r.latency_p50 ? r.latency_p50.toFixed(1) : "N/A"}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${c.ctx_size || "N/A"}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${c.batch_size || "N/A"}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${c.threads || "N/A"}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${c.cache_type_k || "N/A"}</td>
                <td style="padding: 0.4rem; border-bottom: 1px solid var(--border);">${sweepInfo}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>` : "<p>No successful results.</p>";

      const failedHtml = failedResults.length > 0 ? 
        `<div style="margin-top: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px;">
          <strong>Failed runs (${failedResults.length}):</strong>
          <ul style="margin: 0.5rem 0; font-size: 0.8rem;">
            ${failedResults.map(r => `<li>${r.config?.ctx_size || "?"}ctx/${r.config?.batch_size || "?"}b/${r.config?.threads || "?"}t/${r.config?.cache_type_k || "?"} - ${r.error || "Unknown error"}</li>`).join("")}
          </ul>
        </div>` : "";

      // Build sweep config display if available (fallback)
      const sweepConfigHtml = result.sweep_config ? `
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.75rem;">
          <strong>Sweep Configuration:</strong>
          <pre style="margin: 0.5rem 0; font-size: 0.7rem; max-height: 200px; overflow: auto;">${JSON.stringify(result.sweep_config, null, 2)}</pre>
        </div>
      ` : "";
      
      // Ctx groups display (fallback)
      const ctxGroupsHtml = result.ctx_groups && result.ctx_groups.length > 0 ? `
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.8rem;">
          <strong>Context Groups Tested:</strong> ${result.ctx_groups.map(c => (c/1024).toFixed(0)+"k").join(" > ")}
        </div>
      ` : "";

      modal.innerHTML = `
        <div class="benchmark-modal" style="max-width: 1100px; max-height: 85vh; overflow: auto; width: 95%;">
          <div class="benchmark-modal-header">
            <h2>Deep Sweep Results: ${model}</h2>
            <button class="benchmark-modal-close" id="close-deep-sweep-modal" aria-label="Close">&times;</button>
          </div>
          <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
            <strong>Model max context:</strong> ${result.model_max_context ? (result.model_max_context/1024).toFixed(0) + "k" : "N/A"} |
            <strong>Target:</strong> ${target} |
            <strong>Total runs:</strong> ${result.total_runs} | 
            <strong>Successful:</strong> ${result.completed_runs} | 
            <strong>Failed:</strong> ${result.failed_runs} | 
            <strong>Elapsed:</strong> ${result.elapsed_sec ? result.elapsed_sec.toFixed(1) + "s" : "N/A"}
          </div>
          ${ctxGroupsHtml}
          <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
            <strong>Best configuration:</strong>
            <pre style="margin: 0.5rem 0; font-size: 0.75rem;">${JSON.stringify(result.best_config || {}, null, 2)}</pre>
          </div>
          ${sweepConfigHtml}
          ${resultsHtml}
          ${failedHtml}
        </div>
      `;

      // Basic close handlers for fallback
      const closeModal = () => modal.remove();
      modal.querySelector("#close-deep-sweep-modal").onclick = closeModal;
      modal.onclick = (e) => { if (e.target === modal) closeModal(); };
      const handleEscape = (e) => {
        if (e.key === "Escape") {
          closeModal();
          document.removeEventListener("keydown", handleEscape);
        }
      };
      document.addEventListener("keydown", handleEscape);
    }
  }

  // Initialize deep sweep modal event handlers and features
  function initializeDeepSweepModal(modal, result, data) {
    const { successfulResults, failedResults, bestThroughput, worstThroughput, 
      meanThroughput, medianThroughput, stdDevThroughput, bestLatency, worstLatency,
      sparklineData, resultsByCtx, sortedCtxSizes, optimalSettings } = data;

    // Restore persisted modal position/size (modal is now in DOM)
    const persistedState = JSON.parse(localStorage.getItem('deepSweepModalState') || '{}');
    const modalContent = modal.querySelector('.benchmark-modal');
    if (modalContent && persistedState.width && persistedState.height) {
      modalContent.style.width = persistedState.width;
      modalContent.style.height = persistedState.height;
      if (persistedState.top) modalContent.style.top = persistedState.top;
      if (persistedState.left) modalContent.style.left = persistedState.left;
    }

    // Close handlers
    const closeModal = () => {
      // Persist modal state
      const modalContent = modal.querySelector('.benchmark-modal');
      if (modalContent) {
        const state = {
          width: modalContent.style.width,
          height: modalContent.style.height,
          top: modalContent.style.top,
          left: modalContent.style.left
        };
        localStorage.setItem('deepSweepModalState', JSON.stringify(state));
      }
      modal.remove();
    };

    modal.querySelector("#close-deep-sweep-modal").onclick = closeModal;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    
    // ESC key to close
    const escHandler = (e) => { if (e.key === "Escape") { closeModal(); document.removeEventListener("keydown", escHandler); }};
    document.addEventListener("keydown", escHandler);

    // Draw sparklines
    drawSparklines(modal, sparklineData, bestThroughput, worstThroughput);

    // Sortable table headers
    setupSortableTables(modal);

    // Expandable ctx_size groups
    setupExpandableGroups(modal);

    // Apply Best Settings button
    const applyBtn = modal.querySelector("#apply-best-settings-btn");
    if (applyBtn) {
      applyBtn.onclick = () => applyBestSettings(modal, result, optimalSettings);
    }

    // Copy JSON button
    const copyJsonBtn = modal.querySelector("#copy-json-btn");
    if (copyJsonBtn) {
      copyJsonBtn.onclick = () => copyDeepSweepResultsAsJson(modal, result);
    }

    // Copy CSV button
    const copyCsvBtn = modal.querySelector("#copy-csv-btn");
    if (copyCsvBtn) {
      copyCsvBtn.onclick = () => copyDeepSweepResultsAsCsv(modal, result);
    }

    // Toggle all groups button
    const toggleBtn = modal.querySelector("#toggle-all-groups-btn");
    if (toggleBtn) {
      toggleBtn.onclick = () => toggleAllGroups(modal);
    }
  }

  // Copy deep sweep results as JSON
  function copyDeepSweepResultsAsJson(modal, result) {
    const btn = modal.querySelector("#copy-json-btn");
    const originalText = btn.textContent;
    
    const exportData = {
      model: result.model,
      optimization_target: result.optimization_target,
      elapsed_sec: result.elapsed_sec,
      model_max_context: result.model_max_context,
      best_config: result.best_config,
      benchmark_results: result.all_results || [],
      exported_at: new Date().toISOString()
    };
    
    navigator.clipboard.writeText(JSON.stringify(exportData, null, 2))
      .then(() => {
        btn.textContent = "✓ Copied!";
        btn.style.background = "var(--green)";
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      })
      .catch(err => {
        btn.textContent = "✗ Failed";
        btn.style.background = "var(--red)";
        console.error("Failed to copy JSON:", err);
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      });
  }

  // Copy deep sweep results as CSV
  function copyDeepSweepResultsAsCsv(modal, result) {
    const btn = modal.querySelector("#copy-csv-btn");
    const originalText = btn.textContent;
    
    const results = result.all_results || [];
    const headers = ['Model', 'Config', 'Batched Throughput (tok/s)', 'PP Avg', 'TG Avg', 'Latency P50 (ms)', 'Ctx Size', 'Batch', 'Threads', 'Cache', 'Parallel Sweep', 'Status', 'Error'];
    
    const rows = results.map(r => {
      const c = r.config || {};
      const pr = r.parallel_results || [];
      const sweepInfo = pr.length > 0 ? 
        pr.map(p => `pl=${p.parallel}:${p.throughput?.toFixed(0) || 0}`).join("; ") :
        "N/A";
      
      const filteredConfig = Object.entries(c)
        .filter(([k]) => ["n_gpu_layers", "gpu_layers", "batch_size", "ubatch_size", 
          "threads", "threads_batch", "cache_type_k", "cache_type_v", 
          "flash_attn", "ctx_size", "parallel", "numa", "numa_value",
          "cpu_affinity", "cpu_strict", "spec_type", "spec_draft_n_max",
          "cache_reuse", "cache_ram", "swa_full"].includes(k))
        .map(([k,v]) => `${k}=${v}`)
        .join('; ');
      
      const batchedThroughput = r.success && r.batched_throughput ? r.batched_throughput.toFixed(1) : 'N/A';
      const ppAvg = r.success && r.pp_avg ? r.pp_avg.toFixed(1) : 'N/A';
      const tgAvg = r.success && r.tg_avg ? r.tg_avg.toFixed(1) : 'N/A';
      const latency = r.success && r.latency_p50 ? r.latency_p50.toFixed(1) : 'N/A';
      const status = r.success ? 'Success' : 'Failed';
      const error = r.error || '';
      
      return [result.model, filteredConfig, batchedThroughput, ppAvg, tgAvg, latency, c.ctx_size || 'N/A', c.batch_size || 'N/A', c.threads || 'N/A', c.cache_type_k || 'N/A', sweepInfo, status, error]
        .map(v => `"${String(v).replace(/"/g, '""')}"`)
        .join(',');
    });
    
    const csv = [headers.join(','), ...rows].join('\n');
    
    navigator.clipboard.writeText(csv)
      .then(() => {
        btn.textContent = "✓ Copied!";
        btn.style.background = "var(--green)";
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      })
      .catch(err => {
        btn.textContent = "✗ Failed";
        btn.style.background = "var(--red)";
        console.error("Failed to copy CSV:", err);
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      });
  }

  // Modal to display benchmark results
  function showBenchmarkResultsModal(result) {
    // Remove existing modal if any
    const existingModal = document.getElementById("benchmark-results-modal");
    if (existingModal) {
      existingModal.remove();
    }

    const modal = document.createElement("div");
    modal.id = "benchmark-results-modal";
    modal.className = "benchmark-modal";
    modal.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      background: rgba(0,0,0,0.5); z-index: 10000;
      display: flex; align-items: center; justify-content: center;
    `;

    const hardware = result.hardware_info || result.hardware;
    const hwInfo = hardware ? `
      <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
        <strong>Hardware:</strong> ${hardware.cpu_count_logical} CPUs, ${hardware.memory_total_gb}GB RAM
        ${hardware.total_gpu_vram_gb ? `, ${hardware.total_gpu_vram_gb}GB GPU VRAM` : ""}
        ${hardware.has_nvidia_gpu ? " (NVIDIA)" : ""}${hardware.has_amd_gpu ? " (AMD)" : ""}
      </div>
    ` : "";

    const results = result.benchmark_results || [];
    const cacheKey = result.cache_key || "N/A";
    const optimalSettings = result.optimal_settings || {};
    const history = result.history || [];
    const hasHistory = history.length > 0;
    const modelName = result.model;
    const optimizationTarget = result.optimization_target || 'balanced';

    // Filter successful results for statistics (current run)
    const successfulResults = results.filter(r => r.success && r.tg_avg != null);
    const failedResults = results.filter(r => !r.success);

    // Calculate summary statistics for current run
    const throughputValues = successfulResults.map(r => r.tg_avg).sort((a, b) => a - b);
    const bestThroughput = throughputValues.length > 0 ? throughputValues[throughputValues.length - 1] : 0;
    const worstThroughput = throughputValues.length > 0 ? throughputValues[0] : 0;
    const meanThroughput = throughputValues.length > 0
      ? throughputValues.reduce((a, b) => a + b, 0) / throughputValues.length
      : 0;
    const medianThroughput = throughputValues.length > 0
      ? throughputValues[Math.floor(throughputValues.length / 2)]
      : 0;
    const stdDevThroughput = throughputValues.length > 1
      ? Math.sqrt(throughputValues.reduce((sum, val) => sum + Math.pow(val - meanThroughput, 2), 0) / (throughputValues.length - 1))
      : 0;

    // Group results by ctx_size
    const resultsByCtx = {};
    results.forEach(r => {
      const ctxSize = r.config?.ctx_size || 'unknown';
      if (!resultsByCtx[ctxSize]) resultsByCtx[ctxSize] = [];
      resultsByCtx[ctxSize].push(r);
    });

    // Sort ctx sizes (numeric)
    const sortedCtxSizes = Object.keys(resultsByCtx).sort((a, b) => {
      const na = parseInt(a) || 0;
      const nb = parseInt(b) || 0;
      return na - nb;
    });

    // Generate sparkline data (throughput by config index)
    const sparklineData = successfulResults.map((r, idx) => ({ x: idx, y: r.tg_avg }));

    // Function to determine cell color class based on value relative to best/worst
    function getCellClass(value, best, worst, higherIsBetter = true) {
      if (value == null || best === worst) return '';
      const normalized = (value - worst) / (best - worst);
      if (higherIsBetter) {
        if (normalized >= 0.8) return 'cell-best';
        if (normalized >= 0.5) return 'cell-good';
        return 'cell-poor';
      } else {
        if (normalized <= 0.2) return 'cell-best';
        if (normalized <= 0.5) return 'cell-good';
        return 'cell-poor';
      }
    }

    // Function to calculate relative performance
    function getRelativePerf(value, baseline, best) {
      if (value == null || baseline == null) return '';
      const vsBaseline = ((value - baseline) / baseline) * 100;
      const vsBest = best > 0 ? ((value - best) / best) * 100 : 0;
      
      // Show vs best if not the best, otherwise vs baseline
      if (value === best) {
        return `<span class="relative-perf positive">+${vsBaseline.toFixed(1)}% vs baseline</span>`;
      }
      return `<span class="relative-perf negative">${vsBest.toFixed(1)}% vs best</span>`;
    }

    // Build results table grouped by ctx_size (Current Results tab)
    function buildCurrentResultsHtml() {
      let resultsHtml = '';
      if (results.length > 0) {
        // Summary stats panel
        resultsHtml += `
          <div class="benchmark-summary" style="margin-bottom: 1rem;">
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Configs Tested</span>
              <span class="benchmark-summary-value">${results.length}</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Successful</span>
              <span class="benchmark-summary-value">${successfulResults.length}</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Failed</span>
              <span class="benchmark-summary-value" style="color: var(--red);">${failedResults.length}</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Best Throughput</span>
              <span class="benchmark-summary-value best">${bestThroughput.toFixed(1)} tok/s</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Mean Throughput</span>
              <span class="benchmark-summary-value">${meanThroughput.toFixed(1)} tok/s</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Median Throughput</span>
              <span class="benchmark-summary-value">${medianThroughput.toFixed(1)} tok/s</span>
            </div>
            <div class="benchmark-summary-item">
              <span class="benchmark-summary-label">Std Dev</span>
              <span class="benchmark-summary-value">${stdDevThroughput.toFixed(1)} tok/s</span>
            </div>
          </div>
        `;

        // Toolbar with actions
        resultsHtml += `
          <div class="benchmark-modal-toolbar" style="margin-bottom: 1rem;">
            <button class="btn btn-primary" id="apply-best-settings-btn" title="Apply the best configuration to this model">
              ✨ Apply Best Settings
            </button>
            <button class="btn btn-copy" id="copy-json-btn" title="Copy all results as JSON">
              📋 Copy JSON
            </button>
            <button class="btn btn-copy" id="copy-csv-btn" title="Copy all results as CSV">
              📊 Copy CSV
            </button>
            <button class="btn btn-secondary" id="toggle-all-groups-btn" title="Expand/collapse all context size groups">
              📁 Toggle All Groups
            </button>
          </div>
        `;

        // Build grouped tables
        sortedCtxSizes.forEach((ctxSize, groupIdx) => {
          const groupResults = resultsByCtx[ctxSize];
          const groupSuccessful = groupResults.filter(r => r.success && r.tg_avg != null);
          const groupBest = groupSuccessful.length > 0
            ? Math.max(...groupSuccessful.map(r => r.tg_avg))
            : 0;
          const groupWorst = groupSuccessful.length > 0
            ? Math.min(...groupSuccessful.map(r => r.tg_avg))
            : 0;

          // Sort group results by throughput descending
          groupResults.sort((a, b) => (b.tg_avg || 0) - (a.tg_avg || 0));

          const groupId = `ctx-group-${ctxSize.replace(/[^a-zA-Z0-9]/g, '_')}`;
          
          resultsHtml += `
            <div class="ctx-group" id="${groupId}">
              <div class="ctx-group-header" data-group="${groupId}-body">
                <div>
                  <span class="ctx-group-title">Context Size: ${ctxSize}</span>
                  <span class="ctx-group-count"> (${groupResults.length} configs, ${groupSuccessful.length} successful)</span>
                  ${groupBest > 0 ? `<span class="best-config-badge">Best: ${groupBest.toFixed(1)} tok/s</span>` : ''}
                </div>
                <span class="expand-icon">▼</span>
              </div>
              <div class="ctx-group-body" id="${groupId}-body">
                <table class="benchmark-table">
                  <thead>
                    <tr>
                      <th data-sort="config">Config</th>
                      <th data-sort="type">Type</th>
                      <th data-sort="date">Date/Time</th>
                      <th data-sort="target">Target</th>
                      <th data-sort="throughput" class="sort-numeric">Tokens/s</th>
                      <th data-sort="latency" class="sort-numeric">Latency (ms)</th>
                      <th data-sort="sparkline">Trend</th>
                      <th data-sort="status">Status</th>
                    </tr>
                  </thead>
                  <tbody>
          `;

          groupResults.forEach((r, idx) => {
            const benchmarkParamKeys = new Set([
              "n_gpu_layers", "gpu_layers", "batch_size", "ubatch_size", 
              "threads", "threads_batch", "cache_type_k", "cache_type_v", 
              "flash_attn", "ctx_size", "parallel", "numa", "numa_value",
              "cpu_affinity", "cpu_strict", "spec_type", "spec_draft_n_max",
              "cache_reuse", "cache_ram", "swa_full"
            ]);
            const filteredConfig = r.config ? Object.entries(r.config)
              .filter(([k]) => benchmarkParamKeys.has(k))
              .map(([k,v]) => `${k}=${v}`)
              .join(', ') : 'N/A';
            
            let dateStr = 'N/A';
            if (r.timestamp) {
              const date = new Date(r.timestamp * 1000);
              dateStr = date.toLocaleString();
            }
            
            const testType = r.test_type || (r.optimization_target === 'current_config_test' ? 'custom' : 'automatic');
            const typeBadge = testType === 'custom' 
              ? '<span class="chip" style="background: var(--blue)20; color: var(--blue);">Custom</span>'
              : '<span class="chip ok">Auto</span>';
            
            const target = r.optimization_target || result.optimization_target || 'balanced';
            
            const isBest = r.success && r.tg_avg === groupBest && groupBest > 0;
            const rowClass = r.success ? (isBest ? 'best-row' : '') : 'failed';
            
            // Throughput cell with relative performance
            let throughputCell = 'N/A';
            let latencyCell = 'N/A';
            let relativePerf = '';
            if (r.success && r.tg_avg != null) {
              throughputCell = r.tg_avg.toFixed(1);
              latencyCell = (1000 / r.tg_avg).toFixed(1);
              relativePerf = getRelativePerf(r.tg_avg, worstThroughput, bestThroughput);
            }
            
            const throughputCellClass = r.success ? getCellClass(r.tg_avg, bestThroughput, worstThroughput, true) : '';
            const latencyCellClass = r.success ? getCellClass(1000/r.tg_avg, 1000/worstThroughput, 1000/bestThroughput, false) : '';

            const sparklineId = `sparkline-${groupId}-${idx}`;

            let statusCell = r.success 
              ? '<span style="color: var(--green);">✓</span>' 
              : `<span class="error-tooltip" data-error="${he(r.error || 'Unknown error')}" style="color: var(--red);">✗</span>`;

            resultsHtml += `
              <tr class="${rowClass}" data-config='${he(JSON.stringify(r.config || {}))}'>
                <td style="font-family: monospace; font-size: 0.7rem;">${filteredConfig}</td>
                <td style="text-align: center;">${typeBadge}</td>
                <td style="text-align: center; font-size: 0.7rem;">${dateStr}</td>
                <td style="text-align: center; text-transform: capitalize;">${target}</td>
                <td class="${throughputCellClass}" style="text-align: right;">${throughputCell}${relativePerf}</td>
                <td class="${latencyCellClass}" style="text-align: right;">${latencyCell}</td>
                <td class="sparkline-cell"><canvas id="${sparklineId}" class="sparkline-canvas" width="150" height="24"></canvas></td>
                <td style="text-align: center;">${statusCell}</td>
              </tr>
            `;
          });

          resultsHtml += `
                  </tbody>
                </table>
              </div>
            </div>
          `;
        });
      } else {
        resultsHtml = '<p style="color: var(--muted); text-align: center; padding: 2rem;">No benchmark results available</p>';
      }
      return resultsHtml;
    }

    // Build History tab HTML
    function buildHistoryHtml() {
      if (!hasHistory) {
        return '<p style="color: var(--muted); text-align: center; padding: 2rem;">No historical benchmark runs available</p>';
      }
      
      let html = `
        <div class="history-toolbar" style="margin-bottom: 1rem; display: flex; gap: 0.5rem; flex-wrap: wrap;">
          <button class="btn btn-secondary" id="export-history-btn" title="Export all history as CSV">
            📥 Export History CSV
          </button>
          <button class="btn btn-secondary" id="refresh-history-btn" title="Refresh history from server">
            🔄 Refresh
          </button>
        </div>
        <div id="trend-chart-container" style="margin-bottom: 1.5rem;">
          <h4 style="margin-bottom: 0.5rem;">Throughput Trend (Last 10 Runs)</h4>
          <canvas id="trend-chart" width="800" height="200" style="max-width: 100%; background: var(--surface2); border-radius: 4px;"></canvas>
        </div>
        <div style="margin-bottom: 1rem;">
          <strong>Historical Runs (${history.length} total):</strong>
        </div>
        <div class="history-runs-list" style="max-height: 400px; overflow-y: auto;">
      `;
      
      // Sort history by timestamp (newest first for display)
      const sortedHistory = [...history].map((run, idx) => ({...run, originalIndex: idx}))
        .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      
      sortedHistory.forEach((run, displayIdx) => {
        const timestamp = run.timestamp || 0;
        const date = new Date(timestamp * 1000);
        const dateStr = date.toLocaleString();
        
        const runResults = run.benchmark_results || [];
        const successful = runResults.filter(r => r.success && r.tg_avg);
        const bestTp = successful.length > 0 ? Math.max(...successful.map(r => r.tg_avg)) : 0;
        
        const hw = run.hardware_info || {};
        const llamaVersion = run.llama_cpp_version || 'Unknown';
        const gpuDriver = run.gpu_driver_version || 'Unknown';
        const isPinned = run.pinned === true;
        
        html += `
          <div class="history-run-item" style="border: 1px solid var(--surface3); border-radius: 4px; padding: 0.75rem; margin-bottom: 0.5rem; display: flex; gap: 1rem; align-items: center; flex-wrap: wrap; ${isPinned ? 'border-color: var(--blue); background: var(--blue)10;' : ''}">
            <div style="flex: 1; min-width: 200px;">
              <div style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
                <strong>Run #${run.originalIndex} (${dateStr})</strong>
                ${isPinned ? '<span class="chip" style="background: var(--blue)20; color: var(--blue);">📌 Pinned</span>' : ''}
                <span class="chip ok">${successful.length}/${runResults.length} OK</span>
                <span style="color: var(--green); font-weight: bold;">${bestTp.toFixed(1)} tok/s</span>
              </div>
              <div style="font-size: 0.75rem; color: var(--text2); margin-top: 0.25rem;">
                Target: ${run.optimization_target || 'balanced'} | llama.cpp: ${llamaVersion} | GPU Driver: ${gpuDriver}
              </div>
            </div>
            <div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">
              <button class="btn btn-secondary btn-sm compare-run-btn" data-run-index="${run.originalIndex}" title="Compare with this run">
                📊 Compare
              </button>
              <button class="btn btn-secondary btn-sm pin-run-btn" data-run-index="${run.originalIndex}" data-pinned="${isPinned}" title="${isPinned ? 'Unpin' : 'Pin'} this run">
                ${isPinned ? '📌 Unpin' : '📌 Pin'}
              </button>
              <button class="btn btn-secondary btn-sm delete-run-btn" data-run-index="${run.originalIndex}" data-pinned="${isPinned}" title="Delete this run" style="${isPinned ? 'opacity: 0.5; cursor: not-allowed;' : ''}">
                🗑️ Delete
              </button>
            </div>
          </div>
        `;
      });
      
      html += `
        </div>
      `;
      return html;
    }

    // Build Comparison tab HTML (initially empty, populated on demand)
    function buildComparisonHtml() {
      return `
        <div id="comparison-content">
          <p style="color: var(--muted); text-align: center; padding: 2rem;">
            Select a run from the History tab to compare, or click "Compare" on a historical run.
          </p>
        </div>
      `;
    }

    // Build the modal with tabs
    modal.innerHTML = `
      <div class="benchmark-modal" style="max-width: 1200px; max-height: 90vh; overflow: auto; width: 95%;">
        <div class="benchmark-modal-header">
          <h2>Benchmark Results: ${modelName}</h2>
          <button class="benchmark-modal-close" id="close-benchmark-modal" aria-label="Close">&times;</button>
        </div>
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
          <strong>Model:</strong> ${modelName} | 
          <strong>Target:</strong> ${optimizationTarget} | 
          <strong>Duration:</strong> ${result.duration_sec}s | 
          <strong>Cached:</strong> ${result.cached ? 'Yes' : 'No'}
          ${result.fallback_reason ? `<br><strong style="color: var(--orange);">Fallback: ${result.fallback_reason}</strong>` : ''}
        </div>
        <div style="margin-bottom: 1rem; padding: 0.5rem; background: var(--surface3); border-radius: 4px; font-size: 0.75rem; font-family: monospace; word-break: break-all;">
          <strong>Cache Key:</strong> ${cacheKey}
        </div>
        ${hwInfo}
        <div style="margin-bottom: 1rem;">
          <strong>Optimal Settings Applied:</strong>
          <pre style="background: var(--surface2); padding: 0.75rem; border-radius: 4px; font-size: 0.75rem; overflow: auto; max-height: 200px; margin-top: 0.5rem;">${JSON.stringify(optimalSettings, null, 2)}</pre>
        </div>
        
        <!-- Tabs -->
        <div class="benchmark-tabs" style="display: flex; border-bottom: 1px solid var(--surface3); margin-bottom: 1rem;">
          <button class="benchmark-tab-btn active" data-tab="current" style="padding: 0.5rem 1rem; background: none; border: none; border-bottom: 2px solid var(--blue); color: var(--blue); font-weight: 600; cursor: pointer;">
            📊 Current Results
          </button>
          ${hasHistory ? `
          <button class="benchmark-tab-btn" data-tab="history" style="padding: 0.5rem 1rem; background: none; border: none; border-bottom: 2px solid transparent; color: var(--text2); cursor: pointer;">
            📈 History (${history.length} runs)
          </button>
          <button class="benchmark-tab-btn" data-tab="comparison" style="padding: 0.5rem 1rem; background: none; border: none; border-bottom: 2px solid transparent; color: var(--text2); cursor: pointer;">
            ⚖️ Compare
          </button>
          ` : ''}
        </div>
        
        <div id="tab-current" class="benchmark-tab-panel">
          <div>
            <strong>All Benchmark Results (${results.length} configurations tested):</strong>
            ${buildCurrentResultsHtml()}
          </div>
        </div>
        
        ${hasHistory ? `
        <div id="tab-history" class="benchmark-tab-panel" style="display: none;">
          ${buildHistoryHtml()}
        </div>
        
        <div id="tab-comparison" class="benchmark-tab-panel" style="display: none;">
          ${buildComparisonHtml()}
        </div>
        ` : ''}
      </div>
    `;

    document.body.appendChild(modal);

    // Initialize modal functionality
    initializeBenchmarkModal(modal, result, {
      successfulResults,
      failedResults,
      bestThroughput,
      worstThroughput,
      meanThroughput,
      medianThroughput,
      stdDevThroughput,
      sparklineData,
      resultsByCtx,
      sortedCtxSizes,
      optimalSettings,
      history,
      modelName,
      optimizationTarget,
      hasHistory
    });
  }

  // Initialize benchmark modal event handlers and features
  function initializeBenchmarkModal(modal, result, data) {
    const { successfulResults, failedResults, bestThroughput, worstThroughput, 
      meanThroughput, medianThroughput, stdDevThroughput, sparklineData,
      resultsByCtx, sortedCtxSizes, optimalSettings,
      history, modelName, optimizationTarget, hasHistory } = data;

    // Restore persisted modal position/size (modal is now in DOM)
    const persistedState = JSON.parse(localStorage.getItem('benchmarkModalState') || '{}');
    const modalContent = modal.querySelector('.benchmark-modal');
    if (modalContent && persistedState.width && persistedState.height) {
      modalContent.style.width = persistedState.width;
      modalContent.style.height = persistedState.height;
      if (persistedState.top) modalContent.style.top = persistedState.top;
      if (persistedState.left) modalContent.style.left = persistedState.left;
    }

    // Close handlers
    const closeModal = () => {
      // Persist modal state
      const modalContent = modal.querySelector('.benchmark-modal');
      if (modalContent) {
        const state = {
          width: modalContent.style.width,
          height: modalContent.style.height,
          top: modalContent.style.top,
          left: modalContent.style.left
        };
        localStorage.setItem('benchmarkModalState', JSON.stringify(state));
      }
      modal.remove();
    };

    modal.querySelector("#close-benchmark-modal").onclick = closeModal;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    
    // ESC key to close
    const escHandler = (e) => { if (e.key === "Escape") { closeModal(); document.removeEventListener("keydown", escHandler); }};
    document.addEventListener("keydown", escHandler);

    // Draw sparklines (for current results tab)
    drawSparklines(modal, sparklineData, bestThroughput, worstThroughput);

    // Sortable table headers
    setupSortableTables(modal);

    // Expandable ctx_size groups
    setupExpandableGroups(modal);

    // Apply Best Settings button
    const applyBtn = modal.querySelector("#apply-best-settings-btn");
    if (applyBtn) {
      applyBtn.onclick = () => applyBestSettings(modal, result, optimalSettings);
    }

    // Copy JSON button
    const copyJsonBtn = modal.querySelector("#copy-json-btn");
    if (copyJsonBtn) {
      copyJsonBtn.onclick = () => copyResultsAsJson(modal, result);
    }

    // Copy CSV button
    const copyCsvBtn = modal.querySelector("#copy-csv-btn");
    if (copyCsvBtn) {
      copyCsvBtn.onclick = () => copyResultsAsCsv(modal, result);
    }

    // Toggle all groups button
    const toggleBtn = modal.querySelector("#toggle-all-groups-btn");
    if (toggleBtn) {
      toggleBtn.onclick = () => toggleAllGroups(modal);
    }

    // ===== NEW: Tab switching logic =====
    if (hasHistory) {
      const tabButtons = modal.querySelectorAll('.benchmark-tab-btn');
      const tabPanels = modal.querySelectorAll('.benchmark-tab-panel');
      
      tabButtons.forEach(btn => {
        btn.onclick = () => {
          const tabName = btn.dataset.tab;
          
          // Update button states
          tabButtons.forEach(b => {
            b.classList.remove('active');
            b.style.borderBottomColor = 'transparent';
            b.style.color = 'var(--text2)';
          });
          btn.classList.add('active');
          btn.style.borderBottomColor = 'var(--blue)';
          btn.style.color = 'var(--blue)';
          
          // Show/hide panels
          tabPanels.forEach(panel => {
            panel.style.display = panel.id === `tab-${tabName}` ? 'block' : 'none';
          });
          
          // Initialize tab-specific content
          if (tabName === 'history') {
            initializeHistoryTab(modal, history, modelName, optimizationTarget);
          } else if (tabName === 'comparison') {
            // Comparison tab initialized on demand when user clicks Compare
          }
        };
      });
      
      // Initialize history tab if it's the default (not needed, but keep for completeness)
      // initializeHistoryTab(modal, history, modelName, optimizationTarget);
    }

    // ===== NEW: Trend chart drawing =====
    if (hasHistory) {
      drawTrendChart(modal, history);
    }
  }
  
  // ===== NEW: History tab initialization =====
  function initializeHistoryTab(modal, history, modelName, optimizationTarget) {
    const container = modal.querySelector('#tab-history');
    if (!container || container.dataset.initialized === 'true') return;
    container.dataset.initialized = 'true';
    
    // Pin/Unpin buttons
    container.querySelectorAll('.pin-run-btn').forEach(btn => {
      btn.onclick = async () => {
        const runIndex = parseInt(btn.dataset.runIndex, 10);
        const currentlyPinned = btn.dataset.pinned === 'true';
        const newPinned = !currentlyPinned;
        
        btn.disabled = true;
        btn.textContent = newPinned ? '📌 Pinning...' : '📌 Unpinning...';
        
        try {
          const resp = await fetch('/api/benchmark-history/pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: modelName,
              optimization_target: optimizationTarget,
              run_index: runIndex,
              pinned: newPinned
            })
          });
          
          const data = await resp.json();
          
          if (data.success) {
            btn.dataset.pinned = newPinned;
            btn.textContent = newPinned ? '📌 Unpin' : '📌 Pin';
            
              // Update the run item styling
            const runItem = btn.closest('.history-run-item');
            if (runItem) {
              if (newPinned) {
                runItem.style.borderColor = 'var(--blue)';
                runItem.style.background = 'var(--blue)10';
                // Add pin chip if it doesn't exist
                let pinChip = runItem.querySelector('.chip[style*="blue"]');
                if (!pinChip) {
                  pinChip = document.createElement('span');
                  pinChip.className = 'chip';
                  pinChip.style.cssText = 'background: var(--blue)20; color: var(--blue);';
                  pinChip.textContent = '📌 Pinned';
                  runItem.querySelector('div[style*="flex"]').appendChild(pinChip);
                }
                pinChip.style.display = 'inline-block';
              } else {
                runItem.style.borderColor = 'var(--surface3)';
                runItem.style.background = '';
                const pinChip = runItem.querySelector('.chip[style*="blue"]');
                if (pinChip) pinChip.style.display = 'none';
              }
            }
            
            // Refresh trend chart
            // Re-fetch history to get updated pinned status
            const historyResp = await fetch('/api/benchmark-history', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: modelName })
            });
            const historyData = await historyResp.json();
            if (historyData.history) {
              drawTrendChart(modal, historyData.history);
            }
          } else {
            alert(`Failed to ${newPinned ? 'pin' : 'unpin'} run: ${data.error}`);
            btn.textContent = currentlyPinned ? '📌 Unpin' : '📌 Pin';
          }
        } catch (err) {
          console.error('Pin/unpin failed:', err);
          alert(`Error: ${err.message}`);
          btn.textContent = currentlyPinned ? '📌 Unpin' : '📌 Pin';
        } finally {
          btn.disabled = false;
        }
      };
    });
    
    // Compare buttons
    container.querySelectorAll('.compare-run-btn').forEach(btn => {
      btn.onclick = async () => {
        const baselineIndex = parseInt(btn.dataset.runIndex, 10);
        
        btn.disabled = true;
        btn.textContent = '⚖️ Comparing...';
        
        try {
          const resp = await fetch('/api/benchmark-history/compare', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: modelName,
              optimization_target: optimizationTarget,
              current_index: -1,  // Latest run
              baseline_index: baselineIndex
            })
          });
          
          const comparison = await resp.json();
          
          if (comparison.error) {
            alert(`Comparison failed: ${comparison.error}`);
            btn.textContent = '📊 Compare';
            btn.disabled = false;
            return;
          }
          
          // Switch to comparison tab and show results
          const tabButtons = modal.querySelectorAll('.benchmark-tab-btn');
          const tabPanels = modal.querySelectorAll('.benchmark-tab-panel');
          
          tabButtons.forEach(b => {
            b.classList.remove('active');
            b.style.borderBottomColor = 'transparent';
            b.style.color = 'var(--text2)';
          });
          const compareBtn = modal.querySelector('.benchmark-tab-btn[data-tab="comparison"]');
          if (compareBtn) {
            compareBtn.classList.add('active');
            compareBtn.style.borderBottomColor = 'var(--blue)';
            compareBtn.style.color = 'var(--blue)';
          }
          
          tabPanels.forEach(panel => {
            panel.style.display = panel.id === 'tab-comparison' ? 'block' : 'none';
          });
          
          // Render comparison
          renderComparisonView(modal, comparison, history);
          
        } catch (err) {
          console.error('Comparison failed:', err);
          alert(`Error: ${err.message}`);
        } finally {
          btn.disabled = false;
          btn.textContent = '📊 Compare';
        }
       };
     });
     
     // Delete run buttons
     container.querySelectorAll('.delete-run-btn').forEach(btn => {
       btn.onclick = async () => {
         const runIndex = parseInt(btn.dataset.runIndex, 10);
         const isPinned = btn.dataset.pinned === 'true';
         
         if (isPinned) {
           alert('Cannot delete a pinned run. Unpin it first.');
           return;
         }
         
         if (!confirm('Are you sure you want to delete this benchmark run? This action cannot be undone.')) {
           return;
         }
         
         btn.disabled = true;
         btn.textContent = '🗑️ Deleting...';
         
         try {
           const resp = await fetch('/api/benchmark-history/delete', {
             method: 'POST',
             headers: { 'Content-Type': 'application/json' },
             body: JSON.stringify({
               model: modelName,
               optimization_target: optimizationTarget,
               run_index: runIndex
             })
           });
           
           const data = await resp.json();
           
           if (data.success) {
             // Remove the run item from the DOM
             const runItem = btn.closest('.history-run-item');
             if (runItem) {
               runItem.remove();
             }
             
             // Update history count in tab button
             const historyTabBtn = modal.querySelector('.benchmark-tab-btn[data-tab="history"]');
             if (historyTabBtn) {
               const currentCount = parseInt(historyTabBtn.textContent.match(/\d+/)?.[0] || '0', 10);
               if (currentCount > 0) {
                 historyTabBtn.textContent = `📈 History (${currentCount - 1} runs)`;
               }
             }
             
             // Refresh trend chart
             const historyResp = await fetch('/api/benchmark-history', {
               method: 'POST',
               headers: { 'Content-Type': 'application/json' },
               body: JSON.stringify({ model: modelName })
             });
             const historyData = await historyResp.json();
             if (historyData.history) {
               drawTrendChart(modal, historyData.history);
             }
           } else {
             alert(`Failed to delete run: ${data.error}`);
             btn.textContent = '🗑️ Delete';
             btn.disabled = false;
           }
         } catch (err) {
           console.error('Delete failed:', err);
           alert(`Error: ${err.message}`);
           btn.textContent = '🗑️ Delete';
           btn.disabled = false;
         }
       };
     });
     
     // Export history button
     const exportBtn = container.querySelector('#export-history-btn');
    if (exportBtn) {
      exportBtn.onclick = async () => {
        const originalText = exportBtn.textContent;
        exportBtn.disabled = true;
        exportBtn.textContent = '📥 Exporting...';
        
        try {
          const resp = await fetch('/api/benchmark-history/export', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: modelName,
              optimization_target: optimizationTarget
            })
          });
          
          if (!resp.ok) {
            const err = await resp.json();
            throw new Error(err.error || 'Export failed');
          }
          
          const blob = await resp.blob();
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          const filename = `${modelName}_benchmark_history_${optimizationTarget}_${new Date().toISOString().slice(0,19).replace(/:/g,'-')}.csv`.replace(/\//g, '_');
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          window.URL.revokeObjectURL(url);
          
        } catch (err) {
          console.error('Export failed:', err);
          alert(`Export failed: ${err.message}`);
        } finally {
          exportBtn.disabled = false;
          exportBtn.textContent = originalText;
        }
      };
    }
    
    // Refresh history button
    const refreshBtn = container.querySelector('#refresh-history-btn');
    if (refreshBtn) {
      refreshBtn.onclick = async () => {
        const originalText = refreshBtn.textContent;
        refreshBtn.disabled = true;
        refreshBtn.textContent = '🔄 Refreshing...';
        
        try {
          const resp = await fetch('/api/benchmark-history', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: modelName })
          });
          
          const data = await resp.json();
          
          if (data.history) {
            // Rebuild history tab
            const historyContainer = modal.querySelector('.history-runs-list');
            if (historyContainer) {
              historyContainer.innerHTML = buildHistoryRunsHtml(data.history);
              // Re-attach event handlers
              initializeHistoryTab(modal, data.history, modelName, optimizationTarget);
            }
            
            // Refresh trend chart
            drawTrendChart(modal, data.history);
            
            // Update history count in tab button
            const historyTabBtn = modal.querySelector('.benchmark-tab-btn[data-tab="history"]');
            if (historyTabBtn) {
              historyTabBtn.textContent = `📈 History (${data.history.length} runs)`;
            }
          }
        } catch (err) {
          console.error('Refresh failed:', err);
          alert(`Error: ${err.message}`);
        } finally {
          refreshBtn.disabled = false;
          refreshBtn.textContent = originalText;
        }
      };
    }
  }
  
  // ===== NEW: Build history runs HTML (for refresh) =====
  function buildHistoryRunsHtml(history) {
    if (!history || history.length === 0) {
      return '<p style="color: var(--muted); text-align: center; padding: 2rem;">No historical benchmark runs available</p>';
    }
    
    let html = '';
    const sortedHistory = [...history].map((run, idx) => ({...run, originalIndex: idx}))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    
    sortedHistory.forEach((run) => {
      const timestamp = run.timestamp || 0;
      const date = new Date(timestamp * 1000);
      const dateStr = date.toLocaleString();
      
      const runResults = run.benchmark_results || [];
      const successful = runResults.filter(r => r.success && r.tg_avg);
      const bestTp = successful.length > 0 ? Math.max(...successful.map(r => r.tg_avg)) : 0;
      
      const hw = run.hardware_info || {};
      const llamaVersion = run.llama_cpp_version || 'Unknown';
      const gpuDriver = run.gpu_driver_version || 'Unknown';
      const isPinned = run.pinned === true;
      
      html += `
        <div class="history-run-item" style="border: 1px solid var(--surface3); border-radius: 4px; padding: 0.75rem; margin-bottom: 0.5rem; display: flex; gap: 1rem; align-items: center; flex-wrap: wrap; ${isPinned ? 'border-color: var(--blue); background: var(--blue)10;' : ''}">
          <div style="flex: 1; min-width: 200px;">
            <div style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
              <strong>Run #${run.originalIndex} (${dateStr})</strong>
              ${isPinned ? '<span class="chip" style="background: var(--blue)20; color: var(--blue);">📌 Pinned</span>' : ''}
              <span class="chip ok">${successful.length}/${runResults.length} OK</span>
              <span style="color: var(--green); font-weight: bold;">${bestTp.toFixed(1)} tok/s</span>
            </div>
            <div style="font-size: 0.75rem; color: var(--text2); margin-top: 0.25rem;">
              Target: ${run.optimization_target || 'balanced'} | llama.cpp: ${llamaVersion} | GPU Driver: ${gpuDriver}
            </div>
          </div>
          <div style="display: flex; gap: 0.25rem; flex-wrap: wrap;">
            <button class="btn btn-secondary btn-sm compare-run-btn" data-run-index="${run.originalIndex}" title="Compare with this run">
              📊 Compare
            </button>
            <button class="btn btn-secondary btn-sm pin-run-btn" data-run-index="${run.originalIndex}" data-pinned="${isPinned}" title="${isPinned ? 'Unpin' : 'Pin'} this run">
              ${isPinned ? '📌 Unpin' : '📌 Pin'}
            </button>
            <button class="btn btn-secondary btn-sm delete-run-btn" data-run-index="${run.originalIndex}" data-pinned="${isPinned}" title="Delete this run" style="${isPinned ? 'opacity: 0.5; cursor: not-allowed;' : ''}">
              🗑️ Delete
            </button>
          </div>
        </div>
      `;
    });
    
    return html;
  }
  
  // ===== NEW: Draw trend chart =====
  function drawTrendChart(modal, history) {
    const canvas = modal.querySelector('#trend-chart');
    if (!canvas) return;
    
    // Helper to resolve CSS custom properties for canvas
    const getCssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    
    // Sort history by timestamp (oldest first for chart)
    const sortedHistory = [...history].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    
    // Get best throughput for each run
    const chartData = sortedHistory.map((run, idx) => {
      const results = run.benchmark_results || [];
      const successful = results.filter(r => r.success && r.tg_avg);
      const bestTp = successful.length > 0 ? Math.max(...successful.map(r => r.tg_avg)) : 0;
      const timestamp = run.timestamp || 0;
      const date = new Date(timestamp * 1000);
      const isPinned = run.pinned === true;
      
      return {
        index: idx,
        value: bestTp,
        timestamp: timestamp,
        dateStr: date.toLocaleDateString() + ' ' + date.toLocaleTimeString(),
        pinned: isPinned,
        llamaVersion: run.llama_cpp_version,
        gpuDriver: run.gpu_driver_version,
      };
    }).filter(d => d.value > 0); // Only runs with successful benchmarks
    
    if (chartData.length === 0) {
      const ctx = canvas.getContext('2d');
      ctx.font = '14px sans-serif';
      ctx.fillStyle = getCssVar('--text2');
      ctx.textAlign = 'center';
      ctx.fillText('No successful benchmark data to chart', canvas.width / 2, canvas.height / 2);
      return;
    }
    
    const ctx = canvas.getContext('2d');
    const width = canvas.width;
    const height = canvas.height;
    const padding = { top: 20, right: 20, bottom: 40, left: 60 };
    const plotWidth = width - padding.left - padding.right;
    const plotHeight = height - padding.top - padding.bottom;
    
    // Clear
    ctx.clearRect(0, 0, width, height);
    
    // Background
    ctx.fillStyle = getCssVar('--surface2');
    ctx.fillRect(0, 0, width, height);
    
    // Calculate scales
    const values = chartData.map(d => d.value);
    const maxVal = Math.max(...values);
    const minVal = Math.min(...values);
    const valueRange = maxVal - minVal || 1;
    const minPlotVal = minVal - valueRange * 0.1;
    const maxPlotVal = maxVal + valueRange * 0.1;
    const plotValueRange = maxPlotVal - minPlotVal;
    
    // Draw grid lines
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    const gridLines = 5;
    for (let i = 0; i <= gridLines; i++) {
      const y = padding.top + (i / gridLines) * plotHeight;
      ctx.beginPath();
      ctx.moveTo(padding.left, y);
      ctx.lineTo(width - padding.right, y);
      ctx.stroke();
      
      // Y-axis labels
      const val = maxPlotVal - (i / gridLines) * plotValueRange;
      ctx.fillStyle = getCssVar('--text2');
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(val.toFixed(1), padding.left - 8, y + 3);
    }
    
    // Draw line
    ctx.beginPath();
    ctx.strokeStyle = '#2ecc71';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    
    chartData.forEach((point, i) => {
      const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
      const y = padding.top + plotHeight - ((point.value - minPlotVal) / plotValueRange) * plotHeight;
      
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
    
    // Draw points
    chartData.forEach((point, i) => {
      const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
      const y = padding.top + plotHeight - ((point.value - minPlotVal) / plotValueRange) * plotHeight;
      
      // Point color: blue for pinned, green for normal
      ctx.fillStyle = point.pinned ? '#3498db' : '#2ecc71';
      ctx.beginPath();
      ctx.arc(x, y, point.pinned ? 5 : 4, 0, Math.PI * 2);
      ctx.fill();
      
      // White border for pinned
      if (point.pinned) {
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    });
    
    // X-axis labels (show every Nth label to avoid crowding)
    const labelStep = Math.max(1, Math.ceil(chartData.length / 8));
    ctx.fillStyle = getCssVar('--text2');
    ctx.font = '9px sans-serif';
    ctx.textAlign = 'center';
    
    chartData.forEach((point, i) => {
      if (i % labelStep === 0 || i === chartData.length - 1) {
        const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
        const date = new Date(point.timestamp * 1000);
        const label = date.toLocaleDateString() + '\n' + date.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
        // Draw multi-line label
        const lines = label.split('\n');
        lines.forEach((line, li) => {
          ctx.fillText(line, x, height - padding.bottom + 14 + li * 12);
        });
      }
    });
    
    // Y-axis label
    ctx.save();
    ctx.translate(15, height / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = getCssVar('--text2');
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Throughput (tok/s)', 0, 0);
    ctx.restore();
    
    // Legend
    const legendY = padding.top + 10;
    // Pinned legend
    ctx.fillStyle = '#3498db';
    ctx.beginPath();
    ctx.arc(padding.left + 10, legendY, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = 'var(--text)';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Pinned baseline', padding.left + 20, legendY + 3);
    
    // Normal legend
    ctx.fillStyle = '#2ecc71';
    ctx.beginPath();
    ctx.arc(padding.left + 130, legendY, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'var(--text)';
    ctx.fillText('Regular run', padding.left + 140, legendY + 3);
    
      // Tooltip on hover - use a separate overlay approach to avoid redraw recursion
    let tooltipData = null;
    
    const redrawChart = () => {
      // Clear and redraw base chart
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = getCssVar('--surface2');
      ctx.fillRect(0, 0, width, height);
      
      // Grid lines
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1;
      for (let i = 0; i <= gridLines; i++) {
        const y = padding.top + (i / gridLines) * plotHeight;
        ctx.beginPath();
        ctx.moveTo(padding.left, y);
        ctx.lineTo(width - padding.right, y);
        ctx.stroke();
        const val = maxPlotVal - (i / gridLines) * plotValueRange;
        ctx.fillStyle = getCssVar('--text2');
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(val.toFixed(1), padding.left - 8, y + 3);
      }
      
      // Line
      ctx.beginPath();
      ctx.strokeStyle = '#2ecc71';
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      chartData.forEach((point, i) => {
        const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
        const y = padding.top + plotHeight - ((point.value - minPlotVal) / plotValueRange) * plotHeight;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      
      // Points
      chartData.forEach((point, i) => {
        const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
        const y = padding.top + plotHeight - ((point.value - minPlotVal) / plotValueRange) * plotHeight;
        ctx.fillStyle = point.pinned ? '#3498db' : '#2ecc71';
        ctx.beginPath();
        ctx.arc(x, y, point.pinned ? 5 : 4, 0, Math.PI * 2);
        ctx.fill();
        if (point.pinned) {
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      });
      
      // X-axis labels
      const labelStep = Math.max(1, Math.ceil(chartData.length / 8));
      ctx.fillStyle = getCssVar('--text2');
      ctx.font = '9px sans-serif';
      ctx.textAlign = 'center';
      chartData.forEach((point, i) => {
        if (i % labelStep === 0 || i === chartData.length - 1) {
          const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
          const date = new Date(point.timestamp * 1000);
          const label = date.toLocaleDateString() + '\n' + date.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
          const lines = label.split('\n');
          lines.forEach((line, li) => {
            ctx.fillText(line, x, height - padding.bottom + 14 + li * 12);
          });
        }
      });
      
      // Y-axis label
      ctx.save();
      ctx.translate(15, height / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = getCssVar('--text2');
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Throughput (tok/s)', 0, 0);
      ctx.restore();
      
      // Legend
      const legendY = padding.top + 10;
      ctx.fillStyle = '#3498db';
      ctx.beginPath();
      ctx.arc(padding.left + 10, legendY, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = getCssVar('--text');
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('Pinned baseline', padding.left + 20, legendY + 3);
      ctx.fillStyle = '#2ecc71';
      ctx.beginPath();
      ctx.arc(padding.left + 130, legendY, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillText('Regular run', padding.left + 140, legendY + 3);
      
      // Draw tooltip if active
      if (tooltipData) {
        const closest = tooltipData;
        const tooltipX = closest.canvasX + 15;
        const tooltipY = closest.canvasY - 10;
        const tooltipText = [
          `Run #${closest.index}`,
          `${closest.value.toFixed(1)} tok/s`,
          closest.dateStr,
          closest.pinned ? '📌 Pinned' : '',
          `llama.cpp: ${closest.llamaVersion}`,
          `GPU Driver: ${closest.gpuDriver}`
        ].filter(Boolean).join('\n');
        
        const lines = tooltipText.split('\n');
        const lineHeight = 14;
        const boxWidth = Math.max(...lines.map(l => ctx.measureText(l).width)) + 16;
        const boxHeight = lines.length * lineHeight + 8;
        
        ctx.fillStyle = 'rgba(0,0,0,0.9)';
        ctx.fillRect(tooltipX, tooltipY - boxHeight, boxWidth, boxHeight);
        ctx.strokeStyle = getCssVar('--blue');
        ctx.lineWidth = 1;
        ctx.strokeRect(tooltipX, tooltipY - boxHeight, boxWidth, boxHeight);
        
        ctx.fillStyle = getCssVar('--text');
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'left';
        lines.forEach((line, i) => {
          ctx.fillText(line, tooltipX + 8, tooltipY - boxHeight + 14 + i * lineHeight);
        });
      }
    };
    
    // Initial draw
    redrawChart();
    
    canvas.onmousemove = (e) => {
      const rect = canvas.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;
      
      let closest = null;
      let minDist = Infinity;
      
      chartData.forEach((point, i) => {
        const x = padding.left + (i / Math.max(1, chartData.length - 1)) * plotWidth;
        const y = padding.top + plotHeight - ((point.value - minPlotVal) / plotValueRange) * plotHeight;
        const dist = Math.sqrt((mouseX - x) ** 2 + (mouseY - y) ** 2);
        if (dist < minDist && dist < 20) {
          minDist = dist;
          closest = { ...point, canvasX: x, canvasY: y };
        }
      });
      
      if (closest) {
        tooltipData = closest;
      } else {
        tooltipData = null;
      }
      redrawChart();
    };
    
    canvas.onmouseleave = () => {
      tooltipData = null;
      redrawChart();
    };
  }
  
  // ===== NEW: Render comparison view =====
  function renderComparisonView(modal, comparison, history) {
    const container = modal.querySelector('#comparison-content');
    if (!container) return;
    
    const currentRun = history[comparison.current_run_index];
    const baselineRun = history[comparison.baseline_run_index];
    
    const throughput = comparison.throughput;
    const isRegression = throughput.regression;
    const diffPct = throughput.diff_pct !== null ? throughput.diff_pct.toFixed(1) : 'N/A';
    const diff = throughput.diff !== null ? throughput.diff.toFixed(1) : 'N/A';
    
    let html = `
      <div style="margin-bottom: 1.5rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 1rem;">
          <div>
            <h3 style="margin: 0;">Comparison: Current vs Baseline</h3>
            <div style="color: var(--text2); font-size: 0.85rem;">
              Current: Run #${comparison.current_run_index} (${new Date((comparison.current_timestamp||0)*1000).toLocaleString()}) vs 
              Baseline: Run #${comparison.baseline_run_index} (${new Date((comparison.baseline_timestamp||0)*1000).toLocaleString()})
            </div>
          </div>
          <div style="text-align: right;">
            ${currentRun.pinned ? '<span class="chip" style="background: var(--blue)20; color: var(--blue);">📌 Current Pinned</span>' : ''}
            ${baselineRun.pinned ? '<span class="chip" style="background: var(--blue)20; color: var(--blue);">📌 Baseline Pinned</span>' : ''}
          </div>
        </div>
        
        <!-- Throughput Comparison -->
        <div style="background: var(--surface2); border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 1rem 0;">Throughput Comparison</h4>
          <div style="display: flex; gap: 2rem; flex-wrap: wrap; align-items: center;">
            <div style="flex: 1; min-width: 150px;">
              <div style="font-size: 0.85rem; color: var(--text2);">Current Best</div>
              <div style="font-size: 2.5rem; font-weight: bold; color: var(--green);">${throughput.current?.toFixed(1) || 'N/A'} tok/s</div>
            </div>
            <div style="flex: 1; min-width: 150px;">
              <div style="font-size: 0.85rem; color: var(--text2);">Baseline Best</div>
              <div style="font-size: 2.5rem; font-weight: bold; color: var(--blue);">${throughput.baseline?.toFixed(1) || 'N/A'} tok/s</div>
            </div>
            <div style="flex: 1; min-width: 150px; text-align: center;">
              <div style="font-size: 0.85rem; color: var(--text2);">Difference</div>
              <div style="font-size: 2rem; font-weight: bold; color: ${isRegression ? 'var(--red)' : 'var(--green)'};">
                ${diffPct >= 0 ? '+' : ''}${diffPct}%
              </div>
              <div style="font-size: 1rem; color: var(--text2);">(${diff >= 0 ? '+' : ''}${diff} tok/s)</div>
              ${isRegression ? '<div style="color: var(--red); font-weight: bold; margin-top: 0.5rem;">⚠ REGRESSION (>5% slower)</div>' : ''}
            </div>
          </div>
        </div>
    `;
    
    // Configuration Drift
    const configDrift = comparison.config_drift || {};
    if (Object.keys(configDrift).length > 0) {
      html += `
        <div style="background: var(--surface2); border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 1rem 0;">⚙️ Configuration Drift</h4>
          <p style="color: var(--text2); margin-bottom: 1rem;">Settings that changed between runs:</p>
          <table style="width: 100%; border-collapse: collapse; font-size: 0.85rem;">
            <thead>
              <tr style="border-bottom: 1px solid var(--surface3);">
                <th style="text-align: left; padding: 0.5rem;">Parameter</th>
                <th style="text-align: left; padding: 0.5rem;">Current</th>
                <th style="text-align: left; padding: 0.5rem;">Baseline</th>
              </tr>
            </thead>
            <tbody>
      `;
      
      Object.entries(configDrift).forEach(([key, values]) => {
        html += `
          <tr style="border-bottom: 1px solid var(--surface3);">
            <td style="padding: 0.5rem; font-family: monospace;">${key}</td>
            <td style="padding: 0.5rem; font-family: monospace;">${values.current !== undefined ? values.current : '(not set)'}</td>
            <td style="padding: 0.5rem; font-family: monospace;">${values.baseline !== undefined ? values.baseline : '(not set)'}</td>
          </tr>
        `;
      });
      
      html += `
            </tbody>
          </table>
        </div>
      `;
    } else {
      html += `
        <div style="background: var(--surface2); border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 1rem 0;">⚙️ Configuration Drift</h4>
          <p style="color: var(--green);">No configuration changes detected between runs.</p>
        </div>
      `;
    }
    
    // Hardware Changes
    const hwChanges = comparison.hardware_changes || {};
    if (Object.keys(hwChanges).length > 0) {
      html += `
        <div style="background: var(--surface2); border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 1rem 0;">🖥️ Hardware Changes</h4>
          <table style="width: 100%; border-collapse: collapse; font-size: 0.85rem;">
            <thead>
              <tr style="border-bottom: 1px solid var(--surface3);">
                <th style="text-align: left; padding: 0.5rem;">Component</th>
                <th style="text-align: left; padding: 0.5rem;">Current</th>
                <th style="text-align: left; padding: 0.5rem;">Baseline</th>
              </tr>
            </thead>
            <tbody>
      `;
      
      Object.entries(hwChanges).forEach(([key, values]) => {
        const displayKey = key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        html += `
          <tr style="border-bottom: 1px solid var(--surface3);">
            <td style="padding: 0.5rem;">${displayKey}</td>
            <td style="padding: 0.5rem;">${values.current !== undefined ? values.current : 'N/A'}</td>
            <td style="padding: 0.5rem;">${values.baseline !== undefined ? values.baseline : 'N/A'}</td>
          </tr>
        `;
      });
      
      html += `
            </tbody>
          </table>
        </div>
      `;
    }
    
    // Version Changes
    const versionChanges = comparison.version_changes || {};
    if (Object.keys(versionChanges).length > 0) {
      html += `
        <div style="background: var(--surface2); border-radius: 8px; padding: 1.5rem; margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 1rem 0;">📦 Version Changes</h4>
          <table style="width: 100%; border-collapse: collapse; font-size: 0.85rem;">
            <thead>
              <tr style="border-bottom: 1px solid var(--surface3);">
                <th style="text-align: left; padding: 0.5rem;">Component</th>
                <th style="text-align: left; padding: 0.5rem;">Current</th>
                <th style="text-align: left; padding: 0.5rem;">Baseline</th>
              </tr>
            </thead>
            <tbody>
      `;
      
      Object.entries(versionChanges).forEach(([key, values]) => {
        const displayKey = key.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        html += `
          <tr style="border-bottom: 1px solid var(--surface3);">
            <td style="padding: 0.5rem;">${displayKey}</td>
            <td style="padding: 0.5rem; font-family: monospace; word-break: break-all;">${values.current || 'N/A'}</td>
            <td style="padding: 0.5rem; font-family: monospace; word-break: break-all;">${values.baseline || 'N/A'}</td>
          </tr>
        `;
      });
      
      html += `
            </tbody>
          </table>
        </div>
      `;
    }
    
    if (Object.keys(configDrift).length === 0 && Object.keys(hwChanges).length === 0 && Object.keys(versionChanges).length === 0) {
      html += `
        <div style="background: var(--surface2); border-radius: 8px; padding: 1.5rem; text-align: center; color: var(--green);">
          <h4 style="margin: 0 0 0.5rem 0;">✅ No Significant Changes</h4>
          <p>Configuration, hardware, and versions are identical between runs.</p>
        </div>
      `;
    }
    
    container.innerHTML = html;
  }

  // Draw sparkline mini-charts
  function drawSparklines(modal, sparklineData, bestThroughput, worstThroughput) {
    const canvases = modal.querySelectorAll('.sparkline-canvas');
    if (canvases.length === 0 || sparklineData.length === 0) return;

    // We only draw one sparkline per group showing the trend across configs
    // For simplicity, draw the same sparkline in each row of a group (showing all configs)
    canvases.forEach((canvas, idx) => {
      const ctx = canvas.getContext('2d');
      const width = canvas.width;
      const height = canvas.height;
      
      // Clear
      ctx.clearRect(0, 0, width, height);
      
      // Draw background
      ctx.fillStyle = 'rgba(255,255,255,0.02)';
      ctx.fillRect(0, 0, width, height);
      
      // Calculate scaling
      const maxVal = bestThroughput || 1;
      const minVal = worstThroughput || 0;
      const range = maxVal - minVal || 1;
      
      const padding = 2;
      const plotWidth = width - 2 * padding;
      const plotHeight = height - 2 * padding;
      
      // Draw line - use actual color value since CSS variables don't work in canvas
      const greenColor = '#2ecc71';
      ctx.beginPath();
      ctx.strokeStyle = greenColor;
      ctx.lineWidth = 1.5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      
      sparklineData.forEach((point, i) => {
        const x = padding + (i / Math.max(1, sparklineData.length - 1)) * plotWidth;
        const y = padding + plotHeight - ((point.y - minVal) / range) * plotHeight;
        if (i === 0) {
          ctx.moveTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
      });
      ctx.stroke();
      
      // Draw best point
      if (sparklineData.length > 0) {
        const bestIdx = sparklineData.reduce((maxIdx, pt, i) => pt.y > sparklineData[maxIdx].y ? i : maxIdx, 0);
        const bestPt = sparklineData[bestIdx];
        const x = padding + (bestIdx / Math.max(1, sparklineData.length - 1)) * plotWidth;
        const y = padding + plotHeight - ((bestPt.y - minVal) / range) * plotHeight;
        ctx.beginPath();
        ctx.fillStyle = greenColor;
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    });
  }

  // Setup sortable table headers
  function setupSortableTables(modal) {
    const tables = modal.querySelectorAll('.benchmark-table');
    tables.forEach(table => {
      const headers = table.querySelectorAll('th[data-sort]');
      headers.forEach(header => {
        header.style.cursor = 'pointer';
        header.onclick = () => sortTable(table, header);
      });
    });
  }

  // Sort table by column
  function sortTable(table, header) {
    const sortKey = header.dataset.sort;
    const isNumeric = header.classList.contains('sort-numeric');
    const tbody = table.querySelector('tbody');
    const rows = Array.from(tbody.querySelectorAll('tr'));
    
    // Determine sort direction
    const currentAsc = header.classList.contains('sorted-asc');
    const currentDesc = header.classList.contains('sorted-desc');
    let direction = 'asc';
    if (currentAsc) direction = 'desc';
    else if (currentDesc) direction = 'asc';
    
    // Update header classes
    table.querySelectorAll('th').forEach(h => {
      h.classList.remove('sorted-asc', 'sorted-desc');
    });
    header.classList.add(direction === 'asc' ? 'sorted-asc' : 'sorted-desc');
    
    // Sort rows
    rows.sort((a, b) => {
      let aVal, bVal;
      
      switch (sortKey) {
        case 'config':
          aVal = a.cells[0].textContent.trim();
          bVal = b.cells[0].textContent.trim();
          break;
        case 'type':
          aVal = a.cells[1].textContent.trim();
          bVal = b.cells[1].textContent.trim();
          break;
        case 'date':
          aVal = a.cells[2].textContent.trim();
          bVal = b.cells[2].textContent.trim();
          break;
        case 'target':
          aVal = a.cells[3].textContent.trim();
          bVal = b.cells[3].textContent.trim();
          break;
        case 'throughput':
          aVal = parseFloat(a.cells[4].textContent) || -Infinity;
          bVal = parseFloat(b.cells[4].textContent) || -Infinity;
          break;
        case 'latency':
          aVal = parseFloat(a.cells[5].textContent) || Infinity;
          bVal = parseFloat(b.cells[5].textContent) || Infinity;
          break;
        case 'status':
          aVal = a.cells[7].textContent.trim();
          bVal = b.cells[7].textContent.trim();
          break;
        default:
          return 0;
      }
      
      if (isNumeric) {
        return direction === 'asc' ? aVal - bVal : bVal - aVal;
      } else {
        const cmp = String(aVal).localeCompare(String(bVal));
        return direction === 'asc' ? cmp : -cmp;
      }
    });
    
    // Re-append sorted rows
    rows.forEach(row => tbody.appendChild(row));
  }

  // Setup expandable ctx_size groups
  function setupExpandableGroups(modal) {
    const headers = modal.querySelectorAll('.ctx-group-header');
    headers.forEach(header => {
      header.onclick = () => {
        const bodyId = header.dataset.group;
        const body = document.getElementById(bodyId);
        if (body) {
          const isCollapsed = header.classList.toggle('collapsed');
          body.classList.toggle('collapsed', isCollapsed);
        }
      };
    });
  }

  // Toggle all groups
  function toggleAllGroups(modal) {
    const headers = modal.querySelectorAll('.ctx-group-header');
    const allCollapsed = Array.from(headers).every(h => h.classList.contains('collapsed'));
    headers.forEach(header => {
      const bodyId = header.dataset.group;
      const body = document.getElementById(bodyId);
      if (body) {
        header.classList.toggle('collapsed', !allCollapsed);
        body.classList.toggle('collapsed', !allCollapsed);
      }
    });
  }

  // Apply best settings to model
  async function applyBestSettings(modal, result, optimalSettings) {
    const btn = modal.querySelector("#apply-best-settings-btn");
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Applying...";
    
    try {
      const response = await fetch('/api/model/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: result.model,
          config: optimalSettings
        })
      });
      
      const data = await response.json();
      if (data.success) {
        btn.textContent = "✓ Applied!";
        btn.style.background = "var(--green)";
        // Refresh the model tile
        if (window.renderTiles) {
          window.renderTiles();
        }
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
          btn.disabled = false;
        }, 2000);
      } else {
        throw new Error(data.error || "Failed to apply settings");
      }
    } catch (err) {
      btn.textContent = "✗ Failed";
      btn.style.background = "var(--red)";
      console.error("Failed to apply best settings:", err);
      alert(`Failed to apply best settings: ${err.message}`);
      setTimeout(() => {
        btn.textContent = originalText;
        btn.style.background = "";
        btn.disabled = false;
      }, 2000);
    }
  }

  // Copy results as JSON
  function copyResultsAsJson(modal, result) {
    const btn = modal.querySelector("#copy-json-btn");
    const originalText = btn.textContent;
    
    const exportData = {
      model: result.model,
      optimization_target: result.optimization_target,
      duration_sec: result.duration_sec,
      cached: result.cached,
      cache_key: result.cache_key,
      hardware_info: result.hardware_info,
      optimal_settings: result.optimal_settings,
      benchmark_results: result.benchmark_results,
      exported_at: new Date().toISOString()
    };
    
    navigator.clipboard.writeText(JSON.stringify(exportData, null, 2))
      .then(() => {
        btn.textContent = "✓ Copied!";
        btn.style.background = "var(--green)";
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      })
      .catch(err => {
        btn.textContent = "✗ Failed";
        btn.style.background = "var(--red)";
        console.error("Failed to copy JSON:", err);
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      });
  }

  // Copy results as CSV
  function copyResultsAsCsv(modal, result) {
    const btn = modal.querySelector("#copy-csv-btn");
    const originalText = btn.textContent;
    
    const results = result.benchmark_results || [];
    const headers = ['Model', 'Config', 'Type', 'Date/Time', 'Target', 'Throughput (tok/s)', 'Latency (ms)', 'Status', 'Error'];
    
    const rows = results.map(r => {
      const benchmarkParamKeys = new Set([
        "n_gpu_layers", "gpu_layers", "batch_size", "ubatch_size", 
        "threads", "threads_batch", "cache_type_k", "cache_type_v", 
        "flash_attn", "ctx_size", "parallel", "numa", "numa_value",
        "cpu_affinity", "cpu_strict", "spec_type", "spec_draft_n_max",
        "cache_reuse", "cache_ram", "swa_full"
      ]);
      const filteredConfig = r.config ? Object.entries(r.config)
        .filter(([k]) => benchmarkParamKeys.has(k))
        .map(([k,v]) => `${k}=${v}`)
        .join('; ') : 'N/A';
      
      let dateStr = 'N/A';
      if (r.timestamp) {
        const date = new Date(r.timestamp * 1000);
        dateStr = date.toLocaleString();
      }
      
      const testType = r.test_type || (r.optimization_target === 'current_config_test' ? 'custom' : 'automatic');
      const target = r.optimization_target || result.optimization_target || 'balanced';
      const throughput = r.success && r.tg_avg ? r.tg_avg.toFixed(1) : 'N/A';
      const latency = r.success && r.tg_avg ? (1000 / r.tg_avg).toFixed(1) : 'N/A';
      const status = r.success ? 'Success' : 'Failed';
      const error = r.error || '';
      
      return [result.model, filteredConfig, testType, dateStr, target, throughput, latency, status, error]
        .map(v => `"${String(v).replace(/"/g, '""')}"`)
        .join(',');
    });
    
    const csv = [headers.join(','), ...rows].join('\n');
    
    navigator.clipboard.writeText(csv)
      .then(() => {
        btn.textContent = "✓ Copied!";
        btn.style.background = "var(--green)";
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      })
      .catch(err => {
        btn.textContent = "✗ Failed";
        btn.style.background = "var(--red)";
        console.error("Failed to copy CSV:", err);
        setTimeout(() => {
          btn.textContent = originalText;
          btn.style.background = "";
        }, 2000);
      });
  }

  // Attach start model button listener
  const startBtn = document.getElementById(`start-model-${modelSafeId}`);
  if (startBtn) {
    startBtn.addEventListener("click", () => {
      act(modelName, 'start');
    });
  }

  // Attach stop model button listener
  const stopBtn = document.getElementById(`stop-model-${modelSafeId}`);
  if (stopBtn) {
    stopBtn.addEventListener("click", () => {
      if (!confirm(`Stop model "${modelName}"?`)) return;
      act(modelName, 'stop');
    });
  }

  // Auto-search for HF repo if not configured and not already attempted
  if (!data.repo && !autoSearchAttempted.has(modelName)) {
    autoSearchAttempted.add(modelName);
    const statusEl = document.getElementById(`hf-search-status-${modelSafeId}`);
    if (statusEl) {
      statusEl.textContent = "Automatically searching Hugging Face...";
      statusEl.style.display = "block";
    }
    autoSearchAndSelectRepo(modelName);
  }

  // If no repo after attempting auto-search, skip metadata fetch
  if (!data.repo) {
    return;
  }

  // Fetch HF metadata asynchronously
  try {
    const resp = await fetch(
      `/api/hf-metadata?model=${encodeURIComponent(modelName)}`,
    );
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      const msg = err.error || "Failed to load Hugging Face metadata";
      document.getElementById("hf-metadata-error").textContent = msg;
      document.getElementById("hf-metadata-error").style.display = "block";
      document.getElementById("hf-metadata-loading").style.display = "none";
      return;
    }
    const meta = await resp.json();
    document.getElementById("hf-metadata-loading").style.display = "none";

    let metaHtml = '<div class="panel-grid">';

    if (meta.downloads !== undefined) {
      metaHtml += `<div class="panel-item"><span class="label">Downloads</span><span class="value">${he(meta.downloads.toLocaleString())}</span></div>`;
    }
    if (meta.likes !== undefined) {
      metaHtml += `<div class="panel-item"><span class="label">Likes</span><span class="value">${he(meta.likes.toLocaleString())}</span></div>`;
    }
    if (meta.author) {
      metaHtml += `<div class="panel-item"><span class="label">Author</span><span class="value">${he(meta.author)}</span></div>`;
    }
    if (meta.lastModified) {
      const date = new Date(meta.lastModified).toLocaleDateString();
      metaHtml += `<div class="panel-item"><span class="label">Updated</span><span class="value">${he(date)}</span></div>`;
    }
    if (Array.isArray(meta.tags) && meta.tags.length > 0) {
      metaHtml += `<div class="panel-item full-width"><span class="label">Tags</span><span class="value">`;
      meta.tags.slice(0, 8).forEach((tag) => {
        metaHtml += `<span class="tag">${he(tag)}</span>`;
      });
      if (meta.tags.length > 8) {
        metaHtml += `<span class="tag">+${meta.tags.length - 8} more</span>`;
      }
      metaHtml += `</span></div>`;
    }
    if (meta.pipeline_tag) {
      metaHtml += `<div class="panel-item"><span class="label">Type</span><span class="value">${he(meta.pipeline_tag)}</span></div>`;
    }
    if (meta.description) {
      const maxLen = 200;
      const desc =
        meta.description.length > maxLen
          ? meta.description.substring(0, maxLen) + "..."
          : meta.description;
      metaHtml += `<div class="panel-item full-width"><span class="label">Description</span><span class="value" style="white-space: pre-wrap;">${he(desc)}</span></div>`;
    }
    if (meta.repo) {
      const repoUrl = `https://huggingface.co/${meta.repo}`;
      metaHtml += `<div class="panel-item full-width"><a href="${he(repoUrl)}" target="_blank" rel="noopener">View on Hugging Face ↗</a></div>`;
    }

    metaHtml += `</div>`;
    document.getElementById("hf-metadata-content").innerHTML = metaHtml;
    document.getElementById("hf-metadata-content").style.display = "block";
  } catch (e) {
    document.getElementById("hf-metadata-loading").style.display = "none";
    document.getElementById("hf-metadata-error").textContent =
      "Network error while fetching metadata";
    document.getElementById("hf-metadata-error").style.display = "block";
  }
}

// Tooltip element for metrics
let metricsTooltip = null;
let metricsTooltipInterval = null;
let metricsTooltipContext = null; // { modelName, port, tile }

/**
 * Show metrics tooltip for a running model tile
 * @param {HTMLElement} tile - The tile element
 * @param {string} modelName - Model name
 * @param {number} port - Model port
 */
async function showMetricsTooltip(tile, modelName, port) {
  console.log('showMetricsTooltip called for', modelName, 'port', port);
  console.log('window.fetchModelMetrics:', typeof window.fetchModelMetrics);
  console.log('window.formatMetricsTooltip:', typeof window.formatMetricsTooltip);
  
  // Remove any existing tooltip
  hideMetricsTooltip();
  
  // Store context for auto-refresh
  metricsTooltipContext = { modelName, port, tile };
  
  // Show loading state
  const tooltip = document.createElement('div');
  tooltip.className = 'metrics-tooltip-popup';
  tooltip.innerHTML = '<div class="metrics-tooltip">Loading metrics...</div>';
  document.body.appendChild(tooltip);
  metricsTooltip = tooltip;
  
  // Position tooltip near the tile - getBoundingClientRect is viewport-relative
  // For position: fixed, use viewport coordinates directly (no scrollY)
  const rect = tile.getBoundingClientRect();
  tooltip.style.left = rect.left + 'px';
  tooltip.style.top = (rect.bottom + 8) + 'px';
  
  // Fetch and update metrics
  await updateTooltipContent(tooltip, modelName, port);
  
  // Start auto-refresh interval (every 3 seconds)
  if (metricsTooltipInterval) {
    clearInterval(metricsTooltipInterval);
  }
  metricsTooltipInterval = setInterval(async () => {
    if (!metricsTooltip || !metricsTooltipContext) return;

    // Stop polling if the model is no longer present/running (e.g. removed from
    // models.json or stopped). Otherwise we keep hammering a dead port and spam
    // the console with net::ERR_CONNECTION_REFUSED.
    const stillRunning = state.currentModelRows?.some(
      (r) => r.port === metricsTooltipContext.port && (r.status || "").startsWith("running")
    );
    if (!stillRunning) {
      hideMetricsTooltip();
      return;
    }

    await updateTooltipContent(
      metricsTooltip,
      metricsTooltipContext.modelName,
      metricsTooltipContext.port,
      true
    );
  }, 3000);
}

/**
 * Update tooltip content with fresh metrics
 * @param {HTMLElement} tooltip - Tooltip element
 * @param {string} modelName - Model name
 * @param {number} port - Model port
 * @param {boolean} bypassCache - If true, fetch fresh data bypassing cache
 */
async function updateTooltipContent(tooltip, modelName, port, bypassCache = false) {
  if (window.fetchModelMetrics) {
    const metrics = await window.fetchModelMetrics(modelName, port, bypassCache);
    if (metricsTooltip === tooltip) {
      tooltip.innerHTML = window.formatMetricsTooltip ? 
        window.formatMetricsTooltip(metrics) : 
        '<div class="metrics-tooltip">No metrics available</div>';
      
      // Reposition if needed (in case content changed size)
      const tooltipRect = tooltip.getBoundingClientRect();
      if (tooltipRect.right > window.innerWidth - 10) {
        tooltip.style.left = (window.innerWidth - tooltipRect.width - 10) + 'px';
      }
      if (tooltipRect.bottom > window.innerHeight - 10) {
        // Move above the tile
        const rect = metricsTooltipContext?.tile?.getBoundingClientRect();
        if (rect) {
          tooltip.style.top = (rect.top - tooltipRect.height - 8) + 'px';
        }
      }
    }
  } else {
    console.error('fetchModelMetrics not available!');
    tooltip.innerHTML = '<div class="metrics-tooltip">Metrics function not loaded</div>';
  }
}

/**
 * Hide metrics tooltip
 */
function hideMetricsTooltip(tile = null) {
  if (metricsTooltip) {
    metricsTooltip.remove();
    metricsTooltip = null;
  }
  if (metricsTooltipInterval) {
    clearInterval(metricsTooltipInterval);
    metricsTooltipInterval = null;
  }
  metricsTooltipContext = null;
}

// Expose functions globally for use in model-manager.js
window.showMetricsTooltip = showMetricsTooltip;
window.hideMetricsTooltip = hideMetricsTooltip;

/**
 * Export model metrics to CSV (background operation)
 * @param {string} modelName - Model name
 * @param {number} port - Model port
 */
async function exportMetrics(modelName, port) {
  try {
    const response = await fetch('/api/export-metrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName })
    });
    const data = await response.json();
    if (data.error) {
      console.error('Export metrics error:', data.error);
    } else {
      console.log('Metrics exported:', data.csv_path);
    }
  } catch (e) {
    console.error('Error exporting metrics:', e);
  }
}
window.exportMetrics = exportMetrics;

// Expose functions globally for use in model-manager.js
window.showMetricsTooltip = showMetricsTooltip;
window.hideMetricsTooltip = hideMetricsTooltip;
window.exportMetrics = exportMetrics;
window.renderTiles = renderTiles;
window.updateTilePrefs = updateTilePrefs;

/**
 * Populate the performance graph model dropdown with current models.
 * Running models appear first (sorted alphabetically), then stopped models (sorted alphabetically).
 * @param {HTMLSelectElement} modelSelect - The dropdown element
 * @param {string} [preSelectModel] - Optional model name to pre-select
 */
function populatePerformanceModelDropdown(modelSelect, preSelectModel) {
  if (!modelSelect) return;

  modelSelect.innerHTML = '<option value="">Select a model</option>';

  const modelRows = state.currentModelRows || [];
  const models = modelRows.filter(r => !r.speculative_decoding_model && !r.mmproj_model && !r.ngram_table_model);

  const runningModels = models.filter(r => r.status && r.status.startsWith("running"));
  const nonRunningModels = models.filter(r => !r.status || !r.status.startsWith("running"));

  // Sort alphabetically within each group
  const sortByName = (a, b) => normalizeModelName(a.model).localeCompare(normalizeModelName(b.model));
  runningModels.sort(sortByName);
  nonRunningModels.sort(sortByName);

  const sortedModels = [...runningModels, ...nonRunningModels];

  const optionsHtml = sortedModels.map(r => {
    const isRunning = r.status && r.status.startsWith("running");
    const indicator = isRunning ? ' ● running' : ' ● stopped';
    const value = r.model;
    return `<option value="${he(String(value))}">${he(String(r.model))}${indicator}</option>`;
  }).join('');

  modelSelect.innerHTML += optionsHtml;

  // Pre-select model if provided
  if (preSelectModel) {
    const matchingOption = modelSelect.querySelector(`option[value="${he(String(preSelectModel))}"]`);
    if (matchingOption) {
      matchingOption.selected = true;
    }
  }
}

/**
 * Show the performance graph modal for a specific model (from tile click)
 * @param {string} modelName - Model name to show
 * @param {number} port - Model port
 * @param {Event} event - Click event for button state
 */
async function openPerformanceGraphModal(modelName, port, event) {
  try {
    if (event && event.target) {
      const btn = event.target;
      const originalText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '📈 Loading...';
    }

    const modelSelect = document.getElementById('model-select');
    populatePerformanceModelDropdown(modelSelect, modelName);

    // Re-register cleanup callback for each open/close cycle
    // (ModalManager deletes the callback after close)
    if (typeof window.cleanupPerformanceGraph === 'function') {
      ModalManager.register('performance-graph-modal', window.cleanupPerformanceGraph);
    }

    // Open the performance graph modal via ModalManager FIRST
    // This ensures the canvas is visible when Chart.js initializes
    ModalManager.open('performance-graph-modal');

    // Start auto-refresh for the performance graph (60-second interval)
    if (typeof window.startPerformanceGraphAutoRefresh === 'function') {
      window.startPerformanceGraphAutoRefresh();
    }

    // Defer loading metrics until after the browser has painted the modal,
    // so the canvas elements have proper dimensions from the flex layout.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (modelSelect && typeof loadModelMetrics === 'function') {
          loadModelMetrics({ target: modelSelect });
        }
      });
    });

    if (event && event.target) {
      const btn = event.target;
      btn.disabled = false;
      btn.textContent = '📈 Performance';
    }
  } catch (e) {
    console.error('Error opening performance graph:', e);
    if (event && event.target) {
      const btn = event.target;
      btn.disabled = false;
      btn.textContent = '📈 Performance';
    }
  }
}
window.openPerformanceGraphModal = openPerformanceGraphModal;

/**
 * Show the performance graph modal and prompt for model selection (from toolbar)
 */
export function showPerformanceModal() {
  const modelSelect = document.getElementById('model-select');
  const modal = document.getElementById('performance-graph-modal');
  
  // If modelSelect doesn't exist (modal hasn't initialized yet), show an error
  if (!modelSelect) {
    alert('Performance graph modal not initialized. Please refresh the page.');
    return;
  }
  
  // Auto-select the first running model if one is running,
  // so performance metrics load immediately for a running model.
  const modelRows = state.currentModelRows || [];
  const runningModels = modelRows.filter(
    r => !r.speculative_decoding_model && !r.mmproj_model && !r.ngram_table_model && r.status && r.status.startsWith("running")
  );
  runningModels.sort((a, b) => normalizeModelName(a.model).localeCompare(normalizeModelName(b.model)));
  const firstRunningModel = runningModels.length > 0 ? runningModels[0].model : null;

  // Populate dropdown, pre-selecting the first running model if available
  populatePerformanceModelDropdown(modelSelect, firstRunningModel);
  
// Show the modal
  ModalManager.open('performance-graph-modal');

  // Start auto-refresh for the performance graph (60-second interval)
  if (typeof window.startPerformanceGraphAutoRefresh === 'function') {
    window.startPerformanceGraphAutoRefresh();
  }

  // Defer loading metrics until after the browser has painted the modal,
  // so the canvas elements have proper dimensions from the flex layout.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (modelSelect && typeof loadModelMetrics === 'function' && modelSelect.value) {
        loadModelMetrics({ target: modelSelect });
      }
    });
  });

  // Add event listener for Open Archive button
  const openArchiveBtn = document.getElementById('open-archive-from-perf-btn');
  if (openArchiveBtn) {
    // Remove any existing listener
    openArchiveBtn.replaceWith(openArchiveBtn.cloneNode(true));
    const newBtn = document.getElementById('open-archive-from-perf-btn');
    if (newBtn) {
      newBtn.addEventListener('click', () => {
        const selectedModel = modelSelect.value;
        if (selectedModel) {
          ModalManager.close('performance-graph-modal');
          // Small delay to let the first modal close
          setTimeout(() => {
            if (window.ArchiveBrowser) {
              window.ArchiveBrowser.open(selectedModel);
            }
          }, 100);
        } else {
          alert('Please select a model first');
        }
      });
    }
  }

  // Wait for modal to be visible, then register cleanup
  setTimeout(() => {
    // Register cleanup for this modal
    if (typeof window.cleanupPerformanceGraph === 'function') {
      ModalManager.register('performance-graph-modal', window.cleanupPerformanceGraph);
    }
  }, 100);
}

window.showPerformanceModal = showPerformanceModal;

/**
 * Start/stop the mnemonic-proxy (and its MCP server) for a model.
 * These controls operate only on the mnemonic-proxy + MCP layer and never
 * touch the running model process, so they are independent of the tile's own
 * Start/Stop button which manages the llama-server model lifecycle.
 *
 * When start is requested, the proxy is started first (via /api/proxy/start);
 * if MCP is enabled for this model it is then brought up separately via
 * /api/proxy/mcp/start (mirroring the auto-start behavior when a model starts).
 * On stop, the MCP server is stopped first (if enabled) followed by the proxy.
 *
 * @param {string} model - Model name
 * @param {boolean} start - true to start, false to stop
 * @param {boolean} [mcpEnabled] - Whether MCP is enabled for this model
 */
async function toggleProxy(model, start, mcpEnabled) {
  const action = start ? 'start' : 'stop';
  // Disable every proxy control button on the tile to prevent double-clicks.
  const controls = document.querySelectorAll('.proxy-status button');
  controls.forEach((b) => { b.disabled = true; });

  try {
    if (start) {
      const res = await fetch(`/api/proxy/start/${encodeURIComponent(model)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (data.error) {
        logHtml(`<b>Proxy start error:</b> ${data.error}`, 'red');
        return;
      }
      logHtml(`<b>Proxy started:</b> ${model} → ${data.status}`, 'green');

      // Bring up the MCP server too when enabled (matches model auto-start).
      if (mcpEnabled === true) {
        const mres = await fetch(`/api/proxy/mcp/start/${encodeURIComponent(model)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const mdata = await mres.json();
        if (mdata.error) {
          logHtml(`<b>MCP start error:</b> ${mdata.error}`, 'orange');
        } else {
          logHtml(`<b>MCP started:</b> ${model} → ${mdata.status || 'started'}`, 'green');
        }
      }
    } else {
      // Stop MCP first (if enabled) so the proxy isn't left with a dangling child.
      if (mcpEnabled === true) {
        const mres = await fetch(`/api/proxy/mcp/stop/${encodeURIComponent(model)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const mdata = await mres.json();
        if (mdata.error && mdata.status !== 'not_running') {
          logHtml(`<b>MCP stop error:</b> ${mdata.error}`, 'orange');
        }
      }
      const res = await fetch(`/api/proxy/stop/${encodeURIComponent(model)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      if (data.error) {
        logHtml(`<b>Proxy stop error:</b> ${data.error}`, 'red');
      } else {
        logHtml(`<b>Proxy stopped:</b> ${model} → ${data.status}`, 'blue');
      }
    }
    // Refresh to update status chips and button enabled/disabled states.
    setTimeout(() => refresh(true), 500);
  } catch (e) {
    console.error('toggleProxy error:', e);
    logHtml(`<b>Proxy ${action} error:</b> ${e}`, 'red');
  } finally {
    controls.forEach((b) => { b.disabled = false; });
  }
}
window.toggleProxy = toggleProxy;

/**
 * Show mnemonic-proxy metrics dashboard for a model
 * @param {string} model - Model name
 */
async function showProxyMetrics(model) {
  let refreshInterval = null;
  let countdownInterval = null;
  let currentModal = null;
  let strataContext = null;
  let conversationId = null;
  let currentTab = 'metrics'; // 'metrics', 'strata', 'journal'
  let journalEvents = null;
  let healthSummary = null;
  let journalFetchError = null;
  let scrollTimeout = null;
  let journalScrollTop = 0;
  
  async function fetchAllData() {
    try {
      // Build strata-context URL with conversation_id if available
      let strataUrl = `/api/proxy/strata-context/${encodeURIComponent(model)}`;
      if (conversationId) {
        strataUrl += `?conversation_id=${encodeURIComponent(conversationId)}`;
      }
      
      // Fetch metrics and strata first (critical), then journal (non-critical)
      const [metricsRes, strataRes] = await Promise.all([
        fetch(`/api/proxy/metrics/${encodeURIComponent(model)}`),
        fetch(strataUrl)
      ]);
      
      const metricsData = await metricsRes.json();
      const strataData = await strataRes.json();
      
      if (metricsData.error) {
        if (currentModal) {
          document.getElementById('proxy-metrics-content').innerHTML = `<div style="color: var(--red); padding: 1rem;">Error: ${he(metricsData.error)}</div>`;
        }
        return;
      }
      
      // Update conversation_id from response if available
      if (strataData.strata_context && strataData.strata_context.conversation_id) {
        conversationId = strataData.strata_context.conversation_id;
      }
      strataContext = strataData.strata_context || null;
      
      // Fetch journal events (non-critical, handle errors gracefully)
      journalFetchError = null;
      try {
        const journalRes = await fetch(`/api/proxy/archive/journal?model=${encodeURIComponent(model)}&limit=200`);
        const journalData = await journalRes.json();
        
        // Handle wrapped response format {success: true, data: {...}}
        const payload = (journalData && journalData.success && journalData.data) ? journalData.data : journalData;
        
        if (payload.error) {
          journalFetchError = payload.error;
          journalEvents = [];
        } else {
          // Transform events: API returns event_type, but code expects event
          journalEvents = (payload.events || []).map(e => ({ ...e, event: e.event_type }));
        }
      } catch (e) {
        console.warn('Journal fetch failed:', e);
        journalFetchError = e.message;
        journalEvents = [];
      }
      
      healthSummary = computeHealthSummary(journalEvents, strataContext);
      renderCurrentTab(metricsData.metrics, metricsData.raw);
    } catch (e) {
      console.error('showProxyMetrics error:', e);
      if (currentModal) {
        document.getElementById('proxy-metrics-content').innerHTML = `<div style="color: var(--red); padding: 1rem;">Error: ${he(e.message)}</div>`;
      }
    }
  }
  
  function computeHealthSummary(events, strata) {
    const summary = {
      maskReuseGap: null,      // % gap between virtual and active tokens (last N events)
      guardPressure: 0,        // frequency of guard events
      recentErrors: 0,         // count of error events in recent events
      lastKvArchive: null,     // last kv_archive outcome
    };
    
    if (!events || events.length === 0) return summary;
    
    // Analyze last 50 events for trends
    const recentEvents = events.slice(-50);
    
    // Helper to get data object from event
    const getData = (e) => e.data || {};
    
    // Mask reuse gap: average of (virtual_tokens - active_tokens) / virtual_tokens for request events
    // Data is in e.data object
    const requestEvents = recentEvents.filter(e => e.event === 'request' && getData(e).virtual_tokens && getData(e).prompt_tokens);
    if (requestEvents.length > 0) {
      const gaps = requestEvents.map(e => {
        const d = getData(e);
        const virtual = d.virtual_tokens || 0;
        const active = d.prompt_tokens || 0;
        return virtual > 0 ? ((virtual - active) / virtual) * 100 : 0;
      });
      summary.maskReuseGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    }
    
    // Guard pressure: count of window_guard events (API uses window_guard, not guard)
    summary.guardPressure = recentEvents.filter(e => e.event === 'window_guard').length;
    
    // Recent errors: check for error events in data or event type
    summary.recentErrors = recentEvents.filter(e => 
      e.event === 'error' || e.event === 'error_recover' || getData(e).error
    ).length;
    
    // Last kv_archive outcome: check for kv_archive or archive_save events
    const kvArchiveEvents = events.filter(e => e.event === 'kv_archive' || e.event === 'archive_save');
    if (kvArchiveEvents.length > 0) {
      const last = kvArchiveEvents[kvArchiveEvents.length - 1];
      const d = getData(last);
      summary.lastKvArchive = {
        success: last.success !== false && d.success !== false,
        savings: d.bytes_saved || d.savings || 0,
        duration: d.duration_ms || d.duration || 0,
        timestamp: last.timestamp || last.time || null
      };
    }
    
    return summary;
  }
  
  function formatJournalEvent(event) {
    const evType = event.event;
    // timestamp is already an ISO-8601 string from the backend, don't multiply by 1000
    const time = event.timestamp ? new Date(event.timestamp).toLocaleTimeString() : 'N/A';
    // Use conversation_id from normalized event, fallback to conv
    const conv = event.conversation_id ? `${String(event.conversation_id).slice(0, 8)}...` : (event.conv ? `${String(event.conv).slice(0, 8)}...` : 'N/A');
    
    // Helper to get data from event.data object with fallback to event itself
    const d = event.data || {};
    const get = (key, fallback) => d[key] !== undefined ? d[key] : (event[key] !== undefined ? event[key] : fallback);
    
    let icon = '📝';
    let color = 'var(--text)';
    let summaryParts = [];
    let detailParts = [];
    
    switch (evType) {
      case 'request': {
        icon = '📥';
        color = 'var(--blue)';
        const reused = get('reused', 0);
        const virtual = get('virtual_tokens', 0);
        const prompt = get('prompt_tokens', 0);
        const reusePct = virtual > 0 ? ((reused / virtual) * 100).toFixed(1) : 0;
        summaryParts = [
          { label: 'Prompt', value: prompt, isNum: true },
          { label: 'Reused', value: reused, isNum: true, pct: reusePct },
          { label: 'Virtual', value: virtual, isNum: true }
        ];
        if (get('invalidation_cause')) {
          detailParts.push({ label: 'Invalidation', value: get('invalidation_cause') });
        }
        if (get('seg') !== undefined) {
          detailParts.push({ label: 'Segment', value: get('seg') });
        }
        if (get('mode')) {
          detailParts.push({ label: 'Mode', value: get('mode') });
        }
        break;
      }
      case 'mask':
      case 'mask_invalidate': {
        icon = evType === 'mask' ? '🎭' : '🎭⚡';
        color = 'var(--purple)';
        const delta = get('delta', 0);
        const ratio = get('ratio', 0);
        const saved = get('tokens_saved', 0);
        summaryParts = [
          { label: 'Delta', value: delta, isNum: true },
          { label: 'Ratio', value: (ratio * 100).toFixed(1) + '%' },
          { label: 'Saved', value: saved, isNum: true, suffix: 'tokens' }
        ];
        if (get('reason')) {
          detailParts.push({ label: 'Reason', value: get('reason') });
        }
        break;
      }
      case 'window_guard':
      case 'guard': {
        icon = '🛡️';
        color = 'var(--orange)';
        const action = get('action', 'unknown');
        const pressure = get('window_pressure', get('pressure', 0));
        summaryParts = [
          { label: 'Action', value: action },
          { label: 'Window Pressure', value: pressure, isNum: true }
        ];
        if (get('trigger')) {
          detailParts.push({ label: 'Trigger', value: get('trigger') });
        }
        break;
      }
      case 'compress': {
        icon = '🗜️';
        color = 'var(--teal)';
        const ratio = get('ratio', get('compression_ratio', 0));
        const saved = get('bytes_saved', get('saved', 0));
        const duration = get('duration_ms', get('duration', 0));
        summaryParts = [
          { label: 'Ratio', value: (ratio * 100).toFixed(1) + '%' },
          { label: 'Saved', value: saved, isNum: true, suffix: 'bytes' },
          { label: 'Duration', value: duration, isNum: true, suffix: 'ms' }
        ];
        if (get('method')) {
          detailParts.push({ label: 'Method', value: get('method') });
        }
        break;
      }
      case 'error':
      case 'error_recover': {
        icon = evType === 'error' ? '❌' : '🔄';
        color = 'var(--red)';
        const message = get('message', get('error', 'Unknown error'));
        summaryParts = [{ label: '', value: message }];
        if (get('code')) {
          detailParts.push({ label: 'Code', value: get('code') });
        }
        if (get('recovered') === true) {
          summaryParts.push({ label: '', value: '(Recovered)' });
        }
        break;
      }
      case 'warn':
      case 'warning': {
        icon = '⚠️';
        color = 'var(--warning)';
        const message = get('message', get('warning', 'Warning'));
        summaryParts = [{ label: '', value: message }];
        break;
      }
      case 'recall':
      case 'recall_use': {
        icon = '🔁';
        color = 'var(--green)';
        const count = get('count', 1);
        const tokens = get('tokens', 0);
        summaryParts = [
          { label: 'Recalls', value: count, isNum: true },
          { label: 'Tokens', value: tokens, isNum: true }
        ];
        break;
      }
      case 'kv_archive':
      case 'archive_save': {
        icon = '💾';
        color = 'var(--info)';
        const success = get('success', true) !== false;
        const savings = get('bytes_saved', get('savings', 0));
        const duration = get('duration_ms', get('duration', 0));
        summaryParts = [
          { label: '', value: success ? 'Success' : 'Failed' },
          { label: 'Saved', value: savings, isNum: true, suffix: 'bytes' },
          { label: 'Duration', value: duration, isNum: true, suffix: 'ms' }
        ];
        break;
      }
      default: {
        icon = '📄';
        color = 'var(--text2)';
        summaryParts = [{ label: '', value: JSON.stringify(event).slice(0, 200) }];
      }
    }
    
    return { icon, color, summaryParts, detailParts, time, conv, type: evType };
  }
  
  function renderHealthBadges() {
    if (!healthSummary) return '';
    
    const badges = [];
    
    // Mask Reuse Gap
    if (healthSummary.maskReuseGap !== null) {
      const gap = healthSummary.maskReuseGap;
      const badgeColor = gap < 20 ? 'var(--success)' : gap < 50 ? 'var(--warning)' : 'var(--red)';
      const badgeLabel = gap < 20 ? 'Good' : gap < 50 ? 'Fair' : 'Poor';
      badges.push(`
        <div style="background: ${badgeColor}20; border: 1px solid ${badgeColor}; border-radius: 6px; padding: 0.5rem 0.75rem; display: flex; flex-direction: column; align-items: center; min-width: 100px;" title="Percentage of mask tokens that were reused from the KV cache. Lower is better - indicates more unique content being processed.">
          <div style="font-size: 0.65rem; color: var(--text2); text-transform: uppercase;">Mask Reuse Gap</div>
          <div style="font-size: 1.25rem; font-weight: 700; color: ${badgeColor}; font-family: monospace;">${gap.toFixed(1)}%</div>
          <div style="font-size: 0.6rem; color: ${badgeColor}; text-transform: uppercase;">${badgeLabel}</div>
        </div>
      `);
    }
    
    // Guard Pressure
    badges.push(`
      <div style="background: var(--surface2); border: 1px solid var(--surface3); border-radius: 6px; padding: 0.5rem 0.75rem; display: flex; flex-direction: column; align-items: center; min-width: 100px;" title="Number of guard rail checks triggered in the last 50 events. Higher values indicate more frequent policy enforcement actions.">
        <div style="font-size: 0.65rem; color: var(--text2); text-transform: uppercase;">Guard Pressure</div>
        <div style="font-size: 1.25rem; font-weight: 700; color: ${healthSummary.guardPressure > 5 ? 'var(--red)' : healthSummary.guardPressure > 2 ? 'var(--warning)' : 'var(--success)'}; font-family: monospace;">${healthSummary.guardPressure}</div>
        <div style="font-size: 0.6rem; color: var(--text2); text-transform: uppercase;">Events (last 50)</div>
      </div>
    `);
    
    // Recent Errors
    const errorColor = healthSummary.recentErrors > 0 ? 'var(--red)' : 'var(--success)';
    badges.push(`
      <div style="background: ${errorColor}20; border: 1px solid ${errorColor}; border-radius: 6px; padding: 0.5rem 0.75rem; display: flex; flex-direction: column; align-items: center; min-width: 100px;" title="Number of error events detected in the last 50 journal entries. Zero indicates no errors.">
        <div style="font-size: 0.65rem; color: var(--text2); text-transform: uppercase;">Recent Errors</div>
        <div style="font-size: 1.25rem; font-weight: 700; color: ${errorColor}; font-family: monospace;">${healthSummary.recentErrors}</div>
        <div style="font-size: 0.6rem; color: var(--text2); text-transform: uppercase;">Events (last 50)</div>
      </div>
    `);
    
    // Last KV Archive
    if (healthSummary.lastKvArchive) {
      const kv = healthSummary.lastKvArchive;
      const kvColor = kv.success ? 'var(--success)' : 'var(--red)';
      badges.push(`
        <div style="background: ${kvColor}20; border: 1px solid ${kvColor}; border-radius: 6px; padding: 0.5rem 0.75rem; display: flex; flex-direction: column; align-items: center; min-width: 120px;" title="Timestamp and status of the most recent KV cache archive event. Indicates when the model's key-value cache was last persisted to disk.">
          <div style="font-size: 0.65rem; color: var(--text2); text-transform: uppercase;">Last KV Archive</div>
          <div style="font-size: 0.85rem; font-weight: 700; color: ${kvColor};">${kv.success ? '✓ Success' : '✗ Failed'}</div>
          <div style="font-size: 0.6rem; color: var(--text2);">Saved: ${heNum(kv.savings)}B</div>
        </div>
      `);
    } else {
      badges.push(`
        <div style="background: var(--surface2); border: 1px dashed var(--surface3); border-radius: 6px; padding: 0.5rem 0.75rem; display: flex; flex-direction: column; align-items: center; min-width: 120px; color: var(--text2);" title="Timestamp and status of the most recent KV cache archive event. Indicates when the model's key-value cache was last persisted to disk.">
          <div style="font-size: 0.65rem; text-transform: uppercase;">Last KV Archive</div>
          <div style="font-size: 0.85rem;">N/A</div>
          <div style="font-size: 0.6rem;">No archive events</div>
        </div>
      `);
    }
    
    return `
      <div style="display: flex; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 8px; border: 1px solid var(--surface3);">
        <div style="font-size: 0.7rem; color: var(--text2); text-transform: uppercase; letter-spacing: 0.05em; width: 100%; margin-bottom: 0.5rem;">Health Summary (from recent journal events)</div>
        ${badges.join('')}
      </div>
    `;
  }
  
  function renderJournalTab() {
    // Show journal fetch error if any
    if (journalFetchError) {
      return `
        <div style="text-align: center; color: var(--red); padding: 2rem;">
          <div style="font-weight: 600; margin-bottom: 0.5rem;">⚠ Failed to load journal events</div>
          <div style="font-size: 0.85rem; color: var(--text2);">${he(journalFetchError)}</div>
          <button id="journal-refresh-now" class="btn-secondary" style="margin-top: 1rem; padding: 0.4rem 1rem;">🔄 Retry</button>
        </div>
      `;
    }
    
    if (!journalEvents || journalEvents.length === 0) {
      return `
        <div style="text-align: center; color: var(--text2); padding: 2rem;">
          No journal events available
        </div>
      `;
    }
    
    // Show most recent events first
    const displayEvents = [...journalEvents].slice(0, 100);
    
    let html = `
      <div style="margin-bottom: 1rem; flex-shrink: 0;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; flex-wrap: wrap; gap: 0.5rem;">
          <span style="font-size: 0.85rem; color: var(--text2);">Showing ${displayEvents.length} of ${journalEvents.length} events</span>
          <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
            <button id="journal-refresh-now" class="btn-secondary" style="padding: 0.25rem 0.75rem; font-size: 0.8rem;">🔄 Refresh</button>
            <button id="journal-open-archive" class="btn-primary" style="padding: 0.25rem 0.75rem; font-size: 0.8rem;">📂 Open in Archive Browser</button>
          </div>
        </div>
      </div>
    `;
    
    html += `
      <div id="journal-events-table" style="flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--surface3); border-radius: 8px; background: var(--surface2);">
        <table style="width: 100%; border-collapse: collapse; font-size: 0.75rem;">
          <thead>
            <tr style="background: var(--surface3);">
              <th style="padding: 0.5rem; text-align: left; background: var(--surface3); position: sticky; top: 0; z-index: 1; border-bottom: 1px solid var(--surface3); white-space: nowrap;">Time</th>
              <th style="padding: 0.5rem; text-align: left; background: var(--surface3); position: sticky; top: 0; z-index: 1; border-bottom: 1px solid var(--surface3); white-space: nowrap;">Type</th>
              <th style="padding: 0.5rem; text-align: left; background: var(--surface3); position: sticky; top: 0; z-index: 1; border-bottom: 1px solid var(--surface3);">Conversation</th>
              <th style="padding: 0.5rem; text-align: left; background: var(--surface3); position: sticky; top: 0; z-index: 1; border-bottom: 1px solid var(--surface3);">Summary</th>
              <th style="padding: 0.5rem; text-align: left; background: var(--surface3); position: sticky; top: 0; z-index: 1; border-bottom: 1px solid var(--surface3);">Details</th>
            </tr>
          </thead>
          <tbody>
    `;
    
    // Helper to format summary parts for display
    function formatSummaryParts(parts) {
      return parts.map(p => {
        let val = p.value;
        if (p.isNum && typeof val === 'number') {
          val = heNum(val);
        } else {
          val = he(String(val));
        }
        if (p.suffix) val += ' ' + p.suffix;
        if (p.pct !== undefined) val += ' (' + p.pct + '%)';
        if (p.label) return `${he(p.label)}: ${val}`;
        return val;
      }).join(', ');
    }
    
    // Helper to format detail parts for display
    function formatDetailParts(parts) {
      return parts.map(p => `${he(p.label)}: ${he(String(p.value))}`).join(' | ');
    }
    
    for (const event of displayEvents) {
      const formatted = formatJournalEvent(event);
      const rowColor = formatted.color;
      
      const summaryStr = formatSummaryParts(formatted.summaryParts);
      const detailsStr = formatDetailParts(formatted.detailParts);
      
      html += `
        <tr style="border-bottom: 1px solid var(--surface3); transition: background 0.1s;">
          <td style="padding: 0.5rem; font-family: monospace; color: var(--text2); white-space: nowrap;">${he(formatted.time)}</td>
          <td style="padding: 0.5rem; white-space: nowrap;">
            <span style="color: ${he(rowColor)}; font-weight: 600;">${he(formatted.icon)} ${he(formatted.type)}</span>
          </td>
          <td style="padding: 0.5rem; font-family: monospace; color: var(--text); max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${he(formatted.conv)}</td>
          <td style="padding: 0.5rem; color: var(--text); max-width: 400px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${summaryStr}</td>
          <td style="padding: 0.5rem; color: var(--text2); font-size: 0.7rem; max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${detailsStr}</td>
        </tr>
      `;
    }
    
    html += `
          </tbody>
        </table>
      </div>
    `;
    
    return html;
  }
  
  function renderMetricsTab(metrics, raw) {
    // Helper to get first metric value
    const getMetric = (key) => {
      const m = metrics[key];
      return (m && m.length > 0) ? m[0].value : null;
    };
    
    // Calculate derived rates
    const promptTokens = getMetric('llamacpp:prompt_tokens_total');
    const promptSeconds = getMetric('llamacpp:prompt_seconds_total');
    const genTokens = getMetric('llamacpp:tokens_predicted_total');
    const genSeconds = getMetric('llamacpp:tokens_predicted_seconds_total');
    
    const promptEvalRate = (promptTokens !== null && promptSeconds !== null && promptSeconds > 0) 
      ? (promptTokens / promptSeconds).toFixed(2) 
      : 'N/A';
    const genEvalRate = (genTokens !== null && genSeconds !== null && genSeconds > 0) 
      ? (genTokens / genSeconds).toFixed(2) 
      : 'N/A';
    
    // Key metrics to highlight with tooltips
    const keyMetrics = [
      { key: 'llamacpp:prompt_tokens_total', label: 'Prompt Tokens Total', format: (v) => v.toLocaleString(), tooltip: 'Total number of prompt tokens processed by the model since proxy start' },
      { key: 'llamacpp:prompt_tokens_cached_total', label: 'Cached Prompt Tokens', format: (v) => v.toLocaleString(), tooltip: 'Total prompt tokens served from KV cache (reused from previous requests)' },
      { key: 'llamacpp:tokens_predicted_total', label: 'Predicted Tokens Total', format: (v) => v.toLocaleString(), tooltip: 'Total number of generated/predicted tokens since proxy start' },
      { key: 'llamacpp:prompt_seconds_total', label: 'Prompt Processing Time (s)', format: (v) => v.toFixed(2), tooltip: 'Cumulative time spent processing prompt tokens (prefill phase) in seconds' },
      { key: 'llamacpp:tokens_predicted_seconds_total', label: 'Generation Time (s)', format: (v) => v.toFixed(2), tooltip: 'Cumulative time spent generating tokens (decode phase) in seconds' },
      // Derived rate metrics
      { key: 'prompt_eval_rate', label: 'Prompt Eval Rate (Tokens/s)', value: promptEvalRate, format: (v) => v, tooltip: 'Prompt tokens per second (prompt_tokens_total / prompt_seconds_total)' },
      { key: 'gen_eval_rate', label: 'Gen Eval Rate (Tokens/s)', value: genEvalRate, format: (v) => v, tooltip: 'Generated tokens per second (tokens_predicted_total / tokens_predicted_seconds_total)' },
      { key: 'llamacpp:n_decode_total', label: 'Decode Calls', format: (v) => v.toLocaleString(), tooltip: 'Total number of decode iterations (forward passes) performed' },
      { key: 'llamacpp:n_tokens_max', label: 'Max Sequence Length', format: (v) => v.toLocaleString(), tooltip: 'Maximum sequence length (in tokens) observed across all requests' },
      { key: 'llamacpp:spec_decode_num_draft_tokens_total', label: 'Speculative Draft Tokens', format: (v) => v.toLocaleString(), tooltip: 'Total speculative draft tokens proposed by draft model (speculative decoding)' },
      { key: 'llamacpp:spec_decode_num_accepted_tokens_total', label: 'Speculative Accepted Tokens', format: (v) => v.toLocaleString(), tooltip: 'Total speculative draft tokens accepted by target model (speculative decoding)' },
      { key: 'llamacpp:requests_processing', label: 'Requests Processing', format: (v) => v.toFixed(0), tooltip: 'Number of requests currently being processed (active decode)' },
      { key: 'llamacpp:requests_deferred', label: 'Requests Deferred', format: (v) => v.toFixed(0), tooltip: 'Number of requests waiting in queue (deferred due to slot pressure)' },
      { key: 'llamacpp:n_busy_slots_per_decode', label: 'Busy Slots per Decode', format: (v) => v.toFixed(2), tooltip: 'Average number of busy KV cache slots per decode step (slot utilization)' },
    ];
    
    let html = `
      <div style="margin-bottom: 1rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem;">
          <span style="font-size: 0.85rem; color: var(--text2);">Auto-refresh: <span id="metrics-refresh-countdown" style="font-weight: bold;">5s</span></span>
          <button id="proxy-metrics-refresh-now" class="btn-secondary" style="padding: 0.25rem 0.75rem; font-size: 0.8rem;">Refresh Now</button>
        </div>
    `;
    
    html += `
        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 0.75rem; margin-bottom: 1rem;">
    `;
    
    // Key metrics cards
    for (const km of keyMetrics) {
      // Support both direct metric keys and pre-computed values (for derived metrics)
      let value = 'N/A';
      if (km.value !== undefined) {
        // Pre-computed derived metric
        value = km.value === 'N/A' ? 'N/A' : km.format(km.value);
      } else if (km.key) {
        // Regular metric from metrics object
        const metricData = metrics[km.key];
        if (metricData && metricData.length > 0) {
          value = km.format(metricData[0].value);
        }
      }
      // Use native title attribute for tooltip (not clipped by modal overflow)
      const tooltipAttr = km.tooltip ? ` title="${he(km.tooltip).replace(/"/g, '&quot;')}"` : '';
      html += `
        <div class="metric-card" style="background: var(--surface2); border-radius: 8px; padding: 1rem; border: 1px solid var(--surface3);"${tooltipAttr}>
          <div style="font-size: 0.75rem; color: var(--text2); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.25rem;">${he(km.label)}</div>
          <div style="font-size: 1.5rem; font-weight: 600; color: var(--text); font-family: monospace;">${he(value)}</div>
        </div>
      `;
    }
    
    html += `
        </div>
        <details style="margin-top: 1rem;">
          <summary style="cursor: pointer; color: var(--text2); font-size: 0.85rem;">Show All Metrics (Raw)</summary>
          <div style="margin-top: 0.5rem; background: var(--surface2); border-radius: 4px; padding: 1rem; font-family: monospace; font-size: 0.7rem; overflow: auto; max-height: 30vh; white-space: pre-wrap;">${he(raw)}</div>
        </details>
      </div>
    `;
    
    return html;
  }
  
  function renderStrataTab() {
    if (!strataContext) {
      return `
        <div style="text-align: center; color: var(--text2); padding: 2rem;">
          Strata context not available - send a chat request to populate
          <button id="strata-reset-conversation" class="btn-secondary" style="margin-top: 1rem; padding: 0.4rem 1rem;">Reset Conversation</button>
        </div>
      `;
    }
    
    const strata = strataContext;
    
    // Strata metrics with tooltips
    const strataMetrics = [
      { key: 'active_tokens', label: 'Active Tokens', color: 'var(--text)', value: strata.active_tokens, tooltip: 'Currently active (in-context) tokens in the conversation context window' },
      { key: 'virtual_tokens', label: 'Virtual Tokens', color: 'var(--accent)', value: strata.virtual_tokens, tooltip: 'Total virtual tokens including archived/evicted content managed by strata engine' },
      { key: 'archived', label: 'Archived Messages', color: 'var(--warning)', value: strata.archived, tooltip: 'Number of messages/segments archived to long-term storage (KV archive)' },
      { key: 'segments', label: 'Segments', color: 'var(--info)', value: strata.segments, tooltip: 'Number of context segments (contiguous token blocks) managed by strata' },
      { key: 'recalls', label: 'Recalls', color: 'var(--success)', value: strata.recalls, tooltip: 'Number of times archived content was recalled back into active context' },
      { key: 'cached_tokens', label: 'Cached Tokens', color: 'var(--text)', value: strata.cached_tokens, tooltip: 'Tokens currently cached in the strata engine (may include prefetched/adjacent)' },
      { key: 'active_tokens_est', label: 'Active Est.', color: 'var(--text)', value: strata.active_tokens_est, tooltip: 'Estimated active tokens based on current segment and recall state' },
    ];
    
    return `
      <div style="margin-bottom: 1rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.5rem; flex-wrap: wrap; gap: 0.5rem;">
          <span style="font-size: 0.85rem; color: var(--text2);">Auto-refresh: <span id="metrics-refresh-countdown" style="font-weight: bold;">5s</span></span>
          <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
            <button id="proxy-metrics-refresh-now" class="btn-secondary" style="padding: 0.25rem 0.75rem; font-size: 0.8rem;">Refresh Now</button>
            <button id="strata-reset-conversation" class="btn-secondary" style="padding: 0.25rem 0.75rem; font-size: 0.8rem;">Reset Conversation</button>
          </div>
        </div>
      </div>
      <div style="background: linear-gradient(135deg, var(--surface2), var(--surface3)); border-radius: 8px; padding: 1rem; margin-bottom: 1rem; border: 1px solid var(--accent);">
        <div style="font-size: 0.75rem; color: var(--accent); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 0.5rem; display: flex; align-items: center; gap: 0.5rem;">
          <span>🧠 Strata Context (Long-Context Engine)</span>
          <span style="font-size: 0.7rem; background: var(--accent); color: var(--surface); padding: 0.1rem 0.4rem; border-radius: 4px;">LIVE</span>
        </div>
        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 0.5rem;">
          ${strataMetrics.map(sm => {
            const val = sm.value?.toLocaleString() || 'N/A';
            // Use native title attribute for tooltip (not clipped by modal overflow)
            const tooltipAttr = sm.tooltip ? ` title="${he(sm.tooltip).replace(/"/g, '&quot;')}"` : '';
            return `
              <div class="metric-card" style="background: var(--surface); border-radius: 6px; padding: 0.75rem; text-align: center; border: 1px solid var(--surface3);"${tooltipAttr}>
                <div style="font-size: 0.7rem; color: var(--text2); text-transform: uppercase; margin-bottom: 0.25rem;">${he(sm.label)}</div>
                <div style="font-size: 1.75rem; font-weight: 700; color: ${sm.color}; font-family: monospace;">${he(val)}</div>
              </div>
            `;
          }).join('')}
        </div>
        <div style="margin-top: 0.5rem; font-size: 0.7rem; color: var(--text2);">
          Conversation: ${strata.conversation_id ? `<a href="#" class="strata-conversation-link" data-conversation-id="${he(strata.conversation_id)}" style="color: var(--accent); text-decoration: underline; cursor: pointer;">${he(strata.conversation_id)}</a>` : 'N/A'} | Mode: ${he(strata.mode || 'N/A')} | Segment: ${he(strata.segment || 'N/A')}
        </div>
      </div>
    `;
  }
  
  function renderCurrentTab(metrics, raw) {
    if (!currentModal) return;
    
    const contentEl = document.getElementById('proxy-metrics-content');
    if (!contentEl) return;

    // The dialog body never scrolls. Each tab owns its scroll container so the
    // journal list—not the dialog—keeps the vertical scrollbar.
    contentEl.style.display = 'flex';
    contentEl.style.flexDirection = 'column';
    contentEl.style.minHeight = '0';
    contentEl.style.overflow = 'hidden';
    
    // Health badges at top (visible across all tabs)
    let html = renderHealthBadges();
    
    // Tab navigation
    html += `
      <div style="display: flex; gap: 0.5rem; margin-bottom: 1rem; border-bottom: 1px solid var(--surface3); padding-bottom: 0.5rem; flex-wrap: wrap; flex-shrink: 0;">
        <button class="tab-btn ${currentTab === 'metrics' ? 'active' : ''}" data-tab="metrics" style="padding: 0.5rem 1rem; border: 1px solid var(--surface3); background: ${currentTab === 'metrics' ? 'var(--accent)' : 'var(--surface2)'}; color: ${currentTab === 'metrics' ? 'var(--text)' : 'var(--text)'}; border-radius: 6px; cursor: pointer; font-size: 0.85rem; font-weight: 600;">📊 Metrics</button>
        <button class="tab-btn ${currentTab === 'strata' ? 'active' : ''}" data-tab="strata" style="padding: 0.5rem 1rem; border: 1px solid var(--surface3); background: ${currentTab === 'strata' ? 'var(--accent)' : 'var(--surface2)'}; color: ${currentTab === 'strata' ? 'var(--text)' : 'var(--text)'}; border-radius: 6px; cursor: pointer; font-size: 0.85rem; font-weight: 600;">🧠 Strata</button>
        <button class="tab-btn ${currentTab === 'journal' ? 'active' : ''}" data-tab="journal" style="padding: 0.5rem 1rem; border: 1px solid var(--surface3); background: ${currentTab === 'journal' ? 'var(--accent)' : 'var(--surface2)'}; color: ${currentTab === 'journal' ? 'var(--text)' : 'var(--text)'}; border-radius: 6px; cursor: pointer; font-size: 0.85rem; font-weight: 600;">📋 Journal & Events</button>
      </div>
    `;
    
    switch (currentTab) {
      case 'metrics':
        html += `<div style="flex: 1; min-height: 0; overflow: auto;">${renderMetricsTab(metrics, raw)}</div>`;
        break;
      case 'strata':
        html += `<div style="flex: 1; min-height: 0; overflow: auto;">${renderStrataTab()}</div>`;
        break;
      case 'journal':
        html += renderJournalTab();
        break;
    }
    
    const previousJournalTable = contentEl.querySelector('#journal-events-table');
    if (previousJournalTable) {
      journalScrollTop = previousJournalTable.scrollTop;
    }
    contentEl.innerHTML = html;

    // The table is replaced on each render, so attach its scroll handler here.
    const journalTable = contentEl.querySelector('#journal-events-table');
    if (journalTable) {
      journalTable.scrollTop = journalScrollTop;
      journalTable.addEventListener('scroll', () => {
        journalScrollTop = journalTable.scrollTop;
        // Pause auto-refresh when scrolling
        if (refreshInterval) {
          clearInterval(refreshInterval);
          refreshInterval = null;
        }
        // Resume auto-refresh after 3 seconds of no scrolling
        clearTimeout(scrollTimeout);
        scrollTimeout = setTimeout(() => {
          scrollTimeout = null;
          if (currentModal) {
            if (refreshInterval) clearInterval(refreshInterval);
            refreshInterval = setInterval(fetchAllData, 5000);
          }
        }, 3000);
      });
    }
    
    // Update summary badge in modal header
    const summaryBadgeEl = document.getElementById('proxy-metrics-summary-badge');
    if (summaryBadgeEl && healthSummary) {
      // Compute overall badge from health summary
      let badge = PROXY_HEALTH_BADGES.idle;
      if (healthSummary.recentErrors > 0) {
        badge = PROXY_HEALTH_BADGES.error;
      } else if (healthSummary.guardPressure > 0) {
        badge = PROXY_HEALTH_BADGES.guard;
      } else if (healthSummary.maskReuseGap !== null && healthSummary.maskReuseGap > 50) {
        badge = PROXY_HEALTH_BADGES.low_reuse;
      } else if (healthSummary.lastKvArchive && healthSummary.lastKvArchive.success) {
        badge = PROXY_HEALTH_BADGES.archive_ok;
      }
      
      summaryBadgeEl.innerHTML = `${badge.icon} ${badge.label}`;
      summaryBadgeEl.style.background = badge.bg;
      summaryBadgeEl.style.border = `1px solid ${badge.border}`;
      summaryBadgeEl.style.color = badge.color;
      summaryBadgeEl.title = `Proxy health: ${badge.label}`;
    }
    
    // Add tab click listeners
    contentEl.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        currentTab = btn.dataset.tab;
        renderCurrentTab(metrics, raw);
      });
    });
    
    // Add refresh button listener
    const refreshBtn = document.getElementById('proxy-metrics-refresh-now');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', fetchAllData);
    }
    
    // Add journal refresh button listener
    const journalRefreshBtn = document.getElementById('journal-refresh-now');
    if (journalRefreshBtn) {
      journalRefreshBtn.addEventListener('click', fetchAllData);
    }
    
    // Add open archive button listener
    const openArchiveBtn = document.getElementById('journal-open-archive');
    if (openArchiveBtn) {
      openArchiveBtn.addEventListener('click', () => {
        // Open Archive Browser modal/page with current model/conversation context
        if (window.ArchiveBrowser) {
          window.ArchiveBrowser.open(model, conversationId);
        } else {
          // Fallback: navigate to archive page if it exists
          const url = `/archive?model=${encodeURIComponent(model)}${conversationId ? `&conversation=${encodeURIComponent(conversationId)}` : ''}`;
          window.open(url, '_blank');
        }
      });
    }
    
    // Reset conversation button listener
    const resetConvBtn = document.getElementById('strata-reset-conversation');
    if (resetConvBtn) {
      resetConvBtn.addEventListener('click', async () => {
        conversationId = null;
        await fetchAllData();
      });
    }

    // Strata conversation link click handler
    contentEl.querySelectorAll('.strata-conversation-link').forEach(link => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        const convId = link.dataset.conversationId;
        if (convId && window.ArchiveBrowser) {
          window.ArchiveBrowser.open(model, convId);
        }
      });
    });
  }
  
  function startCountdown() {
    let seconds = 5;
    
    const interval = setInterval(() => {
      seconds--;
      // Re-acquire the countdown element each tick since renderCurrentTab() 
      // replaces the content area and destroys the old element
      const countdownEl = document.getElementById('metrics-refresh-countdown');
      if (countdownEl && currentModal) {
        countdownEl.textContent = `${seconds}s`;
      } else {
        clearInterval(interval);
        return;
      }
      // Do NOT call fetchAllData() here - the single setInterval handles fetching
      if (seconds <= 0) {
        seconds = 5;
      }
    }, 1000);
    
    return interval;
  }
  
  // Create modal
  const modalHtml = `
    <div id="proxy-metrics-modal" class="modal-overlay" style="display: flex; position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.5); z-index: 1500; align-items: center; justify-content: center;" aria-hidden="false">
      <div class="modal-content" style="background: var(--surface); border: 1px solid var(--surface2); border-radius: 12px; max-width: 1100px; width: 95%; height: 85vh; max-height: 85vh; overflow: hidden; padding: 1.5rem; box-shadow: 0 8px 32px rgba(0,0,0,0.3); display: flex; flex-direction: column;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 0.5rem;">
          <div style="display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap;">
            <h3 style="margin: 0; color: var(--text);">Mnemonic-Proxy Metrics: ${he(model)}</h3>
            <span id="proxy-metrics-summary-badge" class="proxy-health-badge" style="display: inline-flex; align-items: center; gap: 0.25rem; padding: 0.15rem 0.5rem; border-radius: 4px; font-size: 0.65rem; font-weight: 600; text-transform: uppercase; white-space: nowrap;">Loading...</span>
          </div>
          <button id="proxy-metrics-close" style="background: none; border: none; color: var(--text2); font-size: 1.5rem; cursor: pointer; line-height: 1; padding: 0;">&times;</button>
        </div>
        <div style="flex: 1; min-height: 0; overflow: auto;" id="proxy-metrics-content">
          <div style="text-align: center; color: var(--text2); padding: 2rem;">Loading metrics...</div>
        </div>
        <div style="display: flex; gap: 0.5rem; justify-content: flex-end; margin-top: 1rem;">
          <button type="button" class="btn-cancel" id="proxy-metrics-close-btn" style="padding: 0.4rem 1rem;">Close</button>
        </div>
      </div>
    </div>
  `;

// Remove any existing modal
  const existing = document.getElementById('proxy-metrics-modal');
  if (existing) existing.remove();
  
  // Add to body
  document.body.insertAdjacentHTML('beforeend', modalHtml);
  currentModal = document.getElementById('proxy-metrics-modal');
  
  // Add event listeners
  const closeModal = () => {
    if (refreshInterval) clearInterval(refreshInterval);
    if (countdownInterval) clearInterval(countdownInterval);
    if (scrollTimeout) clearTimeout(scrollTimeout);
    refreshInterval = null;
    countdownInterval = null;
    scrollTimeout = null;
    if (currentModal) currentModal.remove();
    currentModal = null;
  };
  
  document.getElementById('proxy-metrics-close').addEventListener('click', closeModal);
  document.getElementById('proxy-metrics-close-btn').addEventListener('click', closeModal);
  
  // Close on overlay click
  currentModal.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      closeModal();
    }
  });
  
  // Initial fetch
  await fetchAllData();
  
  // Start auto-refresh (paused when user scrolls in journal table)
  refreshInterval = setInterval(fetchAllData, 5000);
  countdownInterval = startCountdown();
  
  // Cleanup on modal removal
  const observer = new MutationObserver(() => {
    if (!document.getElementById('proxy-metrics-modal')) {
      closeModal();
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}
 
// Update the hidden model count display
function updateHiddenModelCount() {
  const countEl = document.getElementById('hiddenModelCount');
  if (countEl && window.hiddenModelsCache) {
    const count = window.hiddenModelsCache.size;
    countEl.textContent = count > 0 ? `(${count})` : '';
  }
}

// Setup event listeners for "Hide Model" checkboxes in tiles
// This is called from init.js and also when tiles are re-rendered
function setupHideModelListeners() {
  const hideModelInputs = document.querySelectorAll('.hide-model-input');
  hideModelInputs.forEach(input => {
    input.addEventListener('change', function() {
      const modelName = this.dataset.model;
      if (window.hiddenModelsCache) {
        if (this.checked) {
          window.hiddenModelsCache.add(modelName);
        } else {
          window.hiddenModelsCache.delete(modelName);
        }
        // Persist to localStorage
        try {
          localStorage.setItem(HIDDEN_MODELS_CACHE_KEY, JSON.stringify([...window.hiddenModelsCache]));
        } catch (e) {
          console.warn("Failed to save hidden models cache to localStorage:", e);
        }
      }
      // Update the hidden model count display
      updateHiddenModelCount();
      // Re-render tiles with updated hidden models cache
      if (window.renderTiles) {
        window.renderTiles(window.lastTileRows, window.lastTileDlMap, window.lastQuery);
      }
    });
  });
  }

  // Modal to display cancelled benchmark results with resume option
  function showCancelledResultsModal(originalResult, partialResults, completed, total, modelName, modelSafeId, isDeepSweep) {
    // Remove existing modal if any
    const existingModal = document.getElementById("cancelled-results-modal");
    if (existingModal) {
      existingModal.remove();
    }

    const benchmarkResults = partialResults.benchmark_results || partialResults.all_results || [];
    const successfulResults = benchmarkResults.filter(r => r.success);
    const failedResults = benchmarkResults.filter(r => !r.success);
    const bestConfig = partialResults.optimal_settings || originalResult.best_config || {};
    const optimizationTarget = partialResults.optimization_target || originalResult.optimization_target || 'balanced';

    // Create the modal element
    const modal = document.createElement("div");
    modal.id = "cancelled-results-modal";
    modal.style.cssText = "position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 10000;";
    document.body.appendChild(modal);

    // Calculate statistics
    const throughputValues = successfulResults.map(r => r.batched_throughput || r.tg_avg || 0).filter(v => v > 0).sort((a, b) => a - b);
    const bestThroughput = throughputValues.length > 0 ? throughputValues[throughputValues.length - 1] : 0;
    const worstThroughput = throughputValues.length > 0 ? throughputValues[0] : 0;
    const meanThroughput = throughputValues.length > 0 ? throughputValues.reduce((a, b) => a + b, 0) / throughputValues.length : 0;

    // Sort by throughput descending
    successfulResults.sort((a, b) => (b.batched_throughput || b.tg_avg || 0) - (a.batched_throughput || a.tg_avg || 0));

    // Build results HTML
    let resultsHtml = '';
    if (benchmarkResults.length > 0) {
      resultsHtml = `
        <div class="benchmark-summary" style="margin-bottom: 1rem;">
          <div class="benchmark-summary-item">
            <span class="benchmark-summary-label">Configs Completed</span>
            <span class="benchmark-summary-value">${completed} / ${total}</span>
          </div>
          <div class="benchmark-summary-item">
            <span class="benchmark-summary-label">Successful</span>
            <span class="benchmark-summary-value">${successfulResults.length}</span>
          </div>
          <div class="benchmark-summary-item">
            <span class="benchmark-summary-label">Failed</span>
            <span class="benchmark-summary-value" style="color: var(--red);">${failedResults.length}</span>
          </div>
          <div class="benchmark-summary-item">
            <span class="benchmark-summary-label">Best Throughput</span>
            <span class="benchmark-summary-value best">${bestThroughput.toFixed(1)} tok/s</span>
          </div>
          <div class="benchmark-summary-item">
            <span class="benchmark-summary-label">Mean Throughput</span>
            <span class="benchmark-summary-value">${meanThroughput.toFixed(1)} tok/s</span>
          </div>
        </div>
      `;

      resultsHtml += `
        <div class="benchmark-modal-toolbar" style="margin-bottom: 1rem;">
          <button class="btn btn-primary" id="resume-benchmark-btn" title="Resume benchmark from where it left off">
            ▶ Resume Benchmark
          </button>
          <button class="btn btn-secondary" id="apply-partial-btn" title="Apply best partial configuration to this model">
            ✨ Apply Best Partial Settings
          </button>
          <button class="btn btn-copy" id="copy-partial-json-btn" title="Copy partial results as JSON">
            📋 Copy JSON
          </button>
          <button class="btn btn-copy" id="copy-partial-csv-btn" title="Copy partial results as CSV">
            📊 Copy CSV
          </button>
        </div>
      `;

      resultsHtml += `
        <table class="benchmark-table" style="width: 100%; border-collapse: collapse; font-size: 0.75rem; margin-top: 1rem;">
          <thead>
            <tr style="background: var(--surface2);">
              <th style="padding: 0.5rem; text-align: left; border-bottom: 1px solid var(--border);">Rank</th>
              <th style="padding: 0.5rem; text-align: right; border-bottom: 1px solid var(--border);">Throughput (tok/s)</th>
              <th style="padding: 0.5rem; text-align: right; border-bottom: 1px solid var(--border);">PP Avg</th>
              <th style="padding: 0.5rem; text-align: right; border-bottom: 1px solid var(--border);">TG Avg</th>
              <th style="padding: 0.5rem; text-align: right; border-bottom: 1px solid var(--border);">Latency P50 (ms)</th>
              <th style="padding: 0.5rem; text-align: center; border-bottom: 1px solid var(--border);">Ctx Size</th>
              <th style="padding: 0.5rem; text-align: center; border-bottom: 1px solid var(--border);">Batch</th>
              <th style="padding: 0.5rem; text-align: center; border-bottom: 1px solid var(--border);">Threads</th>
              <th style="padding: 0.5rem; text-align: center; border-bottom: 1px solid var(--border);">Cache</th>
              <th style="padding: 0.5rem; text-align: center; border-bottom: 1px solid var(--border);">Status</th>
            </tr>
          </thead>
          <tbody>
      `;

      benchmarkResults.forEach((r, idx) => {
        const c = r.config || {};
        const throughput = r.batched_throughput || r.tg_avg || 0;
        const isBest = r.success && throughput === bestThroughput && bestThroughput > 0;
        const rowClass = r.success ? (isBest ? 'best-row' : '') : 'failed';
        
        let throughputCell = 'N/A';
        if (r.success && throughput > 0) {
          throughputCell = throughput.toFixed(1);
        }
        
        const statusCell = r.success 
          ? '<span style="color: var(--green);">✓</span>' 
          : `<span style="color: var(--red);">✗ ${he(r.error || 'Unknown error')}</span>`;

        resultsHtml += `
          <tr class="${rowClass}" style="${isBest ? 'background: rgba(0,200,0,0.1); font-weight: bold;' : ''}">
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: center;">${isBest ? "🥇 1" : idx + 1}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: right;">${throughputCell}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: right;">${r.success && r.pp_avg ? r.pp_avg.toFixed(1) : 'N/A'}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: right;">${r.success && r.tg_avg ? r.tg_avg.toFixed(1) : 'N/A'}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: right;">${r.success && r.latency_p50 ? r.latency_p50.toFixed(1) : 'N/A'}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: center;">${c.ctx_size || "N/A"}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: center;">${c.batch_size || "N/A"}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: center;">${c.threads || "N/A"}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: center;">${c.cache_type_k || "N/A"}</td>
            <td style="padding: 0.4rem; border-bottom: 1px solid var(--border); text-align: center;">${statusCell}</td>
          </tr>
        `;
      });

      resultsHtml += `
          </tbody>
        </table>
      `;
    } else {
      resultsHtml = '<p style="color: var(--muted); text-align: center; padding: 2rem;">No benchmark results available</p>';
    }

    const sweepType = isDeepSweep ? "Deep Sweep" : "Optimization";
    
    modal.innerHTML = `
      <div class="benchmark-modal" style="max-width: 1100px; max-height: 90vh; overflow: auto; width: 95%;">
        <div class="benchmark-modal-header" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; padding-bottom: 0.5rem; border-bottom: 1px solid var(--border);">
          <h2 style="margin: 0;">${sweepType} Cancelled - Partial Results: ${modelName}</h2>
          <button class="benchmark-modal-close" id="close-cancelled-modal" aria-label="Close" style="background: none; border: none; color: var(--text2); font-size: 1.5rem; cursor: pointer; line-height: 1; padding: 0;">&times;</button>
        </div>
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--orange)20; border: 1px solid var(--orange); border-radius: 4px; font-size: 0.85rem; color: var(--orange);">
          <strong>⚠ Benchmark was cancelled</strong> - ${completed} of ${total} configurations completed.
          Partial results have been saved to cache and can be resumed.
        </div>
        <div style="margin-bottom: 1rem; padding: 0.75rem; background: var(--surface2); border-radius: 4px; font-size: 0.85rem;">
          <strong>Target:</strong> ${optimizationTarget} |
          <strong>Best configuration so far:</strong>
          <pre style="margin: 0.5rem 0; font-size: 0.75rem; max-height: 150px; overflow: auto;">${JSON.stringify(bestConfig, null, 2)}</pre>
        </div>
        <div>
          <strong>Completed Results (${benchmarkResults.length} configurations):</strong>
          ${resultsHtml}
        </div>
      </div>
    `;

    // Initialize modal functionality
    const closeModal = () => {
      modal.remove();
    };

    modal.querySelector("#close-cancelled-modal").onclick = closeModal;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    
    // ESC key to close
    const escHandler = (e) => { if (e.key === "Escape") { closeModal(); document.removeEventListener("keydown", escHandler); }};
    document.addEventListener("keydown", escHandler);

    // Resume button handler
    const resumeBtn = modal.querySelector("#resume-benchmark-btn");
    if (resumeBtn) {
      resumeBtn.onclick = async () => {
        closeModal();
        // Trigger resume by calling the appropriate function again
        if (isDeepSweep) {
          // For deep sweep, we need to call runDeepSweep again
          // The backend will automatically resume from cache
          const content = document.getElementById("panel-content");
          if (content) {
            await runDeepSweep(modelName, modelSafeId, content);
          }
        } else {
          // For regular optimization
          const content = document.getElementById("panel-content");
          if (content) {
            await runOptimization(modelName, modelSafeId, content, true);
          }
        }
      };
    }

    // Apply partial settings button
    const applyBtn = modal.querySelector("#apply-partial-btn");
    if (applyBtn) {
      applyBtn.onclick = () => {
        applyBestSettingsFromPartial(modal, bestConfig, modelName, modelSafeId);
        closeModal();
      };
    }

    // Copy JSON button
    const copyJsonBtn = modal.querySelector("#copy-partial-json-btn");
    if (copyJsonBtn) {
      copyJsonBtn.onclick = () => {
        const exportData = {
          model: modelName,
          cancelled: true,
          completed_configs: completed,
          total_configs: total,
          optimization_target: optimizationTarget,
          best_config: bestConfig,
          benchmark_results: benchmarkResults,
          exported_at: new Date().toISOString()
        };
        
        navigator.clipboard.writeText(JSON.stringify(exportData, null, 2))
          .then(() => {
            copyJsonBtn.textContent = "✓ Copied!";
            copyJsonBtn.style.background = "var(--green)";
            setTimeout(() => {
              copyJsonBtn.textContent = "📋 Copy JSON";
              copyJsonBtn.style.background = "";
            }, 2000);
          })
          .catch(err => {
            copyJsonBtn.textContent = "✗ Failed";
            copyJsonBtn.style.background = "var(--red)";
            console.error("Failed to copy JSON:", err);
            setTimeout(() => {
              copyJsonBtn.textContent = "📋 Copy JSON";
              copyJsonBtn.style.background = "";
            }, 2000);
          });
      };
    }

    // Copy CSV button
    const copyCsvBtn = modal.querySelector("#copy-partial-csv-btn");
    if (copyCsvBtn) {
      copyCsvBtn.onclick = () => {
        const headers = ['Model', 'Config', 'Throughput (tok/s)', 'PP Avg', 'TG Avg', 'Latency P50 (ms)', 'Ctx Size', 'Batch', 'Threads', 'Cache', 'Status', 'Error'];
        const rows = benchmarkResults.map(r => {
          const c = r.config || {};
          const throughput = r.batched_throughput || r.tg_avg || 0;
          const status = r.success ? 'Success' : 'Failed';
          const error = r.error || '';
          
          return [modelName, JSON.stringify(c), throughput.toFixed(1), 
            r.pp_avg ? r.pp_avg.toFixed(1) : 'N/A', 
            r.tg_avg ? r.tg_avg.toFixed(1) : 'N/A',
            r.latency_p50 ? r.latency_p50.toFixed(1) : 'N/A',
            c.ctx_size || 'N/A', c.batch_size || 'N/A', c.threads || 'N/A', c.cache_type_k || 'N/A', status, error]
            .map(v => `"${String(v).replace(/"/g, '""')}"`)
            .join(',');
        });
        
        const csv = [headers.join(','), ...rows].join('\n');
        
        navigator.clipboard.writeText(csv)
          .then(() => {
            copyCsvBtn.textContent = "✓ Copied!";
            copyCsvBtn.style.background = "var(--green)";
            setTimeout(() => {
              copyCsvBtn.textContent = "📊 Copy CSV";
              copyCsvBtn.style.background = "";
            }, 2000);
          })
          .catch(err => {
            copyCsvBtn.textContent = "✗ Failed";
            copyCsvBtn.style.background = "var(--red)";
            console.error("Failed to copy CSV:", err);
            setTimeout(() => {
              copyCsvBtn.textContent = "📊 Copy CSV";
              copyCsvBtn.style.background = "";
            }, 2000);
          });
      };
    }
  }

  // Apply best settings from partial results
  function applyBestSettingsFromPartial(modal, bestConfig, modelName, modelSafeId) {
    const panel = document.getElementById("properties-panel");
    if (!panel) return;
    
    const content = panel.querySelector("#panel-content");
    if (!content) return;
    
    // Map config keys to form field names
    const fieldMap = {
      "n_gpu_layers": "gpu_layers",
      "threads_batch": "threads_batch",
      "flash_attn": "flash_attn",
      "cache_type_k": "cache_type_k",
      "cache_type_v": "cache_type_v",
      "numa": "numa",
      "numa_value": "numa_value",
      "cpu_affinity": "cpu_affinity",
      "cpu_strict": "cpu_strict",
      "batch_size": "batch_size",
      "ubatch_size": "ubatch_size",
      "threads": "threads",
      "ctx_size": "ctx_size",
      "parallel": "parallel",
    };
    
    Object.entries(bestConfig).forEach(([key, value]) => {
      const fieldName = fieldMap[key] || key;
      const input = content.querySelector(`.meta-input[data-field="${fieldName}"]`);
      if (input) {
        if (input.type === "checkbox") {
          input.checked = Boolean(value);
        } else if (input.tagName === "SELECT") {
          input.value = String(value);
        } else {
          input.value = value;
        }
      }
    });
    
    logHtml(`<b>Applied best partial settings from cancelled benchmark</b>`, 'green');
  }

window.showProxyMetrics = showProxyMetrics;
window.toggleProxy = toggleProxy;
window.renderPanelProperties = renderPanelProperties;
window.setupHideModelListeners = setupHideModelListeners;
