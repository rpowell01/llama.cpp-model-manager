/**
 * Kilo Code integration - provider configuration
 */

import { state } from './state.js';

/**
 * Generate Kilo Code provider configuration
 * @param {Object} modelData - Model data
 * @param {string} modelName - Model name
 * @returns {Object} Configuration object (provider config without outer braces)
 */
function generateKiloCodeConfig(modelData, modelName) {
  // Sanitize model name for provider key: replace spaces/special chars with underscores
  // e.g., "Llama.cpp qwen36-35b-iq4-xs" -> "Llama_cpp_qwen36_35b_iq4_xs"
  const providerName = modelName
    .replace(/\s+/g, '_')  // spaces to underscores
    .replace(/\./g, '_')   // dots to underscores
    .replace(/-/g, '_')    // hyphens to underscores
    .replace(/[^A-Za-z0-9_]/g, ''); // remove any other special chars
  
  const npm = '@ai-sdk/openai-compatible';
  const baseURL = `http://${state.HOST}:${modelData.port || 8080}/v1`;

  // Use actual context length from model data
  const context = modelData.ctx_size || 16384;
  const inputLimit = Math.round(context * 0.85);
  const outputLimit = Math.round(context * 0.15);

  // Build headers object from custom header fields
  const headers = {};
  const headerKey = modelData.custom_header_key || '';
  const headerValue = modelData.custom_header_value || '';
  if (headerKey && headerValue) {
    headers[headerKey] = headerValue;
  }

  // Check if generation parameters should be used
  const useGenParams = modelData.use_generation_params !== false; // Default to true for backward compatibility

  // Supported parameters for the model
  const supportedParameters = [
    "include_reasoning",
    "max_tokens",
    "reasoning",
    "temperature",
    "tool_choice",
    "tools"
  ];

  // Default parameters (use null for unset values)
  // Only include generation parameters if use_generation_params is enabled
  const defaultParameters = useGenParams ? {
    temperature: modelData.temperature !== undefined ? modelData.temperature : null,
    top_p: modelData.top_p !== undefined ? modelData.top_p : null,
    top_k: modelData.top_k !== undefined ? modelData.top_k : null,
    frequency_penalty: null, // Not currently supported in llama.cpp
    presence_penalty: modelData.presence_penalty !== undefined ? modelData.presence_penalty : null,
    repetition_penalty: modelData.repeat_penalty !== undefined ? modelData.repeat_penalty : null,
    reasoning: modelData.reasoning !== undefined ? modelData.reasoning : null,
    reasoning_effort: modelData.reasoning_effort !== undefined ? modelData.reasoning_effort : null,
    reasoning_budget: modelData.reasoning_budget !== undefined ? modelData.reasoning_budget : null,
    min_p: modelData.min_p !== undefined ? modelData.min_p : null,
  } : {
    // When generation parameters are disabled, only include non-generation parameters
    frequency_penalty: null,
  };

  // Return provider config object (without outer key wrapper)
  const config = {}; config[providerName] = {
    name: providerName,
    npm: npm,
    options: {
      baseURL: baseURL,
      apiKey: '${LLAMA_CPP_API_KEY}',
      timeout: false,
      headerTimeout: false,
      chunkTimeout: 3600000,
      ...(Object.keys(headers).length > 0 ? { headers } : {})
    },
    models: {
      [modelName]: {
        // Model capabilities
        attachment: true,
        reasoning: true,
        tool_call: true,
        structured_output: true,
        temperature: true,
        // Context limits
        limit: {
          context: context,
          input: inputLimit,
          output: outputLimit
        },
        // Multimodal modalities (only when mmproj file path is configured)
        ...(modelData.mmproj && modelData.mmproj.trim() ? {
          modalities: {
            input: ["text", "image"],
            output: ["text"]
          }
        } : {}),
        supported_parameters: supportedParameters,
        default_parameters: {}
      }
    }
  }
  return config;
}
/**
 * Open Kilo Code config modal
 * @param {Object|string} modelDataOrName - Model data object, or just model name string
 * @param {string} [modelName] - Model name (required if first arg is model data)
 */
function openKiloCodeModal(modelDataOrName, modelName) {
  const modal = document.getElementById('kilo-config-modal');
  const contentEl = document.getElementById('kilo-config-content');
  const statusEl = document.getElementById('kilo-config-status');
  if (!modal || !contentEl || !statusEl) {
    console.error('Kilo Code modal elements not found');
    return;
  }
  try {
    // Handle both calling conventions:
    // 1. openKiloCodeModal(modelName) - called from tile button with just model name
    // 2. openKiloCodeModal(modelData, modelName) - called from properties panel with full data
    let modelData;
    let resolvedModelName;
    
    if (typeof modelDataOrName === 'string') {
      // Called with just model name - look up data from state
      resolvedModelName = modelDataOrName;
      modelData = state.currentModelRows?.find(r => r.model === resolvedModelName);
      if (!modelData) {
        console.warn('Model data not found for:', resolvedModelName);
        // Create minimal model data with just port
        modelData = { port: 8080 };
      }
    } else {
      // Called with modelData and modelName
      modelData = modelDataOrName;
      resolvedModelName = modelName;
    }
    
    const config = generateKiloCodeConfig(modelData, resolvedModelName);
    const jsonStr = JSON.stringify(config, null, 2);
    contentEl.textContent = jsonStr;
    statusEl.textContent = '';
    ModalManager.open('kilo-config-modal');
  } catch (err) {
    console.error('Error generating config:', err);
    statusEl.textContent = 'Error generating configuration.';
    statusEl.style.color = 'var(--red)';
  }
}


  const kiloModal = document.getElementById('kilo-config-modal');
  if (kiloModal) {
    kiloModal.addEventListener('click', (e) => {
      if (e.target.id === 'kilo-config-modal') {
        kiloModal.style.display = 'none';
      }
    });
  }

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
    });
   }

window.openKiloCodeModal = openKiloCodeModal;
