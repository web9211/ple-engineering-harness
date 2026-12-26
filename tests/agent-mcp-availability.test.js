import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../src/agent/loop.js';

test('AgentLoop tells the model when MCP discovery is incomplete', () => {
  const bridge = {
    listToolDefinitions: () => [],
    getAvailabilityNotice: () =>
      'MCP AVAILABILITY WARNING: one configured server is unavailable.',
  };

  const agent = new AgentLoop({
    model: {},
    session: {
      task: { instruction: 'Inspect the project sources.' },
    },
    config: {},
    discovery: { context: 'Workspace files discovered.', parsedFiles: [] },
    baseline: {},
    mcpBridge: bridge,
  });

  assert.match(agent.messages[1].content, /MCP AVAILABILITY WARNING/);
  assert.match(agent.messages[1].content, /server is unavailable/);
});
