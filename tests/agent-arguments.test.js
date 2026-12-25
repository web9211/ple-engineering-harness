import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArguments } from '../src/agent/loop.js';

test('agent tool arguments accept JSON objects and omitted arguments', () => {
  assert.deepEqual(parseArguments('{"path":"README.md"}'), { path: 'README.md' });
  assert.deepEqual(parseArguments({ path: 'README.md' }), { path: 'README.md' });
  assert.deepEqual(parseArguments('{}'), {});
  assert.deepEqual(parseArguments(undefined), {});
});

test('agent tool arguments reject arrays, primitives, and null', () => {
  for (const raw of ['[]', '"text"', '42', 'null', [], 42, null]) {
    assert.throws(() => parseArguments(raw), /must be a JSON object/);
  }
});

test('agent tool arguments reject malformed JSON', () => {
  assert.throws(() => parseArguments('{bad'), /not valid JSON/);
});
