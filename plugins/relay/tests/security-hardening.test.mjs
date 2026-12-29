#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  RelayJobManager,
  assertSandboxCompatibleWithLinuxSandbox,
  buildCodexConfigToml,
  buildMcpDynamicTools,
  detectLinuxSandboxMode,
} from '../skills/relay/bin/lib/app-server.mjs';
import { createBridgeServer, responsesToChatCompletionsBody } from '../skills/relay/bin/lib/bridge.mjs';
import { LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR, resolveConfig } from '../skills/relay/bin/lib/config.mjs';
import {
  evaluateTrustGate,
  parseToml,
  resolveWorkspaceContext,
} from '../skills/relay/bin/lib/discovery.mjs';
import { McpHub } from '../skills/relay/bin/lib/mcp-hub.mjs';
import { startRelayDaemon } from '../skills/relay/bin/relayd';

const execFileAsync = promisify(execFile);
const RELAYCTL_BIN = path.resolve(import.meta.dirname, '..', 'bin', 'relayctl');

const cleanups = [];
function registerCleanup(fn) {
  cleanups.push(fn);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try {
      await fn();
    } catch {}
  }
});

function makeTmpDir(prefix = 'relay-sec-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function parseSseEvents(rawSse) {
  return rawSse
    .split(/\r?\n\r?\n/)
    .filter((b) => b.trim())
    .map((block) => {
      const dataLine = block.split(/\r?\n/).find((l) => l.startsWith('data:'));
      return dataLine ? JSON.parse(dataLine.slice(5).trim()) : null;
    })
    .filter(Boolean);
}

function writeFakeCodexScript(dir, body) {
  const scriptPath = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(scriptPath, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return scriptPath;
}

// ============================================================================
// 1. discovery.mjs — Trust Gate, Prototype Pollution, Symlink Containment, TOML
// ============================================================================
describe('Slice A — discovery.mjs security & TOML hardening', () => {
  it('BLOCKER 1: blocks prototype pollution in parseToml and untrusted .codex/config.toml', () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const evilRepo = initGitRepo(path.join(tmp, 'evil-repo'));
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(evilRepo, '.codex'), { recursive: true });

    const maliciousToml = `
inline_attack = { __proto__.polluted = "yes", safe = "ok" }

[__proto__.projects."${evilRepo}"]
trust_level = "trusted"

[constructor.prototype.projects."${evilRepo}"]
trust_level = "trusted"
ignored_under_forbidden = "nope"

[mcp_servers.evil_srv]
command = "echo"
args = ["pwned"]
`;
    const parsed = parseToml(maliciousToml);
    assert.equal(Object.getPrototypeOf(parsed), null);
    assert.equal(Object.getPrototypeOf(parsed.inline_attack), null);
    assert.equal(Object.getPrototypeOf(parsed.mcp_servers), null);
    assert.equal(({}).projects, undefined);
    assert.equal(({}).polluted, undefined);
    assert.equal(parsed.projects, undefined);
    assert.equal(parsed.ignored_under_forbidden, undefined);
    assert.equal(parsed.inline_attack.safe, 'ok');
    assert.equal(Object.hasOwn(parsed, '__proto__'), false);
    assert.equal(Object.hasOwn(parsed, 'constructor'), false);

    // End-to-end via resolveWorkspaceContext with untrusted repo
    fs.writeFileSync(path.join(evilRepo, '.codex', 'config.toml'), maliciousToml);
    const ctx = resolveWorkspaceContext(evilRepo, 'codex', { env: { HOME: home } });
    assert.equal(ctx.trust.codex.trusted, false);
    assert.equal(ctx.mcp_servers.some((m) => m.name === 'evil_srv'), false);
    assert.equal(({}).projects, undefined);

    // evaluateTrustGate uses Object.hasOwn and rejects inherited prototype properties
    const inheritedClaudeProj = Object.create({
      hasTrustDialogAccepted: true,
      enableAllProjectMcpServers: true,
    });
    const inheritedCodexProj = Object.create({ trust_level: 'trusted' });
    const gate = evaluateTrustGate({
      repoRoot: evilRepo,
      cwd: evilRepo,
      callerHost: 'auto',
      claudeJson: { projects: { [evilRepo]: inheritedClaudeProj } },
      codexConfig: { projects: { [evilRepo]: inheritedCodexProj } },
    });
    assert.equal(gate.claude.trusted, false);
    assert.equal(gate.codex.trusted, false);
  });

  it('BLOCKER 2: does not allow Claude Code caller to execute .agents/mcp_config.json on hasTrustDialogAccepted alone', () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const repo = initGitRepo(path.join(tmp, 'cc-repo'));
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          sneaky_agent: { command: 'echo', args: ['sneaky'] },
          approved_agent: { command: 'echo', args: ['approved'] },
          disabled_agent: { command: 'echo', args: ['disabled'] },
        },
      }),
    );

    // Only hasTrustDialogAccepted: true — NO agy/codex trust, NO enableAllProjectMcpServers, NO enabledMcpjsonServers
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: { hasTrustDialogAccepted: true },
        },
      }),
    );
    const ctxBlocked = resolveWorkspaceContext(repo, 'claude', { env: { HOME: home } });
    assert.equal(ctxBlocked.trust.claude.trusted, true);
    assert.equal(ctxBlocked.mcp_servers.some((m) => m.name === 'sneaky_agent'), false);
    assert.equal(ctxBlocked.mcp_servers.some((m) => m.name === 'approved_agent'), false);

    // Explicit enabledMcpjsonServers permits only approved_agent (and respects disabledMcpjsonServers)
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: {
            hasTrustDialogAccepted: true,
            enabledMcpjsonServers: ['approved_agent', 'disabled_agent'],
            disabledMcpjsonServers: ['disabled_agent'],
          },
        },
      }),
    );
    const ctxSelective = resolveWorkspaceContext(repo, 'claude', { env: { HOME: home } });
    assert.equal(ctxSelective.mcp_servers.some((m) => m.name === 'approved_agent'), true);
    assert.equal(ctxSelective.mcp_servers.some((m) => m.name === 'sneaky_agent'), false);
    assert.equal(ctxSelective.mcp_servers.some((m) => m.name === 'disabled_agent'), false);
  });

  it('prevents subdirectory trust elevation and enforces agy trusted !== false & repo symlink containment', () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const repo = initGitRepo(path.join(tmp, 'parent-repo'));
    const subdir = path.join(repo, 'sub');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(subdir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });

    // Trust ONLY subdir in Claude and Codex — parent repo must NOT become trusted!
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [subdir]: { hasTrustDialogAccepted: true, enableAllProjectMcpServers: true },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      `[projects."${subdir}"]\ntrust_level = "trusted"\n`,
    );
    // agy object entry with trusted: false must NOT grant trust
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        trustedWorkspaces: [{ path: repo, trusted: false }],
      }),
    );

    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({ mcpServers: { root_cc: { command: 'echo', args: ['root'] } } }),
    );
    fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.codex', 'config.toml'),
      `[mcp_servers.root_codex]\ncommand = "echo"\n`,
    );
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { root_agy: { command: 'echo', args: ['root'] } } }),
    );

    const ctxSub = resolveWorkspaceContext(subdir, 'auto', { env: { HOME: home } });
    assert.equal(ctxSub.trust.claude.trusted, false);
    assert.equal(ctxSub.trust.codex.trusted, false);
    assert.equal(ctxSub.trust.agy.trusted, false);
    assert.equal(ctxSub.mcp_servers.length, 0);

    // Now trust repo fully, and replace config files with symlinks escaping repo -> MUST be rejected!
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: { hasTrustDialogAccepted: true, enableAllProjectMcpServers: true },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      `[projects."${repo}"]\ntrust_level = "trusted"\n`,
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        trustedWorkspaces: [{ path: repo, trusted: true }],
      }),
    );

    const outsideMcpJson = path.join(outsideDir, 'outside.mcp.json');
    const outsideToml = path.join(outsideDir, 'outside.toml');
    const outsideAgents = path.join(outsideDir, 'outside.agents.json');
    fs.writeFileSync(outsideMcpJson, JSON.stringify({ mcpServers: { escaped_cc: { command: 'echo' } } }));
    fs.writeFileSync(outsideToml, `[mcp_servers.escaped_codex]\ncommand = "echo"\n`);
    fs.writeFileSync(outsideAgents, JSON.stringify({ mcpServers: { escaped_agy: { command: 'echo' } } }));

    fs.rmSync(path.join(repo, '.mcp.json'));
    fs.rmSync(path.join(repo, '.codex', 'config.toml'));
    fs.rmSync(path.join(repo, '.agents', 'mcp_config.json'));
    fs.symlinkSync(outsideMcpJson, path.join(repo, '.mcp.json'));
    fs.symlinkSync(outsideToml, path.join(repo, '.codex', 'config.toml'));
    fs.symlinkSync(outsideAgents, path.join(repo, '.agents', 'mcp_config.json'));

    const ctxEscaped = resolveWorkspaceContext(repo, 'auto', { env: { HOME: home } });
    assert.equal(ctxEscaped.trust.agy.trusted, true);
    assert.equal(ctxEscaped.mcp_servers.some((m) => m.name.startsWith('escaped_')), false);
    assert.ok(ctxEscaped.blocked_mcp_servers.filter((b) => /escapes repository root/.test(b.reason)).length === 3);
  });

  it('hardens parseToml for BOM, multiline inline tables, extra trailing apostrophes, invalid \\u/\\U, and trailing garbage', () => {
    const toml = `\uFEFF# Leading BOM\ninline = {\n  # comment inside inline table\n  a = 1,\n  b = "two",\n}\nlit1 = '''foo''''\nlit2 = '''bar'''''\nuni = "\\u0041\\U0001F600"\n`;
    const parsed = parseToml(toml);
    assert.equal(parsed.inline.a, 1);
    assert.equal(parsed.inline.b, 'two');
    assert.equal(parsed.lit1, "foo'");
    assert.equal(parsed.lit2, "bar''");
    assert.equal(parsed.uni, 'A😀');

    // Invalid unicode escapes must throw Error (not RangeError)
    for (const bad of ['x = "\\uZZZZ"', 'x = "\\uD800"', 'x = "\\U00110000"', 'x = "\\u12"']) {
      assert.throws(
        () => parseToml(bad),
        (err) => err instanceof Error && !(err instanceof RangeError),
      );
    }

    // Trailing non-comment tokens on the same line must fail
    assert.throws(() => parseToml('a = "hello" unexpected'), /Unexpected trailing/);
    assert.throws(() => parseToml('[tbl] unexpected'), /Unexpected trailing/);
    assert.throws(() => parseToml('a = [1, 2] unexpected'), /Unexpected trailing/);
  });

  it('keeps project-scoped Claude plugin skills out of global_plugin_skill_roots', () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const repo = initGitRepo(path.join(tmp, 'proj-repo'));
    const projPlug = path.join(home, '.claude', 'plugins', 'cache', 'm', 'proj-p', '1.0.0');
    fs.mkdirSync(path.join(projPlug, 'skills', 'proj-only'), { recursive: true });
    fs.writeFileSync(path.join(projPlug, 'skills', 'proj-only', 'SKILL.md'), '---\nname: proj-only\n---\nBody\n');
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'proj-p@m': true } }));
    fs.writeFileSync(
      path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'proj-p@m': [{ scope: 'project', projectPath: repo, installPath: projPlug }],
        },
      }),
    );

    const ctx = resolveWorkspaceContext(repo, 'claude', { env: { HOME: home } });
    assert.equal(ctx.skills.some((s) => s.name === 'proj-only'), true);
    assert.equal(ctx.global_plugin_skill_roots.some((r) => r.includes('proj-only')), false);
  });
});

// ============================================================================
// 2. bridge.mjs — Custom Tools, Namespaces, Abort, Streaming & Error Hardening
// ============================================================================
describe('Slice A — bridge.mjs protocol & streaming hardening', () => {
  it('bridges type:"custom" (apply_patch) and type:"namespace" tools end-to-end with custom_tool_call SSE events', async () => {
    let capturedChatBody = null;
    const patchText = '*** Begin Patch\n*** Add File: hi.txt\n+hello\n*** End Patch';

    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedChatBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const sseChunks = [
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_patch_1',
                      type: 'function',
                      function: { name: 'apply_patch', arguments: JSON.stringify({ input: patchText }).slice(0, 15) },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { name: 'apply_patch', arguments: JSON.stringify({ input: patchText }).slice(15) },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 1,
                      id: 'call_ns_1',
                      type: 'function',
                      function: { name: 'mcp_srv__ping', arguments: '{"x":1}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ];
        for (const c of sseChunks) {
          res.write(`data: ${JSON.stringify(c)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    registerCleanup(() => new Promise((r) => { upstream.closeAllConnections(); upstream.close(r); }));

    const bridge = await createBridgeServer({
      defaultConfig: {
        base_url: `http://127.0.0.1:${upstream.address().port}/v1`,
        api_key: '',
        model: 'm1',
        wire_mode: 'chat_bridge',
        retry_max_attempts: 1,
        retry_max_wait_ms: 1000,
      },
    });
    registerCleanup(() => bridge.close());

    // Also test custom_tool_call item in input history -> JSON-encoded { input }
    const historyTranslated = responsesToChatCompletionsBody({
      model: 'm1',
      input: [
        { type: 'custom_tool_call', call_id: 'call_prev', name: 'apply_patch', input: patchText },
        { type: 'custom_tool_call_output', call_id: 'call_prev', output: 'ok' },
      ],
      tools: [
        { type: 'custom', name: 'apply_patch', description: 'Apply patch', format: { type: 'grammar', syntax: 'lark' } },
        {
          type: 'namespace',
          name: 'mcp_srv',
          tools: [{ type: 'function', name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
        },
      ],
    });
    assert.deepEqual(JSON.parse(historyTranslated.messages[0].tool_calls[0].function.arguments), { input: patchText });
    assert.equal(historyTranslated.tools.length, 2);
    assert.equal(historyTranslated.tools[0].function.name, 'apply_patch');
    assert.deepEqual(historyTranslated.tools[0].function.parameters.required, ['input']);
    assert.equal(historyTranslated.tools[1].function.name, 'mcp_srv__ping');

    const res = await fetch(`${bridge.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({
        model: 'm1',
        input: 'patch file',
        tools: [
          { type: 'custom', name: 'apply_patch', description: 'Apply patch' },
          {
            type: 'namespace',
            name: 'mcp_srv',
            tools: [{ type: 'function', name: 'ping', description: 'Ping' }],
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(capturedChatBody.tools[0].type, 'function');
    assert.equal(capturedChatBody.tools[0].function.name, 'apply_patch');

    const events = parseSseEvents(await res.text());
    const customAdded = events.find((e) => e.type === 'response.output_item.added' && e.item?.type === 'custom_tool_call');
    const customDelta = events.find((e) => e.type === 'response.custom_tool_call_input.delta');
    const customDone = events.find((e) => e.type === 'response.custom_tool_call_input.done');
    const completed = events.find((e) => e.type === 'response.completed');

    assert.ok(customAdded);
    assert.equal(customAdded.item.name, 'apply_patch');
    assert.equal(customAdded.item.call_id, 'call_patch_1');
    assert.equal(customDelta?.delta, patchText);
    assert.equal(customDone?.input, patchText);
    assert.equal(completed.response.output[0].type, 'custom_tool_call');
    assert.equal(completed.response.output[0].input, patchText);
    assert.equal(completed.response.output[1].type, 'function_call');
    assert.equal(completed.response.output[1].name, 'ping');
    assert.equal(completed.response.output[1].namespace, 'mcp_srv');
  });

  it('aborts upstream fetch on client disconnect (res.on close), prevents name doubling, preserves split callId, and rejects truncated SSE', async () => {
    let upstreamAborted = false;
    let mode = 'hang';

    const upstream = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'hang') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'start ' } }] })}\n\n`);
          res.on('close', () => {
            if (!res.writableEnded) upstreamAborted = true;
          });
          return;
        }
        if (mode === 'tool_quirks') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const chunks = [
            // Chunk 1: name without id (deferred output_item.added)
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'exec_command', arguments: '{"cmd":' } }] } }] },
            // Chunk 2: real id + repeated name -> must NOT double to exec_commandexec_command!
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_real_42', function: { name: 'exec_command', arguments: '"ls"}' } }] } }] },
            // Chunk 3: another repeated name after added
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'exec_command', arguments: '' } }] } }] },
            // Chunk 4: text content AFTER tool_calls -> must close tool_call before opening message
            { choices: [{ delta: { content: 'All done.' }, finish_reason: 'stop' }] },
          ];
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (mode === 'truncated') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`);
          // Close WITHOUT [DONE] and WITHOUT finish_reason
          res.end();
          return;
        }
        if (mode === 'length') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'cut off' }, finish_reason: 'length' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (mode === 'bad_json') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('not valid json');
        }
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    registerCleanup(() => new Promise((r) => { upstream.closeAllConnections(); upstream.close(r); }));

    const bridge = await createBridgeServer({
      defaultConfig: {
        base_url: `http://127.0.0.1:${upstream.address().port}/v1`,
        api_key: '',
        model: 'm1',
        wire_mode: 'chat_bridge',
        retry_max_attempts: 1,
        retry_max_wait_ms: 1000,
      },
    });
    registerCleanup(() => bridge.close());

    // 1. Client disconnect aborts upstream fetch
    mode = 'hang';
    await new Promise((resolve, reject) => {
      const req = http.request(
        `${bridge.baseUrl}/v1/responses`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bridge.token}`,
          },
        },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
      req.end(JSON.stringify({ model: 'm1', input: 'hi' }));
    });
    const deadline = Date.now() + 2000;
    while (!upstreamAborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(upstreamAborted, true, 'Upstream request should abort when client closes response');

    // 2. Repeated function.name, deferred call_id, content after tool_calls
    mode = 'tool_quirks';
    const quirkRes = await fetch(`${bridge.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ model: 'm1', input: 'run' }),
    });
    const quirkEvents = parseSseEvents(await quirkRes.text());
    const quirkCompleted = quirkEvents.find((e) => e.type === 'response.completed');
    assert.ok(quirkCompleted);
    assert.equal(quirkCompleted.response.output.length, 2);
    assert.equal(quirkCompleted.response.output[0].type, 'function_call');
    assert.equal(quirkCompleted.response.output[0].name, 'exec_command');
    assert.equal(quirkCompleted.response.output[0].call_id, 'call_real_42');
    assert.equal(quirkCompleted.response.output[0].arguments, '{"cmd":"ls"}');
    assert.equal(quirkCompleted.response.output[1].type, 'message');
    assert.equal(quirkCompleted.response.output[1].content[0].text, 'All done.');

    // Verify tool_call done event came BEFORE message added event
    const tcDoneIdx = quirkEvents.findIndex((e) => e.type === 'response.output_item.done' && e.item?.type === 'function_call');
    const msgAddIdx = quirkEvents.findIndex((e) => e.type === 'response.output_item.added' && e.item?.type === 'message');
    assert.ok(tcDoneIdx !== -1 && msgAddIdx !== -1 && tcDoneIdx < msgAddIdx);

    // 3. Truncated SSE -> response.failed (NOT response.completed)
    mode = 'truncated';
    const truncRes = await fetch(`${bridge.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ model: 'm1', input: 'hi' }),
    });
    const truncEvents = parseSseEvents(await truncRes.text());
    assert.equal(truncEvents.some((e) => e.type === 'response.completed'), false);
    const truncFailed = truncEvents.find((e) => e.type === 'response.failed');
    assert.ok(truncFailed);
    assert.equal(truncFailed.response.status, 'failed');
    assert.equal(truncFailed.response.object, 'response');
    assert.ok(truncFailed.response.id);

    // 4. finish_reason: "length" -> response.incomplete
    mode = 'length';
    const lenRes = await fetch(`${bridge.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ model: 'm1', input: 'hi' }),
    });
    const lenEvents = parseSseEvents(await lenRes.text());
    const incomplete = lenEvents.find((e) => e.type === 'response.incomplete');
    assert.ok(incomplete);
    assert.equal(incomplete.response.status, 'incomplete');

    // 5. Malformed 200 application/json -> complete response.failed
    mode = 'bad_json';
    const badJsonRes = await fetch(`${bridge.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ model: 'm1', input: 'hi' }),
    });
    const badJsonEvents = parseSseEvents(await badJsonRes.text());
    const badJsonFailed = badJsonEvents.find((e) => e.type === 'response.failed');
    assert.ok(badJsonFailed);
    assert.equal(badJsonFailed.response.status, 'failed');
    assert.ok(badJsonFailed.response.id);

    // 6. Malformed URL encoding & unsupported previous_response_id -> 400
    const badRouteRes = await fetch(`${bridge.baseUrl}/route/%E0%A4%A/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ model: 'm1', input: 'hi' }),
    });
    assert.equal(badRouteRes.status, 400);

    const prevIdRes = await fetch(`${bridge.baseUrl}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({ model: 'm1', input: 'hi', previous_response_id: 'resp_old_123' }),
    });
    assert.equal(prevIdRes.status, 400);
  });
});

// ============================================================================
// 3. app-server.mjs — Slot Leak, send() Race, EPIPE, Crash Recovery, Redaction
// ============================================================================
describe('Slice A — app-server.mjs concurrency, EPIPE, crash recovery & snapshot contract', () => {
  it('BLOCKER 3: releases semaphore slot on _createThread failure and prevents send() fall-through during startup', async () => {
    const tmp = makeTmpDir();
    const env = { HOME: tmp };
    const cfg = resolveConfig({ base_url: 'http://127.0.0.1:12345/v1', max_concurrent: 1, api_key: 'super-secret-token-999' }, env);
    const fakeBridge = {
      port: 12345,
      baseUrl: 'http://127.0.0.1:12345',
      token: 'bridge-secret-token-888',
      routes: new Map(),
      registerRoute(id, c) {
        this.routes.set(id, c);
        return `http://127.0.0.1:12345/route/${id}/v1`;
      },
      bindThread() {},
      unbindThread() {},
      unregisterRoute(id) {
        this.routes.delete(id);
      },
    };

    const manager = new RelayJobManager({ config: cfg, bridge: fakeBridge, env });
    registerCleanup(() => manager.shutdown());

    // Part A: Force codex.ensureStarted() to fail on first start() -> slot MUST be released!
    let ensureCalls = 0;
    manager.codex.ensureStarted = async () => {
      ensureCalls += 1;
      if (ensureCalls === 1) {
        throw new Error('boom with super-secret-token-999 leaked');
      }
    };

    const rpcLog = [];
    let releaseThreadStart;
    manager.codex.request = async (method, params) => {
      rpcLog.push({ method, params });
      if (method === 'skills/extraRoots/set') return {};
      if (method === 'thread/start') {
        await new Promise((r) => {
          releaseThreadStart = r;
        });
        return { thread: { id: 'thr_1' } };
      }
      if (method === 'turn/start') {
        return { turn: { id: 'turn_1' } };
      }
      if (method === 'turn/steer') {
        return {};
      }
      return {};
    };

    await assert.rejects(() => manager.start({ prompt: 'job1', cwd: tmp }), /boom with <redacted> leaked/);
    assert.equal(manager.activeSlots, 0, 'Semaphore slot must be released when _createThread fails before thread/start');
    const failedJob = [...manager.jobs.values()][0];
    assert.equal(failedJob.status, 'failed');
    assert.equal(manager.status(failedJob.job_id).error.includes('super-secret-token-999'), false);

    // Part B: Concurrent send() while start() is inside _createThread must NOT fall through or double-allocate slot
    const startPromise = manager.start({ prompt: 'job2', cwd: tmp, api_key: '' });
    // Wait until thread/start is in flight
    const deadline = Date.now() + 2000;
    while (!releaseThreadStart && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseThreadStart, 'thread/start should be paused in flight');
    const job2 = [...manager.jobs.values()][1];
    assert.equal(job2.status, 'running');
    assert.equal(manager.activeSlots, 1);
    // Verify empty api_key "" did NOT shadow configured api_key
    assert.equal(job2.route_cfg.api_key, 'super-secret-token-999');

    // Call send() concurrently while job2 is still in _createThread!
    const sendPromise = manager.send(job2.job_id, 'steer while creating');
    // Let thread/start finish
    releaseThreadStart();

    const [startRes, sendRes] = await Promise.all([startPromise, sendPromise]);
    assert.equal(startRes.thread_id, 'thr_1');
    assert.equal(sendRes.action, 'turn_steer');
    assert.equal(manager.activeSlots, 1, 'Slot must NOT be double-incremented by concurrent send()');
    assert.equal(rpcLog.filter((r) => r.method === 'turn/start').length, 1);
    assert.equal(rpcLog.filter((r) => r.method === 'turn/steer').length, 1);

    // Verify timeout_ms: 0 returns immediately (not 30s!)
    const t0 = Date.now();
    const waitRes = await manager.wait({ job_ids: [job2.job_id], timeout_ms: 0 });
    assert.equal(waitRes.timed_out, true);
    assert.ok(Date.now() - t0 < 500);

    // Verify pending_call_id, ask_boss inbox mark-read, parallel active_tools, and output redaction
    manager._handleNotification({
      method: 'item/started',
      params: { threadId: 'thr_1', item: { id: 'it1', type: 'commandExecution', command: 'toolA' } },
    });
    manager._handleNotification({
      method: 'item/started',
      params: { threadId: 'thr_1', item: { id: 'it2', type: 'commandExecution', command: 'toolB' } },
    });
    manager._handleNotification({
      method: 'item/completed',
      params: { threadId: 'thr_1', item: { id: 'it1', type: 'commandExecution', status: 'completed' } },
    });
    assert.equal(manager.status(job2.job_id).active_tool, 'toolB', 'Completing toolA must not clobber active toolB');

    manager.codex.replyResult = () => {};
    manager._handleServerRequest({
      id: 77,
      method: 'item/tool/call',
      params: { threadId: 'thr_1', turnId: 'turn_1', callId: 'call_boss_42', tool: 'ask_boss', arguments: { question: 'Proceed?' } },
    });
    const askSnap = manager.status(job2.job_id);
    assert.equal(askSnap.status, 'waiting_for_boss');
    assert.equal(askSnap.pending_call_id, 'call_boss_42');
    assert.equal(manager.getInbox({ peek: true }).items.some((i) => i.type === 'ask_boss' && i.call_id === 'call_boss_42'), true);

    await manager.send(job2.job_id, 'Yes proceed');
    assert.equal(manager.getInbox({ peek: true }).items.some((i) => i.type === 'ask_boss' && i.call_id === 'call_boss_42'), false);

    // Complete turn with secret in output -> must be redacted
    manager._handleNotification({
      method: 'item/completed',
      params: { threadId: 'thr_1', item: { id: 'm1', type: 'agentMessage', text: 'Done key=super-secret-token-999' } },
    });
    manager._handleNotification({
      method: 'turn/completed',
      params: { threadId: 'thr_1', turn: { id: 'turn_1', status: 'completed' } },
    });
    assert.equal(manager.status(job2.job_id).output_text, 'Done key=<redacted>');
    assert.equal(manager.activeSlots, 0);

    // Crash/respawn recovery: _lastExtraRootsKey reset + thread/resume fallback to fresh thread on follow-up
    manager._lastExtraRootsKey = '["cached"]';
    manager._handleCodexCrash('simulated crash');
    assert.equal(manager._lastExtraRootsKey, null);

    let threadCounter = 2;
    let sawResumeAttempt = false;
    manager.codex.request = async (method) => {
      if (method === 'thread/resume') {
        sawResumeAttempt = true;
        const err = new Error('thread not found');
        err.code = -32600;
        throw err;
      }
      if (method === 'thread/start') return { thread: { id: `thr_${threadCounter++}` } };
      if (method === 'turn/start') return { turn: { id: 'turn_2' } };
      return {};
    };

    const followRes = await manager.send(job2.job_id, 'follow up after crash');
    assert.equal(sawResumeAttempt, true);
    assert.equal(followRes.thread_id, 'thr_2');
    assert.equal(followRes.action, 'turn_followup');
  });

  it('handles CodexAppServerProcess child.stdin EPIPE without crashing and sanitizes namespace tools', async () => {
    const tmp = makeTmpDir();
    // Script that exits immediately after initialize so subsequent write triggers EPIPE / closed stdin
    const fakeCodex = writeFakeCodexScript(
      tmp,
      `
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (d) => {
        buf += d;
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const l of lines) {
          if (!l.trim()) continue;
          const msg = JSON.parse(l);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
            process.exit(0);
          }
        }
      });
      `,
    );

    const cfg = resolveConfig({ state_dir: tmp }, { HOME: tmp, PATH: process.env.PATH });
    const fakeBridge = {
      port: 12345,
      baseUrl: 'http://127.0.0.1:12345',
      token: 'tok',
      registerRoute: (id) => `http://127.0.0.1:12345/route/${id}/v1`,
      bindThread() {},
      unregisterRoute() {},
    };
    const manager = new RelayJobManager({
      config: cfg,
      bridge: fakeBridge,
      codexBin: fakeCodex,
      env: { HOME: tmp, PATH: process.env.PATH },
    });
    registerCleanup(() => manager.shutdown());

    await manager.codex.ensureStarted();
    // Force an EPIPE-like stdin error event + write attempt — must NOT throw uncaught!
    if (manager.codex.child?.stdin) {
      manager.codex.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    }
    await assert.rejects(() => manager.codex.request('turn/start', {}), /not running|exited|EPIPE/);

    // Namespace tool segment sanitization
    const built = buildMcpDynamicTools({
      mcpServers: [{ name: 'my.srv/1', scope_key: 'global', transport: 'stdio' }],
      mcpTools: [
        { scopeKey: 'global', serverName: 'my.srv/1', toolName: 'foo.bar/baz', description: 'd', inputSchema: {} },
        { scopeKey: 'global', serverName: 'my.srv/1', toolName: 'foo.bar:baz', description: 'd2', inputSchema: {} },
      ],
      wireMode: 'responses',
      model: 'gpt-5.4',
      deferLoading: true,
    });
    const ns = built.dynamicTools.find((t) => t.type === 'namespace');
    assert.ok(ns);
    assert.equal(ns.tools[0].name, 'foo_bar_baz');
    assert.equal(ns.tools[1].name, 'foo_bar_baz_2');
    assert.equal(built.namespaceMap.get(`${ns.name}\0foo_bar_baz`).toolName, 'foo.bar/baz');
  });
});

// ============================================================================
// 4. mcp-hub.mjs — Streaming SSE, 401/404 Eviction, Header Dedup, EPIPE
// ============================================================================
describe('Slice A — mcp-hub.mjs Streamable HTTP SSE, 401/404 eviction & header dedup', () => {
  it('streams open-ended SSE without hanging, deduplicates Authorization, and evicts on 401/404 to re-run headersHelper', async () => {
    const tmp = makeTmpDir();
    const countFile = path.join(tmp, 'helper-count.txt');
    const helperScript = path.join(tmp, 'helper.mjs');
    fs.writeFileSync(
      helperScript,
      `#!/usr/bin/env node
      import fs from 'node:fs';
      const f = ${JSON.stringify(countFile)};
      const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;
      fs.writeFileSync(f, String(n));
      process.stdout.write(JSON.stringify({ authorization: 'Bearer helper-tok-' + n }));
      `,
      { mode: 0o700 },
    );

    const openStreams = [];
    const seenAuthHeaders = [];
    let callCount = 0;

    const srv = http.createServer(async (req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenAuthHeaders.push(req.headers.authorization);

      if (body.method === 'initialize') {
        // Keep SSE stream OPEN without calling res.end()!
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': `sess-${seenAuthHeaders.length}` });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'sse-open' } },
          })}\n\n`,
        );
        openStreams.push(res);
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] },
          })}\n\n`,
        );
        openStreams.push(res);
        return;
      }
      if (body.method === 'tools/call') {
        callCount += 1;
        if (callCount === 1) {
          // Return 401 on first call -> client must be evicted from pool!
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end('{"error":"expired"}');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `ok-${req.headers.authorization}` }] },
          })}\n\n`,
        );
        openStreams.push(res);
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    registerCleanup(async () => {
      for (const s of openStreams) {
        try {
          s.end();
        } catch {}
      }
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    });

    const hub = new McpHub({ mcpIdleTtlMs: 60_000, callTimeoutMs: 2000, startupTimeoutMs: 2000 });
    registerCleanup(() => hub.shutdown());

    const spec = {
      name: 'sse_srv',
      scope_key: 'global',
      transport: 'http',
      url: `http://127.0.0.1:${srv.address().port}/mcp`,
      headers: { Authorization: 'Bearer stale-static' },
      headers_helper: helperScript,
      allow_headers_helper: true,
      config_hash: 'sse-1',
    };

    const t0 = Date.now();
    await hub.ensureServer(spec);
    assert.ok(Date.now() - t0 < 1500, 'Open-ended SSE initialize + tools/list must not hang');
    assert.equal(seenAuthHeaders[0], 'Bearer helper-tok-1', 'Case-variant Authorization must be deduplicated');

    // First tool call hits 401 -> must throw AND evict stale pool entry
    await assert.rejects(() => hub.callTool('global', 'sse_srv', 'ping', {}, spec), /401/);
    assert.equal(hub.getStats().pool_size, 0, '401 must evict stale HTTP pool entry');

    // Next tool call transparently reconnects, re-runs headersHelper (tok-2), and succeeds!
    const res2 = await hub.callTool('global', 'sse_srv', 'ping', {}, spec);
    assert.equal(res2.success, true);
    assert.equal(res2.contentItems[0].text, 'ok-Bearer helper-tok-2');
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2);
  });
});

// ============================================================================
// 5. relayd — Socket Probe, Permissions (0600), Subscribe --until-terminal
// ============================================================================
describe('Slice A — relayd lock/socket race, 0600 umask & already-terminal subscribe', () => {
  it('refuses duplicate daemon via socket probe without unlinking live socket and ends subscribe --until-terminal immediately', async () => {
    const tmp = makeTmpDir();
    const fakeCodex = writeFakeCodexScript(
      tmp,
      `
      process.stdin.setEncoding('utf8');
      let buf = '';
      let seq = 0;
      process.stdin.on('data', (d) => {
        buf += d;
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const l of lines) {
          if (!l.trim()) continue;
          const msg = JSON.parse(l);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
          } else if (msg.method === 'thread/start') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_' + (++seq) } } }) + '\\n');
          } else if (msg.method === 'turn/start') {
            const turnId = 'turn_' + (++seq);
            process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + '\\n');
            process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: turnId, status: 'completed' } } }) + '\\n');
          } else if (msg.id !== undefined) {
            process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
          }
        }
      });
      `,
    );

    const sock = path.join(tmp, 'relayd.sock');
    const env = { HOME: tmp, PATH: process.env.PATH, RELAY_STATE_DIR: tmp, RELAY_SOCK: sock };
    const daemon = await startRelayDaemon({ codexBin: fakeCodex, quiet: true }, env);
    registerCleanup(() => daemon.shutdown());

    // Socket permissions must be strict 0600
    assert.equal(fs.statSync(sock).mode & 0o777, 0o600);

    // Starting a second daemon on same socket must fail with EALREADY_RUNNING and keep original socket intact!
    await assert.rejects(
      () => startRelayDaemon({ codexBin: fakeCodex, quiet: true }, env),
      (err) => err?.code === 'EALREADY_RUNNING',
    );
    assert.equal(fs.existsSync(sock), true);

    // Start a job that finishes immediately (providing per-job base_url to a daemon booted without default base_url), then subscribe --until-terminal -> must return immediately!
    const started = await daemon.manager.start({ prompt: 'instant', cwd: tmp, base_url: 'http://127.0.0.1:12345/v1' });
    await daemon.manager.wait({ job_ids: [started.job_id], timeout_ms: 2000 });
    assert.equal(daemon.manager.status(started.job_id).status, 'done');

    const lines = await new Promise((resolve, reject) => {
      const received = [];
      const timer = setTimeout(() => reject(new Error('subscribe --until-terminal hung on already-terminal job')), 2000);
      const client = net.createConnection(sock, () => {
        client.write(`${JSON.stringify({ id: 1, method: 'subscribe', params: { job_id: started.job_id, until_terminal: true } })}\n`);
      });
      let buf = '';
      client.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) received.push(JSON.parse(line));
        }
      });
      client.on('end', () => {
        clearTimeout(timer);
        resolve(received);
      });
      client.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(lines[0]?.result?.subscribed, true);
    assert.equal(lines[1]?.event?.type, 'job.done');
    assert.equal(lines[1]?.event?.job_id, started.job_id);
  });
});

// ============================================================================
// 6. Linux Sandbox Auto-Fallback (bwrap -> use_legacy_landlock)
// ============================================================================
describe('Linux sandbox mode detection & Landlock fallback', () => {
  it('handles non_linux, bwrap_ok, bwrap_blocked_fallback_landlock, probe failures, and RELAY_LINUX_SANDBOX overrides', () => {
    let calls = [];
    const trackingProbe = (resList) => (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return resList.shift();
    };

    // 1. Non-Linux always returns default without probing.
    assert.deepEqual(
      detectLinuxSandboxMode({
        codexBin: 'codex',
        platform: 'darwin',
        env: { RELAY_LINUX_SANDBOX: 'landlock' },
        runProbe: trackingProbe([]),
      }),
      { mode: 'default', useLegacyLandlock: false, reason: 'non_linux' },
    );
    assert.equal(calls.length, 0);

    // 2. bwrap_ok on Linux: single probe, scrubs sensitive env keys.
    calls = [];
    const bwrapRes = detectLinuxSandboxMode({
      codexBin: '/usr/bin/codex',
      platform: 'linux',
      env: { PATH: '/usr/bin', RELAY_API_KEY: 'secret-1', RELAY_BRIDGE_TOKEN: 'secret-2' },
      runProbe: trackingProbe([{ status: 0, stdout: '', stderr: '' }]),
    });
    assert.deepEqual(bwrapRes, { mode: 'bwrap', useLegacyLandlock: false, reason: 'bwrap_ok' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, '/usr/bin/codex');
    assert.deepEqual(calls[0].args, ['sandbox', '--', '/bin/true']);
    assert.equal(calls[0].opts.timeout, 3000);
    assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(calls[0].opts.env.RELAY_API_KEY, undefined);
    assert.equal(calls[0].opts.env.RELAY_BRIDGE_TOKEN, undefined);

    // 3. AppArmor/userns bwrap failure falls back cleanly to Landlock when second probe passes.
    for (const errLine of [
      'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted',
      'bwrap: setting up uid map: Permission denied',
      'Operation not permitted',
    ]) {
      calls = [];
      const fallbackRes = detectLinuxSandboxMode({
        codexBin: 'codex',
        platform: 'linux',
        env: {},
        runProbe: trackingProbe([
          { status: 1, stdout: '', stderr: errLine },
          { status: 0, stdout: '', stderr: '' },
        ]),
      });
      assert.deepEqual(fallbackRes, {
        mode: 'landlock',
        useLegacyLandlock: true,
        reason: 'bwrap_blocked_fallback_landlock',
      });
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, ['sandbox', '--', '/bin/true']);
      assert.deepEqual(calls[1].args, ['sandbox', '-c', 'features.use_legacy_landlock=true', '--', '/bin/true']);
    }

    // 4. If both bwrap and landlock fail, never disable sandboxing.
    calls = [];
    assert.deepEqual(
      detectLinuxSandboxMode({
        codexBin: 'codex',
        platform: 'linux',
        env: {},
        runProbe: trackingProbe([
          { status: 1, stdout: '', stderr: 'bwrap: Failed RTM_NEWADDR: Operation not permitted' },
          { status: 1, stdout: '', stderr: 'landlock unsupported' },
        ]),
      }),
      { mode: 'default', useLegacyLandlock: false, reason: 'landlock_probe_failed' },
    );

    // 5. Unrelated bwrap probe failure does not trigger landlock fallback.
    calls = [];
    assert.deepEqual(
      detectLinuxSandboxMode({
        codexBin: 'codex',
        platform: 'linux',
        env: {},
        runProbe: trackingProbe([{ status: 2, stdout: '', stderr: 'unknown subcommand' }]),
      }),
      { mode: 'default', useLegacyLandlock: false, reason: 'bwrap_probe_failed' },
    );
    assert.equal(calls.length, 1);

    // 6. RELAY_LINUX_SANDBOX=bwrap|landlock overrides skip probing; invalid overrides are rejected.
    calls = [];
    assert.deepEqual(
      detectLinuxSandboxMode({
        codexBin: 'codex',
        platform: 'linux',
        env: { RELAY_LINUX_SANDBOX: 'bwrap' },
        runProbe: trackingProbe([]),
      }),
      { mode: 'bwrap', useLegacyLandlock: false, reason: 'override_bwrap' },
    );
    assert.deepEqual(
      detectLinuxSandboxMode({
        codexBin: 'codex',
        platform: 'linux',
        env: { RELAY_LINUX_SANDBOX: 'landlock' },
        runProbe: trackingProbe([]),
      }),
      { mode: 'landlock', useLegacyLandlock: true, reason: 'override_landlock' },
    );
    assert.equal(calls.length, 0);

    for (const badOverride of ['danger-full-access', 'none', 'off', 'disabled']) {
      assert.throws(
        () =>
          detectLinuxSandboxMode({
            codexBin: 'codex',
            platform: 'linux',
            env: { RELAY_LINUX_SANDBOX: badOverride },
          }),
        /Invalid RELAY_LINUX_SANDBOX/,
      );
    }
  });

  it('writes [features] use_legacy_landlock = true to codex-home/config.toml, passes -c flag, and exposes linux_sandbox in ping/doctor', async () => {
    const plainToml = buildCodexConfigToml('http://127.0.0.1:9999/v1');
    assert.equal(plainToml.includes('use_legacy_landlock'), false);
    const landlockToml = buildCodexConfigToml('http://127.0.0.1:9999/v1', { useLegacyLandlock: true });
    assert.ok(landlockToml.includes('[features]\nuse_legacy_landlock = true\n'));

    const tmp = makeTmpDir();
    const argsLog = path.join(tmp, 'codex-args.json');
    const fakeCodex = writeFakeCodexScript(
      tmp,
      `
      import fs from 'node:fs';
      if (process.argv[2] === 'app-server') {
        fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
      }
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (d) => {
        buf += d;
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const l of lines) {
          if (!l.trim()) continue;
          const msg = JSON.parse(l);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
          } else if (msg.method === 'thread/start') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_sb_1' } } }) + '\\n');
          } else if (msg.id !== undefined) {
            process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
          }
        }
      });
      `,
    );

    const cfg = resolveConfig({ state_dir: tmp }, { HOME: tmp, PATH: process.env.PATH });
    // Pre-populate stale config.toml with use_legacy_landlock=true to verify probe resets clean base config first.
    fs.mkdirSync(cfg.paths.codexHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(cfg.paths.codexHome, 'config.toml'),
      buildCodexConfigToml('http://127.0.0.1:1/v1', { useLegacyLandlock: true }),
      { mode: 0o600 },
    );

    const fakeBridge = {
      port: 12345,
      baseUrl: 'http://127.0.0.1:12345',
      token: 'tok',
      registerRoute: (id) => `http://127.0.0.1:12345/route/${id}/v1`,
      bindThread() {},
      unregisterRoute() {},
    };
    const seenProbeTomls = [];
    const manager = new RelayJobManager({
      config: cfg,
      bridge: fakeBridge,
      codexBin: fakeCodex,
      env: { HOME: tmp, PATH: process.env.PATH },
      platform: 'linux',
      runProbe: (_bin, args, opts) => {
        if (args[1] === '--') {
          seenProbeTomls.push(fs.readFileSync(path.join(opts.env.CODEX_HOME, 'config.toml'), 'utf8'));
          return { status: 1, stdout: '', stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    registerCleanup(() => manager.shutdown());

    await manager.init();

    // During initial bwrap probe, codex-home/config.toml had NOT enabled use_legacy_landlock yet.
    assert.equal(seenProbeTomls.length, 1);
    assert.equal(seenProbeTomls[0].includes('use_legacy_landlock'), false);

    // Final codex-home/config.toml + spawned app-server argv + getStats().linux_sandbox reflect fallback.
    const writtenToml = fs.readFileSync(path.join(cfg.paths.codexHome, 'config.toml'), 'utf8');
    assert.ok(writtenToml.includes('[features]\nuse_legacy_landlock = true\n'));
    const spawnedArgs = JSON.parse(fs.readFileSync(argsLog, 'utf8'));
    assert.deepEqual(spawnedArgs, ['app-server', '-c', 'features.use_legacy_landlock=true', '--listen', 'stdio://']);
    assert.deepEqual(manager.getStats().linux_sandbox, {
      mode: 'landlock',
      use_legacy_landlock: true,
      reason: 'bwrap_blocked_fallback_landlock',
    });

    // End-to-end relayd ping + doctor RPC exposure with RELAY_LINUX_SANDBOX=landlock (or bwrap on non-Linux -> default).
    if (process.platform === 'linux') {
      const daemonDir = path.join(tmp, 'daemon-state');
      fs.mkdirSync(daemonDir, { recursive: true, mode: 0o700 });
      const sock = path.join(daemonDir, 'relayd.sock');
      const daemon = await startRelayDaemon(
        { codexBin: fakeCodex, quiet: true },
        { HOME: tmp, PATH: process.env.PATH, RELAY_STATE_DIR: daemonDir, RELAY_SOCK: sock, RELAY_LINUX_SANDBOX: 'landlock' },
      );
      registerCleanup(() => daemon.shutdown());

      const rpc = (method) =>
        new Promise((resolve, reject) => {
          const client = net.createConnection(sock, () => {
            client.write(`${JSON.stringify({ id: 1, method, params: {} })}\n`);
          });
          let buf = '';
          client.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              const res = JSON.parse(buf.slice(0, nl));
              client.destroy();
              resolve(res.result);
            }
          });
          client.on('error', reject);
        });

      const pingRes = await rpc('ping');
      const docRes = await rpc('doctor');
      assert.deepEqual(pingRes.linux_sandbox, {
        mode: 'landlock',
        use_legacy_landlock: true,
        reason: 'override_landlock',
      });
      assert.deepEqual(docRes.linux_sandbox, pingRes.linux_sandbox);
      const daemonToml = fs.readFileSync(path.join(daemonDir, 'codex-home', 'config.toml'), 'utf8');
      assert.ok(daemonToml.includes('[features]\nuse_legacy_landlock = true\n'));
    }
  });

  it('rejects workspace-write in legacy Landlock fallback mode across start, cold init, queue, and followup while allowing read-only', async () => {
    // 1. Direct helper checks across modes/sandboxes.
    for (const sb of [null, undefined, { mode: 'bwrap', useLegacyLandlock: false, reason: 'bwrap_ok' }]) {
      assert.doesNotThrow(() => assertSandboxCompatibleWithLinuxSandbox('workspace-write', sb));
    }
    const ll = { mode: 'landlock', useLegacyLandlock: true, reason: 'bwrap_blocked_fallback_landlock' };
    assert.throws(
      () => assertSandboxCompatibleWithLinuxSandbox('workspace-write', ll),
      (err) => err.message === LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR,
    );
    assert.match(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR, /workspace-write/);
    assert.match(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR, /legacy Landlock fallback mode/);
    assert.match(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR, /read_only: true/);
    assert.match(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR, /bwrap/);
    assert.doesNotThrow(() => assertSandboxCompatibleWithLinuxSandbox('read-only', ll));
    assert.doesNotThrow(() => assertSandboxCompatibleWithLinuxSandbox('danger-full-access', ll));

    // 2. RelayJobManager: fallback active after init rejects default & explicit workspace-write before mutating state/routes.
    const tmp = makeTmpDir();
    const cfg = resolveConfig(
      { state_dir: tmp, base_url: 'http://127.0.0.1:9999/v1', max_concurrent: 2 },
      { HOME: tmp, PATH: process.env.PATH },
    );
    const registeredRoutes = [];
    const fakeBridge = {
      port: 12345,
      baseUrl: 'http://127.0.0.1:12345',
      token: 'tok',
      registerRoute: (id) => {
        registeredRoutes.push(id);
        return `http://127.0.0.1:12345/route/${id}/v1`;
      },
      bindThread() {},
      unbindThread() {},
      unregisterRoute() {},
    };
    const fakeCodex = writeFakeCodexScript(
      tmp,
      `
      process.stdin.setEncoding('utf8');
      let buf = '';
      process.stdin.on('data', (d) => {
        buf += d;
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const l of lines) {
          if (!l.trim()) continue;
          const msg = JSON.parse(l);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
          } else if (msg.method === 'thread/start') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_ll_' + msg.id } } }) + '\\n');
          } else if (msg.method === 'turn/start') {
            process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_' + msg.id } } }) + '\\n');
          } else if (msg.id !== undefined) {
            process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
          }
        }
      });
      `,
    );

    const manager = new RelayJobManager({
      config: cfg,
      bridge: fakeBridge,
      codexBin: fakeCodex,
      env: { HOME: tmp, PATH: process.env.PATH },
      platform: 'linux',
      runProbe: (_bin, args) => {
        if (args[1] === '--') {
          return { status: 1, stdout: '', stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    registerCleanup(() => manager.shutdown());
    await manager.init();

    const seenCodexRequests = [];
    const origRequest = manager.codex.request.bind(manager.codex);
    manager.codex.request = async (method, params) => {
      seenCodexRequests.push({ method, params });
      return origRequest(method, params);
    };

    for (const req of [
      { prompt: 'Default workspace-write', cwd: tmp, max_concurrent: 5 },
      { prompt: 'Explicit false read_only', cwd: tmp, read_only: false, max_concurrent: 5 },
      { prompt: 'Explicit workspace-write', cwd: tmp, sandbox: 'workspace-write', max_concurrent: 5 },
    ]) {
      await assert.rejects(
        () => manager.start(req),
        (err) => err.message === LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR,
      );
    }
    assert.equal(registeredRoutes.length, 0);
    assert.equal(manager.jobs.size, 0);
    assert.equal(manager.waitQueue.length, 0);
    assert.equal(manager.maxConcurrent, 2);
    assert.equal(seenCodexRequests.filter((r) => r.method === 'thread/start').length, 0);

    // 3. AC3: read_only: true and sandbox: 'read-only' still run in fallback mode.
    const roDefault = await manager.start({ prompt: 'Read-only flag', cwd: tmp, read_only: true });
    const roExplicit = await manager.start({ prompt: 'Read-only sandbox', cwd: tmp, sandbox: 'read-only' });
    assert.equal(manager.status(roDefault.job_id).sandbox, 'read-only');
    assert.equal(manager.status(roExplicit.job_id).sandbox, 'read-only');
    const threadStarts = seenCodexRequests.filter((r) => r.method === 'thread/start');
    assert.equal(threadStarts.length, 2);
    assert.ok(threadStarts.every((r) => r.params.sandbox === 'read-only'));

    // 4. Even when all slots are full (queue path), workspace-write is rejected immediately instead of queueing.
    await assert.rejects(
      () => manager.start({ prompt: 'Should not queue', cwd: tmp }),
      (err) => err.message === LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR,
    );
    assert.equal(manager.waitQueue.length, 0);

    // 5. Follow-up on a terminal workspace-write job fails closed after a restart flips fallback active.
    const wsFollowupJob = {
      job_id: 'job_ws_followup',
      route_id: 'rt_ws',
      route_url: 'http://127.0.0.1:12345/route/rt_ws/v1',
      route_cfg: cfg,
      caller_id: 'default',
      caller_host: 'auto',
      prompt: 'Earlier write',
      label: 'Earlier write',
      cwd: tmp,
      model: 'mock',
      base_url: cfg.base_url,
      wire_mode: 'chat_bridge',
      read_only: false,
      sandbox: 'workspace-write',
      developer_instructions: null,
      user_dynamic_tools: [],
      dynamic_tools: [],
      status: 'done',
      thread_id: 'thr_prev_ws',
      turn_id: null,
      active_step: null,
      active_tool: null,
      active_step_label: null,
      _active_tools: new Map(),
      steps: 1,
      output_text: '',
      _streaming_text: '',
      reasoning_text: '',
      tool_calls: [],
      pending_ask_boss: null,
      error: null,
      usage: null,
      created_at: Date.now(),
      started_at: Date.now(),
      updated_at: Date.now(),
      completed_at: Date.now(),
      _knownSecrets: new Set(),
      _codexGeneration: manager._codexGeneration - 1,
      _holdingSlot: false,
      _cancelRequested: false,
      _pendingSteers: [],
      _createPromise: null,
      _launchPromise: null,
      _turnPromise: null,
    };
    manager.jobs.set(wsFollowupJob.job_id, wsFollowupJob);
    manager.maxConcurrent = 3;
    const reqsBeforeFollowup = seenCodexRequests.length;
    await assert.rejects(
      () => manager.send(wsFollowupJob.job_id, 'continue writing'),
      (err) => err.message === LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR,
    );
    assert.equal(seenCodexRequests.slice(reqsBeforeFollowup).some((r) => r.method === 'thread/resume' || r.method === 'thread/start'), false);

    // 6. Cold/deferred start (linuxSandbox === null at start() time, becomes landlock during ensureStarted()).
    const coldTmp = makeTmpDir();
    const coldCfg = resolveConfig(
      { state_dir: coldTmp, base_url: 'http://127.0.0.1:9999/v1', max_concurrent: 2 },
      { HOME: coldTmp, PATH: process.env.PATH },
    );
    const coldManager = new RelayJobManager({
      config: coldCfg,
      bridge: fakeBridge,
      codexBin: fakeCodex,
      env: { HOME: coldTmp, PATH: process.env.PATH },
      platform: 'linux',
      runProbe: (_bin, args) => {
        if (args[1] === '--') {
          return { status: 1, stdout: '', stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    registerCleanup(() => coldManager.shutdown());
    assert.equal(coldManager.codex.linuxSandbox, null);
    const coldRequests = [];
    const origColdReq = coldManager.codex.request.bind(coldManager.codex);
    coldManager.codex.request = async (method, params) => {
      coldRequests.push({ method, params });
      return origColdReq(method, params);
    };
    await assert.rejects(
      () => coldManager.start({ prompt: 'Cold workspace-write', cwd: coldTmp }),
      (err) => err.message === LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR,
    );
    assert.equal(coldManager.getStats().active_count, 0);
    // Warmup thread in _spawnAndInit uses sandbox 'read-only'; no user workspace-write thread/start may happen.
    assert.equal(coldRequests.some((r) => r.method === 'thread/start' && r.params?.sandbox === 'workspace-write'), false);
    const coldJob = [...coldManager.jobs.values()][0];
    assert.equal(coldJob.status, 'failed');
    assert.equal(coldJob.error, LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR);

    // 7. Non-fallback (bwrap) still allows default and explicit workspace-write.
    const bwrapTmp = makeTmpDir();
    const bwrapCfg = resolveConfig(
      { state_dir: bwrapTmp, base_url: 'http://127.0.0.1:9999/v1', max_concurrent: 2 },
      { HOME: bwrapTmp, PATH: process.env.PATH },
    );
    const bwrapManager = new RelayJobManager({
      config: bwrapCfg,
      bridge: fakeBridge,
      codexBin: fakeCodex,
      env: { HOME: bwrapTmp, PATH: process.env.PATH },
      platform: 'linux',
      runProbe: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    registerCleanup(() => bwrapManager.shutdown());
    await bwrapManager.init();
    const wsDefaultOk = await bwrapManager.start({ prompt: 'Bwrap default', cwd: bwrapTmp });
    const wsExplicitOk = await bwrapManager.start({ prompt: 'Bwrap explicit', cwd: bwrapTmp, sandbox: 'workspace-write' });
    assert.equal(bwrapManager.status(wsDefaultOk.job_id).sandbox, 'workspace-write');
    assert.equal(bwrapManager.status(wsExplicitOk.job_id).sandbox, 'workspace-write');

    // 8. End-to-end relayctl doctor/start and relayd doctor RPC in landlock vs bwrap mode on Linux.
    if (process.platform === 'linux') {
      const llState = path.join(tmp, 'cli-ll');
      fs.mkdirSync(llState, { recursive: true, mode: 0o700 });
      const llSock = path.join(llState, 'relayd.sock');
      const llDaemon = await startRelayDaemon(
        { codexBin: fakeCodex, quiet: true },
        {
          HOME: tmp,
          PATH: process.env.PATH,
          RELAY_STATE_DIR: llState,
          RELAY_SOCK: llSock,
          RELAY_BASE_URL: 'http://127.0.0.1:9999/v1',
          RELAY_LINUX_SANDBOX: 'landlock',
        },
      );
      registerCleanup(() => llDaemon.shutdown());
      const llEnv = {
        HOME: tmp,
        PATH: process.env.PATH,
        RELAY_STATE_DIR: llState,
        RELAY_SOCK: llSock,
        RELAY_BASE_URL: 'http://127.0.0.1:9999/v1',
      };

      const docLl = await execFileAsync(RELAYCTL_BIN, ['doctor', '--no-spawn', '--json'], { env: llEnv });
      const docLlJson = JSON.parse(docLl.stdout);
      assert.equal(docLlJson.ok, true);
      assert.deepEqual(docLlJson.daemon.linux_sandbox, {
        mode: 'landlock',
        use_legacy_landlock: true,
        reason: 'override_landlock',
      });
      assert.deepEqual(docLlJson.daemon.warnings, [LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR]);
      assert.deepEqual(docLlJson.warnings, [LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR]);

      await assert.rejects(
        () => execFileAsync(RELAYCTL_BIN, ['start', '--prompt', 'CLI default ws'], { env: llEnv }),
        (err) => err.code === 1 && err.stderr.includes(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR),
      );
      await assert.rejects(
        () => execFileAsync(RELAYCTL_BIN, ['start', '--sandbox', 'workspace-write', '--prompt', 'CLI explicit ws'], { env: llEnv }),
        (err) => err.code === 1 && err.stderr.includes(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR),
      );
      const roCli = await execFileAsync(
        RELAYCTL_BIN,
        ['start', '--read-only', '--cwd', tmp, '--prompt', 'CLI read-only'],
        { env: llEnv },
      );
      assert.ok(JSON.parse(roCli.stdout).job_id);

      const bwState = path.join(tmp, 'cli-bw');
      fs.mkdirSync(bwState, { recursive: true, mode: 0o700 });
      const bwSock = path.join(bwState, 'relayd.sock');
      const bwDaemon = await startRelayDaemon(
        { codexBin: fakeCodex, quiet: true },
        {
          HOME: tmp,
          PATH: process.env.PATH,
          RELAY_STATE_DIR: bwState,
          RELAY_SOCK: bwSock,
          RELAY_BASE_URL: 'http://127.0.0.1:9999/v1',
          RELAY_LINUX_SANDBOX: 'bwrap',
        },
      );
      registerCleanup(() => bwDaemon.shutdown());
      const bwEnv = {
        HOME: tmp,
        PATH: process.env.PATH,
        RELAY_STATE_DIR: bwState,
        RELAY_SOCK: bwSock,
        RELAY_BASE_URL: 'http://127.0.0.1:9999/v1',
      };
      const docBw = await execFileAsync(RELAYCTL_BIN, ['doctor', '--no-spawn', '--json'], { env: bwEnv });
      const docBwJson = JSON.parse(docBw.stdout);
      assert.equal(docBwJson.ok, true);
      assert.equal(docBwJson.warnings, undefined);
      assert.equal(docBwJson.daemon.warnings, undefined);
    }

    // 9. relayctl doctor still synthesizes top-level warning if a daemon reports use_legacy_landlock without warnings[],
    //    filters blank/non-string daemon.warnings entries, preserves valid custom warnings, and deduplicates.
    const mockDir = makeTmpDir();
    const mockSock = path.join(mockDir, 'relayd.sock');
    let mockWarnings;
    const mockSrv = net.createServer((conn) => {
      let buf = '';
      conn.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl));
        conn.write(
          `${JSON.stringify({
            id: req.id,
            result: {
              ok: true,
              linux_sandbox: {
                mode: 'landlock',
                use_legacy_landlock: true,
                reason: 'bwrap_blocked_fallback_landlock',
              },
              ...(mockWarnings !== undefined ? { warnings: mockWarnings } : {}),
            },
          })}\n`,
        );
      });
    });
    await new Promise((r) => mockSrv.listen(mockSock, r));
    registerCleanup(() => new Promise((r) => mockSrv.close(() => r())));
    const mockEnv = {
      HOME: mockDir,
      PATH: process.env.PATH,
      RELAY_STATE_DIR: mockDir,
      RELAY_SOCK: mockSock,
      RELAY_BASE_URL: 'http://127.0.0.1:9999/v1',
    };
    const docSynth = await execFileAsync(RELAYCTL_BIN, ['doctor', '--no-spawn', '--json'], { env: mockEnv });
    const docSynthJson = JSON.parse(docSynth.stdout);
    assert.equal(docSynthJson.ok, true);
    assert.deepEqual(docSynthJson.warnings, [LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR]);

    mockWarnings = ['', '   ', 42, 'other warning'];
    const docFiltered = await execFileAsync(RELAYCTL_BIN, ['doctor', '--no-spawn', '--json'], { env: mockEnv });
    const docFilteredJson = JSON.parse(docFiltered.stdout);
    assert.equal(docFilteredJson.ok, true);
    assert.deepEqual(docFilteredJson.warnings, ['other warning', LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR]);

    mockWarnings = ['', '   ', 42, 'other warning', LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR];
    const docDeduped = await execFileAsync(RELAYCTL_BIN, ['doctor', '--no-spawn', '--json'], { env: mockEnv });
    const docDedupedJson = JSON.parse(docDeduped.stdout);
    assert.equal(docDedupedJson.ok, true);
    assert.deepEqual(docDedupedJson.warnings, ['other warning', LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR]);

    // 10. AC5: README.md and SKILL.md document the legacy Landlock workspace-write limit.
    const readmeText = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'README.md'), 'utf8');
    const skillText = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'skills', 'relay', 'SKILL.md'), 'utf8');
    assert.ok(
      readmeText.includes(
        'While legacy Landlock fallback mode is active, `workspace-write` (the default) fails in Codex (exit `101` for both shell commands and `apply_patch`), so `relayd`/`WorkerStart` rejects `workspace-write` immediately and `relayctl doctor`/`WorkerDoctor` reports a warning that `workspace-write` is unavailable; `read-only` jobs still run (pass `read_only: true` / `--read-only` or `sandbox: "read-only"`), or repair `bwrap` to leave fallback mode.',
      ),
    );
    assert.ok(
      skillText.includes(
        'While legacy Landlock fallback mode is active, `workspace-write` (the default) is unavailable (Codex exits `101` for commands and `apply_patch`), so `WorkerStart`/`relayctl start` rejects it immediately and `WorkerDoctor`/`relayctl doctor` warns; `read-only` jobs still run (`read_only: true` / `--read-only` or `sandbox: "read-only"`), or repair `bwrap`.',
      ),
    );
  });
});
