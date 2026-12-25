import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStream } from '../src/models/stream.js';

function eventStream(events) {
  const payload = events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
  return new Response(payload, { headers: { 'content-type': 'text/event-stream' } });
}

test('accepts a stream with finish_reason even without a DONE marker', async () => {
  const response = eventStream([
    { choices: [{ delta: { content: 'Verified output.' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]);
  const parsed = await parseStream(response);
  assert.equal(parsed.message.content, 'Verified output.');
  assert.equal(parsed.finishReason, 'stop');
});

test('accepts a DONE-terminated stream with content', async () => {
  const response = eventStream([
    { choices: [{ delta: { content: 'Completed.' }, finish_reason: null }] },
    '[DONE]',
  ]);
  const parsed = await parseStream(response);
  assert.equal(parsed.message.content, 'Completed.');
});

test('rejects a stream that closes with partial content and no finish marker', async () => {
  const response = eventStream([{ choices: [{ delta: { content: 'partial' }, finish_reason: null }] }]);
  await assert.rejects(() => parseStream(response), /without a finish_reason or \[DONE\]/);
});

test('rejects output truncated by the model token limit', async () => {
  const response = eventStream([{ choices: [{ delta: { content: 'partial' }, finish_reason: 'length' }] }]);
  await assert.rejects(() => parseStream(response), /output token limit/);
});

test('reconstructs streamed function tool calls', async () => {
  const response = eventStream([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }, finish_reason: null }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"report.xlsx"}' } }] }, finish_reason: 'tool_calls' }] },
  ]);
  const parsed = await parseStream(response);
  assert.equal(parsed.message.tool_calls[0].function.name, 'read_file');
  assert.equal(parsed.message.tool_calls[0].function.arguments, '{"path":"report.xlsx"}');
});

test('cancels an unfinished response body after receiving DONE', async () => {
  let cancelled = false;

  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"Finished."},"finish_reason":null}]}\n\n' +
          'data: [DONE]\n\n'
        )
      );
    },
    cancel() {
      cancelled = true;
    },
  });

  const response = new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  });

  const parsed = await parseStream(response);

  assert.equal(parsed.message.content, 'Finished.');
  assert.equal(cancelled, true);
});

test('cancels an unfinished response body after a parsing error', async () => {
  let cancelled = false;

  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {invalid-json}\n\n'));
    },
    cancel() {
      cancelled = true;
    },
  });

  const response = new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  });

  await assert.rejects(
    () => parseStream(response),
    /malformed SSE JSON/
  );

  assert.equal(cancelled, true);
});

test('does not cancel a naturally completed response body', async () => {
  let cancelled = false;

  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"Complete."},"finish_reason":"stop"}]}\n\n'
        )
      );
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });

  const response = new Response(body, {
    headers: { 'content-type': 'text/event-stream' },
  });

  const parsed = await parseStream(response);

  assert.equal(parsed.message.content, 'Complete.');
  assert.equal(cancelled, false);
});

test('rejects a streamed tool call with an invalid index', async () => {
  const response = eventStream([
    { choices: [{ delta: { tool_calls: [{ index: -1, id: 'call_1', function: { name: 'read_file', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
  ]);
  await assert.rejects(() => parseStream(response), /invalid tool-call index/);
});

test('rejects duplicate streamed tool-call IDs', async () => {
  const response = eventStream([
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'duplicate', function: { name: 'read_file', arguments: '{}' } },
      { index: 1, id: 'duplicate', function: { name: 'read_file', arguments: '{}' } },
    ] }, finish_reason: 'tool_calls' }] },
  ]);
  await assert.rejects(() => parseStream(response), /duplicate tool-call IDs/);
});

test('rejects a non-array streamed tool_calls field', async () => {
  const response = eventStream([
    { choices: [{ delta: { tool_calls: { index: 0 } }, finish_reason: 'tool_calls' }] },
  ]);
  await assert.rejects(() => parseStream(response), /malformed tool_calls/);
});

test('rejects a streamed tool call with missing arguments', async () => {
  const response = eventStream([
    { choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call_missing_args', type: 'function', function: { name: 'read_file' } },
    ] }, finish_reason: 'tool_calls' }] },
  ]);
  await assert.rejects(() => parseStream(response), /malformed function tool call/);
});
