import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { AgentLoop } from '../src/agent/loop.js';

function snapshotOutput(files) {
  const records = [...files].map(([path, content]) => {
    const fields = [
      'a'.repeat(64),
      String(Buffer.byteLength(content)),
      '2026-12-30T00:00:00.000Z',
      'file',
      Buffer.from(path).toString('base64'),
    ];
    return fields.join('\t') + '\0';
  });

  return gzipSync(Buffer.from(records.join(''))).toString('base64');
}

function createFixture(name, args, allowedEntries) {
  const state = {
    files: new Map(),
    commands: [],
  };

  const session = {
    task: {
      instruction: 'Create output/solution.py for this test.',
    },
    workdir: '/workspace',
    closed: false,
    cancelled: false,
    doneSent: false,
    abortController: new AbortController(),

    remainingTimeSec() {
      return null;
    },

    usage() {},
    log() {},

    async exec(command) {
      state.commands.push(command);

      if (command.includes('find .')) {
        return {
          exit_code: 0,
          output: snapshotOutput(state.files),
          timed_out: false,
          truncated: false,
        };
      }

      return {
        exit_code: 0,
        output: 'shell-ok',
        timed_out: false,
        truncated: false,
      };
    },

    async writeFile(path, content, append = false) {
      const previous = state.files.get(path) || '';
      state.files.set(path, append ? previous + content : content);

      return {
        ok: true,
        path,
        bytes: Buffer.byteLength(content),
      };
    },
  };

  let modelCalls = 0;

  const model = {
    configured: true,

    async chat() {
      modelCalls++;

      if (modelCalls === 1) {
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'guard-regression-call',
              type: 'function',
              function: {
                name,
                arguments: JSON.stringify(args),
              },
            }],
          },
        };
      }

      return {
        message: {
          role: 'assistant',
          content: 'Tool execution finished.',
        },
      };
    },
  };

  const loop = new AgentLoop({
    model,
    session,
    config: {
      maxAgentTurns: 8,
      modelTimeoutMs: 30000,
      maxFileContextChars: 1000,
      enableOcr: false,
    },
    discovery: {
      context: 'Regression test workspace.',
      parsedFiles: [],
    },
    baseline: {
      map: new Map(),
    },
  });

  loop.planAccepted = true;
  loop.allowedEntries = allowedEntries;

  return { loop, state };
}

async function executeThroughAgent(name, args, allowedEntries) {
  const { loop, state } = createFixture(name, args, allowedEntries);

  await loop.continueWith('Execute the authorized test operation.');

  const message = loop.messages.find(
    (item) => item.role === 'tool' &&
      item.tool_call_id === 'guard-regression-call',
  );

  assert.ok(message, 'Expected the agent to return a tool result');

  return {
    result: JSON.parse(message.content),
    state,
  };
}

test('AgentLoop preserves runGuard binding after successful exec', async () => {
  const command = 'printf "run-guard-ok"';

  const { result, state } = await executeThroughAgent(
    'exec',
    { command },
    [],
  );

  assert.ok(state.commands.includes(command));
  assert.equal(result.exit_code, 0);
  assert.equal(result.output, 'shell-ok');
  assert.equal(result.error, undefined);
});

test('AgentLoop preserves runGuard binding after authorized write_file', async () => {
  const path = 'output/solution.py';
  const content = 'print("PLE regression test")\n';

  const { result, state } = await executeThroughAgent(
    'write_file',
    { path, content },
    [{ path, action: 'create' }],
  );

  assert.equal(state.files.get(path), content);
  assert.equal(result.ok, true);
  assert.equal(result.path, path);
  assert.deepEqual(result.workspace_guard.unauthorized, []);
});
