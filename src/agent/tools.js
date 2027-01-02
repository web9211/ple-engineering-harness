import { extname } from 'node:path';
import { assertNoSymlinkInWritePath } from '../workspace/path-safety.js';
import { PLAN_TOOL } from './prompt.js';
import { log } from '../utils/log.js';
import { validateMcpArguments } from '../mcp/policy.js';

const PARSER_EXTENSIONS = new Set([
  '.pdf', '.xlsx', '.xls', '.xlsm', '.xlsb', '.docx', '.dxf',
  '.ifc', '.step', '.stp', '.iges', '.igs', '.csv', '.tsv',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);
const RASTER_IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);

const PLAN_TOOL_DESCRIPTION = 'Add or update a deliverable authorization. Quote evidence from the exact task instruction or extracted source content.';
const PLAN_TOOL_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    deliverables: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string' },
        action: { type: 'string', enum: ['create', 'modify', 'delete'] },
        evidence: { type: 'string' },
        optional: {
          type: 'boolean',
          description: 'True only when the task explicitly labels this deliverable optional; omitted means required.',
        },
      },
      required: ['path', 'action', 'evidence'],
    } },
    source_of_truth: { type: 'array', items: { type: 'string' } },
    mcp_tools: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          evidence: { type: 'string' },
          effect: { type: 'string', enum: ['read', 'write', 'external'] },
          effect_evidence: { type: 'string' },
          argument_policy: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                mode: { type: 'string', enum: ['literal'] },
                values: { type: 'array', items: {} },
                evidence: { type: 'string' },
              },
              required: ['path', 'mode', 'values', 'evidence'],
            },
          },
        },
        required: ['name', 'evidence', 'effect', 'effect_evidence', 'argument_policy'],
      },
    },
    risks: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'deliverables', 'source_of_truth', 'risks'],
};

const baseTools = [
  {
    type: 'function', function: {
      name: 'exec', description: 'Run a shell command in the task container at its working directory. Commands execute in a fresh shell inside the task workspace. Use for inspection and calculations; never copy or rewrite task inputs. The post-command guard detects unauthorized changes but cannot roll them back.',
      parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_sec: { type: 'integer', minimum: 1, maximum: 600 } }, required: ['command'], additionalProperties: false },
    },
  },
  {
    type: 'function', function: {
      name: 'read_file', description: 'Read a regular file from the task container. Returns decoded UTF-8 preview when possible; for binary files it returns a safe text summary. Read limit is 10 MB.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    },
  },
  {
    type: 'function', function: {
      name: 'write_file', description: 'Write UTF-8 content only to task-plan-authorized deliverable paths. The exact virtual path /tmp/ple-engineering-checks.json stores a bounded verification plan in harness memory and does not create a file. No other /tmp writes are allowed. Writes replace unless append=true.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } }, required: ['path', 'content'], additionalProperties: false },
    },
  },
  {
    type: 'function', function: {
      name: 'submit_task_plan', description: PLAN_TOOL_DESCRIPTION,
      parameters: PLAN_TOOL_SCHEMA,
    },
  },
];



export function buildTools(mcpToolDefinitions = []) {
  return [...baseTools, ...mcpToolDefinitions];
}

export function buildPlanningTools(_mcpToolDefinitions = []) {
  // Task-provided MCP names, descriptions, schemas, and annotations
  // are untrusted. Keep pre-authorization planning fail-closed.
  const readFileTool = baseTools.find((tool) => tool.function.name === 'read_file');
  return [readFileTool, PLAN_TOOL];
}

function normalizeReadPath(path, workdir) {
  const value = cleanPath(path);
  if (value.startsWith(`${workdir}/`)) {
    const relative = value.slice(workdir.length + 1);
    if (!relative || relative.split('/').includes('..')) throw new Error('Read path escapes task workspace');
    return value;
  }
  if (!value.startsWith('/') && !value.split('/').includes('..')) return value;
  throw new Error('Read path must stay inside the task workspace');
}

function cleanPath(path) {
  return String(path || '').replace(/\\/g, '/').trim();
}

function isAllowedWorkspacePath(path, allowedEntries, workdir) {
  const value = cleanPath(path);
  const relative = value.startsWith(`${workdir}/`) ? value.slice(workdir.length + 1) : value.replace(/^\.\//, '');
  if (!relative || relative.split('/').includes('..')) return false;
  return allowedEntries.some((item) => item.path === relative && item.action !== 'delete');
}

const STRUCTURED_PREVIEW_MAX_CHARS = 12000;

function structuredPreview(structured) {
  if (!structured || typeof structured !== 'object') return null;

  if (structured.kind === 'csv') {
    const sourceRows = Array.isArray(structured.rows) ? structured.rows : [];
    const preview = {
      kind: 'csv',
      rows: [],
      omitted_rows: sourceRows.length,
      truncated: sourceRows.length > 0,
    };

    let size = JSON.stringify(preview).length;

    for (const row of sourceRows.slice(0, 600)) {
      const rowJson = JSON.stringify(row);
      const addedSize = rowJson.length + (preview.rows.length ? 1 : 0);

      if (size + addedSize > STRUCTURED_PREVIEW_MAX_CHARS - 128) break;

      preview.rows.push(row);
      size += addedSize;
      preview.omitted_rows -= 1;
    }

    preview.truncated = preview.omitted_rows > 0;
    return preview;
  }

  if (structured.kind === 'xlsx') {
    const entries = Object.entries(structured.sheets || {});
    const selected = entries.slice(0, 20);
    const preview = {
      kind: 'xlsx',
      sheets: {},
      omitted_sheets: Math.max(0, entries.length - selected.length),
      truncated: entries.length > selected.length,
    };

    let size = JSON.stringify(preview).length;
    let stop = false;

    for (const [rawName, sheet] of selected) {
      const name = String(rawName).slice(0, 120);
      const rows = Array.isArray(sheet?.rows) ? sheet.rows : [];

      preview.sheets[name] = {
        rows: [],
        omitted_rows: rows.length,
      };

      // Recalculate only when adding a sheet, not for every row.
      size = JSON.stringify(preview).length;

      for (const row of rows.slice(0, 300)) {
        const sheetPreview = preview.sheets[name];
        const rowJson = JSON.stringify(row);
        const addedSize = rowJson.length + (sheetPreview.rows.length ? 1 : 0);

        if (size + addedSize > STRUCTURED_PREVIEW_MAX_CHARS - 128) {
          stop = true;
          break;
        }

        sheetPreview.rows.push(row);
        size += addedSize;
        sheetPreview.omitted_rows -= 1;
      }

      if (stop) break;
    }

    if (stop) {
      const includedNames = Object.keys(preview.sheets);
      const lastIncluded = includedNames[includedNames.length - 1];
      const lastIndex = selected.findIndex(
        ([name]) => String(name).slice(0, 120) === lastIncluded,
      );
      preview.omitted_sheets += Math.max(0, selected.length - lastIndex - 1);
    }

    preview.truncated = preview.truncated ||
      Object.values(preview.sheets).some((sheet) => sheet.omitted_rows > 0);

    return preview;
  }

  return structured;
}
export async function executeTool(name, args, context) {
  const { session, mcpBridge } = context;
  if (name === 'submit_task_plan') {
    const validation = context.registerPlan(args);
    return { ok: true, ...validation };
  }
  if (name === 'exec') {
    if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('exec requires a non-empty command');
    const timeout = Math.min(600, Math.max(1, Number(args.timeout_sec || 120)));
    const result = await session.exec(args.command, timeout);
    const guard = await context.runGuard();
    if (guard.unauthorized.length) {
      const error = 'Unauthorized workspace changes were detected after the exec command. The command is not considered successful. No task-content backup is retained, so changes were not automatically restored. Do not recreate source values from memory; recover only from an authoritative untouched copy, otherwise stop and report the task as unverified.';
      return { ...result, ok: false, error, workspace_guard: guard, notice: error };
    }
    return result;
  }
  if (name === 'read_file') {
    const safePath = normalizeReadPath(args.path, session.workdir);
    const { buffer, size, truncated } = await session.readFile(safePath);
    const ext = extname(safePath).toLowerCase();
    if (PARSER_EXTENSIONS.has(ext)) {
      if (typeof context.parseFile !== 'function') {
        throw new Error(`Local parser unavailable for ${ext}; refusing to return raw bytes.`);
      }

      const parsed = await context.parseFile(safePath, buffer);
      return {
        path: safePath,
        size,
        kind: ext,
        extraction_route: 'local-parser',
        parser_kind: RASTER_IMAGE_EXTENSIONS.has(ext) ? 'raster-image' : 'document',
        truncated: Boolean(truncated || parsed.truncated),
        text: String(parsed.text ?? ''),
        structured: structuredPreview(parsed.structured),
        source_chars: parsed.source_chars,
        returned_chars: parsed.returned_chars,
        omitted_rows: parsed.omitted_rows,
        omitted_by_sheet: parsed.omitted_by_sheet,
        parseError: parsed.parseError || null,
      };
    }
    const text = buffer.toString('utf8');
    const content = text.slice(0, 25000);
    return {
      path: safePath,
      size,
      truncated: Boolean(truncated || content.length < text.length),
      content,
      content_chars: text.length,
      returned_chars: content.length,
    };
  }
  if (name === 'write_file') {
    const path = cleanPath(args.path);
    if (path === '/tmp/ple-engineering-checks.json') {
      if (typeof context.setPhysicsPlan !== 'function') throw new Error('In-memory engineering-check storage is unavailable');
      return context.setPhysicsPlan(String(args.content ?? ''));
    }
    if (!isAllowedWorkspacePath(path, context.allowedEntries, session.workdir)) {
      throw new Error(`Write blocked: ${path} is not an authorized deliverable path. Update the task plan with an exact evidence quote first.`);
    }
    await assertNoSymlinkInWritePath(session, path);
    const result = await session.writeFile(path, String(args.content ?? ''), Boolean(args.append));
    const guard = await context.runGuard();
    return { ...result, workspace_guard: guard };
  }
  if (name.startsWith('mcp__')) {
    if (!mcpBridge) throw new Error('No task MCP bridge is available');
    const definition = mcpBridge.listToolDefinitions()
      .find((item) => item?.function?.name === name);
    const policy = context.allowedMcpPolicies?.get(name);
    validateMcpArguments(name, args, policy, definition);
    const result = await mcpBridge.call(name, args);
    let guard;
    try {
      guard = await context.runGuard();
    } catch (error) {
      return {
        ok: false,
        result,
        workspace_guard_error: error.message,
      };
    }
    const unauthorized = guard?.unauthorized?.length > 0;
    return {
      ok: result?.ok !== false && result?.isError !== true && !unauthorized,
      result,
      workspace_guard: guard,
      ...(unauthorized ? {
        error: 'Unauthorized workspace changes were detected after the MCP call. The operation is not considered successful. Do not recreate source values from memory; recover only from an authoritative untouched copy, otherwise stop and report the task as unverified.',
      } : {}),
    };
  }
  log.warn('Unknown model tool requested', { name });
  throw new Error(`Unknown tool: ${name}`);
}

export function toolResultMessage(toolCallId, result) {
  let serialized;
  try {
    serialized = JSON.stringify(result);
    if (typeof serialized !== "string") serialized = "null";
  } catch {
    serialized = JSON.stringify({ ok: false, error: "Tool result could not be serialized." });
  }
  if (serialized.length > 30000) {
    serialized = JSON.stringify({
      ok: false,
      incomplete: true,
      truncated: true,
      error: "Tool result exceeded the 30000-character context limit. The preview is incomplete and must not be treated as a verified result.",
      preview: serialized.slice(0, 28000),
    });
  }
  return { role: "tool", tool_call_id: toolCallId, content: serialized };
}
