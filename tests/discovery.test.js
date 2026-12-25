import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverWorkspace, mtimeToEpochMs } from '../src/workspace/discovery.js';

test('mtimeToEpochMs supports GNU stat nanosecond timestamps with timezone offsets', () => {
  const value = '2026-12-25 10:00:00.123456789 +0530';
  assert.equal(mtimeToEpochMs(value), Date.UTC(2026, 11, 25, 4, 30, 0, 123));
});

test('mtimeToEpochMs remains compatible with numeric Unix-second snapshots', () => {
  assert.equal(mtimeToEpochMs(1_798_192_800), 1_798_192_800_000);
});

test('workspace discovery sorts revision candidates by timestamp and formats string mtimes safely', async () => {
  const snapshot = {
    map: new Map([
      ['drawing_rev1.bin', { hash: 'a'.repeat(64), size: 1, mtime: '2026-12-24 10:00:00.000000000 +0000', kind: 'file' }],
      ['drawing_rev2.bin', { hash: 'b'.repeat(64), size: 1, mtime: '2026-12-25 10:00:00.000000000 +0000', kind: 'file' }],
    ]),
  };
  const result = await discoverWorkspace({
    async readFile() { throw new Error('non-text test fixture should not be read'); },
  }, snapshot, { maxFileContextChars: 1000, maxContextChars: 5000, enableOcr: false });

  assert.deepEqual(result.revisionFiles.map((file) => file.path), ['drawing_rev2.bin', 'drawing_rev1.bin']);
  assert.match(result.context, /2026-12-25T10:00:00\.000Z/);
  assert.match(result.context, /2026-12-24T10:00:00\.000Z/);
});

test('discovery inventories but does not read symlink files', async () => {
  const snapshot = {
    map: new Map([
      ['linked_rev9.txt', {
        hash: 'a'.repeat(64), size: 20,
        mtime: '2026-12-25 10:00:00.000000000 +0000',
        kind: 'symlink',
      }],
      ['ordinary.txt', {
        hash: 'b'.repeat(64), size: 10,
        mtime: '2026-12-25 10:00:00.000000000 +0000',
        kind: 'file',
      }],
    ]),
  };

  const reads = [];
  const result = await discoverWorkspace({
    async readFile(path) {
      reads.push(path);
      return { buffer: Buffer.from('ordinary workspace text') };
    },
  }, snapshot, {
    maxFileContextChars: 1000,
    maxContextChars: 5000,
    enableOcr: false,
  });

  assert.deepEqual(reads, ['ordinary.txt']);
  assert.equal(result.files.length, 2);
  assert.equal(result.parsedFiles.length, 1);
  assert.equal(result.revisionFiles.some((file) => file.kind === 'symlink'), false);
});
