import test from 'node:test';
import assert from 'node:assert/strict';
import { classifySecondReview, normalizeReviewEntries } from '../src/verification/exit-gate.js';

test('second PASS review clears the contextual review', () => {
  const first = { status: 'FAIL', issues: ['Missing required table'] };
  const second = { status: 'PASS', issues: [], evidence: ['Table found'] };
  assert.equal(classifySecondReview(first, second), second);
});

test('identical repeated FAIL findings become DISPUTED', () => {
  const first = { status: 'FAIL', issues: ['Missing required table'] };
  const second = { status: 'FAIL', issues: ['Missing required table'] };
  const result = classifySecondReview(first, second);
  assert.equal(result.status, 'DISPUTED');
  assert.match(result.note, /same soft-review finding/i);
});

test('different FAIL findings remain FAIL', () => {
  const first = { status: 'FAIL', issues: ['Missing required table'] };
  const second = { status: 'FAIL', issues: ['Wrong unit in output'] };
  assert.equal(classifySecondReview(first, second).status, 'FAIL');
});

test('UNSURE second review never becomes DISPUTED', () => {
  const first = { status: 'FAIL', issues: ['Missing required table'] };
  const second = { status: 'UNSURE', issues: ['Reviewer unavailable'] };
  assert.equal(classifySecondReview(first, second).status, 'UNSURE');
});

test('review objects are preserved as readable bounded JSON', () => {
  const result = normalizeReviewEntries([{ path: 'output/solution.py', issue: 'Missing deliverable' }, 'Second finding'], 20);
  assert.deepEqual(result, ['{"path":"output/solution.py","issue":"Missing deliverable"}', 'Second finding']);
});
