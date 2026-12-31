import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBaseline } from '../src/workspace/snapshot.js';
import { runExitGate } from '../src/verification/exit-gate.js';

const execFileAsync = promisify(execFile);

const config = {
  enableOcr: false,
  maxFileContextChars: 10000,
  modelTimeoutMs: 30000,
};

async function fixture(t, options = {}) {
  const workdir = await mkdtemp(path.join(tmpdir(), 'ple-gate-'));
  t.after(async () => rm(workdir, { recursive: true, force: true }));

  await mkdir(workdir, { recursive: true });

  const session = {
    workdir,
    task: { instruction: options.instruction || 'Create the final engineering report.' },
    cancelled: false,
    abortController: new AbortController(),
    remainingTimeSec: () => 120,
    log() {},
    async exec(command) {
      try {
        const result = await execFileAsync('bash', ['-c', command], {
          cwd: workdir,
          maxBuffer: 16 * 1024 * 1024,
          timeout: 10000,
        });
        return { exit_code: 0, output: result.stdout, timed_out: false, truncated: false };
      } catch (error) {
        return {
          exit_code: error.code ?? 1,
          output: error.stdout || error.stderr || error.message,
          timed_out: Boolean(error.killed),
          truncated: false,
        };
      }
    },
    async readFile(file) {
      const buffer = await readFile(path.join(workdir, file));
      return { buffer, size: buffer.length, truncated: false };
    },
  };

  for (const [inputFile, content] of Object.entries(options.inputFiles || {})) {
    await writeFile(path.join(workdir, inputFile), content);
  }

  const baseline = await createBaseline(session);
  const outputPath = options.outputPath || 'report.txt';

  const allowedEntries = options.allowedEntries || (options.allowed === false
    ? []
    : [{ path: outputPath, action: 'create' }]);

  if (options.deliverable !== false) {
    await writeFile(
      path.join(workdir, outputPath),
      options.content ?? 'Final engineering report complete.\n',
    );
  }

  if (options.unauthorized) {
    await writeFile(path.join(workdir, 'unexpected.txt'), 'Unauthorized file.\n');
  }

  let reviewCalls = 0;
  const model = {
    async chat() {
      reviewCalls++;
      if (options.reviewError) throw new Error('Simulated reviewer outage');

      const status = options.reviewStatuses?.[
        Math.min(reviewCalls - 1, options.reviewStatuses.length - 1)
      ] || 'PASS';

      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            status,
            issues: status === 'FAIL' ? ['Missing required table'] : [],
            evidence: [],
            completeness: [],
          }),
        },
      };
    },
  };

  const agent = {
    physicsCheckPlan: null,
    async continueWith() {
      if (options.repair) {
        await writeFile(
          path.join(workdir, 'report.txt'),
          'Final engineering report complete. Required table included.\n',
        );
      }
    },
  };

  return {
    ctx: {
      session,
      config,
      baseline,
      allowedEntries,
      discovery: {
        revisionFiles: [],
        parsedFiles: options.parsedFiles || [],
        parseErrors: [],
      },
      model,
      agent: { ...agent, physicsCheckPlan: options.plan || null },
    },
    get reviewCalls() { return reviewCalls; },
  };
}

test('five-pass gate verifies a valid authorized deliverable', async (t) => {
  const f = await fixture(t);
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, true);
  assert.equal(result.hardClear, true);
  assert.equal(result.review.status, 'PASS');
  assert.equal(result.token, 'VERIFICATION_PASSED: ALL_CHECKS_CLEAR');
  assert.equal(result.reports.length, 5);
});

test('missing deliverable cannot receive verified sign-off', async (t) => {
  const f = await fixture(t, { deliverable: false });
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.equal(result.hardClear, false);
  assert.match(result.finalMessage, /UNVERIFIED_WITH_ERRORS/);
});

test('missing optional deliverable does not become a hard failure', async (t) => {
  const f = await fixture(t, {
    allowedEntries: [
      { path: 'report.txt', action: 'create' },
      { path: 'reconciliation.json', action: 'create', optional: true },
    ],
  });
  const result = await runExitGate(f.ctx);

  assert.equal(result.hardClear, true);
  assert.equal(result.verified, true);
  assert.ok(result.reports[0].optionalNotes.some((note) =>
    note.includes('reconciliation.json')));
  assert.match(result.finalMessage, /Optional deliverable not produced: reconciliation\.json/);
});

test('unauthorized workspace creation is detected', async (t) => {
  const f = await fixture(t, { unauthorized: true });
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.equal(result.hardClear, false);
  assert.ok(result.reports[0].issues.some((issue) => issue.includes('unexpected.txt')));
});

test('no approved output deliverable cannot pass', async (t) => {
  const f = await fixture(t, { allowed: false });
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.ok(result.reports[0].issues.some((issue) => issue.includes('No approved output')));
});

test('reviewer outage remains UNSURE and cannot produce verified sign-off', async (t) => {
  const f = await fixture(t, { reviewError: true });
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.equal(result.review.status, 'UNSURE');
  assert.equal(result.token, 'UNVERIFIED_WITH_ERRORS');
});

test('identical repeated review failure remains a warning, not verified PASS', async (t) => {
  const f = await fixture(t, { reviewStatuses: ['FAIL', 'FAIL'] });
  const result = await runExitGate(f.ctx);

  assert.equal(f.reviewCalls, 2);
  assert.equal(result.hardClear, true);
  assert.equal(result.review.status, 'DISPUTED');
  assert.equal(result.verified, false);
  assert.equal(
    result.token,
    'VERIFICATION_WARNING: HARD_CHECKS_CLEAR_SOFT_REVIEW_DISPUTED',
  );
});

test('successful second review clears the first review failure', async (t) => {
  const f = await fixture(t, { reviewStatuses: ['FAIL', 'PASS'] });
  const result = await runExitGate(f.ctx);

  assert.equal(f.reviewCalls, 2);
  assert.equal(result.review.status, 'PASS');
  assert.equal(result.verified, true);
});

test('hard errors in a deliverable prevent verified sign-off', async (t) => {
  const f = await fixture(t, {
    content: 'Final engineering report contains #REF! error.\n',
  });
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.equal(result.hardClear, false);
  assert.ok(result.reports[1].issues.some((issue) => issue.includes('#REF!')));
});


test('numerical engineering task without a physics plan cannot pass verification', async (t) => {
  const f = await fixture(t, {
    instruction: 'Calculate the beam stress and verify the stress limit.',
  });
  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.equal(result.hardClear, false);
  assert.ok(result.reports[2].issues.some((issue) =>
    issue.includes('Independent engineering verification is missing')));
});

test('axial stress is independently recalculated from input and approved output files', async (t) => {
  const instruction = 'The calculated axial stress shall not exceed 250 MPa.';
  const plan = {
    checks: [{
      id: 'beam-stress',
      equation: 'axial_stress',
      inputs: {
        force: { file: 'loads.csv', row: 2, column: 2, unit: 'kN' },
        area: { file: 'loads.csv', row: 2, column: 3, unit: 'mm2' },
      },
      reported: {
        file: 'report.csv', row: 2, column: 2, unit: 'MPa', tolerance_pct: 1,
      },
      limit: {
        operator: 'max',
        value: 250000000,
        evidence: 'shall not exceed 250 MPa',
      },
    }],
  };

  const f = await fixture(t, {
    instruction,
    inputFiles: {
      'loads.csv': 'id,force_kN,area_mm2\nA,100,1000\n',
    },
    outputPath: 'report.csv',
    content: 'id,stress_MPa\nA,100\n',
    parsedFiles: [{ path: 'spec.txt', text: instruction }],
    plan,
  });

  const result = await runExitGate(f.ctx);

  assert.equal(result.reports[2].physics.status, 'pass');
  assert.equal(result.reports[2].physics.checks[0].matches, true);
  assert.equal(result.reports[2].physics.checks[0].limit, 'pass');
  assert.equal(result.verified, true);
});

test('incorrect reported axial stress fails independent verification', async (t) => {
  const instruction = 'The calculated axial stress shall not exceed 250 MPa.';
  const plan = {
    checks: [{
      id: 'beam-stress',
      equation: 'axial_stress',
      inputs: {
        force: { file: 'loads.csv', row: 2, column: 2, unit: 'kN' },
        area: { file: 'loads.csv', row: 2, column: 3, unit: 'mm2' },
      },
      reported: {
        file: 'report.csv', row: 2, column: 2, unit: 'MPa', tolerance_pct: 1,
      },
      limit: {
        operator: 'max',
        value: 250000000,
        evidence: 'shall not exceed 250 MPa',
      },
    }],
  };

  const f = await fixture(t, {
    instruction,
    inputFiles: {
      'loads.csv': 'id,force_kN,area_mm2\nA,100,1000\n',
    },
    outputPath: 'report.csv',
    content: 'id,stress_MPa\nA,200\n',
    parsedFiles: [{ path: 'spec.txt', text: instruction }],
    plan,
  });

  const result = await runExitGate(f.ctx);

  assert.equal(result.reports[2].physics.status, 'fail');
  assert.ok(result.reports[2].physics.issues.some((issue) =>
    issue.includes('back-calculation mismatch')));
  assert.equal(result.verified, false);
  assert.equal(result.hardClear, false);
});

test('required planned modification that was not performed blocks verification', async (t) => {
  const original = 'Original engineering data.\n';
  const f = await fixture(t, {
    inputFiles: { 'report.txt': original },
    deliverable: false,
    allowedEntries: [{ path: 'report.txt', action: 'modify' }],
  });

  const result = await runExitGate(f.ctx);

  assert.equal(result.verified, false);
  assert.equal(result.hardClear, false);
  assert.ok(result.reports[0].issues.some((issue) =>
    issue.includes('Required planned action was not performed: modify report.txt')));
});
