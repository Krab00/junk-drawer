#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createBridgeServer,
  parseRetryAfterMs,
  responsesToChatCompletionsBody,
} from '../skills/relay/bin/lib/bridge.mjs';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_WIRE_MODE,
  redactConfig,
  resolveConfig,
  resolvePaths,
} from '../skills/relay/bin/lib/config.mjs';

const tempDirs = [];
function makeTmpDir(prefix = 'relay-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('config.mjs', () => {
  it('applies defaults and resolves XDG paths cleanly', () => {
    const tmp = makeTmpDir();
    const env = {
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, 'xdg-cfg'),
      XDG_STATE_HOME: path.join(tmp, 'xdg-state'),
    };
    const cfg = resolveConfig({}, env);
    assert.equal(cfg.base_url, DEFAULT_BASE_URL);
    assert.equal(cfg.api_key, '');
    assert.equal(cfg.model, '');
    assert.equal(cfg.max_concurrent, DEFAULT_MAX_CONCURRENT);
    assert.equal(cfg.wire_mode, DEFAULT_WIRE_MODE);
    assert.equal(cfg.paths.configFile, path.join(tmp, 'xdg-cfg', 'relay', 'config.json'));
    assert.equal(cfg.paths.stateDir, path.join(tmp, 'xdg-state', 'relay'));
    assert.equal(cfg.paths.socketPath, path.join(tmp, 'xdg-state', 'relay', 'relayd.sock'));
  });

  it('derives stateDir from RELAY_SOCK when RELAY_STATE_DIR is unset', () => {
    const tmp = makeTmpDir();
    const sock = path.join(tmp, 'custom', 'r.sock');
    const paths = resolvePaths({}, { HOME: tmp, RELAY_SOCK: sock });
    assert.equal(paths.socketPath, sock);
    assert.equal(paths.stateDir, path.join(tmp, 'custom'));
    assert.equal(paths.codexHome, path.join(tmp, 'custom', 'codex-home'));
  });

  it('enforces exact precedence across options, env, and config.json', () => {
    const tmp = makeTmpDir();
    const cfgDir = path.join(tmp, 'cfg', 'relay');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        base_url: 'http://127.0.0.1:9001/v1/',
        api_key: 'cfg-key',
        model: 'cfg-model',
        max_concurrent: 3,
        wire_mode: 'responses',
      }),
    );

    const baseEnv = { HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, 'cfg') };
    const fromFile = resolveConfig({}, baseEnv);
    assert.equal(fromFile.base_url, 'http://127.0.0.1:9001/v1');
    assert.equal(fromFile.api_key, 'cfg-key');
    assert.equal(fromFile.model, 'cfg-model');
    assert.equal(fromFile.max_concurrent, 3);
    assert.equal(fromFile.wire_mode, 'responses');

    // ASV_* vs RELAY_* precedence: RELAY_BASE_URL > ASV_BASE_URL; ASV_API_KEY > RELAY_API_KEY
    const fromEnv = resolveConfig({}, {
      ...baseEnv,
      ASV_BASE_URL: 'http://127.0.0.1:9002/v1',
      RELAY_BASE_URL: 'http://127.0.0.1:9003/v1',
      RELAY_API_KEY: 'relay-key',
      ASV_API_KEY: 'asv-key',
      ASV_MODEL: 'asv-model',
      RELAY_MODEL: 'relay-model',
      RELAY_MAX_CONCURRENT: '12',
      RELAY_WIRE_MODE: 'chat_bridge',
    });
    assert.equal(fromEnv.base_url, 'http://127.0.0.1:9003/v1');
    assert.equal(fromEnv.api_key, 'asv-key');
    assert.equal(fromEnv.model, 'relay-model');
    assert.equal(fromEnv.max_concurrent, 12);
    assert.equal(fromEnv.wire_mode, 'chat_bridge');

    // Explicit options override env & config
    const fromOpt = resolveConfig(
      {
        base_url: 'http://127.0.0.1:9004/v1',
        api_key: 'opt-key',
        model: 'opt-model',
        max_concurrent: 4,
        wire_mode: 'responses',
      },
      {
        ...baseEnv,
        RELAY_BASE_URL: 'http://127.0.0.1:9003/v1',
        ASV_API_KEY: 'asv-key',
        RELAY_MODEL: 'relay-model',
      },
    );
    assert.equal(fromOpt.base_url, 'http://127.0.0.1:9004/v1');
    assert.equal(fromOpt.api_key, 'opt-key');
    assert.equal(fromOpt.model, 'opt-model');
    assert.equal(fromOpt.max_concurrent, 4);
    assert.equal(fromOpt.wire_mode, 'responses');

    const redacted = redactConfig(fromOpt);
    assert.equal(redacted.api_key_configured, true);
    assert.equal('api_key' in redacted, false);
  });

  it('clamps max_concurrent to 1..64 and rejects invalid inputs', () => {
    const tmp = makeTmpDir();
    const env = { HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, 'cfg') };
    assert.equal(resolveConfig({ max_concurrent: 0 }, env).max_concurrent, 1);
    assert.equal(resolveConfig({ max_concurrent: 99 }, env).max_concurrent, 64);
    assert.throws(() => resolveConfig({ max_concurrent: 'not-a-num' }, env), /Invalid max_concurrent/);
    assert.throws(() => resolveConfig({ wire_mode: 'grpc' }, env), /Invalid wire_mode/);
    assert.throws(() => resolveConfig({ base_url: 'ftp://bad.invalid' }, env), /Unsupported base_url/);
  });

  it('resolves mcp_idle_ttl_ms and mcp_direct_tool_limit from options, env, and defaults', () => {
    const tmp = makeTmpDir();
    const env = { HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, 'cfg') };
    const defCfg = resolveConfig({}, env);
    assert.equal(defCfg.mcp_idle_ttl_ms, 600_000);
    assert.equal(defCfg.mcp_direct_tool_limit, 16);

    const envCfg = resolveConfig({}, { ...env, RELAY_MCP_IDLE_TTL_S: '12', RELAY_MCP_DIRECT_TOOL_LIMIT: '4' });
    assert.equal(envCfg.mcp_idle_ttl_ms, 12_000);
    assert.equal(envCfg.mcp_direct_tool_limit, 4);

    const optCfg = resolveConfig({ mcp_idle_ttl_ms: 250, mcp_direct_tool_limit: 8 }, { ...env, RELAY_MCP_IDLE_TTL_S: '12' });
    assert.equal(optCfg.mcp_idle_ttl_ms, 250);
    assert.equal(optCfg.mcp_direct_tool_limit, 8);
  });
});

describe('bridge.mjs', () => {
  it('parses Retry-After seconds and HTTP-date headers', () => {
    const now = Date.UTC(2026, 11, 18, 0, 0, 0);
    assert.equal(parseRetryAfterMs('2', now), 2000);
    assert.equal(parseRetryAfterMs('0.25', now), 250);
    assert.equal(parseRetryAfterMs('Fri, 18 Dec 2026 00:00:05 GMT', now), 5000);
    assert.equal(parseRetryAfterMs('Fri, 18 Dec 2026 00:00:00 GMT', now), 0);
    assert.equal(parseRetryAfterMs('not-a-date', now), null);
    assert.equal(parseRetryAfterMs(null, now), null);
  });

  it('translates Responses API requests to Chat Completions format', () => {
    const translated = responsesToChatCompletionsBody(
      {
        model: 'gpt-test',
        instructions: 'System directive',
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Dev rule' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run check' }] },
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'skip me' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Calling tools' }] },
          { type: 'function_call', call_id: 'c1', name: 'tool_a', arguments: '{"x":1}' },
          { type: 'function_call', call_id: 'c2', name: 'tool_b', arguments: '{"y":2}' },
          { type: 'function_call_output', call_id: 'c1', output: 'res1' },
          { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_text', text: 'res2' }] },
        ],
        tools: [
          { type: 'function', name: 'tool_a', description: 'Tool A', parameters: { type: 'object' } },
          { type: 'namespace', name: 'ns', tools: [] },
          { type: 'web_search' },
        ],
        max_output_tokens: 512,
        temperature: 0.2,
        reasoning: { effort: 'medium' },
      },
      'fallback',
    );

    assert.equal(translated.model, 'gpt-test');
    assert.equal(translated.stream, true);
    assert.equal(translated.max_tokens, 512);
    assert.equal(translated.temperature, 0.2);
    assert.equal(translated.reasoning_effort, 'medium');
    assert.equal(translated.tools.length, 1);
    assert.equal(translated.tools[0].function.name, 'tool_a');

    assert.deepEqual(translated.messages, [
      { role: 'system', content: 'System directive' },
      { role: 'system', content: 'Dev rule' },
      { role: 'user', content: 'Run check' },
      {
        role: 'assistant',
        content: 'Calling tools',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'tool_a', arguments: '{"x":1}' } },
          { id: 'c2', type: 'function', function: { name: 'tool_b', arguments: '{"y":2}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'res1' },
      { role: 'tool', tool_call_id: 'c2', content: 'res2' },
    ]);
  });

  it('streams Chat Completions SSE chunks into Responses API SSE events and enforces ephemeral bearer auth', async () => {
    let seenAuth = null;
    const upstream = http.createServer((req, res) => {
      seenAuth = req.headers.authorization;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunks = [
          { choices: [{ delta: { reasoning_content: 'Plan ' } }] },
          { choices: [{ delta: { reasoning: 'more' } }] },
          { choices: [{ delta: { content: 'Hello ' } }] },
          { choices: [{ delta: { content: 'world' } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_99', type: 'function', function: { name: 'ask_boss', arguments: '{"quest' } },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: 'ion":"ok?"}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
          { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
        ];
        // Split across irregular TCP chunks to test SSE buffering
        const payload = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
        const mid = Math.floor(payload.length / 2);
        res.write(payload.slice(0, mid));
        setTimeout(() => {
          res.write(payload.slice(mid));
          res.end();
        }, 10);
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const bridge = await createBridgeServer({
      defaultConfig: {
        base_url: `http://127.0.0.1:${upstreamPort}/v1`,
        api_key: 'upstream-secret',
        model: 'm1',
        wire_mode: 'chat_bridge',
        retry_max_attempts: 2,
        retry_max_wait_ms: 5000,
      },
    });

    try {
      const unauth = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'hi' }),
      });
      assert.equal(unauth.status, 401);

      const res = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ model: 'm1', input: 'hi' }),
      });
      assert.equal(res.status, 200);
      assert.equal(seenAuth, 'Bearer upstream-secret');

      const rawSse = await res.text();
      const events = rawSse
        .split('\n\n')
        .filter((b) => b.trim())
        .map((block) => {
          const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
          return JSON.parse(dataLine.slice(5).trim());
        });

      const types = events.map((e) => e.type);
      assert.equal(types[0], 'response.created');
      assert.equal(types[1], 'response.in_progress');
      assert.ok(types.includes('response.reasoning_summary_text.delta'));
      assert.ok(types.includes('response.output_text.delta'));
      assert.ok(types.includes('response.function_call_arguments.delta'));
      const completed = events.find((e) => e.type === 'response.completed');
      assert.ok(completed);
      assert.equal(completed.response.usage.input_tokens, 11);
      assert.equal(completed.response.usage.output_tokens, 7);
      assert.equal(completed.response.output.length, 3);
      assert.equal(completed.response.output[0].type, 'reasoning');
      assert.equal(completed.response.output[1].content[0].text, 'Hello world');
      assert.equal(completed.response.output[2].name, 'ask_boss');
      assert.equal(completed.response.output[2].arguments, '{"question":"ok?"}');
    } finally {
      await bridge.close();
      upstream.closeAllConnections();
      await new Promise((r) => upstream.close(r));
    }
  });

  it('retries 429 and 529 honoring Retry-After and supports responses pass-through mode', async () => {
    let attempts = 0;
    let sawPath = null;
    const upstream = http.createServer((req, res) => {
      sawPath = req.url;
      req.resume();
      req.on('end', () => {
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(429, { 'retry-after': '0.02', 'content-type': 'application/json' });
          res.end('{"error":"rate_limited"}');
          return;
        }
        if (attempts === 2) {
          res.writeHead(529, { 'retry-after': '0.02', 'content-type': 'application/json' });
          res.end('{"error":"overloaded"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Recovered OK' } }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }),
        );
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const bridge = await createBridgeServer({
      defaultConfig: {
        base_url: `http://127.0.0.1:${upstreamPort}/v1`,
        api_key: '',
        model: 'm1',
        wire_mode: 'chat_bridge',
        retry_max_attempts: 4,
        retry_max_wait_ms: 5000,
      },
    });

    try {
      const res = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ model: 'm1', input: 'hi' }),
      });
      assert.equal(res.status, 200);
      assert.equal(attempts, 3);
      assert.equal(sawPath, '/v1/chat/completions');
      const body = await res.text();
      assert.match(body, /Recovered OK/);

      // Pass-through responses route
      const passRouteUrl = bridge.registerRoute('direct_r1', {
        base_url: `http://127.0.0.1:${upstreamPort}/v1`,
        api_key: 'pass-tok',
        model: 'm1',
        wire_mode: 'responses',
        retry_max_attempts: 1,
        retry_max_wait_ms: 1000,
      });
      const passRes = await fetch(`${passRouteUrl}/responses`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ model: 'm1', input: 'hi' }),
      });
      assert.equal(passRes.status, 200);
      assert.equal(sawPath, '/v1/responses');
    } finally {
      await bridge.close();
      upstream.closeAllConnections();
      await new Promise((r) => upstream.close(r));
    }
  });
});
