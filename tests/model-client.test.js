import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ModelClient, resolveProxyOptions } from '../src/models/client.js';

async function mockServer(handler) {
  const server = createServer(handler);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function config(providers, overrides = {}) {
  return {
    providers,
    officialMode: false,
    modelTimeoutMs: 10000,
    modelMaxTokens: 1024,
    ...overrides,
  };
}

test('proxy resolver maps ALL_PROXY to both protocols', () => {
  assert.deepEqual(resolveProxyOptions({
    ALL_PROXY: 'http://all-proxy.example:8080',
  }), {
    httpProxy: 'http://all-proxy.example:8080',
    httpsProxy: 'http://all-proxy.example:8080',
    hasProxy: true,
  });
});

test('proxy resolver respects protocol-specific proxy precedence', () => {
  assert.deepEqual(resolveProxyOptions({
    ALL_PROXY: 'http://all-proxy.example:8080',
    HTTP_PROXY: 'http://http-proxy.example:8081',
    HTTPS_PROXY: 'http://https-proxy.example:8082',
  }), {
    httpProxy: 'http://http-proxy.example:8081',
    httpsProxy: 'http://https-proxy.example:8082',
    hasProxy: true,
  });
});

test('proxy resolver supports lowercase environment variables', () => {
  assert.deepEqual(resolveProxyOptions({
    all_proxy: 'http://all-lower.example:8080',
    http_proxy: 'http://http-lower.example:8081',
  }), {
    httpProxy: 'http://http-lower.example:8081',
    httpsProxy: 'http://all-lower.example:8080',
    hasProxy: true,
  });
});

test('proxy resolver returns no proxy when no proxy variables exist', () => {
  assert.deepEqual(resolveProxyOptions({}), {
    httpProxy: undefined,
    httpsProxy: undefined,
    hasProxy: false,
  });
});

test('ModelClient sends the correct authenticated OpenAI-compatible streaming request', async () => {
  let received;

  const mock = await mockServer((req, res) => {
    let raw = '';

    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: JSON.parse(raw),
      };

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });

      res.end(
        'data: {"choices":[{"delta":{"content":"Mock response"},"finish_reason":"stop"}]}\n\n'
      );
    });
  });

  try {
    const client = new ModelClient(config([{
      name: 'mock-provider',
      baseUrl: `${mock.url}/v1/`,
      apiKey: 'test-secret',
      model: 'test-model',
    }]));

    const result = await client.chat([
      { role: 'user', content: 'Test prompt' },
    ]);

    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/v1/chat/completions');
    assert.equal(received.authorization, 'Bearer test-secret');
    assert.equal(received.contentType, 'application/json');
    assert.equal(received.body.model, 'test-model');
    assert.equal(received.body.stream, true);
    assert.deepEqual(received.body.messages, [
      { role: 'user', content: 'Test prompt' },
    ]);
    assert.deepEqual(received.body.stream_options, {
      include_usage: true,
    });

    assert.equal(result.message.content, 'Mock response');
    assert.equal(result.provider, 'mock-provider');
    assert.equal(result.model, 'test-model');
  } finally {
    await mock.close();
  }
});

test('ModelClient does not retry when the retry delay exceeds its shared deadline', async () => {
  let requestCount = 0;

  const mock = await mockServer((req, res) => {
    requestCount++;
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end('temporary unavailable');
  });

  try {
    const client = new ModelClient(config([{
      name: 'mock-provider',
      baseUrl: mock.url,
      apiKey: 'test-secret',
      model: 'test-model',
    }]));

    await assert.rejects(
      () => client.chat(
        [{ role: 'user', content: 'Test retry budget' }],
        [],
        { requestTimeoutMs: 1200 }
      ),
      /HTTP 503/
    );

    assert.equal(requestCount, 1);
  } finally {
    await mock.close();
  }
});

test('ModelClient does not give a fallback provider a fresh full timeout', async () => {
  let firstProviderRequests = 0;
  let fallbackProviderRequests = 0;

  const first = await mockServer((req, res) => {
    firstProviderRequests++;

    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('temporary unavailable');
    }, 850);
  });

  const fallback = await mockServer((req, res) => {
    fallbackProviderRequests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: { role: 'assistant', content: 'Fallback response' },
        finish_reason: 'stop',
      }],
    }));
  });

  try {
    const client = new ModelClient(config([
      {
        name: 'first-provider',
        baseUrl: first.url,
        apiKey: 'first-secret',
        model: 'first-model',
      },
      {
        name: 'fallback-provider',
        baseUrl: fallback.url,
        apiKey: 'fallback-secret',
        model: 'fallback-model',
      },
    ]));

    await assert.rejects(
      () => client.chat(
        [{ role: 'user', content: 'Test shared provider deadline' }],
        [],
        { requestTimeoutMs: 1200 }
      ),
      /HTTP 503/
    );

    assert.equal(firstProviderRequests, 1);
    assert.equal(fallbackProviderRequests, 0);
  } finally {
    await Promise.all([first.close(), fallback.close()]);
  }
});

test('ModelClient rejects malformed non-streaming tool calls', async () => {
  let requestCount = 0;
  const mock = await mockServer((req, res) => {
    requestCount++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'bad-call',
            type: 'function',
            function: { name: 'read_file' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }));
  });

  try {
    const client = new ModelClient(config([{
      name: 'mock-provider',
      baseUrl: mock.url,
      apiKey: 'test-secret',
      model: 'test-model',
    }]));

    await assert.rejects(
      () => client.chat([{ role: 'user', content: 'Test malformed tool call' }]),
      /malformed function tool call/,
    );
    assert.equal(requestCount, 1);
  } finally {
    await mock.close();
  }
});
