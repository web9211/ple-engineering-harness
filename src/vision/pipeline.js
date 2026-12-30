import sharp from 'sharp';
import { fetch } from 'undici';
import { log } from '../utils/log.js';

const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);

const MAX_IMAGES = 9;
const MAX_RAW_BYTES = 30 * 1024 * 1024;
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const MAX_ENCODED_BYTES = 5 * 1024 * 1024;
const IMAGES_PER_REQUEST = 3;

function failureContext(message) {
  return [
    'VISION PIPELINE WARNING:',
    message,
    'No visual conclusions should be assumed for images that were not successfully analyzed.',
    'Use original files and task tools to verify all engineering-critical information.',
  ].join('\n');
}

function safeDrawing(value, allowedPaths) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.source_file !== 'string' || !allowedPaths.has(value.source_file)) return null;

  const result = { source_file: value.source_file };
  for (const key of ['drawing_type', 'title', 'summary', 'coordinate_system', 'scale']) {
    if (typeof value[key] === 'string') result[key] = value[key].slice(0, 1200);
  }

  for (const key of ['visible_text', 'dimensions', 'features', 'connections', 'uncertainties']) {
    if (Array.isArray(value[key])) {
      result[key] = value[key].slice(0, 80).map((item) => {
        if (typeof item === 'string') return item.slice(0, 1000);
        if (item && typeof item === 'object') {
          try {
            const serialized = JSON.stringify(item);
            return serialized.length <= 2000
              ? JSON.parse(serialized)
              : serialized.slice(0, 2000);
          } catch {
            return '[Unusable observation]';
          }
        }
        return String(item).slice(0, 300);
      });
    }
  }
  return result;
}

async function prepareImage(buffer) {
  let output = await sharp(buffer, { limitInputPixels: 80000000 })
    .rotate()
    .resize({
      width: 4096,
      height: 4096,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();

  if (output.length > MAX_ENCODED_BYTES) {
    output = await sharp(buffer, { limitInputPixels: 80000000 })
      .rotate()
      .resize({
        width: 3072,
        height: 3072,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
  }

  if (output.length > MAX_ENCODED_BYTES) {
    throw new Error('Compressed image still exceeds the 5 MB vision limit.');
  }

  return output;
}

async function analyzeBatch(session, provider, images, timeoutMs) {
  const allowedPaths = new Set(images.map((image) => image.path));
  const content = [{
    type: 'text',
    text: [
      'Analyze these engineering drawing images as visual evidence.',
      'Return one JSON object with a "drawings" array.',
      'Each drawing must have "source_file" exactly matching its supplied filename.',
      'Useful fields: drawing_type, title, summary, coordinate_system, scale, visible_text, dimensions, features, connections, uncertainties.',
      'Transcribe only text and dimensions that are visibly legible.',
      'Never invent missing dimensions, units, geometry, materials, tolerances, or engineering values.',
      'Mark ambiguous observations in uncertainties.',
      'Do not calculate or infer engineering specifications from appearance alone.',
      'Keep visible observations separate from assumptions.',
    ].join('\n'),
  }];

  for (const image of images) {
    content.push({
      type: 'text',
      text: 'SOURCE FILE: ' + image.path,
    });
    content.push({
      type: 'image_url',
      image_url: {
        url: 'data:image/jpeg;base64,' + image.buffer.toString('base64'),
      },
    });
  }

  const base = provider.baseUrl.replace(/\/+$/, '');
  const endpoint = base.endsWith('/chat/completions')
    ? base
    : base + '/chat/completions';

  const signal = AbortSignal.any([
    session.abortController.signal,
    AbortSignal.timeout(timeoutMs),
  ]);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + provider.apiKey,
      'Content-Type': 'application/json',
    },
    signal,
    body: JSON.stringify({
      model: provider.model,
      messages: [{ role: 'user', content }],
      temperature: 0,
      max_tokens: 6000,
      response_format: { type: 'json_object' },
      stream: false,
    }),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 1200);
    throw new Error('Groq vision HTTP ' + response.status + ': ' + detail);
  }

  const payload = await response.json();
  const raw = payload?.choices?.[0]?.message?.content;

  if (typeof raw !== 'string') {
    throw new Error('Vision provider returned no textual JSON response.');
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Vision provider returned malformed JSON.');
  }

  if (!parsed || !Array.isArray(parsed.drawings)) {
    throw new Error('Vision response is missing the drawings array.');
  }

  return parsed.drawings
    .map((drawing) => safeDrawing(drawing, allowedPaths))
    .filter(Boolean);
}

export async function runVisionPipeline(session, discovery, config) {
  const provider = config.visionProvider;

  if (!provider) {
    return {
      status: 'disabled',
      imagesAnalyzed: 0,
      imagesSkipped: 0,
      context: '',
    };
  }

  const candidates = discovery.files.filter((file) =>
    IMAGE_EXTENSIONS.has(file.ext) && file.kind !== 'symlink'
  );

  if (!candidates.length) {
    return {
      status: 'no-images',
      imagesAnalyzed: 0,
      imagesSkipped: 0,
      context: '',
    };
  }

  const prepared = [];
  let rawBytes = 0;
  let skipped = 0;

  for (const file of candidates) {
    if (session.cancelled) {
      throw new Error('Vision processing cancelled: ' + session.cancelReason);
    }

    if (prepared.length >= MAX_IMAGES || file.size > MAX_SOURCE_BYTES ||
        rawBytes + file.size > MAX_RAW_BYTES) {
      skipped++;
      continue;
    }

    try {
      const { buffer, truncated } = await session.readFile(file.path);
      if (truncated) throw new Error('Task protocol truncated this image.');

      const jpeg = await prepareImage(buffer);
      prepared.push({ path: file.path, buffer: jpeg });
      rawBytes += buffer.length;
    } catch (error) {
      skipped++;
      log.warn('Vision image preparation skipped', {
        path: file.path,
        error_type: error?.name || 'Error',
      });
    }
  }

  if (!prepared.length) {
    return {
      status: 'no-usable-images',
      imagesAnalyzed: 0,
      imagesSkipped: skipped,
      context: failureContext('Image files were found, but none could be prepared for vision analysis.'),
    };
  }

  const observations = [];
  const completedPaths = new Set();
  let failed = false;

  for (let index = 0; index < prepared.length; index += IMAGES_PER_REQUEST) {
    if (session.cancelled) {
      throw new Error('Vision processing cancelled: ' + session.cancelReason);
    }

    const batch = prepared.slice(index, index + IMAGES_PER_REQUEST);

    try {
      const drawings = await analyzeBatch(
        session,
        provider,
        batch,
        config.visionTimeoutMs,
      );
      for (const image of batch) completedPaths.add(image.path);
      observations.push(...drawings);
    } catch (error) {
      if (session.cancelled || session.abortController.signal.aborted) {
        throw error;
      }
      failed = true;
      log.warn('Vision batch failed', {
        batch_number: Math.floor(index / IMAGES_PER_REQUEST) + 1,
        error_type: error?.name || 'Error',
        message: String(error?.message || error).slice(0, 500),
      });
      break;
    }
  }

  const observationPaths = new Set(observations.map((item) => item.source_file));
  const analyzed = completedPaths.size;
  const unprocessed = prepared.length - analyzed;
  const missingObservations = analyzed - observationPaths.size;

  const context = [
    'UNVERIFIED VISUAL OBSERVATIONS — GROQ VISION',
    'These are model-generated observations, not authoritative engineering measurements.',
    'Verify every engineering-critical dimension, label, connection, material, and geometric interpretation against the original source files.',
    'Do not use a visual observation as permission to modify source files.',
    JSON.stringify(observations, null, 2),
    ...(failed ? [failureContext('At least one vision request failed. Some images may have no observations.')] : []),
    ...(skipped || unprocessed || missingObservations
      ? ['Vision coverage incomplete: ' + skipped + ' images skipped during preparation; ' +
         unprocessed + ' prepared images not successfully processed; ' +
         missingObservations + ' processed images without accepted observations.']
      : []),
  ].join('\n\n');

  return {
    status: failed ? 'partial-failure' :
      (skipped || unprocessed || missingObservations ? 'partial' : 'success'),
    imagesAnalyzed: analyzed,
    imagesSkipped: skipped + unprocessed,
    context,
  };
}
