# Benchmark Progress & UI Enhancements

## Overview

The Performance Benchmarking section in the Model Properties Panel has been significantly enhanced with real-time progress tracking, improved result presentation, historical comparison, and better user experience. This document describes the new features and their implementation.

---

## 1. Real-Time Progress Tracking (SSE Streaming)

### Endpoint: `/api/benchmark-progress/<model>`

A Server-Sent Events (SSE) endpoint provides real-time benchmark progress updates during optimization runs.

**Progress Phases:**
| Phase | Description |
|-------|-------------|
| `initializing` | Setting up benchmark environment, gathering hardware info |
| `warmup` | Running warmup iterations to stabilize performance |
| `benchmarking` | Actively benchmarking configurations |
| `finalizing` | Processing results and determining optimal settings |
| `complete` | Benchmark run finished |

**Progress Payload:**
```json
{
  "config_index": 5,
  "total_configs": 12,
  "current_config": {
    "n_gpu_layers": 50,
    "batch_size": 4096,
    "threads": 16,
    "cache_type_k": "q4_0"
  },
  "phase": "benchmarking",
  "current_result": { "tg_avg": 130.89, "pp_avg": 2407.24 },
  "best_so_far": { "tg_avg": 142.5, "config": {...} },
  "elapsed_sec": 45.2,
  "percentage": 41.7
}
```

### Frontend Integration

The frontend uses `EventSource` to connect to the SSE endpoint, replacing the previous `setInterval`-based time simulation:

- **Progress bar**: Shows actual percentage complete (`config_index / total_configs * 100`)
- **ETA calculation**: Based on actual benchmark rate (elapsed time / configs completed)
- **Current config display**: Shows the specific parameters being tested
- **Throughput display**: "Best: 142 tok/s | Current: 138 tok/s"
- **Phase badges**: 🔥 Warmup | ⚡ Benchmark | ✅ Complete

### Cancellation

Benchmarks can be cancelled at any time via:
- **Cancel button** in the progress UI
- **ESC keyboard shortcut** during benchmark runs
- **Backend cancellation flag** checked between config iterations

On cancellation:
- Progress registry is cleared immediately
- Partial results (completed configs) are saved to cache
- UI shows "Cancelled - X of Y configs completed" with option to view partial results
- **Resume** button available to continue from where it left off

---

## 2. Improved Benchmark Results Presentation

### Enhanced Results Modal

The benchmark results modal (`showBenchmarkResultsModal` and `showDeepSweepResultsModal`) now includes:

**Summary Statistics Panel:**
- Configs Tested, Successful, Failed counts
- Best Throughput, Mean Throughput, Median Throughput, Std Dev
- Best Latency (P50), Worst Latency

**Interactive Features:**
- **Sortable columns**: Click any column header to sort ascending/descending
- **Color-coded cells**: 
  - Green (`cell-best`): Top 20% performance
  - Yellow (`cell-good`): Middle 50%
  - Red (`cell-poor`): Bottom 30%
- **Relative performance**: Shows "+X% vs baseline" or "Y% vs best"
- **Error tooltips**: Failed configs show error details on hover
- **Sparkline charts**: Mini throughput trend visualization
- **Export buttons**: Copy as JSON or CSV to clipboard
- **Apply Best Settings**: One-click apply optimal config to model
- **Toggle All Groups**: Expand/collapse all ctx_size groups

**Grouped Results:**
- Results grouped by `ctx_size` with expandable sections
- Each group shows best throughput badge
- Per-group statistics

**Modal State Persistence:**
- Modal position and size persisted to `localStorage`
- Restored on next open

---

## 3. Historical Benchmark Comparison

### Features

- **Compare with previous run**: Toggle to overlay current vs previous results
- **Trend chart**: Throughput over time (last 10 runs) using Chart.js
- **Regression highlighting**: Red indicator if current < previous by >5%
- **Configuration drift**: Shows which settings changed between runs
- **Pin this run**: Mark a specific run as baseline for future comparisons
- **Hardware context**: Shows GPU driver, llama.cpp version if changed
- **Export history**: Download full history as CSV with timestamps

### History Retention Policy

Configurable maximum runs per model (default: 50). Older runs are automatically pruned.

---

## 4. Deep Sweep Enhancements

### Parameter Selection UI

Checkbox-based selection for sweep parameters:
- `ctx_size`: Context window sizes to test
- `batch_size`: Batch sizes to test
- `threads`: Thread counts to test
- `cache_type_k/v`: Cache quantization types
- `parallel`: Parallel sequence counts

### Quick Sweep Mode

Reduced parameter grid for faster feedback during development:
- Fewer ctx_size values
- Fewer batch_size options
- Single thread count
- Single cache type

### Real-Time Progress

- Shows which `ctx_size/batch` combo is currently running
- Displays native `llama-batched-bench` sweep progress (npp/ntg/npl combinations)
- VRAM usage estimate for each config group
- Pause between ctx_size groups

### Export & Reproducibility

- **Export sweep config**: Save the exact parameter grid used for reproducibility
- Results table grouped by ctx_size with parallel sweep details

---

## 5. Bug Fixes & Improvements

### Progress Tracking Fixes

| Issue | Fix |
|-------|-----|
| `_clear_benchmark_progress` only called on success | Wrapped all benchmark methods in try/finally for guaranteed cleanup |
| `run_benchmark_sweep` never cleared progress | Added `_clear_benchmark_progress` call |
| `elapsed_sec` always 0 in optimize() | Fixed `time.time() - time.time()` to use stored `start_time` |
| Double `start_time` reset in deep_sweep | Removed second assignment, use single start_time |
| Duplicate `break` in time-limit check | Removed redundant break statement |
| NameError/IndexError on empty config list | Initialize `best_result = None`, guard `results[0]` access |
| Invalid function name in SSE endpoint | Renamed `[API_KEY_PREFIXED_1]` to `api_benchmark_progress_stream` |
| `response.ok` ReferenceError in deep sweep | Fixed `response.ok` → `resp.ok` |

### UI Fixes

| Issue | Fix |
|-------|-----|
| Canvas "already in use" error | Use `Chart.getChart(canvas)` to destroy registered charts before reuse |
| Chart.js time scale missing date adapter | Added `chartjs-adapter-date-fns` (local copy to avoid tracking prevention) |
| X-axis showing 18:00:00 for all ticks | Convert ISO timestamps to `Date` objects for time scale |
| No lines on line graphs | Use `{x, y}` data format instead of separate labels/data arrays |
| Modal state restoration timing | Move restoration into `initialize*Modal` after DOM populated |
| Canvas sparkline CSS variable not resolved | Use `getComputedStyle` to resolve `--green` before assigning to `strokeStyle` |
| XSS in `data-error`/`data-config` attributes | Proper HTML escaping (escape `<`, `>`, `&`, quotes) |
| SortTable config case cell mismatch | Fixed `b.cells[1]` → `b.cells[0]` |

---

## 6. API Endpoints

### New Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/benchmark-progress/<model>` | GET (SSE) | Real-time benchmark progress stream |
| `/api/benchmark-cancel` | POST | Cancel running benchmark, return partial results |

### Modified Endpoints

| Endpoint | Changes |
|----------|---------|
| `/api/benchmark-optimize` | Added progress callback integration, SSE support |
| `/api/benchmark-deep-sweep` | Added progress tracking, cancellation support |
| `/api/benchmark-history` | Enhanced with comparison data, retention policy |

---

## 7. Configuration

### New Config Options

| Setting | Default | Description |
|---------|---------|-------------|
| `benchmark_history_retention` | 50 | Maximum benchmark runs to retain per model |
| `benchmark_cancel_timeout` | 5 | Seconds to wait for graceful cancellation |

### Metrics Export Cleanup

- Automatic cleanup of metrics export CSV files older than X days (default: 7)
- Configurable retention days in Global Configuration → Metrics Exports tab
- Cleanup on model deletion removes associated CSV files and folders

---

## 8. Performance Metrics Graph Fixes

### Performance Graph Dialog

- **X-axis time labels**: Fixed to show correct timestamps instead of all 18:00:00
- **Chart.js time scale**: Proper date adapter integration
- **Data format**: Uses `{x: Date, y: value}` format for time-based scales
- **Canvas management**: Proper chart destruction before reuse

### Mnemonic-Proxy Metrics Dialog

- Added tooltips to all metric cards (13 on Metrics tab, 7 on Strata tab)
- Added derived rate metrics: Prompt Eval Rate (Tokens/s), Gen Eval Rate (Tokens/s)
- Native browser tooltips (not clipped by modal overflow)
