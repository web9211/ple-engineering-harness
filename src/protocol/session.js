import { assertNoSymlinkInReadPath } from '../workspace/path-safety.js';
import { log } from '../utils/log.js';

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_PROTOCOL_BODY_BYTES = 10_000_000;
const MAX_IN_FLIGHT = 8;
const MAX_QUEUED_REQUESTS = 32;
const MIN_REMAINING_FOR_REQUEST_SEC = 3;

function hasUnpairedSurrogates(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true;
      i++;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return true;
    }
  }
  return false;
}

export function containsUnpairedSurrogates(value) {
  if (typeof value === 'string') return hasUnpairedSurrogates(value);
  if (Array.isArray(value)) return value.some(containsUnpairedSurrogates);
  if (value && typeof value === 'object') {
    return Object.values(value).some(containsUnpairedSurrogates);
  }
  return false;
}

function hasUnsafeUrlPath(pathname) {
  return pathname.includes('\\')
    || /%2f|%5c|%3b/i.test(pathname)
    || pathname.includes(';')
    || pathname.split('/').some((segment) => {
      try {
        const decoded = decodeURIComponent(segment);
        return decoded === '.' || decoded === '..';
      } catch {
        return true;
      }
    });
}

export class ProtocolSession {
  constructor(ws, task) {
    this.ws = ws;
    this.task = task;
    this.workdir = task.workdir || '/app';
    this.limits = task.limits || {};
    this.mcpServers = Array.isArray(task.mcp_servers) ? task.mcp_servers : [];
    this.pending = new Map();
    this.queuedRequests = 0;
    this.nextId = 1;
    this.cancelled = false;
    this.closed = false;
    this.doneSent = false;
    this.cancelReason = '';
    this.startedAt = Date.now();
    this.abortController = new AbortController();
    this.latestSummary = 'No deliverable summary was produced.';
    ws.on('message', (raw, isBinary) => this.#onMessage(raw, isBinary));
    ws.on('close', () => {
      this.closed = true;
      this.abortController.abort(new Error('WebSocket closed'));
      this.#rejectPending(new Error('WebSocket closed'));
    });
    ws.on('error', (error) => {
      const failure = error instanceof Error ? error : new Error('WebSocket transport error');
      this.closed = true;
      this.abortController.abort(failure);
      this.#rejectPending(failure);
      log.warn('WebSocket error', { error_type: failure.name || 'Error' });
    });
  }

  #onMessage(raw, isBinary = false) {
    if (isBinary) {
      log.warn('Ignoring binary evaluator frame; text JSON is required');
      return;
    }
    const rawBuffer = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    if (rawBuffer.length > MAX_FRAME_BYTES) {
      const failure = new Error('Incoming frame exceeded 16 MiB');
      this.closed = true;
      this.abortController.abort(failure);
      this.#rejectPending(failure);
      return;
    }
    let message;
    try { message = JSON.parse(rawBuffer.toString()); }
    catch { log.warn('Ignoring malformed evaluator JSON frame'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      log.warn('Ignoring evaluator frame that is not a JSON object');
      return;
    }
    if (containsUnpairedSurrogates(message)) {
      log.warn('Ignoring evaluator frame containing an unpaired Unicode surrogate');
      return;
    }

    if (message.type === 'cancel') {
      this.cancelled = true;
      this.cancelReason = String(message.reason || 'cancelled');
      this.abortController.abort(new Error(`Task cancelled: ${this.cancelReason}`));
      this.#rejectPending(new Error(`Task cancelled: ${this.cancelReason}`));
      // PLE allows a short grace window after cancellation. Send the best known
      // summary immediately instead of waiting on any model/tool promise.
      this.finish(`TASK_CANCELLED (${this.cancelReason}). Best available state: ${this.latestSummary}. Verification did not complete.`);
      return;
    }
    if (message.type === 'result' && message.id != null) {
      const slot = this.pending.get(String(message.id));
      if (!slot) return;
      this.pending.delete(String(message.id));
      clearTimeout(slot.timer);
      if (message.ok === false) slot.reject(new Error(message.error || 'Evaluator tool request failed'));
      else slot.resolve(message);
    }
  }

  #rejectPending(error) {
    for (const [id, slot] of this.pending) {
      clearTimeout(slot.timer);
      slot.reject(error);
      this.pending.delete(id);
    }
  }

  #send(payload) {
    if (this.closed || this.ws.readyState !== 1) throw new Error('WebSocket is not open');
    if (containsUnpairedSurrogates(payload)) {
      throw new Error('Protocol payload contains an unpaired Unicode surrogate');
    }
    const encoded = JSON.stringify(payload);
    if (Buffer.byteLength(encoded) > MAX_FRAME_BYTES) throw new Error('Outgoing frame exceeds 16 MiB');
    this.ws.send(encoded);
  }

  remainingTimeSec() {
    const configured = this.limits.agent_timeout_sec;
    const limit = Number(configured);
    if (configured == null || !Number.isFinite(limit)) return null;
    return Math.max(0, Math.floor(limit - (Date.now() - this.startedAt) / 1000));
  }

  timeLeftSec() { return this.remainingTimeSec(); }

  async request(payload, timeoutSec = 120) {
    if (this.closed || this.ws.readyState !== 1) throw new Error('WebSocket is not open');
    if (this.cancelled) throw new Error(`Task cancelled: ${this.cancelReason}`);
    if (this.doneSent) throw new Error('Task has already been marked done');
    if (this.pending.size >= MAX_IN_FLIGHT) {
      if (this.queuedRequests >= MAX_QUEUED_REQUESTS) {
        throw new Error('Evaluator request queue is full');
      }

      this.queuedRequests++;
      try {
        while (this.pending.size >= MAX_IN_FLIGHT) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          if (this.closed || this.ws.readyState !== 1) throw new Error('WebSocket is not open');
          if (this.cancelled) throw new Error(`Task cancelled: ${this.cancelReason}`);
          if (this.doneSent) throw new Error('Task has already been marked done');
        }
      } finally {
        this.queuedRequests--;
      }
    }
    const remaining = this.remainingTimeSec();
    if (remaining != null && remaining < MIN_REMAINING_FOR_REQUEST_SEC) {
      throw new Error('Insufficient task time remains for another evaluator request');
    }
    const requested = Math.max(1, Math.min(Number(timeoutSec) || 120, 600));
    const effectiveTimeout = remaining == null ? requested : Math.min(requested, Math.max(1, remaining - 2));
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Evaluator request timed out (${effectiveTimeout}s)`));
      }, effectiveTimeout * 1000 + 2000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.#send({ ...payload, id }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async exec(command, timeoutSec = 120) {
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      throw new Error('Invalid command: a non-empty command without NUL bytes is required');
    }
    return this.request({ type: 'exec', command, timeout_sec: timeoutSec }, timeoutSec);
  }

  async readFile(path) {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new Error('Invalid file path');
    await assertNoSymlinkInReadPath(this, path);
    const result = await this.request({ type: 'read_file', path }, 120);
    const buffer = Buffer.from(result.content_b64 || '', 'base64');
    return { buffer, size: Number(result.size ?? buffer.length), truncated: Boolean(result.truncated) };
  }

  async writeFile(path, content, append = false) {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new Error('Invalid file path');
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const maxBytes = Math.min(MAX_PROTOCOL_BODY_BYTES, Number(this.limits.max_write_bytes) || MAX_PROTOCOL_BODY_BYTES);
    if (buffer.length > maxBytes) throw new Error(`File writes are limited to ${maxBytes} bytes per protocol request`);
    return this.request({
      type: 'write_file', path, content_b64: buffer.toString('base64'), append: Boolean(append),
    }, 120);
  }

  async http(url, method = 'POST', headers = {}, body = '') {
    if (typeof url !== 'string' || url.includes('\\')) {
      throw new Error('Invalid HTTP destination URL');
    }
    const rawPathMatch = url.match(/^[A-Za-z][A-Za-z\d+.-]*:\/\/[^/?#]*(?<path>[^?#]*)/);
    const rawPath = rawPathMatch?.groups?.path || '/';
    if (!rawPathMatch || hasUnsafeUrlPath(rawPath)) {
      throw new Error('HTTP destination contains an unsafe path');
    }
    let target;
    try { target = new URL(url); } catch { throw new Error('Invalid HTTP destination URL'); }
    const allowed = this.mcpServers.some((server) => {
      if (!server.url) return false;
      try {
        const base = new URL(server.url);
        const basePath = base.pathname.replace(/\/+$/, '') || '/';
        const pathAllowed = target.pathname === basePath
          || target.pathname.startsWith(`${basePath.replace(/\/$/, '')}/`);
        return target.origin === base.origin && pathAllowed && !hasUnsafeUrlPath(target.pathname);
      } catch { return false; }
    });
    if (!allowed) throw new Error('HTTP destination is not one of this task\'s MCP servers (path restriction)');
    const bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    if (bodyBuffer.length > MAX_PROTOCOL_BODY_BYTES) throw new Error('MCP request body exceeds 10,000,000 bytes');
    const result = await this.request({
      type: 'http', method, url: target.toString(), headers,
      timeout_sec: 600,
      ...(bodyBuffer.length ? { body_b64: bodyBuffer.toString('base64') } : {}),
    }, 600);
    return {
      status: Number(result.status || 0),
      headers: result.headers || {},
      body: Buffer.from(result.body_b64 || '', 'base64'),
      truncated: Boolean(result.truncated),
    };
  }

  sendOneWay(type, fields = {}) {
    if (this.closed || this.ws.readyState !== 1) return false;
    try { this.#send({ ...fields, type }); return true; }
    catch (error) { log.warn('Could not send one-way protocol frame', { type, error: error.message }); return false; }
  }

  log(text) { this.sendOneWay('log', { text: String(text).slice(0, 8000) }); }
  usage(model, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0) {
    this.sendOneWay('usage', {
      model: String(model || 'unknown'),
      input_tokens: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(inputTokens) || 0))),
      output_tokens: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(outputTokens) || 0))),
      cache_read_tokens: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(cacheReadTokens) || 0))),
    });
  }

  finish(summary) {
    this.latestSummary = String(summary || this.latestSummary);
    if (this.doneSent) return false;
    this.doneSent = true;
    this.#rejectPending(new Error('Task finished'));
    return this.sendOneWay('done', { final_message: this.latestSummary });
  }
}
