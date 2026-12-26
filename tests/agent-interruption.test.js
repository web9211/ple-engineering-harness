import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../src/agent/loop.js';
import { gzipSync } from 'node:zlib';

const toolName = 'mcp__test__search_123456';

function createFixture({ model, call }) {
  const session = {
    task: {
      instruction: 'Inspect the workspace and use the test MCP search tool.',
    },
    workdir: '/workspace',
    async exec() {
      return {
        exit_code: 0,
        output: gzipSync(Buffer.alloc(0)).toString('base64'),
        timed_out: false,
        truncated: false,
      };
    },
    closed: false,
    cancelled: false,
    doneSent: false,
    abortController: new AbortController(),
    remainingTimeSec() {
      return null;
    },
    usage() {},
    log() {},
  };

  const mcpBridge = {
    listToolDefinitions() {
      return [{
        type: 'function',
        function: {
          name: toolName,
          description: 'Test MCP search tool',
          parameters: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
      }];
    },
    call,
  };

  const loop = new AgentLoop({
    model,
    session,
    config: {
      maxAgentTurns: 4,
      modelTimeoutMs: 30000,
      maxFileContextChars: 1000,
      enableOcr: false,
    },
    discovery: {
      context: 'Test workspace discovery.',
      parsedFiles: [],
    },
    baseline: { map: new Map() },
    mcpBridge,
  });

  loop.planAccepted = true;
  return { loop, session };
}

function toolCallResponse() {
  return {
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'test-call-1',
        type: 'function',
        function: {
          name: toolName,
          arguments: '{}',
        },
      }],
    },
  };
}

test('planning phase blocks unexpected exec and MCP tool calls at execution time', async () => {
  let modelCalls = 0;
  let execCalls = 0;
  let mcpCalls = 0;

  const model = {
    configured: true,
    async chat() {
      modelCalls++;

      if (modelCalls === 1) {
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'planning-exec-call',
                type: 'function',
                function: {
                  name: 'exec',
                  arguments: JSON.stringify({ command: 'touch unauthorized.txt' }),
                },
              },
              {
                id: 'planning-mcp-call',
                type: 'function',
                function: {
                  name: toolName,
                  arguments: '{}',
                },
              },
            ],
          },
        };
      }

      return {
        message: {
          role: 'assistant',
          content: 'No valid plan was submitted.',
        },
      };
    },
  };

  const { loop, session } = createFixture({
    model,
    async call() {
      mcpCalls++;
      return { ok: true };
    },
  });

  session.exec = async () => {
    execCalls++;
    return { exit_code: 0, output: '', timed_out: false, truncated: false };
  };

  loop.planAccepted = false;
  const result = await loop.start();

  assert.equal(loop.planAccepted, false);
  assert.equal(result.allowedEntries.length, 0);
  assert.equal(execCalls, 0, 'exec must not run before plan acceptance');
  assert.equal(mcpCalls, 0, 'task MCP tools must not run before plan acceptance');
});

test('does not continue or execute tools when no task plan was accepted', async () => {
  let modelCalls = 0;
  const model = {
    async chat() {
      modelCalls++;
      return { message: { role: 'assistant', content: 'Unexpected execution.' } };
    },
  };

  const { loop } = createFixture({
    model,
    async call() {
      assert.fail('MCP tool must not execute without an accepted plan');
    },
  });

  loop.planAccepted = false;
  await loop.continueWith('Repair the deliverable.');

  assert.equal(modelCalls, 0);
  assert.equal(loop.turns, 0);
});

test('WebSocket interruption propagates out of the agent loop', async () => {
  const interruption = new Error('WebSocket closed');
  let modelCalls = 0;

  const model = {
    async chat() {
      modelCalls++;
      return toolCallResponse();
    },
  };

  const { loop, session } = createFixture({
    model,
    async call() {
      session.closed = true;
      session.abortController.abort(interruption);
      throw interruption;
    },
  });

  await assert.rejects(
    loop.continueWith('Continue the task.'),
    (error) => error === interruption,
  );

  assert.equal(modelCalls, 1);
  assert.equal(
    loop.messages.some((message) => message.role === 'tool'),
    false,
    'Interrupted MCP call must not become an ordinary tool result',
  );
});

test('MCP tool-level errors are surfaced as failed tool results', async () => {
  let modelCalls = 0;
  let mcpCalls = 0;

  const model = {
    async chat() {
      modelCalls++;
      if (modelCalls === 1) return toolCallResponse();
      return {
        message: {
          role: 'assistant',
          content: 'The MCP tool returned an error.',
        },
      };
    },
  };

  const { loop } = createFixture({
    model,
    async call() {
      mcpCalls++;
      return {
        ok: false,
        isError: true,
        content: [{ type: 'text', text: 'Permission denied' }],
      };
    },
  });

  await loop.continueWith('Continue.');

  assert.equal(mcpCalls, 1);
  assert.equal(modelCalls, 2);

  const toolResult = loop.messages.find(
    (message) => message.role === 'tool',
  );
  assert.ok(toolResult, 'Expected a tool result');

  const parsed = JSON.parse(toolResult.content);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.result.isError, true);
  assert.equal(parsed.result.content[0].text, 'Permission denied');
});

test('ordinary MCP failure remains recoverable', async () => {
  let modelCalls = 0;
  let mcpCalls = 0;

  const model = {
    async chat() {
      modelCalls++;

      if (modelCalls === 1) return toolCallResponse();

      return {
        message: {
          role: 'assistant',
          content: 'The MCP service was temporarily unavailable.',
        },
      };
    },
  };

  const { loop } = createFixture({
    model,
    async call() {
      mcpCalls++;
      throw new Error('Temporary MCP outage');
    },
  });

  await loop.continueWith('Continue the task.');

  assert.equal(mcpCalls, 1);
  assert.equal(modelCalls, 2);

  const toolResult = loop.messages.find(
    (message) => message.role === 'tool',
  );

  assert.ok(toolResult, 'Expected a recoverable tool result');
  assert.deepEqual(JSON.parse(toolResult.content), {
    ok: false,
    error: 'Temporary MCP outage',
  });
});

test('does not execute calls beyond the tool-call budget but returns every result', async () => {
  let executed = 0;

  const model = {
    async chat() {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [1, 2, 3].map((n) => ({
            id: `budget-call-${n}`,
            type: 'function',
            function: { name: toolName, arguments: '{}' },
          })),
        },
      };
    },
  };

  const { loop } = createFixture({
    model,
    async call() {
      executed++;
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  });

  loop.toolCalls = 15;
  await loop.continueWith('Continue.');

  const results = loop.messages.filter((message) => message.role === 'tool');

  assert.equal(executed, 1);
  assert.equal(loop.toolCalls, 16);
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((message) => message.tool_call_id),
    ['budget-call-1', 'budget-call-2', 'budget-call-3'],
  );
  assert.match(results[1].content, /budget reached/);
  assert.match(results[2].content, /budget reached/);
});

test('malformed function definition with a valid ID becomes a tool error result', async () => {
  let modelCalls = 0;
  let mcpCalls = 0;

  const model = {
    async chat() {
      modelCalls++;
      if (modelCalls === 1) {
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'malformed-function-call', type: 'function' }],
          },
        };
      }
      return { message: { role: 'assistant', content: 'Recovered.' } };
    },
  };

  const { loop } = createFixture({
    model,
    async call() {
      mcpCalls++;
      return { content: [{ type: 'text', text: 'unexpected' }] };
    },
  });

  await loop.continueWith('Continue.');

  const result = loop.messages.find(
    (message) => message.role === 'tool' && message.tool_call_id === 'malformed-function-call',
  );
  assert.ok(result);
  assert.match(result.content, /invalid function name or definition/);
  assert.equal(mcpCalls, 0);
  assert.equal(modelCalls, 2);
});

test('duplicate tool-call IDs are rejected before any tool executes', async () => {
  let mcpCalls = 0;
  const model = {
    async chat() {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'duplicate-id', type: 'function', function: { name: toolName, arguments: '{}' } },
            { id: 'duplicate-id', type: 'function', function: { name: toolName, arguments: '{}' } },
          ],
        },
      };
    },
  };

  const { loop } = createFixture({
    model,
    async call() {
      mcpCalls++;
      return { content: [{ type: 'text', text: 'unexpected' }] };
    },
  });

  await assert.rejects(
    loop.continueWith('Continue.'),
    /duplicate tool-call IDs/,
  );
  assert.equal(mcpCalls, 0);
  assert.equal(loop.messages.some((message) => message.role === 'tool'), false);
});

test('does not execute tools when the session closes as the model response arrives', async () => {
  let mcpCalls = 0;
  let modelCalls = 0;
  let session;

  const model = {
    configured: true,
    async chat() {
      modelCalls++;
      session.closed = true;
      session.abortController.abort(new Error('WebSocket closed'));
      return toolCallResponse();
    },
  };

  const fixture = createFixture({
    model,
    async call() {
      mcpCalls++;
      return { ok: true };
    },
  });

  const { loop } = fixture;
  session = fixture.session;

  await assert.rejects(loop.continueWith('Continue.'), /WebSocket closed/);

  assert.equal(modelCalls, 1);
  assert.equal(mcpCalls, 0);
});

test('discards an MCP result that arrives after session interruption', async () => {
  let mcpCalls = 0;
  let session;

  const model = {
    configured: true,
    async chat() {
      return toolCallResponse();
    },
  };

  const fixture = createFixture({
    model,
    async call() {
      mcpCalls++;
      session.closed = true;
      const error = new Error('WebSocket closed');
      session.abortController.abort(error);
      return { ok: true, content: [] };
    },
  });

  const { loop } = fixture;
  session = fixture.session;

  await assert.rejects(
    loop.continueWith('Continue.'),
    /WebSocket closed/,
  );

  assert.equal(mcpCalls, 1);
  assert.equal(
    loop.messages.some((message) => message.role === 'tool'),
    false,
  );
});
