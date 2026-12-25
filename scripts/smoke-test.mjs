import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { getConfig } from '../src/config.js';
import { parseCsv, scanErrorTokens } from '../src/parsers/index.js';
import { parseSnapshotOutput } from '../src/workspace/snapshot.js';

const config = getConfig();
assert.equal(config.maxExitPasses, 5);
assert.deepEqual(parseCsv('a,b\n1,2'), [['a', 'b'], ['1', '2']]);
assert.ok(scanErrorTokens('#DIV/0!').includes('#DIV/0!'));
const snapshotRecord = `${'a'.repeat(64)}\t1\t1\tfile\t${Buffer.from('./file.txt').toString('base64')}\0`;
const snapshot = parseSnapshotOutput(gzipSync(Buffer.from(snapshotRecord)).toString('base64'));
assert.ok(snapshot.has('file.txt'));
console.log('Smoke test passed. This checks local modules only; it does not connect to PLE or generate benchmark artifacts.');
