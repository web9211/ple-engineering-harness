import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { AgentLoop } from '../src/agent/loop.js';

const outputPath = 'output/solution.py';
const originalContent = '# stub';
const newContent = '# Generated solution\nprint("PLE integration test")\n';
const mtime = '2026-12-30 00:00:00.000000000 +0000';

function hash(content) {
  return createHash('sha256').update(content).digest('hex');
}

function snapshotOutput(files) {
  const records = [...files.entries()].map(([path, content]) => {
    const buffer = Buffer.from(content);
    return [
      hash(buffer),
      buffer.length,
      mtime,
      'file',
      Buffer.from(path).toString('base64'),
    ].join('\t') + '\0';
  }).join('');

  return gzipSync(Buffer.from(records)).toString('base64');
}

function toolCall(id, name, args) {
  return {
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

test('AgentLoop.start accepts a modify plan and writes the existing stub', async () => {
  const files = new Map([[outputPath, originalContent]]);
  const instruction =
    'Create or modify output/solution.py. The required Python script is output/solution.py.';
  const modelResponses = [
    {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('plan-1', 'submit_task_plan', {
          summary: 'Update the existing solution script.',
          deliverables: [{
            path: outputPath,
            action: 'modify',
            evidence: 'The required Python script is output/solution.py.',
          }],
          source_of_truth: [outputPath],
          risks: [],
        })],
      },
    },
    {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('write-1', 'write_file', {
          path: outputPath,
          content: newContent,
        })],
      },
    },
    {
      message: {
        role: 'assistant',
        content: 'The existing solution stub was updated.',
      },
    },
  ];

  let modelCalls = 0;
  const model = {
    configured: true,
    async chat() {
      const response = modelResponses[modelCalls++];
      assert.ok(response, 'Unexpected extra model request');
      return response;
    },
  };

  const session = {
    task: { instruction },
    workdir: '/workspace',
    closed: false,
    cancelled: false,
    doneSent: false,
    abortController: new AbortController(),
    remainingTimeSec: () => null,
    usage() {},
    log() {},
    async exec(command) {
      if (command.includes('find .')) {
        return {
          exit_code: 0,
          output: snapshotOutput(files),
          timed_out: false,
          truncated: false,
        };
      }
      return {
        exit_code: 0,
        output: '',
        timed_out: false,
        truncated: false,
      };
    },
    async writeFile(path, content, append = false) {
      const previous = files.get(path) || '';
      files.set(path, append ? previous + content : content);
      return { ok: true, size: Buffer.byteLength(files.get(path)) };
    },
  };

  const loop = new AgentLoop({
    model,
    session,
    config: {
      maxAgentTurns: 24,
      modelTimeoutMs: 30000,
      maxFileContextChars: 1000,
      enableOcr: false,
    },
    discovery: { context: 'Integration test workspace.', parsedFiles: [] },
    baseline: {
      map: new Map([[outputPath, {
        hash: hash(originalContent),
        size: Buffer.byteLength(originalContent),
        mtime,
        kind: 'file',
      }]]),
    },
  });

  const result = await loop.start();

  assert.equal(modelCalls, 3, 'planning, execution, and final response should all run');
  assert.equal(result.allowedEntries.length, 1);
  assert.equal(result.allowedEntries[0].path, outputPath);
  assert.equal(result.allowedEntries[0].action, 'modify');
  assert.equal(files.get(outputPath), newContent, 'write_file must replace the existing stub');

  const writeResult = result.messages.find(
    (message) => message.role === 'tool' && message.tool_call_id === 'write-1',
  );
  assert.ok(writeResult, 'Expected the write_file tool result');

  const parsedWriteResult = JSON.parse(writeResult.content);
  assert.deepEqual(parsedWriteResult.workspace_guard.unauthorized, []);
  assert.deepEqual(parsedWriteResult.workspace_guard.diff.modified, [outputPath]);
});
