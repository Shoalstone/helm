import { ModelSettings } from '../types';
import OpenAI from 'openai';
import { useStore } from '../store';

const API_URL = 'https://openrouter.ai/api/v1/chat/completions';

// Helper to log errors to terminal
const logToTerminal = (message: string) => {
  try {
    useStore.getState().addTerminalMessage('error', message);
  } catch (e) {
    // Fallback to console if store is not available
    console.error(message);
  }
};

interface OpenRouterMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface OpenRouterRequest {
  model: string;
  messages?: OpenRouterMessage[];
  prompt?: string;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  transforms?: string[];
  logprobs?: boolean;
  top_logprobs?: number;
}

interface LogprobToken {
  token: string;
  logprob: number;
  bytes?: number[] | null;
  top_logprobs?: {
    token: string;
    logprob: number;
    bytes?: number[] | null;
  }[];
}

interface OpenRouterResponse {
  choices: {
    message?: {
      content: string;
    };
    text?: string;
    logprobs?: {
      content?: LogprobToken[];
    };
  }[];
}

// Tinker's /completions endpoint returns log probabilities in the legacy completions format
interface CompletionLogprobs {
  tokens: string[];
  token_logprobs: number[];
  top_logprobs?: Record<string, number>[] | null;
}

interface TinkerCompletionResponse {
  choices: {
    text?: string;
    finish_reason?: string;
    logprobs?: CompletionLogprobs | null;
  }[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
  };
}

interface TinkerChatResponse {
  choices: {
    message?: {
      content: string | null;
      reasoning_content?: string | null;
    };
    finish_reason?: string;
  }[];
}

type TinkerModelSettings = { useTinker?: boolean; tinkerModelName?: string };

const DEFAULT_TINKER_CONTINUATION_MODEL = 'thinkingmachines/Inkling-2-Mini-Base';
const DEFAULT_TINKER_ASSISTANT_MODEL = 'thinkingmachines/Inkling-2-Mini';

// An error that retrying can't fix, such as a rejected key, missing credits or an unknown model
class NonRetryableError extends Error {}

const isRetryableStatus = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

const requestError = (status: number, message: string): Error =>
  isRetryableStatus(status) ? new Error(message) : new NonRetryableError(message);

// Whether these model settings call OpenRouter, and so need its API key
export function needsOpenRouterKey(settings: { useCustomEndpoint?: boolean; useTinker?: boolean }): boolean {
  return !settings.useCustomEndpoint && !settings.useTinker;
}

// Post to Tinker's OpenAI-compatible API through the Electron main process
async function postToTinker<T>(apiPath: '/completions' | '/chat/completions', body: object): Promise<T> {
  if (typeof window === 'undefined' || !window.electronAPI?.tinkerRequest) {
    throw new NonRetryableError('Tinker can only be used from the desktop app (its API does not accept requests from browsers)');
  }

  const apiKey = useStore.getState().settings.tinkerApiKey ?? '';
  const response = await window.electronAPI.tinkerRequest(apiPath, apiKey, JSON.stringify(body));

  if (!response.ok) {
    let detail = response.body;
    try {
      detail = JSON.parse(response.body).error?.message ?? detail;
    } catch {
      // Not JSON: keep the raw body
    }
    const errorMsg = `Tinker request failed (${response.status}${response.statusText ? ' ' + response.statusText : ''}): ${detail}`;
    logToTerminal(errorMsg);
    throw requestError(response.status, errorMsg);
  }

  return JSON.parse(response.body) as T;
}

// Convert legacy completions log probabilities to the chat format used for display
const toLogprobTokens = (logprobs: CompletionLogprobs): LogprobToken[] =>
  logprobs.tokens.map((token, index) => ({
    token,
    logprob: logprobs.token_logprobs[index],
    top_logprobs: Object.entries(logprobs.top_logprobs?.[index] ?? {})
      .map(([altToken, logprob]) => ({ token: altToken, logprob }))
      .sort((a, b) => b.logprob - a.logprob),
  }));

// Display log probabilities in the terminal
function logLogprobs(logprobsData: LogprobToken[], idPrefix: string) {
  const store = useStore.getState();
  store.addTerminalMessage('info', `${idPrefix}=== Log Probabilities (${logprobsData.length} tokens) ===`);

  logprobsData.forEach((tokenData, index) => {
    const tokenDisplay = tokenData.token.replace(/\n/g, '\\n').replace(/\t/g, '\\t');
    const prob = Math.exp(tokenData.logprob) * 100;
    store.addTerminalMessage('info', `  Token ${index + 1}: "${tokenDisplay}" (logprob: ${tokenData.logprob.toFixed(4)}, prob: ${prob.toFixed(2)}%)`);

    // Display top alternative tokens if available
    if (tokenData.top_logprobs && tokenData.top_logprobs.length > 0) {
      store.addTerminalMessage('info', `    Top alternatives:`);
      tokenData.top_logprobs.slice(0, 5).forEach((alt, altIndex) => {
        const altTokenDisplay = alt.token.replace(/\n/g, '\\n').replace(/\t/g, '\\t');
        const altProb = Math.exp(alt.logprob) * 100;
        store.addTerminalMessage('info', `      ${altIndex + 1}. "${altTokenDisplay}" (logprob: ${alt.logprob.toFixed(4)}, prob: ${altProb.toFixed(2)}%)`);
      });
    }
  });
  store.addTerminalMessage('info', `${idPrefix}=== End Log Probabilities ===`);
}

// Exponential backoff retry logic
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  baseDelay = 1000
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        useStore.getState().addTerminalMessage('info', `Retry attempt ${attempt}/${maxRetries} - sending request...`);
      }
      return await fn();
    } catch (error) {
      lastError = error as Error;

      if (error instanceof NonRetryableError) {
        throw error;
      }

      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        const retryMsg = `Request bounced (${lastError?.message}). Retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`;
        console.log(retryMsg);
        logToTerminal(retryMsg);
        useStore.getState().addTerminalMessage('debug', `Exponential backoff: waiting ${delay}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  // Log final failure
  const errorMsg = `API call failed after ${maxRetries + 1} attempts: ${lastError?.message}`;
  logToTerminal(errorMsg);
  throw lastError;
}

// Call base/pretrain model for text continuation
export async function callContinuationModel(
  apiKey: string,
  text: string,
  settings: ModelSettings & TinkerModelSettings & { useCustomEndpoint?: boolean; customBaseUrl?: string; customApiKey?: string; customEndpointFormat?: 'openai' | 'raw'; enableLogprobs?: boolean; topLogprobs?: number },
  assistantMode?: boolean
): Promise<string> {
  const requestId = `req_${Date.now()}_${Math.random().toString(36).substring(7)}`;
  const store = useStore.getState();
  const verbose = store.terminalVerbose;
  const idPrefix = verbose ? `[${requestId}] ` : '';

  if (settings.useTinker) {
    return callTinkerContinuation(text, settings, requestId);
  }

  // Determine which API URL and key to use
  let apiUrl: string;
  let apiSource: string;
  let effectiveApiKey: string;

  if (settings.useCustomEndpoint) {
    if (!settings.customBaseUrl) {
      const errorMsg = 'Custom endpoint is enabled but no custom base URL is configured';
      logToTerminal(errorMsg);
      throw new Error(errorMsg);
    }
    apiUrl = settings.customBaseUrl;
    apiSource = 'Custom Endpoint';
    effectiveApiKey = settings.customApiKey ?? ''; // Use custom API key, or empty string if not set
  } else {
    apiUrl = API_URL;
    apiSource = 'OpenRouter';
    effectiveApiKey = apiKey;
  }

  store.addTerminalMessage('info', `${idPrefix}Calling continuation model via ${apiSource}: ${settings.modelName} (${assistantMode ? 'assistant mode' : 'normal mode'})`);
  store.addTerminalMessage('debug', `[${requestId}] Input: ${text.length} chars, max_tokens: ${settings.maxTokens}, temp: ${settings.temperature}`);

  return withRetry(async () => {
    const request: OpenRouterRequest = {
      model: settings.modelName,
      temperature: settings.temperature,
      top_p: settings.topP,
      max_tokens: settings.maxTokens,
    };

    // Determine format: use raw prompt mode when assistantMode is enabled OR when custom endpoint with raw format
    const useRawFormat = assistantMode || (settings.useCustomEndpoint && settings.customEndpointFormat === 'raw');

    // Add logprobs parameters if enabled (only for messages format, as raw prompt may not support it)
    if (settings.enableLogprobs && !useRawFormat) {
      request.logprobs = true;
      request.top_logprobs = settings.topLogprobs ?? 5;
      store.addTerminalMessage('debug', `[${requestId}] Logprobs enabled: requesting top ${request.top_logprobs} token probabilities`);
    } else if (settings.enableLogprobs && useRawFormat) {
      store.addTerminalMessage('error', `[${requestId}] Warning: Logprobs requested but using raw prompt format - logprobs may not be supported. Try disabling assistant mode.`);
    }

    if (useRawFormat) {
      request.prompt = text;
      request.transforms = []; // Disable automatic prompt transforms
    } else {
      request.messages = [{ role: 'user', content: text }];
    }

    store.addTerminalMessage('debug', `[${requestId}] Request payload: ${JSON.stringify(request, null, 2)}`);

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${effectiveApiKey}`,
        'HTTP-Referer': 'https://helm.local',
        'X-Title': 'Helm',
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorText = await response.text();
      const errorMsg = `API request failed (${response.status} ${response.statusText}): ${errorText}`;
      logToTerminal(errorMsg);
      throw requestError(response.status, errorMsg);
    }

    const data: OpenRouterResponse = await response.json();

    store.addTerminalMessage('debug', `[${requestId}] Response received: ${JSON.stringify(data, null, 2)}`);

    if (!data.choices || data.choices.length === 0) {
      const errorMsg = `[${requestId}] No completion returned from API. Response: ${JSON.stringify(data)}`;
      logToTerminal(errorMsg);
      throw new Error(errorMsg);
    }

    const result = data.choices[0].message?.content || data.choices[0].text || '';
    store.addTerminalMessage('debug', `[${requestId}] Extracted result length: ${result.length}, has logprobs: ${!!data.choices[0].logprobs}`);

    const verbose = store.terminalVerbose;
    const idPrefix = verbose ? `[${requestId}] ` : '';

    if (result.length === 0) {
      store.addTerminalMessage('error', `${idPrefix}Warning: Continuation model returned 0 characters!${verbose ? ' Choice: ' + JSON.stringify(data.choices[0]) : ''}`);
    } else {
      store.addTerminalMessage('info', `${idPrefix}Continuation model call successful (${result.length} chars returned)`);
    }

    // Display logprobs if they were requested and received
    if (settings.enableLogprobs && data.choices[0].logprobs?.content) {
      logLogprobs(data.choices[0].logprobs.content, idPrefix);
    }

    return result;
  });
}

// Continue raw text with a model on Tinker
async function callTinkerContinuation(
  text: string,
  settings: ModelSettings & TinkerModelSettings & { enableLogprobs?: boolean; topLogprobs?: number },
  requestId: string
): Promise<string> {
  const store = useStore.getState();
  const verbose = store.terminalVerbose;
  const idPrefix = verbose ? `[${requestId}] ` : '';
  const model = settings.tinkerModelName?.trim() || DEFAULT_TINKER_CONTINUATION_MODEL;

  if (!text) {
    const errorMsg = 'Tinker cannot continue an empty text. Write something first.';
    logToTerminal(errorMsg);
    throw new NonRetryableError(errorMsg);
  }

  store.addTerminalMessage('info', `${idPrefix}Calling continuation model via Tinker: ${model}`);
  store.addTerminalMessage('debug', `[${requestId}] Input: ${text.length} chars, max_tokens: ${settings.maxTokens}, temp: ${settings.temperature}`);

  return withRetry(async () => {
    const request = {
      model,
      prompt: text,
      temperature: settings.temperature,
      top_p: settings.topP,
      max_tokens: settings.maxTokens,
      ...(settings.enableLogprobs ? { logprobs: settings.topLogprobs ?? 5 } : {}),
    };

    store.addTerminalMessage('debug', `[${requestId}] Request payload: ${JSON.stringify(request, null, 2)}`);

    const data = await postToTinker<TinkerCompletionResponse>('/completions', request);

    store.addTerminalMessage('debug', `[${requestId}] Response received: ${JSON.stringify(data, null, 2)}`);

    if (!data.choices || data.choices.length === 0) {
      const errorMsg = `[${requestId}] No completion returned from Tinker. Response: ${JSON.stringify(data)}`;
      logToTerminal(errorMsg);
      throw new Error(errorMsg);
    }

    const choice = data.choices[0];
    const result = choice.text || '';
    const usage = data.usage ? ` (${data.usage.prompt_tokens} prompt + ${data.usage.completion_tokens} written tokens)` : '';

    if (result.length === 0) {
      store.addTerminalMessage('error', `${idPrefix}Warning: Continuation model returned 0 characters!${verbose ? ' Choice: ' + JSON.stringify(choice) : ''}`);
    } else {
      store.addTerminalMessage('info', `${idPrefix}Continuation model call successful (${result.length} chars returned)${usage}`);
    }

    if (settings.enableLogprobs && choice.logprobs?.tokens) {
      logLogprobs(toLogprobTokens(choice.logprobs), idPrefix);
    }

    return result;
  });
}

// Call a chat model on Tinker for agentic functions
async function callTinkerAssistant(
  systemPrompt: string,
  userMessage: string,
  settings: ModelSettings & TinkerModelSettings,
  requestId: string
): Promise<string> {
  const store = useStore.getState();
  const verbose = store.terminalVerbose;
  const idPrefix = verbose ? `[${requestId}] ` : '';
  const model = settings.tinkerModelName?.trim() || DEFAULT_TINKER_ASSISTANT_MODEL;

  store.addTerminalMessage('info', `${idPrefix}Calling assistant model via Tinker: ${model}`);
  store.addTerminalMessage('debug', `[${requestId}] System prompt: ${systemPrompt.length} chars, user message: ${userMessage.length} chars, max_tokens: ${settings.maxTokens}`);

  return withRetry(async () => {
    const data = await postToTinker<TinkerChatResponse>('/chat/completions', {
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
      temperature: settings.temperature,
      top_p: settings.topP,
      max_tokens: settings.maxTokens,
    });

    if (!data.choices || data.choices.length === 0) {
      const errorMsg = `[${requestId}] No response returned from Tinker. Response: ${JSON.stringify(data)}`;
      logToTerminal(errorMsg);
      throw new Error(errorMsg);
    }

    const choice = data.choices[0];
    const result = choice.message?.content || '';

    if (result.length === 0 && choice.message?.reasoning_content && choice.finish_reason === 'length') {
      store.addTerminalMessage('error', `${idPrefix}Warning: Assistant model used all ${settings.maxTokens} max tokens reasoning and gave no answer. Raise Max Tokens in the Assistant settings.`);
    } else if (result.length === 0) {
      store.addTerminalMessage('error', `${idPrefix}Warning: Assistant model returned 0 characters!${verbose ? ' Choice: ' + JSON.stringify(choice) : ''}`);
    } else {
      store.addTerminalMessage('info', `${idPrefix}Assistant model call successful (${result.length} chars returned)`);
    }
    return result;
  });
}

// Call assistant model for agentic functions
export async function callAssistantModel(
  apiKey: string,
  systemPrompt: string,
  userMessage: string,
  settings: ModelSettings & TinkerModelSettings & { useFinetuned?: boolean; useCustomEndpoint?: boolean; customBaseUrl?: string; customApiKey?: string; customEndpointFormat?: 'openai' | 'raw' },
  openaiApiKey?: string
): Promise<string> {
  const requestId = `req_${Date.now()}_${Math.random().toString(36).substring(7)}`;

  if (settings.useTinker && !(settings.useFinetuned && openaiApiKey)) {
    return callTinkerAssistant(systemPrompt, userMessage, settings, requestId);
  }

  // Determine which API to use and which API key
  let modelSource: string;
  let effectiveApiKey: string;

  if (settings.useFinetuned && openaiApiKey) {
    modelSource = 'OpenAI';
    effectiveApiKey = openaiApiKey;
  } else if (settings.useCustomEndpoint) {
    modelSource = 'Custom Endpoint';
    effectiveApiKey = settings.customApiKey ?? ''; // Use custom API key, or empty string if not set
  } else {
    modelSource = 'OpenRouter';
    effectiveApiKey = apiKey;
  }

  const store = useStore.getState();
  const verbose = store.terminalVerbose;
  const idPrefix = verbose ? `[${requestId}] ` : '';

  store.addTerminalMessage('info', `${idPrefix}Calling assistant model via ${modelSource}: ${settings.modelName}`);
  store.addTerminalMessage('debug', `[${requestId}] System prompt: ${systemPrompt.length} chars, user message: ${userMessage.length} chars, max_tokens: ${settings.maxTokens}`);

  // If using fine-tuned model, call OpenAI API directly
  if (settings.useFinetuned && openaiApiKey) {
    return withRetry(async () => {
      try {
        // withRetry does the retrying; the SDK's own 2 retries would multiply it
        const client = new OpenAI({ apiKey: openaiApiKey, dangerouslyAllowBrowser: true, maxRetries: 0 });

        const response = await client.chat.completions.create({
          model: settings.modelName,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage },
          ],
          temperature: settings.temperature,
          top_p: settings.topP,
          max_tokens: settings.maxTokens,
        });

        if (!response.choices || response.choices.length === 0) {
          const errorMsg = `[${requestId}] No response returned from OpenAI API`;
          logToTerminal(errorMsg);
          throw new Error(errorMsg);
        }

        const result = response.choices[0].message?.content || '';
        const store = useStore.getState();
        const verbose = store.terminalVerbose;
        const idPrefix = verbose ? `[${requestId}] ` : '';

        if (result.length === 0) {
          store.addTerminalMessage('error', `${idPrefix}Warning: OpenAI assistant returned 0 characters!`);
        } else {
          store.addTerminalMessage('info', `${idPrefix}OpenAI assistant call successful (${result.length} chars returned)`);
        }
        return result;
      } catch (error) {
        const errorMsg = `OpenAI API error: ${error instanceof Error ? error.message : String(error)}`;
        logToTerminal(errorMsg);
        if (error instanceof OpenAI.APIError && error.status !== undefined && !isRetryableStatus(error.status)) {
          throw new NonRetryableError(errorMsg);
        }
        throw error;
      }
    });
  }

  // Otherwise use OpenRouter or custom endpoint
  return withRetry(async () => {
    // Determine which API URL to use
    let apiUrl: string;

    if (settings.useCustomEndpoint) {
      if (!settings.customBaseUrl) {
        const errorMsg = 'Custom endpoint is enabled but no custom base URL is configured';
        logToTerminal(errorMsg);
        throw new NonRetryableError(errorMsg);
      }
      apiUrl = settings.customBaseUrl;
    } else {
      apiUrl = API_URL;
    }

    const request: OpenRouterRequest = {
      model: settings.modelName,
      temperature: settings.temperature,
      top_p: settings.topP,
      max_tokens: settings.maxTokens,
    };

    // Use raw prompt format if custom endpoint with raw format is selected
    if (settings.useCustomEndpoint && settings.customEndpointFormat === 'raw') {
      // Combine system prompt and user message into a single raw prompt
      request.prompt = `${systemPrompt}\n\n${userMessage}`;
      request.transforms = []; // Disable automatic prompt transforms
    } else {
      // Use OpenAI-compatible messages format
      request.messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ];
    }

    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${effectiveApiKey}`,
        'HTTP-Referer': 'https://helm.local',
        'X-Title': 'Helm',
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorText = await response.text();
      const errorMsg = `API request failed (${response.status} ${response.statusText}): ${errorText}`;
      logToTerminal(errorMsg);
      throw requestError(response.status, errorMsg);
    }

    const data: OpenRouterResponse = await response.json();

    if (!data.choices || data.choices.length === 0) {
      const errorMsg = `[${requestId}] No response returned from API. Response: ${JSON.stringify(data)}`;
      logToTerminal(errorMsg);
      throw new Error(errorMsg);
    }

    const result = data.choices[0].message?.content || data.choices[0].text || '';
    const store = useStore.getState();
    const verbose = store.terminalVerbose;
    const idPrefix = verbose ? `[${requestId}] ` : '';

    if (result.length === 0) {
      store.addTerminalMessage('error', `${idPrefix}Warning: Assistant model returned 0 characters!${verbose ? ' Choice: ' + JSON.stringify(data.choices[0]) : ''}`);
    } else {
      store.addTerminalMessage('info', `${idPrefix}Assistant model call successful (${result.length} chars returned)`);
    }
    return result;
  });
}
