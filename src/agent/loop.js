import { extname } from 'node:path';
import { SYSTEM_PROMPT, PLAN_TOOL, buildTaskPrompt } from './prompt.js';
import { buildTools, buildPlanningTools, executeTool, toolResultMessage } from './tools.js';
import { hashBuffer, validatePlan } from '../workspace/snapshot.js';
import { extractFileContent } from '../parsers/index.js';
import { log } from '../utils/log.js';

const RASTER_IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);

function safeToolErrorDetail(error) {
  return String(error?.message || error || 'Unknown tool error')
    .replace(/\b(?:sk-or-v1-|gsk_|sk-)[A-Za-z0-9_-]{12,}\b/gi, '[REDACTED]')
    .replace(/(authorization\s*:\s*bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .slice(0, 600);
}

function isSessionInterrupted(session) {
  return session.closed || session.cancelled || session.doneSent ||
    session.abortController.signal.aborted;
}

export function parseArguments(raw) {
  let value;
  if (raw && typeof raw === "object") {
    value = raw;
  } else {
    try { value = JSON.parse(String(raw === undefined ? "{}" : raw)); }
    catch { throw new Error("Tool arguments were not valid JSON: " + String(raw).slice(0, 500)); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new Error("Tool arguments must be a JSON object");
  }
  return value;
}

export class AgentLoop {
  constructor({ model, session, config, discovery, baseline, mcpBridge }) {
    this.model = model;
    this.session = session;
    this.config = config;
    this.discovery = discovery;
    this.baseline = baseline;
    this.mcpBridge = mcpBridge;
    this.allowedEntries = [];
    this.allowedMcpTools = new Set();
    this.allowedMcpPolicies = new Map();
    this.physicsCheckPlan = null;
    const mcpToolDefinitions = mcpBridge?.listToolDefinitions() || [];
    this.tools = buildTools(mcpToolDefinitions);
    this.planningTools = buildPlanningTools(mcpToolDefinitions);
    const taskPrompt = buildTaskPrompt(session.task, discovery);
    const mcpAvailabilityNotice = mcpBridge?.getAvailabilityNotice?.() || '';
    this.messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: mcpAvailabilityNotice
          ? `${taskPrompt}\n\n${mcpAvailabilityNotice}`
          : taskPrompt,
      },
    ];
    this.turns = 0;
    this.toolCalls = 0;
    this.planAccepted = false;
    this.latestSummary = 'The task began, but no deliverable summary has been produced.';
    this.planSummary = '';
  }

  registerPlan = (plan) => {
    const validation = validatePlan(plan, this.session.task.instruction, this.discovery.parsedFiles, this.baseline, this.session.workdir);
    // Each submitted plan replaces the previous authorization set.
    // Omitted or rejected paths must not retain stale permissions.
    this.allowedEntries = validation.approved;
    const corpus = [
      this.session.task.instruction,
      ...this.discovery.parsedFiles.map((item) => item.text || ''),
    ].join('\n').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

    const available = new Set(
      (this.mcpBridge?.listToolDefinitions() || [])
        .map((tool) => tool.function?.name)
        .filter((name) => typeof name === 'string')
    );
    const approvedMcp = [];
    const rejectedMcp = [];
    const seenMcp = new Set();

    for (const item of Array.isArray(plan.mcp_tools) ? plan.mcp_tools : []) {
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      const evidence = typeof item?.evidence === 'string'
        ? item.evidence.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
        : '';
      const effect = item?.effect;
      const effectEvidence = typeof item?.effect_evidence === 'string'
        ? item.effect_evidence.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
        : '';
      const rules = item?.argument_policy;
      let reason = '';

      if (!name || !name.startsWith('mcp__') || !available.has(name)) {
        reason = 'Exact exposed MCP tool name required.';
      } else if (seenMcp.has(name)) {
        reason = 'Duplicate tool authorization.';
      } else if (evidence.length < 12 || !corpus.includes(evidence)) {
        reason = 'Tool authorization evidence quote not found in task or extracted sources.';
      } else if (!['read', 'write', 'external'].includes(effect) ||
          effectEvidence.length < 12 || !corpus.includes(effectEvidence)) {
        reason = 'MCP effect classification requires source-backed evidence.';
      } else if (!Array.isArray(rules) || rules.length > 100) {
        reason = 'MCP argument policy must be an array of at most 100 literal rules.';
      }

      const acceptedRules = [];
      const seenPaths = new Set();
      if (!reason) {
        for (const rule of rules) {
          const path = typeof rule?.path === 'string' ? rule.path : '';
          const ruleEvidence = typeof rule?.evidence === 'string'
            ? rule.evidence.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
            : '';
          const values = rule?.values;
          if (!path.startsWith('/') || seenPaths.has(path) || rule?.mode !== 'literal' ||
              !Array.isArray(values) || values.length < 1 || values.length > 20 ||
              values.some((value) => !['string', 'number', 'boolean'].includes(typeof value) ||
                (typeof value === 'number' && !Number.isFinite(value))) ||
              ruleEvidence.length < 12 || !corpus.includes(ruleEvidence) ||
              values.some((value) => !ruleEvidence.includes(String(value).toLowerCase()))) {
            reason = 'MCP argument rule must bind a unique path to source-evidenced literal values.';
            break;
          }
          seenPaths.add(path);
          acceptedRules.push({
            path, mode: 'literal', values: [...values], evidence: ruleEvidence.slice(0, 500),
          });
        }
      }

      if (reason) rejectedMcp.push({ name, reason });
      else {
        seenMcp.add(name);
        approvedMcp.push({
          name, evidence: evidence.slice(0, 500), effect,
          effect_evidence: effectEvidence.slice(0, 500),
          argument_policy: acceptedRules,
        });
      }
    }

    this.allowedMcpPolicies = new Map(approvedMcp.map((item) => [item.name, item]));
    this.allowedMcpTools = new Set(this.allowedMcpPolicies.keys());
    this.planAccepted = this.allowedEntries.length > 0 || this.allowedMcpTools.size > 0;
    this.planSummary = String(plan.summary || this.planSummary).slice(0, 2000);
    log.info('Task plan processed', {
      approved: validation.approved.length,
      rejected: validation.rejected.length,
      rejected_items: validation.rejected.slice(0, 10).map(({ path, action, reason }) => ({ path, action, reason })),
    });
    return { ok: this.planAccepted, approved: validation.approved, rejected: validation.rejected, approved_mcp_tools: approvedMcp, rejected_mcp_tools: rejectedMcp, active_allowed_count: this.allowedEntries.length, active_allowed_mcp_count: this.allowedMcpTools.size };
  };

  setPhysicsPlan = (content) => {
    if (Buffer.byteLength(content, 'utf8') > 100_000) throw new Error('Engineering-check plan exceeds the 100 KB in-memory limit');
    let plan;
    try { plan = JSON.parse(content); }
    catch { throw new Error('Engineering-check plan must be valid JSON'); }
    if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !Array.isArray(plan.checks)) {
      throw new Error('Engineering-check plan must contain a checks array');
    }
    if (plan.checks.length > 100) throw new Error('Engineering-check plan exceeds the 100-check limit');
    this.physicsCheckPlan = plan;
    return { ok: true, stored_in_memory: true, check_count: plan.checks.length };
  };

  async runGuard() {
    const { enforceWorkspaceGuard } = await import('../workspace/snapshot.js');
    return await enforceWorkspaceGuard(this.session, this.baseline, this.allowedEntries);
  }

  async parseFile(path, buffer) {
    const ext = extname(path).toLowerCase();
    const isRaster = RASTER_IMAGE_EXTENSIONS.has(ext);
    const sourceHash = isRaster ? hashBuffer(buffer) : null;

    if (isRaster) {
      const shared = this.discovery.parsedImageCache;
      const cached = shared?.get(path);

      if (
        cached?.source_hash === sourceHash &&
        cached.parsed &&
        !cached.parsed.truncated
      ) {
        return { ...cached.parsed, reused_discovery: true };
      }

      const discovered = (this.discovery.parsedFiles || []).find(
        item =>
          item.path === path &&
          item.source_hash === sourceHash &&
          !item.truncated
      );

      if (discovered) {
        if (shared instanceof Map) {
          shared.set(path, {
            source_hash: sourceHash,
            parsed: discovered,
          });
        }

        return { ...discovered, reused_discovery: true };
      }
    }

    const parsed = await extractFileContent(path, buffer, {
      maxChars: this.config.maxFileContextChars * 2,
      enableOcr: this.config.enableOcr,
      ocrBudget: this.discovery.ocrBudget,
    });

    if (isRaster && !parsed.truncated) {
      if (!(this.discovery.parsedImageCache instanceof Map)) {
        this.discovery.parsedImageCache = new Map();
      }

      this.discovery.parsedImageCache.set(path, {
        source_hash: sourceHash,
        parsed,
      });
    }

    return parsed;
  }

  async #callTools(message, { allowPlanOnly = false } = {}) {
    if (!Array.isArray(message.tool_calls)) {
      throw new Error('Model returned malformed tool_calls');
    }
    const callIds = new Set();
    for (const call of message.tool_calls) {
      if (!call || typeof call !== 'object' || Array.isArray(call)
          || typeof call.id !== 'string' || !call.id.trim()) {
        throw new Error('Model returned a tool call without a valid correlation ID');
      }
      if (callIds.has(call.id)) {
        throw new Error('Model returned duplicate tool-call IDs');
      }
      callIds.add(call.id);
    }

    const toolCallLimit = this.config.maxAgentTurns * 4;
    for (const call of message.tool_calls) {
      if (isSessionInterrupted(this.session)) {
        throw this.session.abortController.signal.reason || new Error('Session interrupted');
      }
      const name = call.function?.name;
      let result;

      if (this.toolCalls >= toolCallLimit) {
        result = { ok: false, error: 'Tool-call budget reached; this call was not executed.' };
      } else {
        this.toolCalls++;
        try {
          if (!call.function || typeof call.function !== 'object' || Array.isArray(call.function)
              || typeof name !== 'string' || !name.trim()) {
            throw new Error('Tool call has an invalid function name or definition');
          }
          if (name.startsWith('mcp__') && !this.allowedMcpTools.has(name)) {
            throw new Error('MCP call blocked: exact tool was not authorized by the accepted task plan with source evidence.');
          }
          if (allowPlanOnly && !this.planningTools.some((tool) => tool.function?.name === name)) {
            throw new Error('Tool is not available during the planning phase');
          }
          const args = parseArguments(call.function.arguments);
          if (name === 'submit_task_plan') result = this.registerPlan(args);
          else {
            result = await executeTool(name, args, {
              session: this.session,
              mcpBridge: this.mcpBridge,
              allowedEntries: this.allowedEntries,
              allowedMcpPolicies: this.allowedMcpPolicies,
              registerPlan: this.registerPlan,
              runGuard: this.runGuard.bind(this),
              parseFile: this.parseFile.bind(this),
              setPhysicsPlan: this.setPhysicsPlan,
            });
            if (result?.workspace_guard?.unauthorized?.length) {
              result.warning = `CRITICAL: unauthorized workspace changes detected and not restored: ${result.workspace_guard.unauthorized.map((item) => item.path).join(', ')}. Recover only from an authoritative untouched copy; otherwise stop and report the task as unverified.`;
            }
          }
        } catch (error) {
          if (
            this.session.closed ||
            this.session.cancelled ||
            this.session.doneSent ||
            this.session.abortController.signal.aborted
          ) {
            throw error;
          }
          const detail = safeToolErrorDetail(error);
          result = { ok: false, error: detail };
          log.warn('Agent tool call failed', {
            tool: name,
            error_type: error?.name || 'Error',
            error_message: detail,
          });
        }
      }
      if (isSessionInterrupted(this.session)) {
        throw this.session.abortController.signal.reason || new Error('Session interrupted');
      }
      const failed = Boolean(result?.error || result?.ok === false ||
        (name === 'exec' && Number.isInteger(result?.exit_code) && result.exit_code !== 0));
      const detail = result?.error
        ? String(result.error).slice(0, 300)
        : (name === 'exec' && failed ? 'exit_code=' + result.exit_code : '');
      this.session.log('tool ' + name + ': ' + (failed ? 'failed' : 'completed') +
        (detail ? ' (' + detail + ')' : ''));
      this.messages.push(toolResultMessage(call.id, result));
    }
  }

  async #runUntilIdle(maxTurns, { allowPlanOnly = false, reserveSec = 0 } = {}) {
    let idle = false;
    for (let turn = 0; turn < maxTurns && !isSessionInterrupted(this.session); turn++) {
      const remaining = this.session.remainingTimeSec();
      if (remaining != null && remaining <= reserveSec + 5) {
        this.session.log(`Agent turn stopped to preserve ${reserveSec}s for verification and final reporting.`);
        break;
      }
      this.turns++;
      const availableTools = allowPlanOnly ? this.planningTools : this.tools;
      const requestTimeoutMs = remaining == null ? this.config.modelTimeoutMs : Math.max(1000, Math.min(this.config.modelTimeoutMs, (remaining - Math.max(5, reserveSec)) * 1000));
      const response = await this.model.chat(this.messages, availableTools, { requestTimeoutMs }, this.session.abortController.signal);
      if (isSessionInterrupted(this.session)) {
        throw this.session.abortController.signal.reason || new Error('Session interrupted');
      }
      const message = response.message || { role: 'assistant', content: '' };
      this.session.usage(response.model, response.usage?.prompt_tokens, response.usage?.completion_tokens, response.usage?.prompt_tokens_details?.cached_tokens);
      this.messages.push(message);
      if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) {
        const content = String(message.content || '').trim();
        if (content) this.latestSummary = content.slice(0, 6000);
        idle = true;
        break;
      }
      await this.#callTools(message, { allowPlanOnly });
      if (allowPlanOnly && this.planAccepted) {
        idle = true;
        break;
      }
      if (this.toolCalls >= this.config.maxAgentTurns * 4) {
        this.session.log('Tool-call budget reached; ending agent action loop before task deadline.');
        break;
      }
    }
    return idle;
  }

  async start() {
    if (!this.model.configured) throw new Error('No model provider configured.');
    let planSubmitted = false;
    for (let attempt = 0; attempt < 2 && !planSubmitted && !isSessionInterrupted(this.session); attempt++) {
      await this.#runUntilIdle(8, { allowPlanOnly: true, reserveSec: 300 });
      planSubmitted = this.planAccepted;
      if (!planSubmitted) this.messages.push({ role: 'user', content: 'The proposed plan was not accepted because its evidence or file authorization was insufficient. Re-read the task sources and call submit_task_plan again with exact source quotes and valid output paths. Do not use workspace-changing tools before a plan is accepted.' });
    }
    if (!planSubmitted) {
      this.session.log('No valid task plan was accepted. Agent is restricted to read-only tools and no deliverables can be created.');
    }
    this.session.log(`Task plan recorded: ${this.allowedEntries.length} authorized deliverable path(s).`);
    const remainingTurns = Math.max(0, this.config.maxAgentTurns - this.turns - 16);
    if (planSubmitted && remainingTurns > 0) {
      await this.#runUntilIdle(remainingTurns, { reserveSec: 300 });
    }
    return { messages: this.messages, latestSummary: this.latestSummary, allowedEntries: this.allowedEntries, physicsCheckPlan: this.physicsCheckPlan, turns: this.turns, toolCalls: this.toolCalls };
  }

  async continueWith(instruction) {
    if (!this.planAccepted || isSessionInterrupted(this.session) || this.turns >= this.config.maxAgentTurns) return;
    this.messages.push({ role: 'user', content: String(instruction).slice(0, 15000) });
    const remainingTurns = this.config.maxAgentTurns - this.turns;
    if (remainingTurns <= 0) return;
    await this.#runUntilIdle(Math.min(4, remainingTurns), { reserveSec: 15 });
  }
}
