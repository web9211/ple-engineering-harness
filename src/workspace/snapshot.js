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

function hasPathSpecificModifyIntent(instruction, path) {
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

    if (evidenceFound && actionAllowed && optionalValid) {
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
