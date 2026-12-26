import test from 'node:test';
import assert from 'node:assert/strict';
import { toolResultMessage } from '../src/agent/tools.js';

test('tool results remain valid JSON under the context limit', () => {
  const message = toolResultMessage('call-1', { ok: true, value: 'done' });
  assert.deepEqual(JSON.parse(message.content), { ok: true, value: 'done' });
});

test('oversized tool results become valid JSON with a bounded preview', () => {
  const message = toolResultMessage('call-2', { value: 'x'.repeat(40000) });
  const parsed = JSON.parse(message.content);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.incomplete, true);
  assert.match(parsed.error, /must not be treated as a verified result/);
  assert.ok(parsed.preview.length <= 28000);
  assert.ok(message.content.length <= 30000);
});

test('unserializable tool results produce a valid fallback message', () => {
  const circular = {};
  circular.self = circular;
  const message = toolResultMessage('call-3', circular);
  assert.deepEqual(JSON.parse(message.content), {
    ok: false,
    error: 'Tool result could not be serialized.',
  });
});
