const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const configured = process.env.LOG_LEVEL || 'info';
const threshold = LEVELS[configured] ?? LEVELS.info;

function emit(level, message, meta = {}) {
  if ((LEVELS[level] ?? 2) > threshold) return;
  const record = { ts: new Date().toISOString(), level, message, ...meta };
  // Never log secrets or request authorization headers.
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

export const log = {
  error: (message, meta) => emit('error', message, meta),
  warn: (message, meta) => emit('warn', message, meta),
  info: (message, meta) => emit('info', message, meta),
  debug: (message, meta) => emit('debug', message, meta),
};
