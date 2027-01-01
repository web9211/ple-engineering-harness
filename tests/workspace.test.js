import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { parseSnapshotOutput, diffSnapshots, validatePlan, createBaseline, enforceWorkspaceGuard, scanWorkspace } from '../src/workspace/snapshot.js';

function encodeSnapshot(records) {
  const raw = records.map(({ hash, size, mtime = '2023-11-14 22:13:20.000000000 +0000', kind = 'file', path }) =>
    `${hash}\t${size}\t${mtime}\t${kind}\t${Buffer.from(`./${path}`).toString('base64')}\0`
  ).join('');
  return gzipSync(Buffer.from(raw)).toString('base64');
}

const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);

test('parseSnapshotOutput decodes the NUL-safe base64 snapshot stream', () => {
  const result = parseSnapshotOutput(encodeSnapshot([
    { hash: hashA, size: 12, path: 'input.pdf' },
    { hash: hashB, size: 45, mtime: '2023-11-14 22:13:30.000000000 +0000', path: 'outputs/report.md' },
  ]));
  assert.equal(result.size, 2);
  assert.equal(result.get('input.pdf').hash, hashA);
  assert.equal(result.get('input.pdf').kind, 'file');
  assert.equal(result.get('outputs/report.md').size, 45);
});

test('diffSnapshots distinguishes created, modified, and deleted files', () => {
  const before = new Map([
    ['a.txt', { hash: hashA, size: 1, kind: 'file' }],
    ['b.txt', { hash: hashA, size: 2, kind: 'file' }],
  ]);
  const after = new Map([
    ['a.txt', { hash: hashB, size: 1, kind: 'file' }],
    ['c.txt', { hash: hashB, size: 3, kind: 'file' }],
  ]);
  const diff = diffSnapshots(before, after);
  assert.deepEqual(diff.modified, ['a.txt']);
  assert.deepEqual(diff.created, ['c.txt']);
  assert.deepEqual(diff.deleted, ['b.txt']);
});

test('mtime-only changes are detected even when file bytes and size are unchanged', () => {
  const before = new Map([['reference.pdf', { hash: hashA, size: 12, mtime: '2026-01-01 00:00:00.000000000 +0000', kind: 'file' }]]);
  const after = new Map([['reference.pdf', { hash: hashA, size: 12, mtime: '2026-01-01 00:00:00.000000001 +0000', kind: 'file' }]]);
  assert.deepEqual(diffSnapshots(before, after), { created: [], modified: ['reference.pdf'], deleted: [] });
});

test('task plan requires an exact evidence quote and path-specific permission for existing files', () => {
  const baseline = { map: new Map([['spec.pdf', { hash: hashA, size: 20, kind: 'file' }]]) };
  const sources = [{ path: 'spec.pdf', text: 'The contractor shall deliver a final calculation report.' }];
  const plan = {
    deliverables: [
      { path: 'calculation-report.xlsx', action: 'create', evidence: 'deliver a final calculation report' },
      { path: 'spec.pdf', action: 'modify', evidence: 'The contractor shall deliver a final calculation report.' },
    ],
  };
  const result = validatePlan(plan, 'Please deliver a final calculation report.', sources, baseline, '/app');
  assert.deepEqual(result.approved.map((item) => item.path), ['calculation-report.xlsx']);
  assert.equal(result.rejected.length, 1);
});



test('new deliverable filenames may be chosen when supported by their evidence', () => {
  const baseline = { map: new Map() };
  const evidence = 'The contractor shall deliver a final calculation report.';
  const result = validatePlan({
    deliverables: [
      { path: 'outputs/calculation-report.xlsx', action: 'create', evidence },
      { path: 'unrelated-personal-notes.txt', action: 'create', evidence },
    ],
  }, 'Please deliver a final calculation report.', [
    { path: 'spec.pdf', text: evidence },
  ], baseline, '/app');

  assert.deepEqual(result.approved.map((item) => item.path), ['outputs/calculation-report.xlsx']);
  assert.equal(result.rejected.length, 1);
});

test('task plans preserve explicitly optional deliverables and default others to required', () => {
  const evidence = 'The contractor shall deliver a final report and may optionally include a reconciliation log.';
  const result = validatePlan({
    deliverables: [
      { path: 'final-report.txt', action: 'create', evidence },
      { path: 'reconciliation-log.json', action: 'create', evidence, optional: true },
    ],
  }, evidence, [], { map: new Map() }, '/app');

  assert.equal(result.approved.length, 2);
  assert.deepEqual(
    result.approved.map((item) => [item.path, item.optional]),
    [['final-report.txt', false], ['reconciliation-log.json', true]],
  );
});

test('a required deliverable cannot inherit optional status from a different deliverable', () => {
  const evidence = 'The contractor shall deliver a final report and may optionally include a reconciliation log.';
  const result = validatePlan({
    deliverables: [
      { path: 'final-report.txt', action: 'create', evidence, optional: true },
      { path: 'reconciliation-log.json', action: 'create', evidence, optional: true },
    ],
  }, evidence, [], { map: new Map() }, '/app');

  assert.deepEqual(
    result.approved.map((item) => [item.path, item.optional]),
    [['reconciliation-log.json', true]],
  );
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].path, 'final-report.txt');
  assert.match(result.rejected[0].reason, /path-specific evidence/i);
});

test('baseline is held in memory and does not create or read a workspace backup file', async () => {
  let command = '';
  const session = {
    task: { session: 'test-task' },
    workdir: '/app',
    async exec(value) { command = value; return { exit_code: 0, output: encodeSnapshot([{ hash: hashA, size: 12, path: 'input.pdf' }]), timed_out: false, truncated: false }; },
    async readFile() { throw new Error('baseline must not transfer a file through read_file'); },
  };
  const baseline = await createBaseline(session);
  assert.equal(baseline.map.get('input.pdf').hash, hashA);
  assert.doesNotMatch(command, /\btar\b|\/tmp|write_file/i);
  assert.match(command, /gzip -c \| base64 -w0/);
  assert.equal(Object.hasOwn(baseline, 'archive'), false);
});

test('workspace guard detects unauthorized changes without attempting content restoration', async () => {
  const session = {
    async exec() {
      const rows = [
        { hash: hashB, size: 12, path: 'reference.pdf' },
        { hash: hashA, size: 5, path: 'keep.txt' },
        { hash: hashB, size: 7, path: 'deliverable.md' },
      ];
      return { exit_code: 0, output: encodeSnapshot(rows), timed_out: false, truncated: false };
    },
  };
  const baseline = { map: new Map([
    ['reference.pdf', { hash: hashA, size: 12, mtime: '2023-11-14 22:13:20.000000000 +0000', kind: 'file' }],
    ['keep.txt', { hash: hashA, size: 5, mtime: '2023-11-14 22:13:20.000000000 +0000', kind: 'file' }],
  ]) };
  const guard = await enforceWorkspaceGuard(session, baseline, [{ path: 'deliverable.md', action: 'create' }]);
  assert.deepEqual(guard.changedFiles.sort(), ['deliverable.md', 'reference.pdf']);
  assert.deepEqual(guard.unauthorized, [{ path: 'reference.pdf', change: 'modified' }]);
  assert.equal(guard.restored, undefined);
});

test('snapshot manifest parser safely handles tabs and newlines in file paths', () => {
  const path = './folder/with\ttab\nand-newline.txt';
  const raw = `${hashA}\t5\t1700000000\tfile\t${Buffer.from(path).toString('base64')}\0`;
  const result = parseSnapshotOutput(gzipSync(Buffer.from(raw)).toString('base64'));
  assert.equal(result.get('folder/with\ttab\nand-newline.txt').size, 5);
});


test('snapshot diff detects a file replaced by a symlink even when the path remains the same', () => {
  const before = new Map([['output.txt', { hash: hashA, size: 12, kind: 'file' }]]);
  const after = new Map([['output.txt', { hash: hashA, size: 12, kind: 'symlink' }]]);
  const diff = diffSnapshots(before, after);
  assert.deepEqual(diff.modified, ['output.txt']);
});

test('task plan refuses to modify a baseline symlink', () => {
  const baseline = { map: new Map([['spec.pdf', { hash: hashA, size: 20, kind: 'symlink' }]]) };
  const sources = [{ path: 'spec.pdf', text: 'The contractor shall deliver a final calculation report.' }];
  const result = validatePlan({ deliverables: [{ path: 'spec.pdf', action: 'modify', evidence: 'The contractor shall deliver a final calculation report.' }] }, 'Please deliver a final calculation report.', sources, baseline, '/app');
  assert.equal(result.approved.length, 0);
  assert.match(result.rejected[0].reason, /not explicitly authorized/);
});

test('truncated workspace metadata fails closed instead of accepting a partial baseline', async () => {
  const session = { async exec() { return { exit_code: 0, output: 'partial-metadata', truncated: true, timed_out: false }; } };
  await assert.rejects(() => scanWorkspace(session), /metadata exceeded the evaluator exec-output limit/);
});

test('snapshot parser rejects malformed records instead of accepting a partial baseline', () => {
  const record = hashA + '\t12\t2023-11-14 22:13:20.000000000 +0000\tfile\t'
    + Buffer.from('./good.txt').toString('base64') + '\0';
  const raw = record + 'malformed\0';
  const encoded = gzipSync(Buffer.from(raw)).toString('base64');
  assert.throws(() => parseSnapshotOutput(encoded), /malformed record/);
});

test('snapshot parser rejects duplicate paths', () => {
  const path = Buffer.from('./same.txt').toString('base64');
  const first = hashA + '\t12\t2023-11-14 22:13:20.000000000 +0000\tfile\t' + path + '\0';
  const second = hashB + '\t12\t2023-11-14 22:13:20.000000000 +0000\tfile\t' + path + '\0';
  const encoded = gzipSync(Buffer.from(first + second)).toString('base64');
  assert.throws(() => parseSnapshotOutput(encoded), /duplicate path/);
});

test('task plans reject absolute paths outside the task workspace', () => {
  const baseline = { map: new Map() };
  const result = validatePlan({
    deliverables: [{
      path: '/etc/unauthorized.txt',
      action: 'create',
      evidence: 'The contractor shall deliver a final calculation report.',
    }],
  }, 'Please deliver a final calculation report.', [], baseline, '/app');
  assert.equal(result.approved.length, 0);
});

test('task plans reject unknown actions instead of converting them to create', () => {
  const baseline = { map: new Map() };
  const result = validatePlan({
    deliverables: [{
      path: 'report.txt',
      action: 'overwrite-all',
      evidence: 'The contractor shall deliver a final calculation report.',
    }],
  }, 'Please deliver a final calculation report.', [], baseline, '/app');
  assert.equal(result.approved.length, 0);
});

test('task plan does not authorize a path through a longer filename substring', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const sources = [{ path: 'spec.txt', text: 'The old-report.txt contains the approved calculation summary.' }];
  const result = validatePlan({
    deliverables: [{
      path: 'report.txt',
      action: 'modify',
      evidence: 'The old-report.txt contains the approved calculation summary.',
    }],
  }, 'Please update the calculation.', sources, baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan does not authorize deletion using a delete instruction for another file', () => {
  const baseline = { map: new Map([
    ['target.txt', { hash: hashA, size: 20, kind: 'file' }],
  ]) };
  const sources = [{ path: 'spec.txt', text: 'The target.txt contains the approved calculation summary.' }];
  const result = validatePlan({
    deliverables: [{
      path: 'target.txt',
      action: 'delete',
      evidence: 'The target.txt contains the approved calculation summary.',
    }],
  }, 'Delete archive.txt. Keep target.txt unchanged.', sources, baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan permits modification when the exact path is named', () => {
  const baseline = {
    map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]),
  };
  const sources = [{
    path: 'spec.txt',
    text: 'The report.txt contains the approved calculation summary.',
  }];

  const result = validatePlan({
    deliverables: [{
      path: 'report.txt',
      action: 'modify',
      evidence: 'The report.txt contains the approved calculation summary.',
    }],
  }, 'Update report.txt using the approved calculation.', sources, baseline, '/app');

  assert.equal(result.approved.length, 1);
  assert.equal(result.rejected.length, 0);
});

test('task plan permits deletion when the exact path and delete intent are together', () => {
  const baseline = {
    map: new Map([['target.txt', { hash: hashA, size: 20, kind: 'file' }]]),
  };
  const sources = [{
    path: 'spec.txt',
    text: 'The target.txt contains the approved calculation summary.',
  }];

  const result = validatePlan({
    deliverables: [{
      path: 'target.txt',
      action: 'delete',
      evidence: 'The target.txt contains the approved calculation summary.',
    }],
  }, 'Delete target.txt after reviewing the approved calculation.', sources, baseline, '/app');

  assert.equal(result.approved.length, 1);
  assert.equal(result.rejected.length, 0);
});

test('task plan does not authorize modification from a source-file path mention alone', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{
      path: 'report.txt',
      action: 'modify',
      evidence,
    }],
  }, 'Please deliver a final calculation report.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan rejects an avoided modification', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'modify', evidence }],
  }, 'Avoid modifying report.txt.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan rejects a deletion it is told to refrain from', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'delete', evidence }],
  }, 'Refrain from deleting report.txt.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan rejects an explicitly prohibited modification', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'modify', evidence }],
  }, 'Do not modify report.txt.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan rejects modification when the same instruction explicitly prohibits it', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'modify', evidence }],
  }, 'Modify report.txt as requested. Do not modify report.txt.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan rejects a modification described as should not', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'modify', evidence }],
  }, 'You should not modify report.txt.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan rejects an explicitly prohibited deletion', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the approved calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'delete', evidence }],
  }, 'Do not delete report.txt.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('task plan accepts an explicitly authorized deletion', () => {
  const baseline = { map: new Map([['report.txt', { hash: hashA, size: 20, kind: 'file' }]]) };
  const evidence = 'The report.txt contains the obsolete calculation summary.';
  const result = validatePlan({
    deliverables: [{ path: 'report.txt', action: 'delete', evidence }],
  }, 'Delete report.txt because it is obsolete.', [
    { path: 'spec.txt', text: evidence },
  ], baseline, '/app');

  assert.equal(result.approved.length, 1);
  assert.equal(result.rejected.length, 0);
});

test('task plans normalize Markdown evidence and ignore filename extensions', () => {
  const baseline = { map: new Map([['output/solution.py', { hash: hashA, size: 12, kind: 'file' }]]) };
  const instruction = 'Update **output/solution.py** to be one self-contained Python script that builds the model with ifcopenshell. The final report must be saved as report.xlsx.';
  const result = validatePlan({ deliverables: [
    { path: 'output/solution.py', action: 'modify', evidence: 'one self-contained Python script that builds the model with ifcopenshell' },
    { path: 'unrelated.xlsx', action: 'create', evidence: 'The final report must be saved as report.xlsx.' },
  ] }, instruction, [], baseline, '/app');
  assert.deepEqual(result.approved.map((item) => item.path), ['output/solution.py']);
  assert.deepEqual(result.rejected.map((item) => item.path), ['unrelated.xlsx']);
});
