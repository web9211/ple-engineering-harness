import { parseCsv, scanErrorTokens } from '../parsers/index.js';
import { log } from '../utils/log.js';

function getXlsxApi(mod) { return mod.default?.read ? mod.default : mod; }

function colLettersToIndex(value) {
  const text = String(value ?? '').trim().toUpperCase();
  if (/^\d+$/.test(text)) return Number(text) - 1;
  let result = 0;
  for (const char of text) result = result * 26 + char.charCodeAt(0) - 64;
  return result - 1;
}

function jsonPointer(value, pointer) {
  if (pointer == null || pointer === '') return value;
  const parts = String(pointer).replace(/^\//, '').split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  return parts.reduce((current, part) => current == null ? undefined : current[part], value);
}

async function readReference(session, ref, cache) {
  if (!ref?.file) throw new Error('Reference is missing file path');
  const key = ref.file;
  if (!cache.has(key)) {
    const { buffer, size, truncated } = await session.readFile(key);
    if (truncated || size > 10 * 1024 * 1024) throw new Error(`${key} exceeds the 10 MB file-read limit`);
    cache.set(key, buffer);
  }
  const buffer = cache.get(key);
  const ext = String(ref.file).toLowerCase().split('.').pop();
  if (['xlsx', 'xls', 'xlsm', 'xlsb'].includes(ext)) {
    const mod = await import('xlsx');
    const XLSX = getXlsxApi(mod);
    const workbook = XLSX.read(buffer, { type: 'buffer', cellFormula: true, cellText: true });
    const sheet = workbook.Sheets[ref.sheet || workbook.SheetNames[0]];
    if (!sheet) throw new Error(`Sheet not found in ${ref.file}: ${ref.sheet}`);
    const cell = sheet[String(ref.cell || '').toUpperCase()];
    if (!cell) throw new Error(`Cell ${ref.cell} is missing in ${ref.file}`);
    return cell.v;
  }
  if (ext === 'csv' || ext === 'tsv') {
    const rows = parseCsv(buffer.toString('utf8'), ext === 'tsv' ? '\t' : ',');
    const row = Math.max(0, Number(ref.row || 1) - 1);
    const column = colLettersToIndex(ref.column ?? 1);
    return rows[row]?.[column];
  }
  if (ext === 'json') {
    const value = JSON.parse(buffer.toString('utf8'));
    return jsonPointer(value, ref.pointer ?? '');
  }
  throw new Error(`Reference selector not supported for ${ext}; use xlsx, csv, or json.`);
}

const FORCE_TO_N = { n: 1, newton: 1, newtons: 1, kn: 1000, lbf: 4.4482216153, kip: 4448.2216153 };
const AREA_TO_M2 = { 'm2': 1, 'm^2': 1, 'mm2': 1e-6, 'mm^2': 1e-6, 'cm2': 1e-4, 'cm^2': 1e-4, 'in2': 0.00064516, 'in^2': 0.00064516 };
const LENGTH_TO_M = { m: 1, meter: 1, meters: 1, mm: 0.001, cm: 0.01, km: 1000, ft: 0.3048, in: 0.0254 };
const CURRENT_TO_A = { a: 1, amp: 1, amps: 1, ka: 1000, ma: 0.001 };
const VOLTAGE_TO_V = { v: 1, volt: 1, volts: 1, kv: 1000, mv: 0.001 };
const STRESS_TO_PA = { pa: 1, kpa: 1000, mpa: 1e6, gpa: 1e9, psi: 6894.757293, ksi: 6894757.293 };
const FLOW_TO_M3S = { 'm3/s': 1, 'm^3/s': 1, 'l/s': 0.001, 'l/min': 1 / 60000, 'm3/h': 1 / 3600, 'm^3/h': 1 / 3600 };
const VELOCITY_TO_MS = { 'm/s': 1, 'mm/s': 0.001, 'cm/s': 0.01, 'km/h': 1 / 3.6, 'ft/s': 0.3048, 'in/s': 0.0254 };
const RESISTIVITY_TO_OHM_M = { 'ohm*m': 1, 'ohm-m': 1, 'ohm.m': 1, 'ω·m': 1, 'ωm': 1, 'μω·cm': 1e-8, 'uohm*cm': 1e-8 };

function unitScale(unit, table, label) {
  const key = String(unit || '').trim().toLowerCase().replaceAll(' ', '');
  if (!(key in table)) throw new Error(`Unsupported ${label} unit: ${unit}`);
  return table[key];
}

function numeric(value, name) {
  if (value === null || value === undefined ||
      (typeof value === 'string' && value.trim() === '') ||
      (typeof value !== 'number' && typeof value !== 'string')) {
    throw new Error(`${name} is missing or is not a valid numeric value in the actual deliverable`);
  }
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} is not a finite number in the actual deliverable`);
  return number;
}

function valueWithUnit(ref, value, table, label, baseUnit) {
  const unit = String(ref?.unit || '').trim();
  if (!unit) throw new Error(`${label} unit must be declared in the engineering-check plan`);
  return { value: numeric(value, ref.file), unit, base: numeric(value, ref.file) * unitScale(unit, table, label) };
}

function calculate(check, values) {
  const i = check.inputs || {};
  switch (check.equation) {
    case 'axial_stress': {
      const force = valueWithUnit(i.force, values.force, FORCE_TO_N, 'force', 'N').base;
      const area = valueWithUnit(i.area, values.area, AREA_TO_M2, 'area', 'm2').base;
      if (area <= 0) throw new Error('Area must be positive');
      const pa = force / area;
      return { baseValue: pa, baseUnit: 'Pa', display: { Pa: pa, kPa: pa / 1e3, MPa: pa / 1e6, GPa: pa / 1e9 } };
    }
    case 'factor_of_safety': {
      if (!i.capacity?.unit || !i.demand?.unit) throw new Error('Capacity and demand units must both be declared for factor-of-safety verification');
      if (String(i.capacity.unit).toLowerCase() !== String(i.demand.unit).toLowerCase()) {
        throw new Error('Capacity and demand units differ; convert them to the same unit before checking factor of safety');
      }
      const capacity = numeric(values.capacity, i.capacity?.file);
      const demand = numeric(values.demand, i.demand?.file);
      if (capacity < 0 || demand <= 0) throw new Error('Capacity must be non-negative and demand must be positive');
      const result = capacity / demand;
      return { baseValue: result, baseUnit: '1', display: { '1': result } };
    }
    case 'dc_voltage_drop':
    case 'three_phase_voltage_drop': {
      const rho = numeric(values.resistivity, i.resistivity?.file) * unitScale(i.resistivity?.unit, RESISTIVITY_TO_OHM_M, 'resistivity');
      const length = valueWithUnit(i.length, values.length, LENGTH_TO_M, 'length', 'm').base;
      const current = valueWithUnit(i.current, values.current, CURRENT_TO_A, 'current', 'A').base;
      const area = valueWithUnit(i.conductorArea, values.conductorArea, AREA_TO_M2, 'area', 'm2').base;
      const voltage = valueWithUnit(i.supplyVoltage, values.supplyVoltage, VOLTAGE_TO_V, 'voltage', 'V').base;
      if (rho <= 0 || length <= 0 || area <= 0 || voltage <= 0) throw new Error('Resistivity, length, area, and supply voltage must be positive');
      const multiplier = check.equation === 'three_phase_voltage_drop' ? Math.sqrt(3) : 2;
      const volts = multiplier * rho * length * current / area;
      const percent = (volts / voltage) * 100;
      return { baseValue: percent, baseUnit: '%', display: { V: volts, '%': percent } };
    }
    case 'flow_rate': {
      const area = valueWithUnit(i.area, values.area, AREA_TO_M2, 'area', 'm2').base;
      const velocity = numeric(values.velocity, i.velocity?.file) * unitScale(i.velocity?.unit || 'm/s', VELOCITY_TO_MS, 'velocity');
      if (area <= 0 || velocity < 0) throw new Error('Flow area must be positive and velocity non-negative');
      const m3s = area * velocity;
      return { baseValue: m3s, baseUnit: 'm3/s', display: { 'm3/s': m3s, 'm3/h': m3s * 3600, 'l/s': m3s * 1000 } };
    }
    default: throw new Error(`Unsupported equation: ${check.equation}`);
  }
}

function convertReported(check, raw) {
  const unit = String(check.reported?.unit || '').trim();
  const equation = check.equation;
  if (equation === 'axial_stress') return numeric(raw, check.reported.file) * unitScale(unit, STRESS_TO_PA, 'stress');
  if (equation === 'flow_rate') return numeric(raw, check.reported.file) * unitScale(unit, FLOW_TO_M3S, 'flow');
  if (equation === 'factor_of_safety') {
    if (!['1', 'dimensionless', 'ratio'].includes(unit.toLowerCase())) throw new Error('Factor-of-safety reported unit must be declared as 1, dimensionless, or ratio');
    return numeric(raw, check.reported.file);
  }
  if (equation === 'dc_voltage_drop' || equation === 'three_phase_voltage_drop') {
    if (unit === '%') return numeric(raw, check.reported.file);
    if (unit.toLowerCase() === 'v') return numeric(raw, check.reported.file);
    throw new Error(`Unsupported reported voltage-drop unit: ${unit}`);
  }
  throw new Error('Unsupported equation output');
}

function convertLimitValue(check, value, unit) {
  const declaredUnit = String(unit ?? '').trim().toLowerCase();
  if (!declaredUnit) throw new Error('Every engineering limit must declare its unit');

  switch (check.equation) {
    case 'axial_stress':
      return numeric(value, 'limit') * unitScale(unit, STRESS_TO_PA, 'stress');
    case 'factor_of_safety':
      if (!['1', 'dimensionless', 'ratio'].includes(declaredUnit)) {
        throw new Error('Factor-of-safety limit unit must be 1, dimensionless, or ratio');
      }
      return numeric(value, 'limit');
    case 'dc_voltage_drop':
    case 'three_phase_voltage_drop':
      if (!['%', 'percent'].includes(declaredUnit)) {
        throw new Error('Voltage-drop limits must use percent (%) because the independent result is compared as a percentage');
      }
      return numeric(value, 'limit');
    case 'flow_rate':
      return numeric(value, 'limit') * unitScale(unit, FLOW_TO_M3S, 'flow');
    default:
      throw new Error('Limits are unsupported for equation: ' + check.equation);
  }
}

function evidencePresent(evidence, instruction, parsedFiles) {
  const quote = String(evidence || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (quote.length < 12) return false;
  const corpus = [instruction, ...parsedFiles.map((file) => file.text || '')].join('\n').replace(/\s+/g, ' ').toLowerCase();
  return corpus.includes(quote);
}

function limitEvidenceMatches(limit, instruction, parsedFiles) {
  if (!evidencePresent(limit.evidence, instruction, parsedFiles)) return false;

  const quote = String(limit.evidence).replace(/\s+/g, ' ').toLowerCase();
  const isBetween = limit.operator === 'between';
  const values = isBetween ? limit.range : [limit.value];

  if (!Array.isArray(values) || values.length !== (isBetween ? 2 : 1)) return false;

  const unit = String(limit.unit ?? '').trim().toLowerCase();
  if (!unit) return false;

  const aliases = {
    '%': ['%', 'percent', 'percentage'],
    percent: ['%', 'percent', 'percentage'],
    percentage: ['%', 'percent', 'percentage'],
    pa: ['pa', 'pascal', 'pascals'],
    kpa: ['kpa'],
    mpa: ['mpa'],
    gpa: ['gpa'],
    psi: ['psi'],
    ksi: ['ksi'],
    'm3/s': ['m3/s', 'm^3/s'],
    'm^3/s': ['m3/s', 'm^3/s'],
    'l/s': ['l/s', 'litre per second', 'liter per second'],
    'l/min': ['l/min', 'litre per minute', 'liter per minute'],
    'm3/h': ['m3/h', 'm^3/h'],
    'm^3/h': ['m3/h', 'm^3/h'],
    '1': ['dimensionless', 'ratio'],
    dimensionless: ['dimensionless', 'ratio'],
    ratio: ['dimensionless', 'ratio']
  };

  const acceptedUnits = aliases[unit] || [unit];

  function valueHasAdjacentUnit(value) {
    if (value === null || value === undefined || String(value).trim() === '') return false;
    const target = Number(value);
    if (!Number.isFinite(target)) return false;

    const matches = quote.matchAll(/[-+]?(?:\d+\.?\d*|\.\d+)/g);

    for (const match of matches) {
      if (Number(match[0]) !== target) continue;

      const suffix = quote.slice(match.index + match[0].length).trimStart();

      for (const alias of acceptedUnits) {
        if (!suffix.startsWith(alias)) continue;
        const next = suffix.slice(alias.length, alias.length + 1);

        if (!/[a-z0-9]/i.test(next)) return true;
      }
    }

    return false;
  }

  for (const value of values) {
    if (!valueHasAdjacentUnit(value)) return false;
  }

  if (limit.operator === 'max') {
    return /\b(?:maximum|max|at most|no more than|not exceed|shall not exceed|must not exceed|does not exceed|less than|below|up to)\b|<=|≤|</i.test(quote);
  }

  if (limit.operator === 'min') {
    return /\b(?:minimum|min|at least|no less than|not below|greater than|above)\b|>=|≥|>/i.test(quote);
  }

  if (isBetween) {
    return /\b(?:between|from|range|ranging)\b/i.test(quote);
  }

  return false;
}

function normalizeReferencePath(value, workdir) {
  let path = String(value || '').replace(/\\/g, '/').trim();
  if (path.startsWith(`${workdir}/`)) path = path.slice(workdir.length + 1);
  else if (path === workdir) path = '';
  return path.replace(/^\.\//, '').replace(/^\/+/, '');
}

export async function runPhysicsChecks(session, config, instruction, parsedFiles, allowedEntries = [], baseline = null, plan = null) {
  if (!plan) return { status: 'not_provided', checks: [], issues: [], note: 'No in-memory engineering check plan was produced.' };
  if (!Array.isArray(plan.checks)) return { status: 'fail', checks: [], issues: ['Engineering check plan must contain a checks array.'] };
  if (plan.checks.length === 0) return { status: 'fail', checks: [], issues: ['Engineering check plan contains no independent checks. Remove it when no supported numerical check is applicable.'] };
  if (plan.checks.length > 100) return { status: 'fail', checks: [], issues: [`Engineering check plan has ${plan.checks.length} checks; the safe processing limit is 100. Split it into task-supported groups rather than silently omitting checks.`] };

  const permittedInputs = new Set([
    ...(baseline?.map?.keys?.() || []),
    ...allowedEntries.filter((entry) => entry.action !== 'delete').map((entry) => entry.path),
  ]);
  const permittedOutputs = new Set(allowedEntries.filter((entry) => entry.action !== 'delete').map((entry) => entry.path));
  const validateRef = (ref, label, mustBeOutput = false) => {
    const path = normalizeReferencePath(ref?.file, session.workdir);
    if (!path || path.split('/').includes('..')) throw new Error(`${label} has an invalid or escaping file path`);
    if (!permittedInputs.has(path)) throw new Error(`${label} references a file outside the baseline workspace and approved outputs: ${path}`);
    if (mustBeOutput && !permittedOutputs.has(path)) throw new Error(`${label} must read a final value from an approved deliverable, not an input/reference file: ${path}`);
    return { ...ref, file: path };
  };

  const cache = new Map();
  const results = [];
  const issues = [];
  for (const rawCheck of plan.checks.slice(0, 100)) {
    const check = { ...rawCheck, inputs: {} };
    try {
      for (const [name, ref] of Object.entries(rawCheck.inputs || {})) check.inputs[name] = validateRef(ref, `Input ${name}`);
      check.reported = validateRef(rawCheck.reported, 'Reported result', true);
      const names = Object.keys(check.inputs);
      const values = {};
      for (const name of names) values[name] = await readReference(session, check.inputs[name], cache);
      const computed = calculate(check, values);
      const reportedRaw = await readReference(session, check.reported, cache);
      const reported = convertReported(check, reportedRaw);
      let computedForCompare = computed.baseValue;
      if ((check.equation === 'dc_voltage_drop' || check.equation === 'three_phase_voltage_drop') && String(check.reported?.unit || '').toLowerCase() === 'v') {
        computedForCompare = computed.display.V;
      }
      const toleranceRaw = check.reported?.tolerance_pct ?? 0;
      const tolerancePct = Number(toleranceRaw);
      if (!Number.isFinite(tolerancePct) || tolerancePct < 0 || tolerancePct > 2) {
        throw new Error('Reported numerical tolerance must be between 0 and 2 percent; broader tolerances require an independently justified verification method.');
      }

      if (tolerancePct > 0) {
        const toleranceEvidence = String(check.reported?.tolerance_evidence ?? '');
        if (!evidencePresent(toleranceEvidence, instruction, parsedFiles)) {
          throw new Error('A nonzero numerical tolerance requires an exact task or specification evidence quote.');
        }

        const toleranceTokens = toleranceEvidence.toLowerCase().match(/[-+]?(?:\d+\.?\d*|\.\d+)|%|percent|percentage/g) || [];
        let toleranceBoundToPercent = false;

        for (let i = 0; i < toleranceTokens.length - 1; i++) {
          if (
            Number(toleranceTokens[i]) === tolerancePct &&
            ['%', 'percent', 'percentage'].includes(toleranceTokens[i + 1])
          ) {
            toleranceBoundToPercent = true;
            break;
          }
        }

        if (!toleranceBoundToPercent) {
          throw new Error('Tolerance evidence must explicitly bind the declared numerical tolerance to its percent unit.');
        }
      }
      const tolerance = tolerancePct === 0 ? 0 : Math.max(Math.abs(computedForCompare) * tolerancePct / 100, 1e-9);
      const difference = Math.abs(computedForCompare - reported);
      const matches = difference <= tolerance;
      if (!matches) issues.push(`${check.id || check.equation}: back-calculation mismatch (computed ${computedForCompare} ${check.reported?.unit || computed.baseUnit}, deliverable ${reportedRaw}).`);

      let limitResult = 'not_declared';
      if (check.limit) {
        if (!limitEvidenceMatches(check.limit, instruction, parsedFiles)) {
          limitResult = 'unverified_evidence';
          issues.push(`${check.id || check.equation}: limit not enforced because its evidence quote was not found in the task sources.`);
        } else {
          const compared = computed.baseValue;
          if (check.limit.operator === 'max') {
        const limitValue = convertLimitValue(check, check.limit.value, check.limit.unit);
        limitResult = compared <= limitValue ? 'pass' : 'fail';
      } else if (check.limit.operator === 'min') {
        const limitValue = convertLimitValue(check, check.limit.value, check.limit.unit);
        limitResult = compared >= limitValue ? 'pass' : 'fail';
      } else if (check.limit.operator === 'between' && Array.isArray(check.limit.range) && check.limit.range.length === 2) {
        const lower = convertLimitValue(check, check.limit.range[0], check.limit.unit);
        const upper = convertLimitValue(check, check.limit.range[1], check.limit.unit);
        if (lower > upper) throw new Error('Between-limit lower bound exceeds upper bound');
        limitResult = compared >= lower && compared <= upper ? 'pass' : 'fail';
      } else throw new Error('Limit operator must be max, min, or between with a two-value range');
          if (limitResult === 'fail') issues.push(`${check.id || check.equation}: computed value ${compared} violates task-sourced ${check.limit.operator} limit.`);
        }
      }
      results.push({ id: check.id, equation: check.equation, computed, reported: reportedRaw, matches, difference, tolerance, limit: limitResult });
    } catch (error) {
      issues.push(`${check.id || check.equation || 'unnamed check'}: ${error.message}`);
      results.push({ id: check.id, equation: check.equation, status: 'error', error: error.message });
    }
  }
  const status = issues.length ? 'fail' : 'pass';
  log.info('Independent engineering checks completed', { check_count: results.length, issue_count: issues.length, status });
  return { status, checks: results, issues };
}

export function inspectTextForEngineeringWarnings(text) {
  const warnings = [];
  const source = String(text || '');
  const errorTokens = scanErrorTokens(source);
  if (errorTokens.length) warnings.push(`Spreadsheet/document error tokens: ${errorTokens.join(', ')}`);
  if (/(?:^|[^A-Za-z0-9])-(?:\d+(?:\.\d+)?)\s*(?:mm|cm|m|km|in|ft)\b/i.test(source)) warnings.push('Negative dimension-like value detected; confirm against task context.');
  if (/\b(?:mm)\b/i.test(source) && /\b(?:m)\b/i.test(source)) warnings.push('Both mm and m occur in the same extracted content; verify that conversions are explicit.');
  if (/\b(?:kn)\b/i.test(source) && /\b(?:n)\b/i.test(source)) warnings.push('Both kN and N occur in the same extracted content; verify magnitude conversions.');
  return warnings;
}
