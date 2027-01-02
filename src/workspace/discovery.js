import { basename, extname } from 'node:path';
import { extractFileContent } from '../parsers/index.js';
import { log } from '../utils/log.js';
import { hashBuffer } from './snapshot.js';

const TEXT_EXTENSIONS = new Set([
  '.pdf', '.xlsx', '.xls', '.xlsm', '.xlsb', '.docx', '.dxf', '.ifc', '.step', '.stp', '.iges', '.igs',
  '.txt', '.md', '.log', '.yaml', '.yml', '.json', '.xml', '.html', '.htm', '.csv', '.tsv',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);
const RASTER_IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);

const REVISION_HINT = /final|rev(?:ision)?[\s._-]*[a-z0-9]+|errata|addendum|amendment|supersed|issued|latest|change[\s._-]*notice/i;
const MAX_DISCOVERY_FILES = 200;
const MAX_DISCOVERY_BYTES = 100 * 1024 * 1024;
const MAX_INVENTORY_ENTRIES = 1000;

export function mtimeToEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.abs(value) < 1e12 ? value * 1000 : value;
  }

  const raw = String(value ?? '').trim();
  if (!raw) return 0;

  // GNU stat -c '%y' emits: YYYY-MM-DD HH:mm:ss.nnnnnnnnn +/-ZZZZ.
  // Parse that format explicitly so nanosecond precision is preserved in
  // the snapshot string while JS uses milliseconds for sorting/display.
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?\s*([+-])(\d{2}):?(\d{2})$/.exec(raw);
  if (match) {
    const [, year, month, day, hour, minute, second, fraction = '', sign, offsetHour, offsetMinute] = match;
    const millis = Number(fraction.slice(0, 3).padEnd(3, '0'));
    const localAsUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), millis);
    const offset = (Number(offsetHour) * 60 + Number(offsetMinute)) * (sign === '+' ? 1 : -1);
    return localAsUtc - offset * 60_000;
  }

  const numeric = Number(raw);
  if (Number.isFinite(numeric)) return Math.abs(numeric) < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function revisionScore(path) {
  const name = basename(path);
  let score = REVISION_HINT.test(name) ? 100 : 0;
  if (/final/i.test(name)) score += 30;
  if (/errata|addendum|amendment|supersed/i.test(name)) score += 20;
  return score;
}

export async function discoverWorkspace(session, snapshot, config) {
  const files = [...snapshot.map.entries()].map(([path, meta]) => ({ path, ...meta, ext: extname(path).toLowerCase() }));
  const regularFiles = files.filter((file) => file.kind !== 'symlink');
  const revisionFiles = regularFiles.filter((file) => REVISION_HINT.test(file.path)).sort((a, b) =>
    revisionScore(b.path) - revisionScore(a.path)
      || mtimeToEpochMs(b.mtime) - mtimeToEpochMs(a.mtime)
      || a.path.localeCompare(b.path),
  );
  const ordered = [...regularFiles].sort((a, b) =>
    revisionScore(b.path) - revisionScore(a.path)
      || mtimeToEpochMs(b.mtime) - mtimeToEpochMs(a.mtime)
      || a.path.localeCompare(b.path),
  );
  const parsedFiles = [];
  const parseErrors = [];
  let discoveryFilesRead = 0;
  let discoveryBytesRead = 0;
  let skippedByFileLimit = 0;
  let skippedByByteLimit = 0;
  let skippedByFileSize = 0;
  const ocrBudget = { maxImages: 12, used: 0, skipped: 0 };
  const parsedImageCache = new Map();

  for (const file of ordered) {
    if (!TEXT_EXTENSIONS.has(file.ext)) continue;

    if (discoveryFilesRead >= MAX_DISCOVERY_FILES) {
      skippedByFileLimit += 1;
      continue;
    }

    if (file.size > 10 * 1024 * 1024) {
      skippedByFileSize += 1;
      parseErrors.push({ path: file.path, error: 'Over 10 MB per-file read limit; inspect via task tools.' });
      continue;
    }

    if (discoveryBytesRead + file.size > MAX_DISCOVERY_BYTES) {
      skippedByByteLimit += 1;
      continue;
    }

    discoveryFilesRead += 1;
    discoveryBytesRead += file.size;

    try {
      const { buffer, truncated } = await session.readFile(file.path);
      const parsed = await extractFileContent(file.path, buffer, {
        maxChars: RASTER_IMAGE_EXTENSIONS.has(file.ext)
          ? config.maxFileContextChars * 2
          : config.maxFileContextChars,
        enableOcr: config.enableOcr,
        ocrBudget,
      });
      if (truncated) {
        parsed.truncated = true;
        parsed.parseError = parsed.parseError || 'File read was truncated by the task protocol limit.';
      }
      if (RASTER_IMAGE_EXTENSIONS.has(file.ext)) {
        parsed.source_hash = hashBuffer(buffer);

        if (!truncated && !parsed.truncated) {
          parsedImageCache.set(file.path, {
            source_hash: parsed.source_hash,
            parsed,
          });
        }
      }

      parsedFiles.push(parsed);
      if (parsed.parseError) parseErrors.push({ path: file.path, error: parsed.parseError });
    } catch (error) {
      parseErrors.push({ path: file.path, error: error.message });
    }
  }

  const skippedSummary = [];
  if (skippedByFileLimit) skippedSummary.push(`${skippedByFileLimit} supported files skipped after the ${MAX_DISCOVERY_FILES}-file discovery limit`);
  if (skippedByByteLimit) skippedSummary.push(`${skippedByByteLimit} supported files skipped because the ${Math.round(MAX_DISCOVERY_BYTES / 1024 / 1024)} MB aggregate read budget would be exceeded`);
  if (skippedByFileSize) skippedSummary.push(`${skippedByFileSize} files skipped because they exceed the 10 MB per-file read limit`);
  if (skippedSummary.length) {
    parseErrors.push({
      path: '[workspace discovery budget]',
      error: skippedSummary.join('; ') + '. Use task tools to inspect omitted files. Revision candidates were prioritized, but discovery is incomplete.',
    });
  }

  const inventoryEntries = files.slice(0, MAX_INVENTORY_ENTRIES);
  const inventory = [
    ...inventoryEntries.map((file) => `${file.path}\t${file.size} bytes\tsha256:${file.hash.slice(0, 12)}`),
    ...(files.length > inventoryEntries.length
      ? [`[${files.length - inventoryEntries.length} additional workspace entries omitted from this inventory preview]`]
      : []),
  ].join('\n');
  const revisionText = revisionFiles.length
    ? revisionFiles.map((file, index) => {
      const timestamp = mtimeToEpochMs(file.mtime);
      const readableTime = timestamp > 0 ? new Date(timestamp).toISOString() : 'unknown';
      return `${index + 1}. ${file.path} (mtime ${readableTime})`;
    }).join('\n')
    : 'No obvious revision/errata filename detected. Review document contents for revision dates and supersession statements.';
  const contextParts = [
    'WORKSPACE INVENTORY (regular files and symlinks; .git and node_modules excluded):', inventory,
    '\nREVISION-CANDIDATE FILES (filename heuristic only; determine true precedence from document content):', revisionText,
    '\nEXTRACTED FILE CONTENTS:',
    ...parsedFiles.map((file) => `\n### ${file.path}\n${file.text || '[No text extracted]'}${file.parseError ? `\n[Parser warning: ${file.parseError}]` : ''}`),
    ...(parseErrors.length ? [`\nFILES NOT FULLY PARSED:\n${parseErrors.map((e) => `- ${e.path}: ${e.error}`).join('\n')}`] : []),
  ];
  let context = contextParts.join('\n');
  if (context.length > config.maxContextChars) {
    const first = context.slice(0, Math.floor(config.maxContextChars * 0.65));
    const last = context.slice(-Math.floor(config.maxContextChars * 0.33));
    context = `${first}\n\n[Context clipped. Use read_file/exec/MCP to inspect omitted source files.]\n\n${last}`;
  }
  log.info('Workspace discovery completed', {
    file_count: files.length,
    parsed_count: parsedFiles.length,
    discovery_bytes_read: discoveryBytesRead,
    skipped_by_file_limit: skippedByFileLimit,
    skipped_by_byte_limit: skippedByByteLimit,
    skipped_by_file_size: skippedByFileSize,
    revision_candidates: revisionFiles.length,
    parse_warnings: parseErrors.length,
  });
  return {
    files,
    parsedFiles,
    parsedImageCache,
    parseErrors,
    revisionFiles,
    ocrBudget,
    context,
    discovery: {
      files_read: discoveryFilesRead,
      bytes_read: discoveryBytesRead,
      skipped_by_file_limit: skippedByFileLimit,
      skipped_by_byte_limit: skippedByByteLimit,
      skipped_by_file_size: skippedByFileSize,
      incomplete: skippedByFileLimit > 0 || skippedByByteLimit > 0 || skippedByFileSize > 0,
    },
  };
}

export async function readTaskFile(
  session,
  path,
  config,
  ocrBudget,
  discovery = null
) {
  const { buffer, size, truncated } = await session.readFile(path);
  const ext = extname(path).toLowerCase();
  const isRaster = RASTER_IMAGE_EXTENSIONS.has(ext);
  const sourceHash = isRaster ? hashBuffer(buffer) : null;

  if (isRaster && !truncated && discovery) {
    const cached = discovery.parsedImageCache?.get(path);

    if (
      cached?.source_hash === sourceHash &&
      cached.parsed &&
      !cached.parsed.truncated
    ) {
      return {
        ...cached.parsed,
        size,
        transportTruncated: false,
        extractionTruncated: false,
        truncated: false,
        reused_image_parse: true,
      };
    }

    const discovered = (discovery.parsedFiles || []).find(
      item =>
        item.path === path &&
        item.source_hash === sourceHash &&
        !item.truncated
    );

    if (discovered) {
      if (!(discovery.parsedImageCache instanceof Map)) {
        discovery.parsedImageCache = new Map();
      }

      discovery.parsedImageCache.set(path, {
        source_hash: sourceHash,
        parsed: discovered,
      });

      return {
        ...discovered,
        size,
        transportTruncated: false,
        extractionTruncated: false,
        truncated: false,
        reused_image_parse: true,
      };
    }
  }

  const parsed = await extractFileContent(path, buffer, {
    maxChars: config.maxFileContextChars * 2,
    enableOcr: config.enableOcr,
    ocrBudget,
  });

  if (isRaster && !truncated && !parsed.truncated && discovery) {
    if (!(discovery.parsedImageCache instanceof Map)) {
      discovery.parsedImageCache = new Map();
    }

    discovery.parsedImageCache.set(path, {
      source_hash: sourceHash,
      parsed,
    });
  }

  const transportTruncated = Boolean(truncated);
  const extractionTruncated = Boolean(parsed.truncated);

  return {
    ...parsed,
    size,
    transportTruncated,
    extractionTruncated,
    truncated: transportTruncated || extractionTruncated,
  };
}
