import { fetch as undiciFetch, Agent, EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { log } from '../utils/log.js';
import { parseStream } from './stream.js';
import { validateToolCalls } from './tool-calls.js';

let proxyConfigured = false;
const HTTP_IDLE_TIMEOUT_MS = 29 * 60 * 1000;

export function resolveProxyOptions(env = process.env) {
  const allProxy = env.ALL_PROXY || env.all_proxy;
  const httpProxy = env.http_proxy || env.HTTP_PROXY || allProxy;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY || allProxy;

  return {
    httpProxy,
    httpsProxy,
    hasProxy: Boolean(httpProxy || httpsProxy),
  };
}

function configureProxy() {
  if (proxyConfigured) return;

  const dispatcherOptions = {
    headersTimeout: HTTP_IDLE_TIMEOUT_MS,
    bodyTimeout: HTTP_IDLE_TIMEOUT_MS,
  };

  const { httpProxy, httpsProxy, hasProxy } = resolveProxyOptions();

  // Fail closed: never send model requests using an unconfigured dispatcher.
  setGlobalDispatcher(
    hasProxy
      ? new EnvHttpProxyAgent({
          ...dispatcherOptions,
          httpProxy,
          httpsProxy,
        })
      : new Agent(dispatcherOptions)
  );

  proxyConfigured = true;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('Task cancelled'));
    const timer = setTimeout(done, ms);
    function done() { cleanup(); resolve(); }
    function aborted() { cleanup(); reject(signal.reason || new Error('Task cancelled')); }
    function cleanup() { clearTimeout(timer); signal?.removeEventListener('abort', aborted); }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const RETRY_WAITS_MS = [5000, 15000, 30000, 60000];

class ModelHttpError extends Error {
  constructor(message, status, retryAfterMs = 0) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const asSeconds = Number(value);
  if (Number.isFinite(asSeconds)) return Math.max(0, asSeconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}


function trimOldToolOutputs(messages) {
  let changed = false;
  for (let i = 1; i < messages.length - 2; i++) {
    const message = messages[i];
    if (message?.role !== 'tool' || typeof message.content !== 'string' || message.content.length <= 2500) continue;
    message.content = `${message.content.slice(0, 1100)}\n\n[Older tool output trimmed to recover model context.]`;
    changed = true;
  }
  return changed;
}

function isContextWindowError(error) {
  return /context[_ -]?length|maximum context|too many tokens|input is too long|prompt is too long/i.test(error.message || '');
}

function safeErrorMessage(error) {
  return String(error?.message || 'Unknown model error')
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/(api[_-]?key|token|authorization)(\s*[=:]\s*)[^\s,;]+/gi, '$1$2[REDACTED]')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .slice(0, 600);
}

export class ModelClient {
  constructor(config) {
    this.config = config;
    configureProxy();
    this.providers = config.providers || [];
    this.providerCooldowns = new Map();
  }

  get configured() { return this.providers.length > 0; }
  get providerNames() { return this.providers.map((item) => item.name); }

  async #oneCall(provider, messages, tools, extra = {}, externalSignal = undefined, requestTimeoutMs = undefined) {
    const base = provider.baseUrl.replace(/\/+$/, '');
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${provider.apiKey}`,
      ...(provider.headers || {}),
    };
    const body = {
      model: provider.model,
      messages,
      ...(tools?.length ? { tools, tool_choice: 'auto', parallel_tool_calls: false } : {}),
      max_tokens: this.config.modelMaxTokens,
      stream: true,
      stream_options: { include_usage: true },
      ...extra,
    };
    const controller = new AbortController();
    const configuredTimeout = Number(this.config.modelTimeoutMs);
    const maximumTimeoutMs =
      Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : 1740000;
    const requestedTimeout = Number(requestTimeoutMs);
    const timeoutMs = Math.max(
      1,
      Math.min(
        maximumTimeoutMs,
        Number.isFinite(requestedTimeout) && requestedTimeout > 0
          ? requestedTimeout
          : maximumTimeoutMs
      )
    );
    const timeout = setTimeout(() => controller.abort(new Error('Model request timed out')), timeoutMs);
    const abortFromExternal = () => controller.abort(externalSignal.reason || new Error('Task cancelled'));
    if (externalSignal?.aborted) abortFromExternal();
    else externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
    try {
      const response = await undiciFetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
      });
      if (!response.ok) {
        const text = (await response.text()).slice(0, 4000);
        throw new ModelHttpError(`Provider ${provider.name} returned HTTP ${response.status}: ${text}`, response.status, parseRetryAfter(response.headers.get('retry-after')));
      }
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('text/event-stream')) return await parseStream(response);
      const json = await response.json();
      const choice = json.choices?.[0];
      if (choice?.message && Object.hasOwn(choice.message, 'tool_calls')) {
        validateToolCalls(choice.message.tool_calls);
      }
      if (!choice?.message || (!choice.finish_reason && !choice.message.tool_calls?.length && !String(choice.message.content || '').trim())) {
        throw new Error('OpenAI-compatible response is incomplete or missing choices[0].message');
      }
      if (choice.finish_reason === 'length') throw new Error('Model response hit the output token limit; partial output was discarded');
      return { message: choice.message, usage: json.usage || {}, finishReason: choice.finish_reason };
    } finally {
      clearTimeout(timeout);
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
  }

  async chat(messages, tools, extra = {}, externalSignal = undefined) {
    if (!this.configured) {
      throw new Error('No model provider configured. For local use set OPENROUTER_API_KEY or GROQ_API_KEY; the official evaluator injects MODEL_BASE_URL and MODEL_API_KEY.');
    }
    const { requestTimeoutMs, ...requestExtra } = extra || {};
    const requestedBudget = Number(requestTimeoutMs);
    const configuredBudget = Number(this.config.modelTimeoutMs);
    const effectiveConfiguredBudget =
      Number.isFinite(configuredBudget) && configuredBudget > 0
        ? configuredBudget
        : 1740000;
    const effectiveRequestedBudget =
      Number.isFinite(requestedBudget) && requestedBudget > 0
        ? requestedBudget
        : effectiveConfiguredBudget;
    const timeoutBudgetMs = Math.max(
      1,
      Math.min(effectiveConfiguredBudget, effectiveRequestedBudget)
    );
    const deadline = Date.now() + timeoutBudgetMs;

    let lastError;
    let contextTrimAttempted = false;

    const maxCycles = Math.max(1, Number(this.config.modelProviderCycles) || 1);
    const cycleWaitMs = Math.max(0, Number(this.config.modelProviderCycleWaitMs) || 0);
    const retryWaits = Array.isArray(this.config.modelRetryWaitsMs)
      && this.config.modelRetryWaitsMs.length
      ? this.config.modelRetryWaitsMs.map((value) =>
          Math.max(0, Number(value) || 0))
      : RETRY_WAITS_MS;

    for (let cycle = 0; cycle < maxCycles; cycle++) {
      for (let providerIndex = 0; providerIndex < this.providers.length; providerIndex++) {
        const provider = this.providers[providerIndex];
        const cooldownUntil = this.providerCooldowns.get(provider.name) || 0;

        if (cooldownUntil > Date.now()) {
          log.warn('Skipping model provider during rate-limit cooldown', {
            provider: provider.name,
            cooldown_remaining_ms: cooldownUntil - Date.now(),
          });
          continue;
        }

        for (let attempt = 0; attempt < retryWaits.length; attempt++) {
          const remainingMs = deadline - Date.now();

          if (remainingMs < 1000) {
            lastError ||= new Error('Model request deadline exhausted before another attempt');
            break;
          }

          try {
            const result = await this.#oneCall(
              provider,
              messages,
              tools,
              requestExtra,
              externalSignal,
              remainingMs
            );
            result.provider = provider.name;
            result.model = provider.model;
            return result;
          } catch (error) {
            lastError = error;
            if (externalSignal?.aborted) throw error;

            if (error instanceof ModelHttpError && error.status === 429) {
              const cooldownMs = error.retryAfterMs || retryWaits[attempt] || 5000;
              this.providerCooldowns.set(provider.name, Date.now() + cooldownMs);
              log.warn('Model provider rate-limited; switching provider and applying cooldown', {
                provider: provider.name,
                cooldown_ms: cooldownMs,
              });
              break;
            }

            if (!contextTrimAttempted && isContextWindowError(error) && trimOldToolOutputs(messages)) {
              contextTrimAttempted = true;
              log.warn('Model context limit reached; trimmed older tool outputs and will retry', {
                provider: provider.name,
              });
              attempt = -1;
              continue;
            }

            const retryable = error instanceof ModelHttpError
              ? RETRYABLE_STATUS.has(error.status)
              : !/401|403|invalid_request|unsupported.*tool/i.test(error.message);

            if (!retryable) break;

            if (attempt < retryWaits.length - 1) {
              const wait = Math.min(120000, error.retryAfterMs || retryWaits[attempt]);
              const timeRemaining = deadline - Date.now();

              if (timeRemaining <= wait + 1000) {
                log.warn('Skipping model retry because its delay exceeds the remaining task budget', {
                  provider: provider.name,
                  remaining_ms: Math.max(0, timeRemaining),
                  wait_ms: wait,
                });
                break;
              }

              log.warn('Retrying transient model failure; partial output discarded', {
                provider: provider.name,
                attempt: attempt + 1,
                wait_ms: wait,
                error_type: error?.name || 'Error',
                error_message: safeErrorMessage(error),
                http_status: Number.isInteger(error?.status) ? error.status : undefined,
                error_code: typeof error?.code === 'string' ? error.code.slice(0, 80) : undefined,
              });

              await sleep(wait, externalSignal);
            }
          }
        }

        if (deadline - Date.now() < 1000) break;

        if (providerIndex + 1 < this.providers.length) {
          log.warn('Model provider exhausted; trying configured fallback', {
            provider: provider.name,
            next_provider: this.providers[providerIndex + 1].name,
            cycle: cycle + 1,
          });
        }
      }

      if (deadline - Date.now() < 1000 || cycle + 1 >= maxCycles) break;

      if (cycleWaitMs > 0) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= cycleWaitMs + 1000) break;

        log.warn('Model provider cycle exhausted; restarting provider chain', {
          next_provider: this.providers[0]?.name,
          next_cycle: cycle + 2,
          wait_ms: cycleWaitMs,
        });

        await sleep(cycleWaitMs, externalSignal);
      }
    }

    throw lastError || new Error('All configured model providers failed');
  }
}
