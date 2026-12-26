import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, scanErrorTokens, extractFileContent } from '../src/parsers/index.js';
import { inspectTextForEngineeringWarnings } from '../src/verification/physics.js';

test('parseCsv handles quoted commas and escaped quotes', () => {
  const rows = parseCsv('name,value,note\nBeam A,12,"steel, grade 50"\n"Plate ""B""",8,ok');
  assert.deepEqual(rows, [
    ['name', 'value', 'note'],
    ['Beam A', '12', 'steel, grade 50'],
    ['Plate "B"', '8', 'ok'],
  ]);
});

test('parseCsv rejects an unterminated quoted field', () => {
  assert.throws(
    () => parseCsv('name,value\\nbeam,"unfinished'),
    /unterminated quoted field/
  );
});

test('CSV extraction reports malformed quoted input as a parse error', async () => {
  const result = await extractFileContent(
    'broken.csv',
    Buffer.from('name,value\\nbeam,"unfinished')
  );

  assert.match(result.parseError, /unterminated quoted field/);
  assert.equal(result.structured, null);
  assert.match(result.text, /Parser error/);
});

test('scanErrorTokens identifies spreadsheet errors and invalid values', () => {
  assert.deepEqual(scanErrorTokens('A1=#DIV/0!; B1=#REF!; C1=NaN'), ['#REF!', '#DIV/0!', 'NaN']);
  assert.deepEqual(scanErrorTokens('all values are verified'), []);
});

test('engineering text scan flags negative dimensions and mixed unit tokens', () => {
  const warnings = inspectTextForEngineeringWarnings('Length = -25 mm; alternate dimension = 0.5 m; force = 3 kN and 3000 N');
  assert.ok(warnings.some((item) => item.includes('Negative dimension-like')));
  assert.ok(warnings.some((item) => item.includes('mm and m')));
  assert.ok(warnings.some((item) => item.includes('kN and N')));
});


test('does not mistake ordinary substrings for NaN or undefined error values', () => {
  assert.deepEqual(scanErrorTokens('banana, undefinedly, and finite values'), []);
  assert.deepEqual(scanErrorTokens('value = NaN; result = undefined'), ['NaN', 'undefined']);
});


test('IFC parser resolves the supported Node package entry point', async () => {
  const result = await extractFileContent('probe.ifc', Buffer.alloc(0));

  assert.doesNotMatch(
    result.parseError || '',
    /ERR_PACKAGE_PATH_NOT_EXPORTED|web-ifc-api-node\.js/
  );
});

test('parser reports when extracted text is clipped', async () => {
  const source = 'A'.repeat(15000);
  const result = await extractFileContent('large.txt', Buffer.from(source));

  assert.equal(result.truncated, true);
  assert.equal(result.source_chars, 15000);
  assert.equal(result.returned_chars, result.text.length);
  assert.match(result.text, /extracted content clipped/);
});

test('parser reports complete extracted text without false truncation', async () => {
  const source = 'A short complete document.';
  const result = await extractFileContent('small.txt', Buffer.from(source));

  assert.equal(result.truncated, false);
  assert.equal(result.source_chars, source.length);
  assert.equal(result.returned_chars, source.length);
  assert.equal(result.text, source);
});

test('CSV parser reports rows omitted by its extraction limit', async () => {
  const source = Array.from(
    { length: 605 },
    (_, index) => `row-${index + 1},value-${index + 1}`
  ).join('\n');

  const result = await extractFileContent('large.csv', Buffer.from(source));

  assert.equal(result.truncated, true);
  assert.equal(result.omitted_rows, 5);
  assert.equal(result.structured.rows.length, 605);
  assert.match(result.text, /row-600/);
  assert.doesNotMatch(result.text, /row-601/);
});

test('Excel parser reports omitted rows per sheet', async () => {
  const XLSX = await import('xlsx');
  const workbook = XLSX.utils.book_new();

  const rowsA = Array.from({ length: 305 }, (_, i) => [`A-${i + 1}`]);
  const rowsB = Array.from({ length: 302 }, (_, i) => [`B-${i + 1}`]);

  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet(rowsA),
    'SheetA'
  );
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet(rowsB),
    'SheetB'
  );

  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  const result = await extractFileContent('large.xlsx', buffer);

  assert.equal(result.truncated, true);
  assert.equal(result.omitted_rows, 7);
  assert.deepEqual(result.omitted_by_sheet, {
    SheetA: 5,
    SheetB: 2,
  });
  assert.equal(result.structured.sheets.SheetA.rows.length, 300);
  assert.equal(result.structured.sheets.SheetB.rows.length, 300);
  assert.equal(result.omitted_sheets, 0);
});

test('parseCsv rejects characters after a closing quote', () => {
  assert.throws(
    () => parseCsv('name,value\n"beam"junk,12'),
    /after a closing quote/
  );
});

test('parseCsv rejects quotes inside unquoted fields', () => {
  assert.throws(
    () => parseCsv('name,value\nbe"am,12'),
    /quote inside an unquoted field/
  );
});

test('parseCsv supports escaped quotes and quoted newlines', () => {
  assert.deepEqual(
    parseCsv('name,note\nBeam,"grade ""A"",\nstructural steel"'),
    [
      ['name', 'note'],
      ['Beam', 'grade "A",\nstructural steel'],
    ]
  );
});


test('Excel parser limits worksheet count and reports omitted sheets', async () => {
  const XLSX = await import('xlsx');
  const workbook = XLSX.utils.book_new();

  for (let i = 0; i < 21; i++) {
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([['header'], [`value-${i}`]]),
      `Sheet${i}`
    );
  }

  const buffer = XLSX.write(workbook, {
    type: 'buffer',
    bookType: 'xlsx',
  });

  const result = await extractFileContent('many-sheets.xlsx', buffer);

  assert.equal(result.omitted_sheets, 1);
  assert.equal(Object.keys(result.structured.sheets).length, 20);
  assert.equal(result.truncated, true);
});
