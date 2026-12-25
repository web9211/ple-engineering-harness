export function validateToolCalls(calls) {
  if (!Array.isArray(calls)) {
    throw new Error('invalid_request: model tool_calls must be an array');
  }

  const ids = new Set();
  for (const call of calls) {
    if (!call || typeof call !== 'object' || Array.isArray(call)
        || !call.id || typeof call.id !== 'string'
        || call.type !== 'function'
        || !call.function || typeof call.function !== 'object' || Array.isArray(call.function)
        || typeof call.function.name !== 'string' || !call.function.name.trim()
        || typeof call.function.arguments !== 'string' || !call.function.arguments.trim()) {
      throw new Error('invalid_request: model returned a malformed function tool call');
    }
    if (ids.has(call.id)) {
      throw new Error('invalid_request: model returned duplicate tool-call IDs');
    }
    ids.add(call.id);
  }
  return calls;
}
