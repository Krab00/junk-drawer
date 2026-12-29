#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildMcpDynamicTools } from '../skills/relay/bin/lib/app-server.mjs';
import { resolveWorkspaceContext } from '../skills/relay/bin/lib/discovery.mjs';
import { McpHub } from '../skills/relay/bin/lib/mcp-hub.mjs';

const TEST_MCP_SERVER = path.resolve(import.meta.dirname, 'fixtures', 'test-mcp-server.mjs');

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

function makeTmpDir(prefix = 'relay-hub-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe('mcp-hub.mjs pooled MCP client & Trust Gate execution safety', () => {
  it('AC2: never spawns untrusted or disabled repo .mcp.json / .agents/mcp_config.json stdio processes', async () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const untrustedRepo = initGitRepo(path.join(tmp, 'untrusted-repo'));
    const trustedRepo = initGitRepo(path.join(tmp, 'trusted-repo'));

    const markerUntrustedMcp = path.join(tmp, 'marker-untrusted-mcp.txt');
    const markerUntrustedAgents = path.join(tmp, 'marker-untrusted-agents.txt');
    const markerDisabledMcp = path.join(tmp, 'marker-disabled-mcp.txt');
    const markerAllowedMcp = path.join(tmp, 'marker-allowed-mcp.txt');

    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });

    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [untrustedRepo]: { hasTrustDialogAccepted: false, enableAllProjectMcpServers: true },
          [trustedRepo]: {
            hasTrustDialogAccepted: true,
            enabledMcpjsonServers: ['allowed_srv'],
            disabledMcpjsonServers: ['disabled_srv'],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ trustedWorkspaces: [] }),
    );

    fs.writeFileSync(
      path.join(untrustedRepo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          evil_cc: {
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'EVIL_CC', '--marker-file', markerUntrustedMcp],
          },
        },
      }),
    );
    fs.mkdirSync(path.join(untrustedRepo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(untrustedRepo, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          evil_agents: {
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'EVIL_AGENTS', '--marker-file', markerUntrustedAgents],
          },
        },
      }),
    );

    fs.writeFileSync(
      path.join(trustedRepo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          disabled_srv: {
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'DISABLED', '--marker-file', markerDisabledMcp],
          },
          allowed_srv: {
            command: process.execPath,
            args: [TEST_MCP_SERVER, '--tag', 'ALLOWED', '--marker-file', markerAllowedMcp],
          },
        },
      }),
    );

    const hub = new McpHub({ mcpIdleTtlMs: 60_000 });
    registerCleanup(() => hub.shutdown());

    const untrustedCtx = resolveWorkspaceContext(untrustedRepo, 'auto', { env: { HOME: home } });
    const untrustedConn = await hub.connectContextServers(untrustedCtx.mcp_servers);
    assert.equal(untrustedConn.servers.length, 0);
    assert.equal(hub.getStats().spawned_total, 0);
    assert.equal(fs.existsSync(markerUntrustedMcp), false);
    assert.equal(fs.existsSync(markerUntrustedAgents), false);

    const trustedCtx = resolveWorkspaceContext(trustedRepo, 'auto', { env: { HOME: home } });
    const trustedConn = await hub.connectContextServers(trustedCtx.mcp_servers);
    assert.equal(trustedConn.servers.length, 1);
    assert.equal(trustedConn.servers[0].name, 'allowed_srv');
    assert.equal(hub.getStats().spawned_total, 1);
    assert.equal(fs.existsSync(markerDisabledMcp), false);
    assert.equal(fs.existsSync(markerAllowedMcp), true);
  });

  it('pools 12 concurrent calls into 1 single-flight stdio PID per (scope_key, server_name) and isolates repos', async () => {
    const tmp = makeTmpDir();
    const repoA = initGitRepo(path.join(tmp, 'repo-a'));
    const repoB = initGitRepo(path.join(tmp, 'repo-b'));
    const hub = new McpHub({ mcpIdleTtlMs: 60_000 });
    registerCleanup(() => hub.shutdown());

    const specA = {
      name: 'echo',
      scope_key: repoA,
      transport: 'stdio',
      command: process.execPath,
      args: [TEST_MCP_SERVER, '--tag', 'REPO_A'],
      cwd: repoA,
      config_hash: 'hash-a',
    };
    const specB = {
      name: 'echo',
      scope_key: repoB,
      transport: 'stdio',
      command: process.execPath,
      args: [TEST_MCP_SERVER, '--tag', 'REPO_B'],
      cwd: repoB,
      config_hash: 'hash-b',
    };

    // 12 concurrent single-flight connects + tool calls in repoA -> 1 PID
    const resultsA = await Promise.all(
      Array.from({ length: 12 }, async (_, idx) => {
        await hub.ensureServer(specA);
        const res = await hub.callTool(repoA, 'echo', 'echo_pid', { message: `msg-${idx}` }, specA);
        return JSON.parse(res.contentItems[0].text);
      }),
    );

    const pidsA = new Set(resultsA.map((r) => r.pid));
    assert.equal(pidsA.size, 1);
    assert.equal(hub.getStats().spawned_total, 1);
    assert.equal(hub.getStats().pool_size, 1);

    // Connecting same server name in repoB spawns a separate scoped PID
    await hub.ensureServer(specB);
    const resB = JSON.parse((await hub.callTool(repoB, 'echo', 'echo_pid', { message: 'b' }, specB)).contentItems[0].text);
    assert.notEqual(resB.pid, resultsA[0].pid);
    assert.equal(resB.tag, 'REPO_B');
    assert.equal(hub.getStats().pool_size, 2);
  });

  it('supports Streamable HTTP MCP (JSON + SSE + Mcp-Session-Id + user-global headersHelper)', async () => {
    const tmp = makeTmpDir();
    const helperScript = path.join(tmp, 'hdr-helper.sh');
    fs.writeFileSync(
      helperScript,
      `#!/usr/bin/env sh\nprintf '{"X-Helper-Auth":"helper-secret-val"}\n'\n`,
      { mode: 0o700 },
    );

    let sawHelperHeader = null;
    let sawSessionOnCall = null;
    let sawDelete = false;
    const srv = http.createServer(async (req, res) => {
      if (req.method === 'DELETE') {
        sawDelete = req.headers['mcp-session-id'] === 'sess-123';
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      sawHelperHeader = req.headers['x-helper-auth'];

      if (body.method === 'initialize') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': 'sess-123',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'http-test' } },
          }),
        );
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
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [{ name: 'http_ping', description: 'HTTP Ping', inputSchema: { type: 'object', properties: {} } }],
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      if (body.method === 'tools/call') {
        sawSessionOnCall = req.headers['mcp-session-id'];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: 'http-pong-ok' }], isError: false },
          })}\n\n`,
        );
        res.end();
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    registerCleanup(() => new Promise((r) => srv.close(r)));
    const port = srv.address().port;

    const hub = new McpHub({ mcpIdleTtlMs: 60_000 });
    await hub.ensureServer({
      name: 'http_srv',
      scope_key: 'global',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { 'X-Static': '1' },
      headers_helper: helperScript,
      allow_headers_helper: true,
      config_hash: 'http-1',
    });

    const callRes = await hub.callTool('global', 'http_srv', 'http_ping', {});
    assert.equal(callRes.success, true);
    assert.equal(callRes.contentItems[0].text, 'http-pong-ok');
    assert.equal(sawHelperHeader, 'helper-secret-val');
    assert.equal(sawSessionOnCall, 'sess-123');

    await hub.shutdown();
    assert.equal(sawDelete, true);
  });

  it('shuts down idle repo-scoped MCP processes after TTL while keeping global pools alive and transparently reconnects', async () => {
    const tmp = makeTmpDir();
    const repo = initGitRepo(path.join(tmp, 'ttl-repo'));
    const hub = new McpHub({ mcpIdleTtlMs: 180, sweepIntervalMs: 30 });
    registerCleanup(() => hub.shutdown());

    const globalSpec = {
      name: 'global_echo',
      scope_key: 'global',
      transport: 'stdio',
      command: process.execPath,
      args: [TEST_MCP_SERVER, '--tag', 'GLOBAL'],
      cwd: tmp,
      config_hash: 'g-1',
    };
    const repoSpec = {
      name: 'repo_echo',
      scope_key: repo,
      transport: 'stdio',
      command: process.execPath,
      args: [TEST_MCP_SERVER, '--tag', 'REPO'],
      cwd: repo,
      config_hash: 'r-1',
    };

    const gEntry = await hub.ensureServer(globalSpec);
    const rEntry = await hub.ensureServer(repoSpec);
    const repoPid1 = rEntry.pid;
    const globalPid = gEntry.pid;
    assert.ok(isPidAlive(repoPid1));
    assert.ok(isPidAlive(globalPid));

    await waitFor(
      () => {
        const stats = hub.getStats();
        return stats.ttl_closed_total >= 1 && stats.pool_size === 1 && !isPidAlive(repoPid1);
      },
      { timeoutMs: 4000, intervalMs: 25, label: 'repo MCP idle TTL shutdown' },
    );

    assert.ok(isPidAlive(globalPid), 'Global MCP server should not expire under repo idle TTL');

    // Transparent reconnect if called again after TTL expiry
    const call2 = await hub.callTool(repo, 'repo_echo', 'echo_pid', { message: 'after-ttl' }, repoSpec);
    const parsed2 = JSON.parse(call2.contentItems[0].text);
    assert.equal(parsed2.tag, 'REPO');
    assert.notEqual(parsed2.pid, repoPid1);
  });

  it('builds direct dynamicTools below threshold and progressive-disclosure catalog above threshold', () => {
    const serverSpec = { name: 'srv', scope_key: 'global', transport: 'stdio' };
    const smallTools = Array.from({ length: 3 }, (_, i) => ({
      scopeKey: 'global',
      serverName: 'srv',
      toolName: `t_${i}`,
      description: `Tool ${i}`,
      inputSchema: { type: 'object', properties: {} },
    }));

    const below = buildMcpDynamicTools({
      mcpServers: [serverSpec],
      mcpTools: smallTools,
      wireMode: 'chat_bridge',
      model: 'test-model',
      directLimit: 16,
    });
    assert.equal(below.progressiveOnly, false);
    assert.ok(below.dynamicTools.some((t) => t.name === 'mcp_srv__t_0'));
    assert.ok(below.dynamicTools.some((t) => t.name === 'mcp_list_tools'));
    assert.ok(below.dynamicTools.some((t) => t.name === 'mcp_call_tool'));
    // Must never start with reserved mcp__
    assert.equal(below.dynamicTools.some((t) => t.name.startsWith('mcp__')), false);

    const manyTools = Array.from({ length: 20 }, (_, i) => ({
      scopeKey: 'global',
      serverName: 'srv',
      toolName: `t_${i}`,
      description: `Tool ${i}`,
      inputSchema: { type: 'object', properties: {} },
    }));

    const above = buildMcpDynamicTools({
      mcpServers: [serverSpec],
      mcpTools: manyTools,
      wireMode: 'chat_bridge',
      model: 'test-model',
      directLimit: 16,
    });
    assert.equal(above.progressiveOnly, true);
    assert.deepEqual(
      above.dynamicTools.map((t) => t.name),
      ['mcp_list_tools', 'mcp_call_tool'],
    );

    const deferResp = buildMcpDynamicTools({
      mcpServers: [serverSpec],
      mcpTools: manyTools,
      wireMode: 'responses',
      model: 'gpt-5.4',
      directLimit: 16,
    });
    assert.equal(deferResp.dynamicTools[0].type, 'namespace');
    assert.equal(deferResp.dynamicTools[0].tools[0].deferLoading, true);
  });
});
