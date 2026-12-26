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
