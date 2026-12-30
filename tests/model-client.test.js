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
    modelTimeoutMs: 10000,
    modelMaxTokens: 1024,
    ...overrides,
  };
}

function successfulResponse(res, content = 'Mock response') {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{
      message: { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    usage: { total_tokens: 5 },
  }));
}

function provider(url) {
  return {
    name: 'groq',
    baseUrl: url,
    apiKey: 'test-secret',
    model: 'openai/gpt-oss-120b',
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
      res.end('data: {"choices":[{"delta":{"content":"Mock response"},"finish_reason":"stop"}]}\n\n');
    });
  });

  try {
    const client = new ModelClient(config([provider(`${mock.url}/v1/`)]));
    const result = await client.chat([{ role: 'user', content: 'Test prompt' }]);

    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/v1/chat/completions');
    assert.equal(received.authorization, 'Bearer test-secret');
    assert.equal(received.contentType, 'application/json');
    assert.equal(received.body.model, 'openai/gpt-oss-120b');
    assert.equal(received.body.stream, true);
    assert.deepEqual(received.body.messages, [{ role: 'user', content: 'Test prompt' }]);
    assert.deepEqual(received.body.stream_options, { include_usage: true });
    assert.equal(result.message.content, 'Mock response');
    assert.equal(result.provider, 'groq');
    assert.equal(result.model, 'openai/gpt-oss-120b');
  } finally {
    await mock.close();
  }
});

test('ModelClient retries a temporary 429 on the same Groq provider', async () => {
  let requestCount = 0;
  const mock = await mockServer((req, res) => {
    requestCount++;
    if (requestCount === 1) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '0',
        'x-ratelimit-remaining-requests': '50',
        'x-ratelimit-remaining-tokens': '7000',
        'x-ratelimit-reset-requests': '18h',
        'x-ratelimit-reset-tokens': '20s',
      });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
      return;
    }
    successfulResponse(res, 'Recovered after temporary throttling');
  });

  try {
    const client = new ModelClient(config([provider(mock.url)], {
      modelRetryWaitsMs: [0, 0],
    }));
    const result = await client.chat([{ role: 'user', content: 'Test same-provider retry' }]);
    assert.equal(result.message.content, 'Recovered after temporary throttling');
    assert.equal(requestCount, 2);
    assert.deepEqual(client.providerNames, ['groq']);
  } finally {
    await mock.close();
  }
});

test('ModelClient stops immediately when Groq daily request quota is exhausted', async () => {
  let requestCount = 0;
  const mock = await mockServer((req, res) => {
    requestCount++;
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '1',
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-remaining-tokens': '7000',
      'x-ratelimit-reset-requests': '18h',
      'x-ratelimit-reset-tokens': '20s',
    });
    res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
  });

  try {
    const client = new ModelClient(config([provider(mock.url)], {
      modelRetryWaitsMs: [0, 0, 0],
    }));
    await assert.rejects(
      () => client.chat([{ role: 'user', content: 'Test daily quota stop' }]),
      (error) => error.code === 'DAILY_QUOTA_EXHAUSTED'
        && error.name === 'DailyQuotaExceededError'
        && error.remainingRequests === 0
    );
    assert.equal(requestCount, 1);
  } finally {
    await mock.close();
  }
});

test('ModelClient retries transient server failures within the shared deadline', async () => {
  let requestCount = 0;
  const mock = await mockServer((req, res) => {
    requestCount++;
    if (requestCount === 1) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('temporary unavailable');
      return;
    }
    successfulResponse(res, 'Recovered after server error');
  });

  try {
    const client = new ModelClient(config([provider(mock.url)], {
      modelRetryWaitsMs: [0, 0],
    }));
    const result = await client.chat(
      [{ role: 'user', content: 'Test transient retry' }],
      [],
      { requestTimeoutMs: 5000 },
    );
    assert.equal(result.message.content, 'Recovered after server error');
    assert.equal(requestCount, 2);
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
    const client = new ModelClient(config([provider(mock.url)], {
      modelRetryWaitsMs: [5000, 15000],
    }));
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

test('ModelClient rejects multiple configured providers instead of enabling failover', () => {
  assert.throws(
    () => new ModelClient(config([
      provider('https://groq.example/v1'),
      { ...provider('https://other.example/v1'), name: 'fallback' },
    ])),
    /exactly one configured model provider/
  );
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
    const client = new ModelClient(config([provider(mock.url)]));
    await assert.rejects(
      () => client.chat([{ role: 'user', content: 'Test malformed tool call' }]),
      /malformed function tool call/,
    );
    assert.equal(requestCount, 1);
  } finally {
    await mock.close();
  }
});
