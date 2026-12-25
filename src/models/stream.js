import { validateToolCalls } from './tool-calls.js';

function appendToolDelta(map, delta) {
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
    throw new Error('Model stream returned a malformed tool-call delta');
  }
  const index = delta.index;
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new Error('Model stream returned an invalid tool-call index');
  }
  if (delta.type !== undefined && delta.type !== 'function') {
    throw new Error('Model stream returned an unsupported tool-call type');
  }
  if (delta.id !== undefined && typeof delta.id !== 'string') {
    throw new Error('Model stream returned an invalid tool-call ID');
  }
  if (delta.function !== undefined &&
      (!delta.function || typeof delta.function !== 'object' || Array.isArray(delta.function))) {
    throw new Error('Model stream returned a malformed function delta');
  }
  if (delta.function?.name !== undefined && typeof delta.function.name !== 'string') {
    throw new Error('Model stream returned an invalid function name');
  }
  if (delta.function?.arguments !== undefined && typeof delta.function.arguments !== 'string') {
    throw new Error('Model stream returned invalid function arguments');
  }

  const existing = map.get(index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
  if (delta.id) existing.id += delta.id;
  if (delta.type) existing.type = delta.type;
  if (delta.function?.name) existing.function.name += delta.function.name;
  if (delta.function?.arguments) existing.function.arguments += delta.function.arguments;
  map.set(index, existing);
}

function processSseFrame(frame, state) {
  const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
  if (!data) return;
  if (data === '[DONE]') { state.doneSeen = true; return; }
  let event;
  try { event = JSON.parse(data); }
  catch { throw new Error('Model stream contained malformed SSE JSON'); }
  if (event.error) throw new Error(`Model stream error: ${event.error.message || 'unknown provider error'}`);
  if (event.usage) state.usage = event.usage;
  const choice = event.choices?.[0];
  if (!choice) return;
  const delta = choice.delta || {};
  if (typeof delta.content === 'string') state.content += delta.content;
  if (typeof delta.reasoning_content === 'string') state.reasoning += delta.reasoning_content;
  if (Object.hasOwn(delta, 'tool_calls')) {
    if (!Array.isArray(delta.tool_calls)) throw new Error('Model stream returned malformed tool_calls');
    for (const call of delta.tool_calls) appendToolDelta(state.toolCalls, call);
  }
  if (choice.finish_reason) state.finishReason = choice.finish_reason;
}

export async function parseStream(response) {
  if (!response.body?.getReader) throw new Error('Model returned an unreadable streaming response body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state = { content: '', reasoning: '', finishReason: null, usage: {}, toolCalls: new Map(), doneSeen: false };
  let carry = '';
  let streamCompleted = false;

  try {
    while (true) {
      const { value, done } = await reader.read();

      if (done) {
        streamCompleted = true;
        break;
      }

      carry += decoder.decode(value, { stream: true });
      const frames = carry.split(/\r?\n\r?\n/);
      carry = frames.pop() || '';

      for (const frame of frames) processSseFrame(frame, state);
      if (state.doneSeen) break;
    }

    if (streamCompleted) {
      carry += decoder.decode();
      if (carry.trim()) processSseFrame(carry, state);
    }
  } finally {
    if (!streamCompleted) {
      try {
        await reader.cancel('Model stream processing finished before the response body closed');
      } catch {
        // Preserve the original parsing or provider error.
      }
    }

    try {
      reader.releaseLock();
    } catch {
      // Stream may already be closed.
    }
  }

  if (!state.finishReason && !state.doneSeen) {
    throw new Error('Model stream ended without a finish_reason or [DONE]; partial output was discarded');
  }
  if (state.finishReason === 'length') {
    throw new Error('Model stream ended because the output token limit was reached; partial output was discarded');
  }
  if (state.finishReason === 'content_filter') {
    throw new Error('Model stream was stopped by the provider content filter');
  }
  if (state.content.length === 0 && state.toolCalls.size === 0) {
    throw new Error('Model stream completed without content or tool calls');
  }

  const calls = validateToolCalls(
    [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item)
  );
  return {
    message: {
      role: 'assistant', content: state.content,
      ...(state.reasoning ? { reasoning_content: state.reasoning } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
    },
    usage: state.usage,
    finishReason: state.finishReason,
  };
}
