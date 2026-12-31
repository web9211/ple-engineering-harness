import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ProtocolSession } from '../src/protocol/session.js';

class FakeWebSocket extends EventEmitter {
  constructor() { super(); this.readyState = 1; this.OPEN = 1; this.sent = []; }
  send(message) { this.sent.push(JSON.parse(message)); }
}

test('ProtocolSession correlates evaluator results with request IDs', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, workdir: '/app', limits: {} });
  const pending = session.exec('echo test', 10);
  const request = ws.sent.at(-1);
  assert.equal(request.type, 'exec');
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'result', id: request.id, exit_code: 0, output: 'test' })));
  const result = await pending;
  assert.equal(result.output, 'test');
});

test('ProtocolSession refuses empty commands and task-external HTTP URLs', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, workdir: '/app', mcp_servers: [{ name: 'mcp', url: 'http://127.0.0.1:8000/mcp/' }] });
  await assert.rejects(() => session.exec('  '), /Invalid command/);
  await assert.rejects(() => session.http('https://example.com', 'POST', {}, '{}'), /not one of this task's MCP servers/);
});


test('ProtocolSession ignores non-object JSON frames without crashing', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  const pending = session.exec('echo safe', 10);
  const request = ws.sent.at(-1);

  assert.doesNotThrow(() => ws.emit('message', Buffer.from('null')));
  assert.doesNotThrow(() => ws.emit('message', Buffer.from('"not an object"')));
  assert.doesNotThrow(() => ws.emit('message', Buffer.from('[]')));

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result', id: request.id, ok: true, output: 'safe'
  })));

  assert.equal((await pending).output, 'safe');
});

test('ProtocolSession aborts pending requests immediately on WebSocket error', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  const pending = session.exec('echo test', 60);
  const rejection = assert.rejects(pending, /transport failed/);

  ws.emit('error', new Error('transport failed'));

  await rejection;
  assert.equal(session.abortController.signal.aborted, true);
  assert.match(session.abortController.signal.reason.message, /transport failed/);
  assert.equal(session.pending.size, 0);
});

test('ProtocolSession sends only one done frame after repeated cancellation', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  const pending = session.exec('echo test', 60);
  const rejection = assert.rejects(pending, /Task cancelled/);

  const cancel = Buffer.from(JSON.stringify({ type: 'cancel', reason: 'evaluator stop' }));
  ws.emit('message', cancel);
  ws.emit('message', cancel);

  await rejection;
  assert.equal(ws.sent.filter((frame) => frame.type === 'done').length, 1);
  assert.equal(session.abortController.signal.aborted, true);
});

test('ProtocolSession ignores binary evaluator frames without resolving pending requests', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  const pending = session.exec('echo binary', 10);
  const request = ws.sent.at(-1);

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result', id: request.id, output: 'wrong'
  })), true);

  assert.equal(session.pending.size, 1);

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result', id: request.id, output: 'correct'
  })), false);

  assert.equal((await pending).output, 'correct');
});

test('ProtocolSession rejects unpaired surrogates in outgoing payloads', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  const invalid = String.fromCharCode(0xD800);

  await assert.rejects(
    () => session.exec('echo ' + invalid, 10),
    /unpaired Unicode surrogate/
  );

  assert.equal(session.pending.size, 0);
  assert.equal(ws.sent.length, 0);
});

test('ProtocolSession ignores incoming JSON containing unpaired surrogates', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  const pending = session.exec('echo unicode', 10);
  const request = ws.sent.at(-1);
  const invalid = String.fromCharCode(0xD800);

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result', id: request.id, output: invalid
  })));

  assert.equal(session.pending.size, 1);

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result', id: request.id, output: 'valid'
  })));

  assert.equal((await pending).output, 'valid');
});

test('ProtocolSession prevents fields from overriding one-way frame type', () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });

  assert.equal(session.sendOneWay('log', { type: 'done', text: 'test' }), true);
  assert.equal(ws.sent.at(-1).type, 'log');
});


test('ProtocolSession rejects literal and encoded dot segments before sending HTTP requests', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
    mcp_servers: [{ name: 'mcp', url: 'http://127.0.0.1:8000/mcp/' }],
  });

  session.request = async () => {
    throw new Error('Unexpected protocol request');
  };

  for (const path of [
    '/mcp/../admin',
    '/mcp/./tools',
    '/mcp/%2e%2e/admin',
    '/mcp/%2e/tools',
    '/mcp/%2E./admin',
  ]) {
    await assert.rejects(
      () => session.http(`http://127.0.0.1:8000${path}`),
      /unsafe path/
    );
  }

  assert.equal(ws.sent.length, 0);
});

test('ProtocolSession still permits safe URLs under the configured MCP path', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
    mcp_servers: [{ name: 'mcp', url: 'http://127.0.0.1:8000/mcp/' }],
  });

  let captured;
  let localTimeout;
  session.request = async (payload, timeoutSec) => {
    captured = payload;
    localTimeout = timeoutSec;
    return { status: 200, headers: {}, body_b64: '' };
  };

  const result = await session.http(
    'http://127.0.0.1:8000/mcp/tools?mode=list'
  );

  assert.equal(captured.type, 'http');
  assert.equal(captured.timeout_sec, 600);
  assert.equal(localTimeout, 600);
  assert.equal(captured.url, 'http://127.0.0.1:8000/mcp/tools?mode=list');
  assert.equal(result.status, 200);
});

test('ProtocolSession refuses requests immediately after WebSocket closure', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });
  session.closed = true;
  ws.readyState = 3;

  await assert.rejects(() => session.exec('echo closed', 10), /WebSocket is not open/);
  assert.equal(ws.sent.length, 0);
  assert.equal(session.pending.size, 0);
});

test('ProtocolSession stops waiting for an in-flight slot after disconnect', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, { type: 'task', protocol: 1, limits: {} });

  for (let index = 0; index < 8; index++) {
    session.pending.set(`occupied-${index}`, {});
  }

  const pending = session.exec('echo waiting', 10);
  const rejection = assert.rejects(pending, /WebSocket is not open/);

  setTimeout(() => {
    session.closed = true;
    ws.readyState = 3;
  }, 10);

  await rejection;
  assert.equal(ws.sent.length, 0);
  session.pending.clear();
});

test('ProtocolSession rejects pending requests and clears them on WebSocket close', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
  });

  const pending = session.exec('echo close', 60);
  const rejection = assert.rejects(pending, /WebSocket closed/);

  ws.readyState = 3;
  ws.emit('close');

  await rejection;

  assert.equal(session.closed, true);
  assert.equal(session.abortController.signal.aborted, true);
  assert.equal(session.pending.size, 0);
});

test('ProtocolSession ignores late results after a request times out', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
  });

  await assert.rejects(
    session.request({ type: 'probe' }, 1),
    /Evaluator request timed out/
  );

  assert.equal(session.pending.size, 0);

  const nextRequest = session.request({ type: 'probe' }, 60);
  let nextSettled = false;
  nextRequest.then(() => { nextSettled = true; });

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result',
    id: '1',
    ok: true,
    value: 'late',
  })));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(nextSettled, false);
  assert.equal(session.pending.size, 1);

  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'result',
    id: '2',
    ok: true,
    value: 'current',
  })));

  const result = await nextRequest;
  assert.equal(result.value, 'current');
  assert.equal(session.pending.size, 0);
});

test('ProtocolSession finish rejects pending requests and blocks new requests', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
  });

  const pending = session.exec('echo finish', 60);
  const rejection = assert.rejects(pending, /Task finished/);

  assert.equal(session.finish('Completed.'), true);
  await rejection;

  assert.equal(session.doneSent, true);
  assert.equal(session.pending.size, 0);
  assert.equal(ws.sent.filter((frame) => frame.type === 'done').length, 1);

  await assert.rejects(
    () => session.exec('echo after finish', 10),
    /Task has already been marked done/
  );

  assert.equal(ws.sent.filter((frame) => frame.type === 'done').length, 1);
});

test('ProtocolSession terminates after an oversized incoming frame', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
  });

  const pending = session.exec('echo oversized', 60);
  const rejection = assert.rejects(pending, /Incoming frame exceeded 16 MiB/);

  ws.emit('message', Buffer.alloc(16 * 1024 * 1024 + 1));

  await rejection;

  assert.equal(session.closed, true);
  assert.equal(session.abortController.signal.aborted, true);
  assert.match(session.abortController.signal.reason.message, /Incoming frame exceeded 16 MiB/);
  assert.equal(session.pending.size, 0);

  await assert.rejects(
    () => session.exec('echo after oversized frame', 10),
    /WebSocket is not open/
  );

  assert.equal(ws.sent.length, 1);
});

test('ProtocolSession bounds the waiting request queue', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
  });

  for (let index = 0; index < 8; index++) {
    session.pending.set(`occupied-${index}`, {});
  }

  const waiting = Array.from(
    { length: 32 },
    (_, index) => session.exec(`echo waiting-${index}`, 60)
  );
  const cleanup = Promise.allSettled(waiting);

  try {
    await assert.rejects(
      Promise.race([
        session.exec('echo overflow', 60),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Queue limit was not enforced')), 100)
        ),
      ]),
      /request queue is full/
    );
  } finally {
    session.closed = true;
    ws.readyState = 3;
    await cleanup;
  }

  assert.equal(session.queuedRequests, 0);
  assert.equal(ws.sent.length, 0);
});

test('ProtocolSession never exceeds eight in-flight requests when queued requests wake together', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    limits: {},
  });

  const active = Array.from(
    { length: 8 },
    (_, index) => session.exec(`echo active-${index}`, 60)
  );
  const waiting = Array.from(
    { length: 2 },
    (_, index) => session.exec(`echo queued-${index}`, 60)
  );
  const cleanup = Promise.allSettled([...active, ...waiting]);

  try {
    const firstId = ws.sent[0].id;
    ws.emit('message', Buffer.from(JSON.stringify({
      type: 'result',
      id: firstId,
      ok: true,
    })));

    await new Promise(resolve => setTimeout(resolve, 75));

    assert.equal(ws.sent.length, 9);
    assert.equal(session.pending.size, 8);
  } finally {
    ws.readyState = 3;
    ws.emit('close');
    await cleanup;
  }
});


test('ProtocolSession rejects absolute reads outside the task workspace', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    workdir: '/app',
    limits: {},
  });

  let execCalled = false;
  session.exec = async () => {
    execCalled = true;
    return { exit_code: 0, output: '' };
  };

  await assert.rejects(
    () => session.readFile('/etc/passwd'),
    /outside the task workspace/,
  );

  assert.equal(execCalled, false);
  assert.equal(ws.sent.length, 0);
});
test('ProtocolSession blocks reads through symlink targets and parent directories', async () => {
  const cases = [
    { path: '/app/linked-file', checked: "'/app/linked-file'" },
    { path: '/app/linked-dir/file.txt', checked: "'/app/linked-dir'" },
  ];

  for (const item of cases) {
    const ws = new FakeWebSocket();
    const session = new ProtocolSession(ws, {
      type: 'task',
      protocol: 1,
      workdir: '/app',
      limits: {},
    });
    let checkedCommand = '';

    session.exec = async (command) => {
      checkedCommand = command;
      return { exit_code: 1, output: 'SYMLINK_READ_PATH' };
    };

    await assert.rejects(
      () => session.readFile(item.path),
      /symlink/,
    );

    assert.ok(checkedCommand.includes(item.checked));
    assert.equal(ws.sent.length, 0);
  }
});


test("ProtocolSession rejects file writes above the evaluator's byte limit", async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task', protocol: 1, workdir: '/app',
    limits: { max_write_bytes: 10_000_000 },
  });

  await assert.rejects(
    () => session.writeFile('large.bin', Buffer.alloc(10_000_001)),
    /limited to 10000000 bytes/,
  );
  assert.equal(ws.sent.length, 0);
});

test('ProtocolSession rejects MCP request bodies above the evaluator byte limit', async () => {
  const ws = new FakeWebSocket();
  const session = new ProtocolSession(ws, {
    type: 'task',
    protocol: 1,
    workdir: '/app',
    mcp_servers: [{ name: 'mcp', url: 'http://127.0.0.1:8000/mcp/' }],
  });

  await assert.rejects(
    () => session.http(
      'http://127.0.0.1:8000/mcp/',
      'POST',
      {},
      Buffer.alloc(10_000_001),
    ),
    /10,000,000 bytes/,
  );
  assert.equal(ws.sent.length, 0);
});
