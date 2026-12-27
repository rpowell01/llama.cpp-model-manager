/**
 * Core utility functions (ES6 module).
 * Shared helpers imported by other modules; nothing is attached to window.
 */

import { state } from './state.js';

/**
 * Escape string for HTML output (prevent XSS)
 * @param {string} str - String to escape
 * @returns {string} HTML-escaped string
 */
export function he(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Generate a safe HTML element ID from any string (alphanumeric + underscore)
 * @param {string} str - Input string
 * @returns {string} Safe ID
 */
export function safeId(str) {
  return String(str).replace(/[^a-zA-Z0-9]/g, '_');
}

/**
 * Escape string for JavaScript usage (single quotes and backslashes)
 * @param {string} str - String to escape
 * @returns {string} Escaped string
 */
export function jsEscape(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Format value as GB with 2 decimal places
 * @param {number|null} v - Value in GB
 * @returns {string} Formatted string or warning chip
 */
export function fmtGb(v) {
  if (v == null) return '<span class="chip warn">missing</span>';
  return v.toFixed(2) + ' GB';
}

/**
 * Format bytes as GB
 * @param {number} bytes - Bytes to format
 * @returns {string} Formatted GB string or 'Unknown size'
 */
export function fmtSize(bytes) {
  if (!bytes || bytes === 0) return 'Unknown size';
  const gb = bytes / (1024 ** 3);
  return gb.toFixed(2) + ' GB';
}

/**
 * Generate URL for port (using HOST)
 * @param {number} p - Port number
 * @returns {string} Full URL
 */
export function portUrl(p) {
  return 'http://' + state.HOST + ':' + p;
}

/**
 * Log message to the log panel (for frontend-generated logs)
 * Escapes HTML to prevent XSS. Use logHtml() for trusted HTML markup.
 * @param {string} msg - Message to log
 * @param {string} color - Optional color
 */
export function log(msg, color) {
  const el = document.getElementById('log');
  if (!el) return;
  const contentEl = el.querySelector('.log-content');
  if (!contentEl) return;

  const ts = new Date().toISOString().slice(11, 19);
  const escapedMsg = he(msg);
  const entry = `<span style="color:${color || 'inherit'}">[${ts}] ${escapedMsg}</span>\n`;
  contentEl.insertAdjacentHTML('afterbegin', entry);

  // Limit to 1000 entries to prevent excessive memory usage
  // Count only direct-child entry spans; nested .log-search-highlight spans
  // must not inflate the count or be removed as if they were entries.
  let entries = contentEl.querySelectorAll(':scope > span');
  while (entries.length > 1000) {
    contentEl.removeChild(entries[entries.length - 1]);
    entries = contentEl.querySelectorAll(':scope > span');
  }
}

/**
 * Log trusted HTML markup to the log panel (for frontend-generated logs)
 * Does NOT escape HTML - only use for trusted content with intentional markup.
 * @param {string} html - HTML markup to log
 * @param {string} color - Optional color
 */
export function logHtml(html, color) {
  const el = document.getElementById('log');
  if (!el) return;
  const contentEl = el.querySelector('.log-content');
  if (!contentEl) return;

  const ts = new Date().toISOString().slice(11, 19);
  const entry = `<span style="color:${color || 'inherit'}">[${ts}] ${html}</span>\n`;
  contentEl.insertAdjacentHTML('afterbegin', entry);

  // Limit to 1000 entries to prevent excessive memory usage
  // Count only direct-child entry spans; nested .log-search-highlight spans
  // must not inflate the count or be removed as if they were entries.
  let entries = contentEl.querySelectorAll(':scope > span');
  while (entries.length > 1000) {
    contentEl.removeChild(entries[entries.length - 1]);
    entries = contentEl.querySelectorAll(':scope > span');
  }
}

/**
 * Show a prominent error notification (toast/modal) that demands attention
 * @param {string} message - Error message
 * @param {string} title - Optional title
 */
export function showError(message, title = "Error") {
  // Remove any existing error toast
  const existing = document.getElementById('error-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.id = 'error-toast';
  toast.style.cssText = `
    position: fixed;
    top: 20px;
    right: 20px;
    z-index: 10000;
    min-width: 350px;
    max-width: 600px;
    background: #c62828;
    color: #fff;
    border-radius: 8px;
    box-shadow: 0 8px 32px rgba(0,0,0,0.3);
    padding: 16px 20px;
    font-family: system-ui, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    animation: slideIn 0.3s ease;
  `;

  // Add animation keyframes if not already added
  if (!document.getElementById('error-toast-styles')) {
    const style = document.createElement('style');
    style.id = 'error-toast-styles';
    style.textContent = `
      @keyframes slideIn {
        from { transform: translateX(100%); opacity: 0; }
        to { transform: translateX(0); opacity: 1; }
      }
      @keyframes slideOut {
        from { transform: translateX(0); opacity: 1; }
        to { transform: translateX(100%); opacity: 0; }
      }
    `;
    document.head.appendChild(style);
  }

  toast.innerHTML = `
    <div style="display: flex; align-items: flex-start; gap: 12px;">
      <span style="font-size: 24px; line-height: 1; flex-shrink: 0;">⚠</span>
      <div style="flex: 1; min-width: 0;">
        <div style="font-weight: 700; font-size: 15px; margin-bottom: 4px;">${he(title)}</div>
        <div style="word-break: break-word;">${he(message)}</div>
      </div>
      <button onclick="this.parentElement.parentElement.remove()" 
              style="background: none; border: none; color: #fff; font-size: 20px; cursor: pointer; padding: 0 8px; line-height: 1; opacity: 0.8; flex-shrink: 0;"
              title="Dismiss">✕</button>
    </div>
  `;

  document.body.appendChild(toast);

  // Auto-dismiss after 15 seconds
  setTimeout(() => {
    if (toast.parentElement) {
      toast.style.animation = 'slideOut 0.3s ease forwards';
      setTimeout(() => toast.remove(), 300);
    }
  }, 15000);
}

let _eventSource = null;
let _initAttempted = false;

// Global flag on window as additional guard against double-initialization
// (e.g., from bfcache restore or module re-evaluation)
if (typeof window !== 'undefined' && window.__logStreamInitialized) {
  // Already initialized globally, skip module-level init
  _initAttempted = true;
}
if (typeof window !== 'undefined') {
  window.__logStreamInitialized = true;
}

/**
 * Initialize SSE log streaming
 */
export function initLogStream() {
  // Multiple guards to prevent duplicate connections
  if (_initAttempted) {
    console.debug('initLogStream already attempted, skipping');
    return;
  }
  if (_eventSource && _eventSource.readyState !== EventSource.CLOSED) {
    console.debug('EventSource already active, skipping');
    return;
  }
  _initAttempted = true;

  const el = document.getElementById('log');
  if (!el) return;
  const contentEl = el.querySelector('.log-content');
  if (!contentEl) return;

  _eventSource = new EventSource('/api/logs/stream');

  _eventSource.onmessage = function(event) {
    try {
      const entry = JSON.parse(event.data);
      if (entry.timestamp && entry.message) {
        const escapedMsg = he(entry.message);
        const color = entry.color || 'inherit';
        const isTiming = entry.message.includes('print_timing');
        const classAttr = isTiming ? ' class="log-timing"' : '';
        const logEntry = `<span style="color:${color}"${classAttr}>[${entry.timestamp}] ${escapedMsg}</span>\n`;
        contentEl.insertAdjacentHTML('afterbegin', logEntry);

        // Limit to 1000 entries
        // Count only direct-child entry spans; nested .log-search-highlight
        // spans must not inflate the count or be removed as entries.
        let entries = contentEl.querySelectorAll(':scope > span');
        while (entries.length > 1000) {
          contentEl.removeChild(entries[entries.length - 1]);
          entries = contentEl.querySelectorAll(':scope > span');
        }
      }
    } catch (e) {
      // Ignore parse errors
    }
  };

  _eventSource.onerror = function() {
    console.warn('Log stream disconnected, reconnecting...');
    _eventSource.close();
    _eventSource = null;
    _initAttempted = false; // Allow re-initialization
    // Reconnect after 5 seconds
    setTimeout(initLogStream, 5000);
  };
}

// Auto-initialize log stream when DOM is ready
document.addEventListener('DOMContentLoaded', initLogStream);
