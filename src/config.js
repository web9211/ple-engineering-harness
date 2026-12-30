function num(name, fallback, min, max) {
  const raw = process.env[name];
  const n = raw == null || raw === '' ? fallback : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function getConfig() {
  const officialBase = process.env.MODEL_BASE_URL || process.env.OPENAI_BASE_URL || '';
  const officialKey = process.env.MODEL_API_KEY || process.env.OPENAI_API_KEY || '';
  const officialRequested = Boolean(officialBase || officialKey);
  const providerFallbackEnabled =
    process.env.ENABLE_PROVIDER_FALLBACK === '1' &&
    Boolean(process.env.OPENROUTER_API_KEY) &&
    Boolean(process.env.GROQ_API_KEY);
  const officialMode = officialRequested && !providerFallbackEnabled;
  return {
    port: num('PORT', 8765, 1, 65535),
    maxAgentTurns: num('MAX_AGENT_TURNS', 48, 4, 120),
    maxExitPasses: 5,
    maxContextChars: num('MAX_CONTEXT_CHARS', 110000, 10000, 250000),
    maxFileContextChars: num('MAX_FILE_CONTEXT_CHARS', 12000, 1000, 50000),
    modelMaxTokens: num('MODEL_MAX_TOKENS', 32000, 1024, 64000),
    modelTimeoutMs: num('MODEL_TIMEOUT_MS', 1740000, 30000, 1800000),
    enableOcr: process.env.ENABLE_OCR === '1',
    visionTimeoutMs: num('VISION_TIMEOUT_MS', 120000, 15000, 180000),
    visionProvider: !officialMode && process.env.GROQ_API_KEY ? {
      name: 'groq-vision',
      baseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
      apiKey: process.env.GROQ_API_KEY,
      model: process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
    } : null,
    officialMode,
    providerFallbackEnabled,
    modelProviderCycles: providerFallbackEnabled
      ? num('MODEL_PROVIDER_CYCLES', 2, 1, 5)
      : 1,
    modelProviderCycleWaitMs: num('MODEL_PROVIDER_CYCLE_WAIT_MS', 10000, 0, 60000),
    providers: officialMode && officialBase && officialKey
      ? [{
          name: 'official-evaluator-model',
          baseUrl: officialBase,
          apiKey: officialKey,
          model: process.env.MODEL_NAME || 'gpt-oss-120b',
        }]
      : officialMode ? [] : [
          ...(process.env.OPENROUTER_API_KEY ? [{
            name: 'openrouter',
            baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
            apiKey: process.env.OPENROUTER_API_KEY,
            model: process.env.OPENROUTER_MODEL || 'openai/gpt-oss-120b:free',
            headers: {
              ...(process.env.OPENROUTER_SITE_URL ? { 'HTTP-Referer': process.env.OPENROUTER_SITE_URL } : {}),
              ...(process.env.OPENROUTER_APP_NAME ? { 'X-Title': process.env.OPENROUTER_APP_NAME } : {}),
            },
          }] : []),
          ...(process.env.GROQ_API_KEY ? [{
            name: 'groq',
            baseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
            apiKey: process.env.GROQ_API_KEY,
            model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
          }] : []),
          ...(!process.env.OPENROUTER_API_KEY && !process.env.GROQ_API_KEY && officialBase && officialKey ? [{
            name: 'compatible-local', baseUrl: officialBase, apiKey: officialKey,
            model: process.env.MODEL_NAME || 'gpt-oss-120b',
          }] : []),
        ],
  };
}
