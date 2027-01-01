import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { log } from '../utils/log.js';

function snapshotScript() {
  return String.raw`
set -euo pipefail
find . \( -type d \( -name .git -o -name node_modules \) -prune \) -o \( -type f -o -type l \) -print0 |
while IFS= read -r -d '' f; do
  if [ -L "$f" ]; then
    kind=symlink
    target=$(readlink -- "$f")
    h=$(printf '%s' "$target" | sha256sum | cut -d ' ' -f1)
    s=$(printf '%s' "$target" | wc -c | tr -d ' ')
  else
    kind=file
    h=$(sha256sum < "$f" | cut -d ' ' -f1)
    s=$(stat -c '%s' -- "$f")
  fi
  m=$(stat -c '%y' -- "$f")
  p=$(printf '%s' "$f" | base64 -w0)
  printf '%s\t%s\t%s\t%s\t%s\0' "$h" "$s" "$m" "$kind" "$p"
done | gzip -c | base64 -w0
`;
}

function parseSnapshotBuffer(buffer) {
  const bytes = Buffer.from(buffer);
  const raw = bytes.toString('utf8');
  if (!Buffer.from(raw, 'utf8').equals(bytes)) {
    throw new Error('Snapshot metadata is not valid UTF-8');
  }
  if (raw && !raw.endsWith('\0')) {
    throw new Error('Snapshot metadata has an unterminated record');
  }

  const map = new Map();
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const parts = record.split('\t');
    if (parts.length !== 5) {
      throw new Error('Snapshot metadata contains a malformed record');
    }

    const [hash, sizeText, mtime, kind, pathB64] = parts;
    if (!/^[a-f0-9]{64}$/i.test(hash)
        || !/^\d+$/.test(sizeText)
        || !Number.isSafeInteger(Number(sizeText))
        || !mtime
        || !['file', 'symlink'].includes(kind)
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(pathB64)) {
      throw new Error('Snapshot metadata contains invalid fields');
    }

    const pathBytes = Buffer.from(pathB64, 'base64');
    if (pathBytes.toString('base64') !== pathB64) {
      throw new Error('Snapshot metadata contains invalid path encoding');
    }

    const decodedPath = pathBytes.toString('utf8');
    if (!Buffer.from(decodedPath, 'utf8').equals(pathBytes)) {
      throw new Error('Snapshot metadata contains an invalid path');
    }

    const path = decodedPath.replace(/^\.\//, '');
    const segments = path.split('/');
    if (!path || path.startsWith('/')
        || segments.some((part) => !part || part === '.' || part === '..')
        || path.includes('\0')) {
      throw new Error('Snapshot metadata contains an unsafe path');
    }
    if (map.has(path)) {
      throw new Error('Snapshot metadata contains a duplicate path');
    }

    map.set(path, { hash, size: Number(sizeText), mtime, kind });
  }
  return map;
}
export function parseSnapshotOutput(output) {
  const encoded = String(output || '').trim();
  if (!encoded) throw new Error('Workspace scan returned no metadata.');
  try {
    return parseSnapshotBuffer(gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: 10 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(`Could not decode the in-memory workspace metadata stream: ${error.message}`);
  }
}

export async function scanWorkspace(session) {
  const result = await session.exec(snapshotScript(), 600);
  if (result.exit_code !== 0 || result.timed_out || result.truncated) {
    const reason = result.truncated ? 'metadata exceeded the evaluator exec-output limit' : (result.output || 'unknown error');
    throw new Error(`Workspace scan failed${result.timed_out ? ' (timed out)' : ''}: ${String(reason).slice(0, 500)}`);
  }
  return parseSnapshotOutput(result.output);
}

export async function createBaseline(session) {
  const map = await scanWorkspace(session);
  log.info('In-memory workspace baseline created', { file_count: map.size });
  return { map, createdAt: new Date().toISOString() };
}

export function diffSnapshots(before, after) {
  const created = [], modified = [], deleted = [];
  for (const [path, item] of after) {
    if (!before.has(path)) created.push(path);
    else {
      const previous = before.get(path);
      if (previous.hash !== item.hash || previous.size !== item.size || previous.mtime !== item.mtime || (previous.kind || 'file') !== (item.kind || 'file')) modified.push(path);
    }
  }
  for (const path of before.keys()) if (!after.has(path)) deleted.push(path);
  return { created, modified, deleted };
}

function normalizePath(value, workdir) {
  if (typeof value !== 'string') return '';
  let path = value.trim().replace(/\\/g, '/');
  if (!path || path.includes('\0')) return '';

  const root = String(workdir || '').replace(/\/+$/, '');
  if (root && path === root) return '';
  if (root && path.startsWith(root + '/')) {
    path = path.slice(root.length + 1);
  } else if (path.startsWith('/')) {
    return '';
  }

  path = path.replace(/^\.\//, '');
  if (!path || /^[A-Za-z]:/.test(path)) return '';
  const segments = path.split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) return '';
  return path;
}

export function normalizePlanPaths(plan, workdir) {
  const entries = Array.isArray(plan?.deliverables) ? plan.deliverables : [];
  return entries
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({ ...item, path: normalizePath(item.path, workdir) }))
    .filter((item) =>
      item.path && ['create', 'modify', 'delete'].includes(item.action)
    );
}
function normalizeEvidenceText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u0060*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function containsExactPath(text, path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp('(^|[^a-z0-9_/-])' + escaped + '($|[\\s,;:!?)}\\]`]|\\.(?![a-z0-9]))', 'i');
  return pattern.test(text);
}

function newFileNameMatchesEvidence(path, evidence) {
  const filename = path.split('/').pop() || '';
  const stem = filename.replace(/\.[^.]+$/, '').toLowerCase();
  const nameTokens = stem.split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
  const evidenceTokens = new Set(
    String(evidence || '').toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3)
  );
  return nameTokens.length > 0 && nameTokens.some((token) => evidenceTokens.has(token));
}

function hasPathSpecificOptionalIntent(path, evidence) {
  const filename = path.split('/').pop() || '';
  const stem = filename.replace(/\.[^.]+$/, '').toLowerCase();
  const nameTokens = [...new Set(
    stem.split(/[^a-z0-9]+/).filter((token) => token.length >= 3)
  )];
  const words = normalizeEvidenceText(evidence).match(/[a-z0-9]+/g) || [];
  const copulas = new Set([
    'is', 'are', 'was', 'were', 'be', 'remains',
    'marked', 'labelled', 'labeled', 'considered', 'deemed',
  ]);
  const obligations = new Set(['required', 'mandatory', 'must', 'shall']);

  for (const token of nameTokens) {
    for (let index = 0; index < words.length; index++) {
      if (words[index] !== token) continue;

      const nearby = words.slice(
        Math.max(0, index - 3),
        Math.min(words.length, index + 4),
      );
      if (nearby.some((word) => obligations.has(word))) continue;

      for (let optionIndex = 0; optionIndex < words.length; optionIndex++) {
        if (!['optional', 'optionally'].includes(words[optionIndex])) continue;

        const preceding = words.slice(Math.max(0, optionIndex - 2), optionIndex);
        if (preceding.includes('not') || preceding.includes('never')) continue;

        if (optionIndex < index && index - optionIndex <= 4) return true;

        if (
          index < optionIndex &&
          optionIndex - index <= 3 &&
          words.slice(index + 1, optionIndex).some((word) => copulas.has(word))
        ) {
          return true;
        }
      }

      for (let i = 0; i < words.length; i++) {
        if (words[i] === 'may') {
          for (let j = i + 1; j <= Math.min(words.length - 1, i + 3); j++) {
            if (words[j] !== 'include') continue;
            if (!words.slice(i + 1, j).every((word) =>
              ['also', 'optionally'].includes(word)
            )) continue;
            if (index > j && index - j <= 4) return true;
          }
        }

        const conditions = [
          ['if', 'applicable'],
          ['if', 'available'],
          ['if', 'needed'],
          ['where', 'applicable'],
          ['as', 'needed'],
        ];

        for (const [first, second] of conditions) {
          if (words[i] !== first || words[i + 1] !== second) continue;
          if (index < i && i - index <= 4) return true;
          if (index > i + 1 && index - (i + 1) <= 4) return true;
        }
      }
    }
  }

  return false;
}


function hasPathSpecificModifyProhibition(targetPath, instructionText) {
  const target = String(targetPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+/g, '/')
    .toLowerCase();

  const basename = target.split('/').pop() || '';
  const stem = basename.replace(/\.[^.]+$/, '');
  const variants = [...new Set([
    target,
    basename,
    stem,
    basename.replace(/[-_.]+/g, ' '),
    stem.replace(/[-_.]+/g, ' ')
  ].filter(Boolean))];

  const escapeRegex = (value) => value
    .split('')
    .map((char) => '\\^$.*+?()[]{}|'.includes(char) ? '\\' + char : char)
    .join('');

  const mentionsTarget = (clause) => variants.some((variant) => {
    const expression = new RegExp(
      '(^|[^a-z0-9])' +
      variant.split(/\s+/).map(escapeRegex).join('\\s+') +
      '(?=$|[^a-z0-9])',
      'i'
    );
    return expression.test(clause);
  });

  const mutation = /\b(?:modify|modifying|edit|editing|change|changing|alter|altering|overwrite|overwriting|replace|replacing|revise|revising|update|updating|patch|patching|write|writing|append|appending|touch|touching|save|saving)\b/i;

  const directProhibition =
    /\b(?:do\s+not|don't|must\s+not|shall\s+not|may\s+not|cannot|can't|can\s+not|not\s+permitted\s+to|not\s+allowed\s+to|not\s+authori[sz]ed\s+to|prohibited\s+from|forbidden\s+to|barred\s+from|avoid|refrain\s+from|never|not\s+to)\b[\s\S]{0,100}\b(?:modify|modifying|edit|editing|change|changing|alter|altering|overwrite|overwriting|replace|replacing|revise|revising|update|updating|patch|patching|write|writing|append|appending|touch|touching|save|saving)\b/i;

  const globalScope =
    /\b(?:any|all|every|each|no)\s+(?:(?:existing|provided|original|source|input|workspace|project|other)\s+)*(?:files?|documents?|spreadsheets?|workbooks?|drawings?|models?|images?|artifacts?|deliverables?)\b/i;

  const genericObjects = new Set([
    'file', 'files', 'document', 'documents', 'spreadsheet',
    'spreadsheets', 'workbook', 'workbooks', 'drawing', 'drawings',
    'model', 'models', 'image', 'images', 'artifact', 'artifacts',
    'deliverable', 'deliverables', 'workspace', 'repository',
    'project', 'it', 'them', 'this', 'that', 'these', 'those',
    'any', 'all', 'every', 'each'
  ]);

  const controlWords = new Set([
    'without', 'unless', 'until', 'except', 'if', 'when',
    'before', 'after', 'with', 'because', 'as', 'by'
  ]);

  const hasSpecificObject = (clause) => {
    const action = mutation.exec(clause);
    if (!action) {
      const passiveTarget = clause.match(
        /\b(?:modifications?|changes?|edits?|alterations?)\s+(?:of|to|for)\s+(?:the\s+|a\s+|an\s+)?([a-z][a-z0-9_-]*)/i
      );
      return Boolean(
        passiveTarget &&
        !genericObjects.has(passiveTarget[1].toLowerCase())
      );
    }

    const tail = clause.slice(action.index + action[0].length)
      .trim()
      .replace(/^(?:(?:the|a|an|this|that|these|those|original|existing|provided|source|current)\s+)+/i, '');

    const firstWord = tail.match(/^([a-z][a-z0-9_-]*)/i)?.[1]?.toLowerCase();
    return Boolean(firstWord && !genericObjects.has(firstWord) && !controlWords.has(firstWord));
  };

  const clauses = String(instructionText ?? '')
    .replace(/\r\n?/g, '\n')
    .split(/\n+|;\s*|(?<=[.!?])\s+|,\s*(?=(?:but\b|however\b|and\s+(?:do\s+not|don't|must\s+not|shall\s+not|may\s+not|cannot|can't)))/i)
    .map((clause) => clause.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    const directDenied = directProhibition.test(clause);
    const passiveDeniedHere =
      /\b(?:modification|modifications|change|changes|edit|edits|alteration|alterations)\b.{0,80}\b(?:not\s+permitted|not\s+allowed|prohibited|forbidden|disallowed)\b/i.test(clause) ||
      /\b(?:must|shall|may|can)\s+not\s+be\s+(?:modified|edited|changed|altered|overwritten|replaced|updated)\b/i.test(clause) ||
      /\b(?:must|shall)\s+remain\s+(?:unchanged|untouched)\b/i.test(clause) ||
      /\b(?:leave|keep)\b.{0,60}\b(?:unchanged|untouched)\b/i.test(clause) ||
      /\b(?:read[- ]only|immutable)\b/i.test(clause);

    if (!directDenied && !passiveDeniedHere) continue;
    if (mentionsTarget(clause)) return true;
    if (globalScope.test(clause)) return true;
    if (!hasSpecificObject(clause)) return true;
  }

  return false;
}


function hasPathSpecificModifyIntent(instruction, path) {
  if (hasPathSpecificModifyProhibition(path, instruction)) return false;

  return String(instruction || '')
    .split(/[\n!?;]+|\.\s+/)
    .some((clause) => {
      if (!containsExactPath(normalizeEvidenceText(clause), path)) return false;
      const verbs = '\\b(modify|modifying|edit|editing|update|updating|revise|revising|overwrite|overwriting|replace|replacing|amend|amending|change|changing)\\b';
      if (!new RegExp(verbs, 'i').test(clause)) return false;
      const negation = '\\b(?:do not|don\\x27t|must not|should not|never)\\s+(?:modify|modifying|edit|editing|update|updating|revise|revising|overwrite|overwriting|replace|replacing|amend|amending|change|changing)\\b|\\b(?:avoid|avoids|avoided|avoiding)\\s+(?:modify|modifying|edit|editing|update|updating|revise|revising|overwrite|overwriting|replace|replacing|amend|amending|change|changing)\\b|\\brefrain(?:s|ed|ing)?\\s+from\\s+(?:modify|modifying|edit|editing|update|updating|revise|revising|overwrite|overwriting|replace|replacing|amend|amending|change|changing)\\b';
      return !new RegExp(negation, 'i').test(clause);
    });
}

function hasPathSpecificDeleteIntent(instruction, path) {
  return String(instruction || '')
    .split(/[\n!?;]+|\.\s+/)
    .some((clause) => {
      if (!containsExactPath(normalizeEvidenceText(clause), path)) return false;

      const verbs = '\\b(delete|deleting|remove|removing|discard|discarding|replace|replacing|overwrite|overwriting)\\b';
      if (!new RegExp(verbs, 'i').test(clause)) return false;

      const negation = '\\b(?:do not|don\\x27t|must not|should not|never)\\s+(?:delete|deleting|remove|removing|discard|discarding|replace|replacing|overwrite|overwriting)\\b|\\b(?:avoid|avoids|avoided|avoiding)\\s+(?:delete|deleting|remove|removing|discard|discarding|replace|replacing|overwrite|overwriting)\\b|\\brefrain(?:s|ed|ing)?\\s+from\\s+(?:delete|deleting|remove|removing|discard|discarding|replace|replacing|overwrite|overwriting)\\b';
      return !new RegExp(negation, 'i').test(clause);
    });
}

export function validatePlan(plan, instruction, parsedFiles, baseline, workdir) {
  const normalized = normalizePlanPaths(plan, workdir);
  const sourceCorpus = [instruction, ...parsedFiles.map((item) => item.text || '')].join('\n');
  const normalizedCorpus = normalizeEvidenceText(sourceCorpus);
  const approved = [];
  const rejected = [];

  for (const item of normalized) {
    const quote = normalizeEvidenceText(item.evidence);
    const evidenceFound = quote.length >= 12 && normalizedCorpus.includes(quote.toLowerCase());
    const pathWasNamed = containsExactPath(instruction, item.path);
    const existingMeta = baseline.map.get(item.path);
    const existed = Boolean(existingMeta);

    const actionAllowed = item.action === 'create'
      ? !existed && newFileNameMatchesEvidence(item.path, quote)
      : item.action === 'modify'
        ? existed && existingMeta?.kind !== 'symlink' && hasPathSpecificModifyIntent(instruction, item.path)
        : existed && pathWasNamed && hasPathSpecificDeleteIntent(instruction, item.path);

    const optionalValid = item.optional === undefined || typeof item.optional === 'boolean';
    const optionalEvidenceValid = item.optional !== true ||
      hasPathSpecificOptionalIntent(item.path, quote);

    if (evidenceFound && actionAllowed && optionalValid && optionalEvidenceValid) {
      approved.push({
        path: item.path,
        action: item.action,
        evidence: quote.slice(0, 500),
        optional: item.optional === true,
      });
    } else {
      rejected.push({
        path: item.path,
        action: item.action,
        reason: !evidenceFound
          ? 'Evidence quote not found in task prompt or extracted project files.'
          : !optionalValid
            ? 'Optional flag must be a boolean when supplied.'
            : !optionalEvidenceValid
              ? 'Optional deliverable lacks nearby, path-specific evidence that omission is permitted.'
              : 'Action is not explicitly authorized for this path.',
      });
    }
  }

  return { approved, rejected };
}

export async function enforceWorkspaceGuard(session, baseline, allowedEntries) {
  if (!(baseline?.map instanceof Map)) throw new Error('Workspace guard has no in-memory baseline; refusing to continue.');
  const current = await scanWorkspace(session);
  const diff = diffSnapshots(baseline.map, current);
  const allowed = new Map((allowedEntries || []).map((item) => [item.path, item.action]));
  const unauthorized = [];

  for (const path of diff.created) {
    if (allowed.get(path) !== 'create' || current.get(path)?.kind === 'symlink') {
      unauthorized.push({ path, change: 'created' });
    }
  }
  for (const path of diff.modified) {
    const wasSymlink = baseline.map.get(path)?.kind === 'symlink';
    const isSymlink = current.get(path)?.kind === 'symlink';
    if (allowed.get(path) !== 'modify' || wasSymlink || isSymlink) {
      unauthorized.push({ path, change: 'modified' });
    }
  }
  for (const path of diff.deleted) {
    if (allowed.get(path) !== 'delete') unauthorized.push({ path, change: 'deleted' });
  }

  return {
    diff,
    changedFiles: [...diff.created, ...diff.modified, ...diff.deleted],
    unauthorized,
  };
}

export function hashBuffer(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
