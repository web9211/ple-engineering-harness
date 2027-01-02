import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

import { discoverWorkspace, readTaskFile } from '../src/workspace/discovery.js';
import { AgentLoop } from '../src/agent/loop.js';
import { hashBuffer } from '../src/workspace/snapshot.js';

async function makePng() {
  return sharp({
    create: {
      width: 32,
      height: 32,
      channels: 3,
      background: '#ffffff',
    },
  }).png().toBuffer();
}

function makeLoop(discovery) {
  return new AgentLoop({
    model: {},
    session: {
      task: { instruction: 'Read drawing.png' },
      workdir: '/workspace',
    },
    config: {
      maxAgentTurns: 48,
      maxFileContextChars: 12000,
      enableOcr: true,
      modelTimeoutMs: 1000,
    },
    discovery,
    baseline: { map: new Map() },
    mcpBridge: null,
  });
}

test('discovery stores the hash of parsed raster image bytes', async () => {
  const image = await makePng();
  const hash = hashBuffer(image);

  const result = await discoverWorkspace(
    {
      async readFile(path) {
        assert.equal(path, 'drawing.png');
        return { buffer: image, truncated: false };
      },
    },
    {
      map: new Map([
        ['drawing.png', {
          hash,
          size: image.length,
          mtime: '2027-01-02T12:00:00.000Z',
          kind: 'file',
        }],
      ]),
    },
    {
      maxFileContextChars: 12000,
      maxContextChars: 40000,
      enableOcr: false,
    },
  );

  assert.equal(result.parsedFiles.length, 1);
  assert.equal(result.parsedFiles[0].source_hash, hash);
});

test('read_file parsing reuses unchanged discovery OCR without consuming budget again', async () => {
  const image = await makePng();
  const ocrBudget = { maxImages: 12, used: 1, skipped: 0 };

  const cached = {
    path: 'drawing.png',
    text: 'cached OCR drawing labels',
    source_hash: hashBuffer(image),
    structured: null,
    truncated: false,
  };

  const loop = makeLoop({
    context: '',
    parsedFiles: [cached],
    ocrBudget,
  });

  const result = await loop.parseFile('drawing.png', image);

  assert.equal(result.text, cached.text);
  assert.equal(result.reused_discovery, true);
  assert.deepEqual(ocrBudget, { maxImages: 12, used: 1, skipped: 0 });
});

test('changed image bytes do not reuse stale discovery OCR', async () => {
  const original = await makePng();
  const changed = Buffer.from('changed image bytes');

  const cached = {
    path: 'drawing.png',
    text: 'stale OCR must not be reused',
    source_hash: hashBuffer(original),
  };

  const loop = makeLoop({
    context: '',
    parsedFiles: [cached],
    ocrBudget: { maxImages: 12, used: 0, skipped: 0 },
  });

  const result = await loop.parseFile('drawing.png', changed);

  assert.notEqual(result.reused_discovery, true);
  assert.notEqual(result.text, cached.text);
});


test('AgentLoop caches its first local image parse for later reads', async () => {
  const image = await makePng();
  const ocrBudget = { maxImages: 12, used: 0, skipped: 0 };

  const discovery = {
    context: '',
    parsedFiles: [],
    parsedImageCache: new Map(),
    ocrBudget,
  };

  const loop = makeLoop(discovery);

  const first = await loop.parseFile('drawing.png', image);
  const second = await loop.parseFile('drawing.png', image);

  assert.equal(
    discovery.parsedImageCache.get('drawing.png').source_hash,
    hashBuffer(image)
  );

  assert.equal(second.reused_discovery, true);
  assert.equal(second.text, first.text);

  assert.deepEqual(ocrBudget, {
    maxImages: 12,
    used: 1,
    skipped: 0,
  });
});

test('readTaskFile reuses matching shared image parse without consuming OCR budget', async () => {
  const image = await makePng();
  const sourceHash = hashBuffer(image);
  const ocrBudget = { maxImages: 12, used: 1, skipped: 0 };

  let reads = 0;

  const cached = {
    path: 'drawing.png',
    text: 'cached drawing labels',
    source_hash: sourceHash,
    truncated: false,
  };

  const discovery = {
    parsedFiles: [cached],
    parsedImageCache: new Map([
      ['drawing.png', {
        source_hash: sourceHash,
        parsed: cached,
      }],
    ]),
  };

  const result = await readTaskFile(
    {
      async readFile() {
        reads++;
        return {
          buffer: image,
          size: image.length,
          truncated: false,
        };
      },
    },
    'drawing.png',
    {
      maxFileContextChars: 12000,
      enableOcr: true,
    },
    ocrBudget,
    discovery,
  );

  assert.equal(reads, 1);
  assert.equal(result.text, cached.text);
  assert.equal(result.reused_image_parse, true);
  assert.equal(result.transportTruncated, false);
  assert.equal(result.extractionTruncated, false);

  assert.deepEqual(ocrBudget, {
    maxImages: 12,
    used: 1,
    skipped: 0,
  });
});
