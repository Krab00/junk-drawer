#!/usr/bin/env node
/**
 * Zero-dependency Pooled MCP Hub supporting stdio (NDJSON) and Streamable HTTP
 * (POST + JSON/SSE responses) MCP servers, keyed by (scope_key, server_name)
 * with configurable idle TTL shutdown for repo-scoped pools.
 * Zero external dependencies — Node.js built-ins only.
 */

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { sanitizeChildEnv } from './discovery.mjs';

export const DEFAULT_MCP_IDLE_TTL_MS = 600_000;
export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 15_000;
export const DEFAULT_MCP_CALL_TIMEOUT_MS = 30_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

export function makePoolKey(scopeKey, serverName) {
  return `${scopeKey}\0${serverName}`;
}

/**
 * Parse headers returned by a user-global ~/.claude.json headersHelper command.
 */
function runHeadersHelper(helperCmd, env, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const cleanEnv = sanitizeChildEnv(env || process.env);
    execFile(
      '/bin/sh',
      ['-c', helperCmd],
      {
        env: cleanEnv,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`headersHelper failed: ${err.message}${stderr ? ` (${stderr.trim()})` : ''}`));
          return;
        }
        const trimmed = String(stdout || '').trim();
        if (!trimmed) {
          resolve({});
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch (parseErr) {
          reject(new Error(`headersHelper returned invalid JSON: ${parseErr.message}`));
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('headersHelper must output a JSON object of string headers'));
          return;
        }
        const headers = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === 'string' && v !== undefined && v !== null) {
            headers[k] = String(v);
          }
        }
        resolve(headers);
      },
    );
  });
}

/**
 * Normalize an MCP tool's inputSchema for OpenAI dynamicTools / Chat Completions compatibility.
 */
export function normalizeMcpInputSchema(rawSchema) {
  if (!rawSchema || typeof rawSchema !== 'object' || Array.isArray(rawSchema)) {
    return { type: 'object', properties: {} };
  }
  const copy = { ...rawSchema };
  if (!copy.type) copy.type = 'object';
  if (copy.type === 'object' && (!copy.properties || typeof copy.properties !== 'object')) {
    copy.properties = {};
  }
  return copy;
}

/**
 * Convert an MCP `tools/call` result into Codex `DynamicToolCallResponse` shape.
 */
export function mcpResultToDynamicToolResponse(result) {
  if (!result || typeof result !== 'object') {
    return {
      contentItems: [{ type: 'inputText', text: '' }],
      success: true,
    };
  }
  const isError = Boolean(result.isError);
  const contentItems = [];

  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text') {
        contentItems.push({ type: 'inputText', text: String(part.text ?? '') });
      } else if (part.type === 'image' && typeof part.data === 'string') {
        const mime = typeof part.mimeType === 'string' ? part.mimeType : 'image/png';
        contentItems.push({ type: 'inputImage', imageUrl: `data:${mime};base64,${part.data}` });
      } else if (part.type === 'resource' && part.resource) {
        const text =
          typeof part.resource.text === 'string'
            ? part.resource.text
            : JSON.stringify(part.resource);
        contentItems.push({ type: 'inputText', text });
      } else {
        contentItems.push({ type: 'inputText', text: JSON.stringify(part) });
      }
    }
  }

  if (result.structuredContent !== undefined && contentItems.length === 0) {
    contentItems.push({ type: 'inputText', text: JSON.stringify(result.structuredContent) });
  }

  if (contentItems.length === 0) {
    contentItems.push({ type: 'inputText', text: JSON.stringify(result) });
  }

  return {
    contentItems,
    success: !isError,
  };
}

/**
 * Stdio NDJSON MCP client managing one child process.
 */
class StdioMcpClient extends EventEmitter {
  constructor(spec, { startupTimeoutMs, callTimeoutMs, env, logger }) {
    super();
    this.spec = spec;
    this.startupTimeoutMs = spec.startup_timeout_ms || startupTimeoutMs;
    this.callTimeoutMs = spec.tool_timeout_ms || callTimeoutMs;
    this.baseEnv = env || process.env;
    this.logger = logger;

    this.child = null;
    this.pid = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.serverInfo = null;
    this.tools = [];
  }

  async connect() {
    this.child = spawn(this.spec.command, this.spec.args || [], {
      cwd: this.spec.cwd || process.cwd(),
      env: sanitizeChildEnv(this.baseEnv, this.spec.env),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.pid = this.child.pid ?? null;

    const decoder = new StringDecoder('utf8');
    let lineBuf = '';

    this.child.stdout.on('data', (chunk) => {
      lineBuf += decoder.write(chunk);
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).replace(/\r$/, '').trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.logger(`mcp(${this.spec.name}) non-JSON stdout: ${line}`);
          continue;
        }
        this._handleIncoming(msg);
      }
    });

    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        this.logger(`mcp(${this.spec.name}) stderr: ${text}`);
      }
    });

    this.child.stdin.on('error', (err) => {
      this.logger(`mcp(${this.spec.name}) stdin error: ${err?.code || err?.message || err}`);
      this._handleExit(null, null, err);
    });

    this.child.on('error', (err) => {
      this._handleExit(null, null, err);
    });

    this.child.on('exit', (code, signal) => {
      this._handleExit(code, signal, null);
    });

    const initRes = await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'relayd-mcp-hub', version: '0.3.3' },
      },
      this.startupTimeoutMs,
    );
    this.serverInfo = initRes?.serverInfo || null;
    this.notify('notifications/initialized', {});

    this.tools = await this.fetchAllTools();
    return this;
  }

  _handleIncoming(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Handle server-to-client requests cleanly (e.g., ping)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'ping') {
        this._write({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else {
        this._write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
    }
  }

  _handleExit(code, signal, err) {
    if (this.closed) return;
    this.closed = true;
    const reason = err
      ? `MCP server "${this.spec.name}" error: ${err.message}`
      : `MCP server "${this.spec.name}" exited (code=${code}, signal=${signal})`;

    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    this.emit('exit', { code, signal, reason });
  }

  _write(payload, onError = null) {
    if (!this.child || this.closed || !this.child.stdin || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (err && onError) {
          onError(err);
        }
      });
      return true;
    } catch (err) {
      if (onError) onError(err);
      return false;
    }
  }

  request(method, params = {}, timeoutMs = this.callTimeoutMs) {
    if (!this.child || this.closed || !this.child.stdin || !this.child.stdin.writable) {
      return Promise.reject(new Error(`MCP stdio client "${this.spec.name}" is closed`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`MCP ${this.spec.name}.${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer });
      const ok = this._write({ jsonrpc: '2.0', id, method, params }, (err) => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(err);
        }
      });
      if (!ok) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(new Error(`MCP stdio client "${this.spec.name}" stdin is not writable`));
        }
      }
    });
  }

  notify(method, params = {}) {
    this._write({ jsonrpc: '2.0', method, params });
  }

  async fetchAllTools() {
    const collected = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page += 1) {
      const params = cursor ? { cursor } : {};
      const res = await this.request('tools/list', params, this.startupTimeoutMs);
      if (Array.isArray(res?.tools)) {
        collected.push(...res.tools);
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return collected;
  }

  async callTool(toolName, args = {}) {
    return this.request('tools/call', {
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    });
  }

  async close() {
    if (this.closed && !this.child) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`MCP server "${this.spec.name}" closing`));
    }
    this.pending.clear();

    const proc = this.child;
    this.child = null;
    if (!proc) return;
    if (proc.exitCode !== null || proc.signalCode !== null) return;

    try {
      proc.stdin.end();
    } catch {}

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };
      proc.once('exit', finish);
      const termTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGTERM');
          } catch {}
        }
      }, 250);
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {}
        }
        finish();
      }, 1200);
    });
  }
}

/**
 * Parse Streamable HTTP response (application/json or text/event-stream) for matching JSON-RPC id.
 * For text/event-stream, reads incrementally via res.body.getReader() and returns immediately
 * once the frame matching expectedId arrives (cancelling the reader so open SSE streams never hang).
 */
async function readHttpJsonRpcResponse(res, expectedId) {
  if (res.status === 202 || res.status === 204) {
    await res.body?.cancel?.().catch(() => {});
    return null;
  }
  const ctype = (res.headers.get('content-type') || '').toLowerCase();

  if (ctype.includes('text/event-stream')) {
    if (!res.body) return null;
    if (expectedId === undefined) {
      await res.body.cancel().catch(() => {});
      return null;
    }
    const reader = res.body.getReader();
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let fallbackMsg = null;
    let streamDone = false;

    const inspectBlock = (block) => {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) return null;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') return null;
      let msg;
      try {
        msg = JSON.parse(payload);
      } catch {
        return null;
      }
      if (msg && msg.id === expectedId) {
        return msg;
      }
      if (msg && (msg.result !== undefined || msg.error !== undefined)) {
        fallbackMsg = msg;
      }
      return null;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          streamDone = true;
          buffer += decoder.end();
          break;
        }
        buffer += decoder.write(value);
        let sepMatch;
        while ((sepMatch = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, sepMatch.index);
          buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
          const matched = inspectBlock(block);
          if (matched) {
            return matched;
          }
        }
      }
      if (buffer.trim()) {
        const matched = inspectBlock(buffer);
        if (matched) return matched;
      }
      return fallbackMsg;
    } finally {
      if (!streamDone) {
        await reader.cancel().catch(() => {});
      }
    }
  }

  const bodyText = await res.text();
  if (!bodyText.trim()) return null;

  const parsed = JSON.parse(bodyText);
  if (Array.isArray(parsed)) {
    return parsed.find((m) => m && m.id === expectedId) || parsed[0] || null;
  }
  return parsed;
}

/**
 * Streamable HTTP MCP client using Node built-in fetch (POST + JSON/SSE).
 */
class HttpMcpClient extends EventEmitter {
  constructor(spec, { startupTimeoutMs, callTimeoutMs, env, logger }) {
    super();
    this.spec = spec;
    this.startupTimeoutMs = spec.startup_timeout_ms || startupTimeoutMs;
    this.callTimeoutMs = spec.tool_timeout_ms || callTimeoutMs;
    this.env = env || process.env;
    this.logger = logger;

    this.pid = null;
    this.nextId = 1;
    this.sessionId = null;
    this.helperHeaders = {};
    this.closed = false;
    this.serverInfo = null;
    this.tools = [];
  }

  async connect() {
    if (this.spec.headers_helper && this.spec.allow_headers_helper === true) {
      this.helperHeaders = await runHeadersHelper(this.spec.headers_helper, this.env);
    }

    const initRes = await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'relayd-mcp-hub', version: '0.3.3' },
      },
      this.startupTimeoutMs,
    );
    this.serverInfo = initRes?.serverInfo || null;
    await this.notify('notifications/initialized', {});
    this.tools = await this.fetchAllTools();
    return this;
  }

  _buildHeaders() {
    const byLower = new Map();
    const apply = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (typeof k === 'string' && v !== undefined && v !== null) {
          byLower.set(k.toLowerCase(), [k, String(v)]);
        }
      }
    };
    apply({
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    });
    apply(this.spec.headers);
    apply(this.helperHeaders);
    if (this.sessionId) {
      byLower.set('mcp-session-id', ['mcp-session-id', this.sessionId]);
    }
    const headers = {};
    for (const [, [k, v]] of byLower.entries()) {
      headers[k] = v;
    }
    return headers;
  }

  async _sendRpc(payload, expectedId, timeoutMs) {
    if (this.closed) {
      throw new Error(`MCP HTTP client "${this.spec.name}" is closed`);
    }
    const ac = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => ac.abort(), timeoutMs) : null;
    try {
      const res = await fetch(this.spec.url, {
        method: 'POST',
        headers: this._buildHeaders(),
        body: JSON.stringify(payload),
        signal: ac.signal,
      });

      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        if (res.status === 401 || res.status === 404) {
          this.closed = true;
          this.sessionId = null;
          this.emit('exit', { code: res.status, signal: null, reason: `HTTP ${res.status}` });
        }
        const err = new Error(`MCP HTTP ${res.status} from ${this.spec.name}: ${errBody.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }

      const rpcMsg = await readHttpJsonRpcResponse(res, expectedId);
      if (expectedId === undefined) return null;
      if (!rpcMsg) {
        throw new Error(`Empty JSON-RPC response from ${this.spec.name}`);
      }
      if (rpcMsg.error) {
        const err = new Error(rpcMsg.error.message || JSON.stringify(rpcMsg.error));
        err.code = rpcMsg.error.code;
        throw err;
      }
      return rpcMsg.result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async request(method, params = {}, timeoutMs = this.callTimeoutMs) {
    const id = this.nextId++;
    return this._sendRpc({ jsonrpc: '2.0', id, method, params }, id, timeoutMs);
  }

  async notify(method, params = {}) {
    await this._sendRpc({ jsonrpc: '2.0', method, params }, undefined, this.startupTimeoutMs).catch(() => {});
  }

  async fetchAllTools() {
    const collected = [];
    let cursor = undefined;
    for (let page = 0; page < 20; page += 1) {
      const params = cursor ? { cursor } : {};
      const res = await this.request('tools/list', params, this.startupTimeoutMs);
      if (Array.isArray(res?.tools)) {
        collected.push(...res.tools);
      }
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return collected;
  }

  async callTool(toolName, args = {}) {
    return this.request('tools/call', {
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {},
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.sessionId) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 1500);
      await fetch(this.spec.url, {
        method: 'DELETE',
        headers: this._buildHeaders(),
        signal: ac.signal,
      }).catch(() => {});
      clearTimeout(timer);
    }
  }
}

/**
 * Pooled MCP connection manager keyed by (scope_key, server_name).
 */
export class McpHub {
  constructor({
    mcpIdleTtlMs = DEFAULT_MCP_IDLE_TTL_MS,
    sweepIntervalMs = null,
    startupTimeoutMs = DEFAULT_MCP_STARTUP_TIMEOUT_MS,
    callTimeoutMs = DEFAULT_MCP_CALL_TIMEOUT_MS,
    env = process.env,
    logger = () => {},
  } = {}) {
    this.mcpIdleTtlMs = Math.max(0, Number(mcpIdleTtlMs) || 0);
    this.startupTimeoutMs = startupTimeoutMs;
    this.callTimeoutMs = callTimeoutMs;
    this.env = env;
    this.logger = logger;

    this.pool = new Map();
    this.closingByKey = new Map();
    this.spawnedTotal = 0;
    this.ttlClosedTotal = 0;
    this.shuttingDown = false;

    const computedSweep =
      sweepIntervalMs !== null && sweepIntervalMs !== undefined
        ? Math.max(10, Number(sweepIntervalMs))
        : this.mcpIdleTtlMs > 0
          ? Math.min(Math.max(25, Math.floor(this.mcpIdleTtlMs / 4)), 15_000)
          : 0;

    this.sweepTimer = null;
    if (computedSweep > 0 && this.mcpIdleTtlMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.sweepIdleConnections();
      }, computedSweep);
      this.sweepTimer.unref?.();
    }
  }

  _createClient(spec) {
    if (spec.transport === 'http') {
      return new HttpMcpClient(spec, {
        startupTimeoutMs: this.startupTimeoutMs,
        callTimeoutMs: this.callTimeoutMs,
        env: this.env,
        logger: this.logger,
      });
    }
    return new StdioMcpClient(spec, {
      startupTimeoutMs: this.startupTimeoutMs,
      callTimeoutMs: this.callTimeoutMs,
      env: this.env,
      logger: this.logger,
    });
  }

  _trackClose(key, client) {
    if (!client) return Promise.resolve();
    const prev = this.closingByKey.get(key) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => client.close().catch(() => {}))
      .finally(() => {
        if (this.closingByKey.get(key) === next) {
          this.closingByKey.delete(key);
        }
      });
    this.closingByKey.set(key, next);
    return next;
  }

  /**
   * Ensure a pooled connection exists for `(spec.scope_key, spec.name)` using single-flight deduplication.
   */
  async ensureServer(spec) {
    if (this.shuttingDown) {
      throw new Error('McpHub is shutting down');
    }
    const scopeKey = spec.scope_key || 'global';
    const key = makePoolKey(scopeKey, spec.name);
    const now = Date.now();

    const existing = this.pool.get(key);
    if (existing) {
      if (existing.configHash === spec.config_hash) {
        existing.lastUsedAt = now;
        if (existing.connectPromise) {
          return existing.connectPromise;
        }
        if (existing.client && !existing.client.closed) {
          return existing;
        }
        this.pool.delete(key);
        if (existing.client) {
          this._trackClose(key, existing.client);
        }
      } else if (existing.activeCalls === 0) {
        this.pool.delete(key);
        if (existing.client) {
          this._trackClose(key, existing.client);
        }
      } else {
        existing.lastUsedAt = now;
        return existing.connectPromise ? existing.connectPromise : existing;
      }
    }

    const pendingClose = this.closingByKey.get(key) || null;

    const entry = {
      key,
      scopeKey,
      serverName: spec.name,
      transport: spec.transport,
      configHash: spec.config_hash,
      spec,
      client: null,
      tools: [],
      pid: null,
      status: 'connecting',
      lastUsedAt: now,
      createdAt: now,
      activeCalls: 0,
      connectPromise: null,
    };

    const client = this._createClient(spec);
    entry.client = client;

    client.once('exit', () => {
      entry.status = 'closed';
      if (this.pool.get(key) === entry) {
        this.pool.delete(key);
      }
    });

    entry.connectPromise = (async () => {
      try {
        if (pendingClose) {
          await pendingClose;
        }
        if (this.shuttingDown) {
          throw new Error('McpHub is shutting down');
        }
        this.spawnedTotal += 1;
        await client.connect();
        entry.pid = client.pid ?? null;
        entry.tools = client.tools || [];
        entry.status = 'ready';
        entry.lastUsedAt = Date.now();
        entry.connectPromise = null;
        return entry;
      } catch (err) {
        entry.status = 'error';
        entry.connectPromise = null;
        if (this.pool.get(key) === entry) {
          this.pool.delete(key);
        }
        await this._trackClose(key, client);
        throw err;
      }
    })();

    this.pool.set(key, entry);
    return entry.connectPromise;
  }

  /**
   * Connect all resolved MCP servers for a job concurrently, isolating per-server errors.
   */
  async connectContextServers(mcpServers = []) {
    if (!Array.isArray(mcpServers) || mcpServers.length === 0) {
      return { servers: [], tools: [], errors: [] };
    }

    const results = await Promise.allSettled(
      mcpServers.map(async (spec) => {
        const entry = await this.ensureServer(spec);
        return { spec, entry };
      }),
    );

    const servers = [];
    const tools = [];
    const errors = [];

    for (let i = 0; i < results.length; i += 1) {
      const spec = mcpServers[i];
      const res = results[i];
      if (res.status === 'fulfilled') {
        const { entry } = res.value;
        servers.push({
          name: spec.name,
          scope_key: entry.scopeKey,
          layer: spec.layer,
          transport: spec.transport,
          pid: entry.pid,
          tool_count: entry.tools.length,
        });
        for (const t of entry.tools) {
          tools.push({
            scopeKey: entry.scopeKey,
            serverName: spec.name,
            toolName: t.name,
            description: t.description || '',
            inputSchema: normalizeMcpInputSchema(t.inputSchema),
          });
        }
      } else {
        const message = res.reason?.message || String(res.reason);
        this.logger(`mcp server "${spec.name}" (${spec.scope_key}) failed to connect: ${message}`);
        errors.push({ name: spec.name, scope_key: spec.scope_key, error: message });
      }
    }

    return { servers, tools, errors };
  }

  /**
   * Invoke a tool on a pooled MCP connection, updating lastUsedAt and activeCalls.
   * Reconnects automatically if `serverSpec` is supplied and the pooled connection expired or closed.
   */
  async callTool(scopeKey, serverName, toolName, args = {}, serverSpec = null) {
    const key = makePoolKey(scopeKey || 'global', serverName);
    let entry = this.pool.get(key);
    if ((!entry || entry.client?.closed) && serverSpec) {
      entry = await this.ensureServer(serverSpec);
    }
    if (!entry) {
      throw new Error(`MCP server "${serverName}" (scope "${scopeKey}") is not connected in pool`);
    }
    if (entry.connectPromise) {
      await entry.connectPromise;
    }
    if (!entry.client || entry.client.closed) {
      if (serverSpec) {
        entry = await this.ensureServer(serverSpec);
      } else {
        throw new Error(`MCP server "${serverName}" connection is closed`);
      }
    }

    entry.activeCalls += 1;
    entry.lastUsedAt = Date.now();
    try {
      const result = await entry.client.callTool(toolName, args);
      return mcpResultToDynamicToolResponse(result);
    } finally {
      entry.activeCalls = Math.max(0, entry.activeCalls - 1);
      entry.lastUsedAt = Date.now();
    }
  }

  /**
   * Shut down repo-scoped pooled connections whose idle TTL has expired.
   */
  async sweepIdleConnections(now = Date.now(), { includeGlobal = false } = {}) {
    if (this.mcpIdleTtlMs <= 0) return [];
    const expired = [];

    for (const [key, entry] of this.pool.entries()) {
      if (!includeGlobal && entry.scopeKey === 'global') continue;
      if (entry.connectPromise || entry.activeCalls > 0) continue;
      if (now - entry.lastUsedAt >= this.mcpIdleTtlMs) {
        this.pool.delete(key);
        expired.push(entry);
      }
    }

    if (expired.length > 0) {
      await Promise.allSettled(
        expired.map(async (entry) => {
          this.ttlClosedTotal += 1;
          await this._trackClose(entry.key, entry.client);
        }),
      );
    }

    return expired.map((e) => ({ scope_key: e.scopeKey, server_name: e.serverName, pid: e.pid }));
  }

  getStats() {
    const connections = [];
    for (const entry of this.pool.values()) {
      connections.push({
        scope_key: entry.scopeKey,
        server_name: entry.serverName,
        transport: entry.transport,
        status: entry.status,
        pid: entry.pid,
        tool_count: entry.tools.length,
        active_calls: entry.activeCalls,
        last_used_at: entry.lastUsedAt,
        created_at: entry.createdAt,
      });
    }
    return {
      pool_size: connections.length,
      spawned_total: this.spawnedTotal,
      ttl_closed_total: this.ttlClosedTotal,
      idle_ttl_ms: this.mcpIdleTtlMs,
      connections,
    };
  }

  async shutdown() {
    this.shuttingDown = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const entries = [...this.pool.values()];
    this.pool.clear();
    const pendingCloses = [...this.closingByKey.values()];
    await Promise.allSettled([...entries.map((e) => e.client?.close()), ...pendingCloses]);
  }
}
