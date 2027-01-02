import test from 'node:test';
import assert from 'node:assert/strict';

import { extractFileContent } from '../src/parsers/index.js';
import { getConfig } from '../src/config.js';

test('raster parser failures never expose printable binary previews', async () => {
  const marker = 'UNIQUE_RASTER_BINARY_MARKER_0123456789';
  const oversizedImage = Buffer.alloc(10 * 1024 * 1024 + 1, 0x41);
  oversizedImage.write(marker, 0, 'utf8');

  const result = await extractFileContent(
    'broken.png',
    oversizedImage,
    { enableOcr: true },
  );

  assert.match(result.parseError || '', /10 MB/i);
  assert.match(result.text, /Image parser failed:/);
  assert.doesNotMatch(result.text, /UNIQUE_RASTER_BINARY_MARKER_0123456789/);
  assert.doesNotMatch(result.text, /Printable preview/);
});

test('Groq credentials alone cannot enable remote vision', () => {
  const keys = [
    'MODEL_BASE_URL',
    'OPENAI_BASE_URL',
    'MODEL_API_KEY',
    'OPENAI_API_KEY',
    'GROQ_API_KEY',
    'GROQ_BASE_URL',
    'GROQ_VISION_MODEL',
    'ENABLE_REMOTE_VISION',
  ];

  const previous = new Map(keys.map((key) => [key, process.env[key]]));

  try {
    for (const key of keys) delete process.env[key];

    process.env.GROQ_API_KEY = 'test-groq-key';
    process.env.ENABLE_REMOTE_VISION = '0';
    assert.equal(getConfig().visionProvider, null);

    process.env.ENABLE_REMOTE_VISION = 'true';
    assert.equal(getConfig().visionProvider, null);

    process.env.ENABLE_REMOTE_VISION = '1';
    const provider = getConfig().visionProvider;

    assert.ok(provider);
    assert.equal(provider.name, 'groq-vision');
    assert.equal(provider.apiKey, 'test-groq-key');
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
