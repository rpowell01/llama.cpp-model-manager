/**
 * Performance graph modal logic (ES6 module).
 *
 * Extracted from the inline script previously embedded in index.html (web-w0yp).
 * All chart state is module-local, so nothing leaks into window
 * (window.metricTimestamps === undefined after conversion).
 *
 * Exports:
 *   initPerformanceGraph()   - wire up model/time-range change listeners
 *   loadModelMetrics(event)  - load metrics for the selected model
 *   cleanup()                - stop auto-refresh and destroy charts
 *   start/stopPerformanceGraphAutoRefresh()
 */

import { he } from './core.js';
import { state } from './state.js';

// Canvas elements for the two charts (may be null before the modal opens).
const performanceChartTime = document.getElementById('metrics-canvas-time');
const performanceChartRate = document.getElementById('metrics-canvas-rate');

// NOTE: modelSelect and timeRangeSelect are looked up dynamically inside the
// functions that need them, because the performance-graph-modal DOM does not
// exist when this module first loads. Capturing them as module-level
// constants would result in empty objects ({}).

let metricsChart = null;
let metricsChartTime = null;
let metricsChartRate = null;

// Historical metrics for the time-series chart (module-local, never on window).
const MAX_METRIC_POINTS = 10000;
let metricTimestamps = [];
let metricPromptEvalTimes = [];
let metricPromptEvalRates = [];
let metricGenEvalTimes = [];
let metricGenRates = [];
let metricSpecAcceptanceRates = [];
let metricSpecSpeedups = [];
let lastMetricModel = '';

// Latest/current metrics snapshot for the "Current" time range (module-local).
let currentMetricsSnapshot = null;
let currentTimeRange = '24h';

// Auto-refresh interval for the performance graph modal.
let performanceGraphRefreshInterval = null;
const PERFORMANCE_REFRESH_INTERVAL_MS = 60000;

// Guard against overlapping fetches / data mixing during a model switch.
let isLoading = false;
let abortController = null;

// ---------------------------------------------------------------------------
// Auto-refresh
// ---------------------------------------------------------------------------

export function startPerformanceGraphAutoRefresh() {
  if (performanceGraphRefreshInterval) {
    clearInterval(performanceGraphRefreshInterval);
  }
  performanceGraphRefreshInterval = setInterval(() => {
    // Only refresh if the modal is currently open and a model is selected.
    const modal = document.getElementById('performance-graph-modal');
    const isModalOpen = modal && modal.style.display === 'flex';
    const modelSelectEl = document.getElementById('model-select');
    const modelName = modelSelectEl?.value;
    if (isModalOpen && modelName) {
      loadModelMetrics();
    }
  }, PERFORMANCE_REFRESH_INTERVAL_MS);
}

export function stopPerformanceGraphAutoRefresh() {
  if (performanceGraphRefreshInterval) {
    clearInterval(performanceGraphRefreshInterval);
    performanceGraphRefreshInterval = null;
  }
}

// ---------------------------------------------------------------------------
// Chart helpers
// ---------------------------------------------------------------------------

function ensureCanvasSize(canvas) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  canvas.style.width = rect.width + 'px';
  canvas.style.height = rect.height + 'px';
}

function destroyCharts() {
  // Use Chart.getChart(canvas) to find and destroy any chart associated with
  // the canvas elements. This handles cases where chart references were lost
  // but Chart.js still has the canvas registered.
  const Chart = window.Chart;
  if (Chart && performanceChartTime) {
    const existingTimeChart = Chart.getChart(performanceChartTime);
    if (existingTimeChart) {
      existingTimeChart.destroy();
    }
  }
  if (Chart && performanceChartRate) {
    const existingRateChart = Chart.getChart(performanceChartRate);
    if (existingRateChart) {
      existingRateChart.destroy();
    }
  }
  // Also destroy via stored references as a fallback
  if (metricsChartTime) {
    metricsChartTime.destroy();
    metricsChartTime = null;
  }
  if (metricsChartRate) {
    metricsChartRate.destroy();
    metricsChartRate = null;
  }
  metricsChart = null;
}

// Render the chart from the accumulated history. Used when a fetch fails so
// the graph keeps the data it already has instead of going blank.
function renderMetricsChartFromHistory() {
  updateMetricsChart({
    timestamps: metricTimestamps,
    prompt_eval_times: metricPromptEvalTimes,
    prompt_eval_rates: metricPromptEvalRates,
    gen_eval_times: metricGenEvalTimes,
    gen_rates: metricGenRates,
    spec_acceptance_rates: metricSpecAcceptanceRates,
    spec_speedups: metricSpecSpeedups,
  });
}

// Re-render the "Current" bar chart from the last fetched snapshot. Used when
// a fetch fails so the graph keeps the data it already has instead of going
// blank.
function renderCurrentMetricsFromHistory() {
  updateCurrentMetricsChart(currentMetricsSnapshot || {});
}

// Render a pair of bar charts (time-based + rate-based) showing the latest
// value for each tracked metric. Mirrors the two-chart layout used by the
// historical time-series charts.
function updateCurrentMetricsChart(metrics) {
  destroyCharts();

  ensureCanvasSize(performanceChartTime);
  ensureCanvasSize(performanceChartRate);

  const ctxTime = performanceChartTime ? performanceChartTime.getContext('2d') : null;
  const ctxRate = performanceChartRate ? performanceChartRate.getContext('2d') : null;

  const promptEvalTime = metrics.prompt_eval_ms_per_token || 0;
  const genEvalTime = metrics.gen_eval_ms_per_token || 0;
  const promptEvalRate = metrics.prompt_rate_tokens_per_sec || 0;
  const genRate = metrics.gen_rate_tokens_per_sec || 0;
  const specAcceptance = metrics.spec_acceptance_rate_pct || 0;
  const specSpeedup = metrics.spec_est_speedup || 0;

  const rootStyles = getComputedStyle(document.documentElement);
  const chartTextColor = rootStyles.getPropertyValue('--chart-text').trim() || '#e0e0e0';
  const chartGridColor = rootStyles.getPropertyValue('--chart-grid').trim() || '#4a5a8a';

  const Chart = window.Chart;
  if (!Chart || !ctxTime || !ctxRate) {
    setMetricsStatus('Chart.js is not available.');
    return;
  }

  // Map each tracked metric label to its value-type header shown in tooltips.
  function metricHeader(label) {
    const headers = {
      'Prompt Eval Time': 'ms/token',
      'Gen Eval Time': 'ms/token',
      'Prompt Eval Rate': 'tokens/s',
      'Gen Rate': 'tokens/s',
      'Spec Acceptance': '%',
      'Spec Speedup': 'x (speed up)',
    };
    return headers[label] || label;
  }

  function barOptions(yTitle) {
    return {
      responsive: true,
      maintainAspectRatio: false,
      layout: { padding: { top: 4, bottom: 4, left: 4, right: 4 } },
      plugins: {
        title: { display: false },
        legend: { display: false },
        tooltip: {
          enabled: true,
          callbacks: {
            title: function (tooltipItems) {
              return metricHeader(tooltipItems[0].label);
            },
            label: function (context) {
              const label = context.label || '';
              const value = context.parsed.y;
              return `${label}: ${value}`;
            },
          },
        },
      },
      scales: {
        y: {
          type: 'linear',
          display: true,
          title: {
            display: true,
            text: yTitle,
            color: chartTextColor,
            font: { size: 10, weight: '500' },
          },
          ticks: { color: chartTextColor, font: { size: 10 }, maxTicksLimit: 5 },
          grid: { color: chartGridColor },
          beginAtZero: true,
        },
        x: {
          ticks: {
            color: chartTextColor,
            font: { size: 10 },
            maxRotation: 45,
            minRotation: 45,
          },
          grid: { display: false },
        },
      },
    };
  }

  // Chart 1: Current time-based metrics (ms/token).
  metricsChartTime = new Chart(ctxTime, {
    type: 'bar',
    data: {
      labels: ['Prompt Eval Time', 'Gen Eval Time'],
      datasets: [
        {
          label: 'ms/token',
          data: [promptEvalTime, genEvalTime],
          backgroundColor: ['rgb(255, 99, 132)', 'rgb(54, 235, 162)'],
          borderColor: ['rgb(255, 99, 132)', 'rgb(54, 235, 162)'],
          borderWidth: 1,
          borderRadius: 4,
        },
      ],
    },
    options: barOptions('Time (ms/token)'),
  });

  // Chart 2: Current rate-based metrics (tok/s, %, x).
  metricsChartRate = new Chart(ctxRate, {
    type: 'bar',
    data: {
      labels: ['Prompt Eval Rate', 'Gen Rate', 'Spec Acceptance', 'Spec Speedup'],
      datasets: [
        {
          label: 'Current value',
          data: [promptEvalRate, genRate, specAcceptance, specSpeedup],
          backgroundColor: [
            'rgb(255, 159, 64)',
            'rgb(54, 162, 235)',
            'rgb(75, 192, 192)',
            'rgb(153, 102, 255)',
          ],
          borderColor: [
            'rgb(255, 159, 64)',
            'rgb(54, 162, 235)',
            'rgb(75, 192, 192)',
            'rgb(153, 102, 255)',
          ],
          borderWidth: 1,
          borderRadius: 4,
        },
      ],
    },
    options: barOptions('Rate / % / x'),
  });

  metricsChart = { time: metricsChartTime, rate: metricsChartRate };
}

// Show a message under the chart (stale or unavailable metrics). Passing a
// falsy message hides the message area.
function setMetricsStatus(message) {
  const info = document.getElementById('metrics-info');
  if (!info) return;
  if (!message) {
    info.style.display = 'none';
    info.innerHTML = '<p>No metrics data available for this model.</p>';
    return;
  }
  info.style.display = 'block';
  info.textContent = message;
}

// ---------------------------------------------------------------------------
// Metrics loading
// ---------------------------------------------------------------------------

/**
 * Load metrics for the selected model and display in the chart.
 *
 * web-4l1j: guards against overlapping fetches (isLoading), cancels the
 * previous fetch with an AbortController, and only refreshes when the modal
 * is open and a model is selected.
 */
export async function loadModelMetrics(event) {
  const modelSelectEl = document.getElementById('model-select');
  const modelName = (event?.target?.value) || (modelSelectEl?.value) || '';

  // Only refresh when the modal is open.
  const modal = document.getElementById('performance-graph-modal');
  const isModalOpen = modal && modal.style.display === 'flex';
  if (!isModalOpen) return;

  // If no model is selected, clear any existing charts and return.
  if (!modelName) {
    // Clear existing charts if they exist
    if (performanceChartTime) {
      performanceChartTime.destroy();
      performanceChartTime = null;
    }
    if (performanceChartRate) {
      performanceChartRate.destroy();
      performanceChartRate = null;
    }
    return;
  }

  // Cancel any in-flight fetch before starting a new one.
  if (abortController) {
    try {
      abortController.abort();
    } catch (e) {
      // AbortController already aborted; ignore.
    }
  }
  abortController = new AbortController();

  // Guard against concurrent loads mixing data during a model switch.
  if (isLoading) return;
  isLoading = true;

  try {
    const modelData = state.currentModelRows?.find((r) => r.model === modelName);
    const isRunning =
      modelData && modelData.status && modelData.status.startsWith('running');

    // Default to "Current" for running models, "Last 24 Hours" otherwise.
    // Reset only when the model changes so the user's explicit time-range
    // choice is respected within a single model view.
    if (modelName !== lastMetricModel) {
      currentTimeRange = isRunning ? 'current' : '24h';
      const timeRangeSelect = document.getElementById('time-range-select');
      if (timeRangeSelect) {
        timeRangeSelect.value = currentTimeRange;
      }
      // Clear history and record the model so we don't reset the user's
      // time-range choice on subsequent calls (including auto-refresh).
      metricTimestamps = [];
      metricPromptEvalTimes = [];
      metricPromptEvalRates = [];
      metricGenEvalTimes = [];
      metricGenRates = [];
      metricSpecAcceptanceRates = [];
      metricSpecSpeedups = [];
      lastMetricModel = modelName;
    }

    // "Current" time range: fetch the latest live metrics snapshot from the
    // model's metrics endpoint instead of the historical CSV data.
    if (currentTimeRange === 'current') {
      let data;
      try {
        const response = await fetch('/api/get-metrics', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: modelName }),
          signal: abortController.signal,
        });
        if (!response.ok) {
          throw new Error(`Server responded ${response.status}`);
        }
        data = await response.json();
      } catch (error) {
        if (error.name === 'AbortError') {
          return; // Fetch was superseded by a newer request.
        }
        console.error('Error loading current metrics:', error);
        setMetricsStatus(
          `Failed to load current metrics for ${modelName}: ${error.message || error}`,
        );
        currentMetricsSnapshot = null;
        renderCurrentMetricsFromHistory();
        return;
      }

      if (!data || !data.available) {
        // Model not running or not responding: do not render a stale snapshot
        // as if it were current. Clear it so the bar chart shows an empty state.
        currentMetricsSnapshot = null;
        setMetricsStatus(
          (data && data.warning) ||
            `No current metrics available for model '${modelName}' (model not running or not responding).`,
        );
        renderCurrentMetricsFromHistory();
        return;
      }

      currentMetricsSnapshot = data.metrics || {};
      const sampled = data.timestamp || new Date().toISOString();
      setMetricsStatus(`Current metrics for ${modelName} (sampled ${sampled}).`);
      updateCurrentMetricsChart(currentMetricsSnapshot);
      return;
    }

    // Running or stopped: use CSV data (same logic for both).
    const response = await fetch('/api/get-metrics-from-csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName, time_range: currentTimeRange }),
      signal: abortController.signal,
    });
    const data = await response.json();

    if (data.error) {
      setMetricsStatus(data.error);
      renderMetricsChartFromHistory();
      return;
    }

    if (data.metrics && data.metrics.length > 0) {
      setMetricsStatus(`Loaded ${data.num_rows} historical metric records from CSV file.`);
      data.metrics.forEach((m) => {
        const ts = m.timestamp || new Date().toISOString();
        metricTimestamps.push(ts);
        metricPromptEvalTimes.push(m.prompt_eval_ms_per_token || 0);
        metricPromptEvalRates.push(m.prompt_eval_rate_tokens_per_sec || 0);
        metricGenEvalTimes.push(m.gen_eval_ms_per_token || 0);
        metricGenRates.push(m.gen_rate_tokens_per_sec || 0);
        metricSpecAcceptanceRates.push(m.spec_acceptance_rate_pct || 0);
        metricSpecSpeedups.push(m.spec_est_speedup || 0);
      });

      if (metricTimestamps.length > MAX_METRIC_POINTS) {
        const excess = metricTimestamps.length - MAX_METRIC_POINTS;
        metricTimestamps = metricTimestamps.slice(excess);
        metricPromptEvalTimes = metricPromptEvalTimes.slice(excess);
        metricPromptEvalRates = metricPromptEvalRates.slice(excess);
        metricGenEvalTimes = metricGenEvalTimes.slice(excess);
        metricGenRates = metricGenRates.slice(excess);
        metricSpecAcceptanceRates = metricSpecAcceptanceRates.slice(excess);
        metricSpecSpeedups = metricSpecSpeedups.slice(excess);
      }

      renderMetricsChartFromHistory();
    } else {
      setMetricsStatus('No historical metrics data available for this model. Please run the model for at least one iteration to generate metrics.');
      renderMetricsChartFromHistory();
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      return; // Fetch was superseded by a newer request.
    }
    console.error('Error loading CSV metrics:', error);
    setMetricsStatus(`Failed to load historical metrics: ${error.message || error}`);
    renderMetricsChartFromHistory();
  } finally {
    isLoading = false;
  }
}

function updateMetricsChart(metricsData) {
  destroyCharts();

  ensureCanvasSize(performanceChartTime);
  ensureCanvasSize(performanceChartRate);

  const ctxTime = performanceChartTime ? performanceChartTime.getContext('2d') : null;
  const ctxRate = performanceChartRate ? performanceChartRate.getContext('2d') : null;

  const labels = metricsData.timestamps || [];
  const promptEvalTimes = metricsData.prompt_eval_times || [];
  const promptEvalRates = metricsData.prompt_eval_rates || [];
  const genEvalTimes = metricsData.gen_eval_times || [];
  const genRates = metricsData.gen_rates || [];
  const specAcceptanceRates = metricsData.spec_acceptance_rates || [];
  const specSpeedups = metricsData.spec_speedups || [];

  // Convert to Chart.js time scale format: array of { x: timestamp, y: value }
  // Time scale requires data points as { x: Date|string, y: number } objects
  // Convert ISO strings to Date objects for better compatibility with date-fns adapter
  function toTimeSeries(timestamps, values) {
    const len = Math.min(timestamps.length, values.length);
    const result = [];
    for (let i = 0; i < len; i++) {
      const ts = timestamps[i];
      // Convert to Date object for Chart.js time scale compatibility
      const date = new Date(ts);
      result.push({ x: date, y: values[i] });
    }
    return result;
  }

  const promptEvalTimeData = toTimeSeries(labels, promptEvalTimes);
  const genEvalTimeData = toTimeSeries(labels, genEvalTimes);
  const promptEvalRateData = toTimeSeries(labels, promptEvalRates);
  const genRateData = toTimeSeries(labels, genRates);
  const specAcceptanceData = toTimeSeries(labels, specAcceptanceRates);
  const specSpeedupData = toTimeSeries(labels, specSpeedups);

  const rootStyles = getComputedStyle(document.documentElement);
  const chartTextColor = rootStyles.getPropertyValue('--chart-text').trim() || '#e0e0e0';
  const chartGridColor = rootStyles.getPropertyValue('--chart-grid').trim() || '#4a5a8a';

  const Chart = window.Chart;
  if (!Chart || !ctxTime || !ctxRate) {
    setMetricsStatus('Chart.js is not available.');
    return;
  }

  // Chart 1: Time-based metrics (ms/token)
  metricsChartTime = new Chart(ctxTime, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'Prompt Eval Time (ms/token)',
          data: promptEvalTimeData,
          borderColor: 'rgb(255, 99, 132)',
          backgroundColor: 'rgba(255, 99, 132, 0.1)',
          yAxisID: 'y1',
          tension: 0.1,
          borderDash: [5, 5],
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHitRadius: 10,
        },
        {
          label: 'Gen Eval Time (ms/token)',
          data: genEvalTimeData,
          borderColor: 'rgb(54, 235, 162)',
          backgroundColor: 'rgba(54, 235, 162, 0.1)',
          yAxisID: 'y1',
          tension: 0.1,
          borderDash: [5, 5],
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHitRadius: 10,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      layout: { padding: { top: 4, bottom: 4, left: 4, right: 4 } },
      onClick: (e, elements) => {
        if (!elements.length) {
          metricsChartTime.data.datasets.forEach((d) => (d.pointRadius = 0));
          metricsChartTime.update();
          return;
        }
        const datasetIndex = elements[0].datasetIndex;
        const clickedDataset = metricsChartTime.data.datasets[datasetIndex];
        if (clickedDataset) {
          const currentlyHighlighted = metricsChartTime.data.datasets.find(
            (d) => d.pointRadius === 5,
          );
          if (currentlyHighlighted !== clickedDataset) {
            clickedDataset.pointRadius = 5;
            if (currentlyHighlighted) currentlyHighlighted.pointRadius = 0;
            metricsChartTime.update();
          }
        }
      },
      elements: { point: { hitRadius: 10 } },
      plugins: {
        title: { display: false },
        legend: {
          position: 'top',
          labels: {
            color: chartTextColor,
            padding: 6,
            font: { size: 11 },
            usePointStyle: true,
            pointStyleWidth: 8,
            pointStyle: 'circle',
          },
        },
        tooltip: {
          enabled: true,
          mode: 'index',
          intersect: false,
          callbacks: {
            label: function (context) {
              const label = context.dataset.label || '';
              const value = context.parsed.y;
              return `${label}: ${value}`;
            },
            labelColor: function (context) {
              const color = context.dataset.borderColor;
              return {
                borderColor: color,
                backgroundColor: color,
                borderWidth: 0,
              };
            },
          },
        },
      },
      scales: {
        y1: {
          type: 'linear',
          display: true,
          position: 'left',
          title: {
            display: true,
            text: 'Time (ms/token)',
            color: chartTextColor,
            font: { size: 10, weight: '500' },
          },
          ticks: { color: chartTextColor, font: { size: 10 }, maxTicksLimit: 4 },
          grid: { color: chartGridColor },
        },
        x: {
          type: 'time',
          time: {
            parser: 'iso',
            tooltipFormat: 'HH:mm:ss',
            unit: 'hour',
            displayFormats: {
              second: 'HH:mm:ss',
              minute: 'HH:mm',
              hour: 'HH:mm',
              day: 'MMM dd',
              week: 'MMM dd',
              month: 'MMM yyyy',
            },
          },
          ticks: {
            color: chartTextColor,
            font: { size: 10 },
            maxTicksLimit: 6,
            source: 'auto',
          },
          grid: { color: chartGridColor, drawOnChartArea: false },
        },
      },
    },
  });

  // Chart 2: Rate-based metrics (tokens/s, %)
  metricsChartRate = new Chart(ctxRate, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'Prompt Eval Rate (tok/s)',
          data: promptEvalRateData,
          borderColor: 'rgb(255, 159, 64)',
          backgroundColor: 'rgba(255, 159, 64, 0.1)',
          yAxisID: 'y2',
          tension: 0.1,
          borderDash: [5, 5],
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHitRadius: 10,
        },
        {
          label: 'Gen Rate (tok/s)',
          data: genRateData,
          borderColor: 'rgb(54, 162, 235)',
          backgroundColor: 'rgba(54, 162, 235, 0.1)',
          yAxisID: 'y2',
          tension: 0.1,
          borderDash: [5, 5],
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHitRadius: 10,
        },
        {
          label: 'Spec Acceptance (%)',
          data: specAcceptanceData,
          borderColor: 'rgb(75, 192, 192)',
          backgroundColor: 'rgba(75, 192, 192, 0.1)',
          yAxisID: 'y2',
          tension: 0.1,
          borderDash: [5, 5],
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHitRadius: 10,
        },
        {
          label: 'Spec Speedup (%)',
          data: specSpeedupData,
          borderColor: 'rgb(153, 102, 255)',
          backgroundColor: 'rgba(153, 102, 255, 0.1)',
          yAxisID: 'y2',
          tension: 0.1,
          borderDash: [5, 5],
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHitRadius: 10,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      layout: { padding: { top: 4, bottom: 4, left: 4, right: 4 } },
      onClick: (e, elements) => {
        if (!elements.length) {
          metricsChartRate.data.datasets.forEach((d) => (d.pointRadius = 0));
          metricsChartRate.update();
          return;
        }
        const datasetIndex = elements[0].datasetIndex;
        const clickedDataset = metricsChartRate.data.datasets[datasetIndex];
        if (clickedDataset) {
          const currentlyHighlighted = metricsChartRate.data.datasets.find(
            (d) => d.pointRadius === 5,
          );
          if (currentlyHighlighted !== clickedDataset) {
            clickedDataset.pointRadius = 5;
            if (currentlyHighlighted) currentlyHighlighted.pointRadius = 0;
            metricsChartRate.update();
          }
        }
      },
      elements: { point: { hitRadius: 10 } },
      plugins: {
        title: { display: false },
        legend: {
          position: 'top',
          labels: {
            color: chartTextColor,
            padding: 6,
            font: { size: 11 },
            usePointStyle: true,
            pointStyleWidth: 8,
            pointStyle: 'circle',
          },
        },
        tooltip: {
          enabled: true,
          mode: 'index',
          intersect: false,
          callbacks: {
            label: function (context) {
              const label = context.dataset.label || '';
              const value = context.parsed.y;
              return `${label}: ${value}`;
            },
            labelColor: function (context) {
              const color = context.dataset.borderColor;
              return {
                borderColor: color,
                backgroundColor: color,
                borderWidth: 0,
              };
            },
          },
        },
      },
      scales: {
        y2: {
            type: 'linear',
            display: true,
            position: 'right',
            title: {
              display: true,
              text: 'Rate / %',
              color: chartTextColor,
              font: { size: 10, weight: '500' },
            },
            ticks: { color: chartTextColor, font: { size: 10 }, maxTicksLimit: 4 },
            grid: { color: chartGridColor },
            max: 300,
          },
          x: {
            type: 'time',
            time: {
              parser: 'iso',
              tooltipFormat: 'HH:mm:ss',
              unit: 'hour',
              displayFormats: {
                second: 'HH:mm:ss',
                minute: 'HH:mm',
                hour: 'HH:mm',
                day: 'MMM dd',
                week: 'MMM dd',
                month: 'MMM yyyy',
              },
            },
            ticks: {
              color: chartTextColor,
              font: { size: 10 },
              maxTicksLimit: 6,
              source: 'auto',
            },
            grid: { color: chartGridColor, drawOnChartArea: false },
          },
        },
    },
  });

  metricsChart = { time: metricsChartTime, rate: metricsChartRate };
}

/**
 * Re-render the chart from the current history, picking up the current
 * theme CSS variables. Used when the theme changes.
 */
export function rechart() {
  renderMetricsChartFromHistory();
}

/**
 * Wire up model / time-range change listeners.
 * Call once after the DOM is ready (from init.js).
 */
export function initPerformanceGraph() {
  const modelSelectEl = document.getElementById('model-select');
  const timeRangeSelectEl = document.getElementById('time-range-select');
  if (modelSelectEl) {
    modelSelectEl.addEventListener('change', loadModelMetrics);
  }
  if (timeRangeSelectEl) {
    timeRangeSelectEl.addEventListener('change', () => {
      currentTimeRange = timeRangeSelectEl.value;
      metricTimestamps = [];
      metricPromptEvalTimes = [];
      metricPromptEvalRates = [];
      metricGenEvalTimes = [];
      metricGenRates = [];
      metricSpecAcceptanceRates = [];
      metricSpecSpeedups = [];
      loadModelMetrics();
    });
  }
}

/**
 * Stop auto-refresh and destroy charts. Called when the modal closes.
 */
export function cleanup() {
  stopPerformanceGraphAutoRefresh();
  destroyCharts();
  metricTimestamps = [];
  metricPromptEvalTimes = [];
  metricPromptEvalRates = [];
  metricGenEvalTimes = [];
  metricGenRates = [];
  metricSpecAcceptanceRates = [];
  metricSpecSpeedups = [];
  lastMetricModel = '';
  currentMetricsSnapshot = null;
}

// Expose auto-refresher functions on window so showPerformanceModal() in
// ui-controls.js can start/stop auto-refresh when the modal opens/closes.
window.startPerformanceGraphAutoRefresh = startPerformanceGraphAutoRefresh;
window.stopPerformanceGraphAutoRefresh = stopPerformanceGraphAutoRefresh;
