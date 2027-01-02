function num(name, fallback, min, max) {
  const raw = process.env[name];
  const n = raw == null || raw === '' ? fallback : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function getConfig() {
  const modelBaseUrl = process.env.MODEL_BASE_URL || process.env.OPENAI_BASE_URL || '';
  const modelApiKey = process.env.MODEL_API_KEY || process.env.OPENAI_API_KEY || '';
  const modelName = process.env.MODEL_NAME || 'gpt-oss-120b';

  if (Boolean(modelBaseUrl) !== Boolean(modelApiKey)) {
    throw new Error('Model configuration requires both MODEL_BASE_URL and MODEL_API_KEY.');
  }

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
    visionProvider: process.env.ENABLE_REMOTE_VISION === '1' && process.env.GROQ_API_KEY ? {
      name: 'groq-vision',
      baseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
      apiKey: process.env.GROQ_API_KEY,
      model: process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
    } : null,
    officialMode: false,
    providers: modelBaseUrl && modelApiKey ? [{
      name: 'groq',
      baseUrl: modelBaseUrl,
      apiKey: modelApiKey,
      model: modelName,
    }] : [],
  };
}
