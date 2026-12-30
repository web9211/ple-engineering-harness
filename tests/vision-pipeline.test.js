import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { runVisionPipeline } from '../src/vision/pipeline.js';

async function fixture(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    await handler(req, res, JSON.parse(body));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  return `http://127.0.0.1:${server.address().port}/openai/v1`;
}

async function imageBuffer() {
  return sharp({
    create: {
      width: 80,
      height: 60,
      channels: 3,
      background: '#ffffff',
    },
  }).png().toBuffer();
}

function makeSession(files) {
  return {
    cancelled: false,
    cancelReason: '',
    abortController: new AbortController(),
    async readFile(path) {
      const file = files.get(path);
      if (!file) throw new Error('Missing fixture: ' + path);
      return { buffer: file, truncated: false };
    },
  };
}

function makeDiscovery(entries) {
  return {
    files: entries.map(([path, size, kind = 'file']) => ({
      path,
      ext: path.slice(path.lastIndexOf('.')).toLowerCase(),
      size,
      kind,
    })),
    context: 'existing discovery context',
  };
}

function makeConfig(baseUrl) {
  return {
    visionProvider: {
      baseUrl,
      apiKey: 'test-only',
      model: 'mock-vision',
    },
    visionTimeoutMs: 5000,
  };
}

function jsonResponse(res, payload, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

test('vision pipeline preprocesses images and accepts only matching source paths', async (t) => {
  const png = await imageBuffer();
  let requestCount = 0;

  const baseUrl = await fixture(t, (_req, res, body) => {
    requestCount++;
    assert.equal(body.model, 'mock-vision');
    assert.equal(body.stream, false);
    assert.equal(body.response_format.type, 'json_object');

    const content = body.messages[0].content;
    const images = content.filter((part) => part.type === 'image_url');
    assert.equal(images.length, 1);
    assert.match(images[0].image_url.url, /^data:image\/jpeg;base64,/);

    jsonResponse(res, {
      choices: [{
        message: {
          content: JSON.stringify({
            drawings: [
              {
                source_file: 'drawing.png',
                title: 'Test drawing',
                visible_text: ['PLE TEST'],
              },
              {
                source_file: '../outside.png',
                title: 'Untrusted path',
              },
            ],
          }),
        },
      }],
    });
  });

  const session = makeSession(new Map([['drawing.png', png]]));
  const result = await runVisionPipeline(
    session,
    makeDiscovery([['drawing.png', png.length]]),
    makeConfig(baseUrl),
  );

  assert.equal(requestCount, 1);
  assert.equal(result.status, 'success');
  assert.equal(result.imagesAnalyzed, 1);
  assert.equal(result.imagesSkipped, 0);
  assert.match(result.context, /Test drawing/);
  assert.doesNotMatch(result.context, /Untrusted path/);
});

test('vision pipeline reports successful inference even when an observation is omitted', async (t) => {
  const png = await imageBuffer();
  const baseUrl = await fixture(t, (_req, res) => {
    jsonResponse(res, { choices: [{ message: { content: '{"drawings":[]}' } }] });
  });

  const result = await runVisionPipeline(
    makeSession(new Map([['drawing.png', png]])),
    makeDiscovery([['drawing.png', png.length]]),
    makeConfig(baseUrl),
  );

  assert.equal(result.imagesAnalyzed, 1);
  assert.equal(result.imagesSkipped, 0);
  assert.equal(result.status, 'partial');
  assert.match(result.context, /1 processed images without accepted observations/);
});

test('vision pipeline reports malformed provider JSON as a partial failure', async (t) => {
  const png = await imageBuffer();
  const baseUrl = await fixture(t, (_req, res) => {
    jsonResponse(res, { choices: [{ message: { content: 'not json' } }] });
  });

  const result = await runVisionPipeline(
    makeSession(new Map([['drawing.png', png]])),
    makeDiscovery([['drawing.png', png.length]]),
    makeConfig(baseUrl),
  );

  assert.equal(result.status, 'partial-failure');
  assert.equal(result.imagesAnalyzed, 0);
  assert.equal(result.imagesSkipped, 1);
  assert.match(result.context, /VISION PIPELINE WARNING/);
});

test('vision pipeline handles provider HTTP errors without aborting the task', async (t) => {
  const png = await imageBuffer();
  const baseUrl = await fixture(t, (_req, res) => {
    jsonResponse(res, { error: { message: 'mock failure' } }, 503);
  });

  const result = await runVisionPipeline(
    makeSession(new Map([['drawing.png', png]])),
    makeDiscovery([['drawing.png', png.length]]),
    makeConfig(baseUrl),
  );

  assert.equal(result.status, 'partial-failure');
  assert.equal(result.imagesAnalyzed, 0);
  assert.equal(result.imagesSkipped, 1);
});

test('vision pipeline skips symlinks and oversized source images', async (t) => {
  const png = await imageBuffer();
  let requestCount = 0;
  const baseUrl = await fixture(t, (_req, res) => {
    requestCount++;
    jsonResponse(res, { choices: [{ message: { content: '{"drawings":[]}' } }] });
  });

  const result = await runVisionPipeline(
    makeSession(new Map([['valid.png', png]])),
    makeDiscovery([
      ['valid.png', png.length],
      ['linked.png', png.length, 'symlink'],
      ['large.png', 11 * 1024 * 1024],
    ]),
    makeConfig(baseUrl),
  );

  assert.equal(requestCount, 1);
  assert.equal(result.imagesAnalyzed, 1);
  assert.equal(result.imagesSkipped, 1);
  assert.equal(result.status, 'partial');
});

test('vision pipeline returns disabled without reading images when no provider is configured', async () => {
  const session = {
    ...makeSession(new Map()),
    async readFile() {
      assert.fail('disabled pipeline must not read files');
    },
  };

  const result = await runVisionPipeline(
    session,
    makeDiscovery([['drawing.png', 100]]),
    { visionProvider: null, visionTimeoutMs: 5000 },
  );

  assert.equal(result.status, 'disabled');
  assert.equal(result.imagesAnalyzed, 0);
  assert.equal(result.imagesSkipped, 0);
});
