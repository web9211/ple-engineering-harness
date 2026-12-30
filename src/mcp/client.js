import { createHash } from 'node:crypto';
import { log } from '../utils/log.js';

const MAX_EXPOSED_TOOLS = 80;
const MAX_TOOL_SCHEMA_CHARS = 85000;
const MAX_DISCOVERED_TOOLS = 1000;
const MAX_TOOLS_LIST_PAGES = 20;

function isValidMcpContentBlock(block) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    return false;
  }

  switch (block.type) {
    case 'text':
      return typeof block.text === 'string';

    case 'image':
    case 'audio':
      return typeof block.data === 'string'
        && typeof block.mimeType === 'string';

    case 'resource_link':
      return typeof block.name === 'string'
        && typeof block.uri === 'string'
        && block.uri.length > 0;

    case 'resource': {
      const resource = block.resource;
      if (!resource || typeof resource !== 'object' || Array.isArray(resource)) {
        return false;
      }

      if (typeof resource.uri !== 'string' || resource.uri.length === 0) {
        return false;
      }

      if (
        Object.hasOwn(resource, 'mimeType')
        && typeof resource.mimeType !== 'string'
      ) {
        return false;
      }

      if (
        (Object.hasOwn(resource, 'text') && typeof resource.text !== 'string') ||
        (Object.hasOwn(resource, 'blob') && typeof resource.blob !== 'string')
      ) {
        return false;
      }

      const hasText = typeof resource.text === 'string';
      const hasBlob = typeof resource.blob === 'string';

      return hasText !== hasBlob;
    }

    default:
      return false;
  }
}

function readSseOrJson(buffer, contentType, expectedId) {
  const text = buffer.toString('utf8');

  if (!contentType.includes('text/event-stream') && !/^\s*(?:event:|data:)/m.test(text)) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  const events = text.split(/\r?\n\r?\n/);
  for (const event of events) {
    const data = event.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');

    if (!data) continue;

    try {
      const value = JSON.parse(data);
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.hasOwn(value, 'id') &&
        value.id === expectedId
      ) {
        return value;
      }
    } catch {
      // Ignore non-JSON SSE events.
    }
  }

  return null;
}
function normalizedToolName(serverName, toolName, used) {
  const cleanServer = String(serverName || 'server').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 16);
  const cleanTool = String(toolName || 'tool').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 34);
  const hash = createHash('sha1').update(`${serverName}:${toolName}`).digest('hex').slice(0, 6);
  const base = `mcp__${cleanServer}__${cleanTool}_${hash}`.slice(0, 64);
  let candidate = base, suffix = 1;
  while (used.has(candidate)) candidate = `${base.slice(0, 60)}_${suffix++}`;
  used.add(candidate);
  return candidate;
}

function toolRelevance(entry, instruction) {
  const words = new Set(String(instruction || '').toLowerCase().match(/[a-z0-9_]{3,}/g) || []);
  const name = String(entry.tool.name || '').toLowerCase();
  const description = String(entry.tool.description || '').toLowerCase();
  const schema = entry.tool.inputSchema || {};
  const properties = schema.properties || {};
  const schemaText = Object.entries(properties).map(([key, value]) => {
    const details = value && typeof value === 'object' ? [
      value.description || '',
      ...(Array.isArray(value.enum) ? value.enum : []),
    ].join(' ') : '';
    return `${key} ${details}`;
  }).join(' ');
  const haystack = `${name} ${description} ${schemaText}`.toLowerCase();
  let score = 0;
  for (const word of words) {
    if (haystack.includes(word)) score += word.length >= 7 ? 3 : 1;
  }
  if (/(search|find|list|get|read|open|inspect|query)/.test(name)) score += 3;
  if (/(create|write|update|edit|save|export|calculate|formula)/.test(name)) score += 2;
  if (/(document|spreadsheet|sheet|excel|cad|ifc|email|file|project|drawing)/.test(haystack)) score += 2;
  if (/(delete|remove|send|share|submit|publish)/.test(name)) score -= 1;
  return score;
}

export class McpBridge {
  constructor(session) {
    this.session = session;
    this.connections = [];
    this.toolIndex = new Map();
    this.exposed = [];
    this.requestSequence = 0;
    this.discoveryIssues = [];
    this.omittedToolCount = 0;
    this.exposedToolCount = 0;
  }

  getAvailabilityNotice() {
    if (this.discoveryIssues.length === 0 && this.omittedToolCount === 0) return '';

    const details = this.discoveryIssues.map((issue) => {
      if (issue.reason === 'initialization_failed') {
        return `- ${issue.server}: initialization failed; its tools are unavailable.`;
      }
      return `- ${issue.server}: tool discovery reached a safety limit; its catalogue may be incomplete.`;
    });

    return [
      'MCP AVAILABILITY WARNING:',
      ...details,
      ...(this.omittedToolCount > 0 ? [
        `- ${this.omittedToolCount} discovered MCP tools were not exposed to the model; ${this.exposedToolCount} were selected by task relevance and context limits.`,
      ] : []),
      'The exposed MCP tool list is not necessarily complete. Do not claim that all tools or capabilities were inspected. If a required operation appears unavailable, report this limitation rather than assuming it does not exist.',
    ].join('\n');
  }

  async #post(server, state, payload) {
    const notification = !Object.hasOwn(payload, 'id');
    const headers = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...(state.sessionId ? { 'Mcp-Session-Id': state.sessionId } : {}),
      ...(state.protocolVersion ? { 'MCP-Protocol-Version': state.protocolVersion } : {}),
    };

    const response = await this.session.http(server.url, 'POST', headers, JSON.stringify(payload));

    if (
      this.session.closed ||
      this.session.cancelled ||
      this.session.doneSent ||
      this.session.abortController.signal.aborted
    ) {
      throw this.session.abortController.signal.reason
        || new Error('Task session is no longer active');
    }

    if (response.truncated) throw new Error('MCP response was truncated');

    const responseHeaders = Object.fromEntries(
      Object.entries(response.headers || {}).map(([key, value]) => [key.toLowerCase(), value]),
    );

    if (responseHeaders['mcp-session-id']) {
      state.sessionId = responseHeaders['mcp-session-id'];
    }

    const headerVersion = responseHeaders['mcp-protocol-version'];
    if (state.protocolVersion && headerVersion && headerVersion !== state.protocolVersion) {
      throw new Error('MCP protocol version changed unexpectedly');
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error('MCP HTTP ' + response.status + ' from ' + server.name);
    }

    const body = Buffer.isBuffer(response.body)
      ? response.body
      : Buffer.from(response.body || '');

    if (notification) {
      if (response.status !== 202 || body.length !== 0) {
        throw new Error('MCP notification requires HTTP 202 with an empty body');
      }
      return undefined;
    }

    if (response.status === 202 || body.length === 0) {
      throw new Error('MCP request returned no JSON-RPC response');
    }

    const parsed = readSseOrJson(body, String(responseHeaders['content-type'] || ''), payload.id);

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('MCP response is not a valid JSON-RPC object');
    }

    if (parsed.jsonrpc !== '2.0' || parsed.id !== payload.id) {
      throw new Error('MCP response has an invalid JSON-RPC version or request ID');
    }

    const hasResult = Object.hasOwn(parsed, 'result');
    const hasError = Object.hasOwn(parsed, 'error');

    if (hasResult === hasError) {
      throw new Error('MCP response must contain exactly one of result or error');
    }

    if (hasError) {
      const rpcError = parsed.error;
      if (
        !rpcError ||
        typeof rpcError !== 'object' ||
        Array.isArray(rpcError) ||
        !Number.isInteger(rpcError.code) ||
        typeof rpcError.message !== 'string'
      ) {
        throw new Error('Malformed MCP JSON-RPC error response');
      }
      throw new Error('MCP ' + server.name + ': ' + rpcError.message);
    }

    return parsed.result;
  }
  async initialize() {
    for (const server of this.session.mcpServers) {
      if (this.session.closed || this.session.cancelled || this.session.abortController.signal.aborted) {
        throw this.session.abortController.signal.reason || new Error('Task session is no longer active');
      }
      if (!server.url) {
        this.discoveryIssues.push({
          server: String(server.name || 'unnamed MCP server'),
          reason: 'initialization_failed',
        });
        continue;
      }
      const state = { server, sessionId: null, protocolVersion: null, tools: [] };
      try {
        const initialized = await this.#post(server, state, {
          jsonrpc: '2.0', id: 'init', method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ple-engineering-harness', version: '1.0.0' } },
        });
        // This client supports only the protocol version it advertised.
        if (initialized?.protocolVersion !== '2025-03-26') {
          throw new Error('MCP server selected an unsupported protocol version');
        }
        state.protocolVersion = initialized.protocolVersion;
        await this.#post(server, state, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
        let cursor = undefined;
        const seenCursors = new Set();
        const seenToolNames = new Set();

        for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
          if (cursor !== undefined) {
            if (typeof cursor !== 'string' || !cursor.length || seenCursors.has(cursor)) {
              throw new Error('MCP tools/list returned an invalid or repeated pagination cursor');
            }
            seenCursors.add(cursor);
          }

          const result = await this.#post(server, state, {
            jsonrpc: '2.0', id: `tools-list-${page + 1}`, method: 'tools/list',
            params: cursor ? { cursor } : {},
          });
          if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.tools)) {
            throw new Error('MCP tools/list returned an invalid tools array');
          }

          if (
            Object.hasOwn(result, 'nextCursor') &&
            (typeof result.nextCursor !== 'string' || result.nextCursor.length === 0)
          ) {
            throw new Error('MCP tools/list returned an invalid pagination cursor');
          }

          for (const tool of result.tools) {
            if (
              !tool ||
              typeof tool !== 'object' ||
              Array.isArray(tool) ||
              typeof tool.name !== 'string' ||
              !tool.name.trim() ||
              (tool.description !== undefined && typeof tool.description !== 'string') ||
              !tool.inputSchema ||
              typeof tool.inputSchema !== 'object' ||
              Array.isArray(tool.inputSchema) ||
              tool.inputSchema.type !== 'object' ||
              (Object.hasOwn(tool.inputSchema, 'properties') &&
                (!tool.inputSchema.properties ||
                 typeof tool.inputSchema.properties !== 'object' ||
                 Array.isArray(tool.inputSchema.properties) ||
                 Object.values(tool.inputSchema.properties).some((schema) =>
                   schema !== true &&
                   schema !== false &&
                   (!schema || typeof schema !== 'object' || Array.isArray(schema))
                 ))) ||
              (Object.hasOwn(tool.inputSchema, 'required') &&
                (!Array.isArray(tool.inputSchema.required) ||
                 tool.inputSchema.required.some((name) => typeof name !== 'string' || !name.trim())))
            ) {
              throw new Error('MCP tools/list returned an invalid tool definition or input schema');
            }

            if (seenToolNames.has(tool.name)) {
              throw new Error('MCP tools/list returned a duplicate tool name');
            }
            seenToolNames.add(tool.name);
          }

          state.tools.push(...result.tools);
          if (state.tools.length >= MAX_DISCOVERED_TOOLS) {
            state.tools = state.tools.slice(0, MAX_DISCOVERED_TOOLS);
            this.discoveryIssues.push({
              server: String(server.name || 'unnamed MCP server'),
              reason: 'tool_limit',
            });
            log.warn('MCP catalog discovery stopped at the safety cap', { server: server.name, max_tools: MAX_DISCOVERED_TOOLS });
            break;
          }
          cursor = result.nextCursor;
          if (cursor === undefined || cursor === null || cursor === '') break;
        }

        if (cursor) {
          this.discoveryIssues.push({
            server: String(server.name || 'unnamed MCP server'),
            reason: 'pagination_limit',
          });
          log.warn('MCP tool discovery reached the page limit', {
            server: server.name,
            max_pages: MAX_TOOLS_LIST_PAGES,
          });
        }

        this.connections.push(state);
        log.info('MCP server initialized', { server: server.name, tool_count: state.tools.length });
      } catch (error) {
        if (this.session.closed || this.session.cancelled || this.session.abortController.signal.aborted) {
          throw error;
        }
        this.discoveryIssues.push({
          server: String(server.name || 'unnamed MCP server'),
          reason: 'initialization_failed',
        });
        log.warn('Could not initialize task MCP server', { server: server.name, error_type: error?.name || 'Error' });
      }
    }
    this.#selectTools();
    return this.listToolDefinitions();
  }

  #selectTools() {
    const used = new Set();
    this.toolIndex.clear();
    const candidates = [];
    for (const state of this.connections) {
      for (const tool of state.tools) {
        const name = normalizedToolName(state.server.name, tool.name, used);
        candidates.push({ name, state, tool, score: toolRelevance({ tool }, this.session.task.instruction) });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    let schemaChars = 0;
    this.exposed = [];
    for (const item of candidates) {
      if (this.exposed.length >= MAX_EXPOSED_TOOLS) break;
      const schema = item.tool.inputSchema || { type: 'object', properties: {}, additionalProperties: true };
      const size = JSON.stringify(schema).length + String(item.tool.description || '').length + item.name.length;
      if (schemaChars + size > MAX_TOOL_SCHEMA_CHARS) continue;
      schemaChars += size;
      this.exposed.push(item);
      this.toolIndex.set(item.name, item);
    }
    const omitted = candidates.length - this.exposed.length;
    this.omittedToolCount = omitted;
    this.exposedToolCount = this.exposed.length;
    if (omitted > 0) {
      log.warn('MCP tool catalog reduced to protect model context', {
        total_tools: candidates.length,
        exposed_tools: this.exposed.length,
        omitted_tools: omitted,
        schema_chars: schemaChars,
      });
    }
  }

  listToolDefinitions() {
    return this.exposed.map((entry) => ({
      type: 'function',
      function: {
        name: entry.name,
        description: `[Task MCP server ${entry.state.server.name}] ${String(entry.tool.description || entry.tool.name).slice(0, 900)}`,
        parameters: entry.tool.inputSchema || { type: 'object', properties: {}, additionalProperties: true },
      },
    }));
  }

  getSummary() {
    return this.connections.map((state) => ({
      name: state.server.name,
      tools: state.tools.map((tool) => ({ name: tool.name, description: String(tool.description || '').slice(0, 300) })),
    }));
  }

  async call(exposedName, args) {
    const entry = this.toolIndex.get(exposedName);
    if (!entry) throw new Error("Unknown or unexposed MCP tool: " + exposedName);
    if (!args || typeof args !== "object" || Array.isArray(args)
        || (Object.getPrototypeOf(args) !== Object.prototype && Object.getPrototypeOf(args) !== null)) {
      throw new Error("MCP tool arguments must be a plain JSON object");
    }
    const result = await this.#post(entry.state.server, entry.state, {
      jsonrpc: "2.0", id: "call-" + (++this.requestSequence), method: "tools/call",
      params: { name: entry.tool.name, arguments: args },
    });
    if (!result || typeof result !== "object" || Array.isArray(result)
        || !Array.isArray(result.content)
        || !result.content.every(isValidMcpContentBlock)
        || (Object.hasOwn(result, "isError") && typeof result.isError !== "boolean")
        || (Object.hasOwn(result, "structuredContent") &&
          (!result.structuredContent ||
           typeof result.structuredContent !== "object" ||
           Array.isArray(result.structuredContent)))
        || (Object.hasOwn(result, "_meta") &&
          (!result._meta ||
           typeof result._meta !== "object" ||
           Array.isArray(result._meta)))) {
      throw new Error("MCP tools/call returned a malformed CallToolResult");
    }
    if (result.isError) return { ...result, ok: false, isError: true };
    return result;
  }
}
