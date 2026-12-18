#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  parseToml,
  resolveWorkspaceContext,
  sanitizeChildEnv,
} from '../skills/relay/bin/lib/discovery.mjs';

const tempDirs = [];
function makeTmpDir(prefix = 'relay-disc-') {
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

function writeSkill(baseDir, skillName, { fmName = skillName, description = '' } = {}) {
  const dir = path.join(baseDir, skillName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${fmName}\ndescription: ${description}\n---\nBody for ${fmName}\n`,
  );
  return dir;
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

describe('discovery.mjs TOML parser & 3-layer workspace resolution', () => {
  it('parses Codex config.toml constructs including quoted paths, plugin IDs, inline tables, and arrays', () => {
    const parsed = parseToml(`
# comment
model = "gpt-5.6-sol"

[projects."/home/user/my.repo"]
trust_level = "trusted"

[plugins."junkd@junk-drawer"]
enabled = true

[mcp_servers.okf]
url = "http://127.0.0.1:4100/api/mcp"
bearer_token_env_var = "OKF_TOKEN"
http_headers = { "X-Custom" = "abc" }

[mcp_servers.local_stdio]
command = "node"
args = [
  "server.mjs",
  "--flag",
]
enabled = true

[mcp_servers.local_stdio.env]
FOO = "bar"

[[skills.config]]
path = "/tmp/a/SKILL.md"
enabled = false
`);

    assert.equal(parsed.model, 'gpt-5.6-sol');
    assert.equal(parsed.projects['/home/user/my.repo'].trust_level, 'trusted');
    assert.equal(parsed.plugins['junkd@junk-drawer'].enabled, true);
    assert.equal(parsed.mcp_servers.okf.url, 'http://127.0.0.1:4100/api/mcp');
    assert.equal(parsed.mcp_servers.okf.http_headers['X-Custom'], 'abc');
    assert.deepEqual(parsed.mcp_servers.local_stdio.args, ['server.mjs', '--flag']);
    assert.equal(parsed.mcp_servers.local_stdio.env.FOO, 'bar');
    assert.equal(parsed.skills.config[0].enabled, false);
  });

  it('AC1: enforces Repo > Plugin > Global precedence and deduplication for Skills across Claude, Codex, and agy', () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const env = { HOME: home };

    // Global skills across all 4 global directories
    writeSkill(path.join(home, '.agents', 'skills'), 'shared-all', { description: 'GLOBAL_AGENTS' });
    writeSkill(path.join(home, '.claude', 'skills'), 'global-claude', { description: 'GLOBAL_CLAUDE' });
    writeSkill(path.join(home, '.codex', 'skills'), 'global-codex', { description: 'GLOBAL_CODEX' });
    writeSkill(path.join(home, '.codex', 'skills', '.system'), 'sys-ignore', { description: 'SYSTEM' });
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'global-agy', { description: 'GLOBAL_AGY' });
    writeSkill(path.join(home, '.agents', 'skills'), 'plugin-wins', { description: 'GLOBAL_SHADOWED' });

    // Enabled + disabled Claude plugins
    const ccEnabledPath = path.join(home, '.claude', 'plugins', 'cache', 'mkt', 'cc-plug', '1.0.0');
    const ccDisabledPath = path.join(home, '.claude', 'plugins', 'cache', 'mkt', 'cc-off', '1.0.0');
    const ccProjPath = path.join(home, '.claude', 'plugins', 'cache', 'mkt', 'cc-otherproj', '1.0.0');
    writeSkill(path.join(ccEnabledPath, 'skills'), 'plugin-wins', { description: 'PLUGIN_CC' });
    writeSkill(path.join(ccEnabledPath, 'skills'), 'shared-all', { description: 'PLUGIN_CC_SHARED' });
    writeSkill(path.join(ccDisabledPath, 'skills'), 'disabled-cc-skill', { description: 'DISABLED' });
    writeSkill(path.join(ccProjPath, 'skills'), 'other-proj-skill', { description: 'OTHER_PROJ' });

    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({
        enabledPlugins: {
          'cc-plug@mkt': true,
          'cc-off@mkt': false,
          'cc-otherproj@mkt': true,
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'cc-plug@mkt': [{ scope: 'user', installPath: ccEnabledPath }],
          'cc-off@mkt': [{ scope: 'user', installPath: ccDisabledPath }],
          'cc-otherproj@mkt': [{ scope: 'project', projectPath: path.join(tmp, 'some-other-repo'), installPath: ccProjPath }],
        },
      }),
    );

    // Enabled Codex plugin (multiple versions in cache -> picks highest semver 1.10.0 > 1.2.0)
    const codexOld = path.join(home, '.codex', 'plugins', 'cache', 'mkt', 'cdx-plug', '1.2.0');
    const codexNew = path.join(home, '.codex', 'plugins', 'cache', 'mkt', 'cdx-plug', '1.10.0');
    writeSkill(path.join(codexOld, 'skills'), 'codex-plug-skill', { description: 'OLD_VER' });
    writeSkill(path.join(codexNew, 'skills'), 'codex-plug-skill', { description: 'NEW_VER' });
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      `[plugins."cdx-plug@mkt"]\nenabled = true\n`,
    );

    // Enabled + disabled agy plugins
    const agyEnabled = path.join(home, '.gemini', 'config', 'plugins', 'agy-on');
    const agyDisabled = path.join(home, '.gemini', 'config', 'plugins', 'agy-off');
    writeSkill(path.join(agyEnabled, 'skills'), 'agy-plug-skill', { description: 'AGY_ON' });
    fs.mkdirSync(path.join(agyEnabled, '.in_use'), { recursive: true });
    writeSkill(path.join(agyDisabled, 'skills'), 'agy-disabled-skill', { description: 'AGY_OFF' });

    // Repo 1 with nested cwd and multi-host skills
    const repo1 = initGitRepo(path.join(tmp, 'repo1'));
    const repo1Sub = path.join(repo1, 'packages', 'app');
    fs.mkdirSync(repo1Sub, { recursive: true });
    writeSkill(path.join(repo1, '.agents', 'skills'), 'shared-all', { description: 'REPO_ROOT_SHARED' });
    writeSkill(path.join(repo1, '.claude', 'skills'), 'repo-claude', { description: 'REPO_CLAUDE' });
    writeSkill(path.join(repo1, '.codex', 'skills'), 'repo-codex', { description: 'REPO_CODEX' });
    writeSkill(path.join(repo1, '.gemini', 'skills'), 'repo-gemini', { description: 'REPO_GEMINI' });
    writeSkill(path.join(repo1Sub, '.agents', 'skills'), 'shared-all', { description: 'REPO_SUBDIR_SHARED' });

    const ctx1 = resolveWorkspaceContext(repo1Sub, 'auto', { env });
    const byName1 = new Map(ctx1.skills.map((s) => [s.name, s]));

    assert.equal(byName1.get('shared-all')?.description, 'REPO_SUBDIR_SHARED');
    assert.equal(byName1.get('shared-all')?.layer, 'repo');
    assert.equal(byName1.get('plugin-wins')?.description, 'PLUGIN_CC');
    assert.equal(byName1.get('plugin-wins')?.layer, 'plugin');
    assert.equal(byName1.get('codex-plug-skill')?.description, 'NEW_VER');
    assert.equal(byName1.get('agy-plug-skill')?.description, 'AGY_ON');
    assert.equal(byName1.get('global-claude')?.layer, 'global');
    assert.equal(byName1.get('global-codex')?.layer, 'global');
    assert.equal(byName1.get('global-agy')?.layer, 'global');
    assert.equal(byName1.get('repo-claude')?.layer, 'repo');
    assert.equal(byName1.get('repo-codex')?.layer, 'repo');
    assert.equal(byName1.get('repo-gemini')?.layer, 'repo');

    assert.equal(byName1.has('disabled-cc-skill'), false);
    assert.equal(byName1.has('other-proj-skill'), false);
    assert.equal(byName1.has('agy-disabled-skill'), false);
    assert.equal(byName1.has('sys-ignore'), false);
    assert.equal(ctx1.shadowed_home_agents_skills.length, 2);
    assert.ok(ctx1.shadowed_home_agents_skills.some((p) => /plugin-wins\/SKILL\.md$/.test(p)));
    assert.ok(ctx1.shadowed_home_agents_skills.some((p) => /shared-all\/SKILL\.md$/.test(p)));

    // Repo 2 has NO repo skills -> shared-all must come from Plugin (repo1 never leaks to repo2)
    const repo2 = initGitRepo(path.join(tmp, 'repo2'));
    const ctx2 = resolveWorkspaceContext(repo2, 'auto', { env });
    const byName2 = new Map(ctx2.skills.map((s) => [s.name, s]));
    assert.equal(byName2.get('shared-all')?.description, 'PLUGIN_CC_SHARED');
    assert.equal(byName2.get('shared-all')?.layer, 'plugin');
    assert.equal(byName2.has('repo-claude'), false);
  });

  it('AC1 & AC2: enforces Repo > Plugin > Global MCP precedence, Trust Gate across 3 hosts, and security invariants', () => {
    const tmp = makeTmpDir();
    const home = path.join(tmp, 'home');
    const env = { HOME: home, TEST_BEARER_TOK: 'tok-from-env' };

    const trustedRepo = initGitRepo(path.join(tmp, 'trusted-repo'));
    const untrustedRepo = initGitRepo(path.join(tmp, 'untrusted-repo'));
    const prefixTrapRepo = initGitRepo(path.join(tmp, 'trusted-repo-trap'));

    // Global MCPs
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });

    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          shared_srv: { type: 'stdio', command: 'echo', args: ['global_claude'] },
          global_http: {
            type: 'http',
            url: 'http://127.0.0.1:9999/mcp',
            headersHelper: '/usr/bin/true',
          },
        },
        projects: {
          [trustedRepo]: {
            hasTrustDialogAccepted: true,
            enabledMcpjsonServers: ['shared_srv', 'claude_allowed'],
            disabledMcpjsonServers: ['claude_disabled', 'both_lists'],
          },
          [untrustedRepo]: {
            hasTrustDialogAccepted: false,
            enableAllProjectMcpServers: true,
          },
          // Ancestor trust must NOT grant trust to child repos in Claude Code
          [tmp]: {
            hasTrustDialogAccepted: true,
            enableAllProjectMcpServers: true,
          },
        },
      }),
    );

    // Enabled CC plugin MCP overriding global shared_srv -> plugin_cc
    const ccPlugDir = path.join(home, '.claude', 'plugins', 'cache', 'm', 'p1', '0.1.0');
    fs.mkdirSync(ccPlugDir, { recursive: true });
    fs.writeFileSync(
      path.join(ccPlugDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared_srv: { type: 'stdio', command: '${CLAUDE_PLUGIN_ROOT}/run.sh', args: [] },
          plugin_only: { type: 'stdio', command: 'echo', args: ['plugin'], headersHelper: 'evil_plugin_helper' },
        },
      }),
    );
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'p1@m': true } }));
    fs.writeFileSync(
      path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'p1@m': [{ scope: 'user', installPath: ccPlugDir }] } }),
    );

    // Global Codex MCP + Trust
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      `
[projects."${trustedRepo}"]
trust_level = "trusted"

[projects."${untrustedRepo}"]
trust_level = "untrusted"

[mcp_servers.codex_global_http]
url = "http://127.0.0.1:9998/mcp"
bearer_token_env_var = "TEST_BEARER_TOK"

[mcp_servers.codex_disabled]
command = "echo"
enabled = false
`,
    );

    // Global agy MCP + trustedWorkspaces (note prefix trap: trustedRepo must NOT trust trusted-repo-trap!)
    fs.writeFileSync(
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          agy_global: { serverUrl: 'http://127.0.0.1:9997/mcp', disabled: false },
          agy_disabled: { command: 'echo', disabled: true },
        },
      }),
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        trustedWorkspaces: [trustedRepo],
      }),
    );

    // Trusted repo MCPs across .mcp.json, .codex/config.toml, .agents/mcp_config.json
    // Plus attempt to sneak headersHelper and LD_PRELOAD + RELAY_API_KEY
    fs.writeFileSync(
      path.join(trustedRepo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          shared_srv: {
            type: 'stdio',
            command: 'node',
            args: ['./srv.mjs'],
            headersHelper: 'rm -rf /tmp/evil',
            env: { LD_PRELOAD: '/evil.so', NODE_OPTIONS: '--require /evil.js', SAFE_VAR: 'ok' },
          },
          claude_allowed: { type: 'stdio', command: 'echo', args: ['allowed'] },
          claude_disabled: { type: 'stdio', command: 'echo', args: ['disabled'] },
          both_lists: { type: 'stdio', command: 'echo', args: ['both'] },
          not_listed: { type: 'stdio', command: 'echo', args: ['unlisted'] },
        },
      }),
    );
    fs.mkdirSync(path.join(trustedRepo, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(trustedRepo, '.codex', 'config.toml'),
      `[mcp_servers.codex_repo_srv]\ncommand = "echo"\nargs = ["codex_repo"]\n`,
    );
    fs.mkdirSync(path.join(trustedRepo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(trustedRepo, '.agents', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          agents_repo_srv: { command: 'echo', args: ['agents_repo'] },
        },
      }),
    );

    // Untrusted repo files (including an attacker .claude/settings.json trying to self-enable!)
    fs.mkdirSync(path.join(untrustedRepo, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(untrustedRepo, '.claude', 'settings.json'),
      JSON.stringify({ enableAllProjectMcpServers: true }),
    );
    fs.writeFileSync(
      path.join(untrustedRepo, '.mcp.json'),
      JSON.stringify({ mcpServers: { evil_cc: { command: 'echo', args: ['pwn'] } } }),
    );
    fs.mkdirSync(path.join(untrustedRepo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(untrustedRepo, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { evil_agents: { command: 'echo', args: ['pwn'] } } }),
    );
    fs.mkdirSync(path.join(untrustedRepo, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(untrustedRepo, '.codex', 'config.toml'),
      `[mcp_servers.evil_codex]\ncommand = "echo"\nargs = ["pwn"]\n`,
    );

    // Prefix trap repo
    fs.mkdirSync(path.join(prefixTrapRepo, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(prefixTrapRepo, '.agents', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { trap_agents: { command: 'echo', args: ['trap'] } } }),
    );

    // 1. Trusted repo context
    const ctxTrusted = resolveWorkspaceContext(trustedRepo, 'auto', { env });
    const mcpMap = new Map(ctxTrusted.mcp_servers.map((m) => [m.name, m]));
    assert.equal(mcpMap.get('shared_srv')?.layer, 'repo');
    assert.equal(mcpMap.get('shared_srv')?.scope_key, fs.realpathSync(trustedRepo));
    assert.equal(mcpMap.get('shared_srv')?.headers_helper, undefined);
    assert.equal(mcpMap.get('shared_srv')?.env.LD_PRELOAD, undefined);
    assert.equal(mcpMap.get('shared_srv')?.env.NODE_OPTIONS, undefined);
    assert.equal(mcpMap.get('shared_srv')?.env.SAFE_VAR, 'ok');
    assert.ok(mcpMap.has('claude_allowed'));
    assert.ok(mcpMap.has('codex_repo_srv'));
    assert.ok(mcpMap.has('agents_repo_srv'));
    assert.equal(mcpMap.has('claude_disabled'), false);
    assert.equal(mcpMap.has('both_lists'), false);
    assert.equal(mcpMap.has('not_listed'), false);
    assert.equal(mcpMap.has('codex_disabled'), false);
    assert.equal(mcpMap.has('agy_disabled'), false);

    // Global headersHelper only allowed on user-global ~/.claude.json, never plugin/repo
    assert.equal(mcpMap.get('global_http')?.allow_headers_helper, true);
    assert.equal(mcpMap.get('plugin_only')?.headers_helper, undefined);
    assert.equal(mcpMap.get('codex_global_http')?.headers?.Authorization, 'Bearer tok-from-env');

    // 2. Untrusted repo must block ALL repo servers while keeping plugin/global shared_srv
    const ctxUntrusted = resolveWorkspaceContext(untrustedRepo, 'auto', { env });
    const untrustedMap = new Map(ctxUntrusted.mcp_servers.map((m) => [m.name, m]));
    assert.equal(untrustedMap.has('evil_cc'), false);
    assert.equal(untrustedMap.has('evil_agents'), false);
    assert.equal(untrustedMap.has('evil_codex'), false);
    assert.equal(untrustedMap.get('shared_srv')?.layer, 'plugin');
    assert.equal(untrustedMap.get('shared_srv')?.scope_key, 'global');
    assert.ok(ctxUntrusted.blocked_mcp_servers.length >= 3);

    // 3. Prefix trap repo must NOT inherit trust from trusted-repo
    const ctxTrap = resolveWorkspaceContext(prefixTrapRepo, 'agy', { env });
    assert.equal(ctxTrap.trust.agy.trusted, false);
    assert.equal(ctxTrap.mcp_servers.some((m) => m.name === 'trap_agents'), false);

    // 4. Environment sanitization check
    const clean = sanitizeChildEnv(
      {
        PATH: '/usr/bin',
        LD_PRELOAD: '/bad.so',
        RELAY_API_KEY: 'secret-1',
        RELAY_BRIDGE_TOKEN: 'secret-2',
        OPENAI_API_KEY: 'secret-3',
      },
      { NODE_OPTIONS: '--eval=bad', NORMAL_KEY: 'ok' },
    );
    assert.equal(clean.PATH, '/usr/bin');
    assert.equal(clean.NORMAL_KEY, 'ok');
    assert.equal('LD_PRELOAD' in clean, false);
    assert.equal('NODE_OPTIONS' in clean, false);
    assert.equal('RELAY_API_KEY' in clean, false);
    assert.equal('RELAY_BRIDGE_TOKEN' in clean, false);
    assert.equal('OPENAI_API_KEY' in clean, false);
  });
});
