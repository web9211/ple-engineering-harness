import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReviewContext } from '../src/verification/review-context.js';

test('review context prefers freshly re-read revisions and includes ordinary-named source files', () => {
  const context = buildReviewContext({
    parsedFiles: [
      { path: 'Design Basis.pdf', text: 'Original design basis requirements.' },
      { path: 'REV_A.pdf', text: 'Stale revision content.' },
    ],
    revisionSources: [{ path: 'REV_A.pdf', text: 'Current revision supersedes prior values.' }],
    maxChars: 5000,
  });
  assert.match(context, /Current revision supersedes prior values/);
  assert.match(context, /Original design basis requirements/);
  assert.doesNotMatch(context, /Stale revision content/);
});

test('review context reports parse failures and explicit clipping', () => {
  const context = buildReviewContext({
    parsedFiles: [{ path: 'reference.txt', text: 'x'.repeat(2500) }],
    parseErrors: [{ path: 'drawing.ifc', error: 'Unsupported entity' }],
    maxChars: 1200,
  });
  assert.match(context, /Source clipped to fit reviewer context/);
  assert.match(context, /Additional source material omitted/);
  assert.doesNotMatch(context, /Unsupported entity/); // documented as omitted after the budget was exhausted
});
