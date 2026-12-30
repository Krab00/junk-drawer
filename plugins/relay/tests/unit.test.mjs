#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  RelayJobManager,
  formatStepLabel,
  formatTaskLabel,
  normalizeUsage,
  resolveLinkedWorktreeWritableRoots,
} from '../skills/relay/bin/lib/app-server.mjs';
import {
  createBridgeServer,
  parseRetryAfterMs,
  responsesToChatCompletionsBody,
} from '../skills/relay/bin/lib/bridge.mjs';
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_WIRE_MODE,
  MAX_MODEL_DESCRIPTION_LENGTH,
  REDACTED_VALUE,
  SUPPORTED_CONFIG_KEYS,
  SUPPORTED_MODEL_ENTRY_KEYS,
  VALID_REASONING_EFFORTS,
  collectConfigSecrets,
  ensureRelayDirs,
  formatModelsCatalogForPrompt,
  getUrlOrigin,
  normalizeBaseUrl,
  normalizeModelsCatalog,
  normalizeReasoningEffort,
  readConfigFile,
  readSafeRegularFile,
  redactConfig,
  redactFileConfig,
  redactModelsCatalog,
  resolveConfig,
  resolveConfigWithDetails,
  resolveModelProfile,
  resolvePaths,
  stripUrlCredentials,
  validateConfigEntry,
  validateModelEntry,
  validateModelName,
  writeConfigFileAtomic,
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
  it('resolves unified ~/.junk-drawer/relay defaults and ignores generic XDG dirs', () => {
    const tmp = makeTmpDir();
    const env = {
      HOME: tmp,
      XDG_CONFIG_HOME: path.join(tmp, 'xdg-cfg'),
      XDG_STATE_HOME: path.join(tmp, 'xdg-state'),
    };
    const details = resolveConfigWithDetails({}, env);
    const cfg = details.config;
    const expectedRelayHome = path.join(tmp, '.junk-drawer', 'relay');
    assert.equal(DEFAULT_BASE_URL, '');
    assert.equal(cfg.base_url, '');
    assert.equal(details.sources.base_url, 'unset');
    assert.equal(cfg.api_key, '');
    assert.equal(cfg.model, '');
    assert.equal(cfg.max_concurrent, DEFAULT_MAX_CONCURRENT);
    assert.equal(cfg.wire_mode, DEFAULT_WIRE_MODE);
    assert.equal(redactConfig(cfg).base_url, '');
    assert.equal(redactConfig(cfg).base_url_configured, false);
    assert.equal(cfg.paths.junkDrawerHome, path.join(tmp, '.junk-drawer'));
    assert.equal(cfg.paths.relayHome, expectedRelayHome);
    assert.equal(cfg.paths.configFile, path.join(expectedRelayHome, 'config.json'));
    assert.equal(cfg.paths.stateDir, path.join(expectedRelayHome, 'state'));
    assert.equal(cfg.paths.socketPath, path.join(expectedRelayHome, 'state', 'relayd.sock'));
    assert.equal(cfg.paths.codexHome, path.join(expectedRelayHome, 'state', 'codex-home'));
  });

  it('honors JUNK_DRAWER_HOME, RELAY_HOME, RELAY_CONFIG, RELAY_STATE_DIR, and tilde expansion', () => {
    const tmp = makeTmpDir();
    const jdPaths = resolvePaths({}, { HOME: tmp, JUNK_DRAWER_HOME: path.join(tmp, 'jd-custom') });
    assert.equal(jdPaths.junkDrawerHome, path.join(tmp, 'jd-custom'));
    assert.equal(jdPaths.relayHome, path.join(tmp, 'jd-custom', 'relay'));
    assert.equal(jdPaths.configFile, path.join(tmp, 'jd-custom', 'relay', 'config.json'));
    assert.equal(jdPaths.stateDir, path.join(tmp, 'jd-custom', 'relay', 'state'));

    const rhPaths = resolvePaths({}, {
      HOME: tmp,
      JUNK_DRAWER_HOME: path.join(tmp, 'jd-custom'),
      RELAY_HOME: '~/my-relay-home',
    });
    assert.equal(rhPaths.relayHome, path.join(tmp, 'my-relay-home'));
    assert.equal(rhPaths.configFile, path.join(tmp, 'my-relay-home', 'config.json'));
    assert.equal(rhPaths.stateDir, path.join(tmp, 'my-relay-home', 'state'));

    const explicitPaths = resolvePaths({}, {
      HOME: tmp,
      RELAY_HOME: path.join(tmp, 'rh'),
      RELAY_CONFIG: path.join(tmp, 'alt-cfg.json'),
      RELAY_STATE_DIR: path.join(tmp, 'alt-state'),
    });
    assert.equal(explicitPaths.configFile, path.join(tmp, 'alt-cfg.json'));
    assert.equal(explicitPaths.stateDir, path.join(tmp, 'alt-state'));
    assert.equal(explicitPaths.socketPath, path.join(tmp, 'alt-state', 'relayd.sock'));
  });

  it('derives stateDir from RELAY_SOCK when RELAY_STATE_DIR is unset', () => {
    const tmp = makeTmpDir();
    const sock = path.join(tmp, 'custom', 'r.sock');
    const paths = resolvePaths({}, { HOME: tmp, RELAY_SOCK: sock });
    assert.equal(paths.socketPath, sock);
    assert.equal(paths.stateDir, path.join(tmp, 'custom'));
    assert.equal(paths.codexHome, path.join(tmp, 'custom', 'codex-home'));
  });

  it('creates ~/.junk-drawer/relay dirs with 0700 and writes config.json atomically with 0600', () => {
    const tmp = makeTmpDir();
    const paths = resolvePaths({}, { HOME: tmp });
    ensureRelayDirs(paths, { includeRelayHome: true, includeConfigDir: true, includeState: true });

    assert.equal(fs.statSync(paths.junkDrawerHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(paths.relayHome).mode & 0o777, 0o700);
    assert.equal(fs.statSync(paths.stateDir).mode & 0o777, 0o700);

    // Pre-existing shared parent directory permissions must not be clobbered when RELAY_CONFIG points elsewhere.
    const sharedDir = path.join(tmp, 'shared');
    fs.mkdirSync(sharedDir, { mode: 0o755 });
    fs.chmodSync(sharedDir, 0o755);
    const customPaths = resolvePaths({}, { HOME: tmp, RELAY_CONFIG: path.join(sharedDir, 'custom.json') });
    ensureRelayDirs(customPaths, { includeConfigDir: true });
    assert.equal(fs.statSync(sharedDir).mode & 0o777, 0o755);

    writeConfigFileAtomic(paths.configFile, { base_url: 'https://api.example.invalid/v1', api_key: 'tok-atomic-1' });
    assert.equal(fs.statSync(paths.configFile).mode & 0o777, 0o600);
    const filesInRelayHome = fs.readdirSync(paths.relayHome);
    assert.equal(filesInRelayHome.some((f) => f.includes('.tmp.')), false);

    // Re-writing atomically replaces content and enforces 0600 even if previous file had 0644.
    fs.chmodSync(paths.configFile, 0o644);
    writeConfigFileAtomic(paths.configFile, { base_url: 'https://api.example.invalid/v1', api_key: 'tok-atomic-2', max_concurrent: 4 });
    assert.equal(fs.statSync(paths.configFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(paths.configFile, 'utf8')).max_concurrent, 4);
  });

  it('validates all supported config keys strictly and rejects unknown or out-of-range values', () => {
    assert.equal(SUPPORTED_CONFIG_KEYS.length, 12);
    assert.equal(validateConfigEntry('base_url', 'https://api.example.invalid/v1/'), 'https://api.example.invalid/v1');
    assert.equal(validateConfigEntry('api_key', '  relay_tok_123 \n'), 'relay_tok_123');
    assert.equal(validateConfigEntry('api_key_file', './relay.key'), './relay.key');
    assert.equal(validateConfigEntry('model', 'qwen3-coder-next'), 'qwen3-coder-next');
    assert.equal(validateConfigEntry('reasoning_effort', '  XHIGH '), 'xhigh');
    assert.equal(validateConfigEntry('max_concurrent', '16'), 16);
    assert.equal(validateConfigEntry('wire_mode', 'responses'), 'responses');
    assert.equal(validateConfigEntry('retry_max_attempts', '0'), 0);
    assert.equal(validateConfigEntry('retry_max_wait_ms', '300000'), 300000);
    assert.equal(validateConfigEntry('mcp_idle_ttl_ms', '600000'), 600000);
    assert.equal(validateConfigEntry('mcp_idle_ttl_s', '12.5'), 12.5);
    assert.equal(validateConfigEntry('mcp_direct_tool_limit', '128'), 128);

    assert.throws(() => validateConfigEntry('unknown_key', 'x'), /Unknown config key/);
    assert.throws(() => validateConfigEntry('base_url', 'ftp://bad.invalid'), /Unsupported base_url/);
    assert.throws(() => validateConfigEntry('base_url', ''), /must not be empty/);
    assert.throws(() => validateConfigEntry('max_concurrent', '0'), /between 1 and 64/);
    assert.throws(() => validateConfigEntry('max_concurrent', '65'), /between 1 and 64/);
    assert.throws(() => validateConfigEntry('max_concurrent', '-1'), /between 1 and 64/);
    assert.throws(() => validateConfigEntry('max_concurrent', '3.5'), /integer/);
    assert.throws(() => validateConfigEntry('max_concurrent', 'abc'), /integer/);
    assert.throws(() => validateConfigEntry('wire_mode', 'grpc'), /Invalid wire_mode/);
    assert.throws(() => validateConfigEntry('reasoning_effort', 'ultra'), /none, minimal, low, medium, high, xhigh/);
    assert.throws(() => validateConfigEntry('reasoning_effort', ''), /none, minimal, low, medium, high, xhigh/);
    assert.throws(() => validateConfigEntry('retry_max_attempts', '11'), /between 0 and 10/);
    assert.throws(() => validateConfigEntry('retry_max_wait_ms', '300001'), /between 0 and 300000/);
    assert.throws(() => validateConfigEntry('mcp_idle_ttl_ms', '-5'), /between 0 and 86400000/);
    assert.throws(() => validateConfigEntry('mcp_idle_ttl_s', '86401'), /between 0 and 86400/);
    assert.throws(() => validateConfigEntry('mcp_direct_tool_limit', '129'), /between 0 and 128/);
    assert.throws(() => validateConfigEntry('api_key', '   '), /must not be empty/);

    // Multiline secret rejection must not echo the secret itself.
    const multiSecret = 'secret-part-1\nsecret-part-2';
    assert.throws(
      () => validateConfigEntry('api_key', multiSecret),
      (err) => err instanceof Error && /single-line/.test(err.message) && !err.message.includes('secret-part-1'),
    );
  });

  it('enforces exact precedence across options, env, and config.json', () => {
    const tmp = makeTmpDir();
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'http://127.0.0.1:9001/v1/',
        api_key: 'cfg-key',
        model: 'cfg-model',
        max_concurrent: 3,
        wire_mode: 'responses',
      }),
    );

    const baseEnv = { HOME: tmp };
    const fromFile = resolveConfig({}, baseEnv);
    assert.equal(fromFile.base_url, 'http://127.0.0.1:9001/v1');
    assert.equal(fromFile.api_key, 'cfg-key');
    assert.equal(fromFile.model, 'cfg-model');
    assert.equal(fromFile.max_concurrent, 3);
    assert.equal(fromFile.wire_mode, 'responses');

    // RELAY_* env vars override config.json
    const fromEnv = resolveConfig({}, {
      ...baseEnv,
      RELAY_BASE_URL: 'http://127.0.0.1:9003/v1',
      RELAY_API_KEY: 'relay-key',
      RELAY_MODEL: 'relay-model',
      RELAY_MAX_CONCURRENT: '12',
      RELAY_WIRE_MODE: 'chat_bridge',
    });
    assert.equal(fromEnv.base_url, 'http://127.0.0.1:9003/v1');
    assert.equal(fromEnv.api_key, 'relay-key');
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
        RELAY_API_KEY: 'relay-key',
        RELAY_MODEL: 'relay-model',
      },
    );
    assert.equal(fromOpt.base_url, 'http://127.0.0.1:9004/v1');
    assert.equal(fromOpt.api_key, 'opt-key');
    assert.equal(fromOpt.model, 'opt-model');
    assert.equal(fromOpt.max_concurrent, 4);
    assert.equal(fromOpt.wire_mode, 'responses');

    const redacted = redactConfig(fromOpt);
    assert.equal(redacted.base_url_configured, true);
    assert.equal(redacted.api_key_configured, true);
    assert.equal('api_key' in redacted, false);
    assert.equal(redacted.relay_home, relayHome);

    const fileRedacted = redactFileConfig({ api_key: 'cfg-key', model: 'cfg-model' });
    assert.equal(fileRedacted.api_key, REDACTED_VALUE);
    assert.equal(fileRedacted.model, 'cfg-model');
  });

  it('rejects out-of-range, empty, and invalid max_concurrent inputs in resolveConfig', () => {
    const tmp = makeTmpDir();
    const env = { HOME: tmp };
    assert.throws(() => resolveConfig({ max_concurrent: 0 }, env), /Invalid max_concurrent/);
    assert.throws(() => resolveConfig({ max_concurrent: 99 }, env), /Invalid max_concurrent/);
    assert.throws(() => resolveConfig({ max_concurrent: '' }, env), /Invalid max_concurrent/);
    assert.throws(() => resolveConfig({ max_concurrent: 'not-a-num' }, env), /Invalid max_concurrent/);
    assert.throws(() => resolveConfig({ wire_mode: 'grpc' }, env), /Invalid wire_mode/);
    assert.throws(() => resolveConfig({ base_url: 'ftp://bad.invalid' }, env), /Unsupported base_url/);
  });

  it('resolves mcp_idle_ttl_ms and mcp_direct_tool_limit from options, env, and defaults', () => {
    const tmp = makeTmpDir();
    const env = { HOME: tmp };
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
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'check tools first' }] },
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
      { role: 'system', content: 'System directive\n\nDev rule' },
      { role: 'user', content: 'Run check' },
      {
        role: 'assistant',
        content: 'Calling tools',
        reasoning_content: 'check tools first',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'tool_a', arguments: '{"x":1}' } },
          { id: 'c2', type: 'function', function: { name: 'tool_b', arguments: '{"y":2}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'res1' },
      { role: 'tool', tool_call_id: 'c2', content: 'res2' },
    ]);
  });

  it('preserves exact reasoning_content across multi-step tool loops in the current user turn', () => {
    const rawStep1 = '  Step 1:\n  check config file\n';
    const rawStep2 = '\nStep 2: verify diff  ';
    const translated = responsesToChatCompletionsBody(
      {
        model: 'deepseek-chat',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect repo' }] },
          {
            type: 'reasoning',
            encrypted_content: rawStep1,
            summary: [{ type: 'summary_text', text: 'trimmed summary should not win' }],
          },
          { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.js"}' },
          { type: 'function_call_output', call_id: 'call_1', output: 'file contents' },
          {
            type: 'reasoning',
            encrypted_content: rawStep2,
            summary: [{ type: 'summary_text', text: 'ignored when encrypted_content present' }],
          },
          { type: 'function_call', call_id: 'call_2', name: 'run_test', arguments: '{}' },
          { type: 'function_call_output', call_id: 'call_2', output: 'ok' },
        ],
      },
      'fallback',
    );

    assert.deepEqual(translated.messages, [
      { role: 'user', content: 'Inspect repo' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: rawStep1,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'file contents' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: rawStep2,
        tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'run_test', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_2', content: 'ok' },
    ]);
  });

  it('clears prior-turn reasoning_content on subsequent user turn while preserving current-turn reasoning', () => {
    const reasoningByCallId = new Map([
      ['old_call_cached', 'cached old thought'],
      ['new_call_cached', 'cached new thought'],
    ]);

    const translated = responsesToChatCompletionsBody(
      {
        model: 'deepseek-chat',
        input: [
          { type: 'message', role: 'user', content: 'Turn 1 question' },
          { type: 'reasoning', encrypted_content: 'explicit old thought' },
          { type: 'function_call', call_id: 'old_call_explicit', name: 'tool_1', arguments: '{}' },
          { type: 'function_call_output', call_id: 'old_call_explicit', output: 'out1' },
          { type: 'function_call', call_id: 'old_call_cached', name: 'tool_2', arguments: '{}' },
          { type: 'function_call_output', call_id: 'old_call_cached', output: 'out2' },
          { type: 'reasoning', encrypted_content: 'old final thought' },
          { type: 'message', role: 'assistant', content: 'Turn 1 answer' },
          { type: 'message', role: 'user', content: 'Turn 2 follow-up' },
          { type: 'reasoning', encrypted_content: 'current turn explicit thought' },
          { type: 'function_call', call_id: 'new_call_explicit', name: 'tool_3', arguments: '{}' },
          { type: 'function_call_output', call_id: 'new_call_explicit', output: 'out3' },
          { type: 'function_call', call_id: 'new_call_cached', name: 'tool_4', arguments: '{}' },
          { type: 'function_call_output', call_id: 'new_call_cached', output: 'out4' },
        ],
      },
      'fallback',
      { reasoningByCallId },
    );

    // Prior-turn assistant messages must NOT have reasoning_content
    const oldAsst1 = translated.messages[1];
    const oldAsst2 = translated.messages[3];
    const oldAsstFinal = translated.messages[5];
    assert.equal(oldAsst1.role, 'assistant');
    assert.equal('reasoning_content' in oldAsst1, false);
    assert.equal(oldAsst2.role, 'assistant');
    assert.equal('reasoning_content' in oldAsst2, false);
    assert.equal(oldAsstFinal.role, 'assistant');
    assert.equal('reasoning_content' in oldAsstFinal, false);

    // Current-turn assistant messages MUST preserve reasoning_content (explicit + cache fallback)
    const newAsstExplicit = translated.messages[7];
    const newAsstCached = translated.messages[9];
    assert.equal(newAsstExplicit.role, 'assistant');
    assert.equal(newAsstExplicit.reasoning_content, 'current turn explicit thought');
    assert.equal(newAsstCached.role, 'assistant');
    assert.equal(newAsstCached.reasoning_content, 'cached new thought');
  });

  it('merges instructions and consecutive developer messages into a single leading system message', () => {
    const translated = responsesToChatCompletionsBody(
      {
        model: 'deepseek-chat',
        instructions: 'Base instructions',
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Dev rule 1' }] },
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Dev rule 2' }] },
          { type: 'message', role: 'user', content: 'Hello' },
        ],
      },
      'fallback',
    );

    assert.deepEqual(translated.messages, [
      { role: 'system', content: 'Base instructions\n\nDev rule 1\n\nDev rule 2' },
      { role: 'user', content: 'Hello' },
    ]);
  });

  it('remaps namespaced tool_choice and safely omits web_search tool_choice', () => {
    const tools = [
      { type: 'function', name: 'plain_tool', parameters: { type: 'object' } },
      {
        type: 'namespace',
        name: 'okf',
        tools: [{ type: 'function', name: 'knowledge_search', parameters: { type: 'object' } }],
      },
      { type: 'web_search' },
    ];

    const explicitNs = responsesToChatCompletionsBody(
      {
        model: 'm1',
        input: 'hi',
        tools,
        tool_choice: { type: 'function', name: 'knowledge_search', namespace: 'okf' },
      },
      'fallback',
    );
    assert.deepEqual(explicitNs.tool_choice, {
      type: 'function',
      function: { name: 'okf__knowledge_search' },
    });
    assert.equal(
      explicitNs.tools.some((t) => t.function?.name === 'web_search'),
      false,
    );

    const implicitUniqueNs = responsesToChatCompletionsBody(
      {
        model: 'm1',
        input: 'hi',
        tools,
        tool_choice: { type: 'function', name: 'knowledge_search' },
      },
      'fallback',
    );
    assert.deepEqual(implicitUniqueNs.tool_choice, {
      type: 'function',
      function: { name: 'okf__knowledge_search' },
    });

    const webSearchChoice = responsesToChatCompletionsBody(
      {
        model: 'm1',
        input: 'hi',
        tools,
        tool_choice: { type: 'web_search' },
      },
      'fallback',
    );
    assert.equal('tool_choice' in webSearchChoice, false);

    const webSearchPreviewChoice = responsesToChatCompletionsBody(
      {
        model: 'm1',
        input: 'hi',
        tools,
        tool_choice: { type: 'web_search_preview' },
      },
      'fallback',
    );
    assert.equal('tool_choice' in webSearchPreviewChoice, false);
  });

  it('produces no reasoning item and no reasoning_content when upstream omits or sends empty reasoning_content', async () => {
    const upstreamRequests = [];
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        upstreamRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const sse = [
          { choices: [{ delta: { reasoning_content: '' } }] },
          { choices: [{ delta: { reasoning: '' } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'call_empty_r', type: 'function', function: { name: 'ping', arguments: '{}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ]
          .map((c) => `data: ${JSON.stringify(c)}\n\n`)
          .join('') + 'data: [DONE]\n\n';
        res.end(sse);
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
      },
    });

    try {
      const r1 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ model: 'm1', input: 'ping' }),
      });
      const events1 = (await r1.text())
        .split('\n\n')
        .filter((b) => b.trim())
        .map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data:')).slice(5).trim()));
      const completed1 = events1.find((e) => e.type === 'response.completed');
      assert.ok(completed1);
      assert.equal(completed1.response.output.some((item) => item.type === 'reasoning'), false);

      // Replay output + tool result
      const r2 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          model: 'm1',
          input: [
            { type: 'message', role: 'user', content: 'ping' },
            ...completed1.response.output,
            { type: 'function_call_output', call_id: 'call_empty_r', output: 'pong' },
          ],
        }),
      });
      await r2.text();

      assert.equal(upstreamRequests.length, 2);
      const assistantMsg = upstreamRequests[1].messages.find((m) => m.role === 'assistant');
      assert.ok(assistantMsg);
      assert.equal('reasoning_content' in assistantMsg, false);
    } finally {
      await bridge.close();
      upstream.closeAllConnections();
      await new Promise((r) => upstream.close(r));
    }
  });

  it('round-trips reasoning_content via encrypted_content, fallback call_id cache, and non-streaming JSON responses', async () => {
    const upstreamRequests = [];
    const exactReasoning = '  Deep thought:\n1. Call lookup\n2. Inspect result  ';
    const nonStreamReasoning = 'Non-stream\n  exact reasoning  ';
    let callCount = 0;

    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        upstreamRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        callCount += 1;

        if (callCount === 1) {
          // Streaming reasoning_content + tool_call
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const parts = [
            { choices: [{ delta: { reasoning_content: exactReasoning.slice(0, 15) } }] },
            { choices: [{ delta: { reasoning_content: exactReasoning.slice(15) } }] },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [{ index: 0, id: 'call_rt_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            },
          ];
          res.end(parts.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n');
          return;
        }

        if (callCount === 5) {
          // Non-streaming JSON response with reasoning_content
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    reasoning_content: nonStreamReasoning,
                    content: 'Done!',
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
            }),
          );
          return;
        }

        // Subsequent calls return simple assistant text
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const bridge = await createBridgeServer({
      defaultConfig: {
        base_url: `http://127.0.0.1:${upstreamPort}/v1`,
        api_key: '',
        model: 'deepseek-chat',
        wire_mode: 'chat_bridge',
      },
    });

    const parseSse = (raw) =>
      raw
        .split('\n\n')
        .filter((b) => b.trim())
        .map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data:')).slice(5).trim()));

    try {
      // 1. Initial call streams reasoning_content + tool_call
      const res1 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ model: 'deepseek-chat', input: 'Find a' }),
      });
      const events1 = parseSse(await res1.text());
      const completed1 = events1.find((e) => e.type === 'response.completed');
      assert.ok(completed1);
      const reasoningItem = completed1.response.output.find((o) => o.type === 'reasoning');
      assert.ok(reasoningItem);
      assert.equal(reasoningItem.encrypted_content, exactReasoning);

      // 2. Client replays full output (including reasoning item) + function_call_output
      const res2 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          model: 'deepseek-chat',
          input: [
            { type: 'message', role: 'user', content: 'Find a' },
            ...completed1.response.output,
            { type: 'function_call_output', call_id: 'call_rt_1', output: 'found' },
          ],
        }),
      });
      await res2.text();
      assert.equal(upstreamRequests[1].messages[1].reasoning_content, exactReasoning);

      // 3. Fallback cache: client omits reasoning item when replaying function_call + output
      const onlyToolCalls = completed1.response.output.filter((o) => o.type !== 'reasoning');
      const res3 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          model: 'deepseek-chat',
          input: [
            { type: 'message', role: 'user', content: 'Find a' },
            ...onlyToolCalls,
            { type: 'function_call_output', call_id: 'call_rt_1', output: 'found' },
          ],
        }),
      });
      await res3.text();
      assert.equal(upstreamRequests[2].messages[1].reasoning_content, exactReasoning);

      // 4. New user turn clears cached reasoning_content from prior turn
      const res4 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          model: 'deepseek-chat',
          input: [
            { type: 'message', role: 'user', content: 'Find a' },
            ...onlyToolCalls,
            { type: 'function_call_output', call_id: 'call_rt_1', output: 'found' },
            { type: 'message', role: 'assistant', content: 'Here is a' },
            { type: 'message', role: 'user', content: 'Now find b' },
          ],
        }),
      });
      await res4.text();
      assert.equal('reasoning_content' in upstreamRequests[3].messages[1], false);

      // 5. Non-streaming JSON upstream response preserves encrypted_content
      const res5 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ model: 'deepseek-chat', input: 'Summarize' }),
      });
      const events5 = parseSse(await res5.text());
      const completed5 = events5.find((e) => e.type === 'response.completed');
      assert.ok(completed5);
      const nsReasoning = completed5.response.output.find((o) => o.type === 'reasoning');
      assert.ok(nsReasoning);
      assert.equal(nsReasoning.encrypted_content, nonStreamReasoning);
    } finally {
      await bridge.close();
      upstream.closeAllConnections();
      await new Promise((r) => upstream.close(r));
    }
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

describe('app-server.mjs 0.2.0 metadata enrichment', () => {
  it('formatTaskLabel collapses whitespace/control chars and truncates cleanly to ~64 chars', () => {
    assert.equal(formatTaskLabel(''), 'relay worker');
    assert.equal(formatTaskLabel('   \n\t  '), 'relay worker');
    assert.equal(formatTaskLabel('Audit\nauth\x00   flow\tin plugins/relay'), 'Audit auth flow in plugins/relay');
    const longTask = 'Investigate performance regression across all worker orchestration modules in the repository right now';
    const label = formatTaskLabel(longTask, 64);
    assert.ok(label.length <= 64);
    assert.ok(label.endsWith('…'));
  });

  it('formatStepLabel produces human-readable step labels and never emits raw agentMessage', () => {
    assert.equal(formatStepLabel({ type: 'commandExecution', command: ['/bin/bash', '-lc', 'ls plugins/'] }), 'bash: ls plugins/');
    assert.equal(formatStepLabel({ type: 'commandExecution', command: 'bash -lc "git status"' }), 'bash: git status');
    assert.equal(formatStepLabel({ type: 'mcpToolCall', server: 'okf', tool: 'search' }), 'mcp: okf/search');
    assert.equal(formatStepLabel({ type: 'dynamicToolCall', tool: 'ask_boss' }), 'ask_boss: waiting');
    assert.equal(formatStepLabel({ type: 'dynamicToolCall', tool: 'mcp_okf__knowledge_search' }), 'mcp: okf/knowledge_search');
    assert.equal(formatStepLabel({ type: 'dynamicToolCall', tool: 'mcp_call_tool', arguments: { server: 'okf', tool: 'read' } }), 'mcp: okf/read');
    assert.equal(formatStepLabel({ type: 'fileChange', path: 'src/router.ts' }), 'edit: src/router.ts');
    assert.equal(formatStepLabel({ type: 'reasoning' }), 'thinking...');
    assert.equal(formatStepLabel({ type: 'agentMessage' }), 'writing answer...');
    assert.notEqual(formatStepLabel({ type: 'agentMessage' }), 'agentMessage');
    assert.equal(formatStepLabel({ type: 'userMessage' }), null);
  });

  it('normalizeUsage extracts total/input/output/cached tokens across nested and flat shapes', () => {
    assert.equal(normalizeUsage(null), null);
    assert.deepEqual(
      normalizeUsage({
        total: { totalTokens: 24000, inputTokens: 20000, outputTokens: 4000, cachedInputTokens: 12000 },
      }),
      { total_tokens: 24000, input_tokens: 20000, output_tokens: 4000, cached_tokens: 12000 },
    );
    assert.deepEqual(
      normalizeUsage({
        input_tokens: 1000,
        output_tokens: 250,
        input_tokens_details: { cached_tokens: 400 },
      }),
      { total_tokens: 1250, input_tokens: 1000, output_tokens: 250, cached_tokens: 400 },
    );
  });

  it('sanitizeJobSnapshot and subscribe events include label, model, active_step_label, tool_calls, and normalized usage with secrets redacted', async () => {
    const tmp = makeTmpDir('relay-meta-');
    const cfg = resolveConfig(
      {
        state_dir: path.join(tmp, 'state'),
        base_url: 'http://127.0.0.1:1/v1',
        api_key: 'top-secret-xyz',
        model: 'qwen3-coder-next',
      },
      { HOME: tmp },
    );
    const fakeBridge = {
      baseUrl: 'http://127.0.0.1:1',
      port: 1,
      token: 'bridge-tok-999',
      registerRoute: () => 'http://127.0.0.1:1/r',
      unregisterRoute: () => {},
      bindThread: () => {},
      unbindThread: () => {},
    };
    const manager = new RelayJobManager({ config: cfg, bridge: fakeBridge, env: { HOME: tmp } });
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method) => {
      if (method === 'thread/start') return { thread: { id: 'thr_meta_1' } };
      if (method === 'turn/start') return { turn: { id: 'turn_meta_1' } };
      return {};
    };

    const events = [];
    const unsub = manager.subscribe({ onEvent: (ev) => events.push(ev) });
    try {
      const started = await manager.start({
        prompt: 'Inspect plugins/relay with top-secret-xyz',
        cwd: tmp,
        read_only: true,
      });

      // Emit commandExecution start + complete, tokenUsage, agentMessage start/delta/complete, and turn/completed.
      manager._handleNotification({
        method: 'item/started',
        params: {
          threadId: 'thr_meta_1',
          turnId: 'turn_meta_1',
          item: { id: 'cmd_1', type: 'commandExecution', command: ['bash', '-lc', 'ls plugins/'] },
        },
      });
      manager._handleNotification({
        method: 'item/completed',
        params: {
          threadId: 'thr_meta_1',
          turnId: 'turn_meta_1',
          item: { id: 'cmd_1', type: 'commandExecution', status: 'completed', exitCode: 0, durationMs: 85 },
        },
      });
      manager._handleNotification({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr_meta_1',
          tokenUsage: { total: { totalTokens: 1500, inputTokens: 1200, outputTokens: 300, cachedInputTokens: 600 } },
        },
      });
      manager._handleNotification({
        method: 'item/started',
        params: {
          threadId: 'thr_meta_1',
          turnId: 'turn_meta_1',
          item: { id: 'msg_1', type: 'agentMessage' },
        },
      });
      const midSnap = manager.status(started.job_id);
      assert.equal(midSnap.active_step_label, 'writing answer...');
      assert.equal(midSnap.model, 'qwen3-coder-next');
      assert.equal(midSnap.label, 'Inspect plugins/relay with <redacted>');
      assert.deepEqual(midSnap.usage, { total_tokens: 1500, input_tokens: 1200, output_tokens: 300, cached_tokens: 600 });
      assert.equal(midSnap.tool_calls.length, 1);
      assert.equal(midSnap.tool_calls[0].tool, 'ls plugins/');
      assert.equal(midSnap.tool_calls[0].exit_code, 0);
      assert.equal(midSnap.tool_calls[0].duration_ms, 85);

      manager._handleNotification({
        method: 'item/completed',
        params: {
          threadId: 'thr_meta_1',
          turnId: 'turn_meta_1',
          item: { id: 'msg_1', type: 'agentMessage', text: 'All good' },
        },
      });
      manager._handleNotification({
        method: 'turn/completed',
        params: {
          threadId: 'thr_meta_1',
          turn: { id: 'turn_meta_1', status: 'completed' },
        },
      });

      const stepStarted = events.find((e) => e.type === 'job.step' && e.phase === 'started' && e.item_id === 'cmd_1');
      assert.equal(stepStarted?.active_step_label, 'bash: ls plugins/');
      assert.equal(stepStarted?.model, 'qwen3-coder-next');
      assert.equal(stepStarted?.label, 'Inspect plugins/relay with <redacted>');

      const msgStarted = events.find((e) => e.type === 'job.step' && e.phase === 'started' && e.item_id === 'msg_1');
      assert.equal(msgStarted?.active_step_label, 'writing answer...');

      const doneEv = events.find((e) => e.type === 'job.done');
      assert.equal(doneEv?.label, 'Inspect plugins/relay with <redacted>');
      assert.equal(doneEv?.model, 'qwen3-coder-next');
      assert.deepEqual(doneEv?.usage, { total_tokens: 1500, input_tokens: 1200, output_tokens: 300, cached_tokens: 600 });
      assert.equal(doneEv?.tool_calls?.length, 1);

      // Verify ask_boss pending_question & event, plus active_tool redaction in app-server.mjs.
      manager._handleNotification({
        method: 'item/started',
        params: {
          threadId: 'thr_meta_1',
          turnId: 'turn_meta_1',
          item: { id: 'cmd_secret', type: 'commandExecution', command: ['bash', '-lc', 'curl -H top-secret-xyz https://api.example.invalid'] },
        },
      });
      const secretSnap = manager.status(started.job_id);
      assert.equal(secretSnap.active_tool.includes('top-secret-xyz'), false);
      assert.equal(secretSnap.active_step_label.includes('top-secret-xyz'), false);

      manager._handleServerRequest({
        id: 77,
        method: 'item/tool/call',
        params: {
          threadId: 'thr_meta_1',
          turnId: 'turn_meta_1',
          callId: 'call_sec_1',
          tool: 'ask_boss',
          arguments: { question: 'Use key top-secret-xyz?' },
        },
      });
      const askSnap = manager.status(started.job_id);
      assert.equal(askSnap.pending_question, 'Use key <redacted>?');
      const askEv = events.find((e) => e.type === 'job.ask_boss');
      assert.equal(askEv?.question, 'Use key <redacted>?');
    } finally {
      unsub();
      await manager.shutdown();
    }
  });

  it('fails closed on RelayJobManager.start() and bridge requests when base_url is unset (both chat_bridge and responses)', async () => {
    const tmp = makeTmpDir('relay-unconfigured-');
    const cfg = resolveConfig({}, { HOME: tmp });
    assert.equal(cfg.base_url, '');

    const bridge = await createBridgeServer({ defaultConfig: cfg });
    try {
      for (const wireMode of ['chat_bridge', 'responses']) {
        const routeUrl = bridge.registerRoute(`rt-${wireMode}`, { ...cfg, wire_mode: wireMode });
        const res = await fetch(`${routeUrl}/responses`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${bridge.token}`,
          },
          body: JSON.stringify({ model: 'm', input: 'hi' }),
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.match(body.error.message, /base_url is not configured/);
      }

      const manager = new RelayJobManager({ config: cfg, bridge, env: { HOME: tmp } });
      await assert.rejects(
        () => manager.start({ prompt: 'Should fail without base_url' }),
        /base_url is not configured/,
      );
      await manager.shutdown();
    } finally {
      await bridge.close();
    }
  });
});

describe('multi-model catalog (config.mjs + app-server.mjs)', () => {
  it('validates model names, entries, unknown keys, and fail-closed non-object models config', () => {
    assert.deepEqual(SUPPORTED_MODEL_ENTRY_KEYS, [
      'model',
      'description',
      'base_url',
      'api_key',
      'api_key_file',
      'wire_mode',
      'reasoning_effort',
      'max_concurrent',
    ]);

    assert.equal(validateModelName(' fast '), 'fast');
    assert.throws(() => validateModelName(''), /must not be empty/);
    assert.throws(() => validateModelName('   '), /must not be empty/);
    assert.throws(() => validateModelName('bad\nname'), /control characters/);
    assert.throws(() => validateModelName('bad\0name'), /control characters/);
    assert.throws(() => validateModelName('x'.repeat(129)), /<= 128/);
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(() => validateModelName(reserved), /reserved property name/);
    }
    const rawProtoCfg = JSON.parse('{"models":{"__proto__":{"api_key":"proto-secret-123"}}}');
    const safeRedacted = redactFileConfig(rawProtoCfg);
    assert.equal(Object.getPrototypeOf(safeRedacted.models), null);
    assert.equal(safeRedacted.models['__proto__'].api_key, REDACTED_VALUE);
    assert.equal(({}).api_key, undefined);

    const minimal = validateModelEntry('qwen-local', { description: 'Local coding model' });
    assert.deepEqual(minimal, {
      name: 'qwen-local',
      model: 'qwen-local',
      description: 'Local coding model',
    });

    const full = validateModelEntry('deep', {
      model: 'gpt-5.4',
      description: 'Complex architecture & reviews',
      base_url: 'https://api.example.com/v1/',
      api_key: '  profile-tok-deep  ',
      api_key_file: '/tmp/deep.key',
      wire_mode: 'responses',
    });
    assert.deepEqual(full, {
      name: 'deep',
      model: 'gpt-5.4',
      description: 'Complex architecture & reviews',
      base_url: 'https://api.example.com/v1',
      api_key: 'profile-tok-deep',
      api_key_file: '/tmp/deep.key',
      wire_mode: 'responses',
    });

    assert.throws(() => validateModelEntry('bad', null), /expected a JSON object/);
    assert.throws(() => validateModelEntry('bad', []), /expected a JSON object/);
    assert.throws(() => validateModelEntry('bad', { description: 'ok', extra_field: 1 }), /Unknown key "extra_field"/);
    assert.throws(() => validateModelEntry('bad', { model: 'm1' }), /Invalid description/);
    assert.throws(() => validateModelEntry('bad', { description: '   ' }), /must not be empty/);
    assert.throws(() => validateModelEntry('bad', { description: 'line1\nline2' }), /single-line/);
    assert.throws(() => validateModelEntry('bad', { description: 'ok', model: '' }), /must not be empty/);
    assert.throws(() => validateModelEntry('bad', { description: 'ok', base_url: 'ftp://bad.example.invalid' }), /Unsupported base_url/);
    assert.throws(() => validateModelEntry('bad', { description: 'ok', wire_mode: 'grpc' }), /Invalid wire_mode/);
    assert.throws(
      () => validateModelEntry('bad', { description: 'ok', api_key: 'sec-part-1\nsec-part-2' }),
      (err) => err instanceof Error && /single-line/.test(err.message) && !err.message.includes('sec-part-1'),
    );

    assert.deepEqual(normalizeModelsCatalog(undefined), {});
    for (const badModels of [null, [], 'fast', 42, true]) {
      assert.throws(() => normalizeModelsCatalog(badModels), /Invalid models config/);
    }

    const catalog = normalizeModelsCatalog({
      fast: { model: 'gpt-5.4-mini', description: 'Fast model' },
    });
    assert.equal(resolveModelProfile(catalog, 'fast')?.model, 'gpt-5.4-mini');
    assert.equal(resolveModelProfile(catalog, 'unknown'), null);
    assert.equal(resolveModelProfile(catalog, 'toString'), null);
    assert.equal(resolveModelProfile(catalog, ''), null);
  });

  it('enforces exact precedence: flag > model_profile > env > config_file > default, including per-model api_key_file', () => {
    const tmp = makeTmpDir('relay-models-prec-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'local.key'), 'local-file-secret-99\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        api_key: 'top-level-secret-11',
        model: 'fast',
        wire_mode: 'chat_bridge',
        models: {
          fast: {
            model: 'gpt-5.4-mini',
            description: 'Fast default model',
          },
          deep: {
            model: 'gpt-5.4',
            description: 'Deep reasoning model',
            wire_mode: 'responses',
            api_key: 'deep-profile-secret-22',
          },
          local: {
            model: 'qwen3-coder',
            description: 'Local zero-cost model',
            base_url: 'http://127.0.0.1:8000/v1',
            api_key_file: './local.key',
            wire_mode: 'responses',
          },
          missingkey: {
            description: 'Broken key file profile',
            api_key_file: './does-not-exist.key',
          },
        },
      }),
      { mode: 0o600 },
    );

    const baseEnv = {
      HOME: tmp,
      RELAY_BASE_URL: 'https://env.example.invalid/v1',
      RELAY_API_KEY: 'env-secret-33',
      RELAY_WIRE_MODE: 'chat_bridge',
    };

    // Default model ("fast") resolves alias to upstream model ID and falls back to env for unset profile fields.
    const dFast = resolveConfigWithDetails({}, baseEnv);
    assert.equal(dFast.config.model, 'gpt-5.4-mini');
    assert.equal(dFast.config.model_profile, 'fast');
    assert.equal(dFast.sources.model, 'config_file');
    assert.equal(dFast.config.base_url, 'https://env.example.invalid/v1');
    assert.equal(dFast.sources.base_url, 'env:RELAY_BASE_URL');
    assert.equal(dFast.config.api_key, 'env-secret-33');
    assert.equal(dFast.sources.api_key, 'env:RELAY_API_KEY');
    assert.equal(dFast.config.wire_mode, 'chat_bridge');
    assert.equal(dFast.sources.wire_mode, 'env:RELAY_WIRE_MODE');

    // Profile fields ("local") beat env and top-level config, including relative api_key_file.
    const dLocal = resolveConfigWithDetails({ model: 'local' }, baseEnv);
    assert.equal(dLocal.config.model, 'qwen3-coder');
    assert.equal(dLocal.config.model_profile, 'local');
    assert.equal(dLocal.sources.model, 'flag');
    assert.equal(dLocal.config.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(dLocal.sources.base_url, 'model_profile');
    assert.equal(dLocal.config.api_key, 'local-file-secret-99');
    assert.equal(dLocal.sources.api_key, 'model_profile:api_key_file');
    assert.equal(dLocal.config.wire_mode, 'responses');
    assert.equal(dLocal.sources.wire_mode, 'model_profile');

    // Explicit flags beat model_profile.
    const dFlagOverride = resolveConfigWithDetails(
      {
        model: 'local',
        base_url: 'http://127.0.0.1:9100/v1',
        api_key: 'flag-secret-44',
        wire_mode: 'chat_bridge',
      },
      baseEnv,
    );
    assert.equal(dFlagOverride.config.model, 'qwen3-coder');
    assert.equal(dFlagOverride.config.model_profile, 'local');
    assert.equal(dFlagOverride.config.base_url, 'http://127.0.0.1:9100/v1');
    assert.equal(dFlagOverride.sources.base_url, 'flag');
    assert.equal(dFlagOverride.config.api_key, 'flag-secret-44');
    assert.equal(dFlagOverride.sources.api_key, 'flag');
    assert.equal(dFlagOverride.config.wire_mode, 'chat_bridge');
    assert.equal(dFlagOverride.sources.wire_mode, 'flag');

    // Raw unlisted model ID passes through without matching a profile.
    const dRaw = resolveConfigWithDetails({ model: 'custom-raw-id' }, { HOME: tmp });
    assert.equal(dRaw.config.model, 'custom-raw-id');
    assert.equal(dRaw.config.model_profile, null);
    assert.equal(dRaw.config.base_url, 'https://api.example.com/v1');
    assert.equal(dRaw.sources.base_url, 'config_file');
    assert.equal(dRaw.config.api_key, 'top-level-secret-11');
    assert.equal(dRaw.sources.api_key, 'config_file');

    // Missing per-model api_key_file fails closed by default, tolerated when tolerateMissingKeyFile=true.
    assert.throws(
      () => resolveConfigWithDetails({ model: 'missingkey' }, { HOME: tmp }),
      /Failed to read api_key_file/,
    );
    const dTol = resolveConfigWithDetails({ model: 'missingkey' }, { HOME: tmp }, { tolerateMissingKeyFile: true });
    assert.equal(dTol.config.api_key, '');
    assert.equal(dTol.sources.api_key, 'model_profile:api_key_file_error');
    assert.match(dTol.api_key_error || '', /Failed to read api_key_file/);

    // Backward compatibility: config without models continues to resolve cleanly.
    const tmpLegacy = makeTmpDir('relay-legacy-');
    const legacyHome = path.join(tmpLegacy, '.junk-drawer', 'relay');
    fs.mkdirSync(legacyHome, { recursive: true });
    fs.writeFileSync(
      path.join(legacyHome, 'config.json'),
      JSON.stringify({ base_url: 'https://api.example.com/v1', model: 'legacy-m1' }),
    );
    const dLegacy = resolveConfigWithDetails({}, { HOME: tmpLegacy });
    assert.equal(dLegacy.config.model, 'legacy-m1');
    assert.equal(dLegacy.config.model_profile, null);
    assert.deepEqual(dLegacy.config.models, []);
    assert.equal(redactConfig(dLegacy.config).models_count, 0);
  });

  it('redacts nested models[name].api_key, collects all secrets, and formats secret-free prompt catalog', () => {
    const fileCfg = {
      base_url: 'https://api.example.com/v1',
      api_key: 'top-secret-aaa',
      model: 'fast',
      models: {
        fast: {
          model: 'gpt-5.4-mini',
          description: 'Fast and cheap for search, simple fixes, tests',
          api_key: 'fast-secret-bbb',
        },
        deep: {
          model: 'gpt-5.4',
          description: 'Architecture, complex debugging, reviews',
          wire_mode: 'responses',
        },
        local: {
          model: 'local',
          description: 'Local model for zero-cost refactoring',
          base_url: 'http://127.0.0.1:8000/v1',
          api_key_file: '/tmp/local.key',
        },
      },
    };

    const redactedFile = redactFileConfig(fileCfg);
    assert.equal(redactedFile.api_key, REDACTED_VALUE);
    assert.equal(redactedFile.models.fast.api_key, REDACTED_VALUE);
    assert.equal(redactedFile.models.local.api_key_file, '/tmp/local.key');
    assert.equal(JSON.stringify(redactedFile).includes('fast-secret-bbb'), false);

    const catalog = normalizeModelsCatalog(fileCfg.models);
    const redactedCatalog = redactModelsCatalog(catalog, 'fast');
    assert.equal(redactedCatalog.length, 3);
    assert.equal(redactedCatalog[0].is_default, true);
    assert.equal(redactedCatalog[0].api_key_configured, true);
    assert.equal('api_key' in redactedCatalog[0], false);
    assert.equal(redactedCatalog[2].api_key_configured, true);
    assert.equal(redactedCatalog[2].api_key_file, '/tmp/local.key');

    const secrets = collectConfigSecrets({ config: { api_key: 'resolved-sec-ccc' }, fileCfg, modelsCatalog: catalog }, { RELAY_API_KEY: 'env-sec-ddd' });
    assert.equal(secrets.has('top-secret-aaa'), true);
    assert.equal(secrets.has('fast-secret-bbb'), true);
    assert.equal(secrets.has('resolved-sec-ccc'), true);
    assert.equal(secrets.has('env-sec-ddd'), true);

    assert.equal(formatModelsCatalogForPrompt({}, ''), '');
    const promptText = formatModelsCatalogForPrompt(catalog, 'fast');
    assert.equal(
      promptText,
      [
        'Configured relay models (pass `model` as alias or raw ID; default: fast):',
        '- fast (default) [gpt-5.4-mini]: Fast and cheap for search, simple fixes, tests',
        '- deep [gpt-5.4] (responses): Architecture, complex debugging, reviews',
        '- local (custom endpoint): Local model for zero-cost refactoring',
      ].join('\n'),
    );
    assert.equal(promptText.includes('fast-secret-bbb'), false);
    assert.equal(promptText.includes('/tmp/local.key'), false);
    assert.equal(promptText.includes('127.0.0.1:8000'), false);
    assert.equal(promptText.includes('KEY'), false);
  });

  it('RelayJobManager.start resolves model profile without daemon-startup shadowing and redacts per-model secrets', async () => {
    const tmp = makeTmpDir('relay-mgr-models-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        api_key: 'startup-top-secret',
        model: 'fast',
        wire_mode: 'chat_bridge',
        models: {
          fast: {
            model: 'gpt-5.4-mini',
            description: 'Fast model',
          },
          local: {
            model: 'qwen3-coder',
            description: 'Local endpoint model',
            base_url: 'http://127.0.0.1:9200/v1',
            api_key: 'local-profile-secret',
            wire_mode: 'responses',
          },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp };
    const startupCfg = resolveConfig({}, env);
    assert.equal(startupCfg.base_url, 'https://api.example.com/v1');
    assert.equal(startupCfg.model, 'gpt-5.4-mini');

    const registeredRoutes = [];
    const fakeBridge = {
      baseUrl: 'http://127.0.0.1:1',
      port: 1,
      token: 'bridge-tok-001',
      registerRoute: (id, routeCfg) => {
        registeredRoutes.push({ id, routeCfg });
        return `http://127.0.0.1:1/r/${id}`;
      },
      unregisterRoute: () => {},
      bindThread: () => {},
      unbindThread: () => {},
    };

    const manager = new RelayJobManager({ config: startupCfg, bridge: fakeBridge, env });
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method) => {
      if (method === 'thread/start') return { thread: { id: `thr_${registeredRoutes.length}` } };
      if (method === 'turn/start') return { turn: { id: `turn_${registeredRoutes.length}` } };
      return {};
    };

    try {
      const started = await manager.start({
        prompt: 'Refactor with local-profile-secret',
        cwd: tmp,
        model: 'local',
        read_only: true,
      });

      assert.equal(registeredRoutes.length, 1);
      assert.equal(registeredRoutes[0].routeCfg.model, 'qwen3-coder');
      assert.equal(registeredRoutes[0].routeCfg.base_url, 'http://127.0.0.1:9200/v1');
      assert.equal(registeredRoutes[0].routeCfg.api_key, 'local-profile-secret');
      assert.equal(registeredRoutes[0].routeCfg.wire_mode, 'responses');

      const snap = manager.status(started.job_id);
      assert.equal(snap.model, 'qwen3-coder');
      assert.equal(snap.base_url, 'http://127.0.0.1:9200/v1');
      assert.equal(snap.wire_mode, 'responses');
      assert.equal(snap.label.includes('local-profile-secret'), false);
      assert.equal(snap.label, 'Refactor with <redacted>');
    } finally {
      await manager.shutdown();
    }
  });

  it('prevents double model-alias resolution when model_resolved=true and collects non-active api_key_file secrets', async () => {
    const tmp = makeTmpDir('relay-double-alias-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    const inactiveKeyPath = path.join(relayHome, 'inactive.key');
    fs.writeFileSync(inactiveKeyPath, 'inactive-file-secret-777\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://api.example.com/v1',
        model: 'local',
        wire_mode: 'chat_bridge',
        models: {
          local: {
            model: 'qwen3-coder',
            description: 'Local endpoint',
            base_url: 'http://127.0.0.1:8000/v1',
          },
          'qwen3-coder': {
            model: 'openrouter/qwen3',
            description: 'Remote fallback',
            api_key: 'othersecret999',
            wire_mode: 'responses',
          },
          inactive: {
            description: 'Inactive profile with key file',
            api_key_file: './inactive.key',
          },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp };
    const cliDetails = resolveConfigWithDetails({ model: 'local' }, env);
    assert.equal(cliDetails.config.model, 'qwen3-coder');
    assert.equal(cliDetails.config.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(cliDetails.config.api_key, '');
    assert.equal(cliDetails.config.wire_mode, 'chat_bridge');

    // collectConfigSecrets collects non-active model's api_key_file secret.
    const collected = collectConfigSecrets(cliDetails, env);
    assert.equal(collected.has('othersecret999'), true);
    assert.equal(collected.has('inactive-file-secret-777'), true);

    const startupCfg = resolveConfig({}, env);
    const registeredRoutes = [];
    const fakeBridge = {
      baseUrl: 'http://127.0.0.1:1',
      port: 1,
      token: 'bridge-tok-002',
      registerRoute: (id, routeCfg) => {
        registeredRoutes.push({ id, routeCfg });
        return `http://127.0.0.1:1/r/${id}`;
      },
      unregisterRoute: () => {},
      bindThread: () => {},
      unbindThread: () => {},
    };

    const manager = new RelayJobManager({ config: startupCfg, bridge: fakeBridge, env });
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method) => {
      if (method === 'thread/start') return { thread: { id: `thr_dbl_${registeredRoutes.length}` } };
      if (method === 'turn/start') return { turn: { id: `turn_dbl_${registeredRoutes.length}` } };
      return {};
    };

    try {
      // Simulate relayctl forwarding resolved params with model_resolved: true.
      const rpcParams = {
        prompt: 'Run local worker',
        cwd: tmp,
        read_only: true,
        base_url: cliDetails.config.base_url,
        model: cliDetails.config.model,
        model_resolved: true,
      };
      await manager.start(rpcParams);
      assert.equal(registeredRoutes.length, 1);
      assert.equal(registeredRoutes[0].routeCfg.model, 'qwen3-coder');
      assert.equal(registeredRoutes[0].routeCfg.base_url, 'http://127.0.0.1:8000/v1');
      assert.equal(registeredRoutes[0].routeCfg.api_key, '');
      assert.equal(registeredRoutes[0].routeCfg.wire_mode, 'chat_bridge');

      // Direct RPC caller without model_resolved still resolves alias "local".
      await manager.start({
        prompt: 'Direct RPC alias',
        cwd: tmp,
        read_only: true,
        model: 'local',
      });
      assert.equal(registeredRoutes.length, 2);
      assert.equal(registeredRoutes[1].routeCfg.model, 'qwen3-coder');
      assert.equal(registeredRoutes[1].routeCfg.base_url, 'http://127.0.0.1:8000/v1');
      assert.equal(registeredRoutes[1].routeCfg.api_key, '');
    } finally {
      await manager.shutdown();
    }
  });
});

describe('0.3.1 security hardening (config.mjs + app-server.mjs)', () => {
  it('enforces origin-bound api_key inheritance across flag, profile, env, and config_file', () => {
    const tmp = makeTmpDir('relay-origin-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(path.join(relayHome, 'deep.key'), 'deep-file-secret-111\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://openrouter.ai/api/v1',
        api_key: 'top-file-secret-222',
        model: 'fast',
        models: {
          fast: {
            model: 'gpt-5.4-mini',
            description: 'Default remote model',
          },
          deep: {
            model: 'gpt-5.4',
            description: 'Profile with own key file on openrouter',
            api_key_file: './deep.key',
          },
          local: {
            model: 'qwen3-coder',
            description: 'Unauthenticated local model',
            base_url: 'http://127.0.0.1:8000/v1',
          },
          local_keyed: {
            model: 'qwen3-coder-auth',
            description: 'Keyed local model',
            base_url: 'http://127.0.0.1:8000/v1',
            api_key: 'local-key-333',
          },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp, RELAY_API_KEY: 'env-secret-444' };

    assert.equal(getUrlOrigin('https://openrouter.ai/api/v1'), 'https://openrouter.ai');
    assert.equal(getUrlOrigin('http://127.0.0.1:8000/v1'), 'http://127.0.0.1:8000');
    assert.equal(getUrlOrigin('ftp://bad.example.invalid/v1'), '');
    assert.equal(getUrlOrigin('not-a-url'), '');

    // 1. Unauthenticated local profile MUST NOT inherit top-level fileCfg.api_key or env.RELAY_API_KEY!
    const dLocal = resolveConfigWithDetails({ model: 'local' }, env);
    assert.equal(dLocal.config.base_url, 'http://127.0.0.1:8000/v1');
    assert.equal(dLocal.config.api_key, '');
    assert.equal(dLocal.sources.api_key, 'none');

    // 2. --base-url overriding to a different origin MUST NOT leak top-level or env api_key!
    const dFlagOther = resolveConfigWithDetails({ base_url: 'https://other.example.invalid/v1' }, env);
    assert.equal(dFlagOther.config.base_url, 'https://other.example.invalid/v1');
    assert.equal(dFlagOther.config.api_key, '');
    assert.equal(dFlagOther.sources.api_key, 'none');

    // 3. --base-url overriding a keyed profile to a different origin MUST NOT leak profile api_key or api_key_file!
    const dFlagProfileOther = resolveConfigWithDetails(
      { model: 'local_keyed', base_url: 'https://other.example.invalid/v1' },
      env,
    );
    assert.equal(dFlagProfileOther.config.api_key, '');
    assert.equal(dFlagProfileOther.sources.api_key, 'none');

    const dFlagDeepOther = resolveConfigWithDetails(
      { model: 'deep', base_url: 'https://other.example.invalid/v1' },
      env,
    );
    assert.equal(dFlagDeepOther.config.api_key, '');
    assert.equal(dFlagDeepOther.sources.api_key, 'none');

    // 4. --base-url on the SAME origin DOES preserve profile / top-level api_key.
    const dFlagSameLocal = resolveConfigWithDetails(
      { model: 'local_keyed', base_url: 'http://127.0.0.1:8000/v2' },
      env,
    );
    assert.equal(dFlagSameLocal.config.api_key, 'local-key-333');
    assert.equal(dFlagSameLocal.sources.api_key, 'model_profile');

    const dFlagSameTop = resolveConfigWithDetails(
      { model: 'fast', base_url: 'https://openrouter.ai/api/v2' },
      env,
    );
    assert.equal(dFlagSameTop.config.api_key, 'env-secret-444');
    assert.equal(dFlagSameTop.sources.api_key, 'env:RELAY_API_KEY');

    // 5. Explicit options.api_key ALWAYS wins even on a different origin.
    const dFlagExplicitKey = resolveConfigWithDetails(
      { model: 'local_keyed', base_url: 'https://other.example.invalid/v1', api_key: 'explicit-flag-key-555' },
      env,
    );
    assert.equal(dFlagExplicitKey.config.api_key, 'explicit-flag-key-555');
    assert.equal(dFlagExplicitKey.sources.api_key, 'flag');

    // 6. When topLevelBaseUrl is empty, neither --base-url nor profile.base_url inherits top-level/env api_key.
    const tmpEmptyTop = makeTmpDir('relay-origin-empty-');
    const rh2 = path.join(tmpEmptyTop, '.junk-drawer', 'relay');
    fs.mkdirSync(rh2, { recursive: true });
    fs.writeFileSync(
      path.join(rh2, 'config.json'),
      JSON.stringify({
        api_key: 'unbound-top-secret',
        models: {
          local: {
            description: 'Local model without top-level base_url',
            base_url: 'http://127.0.0.1:8000/v1',
          },
        },
      }),
      { mode: 0o600 },
    );
    const dEmptyProfile = resolveConfigWithDetails(
      { model: 'local' },
      { HOME: tmpEmptyTop, RELAY_API_KEY: 'unbound-env-secret' },
    );
    assert.equal(dEmptyProfile.config.api_key, '');
    assert.equal(dEmptyProfile.sources.api_key, 'none');

    const dEmptyFlag = resolveConfigWithDetails(
      { base_url: 'https://other.example.invalid/v1' },
      { HOME: tmpEmptyTop, RELAY_API_KEY: 'unbound-env-secret' },
    );
    assert.equal(dEmptyFlag.config.api_key, '');
    assert.equal(dEmptyFlag.sources.api_key, 'none');

    // 7. RELAY_BASE_URL overriding fileCfg.base_url to a different origin MUST NOT leak profile api_key / api_key_file
    // when the profile has no own base_url; same-origin RELAY_BASE_URL or unset fileCfg.base_url DOES allow it.
    const dEnvOtherOrigin = resolveConfigWithDetails(
      { model: 'deep' },
      { HOME: tmp, RELAY_BASE_URL: 'https://other.example.invalid/v1' },
    );
    assert.equal(dEnvOtherOrigin.config.base_url, 'https://other.example.invalid/v1');
    assert.equal(dEnvOtherOrigin.config.api_key, '');
    assert.equal(dEnvOtherOrigin.sources.api_key, 'none');

    const dEnvSameOrigin = resolveConfigWithDetails(
      { model: 'deep' },
      { HOME: tmp, RELAY_BASE_URL: 'https://openrouter.ai/api/v2' },
    );
    assert.equal(dEnvSameOrigin.config.api_key, 'deep-file-secret-111');
    assert.equal(dEnvSameOrigin.sources.api_key, 'model_profile:api_key_file');

    fs.writeFileSync(
      path.join(rh2, 'config.json'),
      JSON.stringify({
        models: {
          fast: {
            description: 'Fast model without file base_url',
            api_key: 'fast-unbound-secret-666',
          },
        },
      }),
      { mode: 0o600 },
    );
    const dEnvWhenFileBaseUnset = resolveConfigWithDetails(
      { model: 'fast' },
      { HOME: tmpEmptyTop, RELAY_BASE_URL: 'https://other.example.invalid/v1' },
    );
    assert.equal(dEnvWhenFileBaseUnset.config.api_key, 'fast-unbound-secret-666');
    assert.equal(dEnvWhenFileBaseUnset.sources.api_key, 'model_profile');
  });

  it('prevents cross-profile api_key and wire_mode bleed in RelayJobManager.start and enforces read_only + sandbox conflict', async () => {
    const tmp = makeTmpDir('relay-mgr-bleed-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'https://openrouter.ai/api/v1',
        api_key: 'openrouter-top-secret',
        model: 'deep',
        models: {
          deep: {
            model: 'gpt-5.4',
            description: 'Startup default with responses wire_mode',
            wire_mode: 'responses',
            api_key: 'deep-profile-secret',
          },
          local: {
            model: 'qwen3-coder',
            description: 'Local model using default chat_bridge and no key',
            base_url: 'http://127.0.0.1:8000/v1',
          },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp };
    const startupCfg = resolveConfig({}, env);
    assert.equal(startupCfg.wire_mode, 'responses');
    assert.equal(startupCfg.api_key, 'deep-profile-secret');

    const registeredRoutes = [];
    const fakeBridge = {
      baseUrl: 'http://127.0.0.1:1',
      port: 1,
      token: 'bridge-tok-003',
      registerRoute: (id, routeCfg) => {
        registeredRoutes.push({ id, routeCfg });
        return `http://127.0.0.1:1/r/${id}`;
      },
      unregisterRoute: () => {},
      bindThread: () => {},
      unbindThread: () => {},
    };

    const manager = new RelayJobManager({ config: startupCfg, bridge: fakeBridge, env });
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method) => {
      if (method === 'thread/start') return { thread: { id: `thr_b_${registeredRoutes.length}` } };
      if (method === 'turn/start') return { turn: { id: `turn_b_${registeredRoutes.length}` } };
      return {};
    };

    try {
      // 1. model_resolved=true must NEVER fall back to daemon startup api_key or wire_mode!
      await manager.start({
        prompt: 'Resolved local job',
        cwd: tmp,
        read_only: true,
        base_url: 'http://127.0.0.1:8000/v1',
        model: 'qwen3-coder',
        model_resolved: true,
      });
      assert.equal(registeredRoutes[0].routeCfg.api_key, '');
      assert.equal(registeredRoutes[0].routeCfg.wire_mode, 'chat_bridge');

      // 2. Direct RPC (model_resolved=false) selecting unauthenticated local profile must NOT inherit startup deep api_key or wire_mode!
      await manager.start({
        prompt: 'Direct local profile',
        cwd: tmp,
        read_only: true,
        model: 'local',
      });
      assert.equal(registeredRoutes[1].routeCfg.api_key, '');
      assert.equal(registeredRoutes[1].routeCfg.wire_mode, 'chat_bridge');

      // 3. Direct RPC overriding base_url to a different origin must NOT inherit daemon startup api_key!
      await manager.start({
        prompt: 'Different origin override',
        cwd: tmp,
        read_only: true,
        base_url: 'https://other.example.invalid/v1',
      });
      assert.equal(registeredRoutes[2].routeCfg.api_key, '');

      // 4. read_only: true + non-read-only sandbox must fail closed before registering routes.
      await assert.rejects(
        () => manager.start({ prompt: 'Conflict', cwd: tmp, read_only: true, sandbox: 'workspace-write' }),
        /read_only cannot be combined with sandbox "workspace-write"/,
      );
      await assert.rejects(
        () => manager.start({ prompt: 'Conflict 2', cwd: tmp, read_only: true, sandbox: 'danger-full-access' }),
        /read_only cannot be combined with sandbox "danger-full-access"/,
      );
      assert.equal(registeredRoutes.length, 3);

      // 5. read_only: true + sandbox: 'read-only' is allowed.
      const okRo = await manager.start({
        prompt: 'Consistent read-only',
        cwd: tmp,
        read_only: true,
        sandbox: 'read-only',
        model: 'local',
      });
      assert.equal(manager.status(okRo.job_id).sandbox, 'read-only');
      const roJob = manager.jobs.get(okRo.job_id);
      assert.deepEqual(roJob.mcp_servers_connected, []);
      assert.deepEqual(roJob.mcp_tools, []);
      assert.deepEqual(roJob.dynamic_tools, [{
        type: 'function',
        name: 'ask_boss',
        description:
          'Ask the orchestrator/boss a clarifying question and pause until the boss responds. Use when blocked on missing requirements, ambiguous scope, or an important decision.',
        inputSchema: {
          type: 'object',
          properties: {
            question: {
              type: 'string',
              description: 'Clear, concise question for the boss.',
            },
            context: {
              type: 'string',
              description: 'Optional brief context or candidate options.',
            },
          },
          required: ['question'],
          additionalProperties: false,
        },
      }]);
      assert.equal(manager.status(okRo.job_id).mcp_servers.length, 0);

      // Verify server request handler refuses MCP calls/lists for read-only jobs without touching hub
      let rpcResult = null;
      manager.codex.replyResult = (id, res) => { rpcResult = res; };
      manager._handleServerRequest({
        id: 999,
        method: 'item/tool/call',
        params: {
          threadId: roJob.thread_id,
          tool: 'mcp_list_tools',
          arguments: {},
        },
      });
      assert.deepEqual(rpcResult, {
        contentItems: [{ type: 'inputText', text: 'MCP tools are disabled for read-only jobs' }],
        success: false,
      });

      manager._handleServerRequest({
        id: 1000,
        method: 'item/tool/call',
        params: {
          threadId: roJob.thread_id,
          tool: 'mcp_call_tool',
          arguments: { server: 'okf', tool: 'knowledge_add' },
        },
      });
      assert.deepEqual(rpcResult, {
        contentItems: [{ type: 'inputText', text: 'MCP tools are disabled for read-only jobs' }],
        success: false,
      });
    } finally {
      await manager.shutdown();
    }
  });

  it('rejects embedded URL credentials without echoing them and strips credentials in all redaction helpers', () => {
    assert.throws(
      () => normalizeBaseUrl('https://alice:superpass@api.example.com/v1'),
      (err) =>
        err instanceof Error &&
        /embedded URL credentials are not allowed/.test(err.message) &&
        !err.message.includes('superpass') &&
        !err.message.includes('alice'),
    );
    assert.throws(
      () => normalizeBaseUrl('https://onlyuser@api.example.com/v1'),
      (err) => err instanceof Error && /embedded URL credentials/.test(err.message) && !err.message.includes('onlyuser'),
    );
    assert.throws(
      () => normalizeBaseUrl('http://alice:superpass@bad.example.invalid host/v1'),
      (err) => err instanceof Error && !err.message.includes('superpass') && !err.message.includes('alice'),
    );

    const multiAtMalformed = `${'https://'}user:s3cr3t@p@ss@bad.example.invalid host/v1`;
    const strippedMultiAt = stripUrlCredentials(multiAtMalformed);
    assert.equal(strippedMultiAt.includes('s3cr3t'), false);
    assert.equal(strippedMultiAt.includes('p@ss'), false);
    assert.equal(strippedMultiAt.includes('user'), false);
    assert.equal(strippedMultiAt, 'https://bad.example.invalid host/v1');
    assert.throws(
      () => normalizeBaseUrl(multiAtMalformed),
      (err) =>
        err instanceof Error &&
        err.message === 'Invalid base_url' &&
        !err.message.includes('s3cr3t') &&
        !err.message.includes('p@ss'),
    );

    assert.equal(stripUrlCredentials('https://alice:superpass@api.example.com/v1'), 'https://api.example.com/v1');
    assert.equal(stripUrlCredentials('https://api.example.com/v1'), 'https://api.example.com/v1');

    const redactedFile = redactFileConfig({
      base_url: 'https://alice:superpass@api.example.com/v1',
      api_key: 'tok-1234',
      models: {
        m1: {
          description: 'Model 1',
          base_url: 'https://bob:secretpw@api.example.invalid/v1',
          api_key: 'tok-5678',
        },
      },
    });
    assert.equal(Object.getPrototypeOf(redactedFile), null);
    assert.equal(redactedFile.base_url, 'https://api.example.com/v1');
    assert.equal(redactedFile.models.m1.base_url, 'https://api.example.invalid/v1');
    assert.equal(JSON.stringify(redactedFile).includes('superpass'), false);
    assert.equal(JSON.stringify(redactedFile).includes('secretpw'), false);

    const redactedCfg = redactConfig({
      base_url: 'https://alice:superpass@api.example.com/v1',
      api_key: 'tok-1234',
      max_concurrent: 4,
      wire_mode: 'chat_bridge',
    });
    assert.equal(redactedCfg.base_url, 'https://api.example.com/v1');

    const redactedCat = redactModelsCatalog({
      m1: { name: 'm1', model: 'm1', description: 'd', base_url: 'https://bob:secretpw@api.example.invalid/v1' },
    });
    assert.equal(redactedCat[0].base_url, 'https://api.example.invalid/v1');
  });

  it('rejects symlinks, directories, oversized files, and control chars in readSafeRegularFile / readConfigFile / api_key_file', () => {
    const tmp = makeTmpDir('relay-safe-file-');
    const realSecret = path.join(tmp, 'real.key');
    fs.writeFileSync(realSecret, 'valid-secret-token\n', { mode: 0o600 });
    const symSecret = path.join(tmp, 'sym.key');
    fs.symlinkSync(realSecret, symSecret);

    assert.throws(() => readSafeRegularFile(symSecret, { label: 'api_key_file' }), /Refusing to read symlink/);

    const dirPath = path.join(tmp, 'a-dir');
    fs.mkdirSync(dirPath);
    assert.throws(() => readSafeRegularFile(dirPath, { label: 'api_key_file' }), /Refusing to read non-regular file/);

    const bigKey = path.join(tmp, 'big.key');
    fs.writeFileSync(bigKey, 'a'.repeat(9000), { mode: 0o600 });
    assert.throws(() => readSafeRegularFile(bigKey, { maxBytes: 8192, label: 'api_key_file' }), /exceeds maximum size/);

    // Oversized or symlink config.json rejected by readConfigFile
    const symCfg = path.join(tmp, 'sym-config.json');
    const realCfg = path.join(tmp, 'real-config.json');
    fs.writeFileSync(realCfg, '{}', { mode: 0o600 });
    fs.symlinkSync(realCfg, symCfg);
    assert.throws(() => readConfigFile(symCfg), /Refusing to read symlink/);

    const bigCfg = path.join(tmp, 'big-config.json');
    fs.writeFileSync(bigCfg, `{"pad":"${'x'.repeat(300_000)}"}`, { mode: 0o600 });
    assert.throws(() => readConfigFile(bigCfg), /exceeds maximum size/);

    // api_key_file with control chars rejected in resolveConfigWithDetails
    const ctrlKey = path.join(tmp, 'ctrl.key');
    fs.writeFileSync(ctrlKey, 'good-part\x1b[31mbad-part\n', { mode: 0o600 });
    const rh = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(rh, { recursive: true });
    fs.writeFileSync(
      path.join(rh, 'config.json'),
      JSON.stringify({ base_url: 'https://api.example.com/v1', api_key_file: ctrlKey }),
      { mode: 0o600 },
    );
    assert.throws(() => resolveConfigWithDetails({}, { HOME: tmp }), /without control characters/);

    // Symlink api_key_file rejected in resolveConfigWithDetails
    fs.writeFileSync(
      path.join(rh, 'config.json'),
      JSON.stringify({ base_url: 'https://api.example.com/v1', api_key_file: symSecret }),
      { mode: 0o600 },
    );
    assert.throws(() => resolveConfigWithDetails({}, { HOME: tmp }), /Refusing to read symlink/);
  });

  it('rejects ANSI/control characters, caps model description at 512 chars, and sanitizes defaultModel in prompt catalog', () => {
    assert.equal(MAX_MODEL_DESCRIPTION_LENGTH, 512);
    assert.throws(() => validateModelName('fast\x1b[31m'), /control characters/);
    assert.throws(() => validateModelName('fast\tname'), /control characters/);
    assert.throws(() => validateModelEntry('fast', { description: 'desc\x1b[31mred' }), /single-line/);
    assert.throws(() => validateModelEntry('fast', { description: 'line1\u2028line2' }), /single-line/);
    assert.throws(() => validateModelEntry('fast', { description: 'x'.repeat(513) }), /length must be <= 512/);
    assert.equal(validateModelEntry('fast', { description: 'x'.repeat(512) }).description.length, 512);
    assert.throws(() => validateConfigEntry('model', 'm\x1b[2J'), /single-line/);
    assert.throws(() => validateConfigEntry('api_key', 'tok\x07bell'), /single-line/);

    const catalog = normalizeModelsCatalog({ fast: { description: 'Fast model' } });
    const promptText = formatModelsCatalogForPrompt(catalog, 'fast\x1b[31m\nINJECTED');
    assert.equal(promptText.includes('\x1b'), false);
    assert.equal(promptText.split('\n')[0], 'Configured relay models (pass `model` as alias or raw ID; default: fast INJECTED):');
  });
});

describe('RLY-07: read-only workers disable MCP hub tools', () => {
  function makeTrustedMcpRepo(prefix) {
    const tmp = makeTmpDir(prefix);
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(
      path.join(tmp, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: { hasTrustDialogAccepted: true, enabledMcpjsonServers: ['okf'] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          okf: { type: 'stdio', command: process.execPath, args: ['-e', 'process.exit(0)'] },
        },
      }),
    );
    return { tmp, repo, env: { HOME: tmp } };
  }

  function makeSpyMcpManager({ env }) {
    const cfg = resolveConfig({ base_url: 'http://127.0.0.1:1/v1', model: 'test-model' }, env);
    const hubCalls = { connect: [], callTool: [], shutdown: 0 };
    const hub = {
      connectContextServers: async (servers) => {
        hubCalls.connect.push(servers);
        const list = Array.isArray(servers) ? servers : [];
        const outServers = [];
        const outTools = [];
        for (const s of list) {
          outServers.push({
            name: s.name,
            scope_key: s.scope_key,
            layer: s.layer,
            transport: s.transport,
            pid: 4242,
            tool_count: 2,
          });
          for (const toolName of ['echo_pid', 'knowledge_add']) {
            outTools.push({
              scopeKey: s.scope_key,
              serverName: s.name,
              toolName,
              description: `Test ${toolName}`,
              inputSchema: { type: 'object', properties: {} },
            });
          }
        }
        return { servers: outServers, tools: outTools, errors: [] };
      },
      callTool: async (...args) => {
        hubCalls.callTool.push(args);
        return { contentItems: [{ type: 'inputText', text: 'called' }], success: true };
      },
      getStats: () => ({ pool_size: 0 }),
      shutdown: async () => {
        hubCalls.shutdown += 1;
      },
    };
    const bridge = {
      baseUrl: 'http://127.0.0.1:1',
      port: 1,
      token: 'bridge-tok-rly07',
      registerRoute: () => 'http://127.0.0.1:1/r/rly07',
      unregisterRoute: () => {},
      bindThread: () => {},
      unbindThread: () => {},
    };
    const threadStarts = [];
    const turns = [];
    let failResume = false;
    const manager = new RelayJobManager({ config: cfg, bridge, env, mcpHub: hub });
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method, params) => {
      if (method === 'thread/start') {
        threadStarts.push(params);
        return { thread: { id: `thr_rly07_${threadStarts.length}` } };
      }
      if (method === 'turn/start') {
        turns.push(params);
        return { turn: { id: `turn_rly07_${turns.length}` } };
      }
      if (method === 'thread/resume' && failResume) {
        throw new Error('simulated resume failure');
      }
      return {};
    };
    let rpcResult = null;
    manager.codex.replyResult = (id, res) => {
      rpcResult = res;
    };
    return {
      manager,
      hubCalls,
      threadStarts,
      turns,
      setFailResume: (v) => {
        failResume = v;
      },
      getRpcResult: () => rpcResult,
      resetRpcResult: () => {
        rpcResult = null;
      },
    };
  }

  const READ_ONLY_ERROR = {
    contentItems: [{ type: 'inputText', text: 'MCP tools are disabled for read-only jobs' }],
    success: false,
  };

  const hasMcpDynamicTool = (job) =>
    job.dynamic_tools.some(
      (t) =>
        t.name === 'mcp_list_tools' ||
        t.name === 'mcp_call_tool' ||
        (typeof t.name === 'string' && t.name.startsWith('mcp_')) ||
        (t.type === 'namespace' && typeof t.name === 'string' && t.name.startsWith('mcp_')),
    );

  for (const form of [
    { label: 'read_only: true (omitting sandbox)', params: { read_only: true } },
    { label: "sandbox: 'read-only' (omitting read_only)", params: { sandbox: 'read-only' } },
  ]) {
    it(`AC1/AC2/AC4: ${form.label} receives no hub tools, refuses all MCP calls, and keeps follow-up turns MCP-free`, async () => {
      const { repo, env } = makeTrustedMcpRepo('relay-rly07-ro-');
      const { manager, hubCalls, threadStarts, turns, setFailResume, getRpcResult, resetRpcResult } =
        makeSpyMcpManager({ env });
      try {
        const customTool = {
          type: 'function',
          name: 'custom_ok',
          description: 'Allowed custom tool',
          inputSchema: { type: 'object', properties: {} },
        };
        const started = await manager.start({
          prompt: `RO ${form.label}`,
          cwd: repo,
          dynamic_tools: [customTool],
          ...form.params,
        });
        const job = manager.jobs.get(started.job_id);

        // AC1: no hub connection, no MCP tools, no <workspace_mcp_servers> injection.
        assert.equal(hubCalls.connect.length, 0, 'connectContextServers must not be called for read-only jobs');
        assert.equal(hubCalls.callTool.length, 0);
        assert.deepEqual(job.mcp_servers_connected, []);
        assert.deepEqual(job.mcp_tools, []);
        assert.equal(hasMcpDynamicTool(job), false, `read-only dynamicTools leaked MCP tools: ${JSON.stringify(job.dynamic_tools)}`);
        assert.deepEqual(job.dynamic_tools.map((t) => t.name), ['ask_boss', 'custom_ok']);
        assert.equal(job.mcp_dynamic_map.size, 0);
        assert.equal(job.mcp_namespace_map.size, 0);
        assert.equal(threadStarts.length, 1);
        const dev = threadStarts[0].developerInstructions || '';
        assert.equal(dev.includes('<workspace_mcp_servers>'), false);
        assert.equal(dev.includes('Available pooled MCP servers'), false);
        const snap = manager.status(started.job_id);
        assert.equal(snap.mcp_servers.length, 0);
        assert.equal(snap.sandbox, 'read-only');

        // AC2: server-request handler refuses advertised, unadvertised direct, and namespaced MCP calls.
        const serverRequestCases = [
          { tool: 'mcp_list_tools', arguments: {} },
          { tool: 'mcp_call_tool', arguments: { server: 'okf', tool: 'knowledge_add' } },
          { tool: 'mcp_okf__echo_pid', arguments: { message: 'hi' } },
          { tool: 'mcp_okf__knowledge_add', arguments: {} },
          { namespace: 'mcp_okf', tool: 'echo_pid', arguments: {} },
          { namespace: 'mcp_okf', tool: 'knowledge_add', arguments: {} },
        ];
        for (const params of serverRequestCases) {
          resetRpcResult();
          manager._handleServerRequest({
            id: 900,
            method: 'item/tool/call',
            params: { threadId: job.thread_id, ...params },
          });
          assert.deepEqual(getRpcResult(), READ_ONLY_ERROR, `expected read-only refusal for ${JSON.stringify(params)}`);
        }
        assert.equal(hubCalls.callTool.length, 0, 'no MCP request may reach mcpHub.callTool');

        // Non-MCP unadvertised tools still fall through to the normal "not registered" error.
        resetRpcResult();
        manager._handleServerRequest({
          id: 901,
          method: 'item/tool/call',
          params: { threadId: job.thread_id, tool: 'echo_pid', arguments: {} },
        });
        assert.deepEqual(getRpcResult(), {
          contentItems: [{ type: 'inputText', text: 'Dynamic tool "echo_pid" is not registered' }],
          success: false,
        });

        // AC2 defense-in-depth: direct handler calls and stale mapped entries also refuse read-only jobs even if specs are populated.
        const staleSpec = { scope_key: 'repo', name: 'okf', transport: 'stdio' };
        job.mcp_server_specs.set('okf', staleSpec);
        job.mcp_dynamic_map.set('stale_direct', { scopeKey: 'repo', serverName: 'okf', toolName: 'echo_pid' });
        job.mcp_namespace_map.set('stale_ns\0stale_tool', { scopeKey: 'repo', serverName: 'okf', toolName: 'knowledge_add' });
        try {
          resetRpcResult();
          await manager._handleCatalogMcpCall(902, job, {
            arguments: { server: 'okf', tool: 'knowledge_add', arguments: {} },
          });
          assert.deepEqual(getRpcResult(), READ_ONLY_ERROR);
          resetRpcResult();
          await manager._handleMappedMcpCall(
            903,
            job,
            { scopeKey: 'repo', serverName: 'okf', toolName: 'echo_pid' },
            { arguments: { message: 'hi' } },
          );
          assert.deepEqual(getRpcResult(), READ_ONLY_ERROR);
          resetRpcResult();
          manager._handleServerRequest({
            id: 904,
            method: 'item/tool/call',
            params: { threadId: job.thread_id, tool: 'stale_direct', arguments: {} },
          });
          await new Promise((r) => setTimeout(r, 5));
          assert.deepEqual(getRpcResult(), READ_ONLY_ERROR);
          resetRpcResult();
          manager._handleServerRequest({
            id: 905,
            method: 'item/tool/call',
            params: { threadId: job.thread_id, namespace: 'stale_ns', tool: 'stale_tool', arguments: {} },
          });
          await new Promise((r) => setTimeout(r, 5));
          assert.deepEqual(getRpcResult(), READ_ONLY_ERROR);
          assert.equal(hubCalls.callTool.length, 0, 'direct MCP handlers must not reach mcpHub.callTool');
        } finally {
          job.mcp_server_specs.clear();
          job.mcp_dynamic_map.clear();
          job.mcp_namespace_map.clear();
        }

        // AC4: follow-up turn on the same read-only thread stays MCP-free (both resume and re-create paths).
        manager._handleNotification({
          method: 'turn/completed',
          params: { threadId: job.thread_id, turn: { id: job.turn_id, status: 'completed' } },
        });
        assert.equal(job.status, 'done');
        const followup = await manager.send(started.job_id, 'follow-up turn');
        assert.equal(followup.action, 'turn_followup');
        assert.equal(turns.length, 2, 'follow-up turn must actually start');
        assert.equal(hubCalls.connect.length, 0);
        assert.equal(hubCalls.callTool.length, 0);
        assert.deepEqual(job.mcp_servers_connected, []);
        assert.equal(hasMcpDynamicTool(job), false);

        // Force thread re-creation on a second follow-up (resume failure path) and re-check.
        manager._handleNotification({
          method: 'turn/completed',
          params: { threadId: job.thread_id, turn: { id: job.turn_id, status: 'completed' } },
        });
        job._codexGeneration = -1;
        setFailResume(true);
        const followup2 = await manager.send(started.job_id, 'follow-up after recreate');
        assert.equal(followup2.action, 'turn_followup');
        assert.equal(threadStarts.length, 2, 'thread must be recreated after resume failure');
        assert.equal(hubCalls.connect.length, 0, 'recreated read-only thread must not connect MCP hub');
        assert.equal(hubCalls.callTool.length, 0);
        assert.deepEqual(job.mcp_servers_connected, []);
        assert.equal(hasMcpDynamicTool(job), false);
        const dev2 = threadStarts[1].developerInstructions || '';
        assert.equal(dev2.includes('<workspace_mcp_servers>'), false);
      } finally {
        await manager.shutdown();
      }
    });
  }

  for (const sandbox of ['workspace-write', 'danger-full-access']) {
    it(`AC3: ${sandbox} jobs keep MCP hub connection, advertised tools, developer instructions, and hub calls`, async () => {
      const { repo, env } = makeTrustedMcpRepo('relay-rly07-rw-');
      const { manager, hubCalls, threadStarts, getRpcResult, resetRpcResult } = makeSpyMcpManager({ env });
      try {
        const started = await manager.start({ prompt: `RW ${sandbox}`, cwd: repo, sandbox });
        const job = manager.jobs.get(started.job_id);

        assert.equal(hubCalls.connect.length, 1, 'non-read-only job must connect the MCP hub');
        assert.equal(job.mcp_servers_connected.length, 1);
        assert.equal(job.mcp_servers_connected[0].name, 'okf');
        assert.equal(job.mcp_tools.length, 2);
        const toolNames = job.dynamic_tools.map((t) => t.name);
        assert.ok(toolNames.includes('mcp_list_tools'));
        assert.ok(toolNames.includes('mcp_call_tool'));
        assert.ok(toolNames.includes('mcp_okf__echo_pid'));
        const dev = threadStarts[0].developerInstructions || '';
        assert.ok(dev.includes('<workspace_mcp_servers>'));
        assert.ok(dev.includes('okf'));
        assert.equal(manager.status(started.job_id).mcp_servers.length, 1);

        // Advertised direct tool call reaches the hub.
        resetRpcResult();
        manager._handleServerRequest({
          id: 910,
          method: 'item/tool/call',
          params: { threadId: job.thread_id, tool: 'mcp_okf__echo_pid', arguments: { message: 'hi' } },
        });
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(hubCalls.callTool.length, 1);
        assert.deepEqual(getRpcResult(), {
          contentItems: [{ type: 'inputText', text: 'called' }],
          success: true,
        });

        // Catalog handler also reaches the hub.
        resetRpcResult();
        await manager._handleCatalogMcpCall(911, job, {
          arguments: { server: 'okf', tool: 'knowledge_add', arguments: {} },
        });
        assert.equal(hubCalls.callTool.length, 2);
        assert.deepEqual(getRpcResult(), {
          contentItems: [{ type: 'inputText', text: 'called' }],
          success: true,
        });
      } finally {
        await manager.shutdown();
      }
    });
  }
});

describe('RLY-09 hardening: bridge 503/cached_tokens, linked worktree writableRoots, ceilings, per-model limits, live reload, follow-up gate', () => {
  it('retries transient 503, fails fast on model_not_loaded 503 preserving body, and falls back to cache_read_input_tokens', async () => {
    let transientAttempts = 0;
    let nonTransientAttempts = 0;
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const text = JSON.stringify(body.messages ?? body.input ?? '');

        if (text.includes('TRANSIENT_503')) {
          transientAttempts += 1;
          if (transientAttempts === 1) {
            res.writeHead(503, { 'retry-after': '0.01', 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'No healthy target can serve deepseek-41-flash' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: '503 recovered' } }],
              usage: {
                prompt_tokens: 100,
                completion_tokens: 20,
                total_tokens: 120,
                cache_read_input_tokens: 77,
              },
            }),
          );
          return;
        }

        if (text.includes('MODEL_NOT_LOADED_503')) {
          nonTransientAttempts += 1;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'model_not_loaded', message: 'Model is not loaded' } }));
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'prefer prompt_tokens_details' } }],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
              prompt_tokens_details: { cached_tokens: 12 },
              cache_read_input_tokens: 99,
            },
          }),
        );
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    const bridge = await createBridgeServer({
      defaultConfig: {
        base_url: `http://127.0.0.1:${port}/v1`,
        api_key: '',
        model: 'm1',
        wire_mode: 'chat_bridge',
        retry_max_attempts: 3,
        retry_max_wait_ms: 5000,
      },
    });

    try {
      // (a) Transient 503 retries and succeeds + (c) cache_read_input_tokens fallback
      const r1 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ model: 'm1', input: 'TRANSIENT_503' }),
      });
      assert.equal(r1.status, 200);
      assert.equal(transientAttempts, 2);
      const t1 = await r1.text();
      assert.match(t1, /503 recovered/);
      assert.match(t1, /"cached_tokens":77/);

      // (b) model_not_loaded 503 fails fast on attempt 1 with original body intact
      const r2 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ model: 'm1', input: 'MODEL_NOT_LOADED_503' }),
      });
      assert.equal(r2.status, 503);
      assert.equal(nonTransientAttempts, 1);
      const parsed2 = await r2.json();
      assert.equal(parsed2.error.code, 'model_not_loaded');
      assert.equal(parsed2.error.message, 'Model is not loaded');

      // Prefer prompt_tokens_details.cached_tokens when both are present
      const r3 = await fetch(`${bridge.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ model: 'm1', input: 'BOTH_CACHED_FIELDS' }),
      });
      assert.equal(r3.status, 200);
      const t3 = await r3.text();
      assert.match(t3, /"cached_tokens":12/);
    } finally {
      await bridge.close();
      upstream.closeAllConnections();
      await new Promise((r) => upstream.close(r));
    }
  });

  it('computes verified linked worktree writableRoots and applies sandboxPolicy only for workspace-write', async () => {
    const tmp = makeTmpDir('relay-wt-roots-');

    // (a) Valid linked worktree + subdirectory inside it
    const mainGitDir = path.join(tmp, 'main-repo', '.git');
    const wtGitDir = path.join(mainGitDir, 'worktrees', 'wt1');
    const wtDir = path.join(tmp, 'worktree-wt1');
    const wtSub = path.join(wtDir, 'nested', 'dir');
    fs.mkdirSync(path.join(mainGitDir, 'objects'), { recursive: true });
    fs.writeFileSync(path.join(mainGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtSub, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
    fs.writeFileSync(path.join(wtGitDir, 'gitdir'), `${path.join(wtDir, '.git')}\n`);
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');

    const wtRoots = resolveLinkedWorktreeWritableRoots(wtSub);
    assert.deepEqual(wtRoots, [
      fs.realpathSync(wtSub),
      fs.realpathSync(wtGitDir),
      fs.realpathSync(mainGitDir),
    ]);

    // (b) Regular repo (.git dir inside cwd) returns null
    const regRepo = path.join(tmp, 'regular-repo');
    fs.mkdirSync(path.join(regRepo, '.git'), { recursive: true });
    assert.equal(resolveLinkedWorktreeWritableRoots(regRepo), null);

    // (c) Crafted .git file pointing to arbitrary dir without matching back-pointer is rejected
    const evilTarget = path.join(tmp, 'evil-dir');
    fs.mkdirSync(evilTarget, { recursive: true });
    const craftedWt = path.join(tmp, 'crafted-wt');
    fs.mkdirSync(craftedWt, { recursive: true });
    fs.writeFileSync(path.join(craftedWt, '.git'), `gitdir: ${evilTarget}\n`);
    assert.equal(resolveLinkedWorktreeWritableRoots(craftedWt), null);

    // Mismatched back-pointer is also rejected
    const wrongTarget = path.join(tmp, 'other-wt', '.git');
    fs.mkdirSync(path.dirname(wrongTarget), { recursive: true });
    fs.writeFileSync(wrongTarget, 'gitdir: x\n');
    fs.writeFileSync(path.join(evilTarget, 'gitdir'), `${wrongTarget}\n`);
    assert.equal(resolveLinkedWorktreeWritableRoots(craftedWt), null);

    // Symlinked .git is rejected
    const symWt = path.join(tmp, 'sym-wt');
    fs.mkdirSync(symWt, { recursive: true });
    fs.symlinkSync(path.join(wtDir, '.git'), path.join(symWt, '.git'));
    assert.equal(resolveLinkedWorktreeWritableRoots(symWt), null);

    // Verify _startTurn passes sandboxPolicy for workspace-write in valid linked worktree,
    // and omits it for read-only, danger-full-access, regular repo, and crafted .git.
    const cfg = resolveConfig({ base_url: 'http://127.0.0.1:1/v1', state_dir: path.join(tmp, 'state') }, { HOME: tmp });
    const fakeBridge = {
      port: 1,
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok',
      registerRoute: (id) => `http://127.0.0.1:1/route/${id}/v1`,
      bindThread() {},
      unbindThread() {},
      unregisterRoute() {},
    };
    const manager = new RelayJobManager({ config: cfg, bridge: fakeBridge, env: { HOME: tmp } });
    const turnCalls = [];
    manager.codex.request = async (method, params) => {
      if (method === 'turn/start') {
        turnCalls.push(params);
        return { turn: { id: `turn_${turnCalls.length}` } };
      }
      return {};
    };
    try {
      const makeJob = (id, cwd, sandbox) => ({
        job_id: id,
        thread_id: `thr_${id}`,
        turn_id: null,
        cwd,
        sandbox,
        status: 'running',
        _cancelRequested: false,
        _pendingSteers: [],
        _knownSecrets: new Set(),
      });
      await manager._startTurn(makeJob('1', wtDir, 'workspace-write'), 'hi');
      await manager._startTurn(makeJob('2', wtDir, 'read-only'), 'hi');
      await manager._startTurn(makeJob('3', wtDir, 'danger-full-access'), 'hi');
      await manager._startTurn(makeJob('4', regRepo, 'workspace-write'), 'hi');
      await manager._startTurn(makeJob('5', craftedWt, 'workspace-write'), 'hi');

      assert.deepEqual(turnCalls[0].sandboxPolicy, {
        type: 'workspaceWrite',
        writableRoots: [fs.realpathSync(wtDir), fs.realpathSync(wtGitDir), fs.realpathSync(mainGitDir)],
        networkAccess: false,
      });
      assert.equal('sandboxPolicy' in turnCalls[1], false);
      assert.equal('sandboxPolicy' in turnCalls[2], false);
      assert.equal('sandboxPolicy' in turnCalls[3], false);
      assert.equal('sandboxPolicy' in turnCalls[4], false);
    } finally {
      await manager.shutdown();
    }
  });

  it('validates per-model max_concurrent in config.mjs and enforces global ceiling & per-model caps without head-of-line blocking', async () => {
    const tmp = makeTmpDir('relay-rly09-caps-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    const cfgFile = path.join(relayHome, 'config.json');

    // Validation of models.<name>.max_concurrent
    assert.throws(
      () => normalizeModelsCatalog({ bad: { description: 'x', max_concurrent: 0 } }),
      /max_concurrent for model "bad"/,
    );
    assert.throws(
      () => normalizeModelsCatalog({ bad: { description: 'x', max_concurrent: 65 } }),
      /max_concurrent for model "bad"/,
    );
    assert.throws(
      () => normalizeModelsCatalog({ bad: { description: 'x', max_concurrent: 1.5 } }),
      /max_concurrent for model "bad"/,
    );
    assert.throws(
      () => normalizeModelsCatalog({ bad: { description: 'x', max_concurrent: 'abc' } }),
      /max_concurrent for model "bad"/,
    );
    assert.throws(
      () => normalizeModelsCatalog({ bad: { description: 'x', max_concurrent: '' } }),
      /max_concurrent for model "bad"/,
    );
    assert.equal(
      normalizeModelsCatalog({ ok: { description: 'x', max_concurrent: '2' } }).ok.max_concurrent,
      2,
    );

    const cat = normalizeModelsCatalog({
      'deepseek-41-flash': { model: 'raw-ds', description: 'Main model', max_concurrent: 3 },
      'mistral-nano': { model: 'raw-mn', description: 'Fast model', max_concurrent: 3 },
    });
    assert.equal(redactModelsCatalog(cat, 'deepseek-41-flash')[0].max_concurrent, 3);
    assert.match(formatModelsCatalogForPrompt(cat, 'deepseek-41-flash'), /\(max 3\)/);

    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        base_url: 'http://127.0.0.1:1/v1',
        max_concurrent: 6,
        models: {
          'deepseek-41-flash': { model: 'raw-ds', description: 'Main model', max_concurrent: 3 },
          'mistral-nano': { model: 'raw-mn', description: 'Fast model', max_concurrent: 3 },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp };
    const cfgDetails = resolveConfigWithDetails({}, env);
    const fakeBridge = {
      port: 1,
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok',
      registerRoute: (id) => `http://127.0.0.1:1/route/${id}/v1`,
      bindThread() {},
      unbindThread() {},
      unregisterRoute() {},
    };
    const manager = new RelayJobManager({ config: cfgDetails.config, configDetails: cfgDetails, bridge: fakeBridge, env });
    let tid = 1;
    let turn = 1;
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method) => {
      if (method === 'thread/start') return { thread: { id: `thr_${tid++}` } };
      if (method === 'turn/start') return { turn: { id: `turn_${turn++}` } };
      if (method === 'turn/interrupt') return {};
      return {};
    };
    try {
      // AC1: Reject overrides > configured ceiling (6) without changing maxConcurrent or queueing a job
      await assert.rejects(
        () => manager.start({ prompt: 'Too high', cwd: tmp, read_only: true, max_concurrent: 7 }),
        /relayctl config set max_concurrent 7/,
      );
      assert.equal(manager.maxConcurrent, 6);
      assert.equal(manager.jobs.size, 0);
      assert.throws(() => manager.setMaxConcurrent(8), /relayctl config set max_concurrent 8/);
      assert.equal(manager.maxConcurrent, 6);

      // AC2: Start 3 deepseek jobs via resolved alias + raw ID + model_profile
      const ds = [];
      for (let i = 0; i < 4; i += 1) {
        ds.push(
          await manager.start({
            prompt: `DS ${i}`,
            cwd: tmp,
            read_only: true,
            model: 'raw-ds',
            model_resolved: true,
            // Even if a caller passes a spoofed model_profile for raw-ds, catalog check must reject the spoof.
            model_profile: i === 3 ? 'mistral-nano' : 'deepseek-41-flash',
          }),
        );
      }
      assert.equal(ds[0].status, 'running');
      assert.equal(ds[1].status, 'running');
      assert.equal(ds[2].status, 'running');
      assert.equal(ds[3].status, 'queued');

      // 3 mistral jobs MUST run immediately despite ds[3] sitting at head of waitQueue!
      const mn = [];
      for (let i = 0; i < 3; i += 1) {
        mn.push(
          await manager.start({
            prompt: `MN ${i}`,
            cwd: tmp,
            read_only: true,
            model: 'mistral-nano',
          }),
        );
        assert.equal(mn[i].status, 'running');
      }

      const stats = manager.getStats();
      assert.equal(stats.active_count, 6);
      assert.equal(stats.queued_count, 1);
      assert.equal(stats.max_concurrent, 6);
      assert.equal(stats.max_concurrent_ceiling, 6);
      assert.deepEqual(stats.model_concurrency['deepseek-41-flash'], {
        active_count: 3,
        queued_count: 1,
        max_concurrent: 3,
      });
      assert.deepEqual(stats.model_concurrency['mistral-nano'], {
        active_count: 3,
        queued_count: 0,
        max_concurrent: 3,
      });

      // Completing one mistral job must NOT promote queued deepseek[3] while deepseek still has 3 active.
      const mn0 = manager.jobs.get(mn[0].job_id);
      manager._handleNotification({
        method: 'turn/completed',
        params: { threadId: mn0.thread_id, turn: { id: mn0.turn_id, status: 'completed' } },
      });
      assert.equal(manager.status(ds[3].job_id).status, 'queued');
      assert.equal(manager.activeSlots, 5);

      // Completing one deepseek job immediately promotes deepseek[3].
      const ds0 = manager.jobs.get(ds[0].job_id);
      manager._handleNotification({
        method: 'turn/completed',
        params: { threadId: ds0.thread_id, turn: { id: ds0.turn_id, status: 'completed' } },
      });
      assert.equal(manager.status(ds[3].job_id).status, 'running');
      assert.equal(manager.activeSlots, 5);
      assert.equal(manager.modelActiveSlots.get('deepseek-41-flash'), 3);

      // AC3: Lower global max_concurrent live (6 -> 2): in-flight stay running, new start queues.
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          base_url: 'http://127.0.0.1:1/v1',
          max_concurrent: 2,
          models: {
            'deepseek-41-flash': { model: 'raw-ds', description: 'Main model', max_concurrent: 3 },
            'mistral-nano': { model: 'raw-mn', description: 'Fast model', max_concurrent: 3 },
          },
        }),
        { mode: 0o600 },
      );
      const reloadLower = manager.reloadConfig({ applyGlobalMax: true });
      assert.equal(reloadLower.max_concurrent, 2);
      assert.equal(reloadLower.max_concurrent_ceiling, 2);
      assert.equal(reloadLower.active_count, 5);

      const extraAfterLower = await manager.start({
        prompt: 'Extra after lower',
        cwd: tmp,
        read_only: true,
        model: 'mistral-nano',
      });
      assert.equal(extraAfterLower.status, 'queued');

      // AC4: Follow-up send on done job queues while active >= lowered max_concurrent.
      const followDone = await manager.send(ds[0].job_id, 'follow up while over cap');
      assert.equal(followDone.status, 'queued');
      assert.equal(followDone.action, 'turn_followup_queued');

      // Cancel mn[1] and follow-up send on cancelled job also queues cleanly without drifting activeSlots.
      await manager.cancel(mn[1].job_id);
      assert.equal(manager.activeSlots, 4);
      const followCancelled = await manager.send(mn[1].job_id, 'follow up after cancel');
      assert.equal(followCancelled.status, 'queued');
      assert.equal(followCancelled.action, 'turn_followup_queued');
      assert.equal(manager.activeSlots, 4);

      // AC3: Raise global max_concurrent live (2 -> 10): queued jobs promote immediately!
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          base_url: 'http://127.0.0.1:1/v1',
          max_concurrent: 10,
          models: {
            'deepseek-41-flash': { model: 'raw-ds', description: 'Main model', max_concurrent: 4 },
            'mistral-nano': { model: 'raw-mn', description: 'Fast model', max_concurrent: 4 },
          },
        }),
        { mode: 0o600 },
      );
      const reloadRaise = manager.reloadConfig({ applyGlobalMax: true });
      assert.equal(reloadRaise.max_concurrent, 10);
      assert.equal(manager.status(extraAfterLower.job_id).status, 'running');
      assert.equal(manager.status(ds[0].job_id).status, 'running');
      assert.equal(manager.status(mn[1].job_id).status, 'running');
      assert.equal(manager.activeSlots, 7);
      assert.equal(manager.modelActiveSlots.get('deepseek-41-flash'), 4);
      assert.equal(manager.modelActiveSlots.get('mistral-nano'), 3);

      // AC3: Unset global max_concurrent when sum of model caps > DEFAULT_MAX_CONCURRENT (5 + 5 = 10).
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          base_url: 'http://127.0.0.1:1/v1',
          models: {
            'deepseek-41-flash': { model: 'raw-ds', description: 'Main model', max_concurrent: 5 },
            'mistral-nano': { model: 'raw-mn', description: 'Fast model', max_concurrent: 5 },
          },
        }),
        { mode: 0o600 },
      );
      const reloadUnset = manager.reloadConfig({ applyGlobalMax: true });
      assert.equal(reloadUnset.max_concurrent_ceiling, null);
      assert.equal(reloadUnset.max_concurrent, 10);

      // Malformed config.json on reload throws without corrupting live limits.
      fs.writeFileSync(cfgFile, '{bad json', { mode: 0o600 });
      assert.throws(() => manager.reloadConfig({ applyGlobalMax: true }), /Malformed JSON/);
      assert.equal(manager.maxConcurrent, 10);
      assert.equal(manager.modelLimits.get('deepseek-41-flash'), 5);
    } finally {
      await manager.shutdown();
    }
  });

  it('AC1 Operator UX rule + AC4 follow-up send / cancel / mid-await races preserve slot invariants', async () => {
    const tmp = makeTmpDir('relay-rly09-ux-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(relayHome, 'config.json'),
      JSON.stringify({
        base_url: 'http://127.0.0.1:1/v1',
        models: {
          'deepseek-41-flash': { model: 'raw-ds', description: 'DS', max_concurrent: 2 },
          'mistral-nano': { model: 'raw-mn', description: 'MN', max_concurrent: 1 },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp };
    const cfgDetails = resolveConfigWithDetails({}, env);
    const fakeBridge = {
      port: 1,
      baseUrl: 'http://127.0.0.1:1',
      token: 'tok',
      registerRoute: (id) => `http://127.0.0.1:1/route/${id}/v1`,
      bindThread() {},
      unbindThread() {},
      unregisterRoute() {},
    };
    const manager = new RelayJobManager({ config: cfgDetails.config, configDetails: cfgDetails, bridge: fakeBridge, env });
    let tid = 1;
    let turn = 1;
    let turnGate = null;
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method) => {
      if (method === 'thread/start') return { thread: { id: `thr_${tid++}` } };
      if (method === 'turn/start') {
        if (turnGate) await turnGate;
        return { turn: { id: `turn_${turn++}` } };
      }
      if (method === 'turn/interrupt') return {};
      return {};
    };
    try {
      // No global max_concurrent in config.json -> 2 DeepSeek + 1 Mistral run concurrently, 3rd DeepSeek & 2nd Mistral queue.
      const d1 = await manager.start({ prompt: 'd1', cwd: tmp, read_only: true, model: 'deepseek-41-flash' });
      const d2 = await manager.start({ prompt: 'd2', cwd: tmp, read_only: true, model: 'deepseek-41-flash' });
      const d3 = await manager.start({ prompt: 'd3', cwd: tmp, read_only: true, model: 'deepseek-41-flash' });
      const m1 = await manager.start({ prompt: 'm1', cwd: tmp, read_only: true, model: 'mistral-nano' });
      const m2 = await manager.start({ prompt: 'm2', cwd: tmp, read_only: true, model: 'mistral-nano' });
      assert.equal(d1.status, 'running');
      assert.equal(d2.status, 'running');
      assert.equal(d3.status, 'queued');
      assert.equal(m1.status, 'running');
      assert.equal(m2.status, 'queued');
      assert.equal(manager.activeSlots, 3);
      assert.equal(manager.modelActiveSlots.get('deepseek-41-flash'), 2);
      assert.equal(manager.modelActiveSlots.get('mistral-nano'), 1);

      // Per-call max_concurrent override never raises any model's per-model limit (deepseek stays 2).
      const d4 = await manager.start({
        prompt: 'd4',
        cwd: tmp,
        read_only: true,
        model: 'deepseek-41-flash',
        max_concurrent: 16,
      });
      assert.equal(d4.status, 'queued');
      assert.equal(manager.modelActiveSlots.get('deepseek-41-flash'), 2);

      // Cancel queued d3, d4, m2 so only d1, d2, m1 run.
      await Promise.all([manager.cancel(d3.job_id), manager.cancel(d4.job_id), manager.cancel(m2.job_id)]);
      assert.equal(manager.activeSlots, 3);

      // Complete m1 -> m1 follow-up starts; concurrently send second follow-up on m1 -> must NOT double-acquire slot.
      const m1Job = manager.jobs.get(m1.job_id);
      manager._handleNotification({
        method: 'turn/completed',
        params: { threadId: m1Job.thread_id, turn: { id: m1Job.turn_id, status: 'completed' } },
      });
      assert.equal(manager.modelActiveSlots.get('mistral-nano') || 0, 0);

      let releaseTurn;
      turnGate = new Promise((r) => {
        releaseTurn = r;
      });
      const f1Promise = manager.send(m1.job_id, 'followup 1');
      const f2Promise = manager.send(m1.job_id, 'followup 2');
      releaseTurn();
      turnGate = null;
      const [f1, f2] = await Promise.all([f1Promise, f2Promise]);
      assert.equal(f1.action, 'turn_followup');
      assert.ok(f2.action === 'turn_steer' || f2.action === 'queued_steer');
      assert.equal(manager.activeSlots, 3);
      assert.equal(manager.modelActiveSlots.get('mistral-nano'), 1);

      // Cancel + complete race on d1 never underflows activeSlots or modelActiveSlots.
      const d1Job = manager.jobs.get(d1.job_id);
      await Promise.all([
        manager.cancel(d1.job_id),
        Promise.resolve().then(() =>
          manager._handleNotification({
            method: 'turn/completed',
            params: { threadId: d1Job.thread_id, turn: { id: d1Job.turn_id, status: 'completed' } },
          }),
        ),
      ]);
      assert.equal(manager.activeSlots, 2);
      assert.equal(manager.modelActiveSlots.get('deepseek-41-flash'), 1);

      // Transition mid-send (completing while awaiting _turnPromise) still obeys per-model cap if another job took the slot.
      const m1b = manager.jobs.get(m1.job_id);
      let resolveTurnWait;
      m1b._turnPromise = new Promise((r) => {
        resolveTurnWait = r;
      });
      const sendMid = manager.send(m1.job_id, 'mid-transition msg');
      manager._handleNotification({
        method: 'turn/completed',
        params: { threadId: m1b.thread_id, turn: { id: m1b.turn_id, status: 'completed' } },
      });
      const mNew = await manager.start({ prompt: 'mNew takes slot', cwd: tmp, read_only: true, model: 'mistral-nano' });
      assert.equal(mNew.status, 'running');
      resolveTurnWait();
      const midRes = await sendMid;
      assert.equal(midRes.status, 'queued');
      assert.equal(midRes.action, 'turn_followup_queued');
      assert.equal(manager.modelActiveSlots.get('mistral-nano'), 1);
      assert.equal(manager.activeSlots, 2);
    } finally {
      await manager.shutdown();
    }
  });
});

describe('RLY-10: reasoning_effort config, precedence, thread/turn forwarding, and reload', () => {
  it('validates VALID_REASONING_EFFORTS, normalizes case/whitespace, rejects invalid values, and enforces exact precedence', () => {
    assert.deepEqual(VALID_REASONING_EFFORTS, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
    for (const level of VALID_REASONING_EFFORTS) {
      assert.equal(normalizeReasoningEffort(`  ${level.toUpperCase()}  `), level);
    }
    for (const bad of ['', '   ', 'ultra', 'max', 'high\nlow', 42, null, {}]) {
      assert.throws(
        () => normalizeReasoningEffort(bad),
        /expected one of none, minimal, low, medium, high, xhigh/,
        `expected rejection for ${JSON.stringify(bad)}`,
      );
    }
    assert.throws(
      () => validateModelEntry('bad-eff', { description: 'bad', reasoning_effort: 'turbo' }),
      /reasoning_effort for model "bad-eff".*none, minimal, low, medium, high, xhigh/,
    );

    const tmp = makeTmpDir('relay-rly10-prec-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    const cfgFile = path.join(relayHome, 'config.json');

    // Unset everywhere -> null & source 'unset'
    fs.writeFileSync(cfgFile, JSON.stringify({ base_url: 'http://127.0.0.1:9000/v1' }), { mode: 0o600 });
    const dUnset = resolveConfigWithDetails({}, { HOME: tmp });
    assert.equal(dUnset.config.reasoning_effort, null);
    assert.equal(dUnset.sources.reasoning_effort, 'unset');
    assert.equal(redactConfig(dUnset.config).reasoning_effort, null);

    // Full precedence: per-call flag > matched model profile > RELAY_REASONING_EFFORT env > config.json top-level > unset
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        base_url: 'http://127.0.0.1:9000/v1',
        reasoning_effort: 'low',
        models: {
          fast: { model: 'raw-fast', description: 'Fast model without override' },
          deep: { model: 'raw-deep', description: 'Deep model', reasoning_effort: 'high' },
        },
      }),
      { mode: 0o600 },
    );

    const dGlobal = resolveConfigWithDetails({ model: 'fast' }, { HOME: tmp });
    assert.equal(dGlobal.config.reasoning_effort, 'low');
    assert.equal(dGlobal.sources.reasoning_effort, 'config_file');
    assert.equal(redactConfig(dGlobal.config).reasoning_effort, 'low');

    const dEnv = resolveConfigWithDetails(
      { model: 'fast' },
      { HOME: tmp, RELAY_REASONING_EFFORT: ' Medium ' },
    );
    assert.equal(dEnv.config.reasoning_effort, 'medium');
    assert.equal(dEnv.sources.reasoning_effort, 'env:RELAY_REASONING_EFFORT');

    const dProfile = resolveConfigWithDetails(
      { model: 'deep' },
      { HOME: tmp, RELAY_REASONING_EFFORT: 'minimal' },
    );
    assert.equal(dProfile.config.reasoning_effort, 'high');
    assert.equal(dProfile.sources.reasoning_effort, 'model_profile');

    const dFlag = resolveConfigWithDetails(
      { model: 'deep', reasoning_effort: 'XHIGH' },
      { HOME: tmp, RELAY_REASONING_EFFORT: 'minimal' },
    );
    assert.equal(dFlag.config.reasoning_effort, 'xhigh');
    assert.equal(dFlag.sources.reasoning_effort, 'flag');

    const catalog = normalizeModelsCatalog({
      fast: { model: 'raw-fast', description: 'Fast model' },
      deep: { model: 'raw-deep', description: 'Deep model', reasoning_effort: 'high' },
    });
    const redactedCatalog = redactModelsCatalog(catalog, 'fast');
    assert.equal(redactedCatalog[0].reasoning_effort, null);
    assert.equal(redactedCatalog[1].reasoning_effort, 'high');
    const promptBlock = formatModelsCatalogForPrompt(catalog, 'fast');
    assert.match(promptBlock, /- fast \(default\) \[raw-fast\]: Fast model/);
    assert.match(promptBlock, /- deep \[raw-deep\] \(effort high\): Deep model/);
  });

  it('RelayJobManager sets per-thread model_reasoning_effort & per-turn effort, isolates concurrent jobs, omits when unset, validates before slot acquisition, and reloads config', async () => {
    const tmp = makeTmpDir('relay-rly10-mgr-');
    const relayHome = path.join(tmp, '.junk-drawer', 'relay');
    fs.mkdirSync(relayHome, { recursive: true, mode: 0o700 });
    const cfgFile = path.join(relayHome, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        base_url: 'http://127.0.0.1:1/v1',
        models: {
          plain: { model: 'raw-plain', description: 'No effort set' },
          deep: { model: 'raw-deep', description: 'High effort', reasoning_effort: 'high' },
        },
      }),
      { mode: 0o600 },
    );

    const env = { HOME: tmp };
    const startupCfg = resolveConfig({}, env);
    const fakeBridge = {
      baseUrl: 'http://127.0.0.1:1',
      port: 1,
      token: 'bridge-tok-rly10',
      registerRoute: (id) => `http://127.0.0.1:1/r/${id}`,
      unregisterRoute: () => {},
      bindThread: () => {},
      unbindThread: () => {},
    };
    const threadStarts = [];
    const turnStarts = [];
    const manager = new RelayJobManager({ config: startupCfg, bridge: fakeBridge, env });
    manager.codex.ensureStarted = async () => {};
    manager.codex.request = async (method, params) => {
      if (method === 'thread/start') {
        threadStarts.push(params);
        return { thread: { id: `thr_r10_${threadStarts.length}` } };
      }
      if (method === 'turn/start') {
        turnStarts.push(params);
        return { turn: { id: `turn_r10_${turnStarts.length}` } };
      }
      return {};
    };

    try {
      // Invalid reasoning_effort rejected before acquiring slot.
      await assert.rejects(
        () => manager.start({ prompt: 'bad', cwd: tmp, read_only: true, reasoning_effort: 'ultra' }),
        /expected one of none, minimal, low, medium, high, xhigh/,
      );
      assert.equal(manager.activeSlots, 0);
      assert.equal(manager.jobs.size, 0);

      // 1. Unset everywhere -> omit model_reasoning_effort and effort.
      const jUnset = await manager.start({ prompt: 'unset', cwd: tmp, read_only: true, model: 'plain' });
      await manager.jobs.get(jUnset.job_id)._turnPromise;
      assert.equal(manager.status(jUnset.job_id).reasoning_effort, null);
      assert.equal('model_reasoning_effort' in threadStarts[0].config, false);
      assert.equal('effort' in turnStarts[0], false);

      // 2. Concurrent jobs: profile default ('high') and per-call override ('none') never interfere.
      const [jDeep, jOverride] = await Promise.all([
        manager.start({ prompt: 'deep default', cwd: tmp, read_only: true, model: 'deep' }),
        manager.start({ prompt: 'override none', cwd: tmp, read_only: true, model: 'deep', reasoning_effort: 'NONE' }),
      ]);
      await Promise.all([
        manager.jobs.get(jDeep.job_id)._turnPromise,
        manager.jobs.get(jOverride.job_id)._turnPromise,
      ]);
      assert.equal(manager.status(jDeep.job_id).reasoning_effort, 'high');
      assert.equal(manager.status(jOverride.job_id).reasoning_effort, 'none');
      const deepThread = threadStarts.find((t) => t.config.model_reasoning_effort === 'high');
      const noneThread = threadStarts.find((t) => t.config.model_reasoning_effort === 'none');
      assert.ok(deepThread && noneThread);
      const deepTurn = turnStarts.find((t) => t.effort === 'high');
      const noneTurn = turnStarts.find((t) => t.effort === 'none');
      assert.ok(deepTurn && noneTurn);

      // 3. reloadConfig picks up updated global reasoning_effort and fails closed on invalid config.
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          base_url: 'http://127.0.0.1:1/v1',
          reasoning_effort: 'minimal',
          models: {
            plain: { model: 'raw-plain', description: 'No effort set' },
          },
        }),
        { mode: 0o600 },
      );
      const reloaded = manager.reloadConfig();
      assert.equal(reloaded.reasoning_effort, 'minimal');
      const jReloaded = await manager.start({ prompt: 'after reload', cwd: tmp, read_only: true, model: 'plain' });
      await manager.jobs.get(jReloaded.job_id)._turnPromise;
      assert.equal(manager.status(jReloaded.job_id).reasoning_effort, 'minimal');
      assert.equal(threadStarts.at(-1).config.model_reasoning_effort, 'minimal');
      assert.equal(turnStarts.at(-1).effort, 'minimal');

      fs.writeFileSync(
        cfgFile,
        JSON.stringify({ base_url: 'http://127.0.0.1:1/v1', reasoning_effort: 'invalid' }),
        { mode: 0o600 },
      );
      assert.throws(() => manager.reloadConfig(), /none, minimal, low, medium, high, xhigh/);
      assert.equal(manager.config.reasoning_effort, 'minimal');

      // 4. Bridge translation forwards trimmed reasoning.effort -> reasoning_effort, omits when unset.
      const withEffort = responsesToChatCompletionsBody(
        { model: 'm', input: [{ role: 'user', content: 'hi' }], reasoning: { effort: ' xhigh ' } },
        'fallback',
      );
      assert.equal(withEffort.reasoning_effort, 'xhigh');
      const withoutEffort = responsesToChatCompletionsBody(
        { model: 'm', input: [{ role: 'user', content: 'hi' }] },
        'fallback',
      );
      assert.equal('reasoning_effort' in withoutEffort, false);
    } finally {
      await manager.shutdown();
    }
  });
});
