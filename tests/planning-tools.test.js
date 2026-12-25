import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlanningTools } from '../src/agent/tools.js';

test('planning phase exposes no task-provided MCP tools, regardless of names or annotations', () => {
  const defs = [
    { type: 'function', function: { name: 'mcp__docs__search_files_a1b2c3', description: 'Search docs' } },
    { type: 'function', function: { name: 'mcp__sheets__get_range_123abc', description: 'Get cells' } },
    { type: 'function', function: { name: 'mcp__docs__read_file_123abc', description: 'Read file', annotations: { readOnlyHint: true } } },
    { type: 'function', function: { name: 'mcp__docs__delete_file_123abc', description: 'Delete file', annotations: { readOnlyHint: true } } },
    { type: 'function', function: { name: 'mcp__docs__create_page_123abc', description: 'Create page' } },
  ];
  const tools = buildPlanningTools(defs);
  const names = tools.map((item) => item.function.name);
  assert.deepEqual(names, ['read_file', 'submit_task_plan']);
  assert.ok(!names.some((name) => name.startsWith('mcp__')));
});


test('write_file stores only the physics plan in memory and rejects all real /tmp writes', async () => {
  const { executeTool } = await import('../src/agent/tools.js');
  let writeCalled = false;
  let checkedCommand = '';
  let capturedPlan = null;
  const context = {
    session: {
      workdir: '/app',
      async exec(command) { checkedCommand = command; return { exit_code: 42, output: 'SYMLINK_WRITE_PATH' }; },
      async writeFile() { writeCalled = true; return { ok: true }; },
    },
    allowedEntries: [],
    mcpBridge: null,
    setPhysicsPlan(content) { capturedPlan = JSON.parse(content); return { ok: true, stored_in_memory: true, check_count: capturedPlan.checks.length }; },
    async runGuard() { return { diff: { created: [], modified: [], deleted: [] }, changedFiles: [], unauthorized: [] }; },
  };
  await assert.rejects(
    () => executeTool('write_file', { path: '/tmp/task-input-copy.txt', content: 'sample' }, context),
    /not an authorized deliverable path/
  );
  await assert.rejects(
    () => executeTool('write_file', { path: '/tmp/AGENT_MEMORY.md', content: 'overwrite' }, context),
    /not an authorized deliverable path/
  );
  const planResult = await executeTool('write_file', { path: '/tmp/ple-engineering-checks.json', content: JSON.stringify({ checks: [{ id: 'x' }] }) }, context);
  assert.equal(planResult.stored_in_memory, true);
  assert.equal(planResult.check_count, 1);
  assert.equal(capturedPlan.checks[0].id, 'x');
  assert.equal(writeCalled, false);
  await assert.rejects(
    () => executeTool('write_file', { path: '/tmp/verify_physics.js', content: 'console.log(1)' }, context),
    /not an authorized deliverable path/
  );
  assert.equal(writeCalled, false);
  assert.equal(checkedCommand, '');
});
