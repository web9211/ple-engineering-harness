import { extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../utils/log.js';
import sharp from 'sharp';

function clip(text, maxChars = 12000) {
  const value = String(text || '').replace(/\u0000/g, '').trim();
  if (value.length <= maxChars) {
    return {
      text: value,
      truncated: false,
      source_chars: value.length,
      returned_chars: value.length,
    };
  }

  const half = Math.floor(maxChars / 2);
  const clipped = `${value.slice(0, half)}\n\n[... extracted content clipped ...]\n\n${value.slice(-half)}`;

  return {
    text: clipped,
    truncated: true,
    source_chars: value.length,
    returned_chars: clipped.length,
  };
}

export function parseCsv(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let cell = '';
  let state = 'start';

  function endField() {
    row.push(cell);
    cell = '';
    state = 'start';
  }

  function endRow() {
    endField();
    if (row.some((value) => value !== '')) rows.push(row);
    row = [];
  }

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (state === 'quoted') {
      if (char === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          state = 'afterQuote';
        }
      } else {
        cell += char;
      }
      continue;
    }

    if (state === 'afterQuote') {
      if (char === delimiter) {
        endField();
      } else if (char === '\n' || char === '\r') {
        if (char === '\r' && text[i + 1] === '\n') i++;
        endRow();
      } else {
        throw new Error('CSV contains unexpected characters after a closing quote');
      }
      continue;
    }

    if (char === '"') {
      if (state !== 'start') {
        throw new Error('CSV contains a quote inside an unquoted field');
      }
      state = 'quoted';
    } else if (char === delimiter) {
      endField();
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else {
      cell += char;
      state = 'unquoted';
    }
  }

  if (state === 'quoted') {
    throw new Error('CSV contains an unterminated quoted field');
  }

  row.push(cell);
  if (row.some((value) => value !== '')) rows.push(row);

  return rows;
}

async function parsePdf(buffer) {
  const mod = await import('pdf-parse');
  const Parser = mod.PDFParse || mod.default?.PDFParse;
  if (!Parser) throw new Error('pdf-parse PDFParse class was not exported');
  const parser = new Parser({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text || '';
  } finally {
    await parser.destroy?.();
  }
}

async function parseWorkbook(buffer) {
  const mod = await import('xlsx');
  const XLSX = mod.default?.read ? mod.default : mod;

  const MAX_SHEETS = 20;
  const MAX_ROWS = 300;

  // Read workbook metadata first, without parsing worksheet contents.
  const metadata = XLSX.read(buffer, {
    type: 'buffer',
    bookSheets: true,
  });

  const allSheetNames = metadata.SheetNames || [];
  const selectedNames = allSheetNames.slice(0, MAX_SHEETS);
  const omittedSheets = Math.max(0, allSheetNames.length - selectedNames.length);

  // Parse only the selected worksheets and a bounded number of rows.
  const workbook = selectedNames.length
    ? XLSX.read(buffer, {
        type: 'buffer',
        sheets: selectedNames,
        sheetRows: MAX_ROWS,
        cellFormula: true,
        cellText: true,
        cellDates: true,
      })
    : { SheetNames: [], Sheets: {} };

  const sheets = {};
  const blocks = [];
  const omittedBySheet = {};
  let omittedRows = 0;

  for (const name of selectedNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;

    const originalRef = sheet['!fullref'] || sheet['!ref'];
    if (originalRef) {
      const range = XLSX.utils.decode_range(originalRef);
      const totalRows = range.e.r - range.s.r + 1;
      const omitted = Math.max(0, totalRows - MAX_ROWS);

      if (omitted > 0) {
        omittedBySheet[name] = omitted;
        omittedRows += omitted;
      }
    }

    const rows = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      raw: true,
      defval: null,
      blankrows: false,
    });

    sheets[name] = { rows, cells: sheet };

    blocks.push(
      `## Sheet: ${name}\n${rows.map((r) =>
        r.map((v) => v == null ? '' : String(v)).join(' | ')
      ).join('\n')}`
    );
  }

  return {
    text: blocks.join('\n\n'),
    structured: {
      kind: 'xlsx',
      sheets,
      omitted_sheets: omittedSheets,
    },
    omitted_rows: omittedRows,
    omitted_by_sheet: omittedBySheet,
    omitted_sheets: omittedSheets,
  };
}

async function parseDocx(buffer) {
  const mammoth = await import('mammoth');
  const api = mammoth.default || mammoth;
  const result = await api.extractRawText({ buffer });
  return result.value || '';
}

async function parseDxf(buffer) {
  const mod = await import('dxf-parser');
  const DxfParser = mod.DxfParser || mod.default?.DxfParser || mod.default;
  const parser = new DxfParser();
  const dxf = parser.parseSync(buffer.toString('utf8'));
  const entities = dxf.entities || [];
  const layers = (dxf.tables?.layer?.layers || []).map((layer) => layer.name).filter(Boolean);
  return [
    `DXF entities: ${entities.length}`,
    `Layers: ${layers.join(', ') || 'none detected'}`,
    ...entities.slice(0, 250).map((entity, index) => `${index + 1}. ${entity.type || 'ENTITY'} layer=${entity.layer || ''} ${JSON.stringify(entity).slice(0, 500)}`),
    ...(entities.length > 250 ? [`[TRUNCATED: showing 250 of ${entities.length} DXF entities]`] : []),
  ].join('\n');
}

async function parseIfc(buffer) {
  const mod = await import('web-ifc');
  const IfcAPI = mod.IfcAPI || mod.default?.IfcAPI;
  if (!IfcAPI) throw new Error('web-ifc IfcAPI export unavailable');
  const api = new IfcAPI();
  await api.Init();
  let modelID;
  try {
    modelID = api.OpenModel(new Uint8Array(buffer));
    const schema = api.GetModelSchema?.(modelID) || 'IFC';
    const lines = [];
    const getIDs = api.GetAllLineIDs?.(modelID);
    const count = getIDs?.size?.() ?? 0;
    lines.push(`IFC schema: ${schema}; entity count: ${count}`);
    if (getIDs) {
      const limit = Math.min(count, 180);
      for (let i = 0; i < limit; i++) {
        const id = getIDs.get(i);
        const line = api.GetLine(modelID, id, false);
        lines.push(`#${id} ${JSON.stringify(line).slice(0, 350)}`);
      }
    }
    if (count > 180) lines.push(`[TRUNCATED: showing 180 of ${count} IFC entities]`);
    return lines.join('\n');
  } finally {
    if (modelID != null) api.CloseModel(modelID);
  }
}

async function parseStep(buffer) {
  const mod = await import('occt-import-js');
  const factory = mod.default || mod;
  const occt = typeof factory === 'function' ? await factory() : factory;
  if (!occt?.ReadStepFile) throw new Error('occt-import-js ReadStepFile unavailable');
  const parsed = occt.ReadStepFile(new Uint8Array(buffer), null);
  const meshes = parsed?.meshes || [];
  return [
    `STEP parse: ${parsed ? 'success' : 'no result'}`,
    `Meshes: ${meshes.length}`,
    ...meshes.slice(0, 100).map((mesh, i) => `${i + 1}. ${mesh.name || 'unnamed'} vertices=${mesh.attributes?.position?.array?.length ?? 'unknown'}`),
    ...(meshes.length > 100 ? [`[TRUNCATED: showing 100 of ${meshes.length} STEP meshes]`] : []),
  ].join('\n');
}

export async function parseImage(buffer, enabled, {
  createWorkerFn,
  timeoutMs = 45000,
  ocrBudget,
} = {}) {
  if (!enabled) return '[Image file: OCR disabled. Enable OCR only when image labels are needed.]';

  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  const MAX_IMAGE_PIXELS = 25_000_000;

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('OCR input is empty or invalid.');
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error('OCR skipped: image exceeds the 10 MB OCR input limit.');
  }

  let metadata;
  try {
    metadata = await sharp(buffer, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
  } catch (error) {
    if (/pixel limit/i.test(error.message || '')) {
      throw new Error('OCR skipped: image dimensions exceed the 25-megapixel limit.');
    }
    throw error;
  }
  const pixels = Number(metadata.width) * Number(metadata.height);
  if (!metadata.width || !metadata.height || !Number.isSafeInteger(pixels) || pixels > MAX_IMAGE_PIXELS) {
    throw new Error('OCR skipped: image dimensions are missing or exceed the 25-megapixel limit.');
  }

  if (ocrBudget) {
    if (!Number.isInteger(ocrBudget.maxImages) || !Number.isInteger(ocrBudget.used)
        || !Number.isInteger(ocrBudget.skipped)) {
      throw new Error('OCR task budget is invalid.');
    }
    if (ocrBudget.used >= ocrBudget.maxImages) {
      ocrBudget.skipped += 1;
      return `[Image file: OCR skipped; per-task limit of ${ocrBudget.maxImages} images reached.]`;
    }
    ocrBudget.used += 1;
  }

  let worker;
  let timedOut = false;
  let timer;

  const workerPromise = (async () => {
    let factory = createWorkerFn;
    if (!factory) {
      const mod = await import('tesseract.js');
      factory = mod.createWorker || mod.default?.createWorker;
    }
    if (typeof factory !== 'function') throw new Error('Tesseract worker factory is unavailable.');
    const langPath = fileURLToPath(
      new URL('../../node_modules/@tesseract.js-data/eng/4.0.0_best_int/', import.meta.url)
    );
    const created = await factory('eng', 1, { langPath });
    worker = created;
    if (timedOut) await created.terminate().catch(() => {});
    return created;
  })();

  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (worker) void worker.terminate().catch(() => {});
      reject(new Error(`OCR exceeded its ${timeoutMs} ms processing limit.`));
    }, timeoutMs);
  });

  try {
    const activeWorker = await Promise.race([workerPromise, timeout]);
    const result = await Promise.race([activeWorker.recognize(buffer), timeout]);
    return result.data?.text || '';
  } finally {
    clearTimeout(timer);
    if (worker && !timedOut) await worker.terminate();
  }
}

export async function extractFileContent(path, buffer, { maxChars = 12000, enableOcr = false, ocrBudget } = {}) {
  const ext = extname(path).toLowerCase();
  const output = {
    path,
    size: buffer.length,
    kind: ext || 'unknown',
    text: '',
    structured: null,
    parseError: null,
    extraction_truncated: false,
    omitted_rows: 0,
    omitted_by_sheet: {},
    omitted_sheets: 0,
  };
  try {
    if (['.txt', '.md', '.log', '.yaml', '.yml', '.json', '.xml', '.html', '.htm', '.csv', '.tsv', '.dxf'].includes(ext)) {
      const text = buffer.toString('utf8');
      if (ext === '.csv' || ext === '.tsv') {
        const rows = parseCsv(text, ext === '.tsv' ? '\t' : ',');
        output.structured = { kind: 'csv', rows };
        output.omitted_rows = Math.max(0, rows.length - 600);
        output.extraction_truncated = output.omitted_rows > 0;
        output.text = rows.slice(0, 600).map((row) => row.join(' | ')).join('\n');
      } else if (ext === '.json') {
        const parsed = JSON.parse(text);
        output.structured = { kind: 'json', value: parsed };
        output.text = JSON.stringify(parsed, null, 2);
      } else if (ext === '.yaml' || ext === '.yml') {
        const yaml = await import('yaml');
        const parsed = yaml.parse(text);
        output.structured = { kind: 'yaml', value: parsed };
        output.text = JSON.stringify(parsed, null, 2);
      } else if (ext === '.dxf') {
        output.text = await parseDxf(buffer);
      } else output.text = text;
    } else if (['.pdf'].includes(ext)) output.text = await parsePdf(buffer);
    else if (['.xlsx', '.xls', '.xlsm', '.xlsb'].includes(ext)) {
      const parsed = await parseWorkbook(buffer);
      output.text = parsed.text;
      output.structured = parsed.structured;
      output.omitted_rows = parsed.omitted_rows;
      output.omitted_by_sheet = parsed.omitted_by_sheet;
      output.omitted_sheets = parsed.omitted_sheets;
      output.extraction_truncated = parsed.omitted_rows > 0 || parsed.omitted_sheets > 0;
    } else if (ext === '.docx') output.text = await parseDocx(buffer);
    else if (ext === '.ifc') output.text = await parseIfc(buffer);
    else if (['.step', '.stp', '.iges', '.igs'].includes(ext)) output.text = await parseStep(buffer);
    else if (['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'].includes(ext)) output.text = await parseImage(buffer, enableOcr, { ocrBudget });
    else {
      // Keep binary inputs visible without dumping arbitrary bytes into the prompt.
      const ascii = buffer.toString('latin1').replace(/[^\x20-\x7e\r\n\t]/g, ' ');
      output.text = `[Binary/unsupported file: ${basename(path)}; printable preview]\n${ascii.slice(0, 2500)}`;
    }
  } catch (error) {
    output.parseError = error.message;
    log.warn('File parser failed; file remains available to the agent through task tools', { extension: ext, error_type: error?.name || 'Error' });
    const printable = buffer.toString('latin1').replace(/[^\x20-\x7e\r\n\t]/g, ' ');
    output.text = `[Parser error: ${error.message}]\n[Printable preview]\n${printable.slice(0, 1500)}`;
  }
  output.extraction_truncated = output.extraction_truncated || /\[TRUNCATED:/.test(output.text);
  const clipped = clip(output.text, maxChars);
  output.text = clipped.text;
  output.truncated = Boolean(clipped.truncated || output.extraction_truncated);
  output.source_chars = clipped.source_chars;
  output.returned_chars = clipped.returned_chars;
  return output;
}

export function scanErrorTokens(text) {
  const source = String(text || '');
  const patterns = [
    ['#REF!', /#REF!/i], ['#DIV/0!', /#DIV\/0!/i], ['#VALUE!', /#VALUE!/i],
    ['#NAME?', /#NAME\?/i], ['#NUM!', /#NUM!/i], ['#N/A', /#N\/A/i],
    ['#NULL!', /#NULL!/i], ['#SPILL!', /#SPILL!/i], ['#CALC!', /#CALC!/i],
    ['NaN', /(?<![A-Za-z0-9_])NaN(?![A-Za-z0-9_])/i],
    ['undefined', /(?<![A-Za-z0-9_])undefined(?![A-Za-z0-9_])/i],
  ];
  return patterns.filter(([, pattern]) => pattern.test(source)).map(([token]) => token);
}
