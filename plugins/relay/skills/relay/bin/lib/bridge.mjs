#!/usr/bin/env node
/**
 * Ephemeral loopback /v1/responses <-> /v1/chat/completions streaming SSE bridge.
 * Handles OpenAI Responses API <-> Chat Completions translation, reasoning/tool_calls
 * streaming, responses direct pass-through mode, and HTTP 429/503/529 Retry-After backoff.
 * Zero external dependencies — Node.js built-ins only.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import { MISSING_BASE_URL_ERROR } from './config.mjs';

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

function translateToolList(rawTools) {
  const tools = [];
  const customToolNames = new Set();
  const namespaceToolMap = new Map();

  if (!Array.isArray(rawTools)) {
    return { tools, customToolNames, namespaceToolMap };
  }

  const pushFunctionTool = (name, description, parameters) => {
    tools.push({
      type: 'function',
      function: {
        name,
        ...(typeof description === 'string' && description ? { description } : {}),
        parameters: parameters ?? { type: 'object', properties: {} },
      },
    });
  };

  const pushCustomTool = (name, description, format) => {
    customToolNames.add(name);
    const inputDesc =
      format && typeof format === 'object' && typeof format.definition === 'string'
        ? `Raw tool input (${format.syntax || format.type || 'text'})`
        : 'Raw tool input payload.';
    tools.push({
      type: 'function',
      function: {
        name,
        ...(typeof description === 'string' && description ? { description } : {}),
        parameters: {
          type: 'object',
          properties: {
            input: {
              type: 'string',
              description: inputDesc,
            },
          },
          required: ['input'],
        },
      },
    });
  };

  for (const t of rawTools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.name) {
      pushFunctionTool(t.name, t.description, t.parameters);
    } else if (t.type === 'custom' && t.name) {
      pushCustomTool(t.name, t.description, t.format);
    } else if (t.type === 'namespace' && Array.isArray(t.tools)) {
      const ns = typeof t.name === 'string' && t.name.trim() ? t.name.trim() : '';
      for (const sub of t.tools) {
        if (!sub || typeof sub !== 'object' || !sub.name) continue;
        const wireName = ns ? `${ns}__${sub.name}` : sub.name;
        if (sub.type === 'custom') {
          if (ns) {
            namespaceToolMap.set(wireName, { name: sub.name, namespace: ns, isCustom: true });
          }
          pushCustomTool(wireName, sub.description, sub.format);
        } else if (sub.type === 'function' || !sub.type) {
          if (ns) {
            namespaceToolMap.set(wireName, { name: sub.name, namespace: ns, isCustom: false });
          }
          pushFunctionTool(wireName, sub.description, sub.parameters);
        }
      }
    }
  }

  return { tools, customToolNames, namespaceToolMap };
}

function unwrapCustomToolInput(rawArgs) {
  const text = typeof rawArgs === 'string' ? rawArgs : '';
  if (!text.trim()) return '';
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.input === 'string') return parsed.input;
      if (typeof parsed.patch === 'string') return parsed.patch;
    }
    return text;
  } catch {
    return text;
  }
}

/**
 * Extract raw reasoning text from a Responses API reasoning input item.
 */
function extractReasoningText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
    return item.encrypted_content;
  }
  if (typeof item.content === 'string' && item.content.length > 0) {
    return item.content;
  }
  if (Array.isArray(item.content)) {
    const parts = [];
    for (const p of item.content) {
      if (typeof p?.text === 'string' && p.text.length > 0) {
        parts.push(p.text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  if (Array.isArray(item.summary)) {
    const parts = [];
    for (const p of item.summary) {
      if (typeof p?.text === 'string' && p.text.length > 0) {
        parts.push(p.text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return '';
}

/**
 * Translate a POST /v1/responses JSON request body into a POST /v1/chat/completions body.
 */
export function responsesToChatCompletionsBody(reqBody, fallbackModel = '', options = {}) {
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

  let lastUserIdx = -1;
  for (let i = 0; i < inputItems.length; i++) {
    const item = inputItems[i];
    if (item && typeof item === 'object' && (item.type === 'message' || item.role) && (item.role || 'user') === 'user') {
      lastUserIdx = i;
    }
  }

  let pendingReasoning = '';
  for (let i = 0; i < inputItems.length; i++) {
    const item = inputItems[i];
    if (!item || typeof item !== 'object') continue;
    const inCurrentUserTurn = i > lastUserIdx;

    if (item.type === 'reasoning') {
      if (inCurrentUserTurn) {
        const text = extractReasoningText(item);
        if (text.length > 0) {
          pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${text}` : text;
        }
      }
      continue;
    }

    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      let args;
      if (item.type === 'custom_tool_call') {
        const rawInputStr = typeof item.input === 'string' ? item.input : JSON.stringify(item.input ?? '');
        args = JSON.stringify({ input: rawInputStr });
      } else {
        args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
      }
      const wireName =
        typeof item.namespace === 'string' && item.namespace.trim() && item.name
          ? `${item.namespace.trim()}__${item.name}`
          : item.name || '';
      const tc = {
        id: item.call_id || randomId('call', 6),
        type: 'function',
        function: {
          name: wireName,
          arguments: args,
        },
      };
      const explicitReasoning = inCurrentUserTurn && pendingReasoning.length > 0 ? pendingReasoning : '';
      if (explicitReasoning) {
        pendingReasoning = '';
      }
      const cachedReasoning =
        !explicitReasoning && inCurrentUserTurn && item.call_id && options?.reasoningByCallId
          ? options.reasoningByCallId.get(item.call_id) || ''
          : '';
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant') {
        if (explicitReasoning) {
          prev.reasoning_content = prev.reasoning_content
            ? `${prev.reasoning_content}\n${explicitReasoning}`
            : explicitReasoning;
        } else if (cachedReasoning && !prev.reasoning_content) {
          prev.reasoning_content = cachedReasoning;
        }
        if (!Array.isArray(prev.tool_calls)) {
          prev.tool_calls = [];
        }
        prev.tool_calls.push(tc);
      } else {
        const reasoning = explicitReasoning || cachedReasoning;
        messages.push({
          role: 'assistant',
          content: null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          tool_calls: [tc],
        });
      }
      continue;
    }

    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      pendingReasoning = '';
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
      if (role === 'assistant') {
        const reasoning = inCurrentUserTurn && pendingReasoning.length > 0 ? pendingReasoning : '';
        pendingReasoning = '';
        messages.push({
          role: 'assistant',
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        });
      } else {
        pendingReasoning = '';
        if (role === 'system') {
          const prev = messages[messages.length - 1];
          if (prev && prev.role === 'system' && typeof prev.content === 'string' && typeof content === 'string') {
            if (content.length > 0) {
              prev.content = prev.content.length > 0 ? `${prev.content}\n\n${content}` : content;
            }
          } else {
            messages.push({ role, content });
          }
        } else {
          messages.push({ role, content });
        }
      }
    }
  }

  const { tools, namespaceToolMap } = translateToolList(reqBody.tools);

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
    } else if (reqBody.tool_choice && typeof reqBody.tool_choice === 'object') {
      const tcType = typeof reqBody.tool_choice.type === 'string' ? reqBody.tool_choice.type : '';
      if (tcType !== 'web_search' && !tcType.startsWith('web_search_')) {
        const rawName =
          typeof reqBody.tool_choice.name === 'string' && reqBody.tool_choice.name
            ? reqBody.tool_choice.name
            : typeof reqBody.tool_choice.function?.name === 'string' && reqBody.tool_choice.function.name
              ? reqBody.tool_choice.function.name
              : '';
        if (rawName) {
          const ns = typeof reqBody.tool_choice.namespace === 'string' ? reqBody.tool_choice.namespace.trim() : '';
          let resolvedName = rawName;
          if (ns) {
            resolvedName = `${ns}__${rawName}`;
          } else if (!tools.some((t) => t.function?.name === rawName)) {
            const matches = [];
            for (const [wireName, meta] of namespaceToolMap.entries()) {
              if (meta.name === rawName) {
                matches.push(wireName);
              }
            }
            if (matches.length === 1) {
              resolvedName = matches[0];
            }
          }
          out.tool_choice = { type: 'function', function: { name: resolvedName } };
        }
      }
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
  const cachedTokens = Number(
    usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0,
  );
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
function createResponsesEmitter(
  writeEvent,
  model,
  { customToolNames = new Set(), namespaceToolMap = new Map(), onReasoningToolCalls = null } = {},
) {
  const responseId = randomId('resp', 10);
  const createdAt = Math.floor(Date.now() / 1000);
  let nextOutputIndex = 0;
  const outputItems = [];
  let reasoningItem = null;
  let messageItem = null;
  let pendingTurnReasoning = '';
  const toolCalls = new Map();
  let lastUsage = null;
  let lastFinishReason = null;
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
      ...(item.text.length > 0 ? { encrypted_content: item.text } : {}),
      summary: [{ type: 'summary_text', text: item.text }],
    };
    if (item.text.length > 0) {
      pendingTurnReasoning = pendingTurnReasoning ? `${pendingTurnReasoning}\n${item.text}` : item.text;
    }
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

  function resolveToolMeta(tc) {
    const nsMeta = namespaceToolMap.get(tc.name) || null;
    const isCustom = customToolNames.has(tc.name) || Boolean(nsMeta?.isCustom);
    const resolvedName = nsMeta ? nsMeta.name : tc.name;
    const resolvedNamespace = nsMeta ? nsMeta.namespace : null;
    return { isCustom, resolvedName, resolvedNamespace };
  }

  function flushToolCallStart(tc, force = false) {
    if (tc.added || !tc.name) return;
    if (!tc.hasId && !force) return;
    tc.added = true;
    const { isCustom, resolvedName, resolvedNamespace } = resolveToolMeta(tc);
    tc.isCustom = isCustom;
    tc.resolvedName = resolvedName;
    tc.resolvedNamespace = resolvedNamespace;

    if (isCustom) {
      tc.itemId = randomId('ctc', 8);
      writeEvent({
        type: 'response.output_item.added',
        output_index: tc.outputIndex,
        item: {
          id: tc.itemId,
          type: 'custom_tool_call',
          status: 'in_progress',
          call_id: tc.callId,
          name: resolvedName,
          input: '',
        },
      });
      tc.pendingArgs.length = 0;
      return;
    }

    writeEvent({
      type: 'response.output_item.added',
      output_index: tc.outputIndex,
      item: {
        id: tc.itemId,
        type: 'function_call',
        status: 'in_progress',
        call_id: tc.callId,
        name: resolvedName,
        ...(resolvedNamespace ? { namespace: resolvedNamespace } : {}),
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
    if (toolCalls.size === 0) return;
    const ordered = [...toolCalls.values()].sort((a, b) => a.outputIndex - b.outputIndex);
    for (const tc of ordered) {
      if (!tc.name) tc.name = 'unknown_tool';
      flushToolCallStart(tc, true);
      if (tc.isCustom) {
        const finalInput = unwrapCustomToolInput(tc.arguments);
        if (finalInput.length > 0) {
          writeEvent({
            type: 'response.custom_tool_call_input.delta',
            item_id: tc.itemId,
            output_index: tc.outputIndex,
            delta: finalInput,
          });
        }
        writeEvent({
          type: 'response.custom_tool_call_input.done',
          item_id: tc.itemId,
          output_index: tc.outputIndex,
          input: finalInput,
        });
        const doneItem = {
          id: tc.itemId,
          type: 'custom_tool_call',
          status: 'completed',
          call_id: tc.callId,
          name: tc.resolvedName || tc.name,
          input: finalInput,
        };
        writeEvent({ type: 'response.output_item.done', output_index: tc.outputIndex, item: doneItem });
        outputItems.push(doneItem);
        continue;
      }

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
        name: tc.resolvedName || tc.name,
        ...(tc.resolvedNamespace ? { namespace: tc.resolvedNamespace } : {}),
        arguments: finalArgs,
      };
      writeEvent({ type: 'response.output_item.done', output_index: tc.outputIndex, item: doneItem });
      outputItems.push(doneItem);
    }
    if (ordered.length > 0 && pendingTurnReasoning.length > 0 && typeof onReasoningToolCalls === 'function') {
      onReasoningToolCalls(
        ordered.map((tc) => tc.callId),
        pendingTurnReasoning,
      );
      pendingTurnReasoning = '';
    }
    toolCalls.clear();
  }

  return {
    start() {
      ensureStarted();
    },

    getLastFinishReason() {
      return lastFinishReason;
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
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
        lastFinishReason = choice.finish_reason;
      }
      const delta = choice.delta || {};

      const reasoningDelta =
        typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string' && delta.reasoning.length > 0
            ? delta.reasoning
            : '';

      if (reasoningDelta.length > 0) {
        if (!reasoningItem) {
          closeMessage();
          closeToolCalls();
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
        closeToolCalls();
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
              hasId: Boolean(tcDelta.id),
              name: tcDelta.function?.name || '',
              arguments: '',
              pendingArgs: [],
              added: false,
              isCustom: false,
              resolvedName: null,
              resolvedNamespace: null,
            };
            toolCalls.set(idx, tc);
          } else if (!tc.added) {
            if (tcDelta.id) {
              tc.callId = tcDelta.id;
              tc.hasId = true;
            }
            if (tcDelta.function?.name && tcDelta.function.name !== tc.name) {
              tc.name += tcDelta.function.name;
            }
          }

          flushToolCallStart(tc, false);

          if (typeof tcDelta.function?.arguments === 'string' && tcDelta.function.arguments.length > 0) {
            tc.arguments += tcDelta.function.arguments;
            if (!tc.isCustom) {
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
      }
    },

    handleNonStreamingResponse(jsonBody) {
      ensureStarted();
      if (jsonBody.usage) lastUsage = jsonBody.usage;
      const choice = jsonBody.choices?.[0] || {};
      const msg = choice.message || {};
      const reasoningText =
        typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string' && msg.reasoning.length > 0
            ? msg.reasoning
            : '';
      if (reasoningText.length > 0) {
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
      if (choice.finish_reason === 'length') {
        this.incomplete('max_output_tokens');
      } else {
        this.complete();
      }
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

    incomplete(reason = 'max_output_tokens') {
      if (finished) return;
      finished = true;
      ensureStarted();
      closeReasoning();
      closeMessage();
      closeToolCalls();
      writeEvent({
        type: 'response.incomplete',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'incomplete',
          incomplete_details: { reason },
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

async function isNonTransient503(res) {
  try {
    const text = await res.clone().text();
    if (!text) return false;
    const parsed = JSON.parse(text);
    const code = parsed?.error?.code ?? parsed?.code;
    return code === 'model_not_loaded';
  } catch {
    return false;
  }
}

/**
 * Fetch upstream with bounded 429 / 503 / 529 Retry-After handling.
 * Fails fast on non-transient 503 responses (e.g. error.code === "model_not_loaded").
 */
async function fetchWithRetry(url, init, retryCfg, signal) {
  const maxAttempts = retryCfg.retry_max_attempts ?? 4;
  const maxWaitMs = retryCfg.retry_max_wait_ms ?? 60_000;
  let totalWaitedMs = 0;

  for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
    const res = await fetch(url, { ...init, signal });
    if (res.status !== 429 && res.status !== 503 && res.status !== 529) {
      return res;
    }

    if (res.status === 503 && (await isNonTransient503(res))) {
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
  const reasoningByCallId = new Map();
  const MAX_REASONING_CACHE = 1024;

  function rememberReasoningForCalls(callIds, reasoningText) {
    if (!reasoningText || !Array.isArray(callIds) || callIds.length === 0) return;
    for (const callId of callIds) {
      if (typeof callId !== 'string' || !callId) continue;
      if (reasoningByCallId.has(callId)) {
        reasoningByCallId.delete(callId);
      }
      reasoningByCallId.set(callId, reasoningText);
      while (reasoningByCallId.size > MAX_REASONING_CACHE) {
        const oldestKey = reasoningByCallId.keys().next().value;
        reasoningByCallId.delete(oldestKey);
      }
    }
  }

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
      let decodedRouteId;
      try {
        decodedRouteId = decodeURIComponent(routeMatch[1]);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Malformed route identifier', type: 'invalid_request_error' } }));
        return;
      }
      routeCfg = routes.get(decodedRouteId) || defaultConfig;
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

    if (
      routeCfg.wire_mode !== 'responses' &&
      reqBody &&
      typeof reqBody.previous_response_id === 'string' &&
      reqBody.previous_response_id.trim()
    ) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'previous_response_id is not supported in chat_bridge mode',
            type: 'invalid_request_error',
          },
        }),
      );
      return;
    }

    const ac = new AbortController();
    let activeReader = null;
    let activeEmitter = null;
    res.on('close', () => {
      if (!res.writableEnded) {
        ac.abort();
        if (activeReader) {
          activeReader.cancel().catch(() => {});
        }
      }
    });

    try {
      if (!routeCfg.base_url || typeof routeCfg.base_url !== 'string' || !routeCfg.base_url.trim()) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: MISSING_BASE_URL_ERROR,
              type: 'configuration_error',
            },
          }),
        );
        return;
      }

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
        activeReader = reader;
        try {
          while (!ac.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!res.writableEnded) res.write(value);
          }
        } finally {
          activeReader = null;
          if (ac.signal.aborted) {
            await reader.cancel().catch(() => {});
          }
        }
        if (!res.writableEnded) res.end();
        return;
      }

      // chat_bridge mode: /v1/responses -> <base_url>/chat/completions
      const toolMeta = translateToolList(reqBody.tools);
      const chatBody = responsesToChatCompletionsBody(reqBody, routeCfg.model, { reasoningByCallId });
      if (process.env.RELAY_BRIDGE_DEBUG === '1') {
        const reasoningLens = chatBody.messages
          .filter((m) => m.role === 'assistant' && typeof m.reasoning_content === 'string')
          .map((m) => m.reasoning_content.length);
        logger(
          `chat_bridge req model=${chatBody.model} messages=${chatBody.messages.length} assistant_reasoning=${reasoningLens.length} reasoning_chars=[${reasoningLens.join(',')}]`,
        );
      }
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

      const emitter = createResponsesEmitter(writeEvent, chatBody.model || routeCfg.model || 'unknown', {
        customToolNames: toolMeta.customToolNames,
        namespaceToolMap: toolMeta.namespaceToolMap,
        onReasoningToolCalls: rememberReasoningForCalls,
      });
      activeEmitter = emitter;
      const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();

      if (contentType.includes('application/json')) {
        const rawText = await upstreamRes.text();
        if (!rawText.trim()) {
          emitter.fail('Upstream returned empty JSON body', 'empty_response');
          res.end();
          return;
        }
        let json;
        try {
          json = JSON.parse(rawText);
        } catch (parseErr) {
          emitter.fail(`Upstream returned invalid JSON: ${parseErr.message}`, 'invalid_json');
          res.end();
          return;
        }
        if (json?.error) {
          emitter.fail(json.error.message || JSON.stringify(json.error));
        } else {
          emitter.handleNonStreamingResponse(json);
        }
        res.end();
        return;
      }

      if (!upstreamRes.body) {
        emitter.fail('Upstream returned empty response stream', 'empty_response');
        res.end();
        return;
      }

      emitter.start();
      const decoder = new StringDecoder('utf8');
      let buffer = '';
      let sawError = false;
      let sawDone = false;
      const reader = upstreamRes.body.getReader();
      activeReader = reader;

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
        if (payload === '[DONE]') {
          sawDone = true;
          return true;
        }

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
      try {
        while (!doneSignal && !ac.signal.aborted) {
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
      } finally {
        activeReader = null;
        if (ac.signal.aborted || doneSignal) {
          await reader.cancel().catch(() => {});
        }
      }

      if (ac.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }

      if (!doneSignal && buffer.trim()) {
        processLineBlock(buffer);
      }

      if (!sawError) {
        const finishReason = emitter.getLastFinishReason();
        if (!sawDone && !finishReason) {
          emitter.fail('Upstream SSE stream closed prematurely without [DONE] or finish_reason', 'stream_truncated');
        } else if (finishReason === 'length') {
          emitter.incomplete('max_output_tokens');
        } else {
          emitter.complete();
        }
      }
      if (!res.writableEnded) res.end();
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
        if (activeEmitter) {
          activeEmitter.fail(err?.message || 'Stream error', 'stream_error');
        } else {
          const failPayload = {
            type: 'response.failed',
            response: {
              id: randomId('resp', 10),
              object: 'response',
              created_at: Math.floor(Date.now() / 1000),
              model: routeCfg?.model || 'unknown',
              status: 'failed',
              output: [],
              error: { message: err?.message || 'Stream error', code: 'stream_error' },
            },
          };
          res.write(`event: response.failed\ndata: ${JSON.stringify(failPayload)}\n\n`);
        }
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
    unbindThread(threadId) {
      if (threadId) threadRoutes.delete(threadId);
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
