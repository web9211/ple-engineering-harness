import test from 'node:test';
import assert from 'node:assert/strict';
import { runPhysicsChecks } from '../src/verification/physics.js';

function fakeSession(files) {
  return {
    workdir: '/app',
    async readFile(path) {
      if (!(path in files)) throw new Error(`missing ${path}`);
      const buffer = Buffer.from(files[path]);
      return { buffer, size: buffer.length, truncated: false };
    },
  };
}

const config = { enableOcr: false, maxFileContextChars: 10000 };
const instruction = 'The calculated axial stress shall not exceed 250 MPa.';
const parsedFiles = [{ path: 'spec.txt', text: instruction }];

const plan = {
  checks: [{
    id: 'beam-stress',
    equation: 'axial_stress',
    inputs: {
      force: { file: 'loads.csv', row: 2, column: 2, unit: 'kN' },
      area: { file: 'loads.csv', row: 2, column: 3, unit: 'mm2' },
    },
    reported: { file: 'out.csv', row: 2, column: 2, unit: 'MPa' },
    limit: {
      operator: 'max',
      value: 250,
      unit: 'MPa',
      evidence: 'shall not exceed 250 MPa',
    },
  }],
};

test('recomputes final report values using data read from files and task evidence', async () => {
  const files = {
    'loads.csv': 'id,force_kN,area_mm2\nA,100,1000\n',
    'out.csv': 'id,stress_MPa\nA,100\n',
  };
  const result = await runPhysicsChecks(
    fakeSession(files), config, instruction, parsedFiles,
    [{ path: 'out.csv', action: 'create' }],
    { map: new Map([['loads.csv', {}], ['spec.txt', {}]]) },
    plan,
  );
  assert.equal(result.status, 'pass');
  assert.equal(result.checks[0].matches, true);
  assert.equal(result.checks[0].limit, 'pass');
});

test('requires the reported value to come from an approved deliverable', async () => {
  const invalid = structuredClone(plan);
  invalid.checks[0].reported.file = 'loads.csv';
  const result = await runPhysicsChecks(
    fakeSession({
      'loads.csv': 'id,force_kN,area_mm2\nA,100,1000\n',
    }), config, instruction, parsedFiles,
    [{ path: 'out.csv', action: 'create' }],
    { map: new Map([['loads.csv', {}], ['spec.txt', {}]]) },
    invalid,
  );
  assert.equal(result.status, 'fail');
  assert.match(result.issues[0], /must read a final value from an approved deliverable/);
});

test('supports between limits without an irrelevant scalar value', async () => {
  const bounded = structuredClone(plan);
  const boundedInstruction =
    'The calculated axial stress shall be between 50 MPa and 150 MPa.';
  const boundedParsedFiles = [{ path: 'spec.txt', text: boundedInstruction }];
  bounded.checks[0].limit = {
    operator: 'between',
    range: [50, 150],
    unit: 'MPa',
    evidence: 'between 50 MPa and 150 MPa',
  };
  const result = await runPhysicsChecks(
    fakeSession({
      'loads.csv': 'id,force_kN,area_mm2\nA,100,1000\n',
      'out.csv': 'id,stress_MPa\nA,100\n',
    }), config, boundedInstruction, boundedParsedFiles,
    [{ path: 'out.csv', action: 'create' }],
    { map: new Map([['loads.csv', {}], ['spec.txt', {}]]) },
    bounded,
  );
  assert.equal(result.status, 'pass');
  assert.equal(result.checks[0].limit, 'pass');
});


test('does not pass a check when its claimed limit evidence is absent', async () => {
  const invalidEvidence = structuredClone(plan);
  invalidEvidence.checks[0].limit.evidence = 'The standard industry safety requirement is always followed.';
  const result = await runPhysicsChecks(
    fakeSession({
      'loads.csv': 'id,force_kN,area_mm2\nA,100,1000\n',
      'out.csv': 'id,stress_MPa\nA,100\n',
    }), config, instruction, parsedFiles,
    [{ path: 'out.csv', action: 'create' }],
    { map: new Map([['loads.csv', {}], ['spec.txt', {}]]) },
    invalidEvidence,
  );
  assert.equal(result.status, 'fail');
  assert.ok(result.issues.some((item) => item.includes('limit not enforced')));
});
