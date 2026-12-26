import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../src/agent/tools.js';

function createContext(content, truncated = false) {
  return {
    session: {
      workdir: '/workspace',
      async readFile() {
        const buffer = Buffer.from(content);
        return { buffer, size: buffer.length, truncated };
      },
    },
  };
}

test('read_file marks content clipped by its 25000-character preview', async () => {
  const source = 'x'.repeat(25010);
  const result = await executeTool(
    'read_file',
    { path: 'large.txt' },
    createContext(source),
  );

  assert.equal(result.truncated, true);
  assert.equal(result.content.length, 25000);
  assert.equal(result.content_chars, 25010);
  assert.equal(result.returned_chars, 25000);
});

test('read_file keeps complete short text files marked as not truncated', async () => {
  const source = 'Complete file content.';
  const result = await executeTool(
    'read_file',
    { path: 'small.txt' },
    createContext(source),
  );

  assert.equal(result.truncated, false);
  assert.equal(result.content, source);
  assert.equal(result.content_chars, source.length);
  assert.equal(result.returned_chars, source.length);
});

test('read_file preserves the underlying file-read truncation flag', async () => {
  const result = await executeTool(
    'read_file',
    { path: 'partial.txt' },
    createContext('Partial content.', true),
  );

  assert.equal(result.truncated, true);
});
