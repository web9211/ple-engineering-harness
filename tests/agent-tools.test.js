import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../src/agent/tools.js';

function createContext(content, truncated = false) {
  return {
    session: {
      workdir: '/workspace',
      async exec() {
        return { exit_code: 0, output: '' };
      },
      async readFile() {
        const buffer = Buffer.from(content);
        return { buffer, size: buffer.length, truncated };
      },
    },
  };
}

test('read_file blocks symlinks in parent directories and the target before reading', async () => {
  let checkedCommand = '';
  let readCalled = false;
  const context = {
    session: {
      workdir: '/workspace',
      async exec(command) {
        checkedCommand = command;
        return { exit_code: 42, output: 'SYMLINK_READ_PATH' };
      },
      async readFile() {
        readCalled = true;
        throw new Error('read_file must not follow a symlink');
      },
    },
  };

  await assert.rejects(
    () => executeTool('read_file', { path: 'references/source.pdf' }, context),
    /Read blocked:.*symlink/i,
  );

  assert.match(checkedCommand, /'\/workspace\/references'/);
  assert.match(checkedCommand, /'\/workspace\/references\/source\.pdf'/);
  assert.equal(readCalled, false);
});

test('read_file marks content clipped by its 25000-character preview', async () => {
  const source = 'x'.repeat(25010);
  const result = await executeTool(
    'read_file',
    { path: 'large.txt' },
    createContext(source),
  );

  assert.equal(result.truncated, true);
  assert.equal(result.content.length, 25000);
  assert.equal(result.content_chars, 25010);
  assert.equal(result.returned_chars, 25000);
});

test('read_file keeps complete short text files marked as not truncated', async () => {
  const source = 'Complete file content.';
  const result = await executeTool(
    'read_file',
    { path: 'small.txt' },
    createContext(source),
  );

  assert.equal(result.truncated, false);
  assert.equal(result.content, source);
  assert.equal(result.content_chars, source.length);
  assert.equal(result.returned_chars, source.length);
});

test('read_file preserves the underlying file-read truncation flag', async () => {
  const result = await executeTool(
    'read_file',
    { path: 'partial.txt' },
    createContext('Partial content.', true),
  );

  assert.equal(result.truncated, true);
});

test('read_file reports parser truncation for extracted documents', async () => {
  const context = createContext('binary-placeholder');
  context.parseFile = async () => ({
    text: 'A'.repeat(12000),
    truncated: true,
    source_chars: 15000,
    returned_chars: 12000,
    parseError: null,
  });

  const result = await executeTool(
    'read_file',
    { path: 'drawing.pdf' },
    context,
  );

  assert.equal(result.truncated, true);
  assert.equal(result.source_chars, 15000);
  assert.equal(result.returned_chars, 12000);
  assert.equal(result.text.length, 12000);
});


test('read_file returns structured CSV rows through the parser', async () => {
  const context = createContext('name,value\nbeam,12');
  context.parseFile = async () => ({
    text: 'name | value\nbeam | 12',
    structured: {
      kind: 'csv',
      rows: [['name', 'value'], ['beam', '12']],
    },
    truncated: false,
    source_chars: 22,
    returned_chars: 22,
    parseError: null,
  });

  const result = await executeTool(
    'read_file',
    { path: 'measurements.csv' },
    context,
  );

  assert.equal(result.structured.kind, 'csv');
  assert.deepEqual(result.structured.rows, [
    ['name', 'value'],
    ['beam', '12'],
  ]);
});

test('read_file returns bounded Excel rows without internal cell objects', async () => {
  const rows = Array.from({ length: 305 }, (_, i) => [`row-${i + 1}`]);
  const context = createContext('binary-placeholder');
  context.parseFile = async () => ({
    text: 'Sheet: Data',
    structured: {
      kind: 'xlsx',
      sheets: {
        Data: { rows, cells: { internal: 'not for model context' } },
      },
    },
    truncated: true,
    omitted_rows: 5,
    omitted_by_sheet: { Data: 5 },
    source_chars: 100,
    returned_chars: 50,
    parseError: null,
  });

  const result = await executeTool(
    'read_file',
    { path: 'measurements.xlsx' },
    context,
  );

  assert.equal(result.structured.kind, 'xlsx');
  assert.equal(result.structured.sheets.Data.rows.length, 300);
  assert.equal(result.structured.sheets.Data.omitted_rows, 5);
  assert.equal('cells' in result.structured.sheets.Data, false);
});


test('read_file keeps structured CSV previews within the total character budget', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => [`row-${i}`, 'x'.repeat(600)]);
  const context = createContext('csv-placeholder');
  context.parseFile = async () => ({
    text: 'CSV preview',
    structured: { kind: 'csv', rows },
    truncated: false,
    source_chars: 30000,
    returned_chars: 100,
    parseError: null,
  });

  const result = await executeTool(
    'read_file',
    { path: 'large.csv' },
    context,
  );

  assert.ok(JSON.stringify(result.structured).length <= 12000);
  assert.equal(result.structured.truncated, true);
  assert.ok(result.structured.omitted_rows > 0);
  assert.ok(result.structured.rows.length < rows.length);
});

test('read_file keeps multi-sheet Excel previews within the total character budget', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => [`row-${i}`, 'y'.repeat(600)]);
  const context = createContext('xlsx-placeholder');
  context.parseFile = async () => ({
    text: 'Workbook preview',
    structured: {
      kind: 'xlsx',
      sheets: {
        First: { rows, cells: { internal: true } },
        Second: { rows, cells: { internal: true } },
      },
    },
    truncated: false,
    source_chars: 50000,
    returned_chars: 100,
    parseError: null,
  });

  const result = await executeTool(
    'read_file',
    { path: 'large.xlsx' },
    context,
  );

  assert.ok(JSON.stringify(result.structured).length <= 12000);
  assert.equal(result.structured.truncated, true);
  assert.ok(
    Object.values(result.structured.sheets)
      .some((sheet) => sheet.omitted_rows > 0),
  );
  assert.ok(!('cells' in result.structured.sheets.First));
});
