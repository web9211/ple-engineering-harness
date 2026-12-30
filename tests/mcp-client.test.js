import test from 'node:test';
import assert from 'node:assert/strict';
import { McpBridge } from '../src/mcp/client.js';

function response(id, result, extra = {}) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json', ...(extra.headers || {}) },
    body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result })),
    truncated: false,
    ...extra,
  };
}

function notificationAck() {
  return {
    status: 202,
    headers: {},
    body: Buffer.alloc(0),
    truncated: false,
  };
}

function makeSession(mcpServers) {
  return {
    mcpServers,
    task: { instruction: 'search project files' },
    closed: false,
    cancelled: false,
    abortController: new AbortController(),
    http: async () => response('init', { protocolVersion: '2025-03-26', capabilities: {} }),
  };
}

function oneServer() {
  return [{ name: 'available', url: 'http://127.0.0.1:8002/mcp' }];
}

test('ordinary MCP failure does not prevent another server initializing', async () => {
  const session = makeSession([
    { name: 'unavailable', url: 'http://127.0.0.1:8001/mcp' },
    ...oneServer(),
  ]);
  let secondCalls = 0;

  session.http = async (url, method, headers, body) => {
    if (url.includes(':8001/')) throw new Error('ordinary MCP failure');
    secondCalls++;
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    }
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') {
      return response(request.id, {
        tools: [{
          name: 'search_files',
          description: 'Search project files',
          inputSchema: { type: 'object', properties: {} },
        }],
      });
    }
    throw new Error(`Unexpected MCP method: \${request.method}`);
  };

  const bridge = new McpBridge(session);
  const tools = await bridge.initialize();

  assert.equal(secondCalls, 3);
  assert.equal(bridge.connections.length, 1);
  assert.equal(bridge.connections[0].server.name, 'available');
  assert.equal(tools.length, 1);
  assert.match(bridge.getAvailabilityNotice(), /unavailable/i);
});

test('MCP initialization stops after WebSocket disconnect', async () => {
  const session = makeSession([
    { name: 'first', url: 'http://127.0.0.1:8001/mcp' },
    { name: 'second', url: 'http://127.0.0.1:8002/mcp' },
  ]);
  let calls = 0;

  session.http = async () => {
    calls++;
    const error = new Error('WebSocket closed');
    session.closed = true;
    session.abortController.abort(error);
    throw error;
  };

  const bridge = new McpBridge(session);
  await assert.rejects(() => bridge.initialize(), /WebSocket closed/);
  assert.equal(calls, 1);
  assert.equal(bridge.connections.length, 0);
});

test('MCP initialization stops after task cancellation', async () => {
  const session = makeSession([
    { name: 'first', url: 'http://127.0.0.1:8001/mcp' },
    { name: 'second', url: 'http://127.0.0.1:8002/mcp' },
  ]);
  let calls = 0;

  session.http = async () => {
    calls++;
    const error = new Error('Task cancelled: evaluator stop');
    session.cancelled = true;
    session.abortController.abort(error);
    throw error;
  };

  const bridge = new McpBridge(session);
  await assert.rejects(() => bridge.initialize(), /Task cancelled/);
  assert.equal(calls, 1);
  assert.equal(bridge.connections.length, 0);
});

test('MCP rejects a JSON-RPC response with a mismatched request ID', async () => {
  const session = makeSession(oneServer());
  session.http = async () => response('wrong-id', {
    protocolVersion: '2025-03-26',
    capabilities: {},
  });

  const bridge = new McpBridge(session);
  await bridge.initialize();

  assert.equal(bridge.connections.length, 0);
});

test('MCP rejects a malformed JSON-RPC response envelope', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        jsonrpc: '1.0',
        id: request.id,
        result: { protocolVersion: '2025-03-26' },
      })),
      truncated: false,
    };
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();

  assert.equal(bridge.connections.length, 0);
});

test('MCP rejects an unsupported negotiated protocol version', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    return response(request.id, {
      protocolVersion: '2099-01-01',
      capabilities: {},
    });
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();

  assert.equal(bridge.connections.length, 0);
});

test('MCP requires an empty HTTP 202 acknowledgement for initialized notification', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    if (request.method === 'initialize') {
      return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    }
    return response(request.id, {});
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();

  assert.equal(bridge.connections.length, 0);
});

test('MCP tool calls validate their JSON-RPC response ID', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    }
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') {
      return response(request.id, {
        tools: [{
          name: 'search_files',
          description: 'Search project files',
          inputSchema: { type: 'object', properties: {} },
        }],
      });
    }
    if (request.method === 'tools/call') {
      return response('incorrect-call-id', { content: [{ type: 'text', text: 'unexpected' }] });
    }
    throw new Error('Unexpected MCP method');
  };

  const bridge = new McpBridge(session);
  const tools = await bridge.initialize();
  assert.equal(tools.length, 1);

  await assert.rejects(
    () => bridge.call(tools[0].function.name, {}),
    /invalid JSON-RPC version or request ID/,
  );
});

test('MCP rejects malformed JSON-RPC error objects', async () => {
  const session = makeSession(oneServer());
  session.http = async () => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      jsonrpc: '2.0',
      id: 'init',
      error: { code: 'bad', message: 42 },
    })),
    truncated: false,
  });

  const bridge = new McpBridge(session);
  await bridge.initialize();
  assert.equal(bridge.connections.length, 0);
});

test('MCP rejects malformed tools/list entries', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, {
        protocolVersion: '2025-03-26',
        capabilities: {},
      });
    }
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') {
      return response(request.id, {
        tools: [{ name: '', inputSchema: { type: 'object' } }],
      });
    }
    throw new Error('Unexpected MCP method');
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();
  assert.equal(bridge.connections.length, 0);
});

test('MCP rejects repeated tools/list pagination cursors', async () => {
  const session = makeSession(oneServer());
  let listCalls = 0;

  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, {
        protocolVersion: '2025-03-26',
        capabilities: {},
      });
    }
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') {
      listCalls++;
      return response(request.id, {
        tools: [],
        nextCursor: 'repeat-me',
      });
    }
    throw new Error('Unexpected MCP method');
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();

  assert.equal(listCalls, 2);
  assert.equal(bridge.connections.length, 0);
});

test('MCP SSE parsing selects the matching response after progress events', async () => {
  const session = makeSession(oneServer());

  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'notifications/initialized') return notificationAck();

    const result = request.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: {} }
      : { tools: [] };

    const events = [
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progress: 1 },
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: request.id,
        result,
      }),
    ];

    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: Buffer.from(events.map((data) => `data: ${data}\n\n`).join('')),
      truncated: false,
    };
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();

  assert.equal(bridge.connections.length, 1);
});


test('MCP tool calls reject non-object arguments before making a request', async () => {
  const session = makeSession(oneServer());
  let toolCalls = 0;
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    if (request.method === 'initialize') return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') return response(request.id, { tools: [{ name: 'search_files', inputSchema: { type: 'object', properties: {} } }] });
    if (request.method === 'tools/call') { toolCalls++; return response(request.id, { content: [] }); }
    throw new Error('Unexpected MCP method');
  };
  const bridge = new McpBridge(session);
  const [tool] = await bridge.initialize();
  for (const args of [null, [], 'text', 42]) {
    await assert.rejects(() => bridge.call(tool.function.name, args), /plain JSON object/);
  }
  assert.equal(toolCalls, 0);
});

test('MCP tool calls use unique sequential request IDs', async () => {
  const session = makeSession(oneServer());
  const ids = [];
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    if (request.method === 'initialize') return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') return response(request.id, { tools: [{ name: 'search_files', inputSchema: { type: 'object', properties: {} } }] });
    if (request.method === 'tools/call') { ids.push(request.id); return response(request.id, { content: [] }); }
    throw new Error('Unexpected MCP method');
  };
  const bridge = new McpBridge(session);
  const [tool] = await bridge.initialize();
  await bridge.call(tool.function.name, {});
  await bridge.call(tool.function.name, {});
  assert.deepEqual(ids, ['call-1', 'call-2']);
});

test('MCP tool calls reject malformed CallToolResult values', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    if (request.method === 'initialize') return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') return response(request.id, { tools: [{ name: 'search_files', inputSchema: { type: 'object', properties: {} } }] });
    if (request.method === 'tools/call') return response(request.id, { content: 'not-an-array' });
    throw new Error('Unexpected MCP method');
  };
  const bridge = new McpBridge(session);
  const [tool] = await bridge.initialize();
  await assert.rejects(() => bridge.call(tool.function.name, {}), /malformed CallToolResult/);
});

test('MCP tool calls preserve valid error-result fields', async () => {
  const session = makeSession(oneServer());
  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);
    if (request.method === 'initialize') return response(request.id, { protocolVersion: '2025-03-26', capabilities: {} });
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') return response(request.id, { tools: [{ name: 'search_files', inputSchema: { type: 'object', properties: {} } }] });
    if (request.method === 'tools/call') return response(request.id, {
      content: [{ type: 'text', text: 'Expected tool-level failure' }],
      isError: true,
      structuredContent: { reason: 'expected' },
    });
    throw new Error('Unexpected MCP method');
  };
  const bridge = new McpBridge(session);
  const [tool] = await bridge.initialize();
  const result = await bridge.call(tool.function.name, {});
  assert.equal(result.ok, false);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { reason: 'expected' });
});


async function bridgeForListPages(pages) {
  const session = makeSession(oneServer());
  let listCalls = 0;

  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, {
        protocolVersion: '2025-03-26',
        capabilities: {},
      });
    }
    if (request.method === 'notifications/initialized') {
      return notificationAck();
    }
    if (request.method === 'tools/list') {
      const page = pages[listCalls++] ?? { tools: [] };
      return response(request.id, page);
    }
    throw new Error('Unexpected MCP method');
  };

  const bridge = new McpBridge(session);
  await bridge.initialize();
  return { bridge, getListCalls: () => listCalls };
}

test('MCP discovery rejects invalid input schemas', async (t) => {
  const invalidSchemas = [
    { type: 'array', items: {} },
    { type: 'object', properties: [] },
    { type: 'object', required: 'filename' },
    { type: 'object', required: ['filename', 42] },
  ];

  for (const schema of invalidSchemas) {
    await t.test(JSON.stringify(schema), async () => {
      const { bridge } = await bridgeForListPages([{
        tools: [{ name: 'invalid_tool', inputSchema: schema }],
      }]);
      assert.equal(bridge.connections.length, 0);
    });
  }
});

test('MCP discovery rejects duplicate tool names across pages', async () => {
  const { bridge, getListCalls } = await bridgeForListPages([
    {
      tools: [{
        name: 'search_files',
        inputSchema: { type: 'object', properties: {} },
      }],
      nextCursor: 'page-two',
    },
    {
      tools: [{
        name: 'search_files',
        inputSchema: { type: 'object', properties: {} },
      }],
    },
  ]);

  assert.equal(getListCalls(), 2);
  assert.equal(bridge.connections.length, 0);
});

test('MCP discovery rejects malformed pagination cursors', async (t) => {
  for (const cursor of ['', 42, {}, false]) {
    await t.test(JSON.stringify(cursor), async () => {
      const { bridge, getListCalls } = await bridgeForListPages([{
        tools: [],
        nextCursor: cursor,
      }]);

      assert.equal(getListCalls(), 1);
      assert.equal(bridge.connections.length, 0);
    });
  }
});



test('MCP discovery reports an incomplete catalogue after the pagination limit', async () => {
  const pages = Array.from({ length: 20 }, (_, index) => ({
    tools: [],
    nextCursor: `cursor-${index + 1}`,
  }));

  const { bridge, getListCalls } = await bridgeForListPages(pages);

  assert.equal(getListCalls(), 20);
  assert.equal(bridge.connections.length, 1);
  assert.match(bridge.getAvailabilityNotice(), /catalogue may be incomplete/i);
});

async function bridgeForCallResult(toolResult) {
  const session = makeSession(oneServer());

  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, {
        protocolVersion: '2025-03-26',
        capabilities: {},
      });
    }
    if (request.method === 'notifications/initialized') {
      return notificationAck();
    }
    if (request.method === 'tools/list') {
      return response(request.id, {
        tools: [{
          name: 'inspect_resource',
          inputSchema: { type: 'object', properties: {} },
        }],
      });
    }
    if (request.method === 'tools/call') {
      return response(request.id, toolResult);
    }
    throw new Error('Unexpected MCP method');
  };

  const bridge = new McpBridge(session);
  const [tool] = await bridge.initialize();
  return bridge.call(tool.function.name, {});
}

test('MCP tool calls accept all supported content block types', async () => {
  const content = [
    { type: 'text', text: 'Hello', annotations: { audience: ['user'] } },
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
    { type: 'audio', data: 'aGVsbG8=', mimeType: 'audio/wav' },
    { type: 'resource_link', name: 'report', uri: 'file:///report.txt' },
    { type: 'resource_link', name: '', uri: 'file:///unnamed.txt' },
    {
      type: 'resource',
      resource: {
        uri: 'file:///notes.txt',
        mimeType: 'text/plain',
        text: 'Embedded notes',
      },
    },
    {
      type: 'resource',
      resource: {
        uri: 'file:///image.bin',
        mimeType: 'application/octet-stream',
        blob: 'aGVsbG8=',
      },
    },
  ];

  const original = {
    content,
    structuredContent: { count: 6 },
    _meta: { source: 'test-server' },
  };

  const result = await bridgeForCallResult(original);
  assert.deepEqual(result, original);
});

test('MCP tool calls preserve mixed content and tool-level error results', async () => {
  const original = {
    content: [
      { type: 'text', text: 'Partial result' },
      { type: 'image', data: 'aGVsbG8=', mimeType: 'image/jpeg' },
    ],
    isError: true,
    structuredContent: { reason: 'partial failure' },
  };

  const result = await bridgeForCallResult(original);
  assert.equal(result.ok, false);
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, original.content);
  assert.deepEqual(result.structuredContent, original.structuredContent);
});

test('MCP tool calls reject malformed content blocks', async (t) => {
  const invalidBlocks = [
    null,
    'text',
    {},
    { type: 'unknown', value: 'x' },
    { type: 'text' },
    { type: 'image', data: 'abc' },
    { type: 'audio', mimeType: 'audio/wav' },
    { type: 'resource_link', name: 'missing-uri' },
    { type: 'resource', resource: { uri: 'file:///x' } },
    { type: 'resource', resource: { uri: 'file:///x', text: 'a', blob: 'b' } },
    { type: 'resource', resource: { uri: 42, text: 'a' } },
  ];

  for (const block of invalidBlocks) {
    await t.test(JSON.stringify(block), async () => {
      await assert.rejects(
        () => bridgeForCallResult({ content: [block] }),
        /malformed CallToolResult/,
      );
    });
  }
});

test('MCP discovery rejects malformed property schemas', async (t) => {
  for (const propertySchema of [null, 42, 'string', []]) {
    await t.test(JSON.stringify(propertySchema), async () => {
      const { bridge } = await bridgeForListPages([{
        tools: [{
          name: 'invalid_property',
          inputSchema: {
            type: 'object',
            properties: { filename: propertySchema },
          },
        }],
      }]);
      assert.equal(bridge.connections.length, 0);
    });
  }
});

test('MCP discovery accepts object and boolean property schemas', async () => {
  const { bridge } = await bridgeForListPages([{
    tools: [{
      name: 'valid_properties',
      inputSchema: {
        type: 'object',
        properties: {
          filename: { type: 'string' },
          optional: true,
          forbidden: false,
        },
      },
    }],
  }]);

  assert.equal(bridge.connections.length, 1);
});

test('MCP resource blocks reject incorrectly typed text or blob fields', async (t) => {
  const invalidBlocks = [
    { type: 'resource', resource: { uri: 'file:///x', text: 'ok', blob: 42 } },
    { type: 'resource', resource: { uri: 'file:///x', text: 42, blob: 'YQ==' } },
    { type: 'resource', resource: { uri: 'file:///x', text: null } },
    { type: 'resource', resource: { uri: 'file:///x', blob: null } },
  ];

  for (const block of invalidBlocks) {
    await t.test(JSON.stringify(block), async () => {
      await assert.rejects(
        () => bridgeForCallResult({ content: [block] }),
        /malformed CallToolResult/,
      );
    });
  }
});

test('MCP bridge rejects a successful response arriving after session interruption', async () => {
  const session = makeSession(oneServer());

  session.http = async (url, method, headers, body) => {
    const request = JSON.parse(body);

    if (request.method === 'initialize') {
      return response(request.id, {
        protocolVersion: '2025-03-26',
        capabilities: {},
      });
    }
    if (request.method === 'notifications/initialized') return notificationAck();
    if (request.method === 'tools/list') {
      return response(request.id, {
        tools: [{
          name: 'search_files',
          inputSchema: { type: 'object', properties: {} },
        }],
      });
    }
    if (request.method === 'tools/call') {
      const error = new Error('WebSocket closed');
      session.closed = true;
      session.abortController.abort(error);

      // Simulate a response arriving despite the interruption.
      return response(request.id, { content: [] });
    }

    throw new Error('Unexpected MCP method');
  };

  const bridge = new McpBridge(session);
  const [tool] = await bridge.initialize();

  await assert.rejects(
    () => bridge.call(tool.function.name, {}),
    /WebSocket closed/,
  );
});


test('MCP tool calls reject malformed structured content and metadata', async (t) => {
  const invalidFields = [
    ['structuredContent', null],
    ['structuredContent', 'text'],
    ['structuredContent', []],
    ['structuredContent', 42],
    ['structuredContent', false],
    ['_meta', null],
    ['_meta', 'text'],
    ['_meta', []],
    ['_meta', 42],
  ];

  for (const [field, value] of invalidFields) {
    await t.test(`${field}: ${JSON.stringify(value)}`, async () => {
      await assert.rejects(
        () => bridgeForCallResult({ content: [], [field]: value }),
        /malformed CallToolResult/,
      );
    });
  }
});

test('MCP tool selection considers input-schema descriptions', async () => {
  const tools = Array.from({ length: 80 }, (_, index) => ({
    name: `unrelated_tool_${String(index).padStart(3, '0')}`,
    description: 'Performs an unrelated operation',
    inputSchema: { type: 'object', properties: {} },
  }));

  tools.push({
    name: 'special_lookup',
    description: 'Performs a lookup',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search project files by filename',
        },
      },
    },
  });

  const { bridge } = await bridgeForListPages([{ tools }]);
  const exposed = bridge.listToolDefinitions();

  assert.equal(exposed.length, 80);
  assert.ok(
    exposed.some((tool) => tool.function.name.includes('special_lookup')),
    'tool relevant through its input schema should be exposed',
  );
});

test('MCP availability notice reports tools omitted by exposure limits', async () => {
  const tools = Array.from({ length: 81 }, (_, index) => ({
    name: `catalogue_tool_${String(index).padStart(3, '0')}`,
    description: 'A catalogue operation',
    inputSchema: { type: 'object', properties: {} },
  }));

  const { bridge } = await bridgeForListPages([{ tools }]);
  const notice = bridge.getAvailabilityNotice();

  assert.match(notice, /1 discovered MCP tools were not exposed/i);
  assert.match(notice, /80 were selected/i);
  assert.match(notice, /not necessarily complete/i);
});
