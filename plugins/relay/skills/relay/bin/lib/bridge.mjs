#!/usr/bin/env node
/**
 * Ephemeral loopback /v1/responses <-> /v1/chat/completions streaming SSE bridge.
 * Handles OpenAI Responses API <-> Chat Completions translation, reasoning/tool_calls
 * streaming, responses direct pass-through mode, and HTTP 429/529 Retry-After backoff.
 * Zero external dependencies — Node.js built-ins only.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';

const MAX_BODY_BYTES = 16 * 1024 * 1024;

function randomId(prefix, bytes = 8) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

/**
 * Parse a Retry-After header (seconds or HTTP-date) into milliseconds.
 * Returns null if header is missing or unparseable.
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === undefined || headerValue === null) {
    return null;
  }
  const raw = String(headerValue).trim();
  if (!raw) {
    return null;
  }
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }
  const targetMs = Date.parse(raw);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - nowMs);
  }
  return null;
}

/**
 * Sleep for `ms` milliseconds, aborting early if `signal` triggers.
 */
function sleepAbortable(ms, signal) {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Normalize Responses API message content parts into Chat Completions content.
 */
function convertMessageContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return content == null ? '' : String(content);
  }
  const textParts = [];
  const mixedParts = [];
  let hasNonText = false;

  for (const part of content) {
    if (typeof part === 'string') {
      textParts.push(part);
      mixedParts.push({ type: 'text', text: part });
      continue;
    }
    if (!part || typeof part !== 'object') {
      continue;
    }
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      const txt = typeof part.text === 'string' ? part.text : '';
      textParts.push(txt);
      mixedParts.push({ type: 'text', text: txt });
    } else if (part.type === 'input_image') {
      hasNonText = true;
      const imgUrl =
        typeof part.image_url === 'string'
          ? { url: part.image_url, ...(part.detail ? { detail: part.detail } : {}) }
          : part.image_url;
      if (imgUrl) {
        mixedParts.push({ type: 'image_url', image_url: imgUrl });
      }
    }
  }

  if (!hasNonText) {
    return textParts.join('\n\n');
  }
  return mixedParts;
}

/**
 * Normalize Responses API function_call_output.output into a string for Chat Completions tool role.
 */
function convertToolOutput(output) {
  if (typeof output === 'string') {
    return output;
  }
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      })
      .join('\n');
  }
  if (output == null) {
    return '';
  }
  return JSON.stringify(output);
}

/**
 * Translate a POST /v1/responses JSON request body into a POST /v1/chat/completions body.
 */
export function responsesToChatCompletionsBody(reqBody, fallbackModel = '') {
  const messages = [];

  if (typeof reqBody.instructions === 'string' && reqBody.instructions.trim().length > 0) {
    messages.push({ role: 'system', content: reqBody.instructions });
  }

  const rawInput = reqBody.input;
  const inputItems =
    typeof rawInput === 'string'
      ? [{ type: 'message', role: 'user', content: rawInput }]
      : Array.isArray(rawInput)
        ? rawInput
        : [];

  for (const item of inputItems) {
    if (!item || typeof item !== 'object') continue;

    if (item.type === 'reasoning') {
      continue;
    }

    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      const rawArgs = item.type === 'custom_tool_call' ? item.input : item.arguments;
      const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      const tc = {
        id: item.call_id || randomId('call', 6),
        type: 'function',
        function: {
          name: item.name || '',
          arguments: args,
        },
      };
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant') {
        if (!Array.isArray(prev.tool_calls)) {
          prev.tool_calls = [];
        }
        prev.tool_calls.push(tc);
      } else {
        messages.push({ role: 'assistant', content: null, tool_calls: [tc] });
      }
      continue;
    }

    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id || '',
        content: convertToolOutput(item.output),
      });
      continue;
    }

    if (item.type === 'message' || item.role) {
      const rawRole = item.role || 'user';
      const role = rawRole === 'developer' ? 'system' : rawRole;
      const content = convertMessageContent(item.content);
      messages.push({ role, content });
    }
  }

  const tools = [];
  if (Array.isArray(reqBody.tools)) {
    for (const t of reqBody.tools) {
      if (!t || typeof t !== 'object') continue;
      if (t.type === 'function' && t.name) {
        tools.push({
          type: 'function',
          function: {
            name: t.name,
            ...(typeof t.description === 'string' && t.description ? { description: t.description } : {}),
            parameters: t.parameters ?? { type: 'object', properties: {} },
          },
        });
      }
    }
  }

  const out = {
    model: reqBody.model || fallbackModel,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  };

  if (tools.length > 0) {
    out.tools = tools;
    if (typeof reqBody.tool_choice === 'string') {
      out.tool_choice = reqBody.tool_choice;
    } else if (reqBody.tool_choice && typeof reqBody.tool_choice === 'object' && reqBody.tool_choice.name) {
      out.tool_choice = { type: 'function', function: { name: reqBody.tool_choice.name } };
    }
  }

  if (typeof reqBody.temperature === 'number') out.temperature = reqBody.temperature;
  if (typeof reqBody.top_p === 'number') out.top_p = reqBody.top_p;
  if (typeof reqBody.max_output_tokens === 'number') out.max_tokens = reqBody.max_output_tokens;
  if (reqBody.stop !== undefined) out.stop = reqBody.stop;
  if (typeof reqBody.seed === 'number') out.seed = reqBody.seed;
  if (typeof reqBody.parallel_tool_calls === 'boolean' && tools.length > 0) {
    out.parallel_tool_calls = reqBody.parallel_tool_calls;
  }
  if (reqBody.reasoning && typeof reqBody.reasoning.effort === 'string' && reqBody.reasoning.effort.trim()) {
    out.reasoning_effort = reqBody.reasoning.effort.trim();
  }

  return out;
}

/**
 * Convert Chat Completions usage object to Responses API usage shape.
 */
function convertUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    };
  }
  const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
  const totalTokens = Number(usage.total_tokens ?? inputTokens + outputTokens);
  const cachedTokens = Number(usage.prompt_tokens_details?.cached_tokens ?? 0);
  const reasoningTokens = Number(usage.completion_tokens_details?.reasoning_tokens ?? 0);
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: cachedTokens },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: reasoningTokens },
    total_tokens: totalTokens,
  };
}

/**
 * Create a stateful Chat Completions -> Responses API SSE event emitter.
 */
function createResponsesEmitter(writeEvent, model) {
  const responseId = randomId('resp', 10);
  const createdAt = Math.floor(Date.now() / 1000);
  let nextOutputIndex = 0;
  const outputItems = [];
  let reasoningItem = null;
  let messageItem = null;
  const toolCalls = new Map();
  let lastUsage = null;
  let started = false;
  let finished = false;

  function ensureStarted() {
    if (started) return;
    started = true;
    const base = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status: 'in_progress',
      model,
      output: [],
    };
    writeEvent({ type: 'response.created', response: base });
    writeEvent({ type: 'response.in_progress', response: base });
  }

  function closeReasoning() {
    if (!reasoningItem) return;
    const item = reasoningItem;
    reasoningItem = null;
    writeEvent({
      type: 'response.reasoning_summary_text.done',
      item_id: item.id,
      output_index: item.outputIndex,
      summary_index: 0,
      text: item.text,
    });
    writeEvent({
      type: 'response.reasoning_summary_part.done',
      item_id: item.id,
      output_index: item.outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: item.text },
    });
    const doneItem = {
      id: item.id,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: item.text }],
    };
    writeEvent({ type: 'response.output_item.done', output_index: item.outputIndex, item: doneItem });
    outputItems.push(doneItem);
  }

  function closeMessage() {
    if (!messageItem) return;
    const item = messageItem;
    messageItem = null;
    writeEvent({
      type: 'response.output_text.done',
      item_id: item.id,
      output_index: item.outputIndex,
      content_index: 0,
      text: item.text,
    });
    const part = { type: 'output_text', text: item.text, annotations: [] };
    writeEvent({
      type: 'response.content_part.done',
      item_id: item.id,
      output_index: item.outputIndex,
      content_index: 0,
      part,
    });
    const doneItem = {
      id: item.id,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [part],
    };
    writeEvent({ type: 'response.output_item.done', output_index: item.outputIndex, item: doneItem });
    outputItems.push(doneItem);
  }

  function flushToolCallStart(tc) {
    if (tc.added || !tc.name) return;
    tc.added = true;
    writeEvent({
      type: 'response.output_item.added',
      output_index: tc.outputIndex,
      item: {
        id: tc.itemId,
        type: 'function_call',
        status: 'in_progress',
        call_id: tc.callId,
        name: tc.name,
        arguments: '',
      },
    });
    if (tc.pendingArgs.length > 0) {
      for (const delta of tc.pendingArgs) {
        writeEvent({
          type: 'response.function_call_arguments.delta',
          item_id: tc.itemId,
          output_index: tc.outputIndex,
          delta,
        });
      }
      tc.pendingArgs.length = 0;
    }
  }

  function closeToolCalls() {
    const ordered = [...toolCalls.values()].sort((a, b) => a.outputIndex - b.outputIndex);
    for (const tc of ordered) {
      if (!tc.name) tc.name = 'unknown_tool';
      flushToolCallStart(tc);
      const finalArgs = tc.arguments === '' ? '{}' : tc.arguments;
      writeEvent({
        type: 'response.function_call_arguments.done',
        item_id: tc.itemId,
        output_index: tc.outputIndex,
        arguments: finalArgs,
      });
      const doneItem = {
        id: tc.itemId,
        type: 'function_call',
        status: 'completed',
        call_id: tc.callId,
        name: tc.name,
        arguments: finalArgs,
      };
      writeEvent({ type: 'response.output_item.done', output_index: tc.outputIndex, item: doneItem });
      outputItems.push(doneItem);
    }
    toolCalls.clear();
  }

  return {
    start() {
      ensureStarted();
    },

    handleChunk(chunk) {
      ensureStarted();
      if (chunk.usage) {
        lastUsage = chunk.usage;
      }
      if (!Array.isArray(chunk.choices) || chunk.choices.length === 0) {
        return;
      }
      const choice = chunk.choices[0];
      const delta = choice.delta || {};

      const reasoningDelta =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';

      if (reasoningDelta.length > 0) {
        if (!reasoningItem) {
          reasoningItem = {
            id: randomId('rs', 8),
            outputIndex: nextOutputIndex++,
            text: '',
          };
          writeEvent({
            type: 'response.output_item.added',
            output_index: reasoningItem.outputIndex,
            item: { id: reasoningItem.id, type: 'reasoning', status: 'in_progress', summary: [] },
          });
          writeEvent({
            type: 'response.reasoning_summary_part.added',
            item_id: reasoningItem.id,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            part: { type: 'summary_text', text: '' },
          });
        }
        reasoningItem.text += reasoningDelta;
        writeEvent({
          type: 'response.reasoning_summary_text.delta',
          item_id: reasoningItem.id,
          output_index: reasoningItem.outputIndex,
          summary_index: 0,
          delta: reasoningDelta,
        });
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        closeReasoning();
        if (!messageItem) {
          messageItem = {
            id: randomId('msg', 8),
            outputIndex: nextOutputIndex++,
            text: '',
          };
          writeEvent({
            type: 'response.output_item.added',
            output_index: messageItem.outputIndex,
            item: {
              id: messageItem.id,
              type: 'message',
              status: 'in_progress',
              role: 'assistant',
              content: [],
            },
          });
          writeEvent({
            type: 'response.content_part.added',
            item_id: messageItem.id,
            output_index: messageItem.outputIndex,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          });
        }
        messageItem.text += delta.content;
        writeEvent({
          type: 'response.output_text.delta',
          item_id: messageItem.id,
          output_index: messageItem.outputIndex,
          content_index: 0,
          delta: delta.content,
        });
      }

      if (Array.isArray(delta.tool_calls)) {
        closeReasoning();
        closeMessage();
        for (const tcDelta of delta.tool_calls) {
          const idx = tcDelta.index ?? 0;
          let tc = toolCalls.get(idx);
          if (!tc) {
            tc = {
              index: idx,
              outputIndex: nextOutputIndex++,
              itemId: randomId('fc', 8),
              callId: tcDelta.id || randomId('call', 6),
              name: tcDelta.function?.name || '',
              arguments: '',
              pendingArgs: [],
              added: false,
            };
            toolCalls.set(idx, tc);
          } else {
            if (tcDelta.id && !tc.added) tc.callId = tcDelta.id;
            if (tcDelta.function?.name) tc.name += tcDelta.function.name;
          }

          flushToolCallStart(tc);

          if (typeof tcDelta.function?.arguments === 'string' && tcDelta.function.arguments.length > 0) {
            tc.arguments += tcDelta.function.arguments;
            if (tc.added) {
              writeEvent({
                type: 'response.function_call_arguments.delta',
                item_id: tc.itemId,
                output_index: tc.outputIndex,
                delta: tcDelta.function.arguments,
              });
            } else {
              tc.pendingArgs.push(tcDelta.function.arguments);
            }
          }
        }
      }
    },

    handleNonStreamingResponse(jsonBody) {
      ensureStarted();
      if (jsonBody.usage) lastUsage = jsonBody.usage;
      const msg = jsonBody.choices?.[0]?.message || {};
      const reasoningText = msg.reasoning_content ?? msg.reasoning;
      if (typeof reasoningText === 'string' && reasoningText.length > 0) {
        this.handleChunk({ choices: [{ delta: { reasoning_content: reasoningText } }] });
      }
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        this.handleChunk({ choices: [{ delta: { content: msg.content } }] });
      }
      if (Array.isArray(msg.tool_calls)) {
        const deltaCalls = msg.tool_calls.map((tc, i) => ({
          index: i,
          id: tc.id,
          type: 'function',
          function: { name: tc.function?.name || '', arguments: tc.function?.arguments || '' },
        }));
        this.handleChunk({ choices: [{ delta: { tool_calls: deltaCalls } }] });
      }
      this.complete();
    },

    complete() {
      if (finished) return;
      finished = true;
      ensureStarted();
      closeReasoning();
      closeMessage();
      closeToolCalls();
      writeEvent({
        type: 'response.completed',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'completed',
          model,
          output: outputItems,
          usage: convertUsage(lastUsage),
        },
      });
    },

    fail(message, code = 'upstream_error') {
      if (finished) return;
      finished = true;
      ensureStarted();
      writeEvent({
        type: 'response.failed',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'failed',
          model,
          output: outputItems,
          error: { message, code },
        },
      });
    },
  };
}

/**
 * Fetch upstream with bounded 429 / 529 Retry-After handling.
 */
async function fetchWithRetry(url, init, retryCfg, signal) {
  const maxAttempts = retryCfg.retry_max_attempts ?? 4;
  const maxWaitMs = retryCfg.retry_max_wait_ms ?? 60_000;
  let totalWaitedMs = 0;

  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(url, { ...init, signal });
    if (res.status !== 429 && res.status !== 529) {
      return res;
    }

    if (attempt >= maxAttempts) {
      return res;
    }

    const retryHeader = res.headers.get('retry-after');
    let waitMs = parseRetryAfterMs(retryHeader);
    if (waitMs === null) {
      const base = 250 * 2 ** attempt;
      const jitter = Math.floor(Math.random() * 100);
      waitMs = Math.min(10_000, base + jitter);
    }

    if (totalWaitedMs + waitMs > maxWaitMs) {
      return res;
    }

    // Drain body so underlying socket can be reused cleanly.
    await res.arrayBuffer().catch(() => {});
    totalWaitedMs += waitMs;
    await sleepAbortable(waitMs, signal);
  }
}

/**
 * Read full HTTP request body with a size guard.
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON body: ${err.message}`), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function constantTimeBearerMatch(authHeader, expectedToken) {
  if (typeof authHeader !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const actual = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * Start the ephemeral loopback HTTP bridge on 127.0.0.1:0.
 */
export async function createBridgeServer({ defaultConfig, logger = () => {} }) {
  const token = crypto.randomBytes(32).toString('hex');
  const routes = new Map();
  const threadRoutes = new Map();

  const server = http.createServer(async (req, res) => {
    if (!constantTimeBearerMatch(req.headers.authorization, token)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unauthorized', type: 'auth_error' } }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    let routeCfg = null;
    const routeMatch = /^\/route\/([^/]+)\/(?:v1\/)?responses$/.exec(pathname);
    if (routeMatch) {
      routeCfg = routes.get(decodeURIComponent(routeMatch[1])) || defaultConfig;
    } else if (pathname === '/v1/responses' || pathname === '/responses') {
      const tid = req.headers['thread-id'];
      routeCfg = (typeof tid === 'string' && threadRoutes.get(tid)) || defaultConfig;
    }

    if (req.method !== 'POST' || !routeCfg) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${pathname}`, type: 'not_found' } }));
      return;
    }

    let reqBody;
    try {
      reqBody = await readJsonBody(req);
    } catch (err) {
      res.writeHead(err.statusCode || 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err.message, type: 'invalid_request_error' } }));
      return;
    }

    const ac = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const headers = { 'content-type': 'application/json' };
      if (routeCfg.api_key) {
        headers.authorization = `Bearer ${routeCfg.api_key}`;
      }

      if (routeCfg.wire_mode === 'responses') {
        const upstreamUrl = `${routeCfg.base_url}/responses`;
        headers.accept = req.headers.accept || 'text/event-stream';
        const upstreamRes = await fetchWithRetry(
          upstreamUrl,
          { method: 'POST', headers, body: JSON.stringify(reqBody) },
          routeCfg,
          ac.signal,
        );
        const outHeaders = {
          'content-type': upstreamRes.headers.get('content-type') || 'application/json',
        };
        const ra = upstreamRes.headers.get('retry-after');
        if (ra) outHeaders['retry-after'] = ra;
        res.writeHead(upstreamRes.status, outHeaders);
        if (!upstreamRes.body) {
          res.end();
          return;
        }
        const reader = upstreamRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
        res.end();
        return;
      }

      // chat_bridge mode: /v1/responses -> <base_url>/chat/completions
      const chatBody = responsesToChatCompletionsBody(reqBody, routeCfg.model);
      const upstreamUrl = `${routeCfg.base_url}/chat/completions`;
      headers.accept = 'text/event-stream';

      const upstreamRes = await fetchWithRetry(
        upstreamUrl,
        { method: 'POST', headers, body: JSON.stringify(chatBody) },
        routeCfg,
        ac.signal,
      );

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const outHeaders = {
          'content-type': upstreamRes.headers.get('content-type') || 'application/json',
        };
        const ra = upstreamRes.headers.get('retry-after');
        if (ra) outHeaders['retry-after'] = ra;
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(errText || JSON.stringify({ error: { message: `Upstream HTTP ${upstreamRes.status}` } }));
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders?.();

      const writeEvent = (ev) => {
        if (res.writableEnded) return;
        res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      };

      const emitter = createResponsesEmitter(writeEvent, chatBody.model || routeCfg.model || 'unknown');
      const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();

      if (contentType.includes('application/json')) {
        const json = await upstreamRes.json();
        if (json?.error) {
          emitter.fail(json.error.message || JSON.stringify(json.error));
        } else {
          emitter.handleNonStreamingResponse(json);
        }
        res.end();
        return;
      }

      emitter.start();
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let sawError = false;
      const reader = upstreamRes.body.getReader();

      const processLineBlock = (block) => {
        const lines = block.split(/\r?\n/);
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length === 0) return false;
        const payload = dataLines.join('\n').trim();
        if (!payload) return false;
        if (payload === '[DONE]') return true;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return false;
        }
        if (parsed?.error) {
          sawError = true;
          emitter.fail(parsed.error.message || JSON.stringify(parsed.error));
          return true;
        }
        emitter.handleChunk(parsed);
        return false;
      };

      let doneSignal = false;
      while (!doneSignal) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.end();
          break;
        }
        buffer += decoder.write(value);
        let sepMatch;
        while ((sepMatch = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, sepMatch.index);
          buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
          if (processLineBlock(block)) {
            doneSignal = true;
            break;
          }
        }
      }

      if (!doneSignal && buffer.trim()) {
        processLineBlock(buffer);
      }

      if (!sawError) {
        emitter.complete();
      }
      res.end();
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      logger(`bridge error: ${err?.message || err}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err?.message || 'Upstream bridge error', type: 'bridge_error' } }));
      } else if (!res.writableEnded) {
        res.write(
          `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', error: { message: err?.message || 'Stream error' } } })}\n\n`,
        );
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    port: addr.port,
    baseUrl,
    token,
    registerRoute(routeId, routeCfg) {
      routes.set(routeId, routeCfg);
      return `${baseUrl}/route/${encodeURIComponent(routeId)}/v1`;
    },
    bindThread(threadId, routeCfg) {
      if (threadId) threadRoutes.set(threadId, routeCfg);
    },
    unregisterRoute(routeId) {
      routes.delete(routeId);
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
