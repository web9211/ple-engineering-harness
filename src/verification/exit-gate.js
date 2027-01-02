import { readTaskFile } from '../workspace/discovery.js';
import { scanWorkspace, diffSnapshots, enforceWorkspaceGuard } from '../workspace/snapshot.js';
import { extractFileContent, scanErrorTokens } from '../parsers/index.js';
import { runPhysicsChecks, inspectTextForEngineeringWarnings } from './physics.js';
import { log } from '../utils/log.js';
import { buildReviewContext } from './review-context.js';

export function classifySecondReview(first, second) {
  if (second.status === 'PASS') return second;
  if (second.status === 'FAIL'
      && JSON.stringify(second.issues) === JSON.stringify(first.issues)) {
    return {
      ...second,
      status: 'DISPUTED',
      note: 'Same soft-review finding persisted after one bounded repair and re-review attempt; advanced to final hard checks.',
    };
  }
  return second;
}

const FORMULA_ERROR_TOKENS = ['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#NUM!', '#N/A', '#NULL!', '#SPILL!', '#CALC!'];

function collectWorkbookIssues(structured, path) {
  const issues = [];
  const warnings = [];
  if (structured?.kind !== 'xlsx') return { issues, warnings };
  for (const [sheetName, sheet] of Object.entries(structured.sheets || {})) {
    for (const [cellAddress, cell] of Object.entries(sheet.cells || {})) {
      if (!cell || typeof cell !== 'object') continue;
      if (cell.t === 'e') issues.push(`${path} [${sheetName}!${cellAddress}]: spreadsheet error cell ${cell.w || cell.v}.`);
      if (typeof cell.v === 'string' && FORMULA_ERROR_TOKENS.some((token) => cell.v.toUpperCase().includes(token))) {
        issues.push(`${path} [${sheetName}!${cellAddress}]: error token ${cell.v}.`);
      }
      if (typeof cell.v === 'number' && !Number.isFinite(cell.v)) issues.push(`${path} [${sheetName}!${cellAddress}]: non-finite numeric value.`);
      if (typeof cell.v === 'string' && /^(?:NaN|undefined)$/i.test(cell.v.trim())) issues.push(`${path} [${sheetName}!${cellAddress}]: invalid value ${cell.v}.`);
      if (cell.f && (cell.v === undefined || cell.v === null)) warnings.push(`${path} [${sheetName}!${cellAddress}]: formula has no cached value; this harness cannot independently recalculate every spreadsheet formula.`);
    }
  }
  return { issues, warnings };
}

function authorizedList(allowedEntries) {
  return (allowedEntries || []).map((item) =>
    `${item.optional === true ? 'optional' : 'required'} ${item.action}: ${item.path}`
  );
}

async function readOutputs(session, allowedEntries, config, ocrBudget, discovery) {
  const outputs = [];
  for (const item of allowedEntries) {
    if (item.action === 'delete') continue;
    try {
      const output = await readTaskFile(session, item.path, config, ocrBudget, discovery);
      outputs.push(output);
    } catch (error) {
      outputs.push({ path: item.path, size: 0, text: '', parseError: error.message, missing: true });
    }
  }
  return outputs;
}

async function runPass1(ctx) {
  const issues = [];
  const guard = await enforceWorkspaceGuard(ctx.session, ctx.baseline, ctx.allowedEntries);
  for (const item of guard.unauthorized) issues.push(`Unauthorized ${item.change} workspace path detected (not automatically restored): ${item.path}.`);
  const current = await scanWorkspace(ctx.session);
  const diff = diffSnapshots(ctx.baseline.map, current);
  const observedByAction = {
    create: new Set(diff.created),
    modify: new Set(diff.modified),
    delete: new Set(diff.deleted),
  };
  for (const item of ctx.allowedEntries) {
    if (item.optional === true) continue;
    if (!observedByAction[item.action]?.has(item.path)) {
      issues.push('Required planned action was not performed: ' + item.action + ' ' + item.path + '.');
    }
  }
  const outputs = await readOutputs(ctx.session, ctx.allowedEntries, ctx.config, ctx.discovery.ocrBudget, ctx.discovery);
  const optionalNotes = [];
  for (const output of outputs) {
    const optional = ctx.allowedEntries.some(
      (item) => item.path === output.path && item.optional === true
    );
    if (output.missing) {
      if (optional) optionalNotes.push(`Optional deliverable not produced: ${output.path}`);
      else issues.push(`Required deliverable is missing: ${output.path}`);
    } else if (!output.size) {
      if (optional) optionalNotes.push(`Optional deliverable is zero bytes: ${output.path}`);
      else issues.push(`Required deliverable is zero bytes: ${output.path}`);
    }
  }
  if (!ctx.allowedEntries.some((item) => item.action !== 'delete')) issues.push('No approved output deliverable was declared in the task plan.');
  return { pass: 1, name: 'Snapshot & File/Schema Integrity', issues, optionalNotes, guard, outputs, diff };
}

async function runPass2(ctx, outputs) {
  const issues = [];
  const warnings = [];
  for (const output of outputs) {
    if (output.missing) continue;
    if (output.transportTruncated) {
      issues.push(`${output.path}: file exceeds the evaluator's 10 MB read limit; full-file validation is unavailable.`);
    } else if (output.extractionTruncated || output.truncated) {
      issues.push(`${output.path}: parser extraction limits prevented full-file validation; inspect the complete deliverable before sign-off.`);
    }
    if (output.parseError) {
      // A parser not supporting a binary format is a warning; malformed text formats are hard failures.
      const ext = output.path.toLowerCase().split('.').pop();
      if (['json', 'yaml', 'yml', 'csv', 'tsv', 'xlsx', 'xls', 'xlsm', 'pdf', 'docx'].includes(ext)) {
        if (/Parser error|Invalid|unexpected|parse/i.test(output.parseError)) issues.push(`${output.path}: parse/format failure: ${output.parseError}`);
        else warnings.push(`${output.path}: parser warning: ${output.parseError}`);
      } else warnings.push(`${output.path}: parser warning: ${output.parseError}`);
    }
    const tokens = scanErrorTokens(output.text);
    if (tokens.length) issues.push(`${output.path}: contains error-like token(s): ${tokens.join(', ')}`);
    const workbook = collectWorkbookIssues(output.structured, output.path);
    issues.push(...workbook.issues);
    warnings.push(...workbook.warnings);
  }
  // Re-read authoritative revision files from disk, not only the initial in-memory context.
  const revisionAudit = [];
  for (const file of ctx.discovery.revisionFiles.slice(0, 12)) {
    try {
      const latest = await readTaskFile(ctx.session, file.path, ctx.config, ctx.discovery.ocrBudget, ctx.discovery);
      revisionAudit.push({
        path: file.path,
        text: latest.text.slice(0, 9000),
        transportTruncated: latest.transportTruncated,
        extractionTruncated: latest.extractionTruncated,
      });
      if (latest.transportTruncated) warnings.push(`Revision source ${file.path} exceeds the 10 MB read limit; the complete source could not be audited.`);
      else if (latest.extractionTruncated) warnings.push(`Revision source ${file.path} was only partially extracted; the complete source could not be audited.`);
    } catch (error) { warnings.push(`Could not re-read revision candidate ${file.path}: ${error.message}`); }
  }
  return { pass: 2, name: 'Syntax & Formula Scan', issues: [...new Set(issues)], warnings, revisionAudit };
}

async function runPass3(ctx) {
  const physics = await runPhysicsChecks(ctx.session, ctx.config, ctx.session.task.instruction, ctx.discovery.parsedFiles, ctx.allowedEntries, ctx.baseline, ctx.agent?.physicsCheckPlan || null);
  const outputs = await readOutputs(ctx.session, ctx.allowedEntries, ctx.config, ctx.discovery.ocrBudget, ctx.discovery);
  const warnings = [];
  for (const output of outputs) warnings.push(...inspectTextForEngineeringWarnings(output.text).map((w) => `${output.path}: ${w}`));
  const needsNumericalVerification = /stress|factor of safety|safety factor|voltage drop|flow rate|pressure drop|load combination|yield strength|deflection limit|torque limit|buckling|bearing (?:stress|capacity|pressure)|thermal limit|temperature limit|head loss|pump head|displacement limit|vibration limit|strain limit|fatigue (?:life|limit|strength)|weld (?:strength|stress)|power limit|current limit/i.test(ctx.session.task.instruction);
  if (physics.status === 'not_provided' && needsNumericalVerification) {
    warnings.push('No independent numerical back-calculation plan was supplied for a task with explicit engineering calculation constraints; numerical consistency remains unverified.');
  }
  const issues = physics.status === 'fail' ? physics.issues : [];
  if (physics.status === 'not_provided' && needsNumericalVerification) issues.push('Independent engineering verification is missing for explicitly stated numerical constraints; the harness cannot issue a fully verified sign-off.');
  return { pass: 3, name: 'Physics & Design Quality Gate', issues, warnings, physics };
}

function parseJsonContent(content) {
  const source = String(content || '').trim();
  try { return JSON.parse(source); } catch { /* extract JSON object from surrounding text */ }
  const start = source.indexOf('{'), end = source.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(source.slice(start, end + 1)); } catch { /* fallback */ }
  }
  return null;
}

export function normalizeReviewEntries(items, limit) {
  return (Array.isArray(items) ? items : []).slice(0, limit).map((item) => {
    if (typeof item === 'string') return item.slice(0, 1500);
    if (item && typeof item === 'object') {
      try {
        return JSON.stringify(item).slice(0, 1500);
      } catch {
        return '[Unserializable reviewer item]';
      }
    }
    return String(item).slice(0, 1500);
  });
}

async function reviewDeliverables(ctx) {
  const outputs = await readOutputs(ctx.session, ctx.allowedEntries, ctx.config, ctx.discovery.ocrBudget, ctx.discovery);
  const latestRevisionSources = [];
  for (const candidate of ctx.discovery.revisionFiles.slice(0, 12)) {
    try {
      const latest = await readTaskFile(ctx.session, candidate.path, ctx.config, ctx.discovery.ocrBudget, ctx.discovery);
      latestRevisionSources.push({
        path: candidate.path,
        text: latest.text,
        parseError: latest.parseError,
        transportTruncated: latest.transportTruncated,
        extractionTruncated: latest.extractionTruncated,
      });
    } catch (error) {
      latestRevisionSources.push({ path: candidate.path, readError: error.message });
    }
  }
  const revisionSources = buildReviewContext({
    parsedFiles: ctx.discovery.parsedFiles,
    revisionSources: latestRevisionSources,
    parseErrors: ctx.discovery.parseErrors,
    maxChars: 45000,
  });
  const optionalPaths = new Set(
    ctx.allowedEntries.filter((item) => item.optional === true).map((item) => item.path)
  );
  const deliverables = outputs.map((file) =>
    `DELIVERABLE ${optionalPaths.has(file.path) ? '[OPTIONAL; absence permitted]' : '[REQUIRED]'} ${file.path}\n${file.text || '[No extracted text]'}\nparse_error=${file.parseError || 'none'}\ntruncated=${Boolean(file.truncated)}`
  ).join('\n\n').slice(0, 45000);
  const reviewMessages = [
    { role: 'system', content: 'You are a cautious document-quality reviewer. Inspect task requirements and actual on-disk deliverables. Return ONLY JSON with keys status (PASS, FAIL, or UNSURE), issues (array), evidence (array), completeness (array). Do not invent requirements. Every issue must cite an exact source quote and exact output path/sheet/cell when possible. Do not penalize an intentionally blank or rounded field unless task evidence requires otherwise. Compare against the latest effective revision, not stale drafts.' },
    { role: 'user', content: `TASK INSTRUCTION:\n${ctx.session.task.instruction}\n\nREVISION / SPEC EVIDENCE:\n${revisionSources}\n\nAPPROVED DELIVERABLES:\n${authorizedList(ctx.allowedEntries).join('\n')}\n\nACTUAL DELIVERABLE CONTENT READ BACK FROM DISK:\n${deliverables}\n\nCheck latest-revision consistency, requested deliverables, requested tables/headers/figures, unit consistency, and explicitly stated constraints. Return strict JSON.` },
  ];
  const remaining = ctx.session.remainingTimeSec?.();
  const requestTimeoutMs = remaining == null
    ? Math.min(ctx.config.modelTimeoutMs, 120000)
    : Math.max(1000, Math.min(ctx.config.modelTimeoutMs, (remaining - 3) * 1000));
  const response = await ctx.model.chat(
    reviewMessages,
    [],
    { response_format: { type: 'json_object' }, requestTimeoutMs },
    ctx.session.abortController?.signal,
  );
  const parsed = parseJsonContent(response.message?.content);
  if (!parsed || !['PASS', 'FAIL', 'UNSURE'].includes(parsed.status)) {
    return { status: 'UNSURE', issues: ['Reviewer response was not valid structured JSON.'], evidence: [], completeness: [], raw: response.message?.content || '' };
  }
  const issues = normalizeReviewEntries(parsed.issues, 20);
  const evidence = normalizeReviewEntries(parsed.evidence, 20);
  const completeness = normalizeReviewEntries(parsed.completeness, 30);

  // A reviewer cannot approve while reporting unresolved findings.
  const status = parsed.status === 'PASS' && (issues.length || completeness.length)
    ? 'UNSURE'
    : parsed.status;

  return {
    status,
    issues,
    evidence,
    completeness,
  };
}

async function runPass5(ctx) {
  const pass1 = await runPass1(ctx);
  const pass2 = await runPass2(ctx, pass1.outputs);
  const pass3 = await runPass3(ctx);
  return {
    pass: 5, name: 'Final Sign-Off',
    issues: [...pass1.issues, ...pass2.issues, ...pass3.issues],
    warnings: [...pass2.warnings, ...pass3.warnings],
    hardChecks: { pass1, pass2, pass3 },
  };
}

export async function runExitGate(ctx) {
  const reports = [];
  const repair = async (passReport, passLabel) => {
    const issues = [...(passReport.issues || []), ...(passReport.warnings || []).map((w) => `WARNING: ${w}`)];
    if (issues.length) {
      ctx.session.log(`Exit gate ${passLabel}: ${issues.length} item(s) require repair/review.`);
      await ctx.agent.continueWith(`EXIT GATE ${passLabel} FINDINGS\n${issues.map((issue) => `- ${issue}`).join('\n')}\n\nFix hard failures only where a task-supported correction exists. Re-read exact files. If a soft review flag appears inconsistent with an explicit requirement, provide the precise quote and output location. Do not alter unrelated inputs.`);
    }
  };

  const pass1 = await runPass1(ctx); reports.push(pass1); await repair(pass1, 'PASS 1 — Snapshot & File/Schema Integrity');
  const pass2 = await runPass2(ctx, await readOutputs(ctx.session, ctx.allowedEntries, ctx.config, ctx.discovery.ocrBudget, ctx.discovery)); reports.push(pass2); await repair(pass2, 'PASS 2 — Syntax, Formula & Revision Cross-Check');
  const pass3 = await runPass3(ctx); reports.push(pass3); await repair(pass3, 'PASS 3 — Physics & Design Quality');

  let review = { status: 'UNSURE', issues: ['Review not run.'], evidence: [], completeness: [] };
  try { review = await reviewDeliverables(ctx); }
  catch (error) { review = { status: 'UNSURE', issues: [`Reviewer unavailable: ${error.message}`], evidence: [], completeness: [] }; }
  const pass4 = { pass: 4, name: 'Latest Revision Audit & Deliverable Completeness', issues: review.status === 'FAIL' ? review.issues : [], warnings: review.status === 'UNSURE' ? review.issues : [], review };
  reports.push(pass4);
  if (review.status !== 'PASS') {
    await repair(pass4, 'PASS 4 — Latest Revision Audit & Completeness');
    // One bounded rebuttal/recheck only. The same file is never debated in an unbounded loop.
    try {
      const second = await reviewDeliverables(ctx);
      pass4.secondReview = second;
      review = classifySecondReview(review, second);
    } catch (error) {
      review = { ...review, status: 'UNSURE', note: `Second review unavailable: ${error.message}` };
    }
  }

  const pass5 = await runPass5(ctx);
  pass5.reviewStatus = review.status;
  pass5.review = review;
  reports.push(pass5);

  const hardClear = pass5.issues.length === 0;
  const reviewClear = review.status === 'PASS' &&
    (review.issues?.length || 0) === 0 &&
    (review.completeness?.length || 0) === 0;
  const verified = hardClear && reviewClear;
  let token;
  if (verified) token = 'VERIFICATION_PASSED: ALL_CHECKS_CLEAR';
  else if (hardClear && review.status === 'DISPUTED') token = 'VERIFICATION_WARNING: HARD_CHECKS_CLEAR_SOFT_REVIEW_DISPUTED';
  else token = 'UNVERIFIED_WITH_ERRORS';

  const summaryLines = [
    token,
    `Five-pass exit gate completed. Hard checks: ${hardClear ? 'clear' : 'issues remain'}. Contextual review: ${review.status}.`,
    `Approved deliverables: ${ctx.allowedEntries.map((item) => `${item.action} ${item.path}`).join('; ') || 'none'}.`,
  ];
  if (pass5.issues.length) summaryLines.push(`Unresolved hard issues: ${pass5.issues.join(' | ').slice(0, 5000)}`);
  if (review.issues?.length) summaryLines.push(`Review notes: ${review.issues.join(' | ').slice(0, 3000)}`);
  const warnings = [...reports.flatMap((report) => report.warnings || []), ...reports.flatMap((report) => report.optionalNotes || []), ...(review.completeness || [])];
  if (warnings.length) summaryLines.push(`Warnings: ${[...new Set(warnings)].join(' | ').slice(0, 3000)}`);

  log.info('Five-pass exit gate completed', { verified, hard_clear: hardClear, review_status: review.status, issue_count: pass5.issues.length });
  ctx.session.log(`Exit gate completed: ${token}; hard_issue_count=${pass5.issues.length}; review=${review.status}.`);
  return { verified, hardClear, review, reports, token, finalMessage: summaryLines.join('\n') };
}
