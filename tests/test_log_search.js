/**
 * Regression tests for initLogSearch() in webapp/static/js/init.js
 *
 * Covers findOccurrence next/previous wrap-around, highlightText TreeWalker
 * splitting (cross-node matches), and clearHighlight unwrapping/normalization.
 *
 * Tests must fail on the current implementation for the cross-node and
 * normalize cases, and pass after fixes in web-b46s/web-df57/web-x07f.
 *
 * Run with: node tests/test_log_search.js
 */

const assert = require("assert");
const { JSDOM } = require("jsdom");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

// ──────────────────────────────────────────────────────────────
// jsdom environment
// ──────────────────────────────────────────────────────────────

const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
  url: "http://localhost/",
});
const { window } = dom;
const document = window.document;

globalThis.window = window;
globalThis.document = document;
globalThis.NodeFilter = window.NodeFilter;

// jsdom does not implement scrollIntoView; stub it so highlightAtIndex
// completes (it is called after all highlighting is already in place).
window.Element.prototype.scrollIntoView = function () {};

// ──────────────────────────────────────────────────────────────
// Load init.js (ES module import statements stripped; initLogSearch does
// not depend on any imported bindings, only on document/DOM APIs).
// ──────────────────────────────────────────────────────────────

const initPath = path.join(
  __dirname,
  "..",
  "webapp",
  "static",
  "js",
  "init.js",
);
let source = fs.readFileSync(initPath, "utf8");

// Strip ES module import statements.
source = source.replace(/^import .*;$/gm, "");
// Strip the DOMContentLoaded listener that calls init() (we call
// initLogSearch() directly).
source = source.replace(
  /document\.addEventListener\('DOMContentLoaded',\s*function\(\)\s*\{[\s\S]*?\n  \}/,
  "",
);

const sandbox = {
  window,
  document,
  console,
  NodeFilter,
  MutationObserver: window.MutationObserver,
  setTimeout,
  clearTimeout,
  Promise,
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox);

const initLogSearch = sandbox.initLogSearch;

// ──────────────────────────────────────────────────────────────
// Test harness helpers
// ──────────────────────────────────────────────────────────────

async function flush() {
  // Flush microtasks so MutationObserver callbacks (async) are delivered
  // before assertions run.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function fullSetup(segments) {
  // segments: array of strings; each becomes a separate text node under
  // .log-content. Returns the live elements wired up for initLogSearch().
  document.body.innerHTML = "";

  const log = document.createElement("div");
  log.id = "log";

  const content = document.createElement("div");
  content.className = "log-content";
  for (const seg of segments) {
    content.appendChild(document.createTextNode(seg));
  }
  log.appendChild(content);
  document.body.appendChild(log);

  const searchInput = document.createElement("input");
  searchInput.id = "log-search-input";
  document.body.appendChild(searchInput);

  const clearBtn = document.createElement("button");
  clearBtn.id = "log-search-clear";
  document.body.appendChild(clearBtn);

  const prevBtn = document.createElement("button");
  prevBtn.id = "log-search-prev";
  document.body.appendChild(prevBtn);

  const nextBtn = document.createElement("button");
  nextBtn.id = "log-search-next";
  document.body.appendChild(nextBtn);

  const statusEl = document.createElement("span");
  statusEl.id = "log-search-status";
  document.body.appendChild(statusEl);

  return { log, content, searchInput, clearBtn, prevBtn, nextBtn, statusEl };
}

function clickNext(nextBtn) {
  nextBtn.click();
}

function clickPrev(prevBtn) {
  prevBtn.click();
}

function setTerm(searchInput, term) {
  searchInput.value = term;
  searchInput.dispatchEvent(new window.Event("input"));
}

function highlightCount(content) {
  return content.querySelectorAll(".log-search-highlight").length;
}

function currentCount(content) {
  return content.querySelectorAll(".log-search-highlight.current").length;
}

// ──────────────────────────────────────────────────────────────
// Tests (async; each returns a promise resolved when assertions complete)
// ──────────────────────────────────────────────────────────────

async function testNextPrevWrap() {
  const { content, searchInput, nextBtn, prevBtn, statusEl } = fullSetup([
    "hello world hello",
  ]);
  initLogSearch();

  content.textContent = "hello world hello";
  await flush();

  setTerm(searchInput, "hello");

  // First next: highlights first occurrence, status "1 of 2".
  clickNext(nextBtn);
  await flush();
  assert.strictEqual(statusEl.textContent, "1 of 2");
  assert.strictEqual(highlightCount(content), 2);
  assert.strictEqual(currentCount(content), 1);

  // Second next: highlights second occurrence, status "2 of 2".
  clickNext(nextBtn);
  await flush();
  assert.strictEqual(statusEl.textContent, "2 of 2");
  assert.strictEqual(highlightCount(content), 2);
  assert.strictEqual(currentCount(content), 1);

  // Third next: wraps to first occurrence, status "1 of 2".
  clickNext(nextBtn);
  await flush();
  assert.strictEqual(statusEl.textContent, "1 of 2");
  assert.strictEqual(highlightCount(content), 2);
  assert.strictEqual(currentCount(content), 1);

  // Prev: wraps to second occurrence, status "2 of 2".
  clickPrev(prevBtn);
  await flush();
  assert.strictEqual(statusEl.textContent, "2 of 2");
  assert.strictEqual(highlightCount(content), 2);
  assert.strictEqual(currentCount(content), 1);
}

async function testNoMatchClearsHighlight() {
  const { content, searchInput, nextBtn, statusEl } = fullSetup([
    "hello world",
  ]);
  initLogSearch();

  setTerm(searchInput, "hello");
  clickNext(nextBtn);
  await flush();
  assert.strictEqual(highlightCount(content), 1);
  assert.strictEqual(statusEl.textContent, "1 of 1");

  // Search for a term that does not exist: highlights cleared, status empty.
  setTerm(searchInput, "zzz");
  clickNext(nextBtn);
  await flush();
  assert.strictEqual(highlightCount(content), 0);
  assert.strictEqual(statusEl.textContent, "");
}

async function testEmptyTermClearsState() {
  const { content, searchInput, nextBtn, statusEl } = fullSetup([
    "hello world",
  ]);
  initLogSearch();

  setTerm(searchInput, "hello");
  clickNext(nextBtn);
  await flush();
  assert.strictEqual(highlightCount(content), 1);
  assert.strictEqual(statusEl.textContent, "1 of 1");

  // Empty term clears highlights and resets state.
  setTerm(searchInput, "");
  await flush();
  assert.strictEqual(highlightCount(content), 0);
  assert.strictEqual(statusEl.textContent, "");
}

async function testCrossNodeMatchHighlighting() {
  // Text nodes are separated by a <br> element so normalize() cannot merge
  // them; this forces a genuine cross-node match in highlightAtIndex().
  const { content, searchInput, nextBtn, statusEl } = fullSetup(["Hello"]);
  content.appendChild(document.createElement("br"));
  content.appendChild(document.createTextNode(" World"));
  initLogSearch();

  assert.strictEqual(content.textContent, "Hello World");
  assert.strictEqual(content.childNodes.length, 3);

  setTerm(searchInput, "o W");
  clickNext(nextBtn);
  await flush();

  // Both fragments of the cross-node match are highlighted.
  assert.strictEqual(highlightCount(content), 2);
  assert.strictEqual(currentCount(content), 1);
  assert.strictEqual(content.textContent, "Hello World");
  assert.strictEqual(statusEl.textContent, "1 of 1");

  // Clear restores the original node structure.
  setTerm(searchInput, "");
  await flush();
  assert.strictEqual(highlightCount(content), 0);
  assert.strictEqual(content.textContent, "Hello World");
  assert.strictEqual(content.childNodes.length, 3);
}

async function testClearHighlightNodeStability() {
  // Three separate adjacent text nodes. normalize() in clearHighlight() will
  // merge them, so the node count after clear differs from the original.
  const { content, searchInput, nextBtn } = fullSetup([
    "hello",
    " world",
    " hello",
  ]);
  initLogSearch();

  const originalText = content.textContent;
  const originalNodes = content.childNodes.length;
  assert.strictEqual(originalText, "hello world hello");
  assert.strictEqual(originalNodes, 3);

  for (let cycle = 0; cycle < 3; cycle++) {
    setTerm(searchInput, "hello");
    clickNext(nextBtn);
    await flush();
    assert.strictEqual(highlightCount(content), 2);
    assert.strictEqual(content.textContent, originalText);

    setTerm(searchInput, "");
    await flush();
    assert.strictEqual(highlightCount(content), 0);
    assert.strictEqual(content.textContent, originalText);
    // Node count should return to the original count after clear.
    assert.strictEqual(
      content.childNodes.length,
      originalNodes,
      `node count changed after clear in cycle ${cycle}`,
    );
  }
}

// ──────────────────────────────────────────────────────────────
// Run
// ──────────────────────────────────────────────────────────────

const tests = [
  testNextPrevWrap,
  testNoMatchClearsHighlight,
  testEmptyTermClearsState,
  testCrossNodeMatchHighlighting,
  testClearHighlightNodeStability,
];

let failures = 0;

(async () => {
  for (const test of tests) {
    try {
      await test();
      console.log(`PASS ${test.name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${test.name}`);
      console.error(error.stack);
    }
  }

  if (failures > 0) {
    console.error(`\n${failures} test(s) failed`);
    process.exitCode = 1;
  } else {
    console.log(`\nAll ${tests.length} tests passed`);
  }
})();
