function appendClipped(parts, label, body, budget) {
  if (budget.remaining <= 0) return false;
  const section = `\n### ${label}\n${String(body || '[No text extracted]')}\n`;
  if (section.length <= budget.remaining) {
    parts.push(section);
    budget.remaining -= section.length;
    return true;
  }
  const marker = '\n[Source clipped to fit reviewer context. Re-read the exact file with read_file if needed.]\n';
  const room = Math.max(0, budget.remaining - marker.length);
  parts.push(`${section.slice(0, room)}${marker}`);
  budget.remaining = 0;
  return false;
}

export function buildReviewContext({ parsedFiles = [], revisionSources = [], parseErrors = [], maxChars = 45000 } = {}) {
  const parts = [];
  const budget = { remaining: Math.max(1000, Number(maxChars) || 45000) };
  const revisionPaths = new Set(revisionSources.map((source) => source.path));

  for (const source of revisionSources) {
    let body = source.readError
      ? `Could not re-read this revision source: ${source.readError}`
      : String(source.text || '[No text extracted]');
    if (source.parseError) body += `\nPARSER_WARNING: ${source.parseError}`;
    if (source.transportTruncated) body += '\nREAD_WARNING: Source exceeded the protocol read limit; the full source was not available.';
    if (source.extractionTruncated || (!Object.hasOwn(source, 'transportTruncated') && source.truncated)) {
      body += '\nEXTRACTION_WARNING: Parser limits clipped this source; the full source was not available to the reviewer.';
    }
    appendClipped(parts, `LATEST REVISION SOURCE — ${source.path} (re-read from disk)`, body, budget);
    if (budget.remaining <= 0) break;
  }

  if (budget.remaining > 0) {
    for (const source of parsedFiles) {
      if (revisionPaths.has(source.path)) continue;
      let body = String(source.text || '[No text extracted]');
      if (source.parseError) body += `\nPARSER_WARNING: ${source.parseError}`;
      appendClipped(parts, `TASK REFERENCE — ${source.path} (initial workspace extraction)`, body, budget);
      if (budget.remaining <= 0) break;
    }
  }

  if (budget.remaining > 0 && parseErrors.length) {
    const errors = parseErrors.map((item) => `${item.path}: ${item.error}`).join('\n');
    appendClipped(parts, 'FILES NOT FULLY PARSED', errors, budget);
  }

  if (budget.remaining <= 0) parts.push('\n[Additional source material omitted. The reviewer must not assume omitted files are empty or irrelevant.]');
  return parts.join('').trim() || 'No source documents were available beyond the task instruction.';
}
