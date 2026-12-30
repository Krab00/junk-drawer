#!/usr/bin/env node
/**
 * Multiplexer over a single `codex app-server --listen stdio://` child process,
 * managing worker jobs, FIFO concurrency throttling, turn/steer, ask_boss callbacks,
 * follow-up turns, inbox notifications, wait --any barriers, and live JSONL events.
 * Zero external dependencies — Node.js built-ins only.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_MAX_CONCURRENT,
  LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR,
  MISSING_BASE_URL_ERROR,
  assertMaxConcurrentWithinCeiling,
  collectConfigSecrets,
  getUrlOrigin,
  normalizeModelsCatalog,
  normalizeReasoningEffort,
  parseMaxConcurrent,
  readConfigFile,
  readSafeRegularFile,
  redactModelsCatalog,
  resolveConfigWithDetails,
  resolveModelProfile,
  stripUrlCredentials,
} from './config.mjs';
import { resolveWorkspaceContext } from './discovery.mjs';
import { DEFAULT_MCP_IDLE_TTL_MS, McpHub, normalizeMcpInputSchema } from './mcp-hub.mjs';

const SENSITIVE_ENV_KEYS = [
  'RELAY_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'CLAUDE_API_KEY',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ORCA_AGENT_HOOK_TOKEN',
  'ORCA_AGENT_LAUNCH_TOKEN',
];

const ASK_BOSS_TOOL_SPEC = {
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
};

const MCP_LIST_TOOLS_SPEC = {
  type: 'function',
  name: 'mcp_list_tools',
  description:
    'List available pooled MCP servers and tool schemas discovered for this workspace. Use to inspect deferred MCP tools before calling mcp_call_tool.',
  inputSchema: {
    type: 'object',
    properties: {
      server: {
        type: 'string',
        description: 'Optional MCP server name filter.',
      },
      query: {
        type: 'string',
        description: 'Optional keyword filter across tool names and descriptions.',
      },
    },
    additionalProperties: false,
  },
};

const MCP_CALL_TOOL_SPEC = {
  type: 'function',
  name: 'mcp_call_tool',
  description: 'Invoke a discovered pooled MCP tool by server and tool name.',
  inputSchema: {
    type: 'object',
    properties: {
      server: {
        type: 'string',
        description: 'MCP server name.',
      },
      tool: {
        type: 'string',
        description: 'MCP tool name.',
      },
      arguments: {
        type: 'object',
        description: 'JSON arguments for the MCP tool.',
      },
    },
    required: ['server', 'tool'],
    additionalProperties: false,
  },
};

function sanitizeToolSegment(raw, maxLen = 28) {
  let cleaned = String(raw || '')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .replace(/^_+/, '');
  if (!cleaned) cleaned = 'tool';
  return cleaned.slice(0, maxLen);
}

function supportsNativeToolSearch(model) {
  return typeof model === 'string' && /^gpt-5(?:\.\d+)?(?:$|[-_])/i.test(model.trim());
}

/**
 * Build Codex dynamicTools specs + routing maps for discovered pooled MCP tools.
 * Note: codex app-server reserves the `mcp__` prefix on FunctionDynamicToolSpec names,
 * so direct tools use `mcp_<server>__<tool>` (single underscore after `mcp`).
 */
export function buildMcpDynamicTools({
  mcpServers = [],
  mcpTools = [],
  wireMode = 'chat_bridge',
  model = '',
  directLimit = 16,
  deferLoading = undefined,
}) {
  const dynamicTools = [];
  const dynamicMap = new Map();
  const namespaceMap = new Map();
  const serverSpecs = new Map();
  for (const s of mcpServers) {
    serverSpecs.set(s.name, s);
  }

  if (mcpServers.length === 0 && mcpTools.length === 0) {
    return { dynamicTools, dynamicMap, namespaceMap, serverSpecs, progressiveOnly: false };
  }

  const useDeferNamespace =
    wireMode === 'responses' &&
    (deferLoading === true ||
      (deferLoading !== false && supportsNativeToolSearch(model) && mcpTools.length > directLimit));

  if (useDeferNamespace) {
    const byServer = new Map();
    for (const t of mcpTools) {
      let arr = byServer.get(t.serverName);
      if (!arr) {
        arr = [];
        byServer.set(t.serverName, arr);
      }
      arr.push(t);
    }
    const usedNs = new Set(['ask_boss', 'mcp_list_tools', 'mcp_call_tool']);
    for (const [serverName, tools] of byServer.entries()) {
      let nsName = `mcp_${sanitizeToolSegment(serverName, 36)}`;
      let suffix = 2;
      while (usedNs.has(nsName)) {
        nsName = `mcp_${sanitizeToolSegment(serverName, 32)}_${suffix++}`;
      }
      usedNs.add(nsName);
      const usedNsTools = new Set();
      dynamicTools.push({
        type: 'namespace',
        name: nsName,
        description: `Pooled MCP server "${serverName}" tools`,
        tools: tools.map((t) => {
          let safeTool = sanitizeToolSegment(t.toolName, 48);
          let tSuffix = 2;
          while (usedNsTools.has(safeTool)) {
            safeTool = `${sanitizeToolSegment(t.toolName, 42)}_${tSuffix++}`;
          }
          usedNsTools.add(safeTool);
          namespaceMap.set(`${nsName}\0${safeTool}`, t);
          return {
            type: 'function',
            name: safeTool,
            description: t.description || `MCP tool ${serverName}/${t.toolName}`,
            deferLoading: true,
            inputSchema: normalizeMcpInputSchema(t.inputSchema),
          };
        }),
      });
    }
    dynamicTools.push(MCP_LIST_TOOLS_SPEC, MCP_CALL_TOOL_SPEC);
    return { dynamicTools, dynamicMap, namespaceMap, serverSpecs, progressiveOnly: true };
  }

  // Progressive-disclosure catalog pair is always available when MCP servers are present.
  dynamicTools.push(MCP_LIST_TOOLS_SPEC, MCP_CALL_TOOL_SPEC);

  const progressiveOnly = mcpTools.length > directLimit;
  if (!progressiveOnly) {
    const usedNames = new Set(['ask_boss', 'mcp_list_tools', 'mcp_call_tool']);
    for (const t of mcpTools) {
      const sPart = sanitizeToolSegment(t.serverName, 24);
      const tPart = sanitizeToolSegment(t.toolName, 30);
      let candidate = `mcp_${sPart}__${tPart}`;
      let idx = 2;
      while (usedNames.has(candidate)) {
        candidate = `mcp_${sPart}__${tPart.slice(0, 24)}_${idx++}`;
      }
      usedNames.add(candidate);
      dynamicMap.set(candidate, t);
      dynamicTools.push({
        type: 'function',
        name: candidate,
        description: `[MCP ${t.serverName}] ${t.description || t.toolName}`,
        inputSchema: normalizeMcpInputSchema(t.inputSchema),
      });
    }
  }

  return { dynamicTools, dynamicMap, namespaceMap, serverSpecs, progressiveOnly };
}

function buildWorkspaceDeveloperInstructions({ userInstructions, context, mcpTools, mcpErrors, progressiveOnly, isReadOnly = false }) {
  const sections = [];
  if (typeof userInstructions === 'string' && userInstructions.trim()) {
    sections.push(userInstructions.trim());
  }

  if (context && Array.isArray(context.skills) && context.skills.length > 0) {
    const lines = [
      '<workspace_skills>',
      'Resolved skills (precedence Repo > Plugin > Global, deduplicated by name):',
    ];
    for (const sk of context.skills.slice(0, 120)) {
      const desc = sk.description ? `: ${sk.description}` : '';
      lines.push(`- ${sk.name} [${sk.layer}/${sk.host}]${desc} (SKILL.md: ${sk.skill_md})`);
    }
    if (context.skills.length > 120) {
      lines.push(`- ... (${context.skills.length - 120} more skills omitted)`);
    }
    lines.push('</workspace_skills>');
    sections.push(lines.join('\n'));
  }

  if (!isReadOnly && context && Array.isArray(context.mcp_servers) && context.mcp_servers.length > 0) {
    const lines = [
      '<workspace_mcp_servers>',
      `Available pooled MCP servers (${progressiveOnly ? 'call mcp_list_tools then mcp_call_tool' : 'direct mcp_<server>__<tool> or mcp_list_tools / mcp_call_tool'}):`,
    ];
    for (const srv of context.mcp_servers) {
      const count = mcpTools.filter((t) => t.serverName === srv.name).length;
      const err = mcpErrors.find((e) => e.name === srv.name);
      if (err) {
        lines.push(`- ${srv.name} [${srv.layer}/${srv.transport}]: unavailable (${err.error})`);
      } else {
        lines.push(`- ${srv.name} [${srv.layer}/${srv.transport}]: ${count} tool(s)`);
      }
    }
    lines.push('</workspace_mcp_servers>');
    sections.push(lines.join('\n'));
  }

  return sections.length > 0 ? sections.join('\n\n') : null;
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

const BWRAP_BLOCKED_RE = /bwrap:|RTM_NEWADDR|uid map|Operation not permitted|Permission denied/i;
const VALID_LINUX_SANDBOX_MODES = new Set(['auto', 'bwrap', 'landlock']);

function normalizeProbeResult(res) {
  const status = res?.status ?? res?.code ?? res?.exitCode ?? (res?.error ? 1 : null);
  return {
    status,
    stdout: typeof res?.stdout === 'string' ? res.stdout : '',
    stderr: typeof res?.stderr === 'string' ? res.stderr : '',
    error: res?.error || null,
  };
}

/**
 * Detect whether `codex sandbox` can use bubblewrap (`bwrap`) on Linux or must
 * fall back to Codex's legacy Landlock sandbox (`features.use_legacy_landlock=true`).
 * Never disables sandboxing.
 */
export function detectLinuxSandboxMode({
  codexBin = 'codex',
  env = process.env,
  platform = process.platform,
  runProbe = null,
} = {}) {
  if (platform !== 'linux') {
    return { mode: 'default', useLegacyLandlock: false, reason: 'non_linux' };
  }

  const rawOverride = typeof env?.RELAY_LINUX_SANDBOX === 'string' ? env.RELAY_LINUX_SANDBOX.trim() : '';
  const override = rawOverride.toLowerCase();
  if (override) {
    if (!VALID_LINUX_SANDBOX_MODES.has(override)) {
      throw new Error(`Invalid RELAY_LINUX_SANDBOX "${rawOverride}": expected auto, bwrap, or landlock`);
    }
    if (override === 'bwrap') {
      return { mode: 'bwrap', useLegacyLandlock: false, reason: 'override_bwrap' };
    }
    if (override === 'landlock') {
      return { mode: 'landlock', useLegacyLandlock: true, reason: 'override_landlock' };
    }
  }

  const bin =
    (typeof codexBin === 'string' && codexBin.trim()) ||
    (typeof env?.RELAY_CODEX_BIN === 'string' && env.RELAY_CODEX_BIN.trim()) ||
    'codex';

  const probeEnv = { ...(env || {}) };
  for (const key of SENSITIVE_ENV_KEYS) {
    delete probeEnv[key];
  }
  delete probeEnv.RELAY_BRIDGE_TOKEN;

  const invokeProbe = (args) => {
    const probeOpts = {
      env: probeEnv,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    try {
      const raw = typeof runProbe === 'function' ? runProbe(bin, args, probeOpts) : spawnSync(bin, args, probeOpts);
      return normalizeProbeResult(raw);
    } catch (err) {
      return { status: null, stdout: '', stderr: err?.message || '', error: err };
    }
  };

  const bwrapRes = invokeProbe(['sandbox', '--', '/bin/true']);
  if (!bwrapRes.error && bwrapRes.status === 0) {
    return { mode: 'bwrap', useLegacyLandlock: false, reason: 'bwrap_ok' };
  }

  const bwrapOutput = `${bwrapRes.stderr}\n${bwrapRes.stdout}`;
  if (BWRAP_BLOCKED_RE.test(bwrapOutput)) {
    const landlockRes = invokeProbe(['sandbox', '-c', 'features.use_legacy_landlock=true', '--', '/bin/true']);
    if (!landlockRes.error && landlockRes.status === 0) {
      return { mode: 'landlock', useLegacyLandlock: true, reason: 'bwrap_blocked_fallback_landlock' };
    }
    return { mode: 'default', useLegacyLandlock: false, reason: 'landlock_probe_failed' };
  }

  return {
    mode: 'default',
    useLegacyLandlock: false,
    reason: bwrapRes.error ? 'probe_error' : 'bwrap_probe_failed',
  };
}

export function assertSandboxCompatibleWithLinuxSandbox(sandbox, linuxSandbox) {
  if (sandbox === 'workspace-write' && linuxSandbox?.useLegacyLandlock) {
    throw new Error(LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR);
  }
}

export function buildCodexConfigToml(bridgeUrl, { useLegacyLandlock = false } = {}) {
  const lines = [
    'model_provider = "relay"',
    'approval_policy = "never"',
    '',
    '[model_providers.relay]',
    'name = "Relay"',
    `base_url = ${tomlString(bridgeUrl)}`,
    'wire_api = "responses"',
    'env_key = "RELAY_BRIDGE_TOKEN"',
    'supports_websockets = false',
  ];
  if (useLegacyLandlock) {
    lines.push('', '[features]', 'use_legacy_landlock = true');
  }
  lines.push('');
  return lines.join('\n');
}

function extractQuestion(args) {
  if (typeof args === 'string') return args;
  if (args && typeof args === 'object') {
    if (typeof args.question === 'string' && args.question.trim()) {
      return args.question;
    }
    return JSON.stringify(args);
  }
  return '';
}

function redactKnownSecrets(text, secrets) {
  if (typeof text !== 'string' || !text || !secrets || secrets.size === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join('<redacted>');
    }
  }
  return out;
}

function stripAnsiAndControl(raw) {
  return String(raw || '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

export function formatTaskLabel(prompt, maxChars = 64) {
  const flat = stripAnsiAndControl(prompt)
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return 'relay worker';
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function formatCommandPreview(cmd, maxChars = 48) {
  let raw = '';
  if (Array.isArray(cmd)) {
    if (
      cmd.length >= 3 &&
      /(?:^|\/)(?:ba|z)?sh$/.test(String(cmd[0] || '')) &&
      /^-[a-z]*c$/.test(String(cmd[1] || ''))
    ) {
      raw = String(cmd[2] || '');
    } else {
      raw = cmd.map((part) => String(part ?? '')).join(' ');
    }
  } else if (typeof cmd === 'string') {
    raw = cmd;
    const unwrapped = /^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-[a-z]*c\s+(?:'([^']+)'|"([^"]+)"|(.+))$/.exec(raw.trim());
    if (unwrapped) {
      raw = unwrapped[1] ?? unwrapped[2] ?? unwrapped[3] ?? raw;
    }
  }
  const flat = stripAnsiAndControl(raw)
    .replace(/\s+/g, ' ')
    .trim();
  if (!flat) return '';
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function formatStepLabel(item) {
  if (!item || typeof item !== 'object') return null;
  const type = typeof item.type === 'string' ? item.type : '';
  if (type === 'userMessage') return null;
  if (type === 'agentMessage') return 'writing answer...';
  if (type === 'reasoning') return 'thinking...';

  if (type === 'commandExecution') {
    const cmd = formatCommandPreview(item.command || item.parsedCmd || item.tool || '', 44);
    return cmd ? `bash: ${cmd}` : 'bash: running command';
  }

  if (type === 'mcpToolCall') {
    const srv = typeof item.server === 'string' ? item.server.trim() : '';
    const tl = typeof item.tool === 'string' ? item.tool.trim() : '';
    if (srv && tl) return formatCommandPreview(`mcp: ${srv}/${tl}`, 48);
    if (tl) return formatCommandPreview(`mcp: ${tl}`, 48);
    return 'mcp: calling tool';
  }

  if (type === 'dynamicToolCall') {
    const tl = typeof item.tool === 'string' ? item.tool.trim() : '';
    if (tl === 'ask_boss') return 'ask_boss: waiting';
    if (typeof item.namespace === 'string' && item.namespace && tl) {
      const ns = item.namespace.replace(/^mcp_/, '');
      return formatCommandPreview(`mcp: ${ns}/${tl}`, 48);
    }
    if (tl === 'mcp_call_tool') {
      let args = item.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          args = null;
        }
      }
      if (args && typeof args === 'object' && args.server && args.tool) {
        return formatCommandPreview(`mcp: ${args.server}/${args.tool}`, 48);
      }
      return 'mcp: call_tool';
    }
    if (tl === 'mcp_list_tools') return 'mcp: list_tools';
    const mcpMatch = /^mcp_([^_]+)__(.+)$/.exec(tl);
    if (mcpMatch) return formatCommandPreview(`mcp: ${mcpMatch[1]}/${mcpMatch[2]}`, 48);
    if (tl) return formatCommandPreview(`tool: ${tl}`, 48);
    return 'tool: running';
  }

  if (type === 'fileChange') {
    const file =
      (typeof item.path === 'string' && item.path) ||
      (typeof item.file === 'string' && item.file) ||
      (Array.isArray(item.changes) && typeof item.changes[0]?.path === 'string' && item.changes[0].path) ||
      '';
    const cleanFile = formatCommandPreview(file, 44);
    return cleanFile ? `edit: ${cleanFile}` : 'editing files...';
  }

  if (type === 'webSearch') {
    const q = formatCommandPreview(item.query || '', 44);
    return q ? `search: ${q}` : 'web search...';
  }

  if (typeof item.tool === 'string' && item.tool.trim() && item.tool.trim() !== 'agentMessage') {
    return formatCommandPreview(`tool: ${item.tool.trim()}`, 48);
  }
  return type ? 'working...' : null;
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.total && typeof raw.total === 'object' ? raw.total : raw;
  const num = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return undefined;
  };
  const input = num(src.input_tokens, src.inputTokens, src.prompt_tokens, src.promptTokens);
  const output = num(src.output_tokens, src.outputTokens, src.completion_tokens, src.completionTokens);
  const cached = num(
    src.cached_tokens,
    src.cachedInputTokens,
    src.cached_input_tokens,
    src.input_tokens_details?.cached_tokens,
    src.prompt_tokens_details?.cached_tokens,
  );
  const total = num(
    src.total_tokens,
    src.totalTokens,
    input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined,
  );
  if (total === undefined && input === undefined && output === undefined && cached === undefined) {
    return null;
  }
  return {
    total_tokens: total ?? 0,
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cached_tokens: cached ?? 0,
  };
}

function sanitizeToolCalls(list, secrets, limit = 50) {
  if (!Array.isArray(list) || list.length === 0) return [];
  return list.slice(-limit).map((tc) => ({
    ...tc,
    tool: typeof tc.tool === 'string' ? redactKnownSecrets(tc.tool, secrets) : String(tc.tool ?? ''),
  }));
}

function isPathSameOrInside(targetPath, parentPath) {
  const rel = path.relative(parentPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function looksLikeGitDir(dirPath) {
  try {
    const headStat = fs.statSync(path.join(dirPath, 'HEAD'));
    if (headStat.isFile()) return true;
  } catch {}
  try {
    const objStat = fs.statSync(path.join(dirPath, 'objects'));
    if (objStat.isDirectory()) return true;
  } catch {}
  return false;
}

/**
 * Detect whether `cwd` (or an ancestor containing `.git`) is a linked git worktree
 * and return extra writable git roots verified via bidirectional ownership check.
 * Returns null for regular repos, symlinks, invalid `.git` files, or unverified targets.
 */
export function resolveLinkedWorktreeWritableRoots(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  let cwdReal;
  try {
    cwdReal = fs.realpathSync(cwd);
  } catch {
    return null;
  }

  let dir = cwdReal;
  let dotGitPath = null;
  let dotGitStat = null;
  while (true) {
    const candidate = path.join(dir, '.git');
    try {
      const st = fs.lstatSync(candidate);
      dotGitPath = candidate;
      dotGitStat = st;
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!dotGitPath || !dotGitStat) return null;
  // Normal repo (.git dir) or symlinked .git: do not add external writable roots.
  if (dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) return null;

  let dotGitContent;
  try {
    dotGitContent = readSafeRegularFile(dotGitPath, { maxBytes: 4096, label: '.git' });
  } catch {
    return null;
  }
  const firstLine = dotGitContent.split(/\r?\n/, 1)[0] || '';
  const match = /^gitdir:\s*(.+?)\s*$/.exec(firstLine);
  if (!match || !match[1] || /[\x00-\x1f\x7f]/.test(match[1])) {
    return null;
  }

  const candidateGitDir = path.resolve(dir, match[1]);
  let gitDirReal;
  try {
    const gitDirLstat = fs.lstatSync(candidateGitDir);
    if (gitDirLstat.isSymbolicLink() || !gitDirLstat.isDirectory()) return null;
    gitDirReal = fs.realpathSync(candidateGitDir);
    if (!fs.statSync(gitDirReal).isDirectory()) return null;
  } catch {
    return null;
  }

  // Bidirectional ownership check: <gitdir>/gitdir must be a regular file pointing back to <worktree>/.git.
  let dotGitReal;
  let backPtrReal;
  try {
    const backPtrContent = readSafeRegularFile(path.join(gitDirReal, 'gitdir'), {
      maxBytes: 4096,
      label: 'worktree gitdir',
    }).trim();
    if (!backPtrContent || /[\x00-\x1f\x7f]/.test(backPtrContent)) return null;
    dotGitReal = fs.realpathSync(dotGitPath);
    backPtrReal = fs.realpathSync(path.resolve(gitDirReal, backPtrContent));
  } catch {
    return null;
  }
  if (backPtrReal !== dotGitReal) return null;

  const extraGitRoots = [];
  const addRoot = (rootPath) => {
    if (!rootPath) return;
    if (isPathSameOrInside(rootPath, cwdReal)) return;
    if (!extraGitRoots.includes(rootPath)) extraGitRoots.push(rootPath);
  };
  addRoot(gitDirReal);

  // Resolve common git dir (<gitdir>/commondir if present, else <gitdir>/../..).
  let commonCandidate = path.dirname(path.dirname(gitDirReal));
  const commonDirFile = path.join(gitDirReal, 'commondir');
  try {
    const st = fs.lstatSync(commonDirFile);
    if (!st.isSymbolicLink() && st.isFile()) {
      const commonContent = readSafeRegularFile(commonDirFile, {
        maxBytes: 4096,
        label: 'worktree commondir',
      }).trim();
      if (commonContent && !/[\x00-\x1f\x7f]/.test(commonContent)) {
        commonCandidate = path.resolve(gitDirReal, commonContent);
      } else {
        commonCandidate = null;
      }
    } else {
      commonCandidate = null;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') commonCandidate = null;
  }

  if (commonCandidate) {
    try {
      const commonReal = fs.realpathSync(commonCandidate);
      if (fs.statSync(commonReal).isDirectory() && looksLikeGitDir(commonReal)) {
        addRoot(commonReal);
      }
    } catch {}
  }

  if (extraGitRoots.length === 0) return null;
  return [cwdReal, ...extraGitRoots];
}

function sanitizeJobSnapshot(job) {
  const secrets = job._knownSecrets || null;
  return {
    job_id: job.job_id,
    caller_id: job.caller_id,
    thread_id: job.thread_id,
    turn_id: job.turn_id,
    status: job.status,
    label: redactKnownSecrets(job.label || formatTaskLabel(job.prompt), secrets),
    cwd: job.cwd,
    model: job.model || null,
    model_profile: job.model_profile || null,
    reasoning_effort: job.reasoning_effort || null,
    base_url: job.base_url ? stripUrlCredentials(job.base_url) : job.base_url,
    wire_mode: job.wire_mode,
    read_only: job.read_only,
    sandbox: job.sandbox || (job.read_only ? 'read-only' : 'workspace-write'),
    steps: job.steps,
    active_step: job.active_step,
    active_tool: redactKnownSecrets(
      Array.isArray(job.active_tool) ? formatCommandPreview(job.active_tool, 120) : job.active_tool,
      secrets,
    ),
    active_step_label: redactKnownSecrets(job.active_step_label || null, secrets),
    pending_question: job.pending_ask_boss ? redactKnownSecrets(job.pending_ask_boss.question, secrets) : null,
    pending_call_id: job.pending_ask_boss ? (job.pending_ask_boss.callId ?? null) : null,
    skills_count: job.workspace_context?.skills?.length ?? 0,
    mcp_servers: job.mcp_servers_connected || [],
    output_text: redactKnownSecrets(job.output_text, secrets),
    reasoning_text: redactKnownSecrets(job.reasoning_text, secrets),
    tool_calls: sanitizeToolCalls(job.tool_calls, secrets, 50),
    error: redactKnownSecrets(job.error, secrets),
    usage: normalizeUsage(job.usage),
    created_at: job.created_at,
    started_at: job.started_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at,
  };
}

/**
 * Low-level stdio JSON-RPC client for one `codex app-server --listen stdio://` process.
 */
class CodexAppServerProcess extends EventEmitter {
  constructor({
    codexHome,
    bridgeBaseUrl,
    bridgeToken,
    codexBin = 'codex',
    env = process.env,
    platform = process.platform,
    runProbe = null,
    logger = () => {},
  }) {
    super();
    this.codexHome = codexHome;
    this.bridgeBaseUrl = bridgeBaseUrl;
    this.bridgeToken = bridgeToken;
    this.codexBin = codexBin;
    this.env = env || process.env;
    this.platform = platform;
    this.runProbe = runProbe;
    this.logger = logger;

    this.child = null;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.readyPromise = null;
    this.closed = false;
    this.linuxSandbox = null;
  }

  async ensureStarted() {
    if (this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = this._spawnAndInit().catch((err) => {
      this.readyPromise = null;
      throw err;
    });
    return this.readyPromise;
  }

  async _spawnAndInit() {
    fs.mkdirSync(this.codexHome, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.codexHome, 0o700);
    const bridgeV1Url = `${this.bridgeBaseUrl}/v1`;
    const configTomlPath = path.join(this.codexHome, 'config.toml');
    // Write base config without [features] first so probing tests actual bwrap availability.
    fs.writeFileSync(configTomlPath, buildCodexConfigToml(bridgeV1Url), { mode: 0o600 });

    const childEnv = { ...this.env };
    for (const key of SENSITIVE_ENV_KEYS) {
      delete childEnv[key];
    }
    childEnv.CODEX_HOME = this.codexHome;
    childEnv.RELAY_BRIDGE_TOKEN = this.bridgeToken;

    this.linuxSandbox = detectLinuxSandboxMode({
      codexBin: this.codexBin,
      env: childEnv,
      platform: this.platform,
      runProbe: this.runProbe,
    });
    if (this.linuxSandbox.useLegacyLandlock) {
      fs.writeFileSync(
        configTomlPath,
        buildCodexConfigToml(bridgeV1Url, { useLegacyLandlock: true }),
        { mode: 0o600 },
      );
      this.logger(`linux sandbox fallback active: mode=${this.linuxSandbox.mode} (${this.linuxSandbox.reason})`);
    }

    const appServerArgs = ['app-server'];
    if (this.linuxSandbox.useLegacyLandlock) {
      appServerArgs.push('-c', 'features.use_legacy_landlock=true');
    }
    appServerArgs.push('--listen', 'stdio://');

    this.closed = false;
    this.child = spawn(this.codexBin, appServerArgs, {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new StringDecoder('utf8');
    let lineBuf = '';

    this.child.stdout.on('data', (chunk) => {
      lineBuf += decoder.write(chunk);
      let nl;
      while ((nl = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.logger(`codex stdout non-JSON: ${line}`);
          continue;
        }
        this._dispatchIncoming(msg);
      }
    });

    this.child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.logger(`codex stderr: ${text}`);
    });

    this.child.stdin.on('error', (err) => {
      this.logger(`codex stdin error: ${err?.code || err?.message || err}`);
      this._handleExit(null, null, err);
    });

    this.child.on('error', (err) => {
      this._handleExit(null, null, err);
    });

    this.child.on('exit', (code, signal) => {
      this._handleExit(code, signal, null);
    });

    await this.request('initialize', {
      clientInfo: { name: 'relayd', version: '0.3.6' },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized', {});

    // Warm up one ephemeral thread at startup so the first user job does not pay cold skill-scan latency.
    try {
      await this.request('thread/start', {
        cwd: this.codexHome,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
      });
    } catch (err) {
      this.logger(`warmup thread/start skipped: ${err.message}`);
    }
  }

  _dispatchIncoming(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.emit('serverRequest', msg);
      return;
    }

    if (typeof msg.method === 'string') {
      this.emit('notification', msg);
    }
  }

  _handleExit(code, signal, err) {
    if (this.closed) return;
    this.closed = true;
    this.readyPromise = null;
    const reason = err
      ? `codex app-server error: ${err.message}`
      : `codex app-server exited (code=${code}, signal=${signal})`;

    for (const entry of this.pending.values()) {
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    this.emit('exit', { code, signal, error: reason });
  }

  _safeWrite(obj) {
    if (!this.child || this.closed || !this.child.stdin || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(obj)}\n`, () => {});
      return true;
    } catch (err) {
      this.logger(`codex stdin write error: ${err?.message || err}`);
      return false;
    }
  }

  request(method, params) {
    if (!this.child || this.closed || !this.child.stdin || !this.child.stdin.writable) {
      return Promise.reject(new Error('codex app-server is not running'));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
          if (err) {
            const entry = this.pending.get(id);
            if (entry) {
              this.pending.delete(id);
              entry.reject(err);
            }
          }
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    this._safeWrite({ method, params });
  }

  replyResult(id, result) {
    this._safeWrite({ id, result });
  }

  replyError(id, code, message) {
    this._safeWrite({ id, error: { code, message } });
  }

  async shutdown() {
    this.closed = true;
    this.readyPromise = null;
    for (const entry of this.pending.values()) {
      entry.reject(new Error('codex app-server shutting down'));
    }
    this.pending.clear();

    if (!this.child) return;
    const proc = this.child;
    this.child = null;
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          resolve();
        }, 1500);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

/**
 * Job multiplexer orchestrating concurrent Codex threads/turns behind a FIFO semaphore.
 */
export class RelayJobManager extends EventEmitter {
  constructor({
    config,
    configDetails = null,
    bridge,
    codexBin = process.env.RELAY_CODEX_BIN || 'codex',
    env = process.env,
    platform = process.platform,
    runProbe = null,
    mcpHub = null,
    logger = () => {},
  }) {
    super();
    this.config = config;
    this.bridge = bridge;
    this.codexBin = codexBin;
    this.env = env || process.env;
    this.logger = logger;

    this.maxConcurrentCeiling = null;
    this._hasExplicitGlobalMax = false;
    this._modelsCatalog = {};
    this.modelLimits = new Map();
    this.modelRawToProfiles = new Map();
    this.modelActiveSlots = new Map();
    this.maxConcurrent = config.max_concurrent;
    this.activeSlots = 0;
    this.waitQueue = [];
    this._initConcurrencyFromConfig(configDetails);
    // Serialize queued RPC kickstarts (thread/start -> turn/start) in strict FIFO dequeue order.
    this._launchChain = Promise.resolve();
    this._skillsSyncChain = Promise.resolve();
    this._lastExtraRootsKey = null;
    this._codexGeneration = 0;
    this.maxRetainedCompletedJobs = Number.isInteger(config.max_retained_jobs) && config.max_retained_jobs > 0
      ? config.max_retained_jobs
      : 200;

    this.knownSecrets = new Set();
    for (const candidate of [config.api_key, bridge?.token, this.env.RELAY_API_KEY]) {
      if (typeof candidate === 'string' && candidate.trim().length >= 4) {
        this.knownSecrets.add(candidate.trim());
      }
    }
    try {
      const initialFileCfg = config.paths?.configFile ? readConfigFile(config.paths.configFile) : {};
      for (const secret of collectConfigSecrets({ config, fileCfg: initialFileCfg }, this.env)) {
        this.knownSecrets.add(secret);
      }
    } catch {}

    this.jobs = new Map();
    this.threadToJob = new Map();
    this.inbox = [];
    this.waiters = new Set();
    this.subscribers = new Set();

    this.mcpHub =
      mcpHub ||
      new McpHub({
        mcpIdleTtlMs: config.mcp_idle_ttl_ms ?? DEFAULT_MCP_IDLE_TTL_MS,
        env: this.env,
        logger,
      });

    this.codex = new CodexAppServerProcess({
      codexHome: config.paths.codexHome,
      bridgeBaseUrl: bridge.baseUrl,
      bridgeToken: bridge.token,
      codexBin,
      env: this.env,
      platform,
      runProbe,
      logger,
    });

    this.codex.on('serverRequest', (msg) => this._handleServerRequest(msg));
    this.codex.on('notification', (msg) => this._handleNotification(msg));
    this.codex.on('exit', ({ error }) => this._handleCodexCrash(error));
  }

  async init() {
    await this.codex.ensureStarted();
    try {
      const baseCtx = resolveWorkspaceContext(this.config.paths.codexHome, 'auto', {
        skipRepo: true,
        env: this.env,
      });
      await this._syncSharedSkills(baseCtx);
    } catch (err) {
      this.logger(`initial skills sync warning: ${err?.message || err}`);
    }
  }

  _syncSharedSkills(context) {
    if (!context) return Promise.resolve();
    const run = async () => {
      const roots = Array.isArray(context.global_plugin_skill_roots) ? context.global_plugin_skill_roots : [];
      const rootsKey = JSON.stringify(roots);
      if (rootsKey === this._lastExtraRootsKey) return;

      if (roots.length > 0 || this._lastExtraRootsKey !== null) {
        await this.codex.request('skills/extraRoots/set', { extraRoots: roots }).catch((err) => {
          this.logger(`skills/extraRoots/set skipped: ${err?.message || err}`);
        });
      }
      this._lastExtraRootsKey = rootsKey;
    };
    const next = this._skillsSyncChain.then(run, run);
    this._skillsSyncChain = next;
    return next;
  }

  getWorkspaceContext(cwd, callerHost = 'auto') {
    return resolveWorkspaceContext(path.resolve(cwd || process.cwd()), callerHost, { env: this.env });
  }

  _readLimitsSnapshot() {
    const fileCfg = this.config.paths?.configFile ? readConfigFile(this.config.paths.configFile) : {};
    const fileCeiling =
      fileCfg.max_concurrent !== undefined && fileCfg.max_concurrent !== null
        ? parseMaxConcurrent(fileCfg.max_concurrent)
        : null;
    const fileReasoningEffort =
      fileCfg.reasoning_effort !== undefined && fileCfg.reasoning_effort !== null
        ? normalizeReasoningEffort(fileCfg.reasoning_effort, 'reasoning_effort')
        : null;
    const modelsCatalog = normalizeModelsCatalog(fileCfg.models);
    const modelLimits = new Map();
    const modelRawToProfiles = new Map();
    let sumModelLimits = 0;
    for (const entry of Object.values(modelsCatalog)) {
      if (entry.max_concurrent !== undefined) {
        modelLimits.set(entry.name, entry.max_concurrent);
        sumModelLimits += entry.max_concurrent;
      }
      let profiles = modelRawToProfiles.get(entry.model);
      if (!profiles) {
        profiles = [];
        modelRawToProfiles.set(entry.model, profiles);
      }
      profiles.push(entry.name);
    }
    return {
      fileCfg,
      fileCeiling,
      fileReasoningEffort,
      modelsCatalog,
      modelLimits,
      modelRawToProfiles,
      sumModelLimits,
    };
  }

  _initConcurrencyFromConfig(configDetails) {
    let snapshot;
    try {
      snapshot = this._readLimitsSnapshot();
    } catch {
      snapshot = {
        fileCfg: {},
        fileCeiling: null,
        modelsCatalog: {},
        modelLimits: new Map(),
        modelRawToProfiles: new Map(),
        sumModelLimits: 0,
      };
    }

    this.maxConcurrentCeiling = snapshot.fileCeiling;
    this._modelsCatalog = snapshot.modelsCatalog;
    this.modelLimits = snapshot.modelLimits;
    this.modelRawToProfiles = snapshot.modelRawToProfiles;

    const initialSource = configDetails?.sources?.max_concurrent || null;
    const configuredMax =
      this.config.max_concurrent !== undefined && this.config.max_concurrent !== null
        ? parseMaxConcurrent(this.config.max_concurrent, DEFAULT_MAX_CONCURRENT)
        : DEFAULT_MAX_CONCURRENT;

    if (snapshot.fileCeiling !== null) {
      if (initialSource === 'flag' || initialSource === 'env:RELAY_MAX_CONCURRENT') {
        this.maxConcurrent = Math.min(configuredMax, snapshot.fileCeiling);
      } else {
        this.maxConcurrent = snapshot.fileCeiling;
      }
      this._hasExplicitGlobalMax = true;
    } else if (initialSource && initialSource !== 'default') {
      this.maxConcurrent = configuredMax;
      this._hasExplicitGlobalMax = true;
    } else if (!initialSource && this.config.max_concurrent !== undefined && this.config.max_concurrent !== DEFAULT_MAX_CONCURRENT) {
      this.maxConcurrent = configuredMax;
      this._hasExplicitGlobalMax = true;
    } else {
      this.maxConcurrent = Math.max(DEFAULT_MAX_CONCURRENT, snapshot.sumModelLimits);
      this._hasExplicitGlobalMax = false;
    }
    this.config.max_concurrent = this.maxConcurrent;
    this.config.models = redactModelsCatalog(
      snapshot.modelsCatalog,
      typeof snapshot.fileCfg.model === 'string' ? snapshot.fileCfg.model : '',
    );
  }

  reloadConfig({ applyGlobalMax = false } = {}) {
    const prevCeiling = this.maxConcurrentCeiling;
    const snapshot = this._readLimitsSnapshot();
    const changedGlobal = prevCeiling !== snapshot.fileCeiling;

    this.maxConcurrentCeiling = snapshot.fileCeiling;
    this._modelsCatalog = snapshot.modelsCatalog;
    this.modelLimits = snapshot.modelLimits;
    this.modelRawToProfiles = snapshot.modelRawToProfiles;

    if (applyGlobalMax || changedGlobal || !this._hasExplicitGlobalMax) {
      if (snapshot.fileCeiling !== null) {
        this.maxConcurrent = snapshot.fileCeiling;
        this._hasExplicitGlobalMax = true;
      } else {
        this.maxConcurrent = Math.max(DEFAULT_MAX_CONCURRENT, snapshot.sumModelLimits);
        this._hasExplicitGlobalMax = false;
      }
    }

    this.config.max_concurrent = this.maxConcurrent;
    const envReasoningEffort =
      typeof this.env?.RELAY_REASONING_EFFORT === 'string' && this.env.RELAY_REASONING_EFFORT.trim()
        ? normalizeReasoningEffort(this.env.RELAY_REASONING_EFFORT, 'RELAY_REASONING_EFFORT')
        : null;
    this.config.reasoning_effort = envReasoningEffort ?? snapshot.fileReasoningEffort ?? null;
    this.config.models = redactModelsCatalog(
      snapshot.modelsCatalog,
      typeof snapshot.fileCfg.model === 'string' ? snapshot.fileCfg.model : '',
    );

    try {
      for (const secret of collectConfigSecrets({ config: this.config, fileCfg: snapshot.fileCfg }, this.env)) {
        this._registerSecret(secret);
      }
    } catch {}

    this._pumpQueue();
    return {
      ok: true,
      max_concurrent: this.maxConcurrent,
      max_concurrent_ceiling: this.maxConcurrentCeiling,
      reasoning_effort: this.config.reasoning_effort,
      model_concurrency: this._buildModelConcurrencyStats(),
      active_count: this.activeSlots,
      queued_count: this.waitQueue.length,
    };
  }

  _resolveSlotModelKey(modelProfile, model) {
    if (typeof modelProfile === 'string' && modelProfile.trim()) {
      return modelProfile.trim();
    }
    const raw = typeof model === 'string' ? model.trim() : '';
    if (!raw) return '(default)';
    if (this.modelLimits.has(raw)) return raw;
    const matchingProfiles = this.modelRawToProfiles.get(raw);
    if (Array.isArray(matchingProfiles) && matchingProfiles.length === 1) {
      return matchingProfiles[0];
    }
    return raw;
  }

  _getModelLimit(slotModelKey) {
    if (!slotModelKey) return null;
    return this.modelLimits.has(slotModelKey) ? this.modelLimits.get(slotModelKey) : null;
  }

  _getModelActiveCount(slotModelKey) {
    return this.modelActiveSlots.get(slotModelKey) || 0;
  }

  _canAcquireSlot(slotModelKey) {
    if (this.activeSlots >= this.maxConcurrent) return false;
    const modelLimit = this._getModelLimit(slotModelKey);
    if (modelLimit !== null && this._getModelActiveCount(slotModelKey) >= modelLimit) {
      return false;
    }
    return true;
  }

  _hasEligibleWaiterAhead(slotModelKey) {
    for (const item of this.waitQueue) {
      if (!item || item.job.status === 'cancelled') continue;
      const itemKey = this._resolveSlotModelKey(item.job.model_profile, item.job.model);
      if (itemKey === slotModelKey) return true;
      if (this._canAcquireSlot(itemKey)) return true;
    }
    return false;
  }

  _acquireSlot(job, slotModelKey) {
    if (job._holdingSlot) {
      throw new Error(`Invariant violation: job ${job.job_id} already holds a concurrency slot`);
    }
    const key = slotModelKey || this._resolveSlotModelKey(job.model_profile, job.model);
    this.activeSlots += 1;
    this.modelActiveSlots.set(key, (this.modelActiveSlots.get(key) || 0) + 1);
    job._holdingSlot = true;
    job._slotModelKey = key;
  }

  _buildModelConcurrencyStats() {
    const queuedByModel = new Map();
    for (const item of this.waitQueue) {
      if (!item || item.job.status === 'cancelled') continue;
      const key = this._resolveSlotModelKey(item.job.model_profile, item.job.model);
      queuedByModel.set(key, (queuedByModel.get(key) || 0) + 1);
    }
    const keys = new Set([
      ...this.modelLimits.keys(),
      ...this.modelActiveSlots.keys(),
      ...queuedByModel.keys(),
    ]);
    const stats = {};
    for (const key of keys) {
      stats[key] = {
        active_count: this.modelActiveSlots.get(key) || 0,
        queued_count: queuedByModel.get(key) || 0,
        max_concurrent: this._getModelLimit(key),
      };
    }
    return stats;
  }

  getStats() {
    const sb = this.codex.linuxSandbox;
    return {
      codex_pid: this.codex.child?.pid ?? null,
      bridge_port: this.bridge.port,
      active_count: this.activeSlots,
      queued_count: this.waitQueue.length,
      max_concurrent: this.maxConcurrent,
      max_concurrent_ceiling: this.maxConcurrentCeiling,
      model_concurrency: this._buildModelConcurrencyStats(),
      total_jobs: this.jobs.size,
      linux_sandbox: sb
        ? {
            mode: sb.mode,
            use_legacy_landlock: Boolean(sb.useLegacyLandlock),
            reason: sb.reason,
          }
        : null,
      mcp_hub: this.mcpHub.getStats(),
    };
  }

  setMaxConcurrent(limit) {
    const parsed = parseMaxConcurrent(limit, this.maxConcurrent);
    assertMaxConcurrentWithinCeiling(parsed, this.maxConcurrentCeiling);
    this.maxConcurrent = parsed;
    this._hasExplicitGlobalMax = true;
    this.config.max_concurrent = parsed;
    this._pumpQueue();
  }

  _emitEvent(event) {
    const payload = { ts: Date.now(), ...event };
    for (const sub of this.subscribers) {
      if (sub.jobId && sub.jobId !== payload.job_id) continue;
      try {
        sub.onEvent(payload);
      } catch {}
    }
    this.emit('jobEvent', payload);
  }

  _pushInbox(entry) {
    const record = {
      id: makeId('msg'),
      read: false,
      created_at: Date.now(),
      ...entry,
    };
    this.inbox.push(record);
    if (this.inbox.length > 2000) {
      this.inbox.splice(0, this.inbox.length - 2000);
    }
    return record;
  }

  _wakeWaiters(job) {
    const snap = sanitizeJobSnapshot(job);
    for (const waiter of [...this.waiters]) {
      if (waiter.matches(snap)) {
        waiter.resolve(snap);
      }
    }
  }

  _registerSecret(secret) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      this.knownSecrets.add(secret.trim());
    }
  }

  _redact(text) {
    return redactKnownSecrets(text, this.knownSecrets);
  }

  _jobEventMeta(job, { includeToolCalls = true } = {}) {
    const meta = {
      label: this._redact(job.label || formatTaskLabel(job.prompt)),
      model: job.model || null,
      active_step_label: this._redact(job.active_step_label || null),
      usage: normalizeUsage(job.usage),
    };
    if (includeToolCalls) {
      meta.tool_calls = sanitizeToolCalls(job.tool_calls, this.knownSecrets, 10);
    }
    return meta;
  }

  _markAskBossInboxRead(jobId, callId = null) {
    for (const item of this.inbox) {
      if (
        !item.read &&
        item.type === 'ask_boss' &&
        item.job_id === jobId &&
        (!callId || !item.call_id || item.call_id === callId)
      ) {
        item.read = true;
      }
    }
  }

  _pruneCompletedJobs() {
    const completed = [];
    for (const job of this.jobs.values()) {
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
        completed.push(job);
      }
    }
    const excess = completed.length - this.maxRetainedCompletedJobs;
    if (excess <= 0) return;
    completed.sort((a, b) => (a.completed_at || a.updated_at || a.created_at) - (b.completed_at || b.updated_at || b.created_at));
    for (let i = 0; i < excess; i += 1) {
      const old = completed[i];
      if (old.route_cfg) {
        old.route_cfg.api_key = '';
      }
      this.bridge.unregisterRoute?.(old.route_id);
      if (old.thread_id) {
        if (this.threadToJob.get(old.thread_id) === old) {
          this.threadToJob.delete(old.thread_id);
        }
        this.bridge.unbindThread?.(old.thread_id);
      }
      this.jobs.delete(old.job_id);
    }
  }

  _failJob(job, err) {
    if (job.status === 'cancelled') {
      this._releaseSlot(job);
      return;
    }
    if (job.status === 'failed') {
      this._releaseSlot(job);
      return;
    }
    const rawMsg = err instanceof Error ? err.message : String(err || 'Job failed');
    const msg = this._redact(rawMsg);
    if (job.pending_ask_boss) {
      this._markAskBossInboxRead(job.job_id, job.pending_ask_boss.callId);
      job.pending_ask_boss = null;
    }
    job.status = 'failed';
    job.error = msg;
    job.active_step = null;
    job.active_tool = null;
    job.active_step_label = null;
    job._active_tools?.clear();
    job.completed_at = Date.now();
    job.updated_at = Date.now();
    this._releaseSlot(job);
    this._pushInbox({
      type: 'failed',
      caller_id: job.caller_id,
      job_id: job.job_id,
      thread_id: job.thread_id,
      error: job.error,
    });
    this._emitEvent({
      type: 'job.failed',
      job_id: job.job_id,
      thread_id: job.thread_id,
      error: job.error,
      ...this._jobEventMeta(job),
    });
    this._wakeWaiters(job);
    this._pruneCompletedJobs();
  }

  _releaseSlot(job) {
    if (!job._holdingSlot) return;
    job._holdingSlot = false;
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    const key = job._slotModelKey;
    job._slotModelKey = null;
    if (key) {
      const next = (this.modelActiveSlots.get(key) || 0) - 1;
      if (next > 0) {
        this.modelActiveSlots.set(key, next);
      } else {
        this.modelActiveSlots.delete(key);
      }
    }
    this._pumpQueue();
  }

  _enqueueLaunch(job, fn) {
    const run = async () => {
      try {
        await fn();
      } catch (err) {
        this.logger(`queued job launch error (${job.job_id}): ${err?.message || err}`);
      } finally {
        if (job._launchPromise === next) {
          job._launchPromise = null;
        }
      }
    };
    const next = this._launchChain.then(run, run);
    this._launchChain = next;
    job._launchPromise = next;
    return next;
  }

  _pumpQueue() {
    for (let i = this.waitQueue.length - 1; i >= 0; i -= 1) {
      if (!this.waitQueue[i] || this.waitQueue[i].job.status === 'cancelled') {
        this.waitQueue.splice(i, 1);
      }
    }
    let idx = 0;
    while (this.activeSlots < this.maxConcurrent && idx < this.waitQueue.length) {
      const nextItem = this.waitQueue[idx];
      const { job, promptText } = nextItem;
      if (job.status === 'cancelled') {
        this.waitQueue.splice(idx, 1);
        continue;
      }
      const slotKey = this._resolveSlotModelKey(job.model_profile, job.model);
      if (!this._canAcquireSlot(slotKey)) {
        // Leave model-saturated entries queued without head-of-line blocking other models.
        idx += 1;
        continue;
      }
      this.waitQueue.splice(idx, 1);
      this._acquireSlot(job, slotKey);
      job.status = 'running';
      if (!job.started_at) job.started_at = Date.now();
      job.updated_at = Date.now();

      this._enqueueLaunch(job, () => this._launchQueuedJob(job, promptText));
    }
  }

  /**
   * Start a new non-blocking worker job.
   */
  async start(params = {}) {
    const prompt = typeof params.prompt === 'string' ? params.prompt : '';
    if (!prompt.trim()) {
      throw new Error('start requires a non-empty prompt');
    }

    const readOnly = Boolean(params.read_only);
    const rawSandbox = typeof params.sandbox === 'string' ? params.sandbox.trim() : '';
    if (rawSandbox && rawSandbox !== 'read-only' && rawSandbox !== 'workspace-write' && rawSandbox !== 'danger-full-access') {
      throw new Error(`Invalid sandbox "${params.sandbox}" (expected read-only, workspace-write, or danger-full-access)`);
    }
    if (readOnly && rawSandbox && rawSandbox !== 'read-only') {
      throw new Error(`read_only cannot be combined with sandbox "${rawSandbox}"`);
    }
    const effectiveSandbox = rawSandbox || (readOnly ? 'read-only' : 'workspace-write');
    assertSandboxCompatibleWithLinuxSandbox(effectiveSandbox, this.codex.linuxSandbox);

    let requestedMaxConcurrent = null;
    if (params.max_concurrent !== undefined && params.max_concurrent !== null) {
      requestedMaxConcurrent = parseMaxConcurrent(params.max_concurrent, this.maxConcurrent);
      assertMaxConcurrentWithinCeiling(requestedMaxConcurrent, this.maxConcurrentCeiling);
    }

    const nonEmptyStr = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
    const isModelResolved = params.model_resolved === true;

    const jobDetails = resolveConfigWithDetails(
      {
        base_url: nonEmptyStr(params.base_url),
        api_key: nonEmptyStr(params.api_key),
        model: nonEmptyStr(params.model),
        reasoning_effort:
          params.reasoning_effort !== undefined && params.reasoning_effort !== null
            ? params.reasoning_effort
            : undefined,
        wire_mode: nonEmptyStr(params.wire_mode),
        max_concurrent: requestedMaxConcurrent ?? this.maxConcurrent,
        retry_max_attempts: params.retry_max_attempts ?? this.config.retry_max_attempts,
        retry_max_wait_ms: params.retry_max_wait_ms ?? this.config.retry_max_wait_ms,
        mcp_idle_ttl_ms: this.config.mcp_idle_ttl_ms,
        mcp_direct_tool_limit: params.mcp_direct_tool_limit ?? this.config.mcp_direct_tool_limit,
        config_path: this.config.paths.configFile,
        state_dir: this.config.paths.stateDir,
        socket_path: this.config.paths.socketPath,
      },
      this.env,
      { tolerateMissingKeyFile: false, resolveModelProfiles: !isModelResolved },
    );

    if (requestedMaxConcurrent !== null) {
      this.setMaxConcurrent(requestedMaxConcurrent);
    }

    const sameDaemonProfile =
      !this.config.model_profile || this.config.model_profile === jobDetails.config.model_profile;
    const jobCfg = { ...jobDetails.config };
    if (jobDetails.sources.base_url === 'unset' && nonEmptyStr(this.config.base_url)) {
      jobCfg.base_url = this.config.base_url;
    }
    if (jobDetails.sources.model === 'unset' && nonEmptyStr(this.config.model)) {
      jobCfg.model = this.config.model;
    }
    if (!isModelResolved && sameDaemonProfile && jobDetails.sources.api_key === 'none' && nonEmptyStr(this.config.api_key)) {
      const effectiveOrigin = getUrlOrigin(jobCfg.base_url);
      const daemonOrigin = getUrlOrigin(this.config.base_url);
      if (effectiveOrigin !== '' && effectiveOrigin === daemonOrigin) {
        jobCfg.api_key = this.config.api_key;
      }
    }
    if (!isModelResolved && sameDaemonProfile && jobDetails.sources.wire_mode === 'default' && nonEmptyStr(this.config.wire_mode)) {
      jobCfg.wire_mode = this.config.wire_mode;
    }

    if (!jobCfg.base_url) {
      throw new Error(MISSING_BASE_URL_ERROR);
    }
    for (const secret of collectConfigSecrets(jobDetails, this.env)) {
      this._registerSecret(secret);
    }
    this._registerSecret(jobCfg.api_key);

    const cwd = path.resolve(params.cwd || process.cwd());
    const jobId = makeId('job');
    const routeId = makeId('rt');
    const routeUrl = this.bridge.registerRoute(routeId, jobCfg);

    const userDynamicTools = [];
    if (Array.isArray(params.dynamic_tools)) {
      for (const dt of params.dynamic_tools) {
        if (dt && typeof dt === 'object' && dt.name && dt.name !== 'ask_boss') {
          userDynamicTools.push(dt);
        }
      }
    }

    let effectiveModelProfile = jobDetails.config.model_profile || null;
    if (isModelResolved && typeof params.model_profile === 'string' && params.model_profile.trim()) {
      const claimedProfile = params.model_profile.trim();
      const catalogEntry = resolveModelProfile(this._modelsCatalog, claimedProfile);
      if (catalogEntry && catalogEntry.model === jobCfg.model) {
        effectiveModelProfile = catalogEntry.name;
      }
    }
    const slotModelKey = this._resolveSlotModelKey(effectiveModelProfile, jobCfg.model);

    const job = {
      job_id: jobId,
      route_id: routeId,
      route_url: routeUrl,
      route_cfg: jobCfg,
      caller_id: params.caller_id || 'default',
      caller_host: params.caller_host || 'auto',
      prompt,
      label: formatTaskLabel(prompt, 64),
      cwd,
      model: jobCfg.model,
      model_profile: effectiveModelProfile,
      reasoning_effort: jobCfg.reasoning_effort || null,
      base_url: jobCfg.base_url,
      wire_mode: jobCfg.wire_mode,
      read_only: readOnly,
      sandbox: effectiveSandbox,
      developer_instructions: typeof params.developer_instructions === 'string' ? params.developer_instructions : null,
      user_dynamic_tools: userDynamicTools,
      dynamic_tools: [ASK_BOSS_TOOL_SPEC, ...userDynamicTools],
      mcp_defer_loading: params.mcp_defer_loading,
      mcp_direct_tool_limit: jobCfg.mcp_direct_tool_limit,
      mcp_servers_connected: [],
      mcp_tools: [],
      mcp_dynamic_map: new Map(),
      mcp_namespace_map: new Map(),
      mcp_server_specs: new Map(),
      workspace_context: null,
      status: 'queued',
      thread_id: null,
      turn_id: null,
      active_step: null,
      active_tool: null,
      active_step_label: null,
      _active_tools: new Map(),
      steps: 0,
      output_text: '',
      _streaming_text: '',
      reasoning_text: '',
      tool_calls: [],
      pending_ask_boss: null,
      error: null,
      usage: null,
      created_at: Date.now(),
      started_at: null,
      updated_at: Date.now(),
      completed_at: null,
      _knownSecrets: this.knownSecrets,
      _codexGeneration: this._codexGeneration,
      _holdingSlot: false,
      _slotModelKey: null,
      _cancelRequested: false,
      _pendingSteers: [],
      _createPromise: null,
      _launchPromise: null,
      _turnPromise: null,
    };

    this.jobs.set(jobId, job);

    // Enforce global + per-model limits and FIFO fairness for eligible queued waiters.
    if (this._canAcquireSlot(slotModelKey) && !this._hasEligibleWaiterAhead(slotModelKey)) {
      this._acquireSlot(job, slotModelKey);
      job.status = 'running';
      job.started_at = Date.now();
      job.updated_at = Date.now();

      const createPromise = (async () => {
        await this._createThread(job);
        if (job.status === 'failed' || job.status === 'cancelled') {
          return;
        }
        if (job._cancelRequested) {
          this._finalizeCancelled(job);
          return;
        }
        job._turnPromise = this._startTurn(job, job.prompt);
      })().finally(() => {
        if (job._createPromise === createPromise) {
          job._createPromise = null;
        }
      });
      job._createPromise = createPromise;

      await createPromise;
      if (job.status === 'failed') {
        throw new Error(job.error || 'Failed to create Codex thread');
      }
      return {
        job_id: job.job_id,
        thread_id: job.thread_id,
        status: job.status,
        created_at: job.created_at,
      };
    }

    this.waitQueue.push({ job, kind: 'initial', promptText: job.prompt });
    this._emitEvent({
      type: 'job.queued',
      job_id: job.job_id,
      queue_position: this.waitQueue.length,
      ...this._jobEventMeta(job),
    });
    return {
      job_id: job.job_id,
      thread_id: null,
      status: 'queued',
      queue_position: this.waitQueue.length,
      created_at: job.created_at,
    };
  }

  async _createThread(job) {
    try {
      await this.codex.ensureStarted();
      assertSandboxCompatibleWithLinuxSandbox(job.sandbox, this.codex.linuxSandbox);

      const context = resolveWorkspaceContext(job.cwd, job.caller_host, { env: this.env });
      job.workspace_context = context;
      await this._syncSharedSkills(context);

      const isReadOnly = Boolean(job.read_only || job.sandbox === 'read-only');

      const mcpConnected = isReadOnly ? { servers: [], tools: [], errors: [] } : await this.mcpHub.connectContextServers(context.mcp_servers);
      const mcpDynamic = isReadOnly
        ? { dynamicMap: new Map(), namespaceMap: new Map(), serverSpecs: new Map(), dynamicTools: [], progressiveOnly: false }
        : buildMcpDynamicTools({
            mcpServers: context.mcp_servers,
            mcpTools: mcpConnected.tools,
            wireMode: job.wire_mode,
            model: job.model,
            directLimit: job.mcp_direct_tool_limit,
            deferLoading: job.mcp_defer_loading,
          });

      job.mcp_servers_connected = mcpConnected.servers;
      job.mcp_tools = mcpConnected.tools;
      job.mcp_dynamic_map = mcpDynamic.dynamicMap;
      job.mcp_namespace_map = mcpDynamic.namespaceMap;
      job.mcp_server_specs = mcpDynamic.serverSpecs;

      const reserved = new Set(['ask_boss', 'mcp_list_tools', 'mcp_call_tool']);
      const customTools = job.user_dynamic_tools.filter((dt) => !reserved.has(dt.name) && !mcpDynamic.dynamicMap.has(dt.name));
      job.dynamic_tools = [ASK_BOSS_TOOL_SPEC, ...customTools, ...mcpDynamic.dynamicTools];

      const effectiveDevInstructions = buildWorkspaceDeveloperInstructions({
        userInstructions: job.developer_instructions,
        context,
        mcpTools: mcpConnected.tools,
        mcpErrors: mcpConnected.errors,
        progressiveOnly: mcpDynamic.progressiveOnly,
        isReadOnly,
      });

      const providerId = `relay_${job.route_id}`;
      const threadConfig = {
        [`model_providers.${providerId}.name`]: 'Relay',
        [`model_providers.${providerId}.base_url`]: job.route_url,
        [`model_providers.${providerId}.wire_api`]: 'responses',
        [`model_providers.${providerId}.env_key`]: 'RELAY_BRIDGE_TOKEN',
        [`model_providers.${providerId}.supports_websockets`]: false,
      };
      const overriddenSkillPaths = Array.isArray(context.overridden_skill_paths) ? context.overridden_skill_paths : [];
      if (overriddenSkillPaths.length > 0) {
        threadConfig['skills.config'] = overriddenSkillPaths.map((p) => ({ path: p, enabled: false }));
      }
      if (job.reasoning_effort) {
        threadConfig.model_reasoning_effort = job.reasoning_effort;
      }

      const threadParams = {
        cwd: job.cwd,
        modelProvider: providerId,
        approvalPolicy: 'never',
        sandbox: job.sandbox,
        dynamicTools: job.dynamic_tools,
        config: threadConfig,
      };
      if (job.model) {
        threadParams.model = job.model;
      }
      if (effectiveDevInstructions) {
        threadParams.developerInstructions = effectiveDevInstructions;
      }

      const res = await this.codex.request('thread/start', threadParams);
      job.thread_id = res.thread.id;
      if (!job.model) {
        const resolvedModel =
          (typeof res.model === 'string' && res.model.trim()) ||
          (typeof res.thread?.model === 'string' && res.thread.model.trim()) ||
          '';
        if (resolvedModel) job.model = resolvedModel;
      }
      job._codexGeneration = this._codexGeneration;
      job.updated_at = Date.now();
      this.threadToJob.set(job.thread_id, job);
      this.bridge.bindThread(job.thread_id, job.route_cfg);
    } catch (err) {
      this._failJob(job, err);
    }
  }

  async _ensureThreadForFollowup(job) {
    try {
      await this.codex.ensureStarted();
      assertSandboxCompatibleWithLinuxSandbox(job.sandbox, this.codex.linuxSandbox);
      if (!job.thread_id) {
        await this._createThread(job);
        return;
      }
      if (job._codexGeneration !== this._codexGeneration) {
        if (job.workspace_context) {
          await this._syncSharedSkills(job.workspace_context);
        }
        try {
          await this.codex.request('thread/resume', { threadId: job.thread_id });
          job._codexGeneration = this._codexGeneration;
          this.threadToJob.set(job.thread_id, job);
          this.bridge.bindThread(job.thread_id, job.route_cfg);
        } catch (resumeErr) {
          this.logger(`thread/resume failed for ${job.thread_id}, creating fresh thread: ${resumeErr?.message || resumeErr}`);
          const oldTid = job.thread_id;
          if (this.threadToJob.get(oldTid) === job) {
            this.threadToJob.delete(oldTid);
          }
          this.bridge.unbindThread?.(oldTid);
          job.thread_id = null;
          await this._createThread(job);
        }
      }
    } catch (err) {
      this._failJob(job, err);
    }
  }

  async _startTurn(job, promptText) {
    if (job._cancelRequested || job.status === 'cancelled' || job.status === 'failed') {
      return;
    }
    try {
      const turnParams = {
        threadId: job.thread_id,
        input: [{ type: 'text', text: promptText }],
      };
      if (job.reasoning_effort) {
        turnParams.effort = job.reasoning_effort;
      }
      if (job.sandbox === 'workspace-write') {
        const writableRoots = resolveLinkedWorktreeWritableRoots(job.cwd);
        if (writableRoots) {
          turnParams.sandboxPolicy = {
            type: 'workspaceWrite',
            writableRoots,
            networkAccess: false,
          };
        }
      }
      const turnRes = await this.codex.request('turn/start', turnParams);
      job.turn_id = turnRes.turn.id;
      job.active_step_label = job.active_step_label || 'thinking...';
      job.updated_at = Date.now();
      this._emitEvent({
        type: 'job.started',
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: job.turn_id,
        ...this._jobEventMeta(job),
      });

      if (job._cancelRequested) {
        await this.codex.request('turn/interrupt', {
          threadId: job.thread_id,
          turnId: job.turn_id,
        }).catch(() => {});
        return;
      }

      if (job._pendingSteers.length > 0) {
        const queued = job._pendingSteers.splice(0, job._pendingSteers.length);
        for (const text of queued) {
          await this.codex.request('turn/steer', {
            threadId: job.thread_id,
            expectedTurnId: job.turn_id,
            input: [{ type: 'text', text }],
          }).catch(() => {});
        }
      }
    } catch (err) {
      this._failJob(job, err);
    }
  }

  _abortQueuedLaunchIfNeeded(job) {
    if (job.status === 'failed' || job.status === 'cancelled') {
      this._releaseSlot(job);
      return true;
    }
    if (job._cancelRequested) {
      this._finalizeCancelled(job);
      return true;
    }
    return false;
  }

  async _launchQueuedJob(job, promptText) {
    try {
      if (this._abortQueuedLaunchIfNeeded(job)) return;
      await this._ensureThreadForFollowup(job);
      if (this._abortQueuedLaunchIfNeeded(job)) return;
      job._turnPromise = this._startTurn(job, promptText);
      await job._turnPromise;
    } catch (err) {
      this._failJob(job, err);
    }
  }

  /**
   * Deliver a mid-turn steer, ask_boss answer, or post-done follow-up turn.
   */
  async send(jobId, message) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (typeof message !== 'string') {
      throw new Error('send requires a string message');
    }

    if (job.status === 'waiting_for_boss' && job.pending_ask_boss) {
      const pending = job.pending_ask_boss;
      job.pending_ask_boss = null;
      this._markAskBossInboxRead(job.job_id, pending.callId);
      job.status = 'running';
      job.active_step = null;
      job.active_tool = null;
      job.active_step_label = 'resumed';
      job.updated_at = Date.now();
      this.codex.replyResult(pending.rpcId, {
        contentItems: [{ type: 'inputText', text: message }],
        success: true,
      });
      this._emitEvent({
        type: 'job.resumed',
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: job.turn_id,
        answer: this._redact(message),
        ...this._jobEventMeta(job),
      });
      return {
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: job.turn_id,
        status: job.status,
        action: 'ask_boss_reply',
      };
    }

    if (job.status === 'queued') {
      job._pendingSteers.push(message);
      job.updated_at = Date.now();
      return {
        job_id: job.job_id,
        thread_id: job.thread_id,
        status: job.status,
        action: 'queued_steer',
      };
    }

    if (job.status === 'running') {
      if (job._createPromise) {
        await job._createPromise.catch(() => {});
      }
      if (job._launchPromise) {
        await job._launchPromise.catch(() => {});
      }
      if (job._turnPromise) {
        await job._turnPromise.catch(() => {});
      }
      // State may have transitioned while waiting for startup/turn_id.
      if (job.status === 'waiting_for_boss' && job.pending_ask_boss) {
        return this.send(jobId, message);
      }
      if (job.status === 'queued') {
        job._pendingSteers.push(message);
        job.updated_at = Date.now();
        return {
          job_id: job.job_id,
          thread_id: job.thread_id,
          status: job.status,
          action: 'queued_steer',
        };
      }
      if (job.status === 'running') {
        if (job.thread_id && job.turn_id) {
          try {
            await this.codex.request('turn/steer', {
              threadId: job.thread_id,
              expectedTurnId: job.turn_id,
              input: [{ type: 'text', text: message }],
            });
            job.updated_at = Date.now();
            this._emitEvent({
              type: 'job.steered',
              job_id: job.job_id,
              thread_id: job.thread_id,
              turn_id: job.turn_id,
              message: this._redact(message),
              ...this._jobEventMeta(job),
            });
            return {
              job_id: job.job_id,
              thread_id: job.thread_id,
              turn_id: job.turn_id,
              status: job.status,
              action: 'turn_steer',
            };
          } catch (err) {
            // If the turn transitioned while turn/steer was in flight, dispatch accordingly.
            if (job.status === 'waiting_for_boss' && job.pending_ask_boss) {
              return this.send(jobId, message);
            }
            if (job.status === 'running') {
              throw err;
            }
          }
        } else {
          // Still running without turn_id: queue steer rather than ever falling through to terminal follow-up.
          job._pendingSteers.push(message);
          job.updated_at = Date.now();
          return {
            job_id: job.job_id,
            thread_id: job.thread_id,
            status: job.status,
            action: 'queued_steer',
          };
        }
      }
    }

    if (job.status !== 'done' && job.status !== 'failed' && job.status !== 'cancelled') {
      throw new Error(`Cannot send follow-up while job ${job.job_id} is in status "${job.status}"`);
    }

    // Terminal state ('done' | 'failed' | 'cancelled'): start a follow-up turn on the same thread.
    job.error = null;
    job.turn_id = null;
    job.completed_at = null;
    job.output_text = '';
    job._streaming_text = '';
    job._cancelRequested = false;

    const slotModelKey = this._resolveSlotModelKey(job.model_profile, job.model);
    if (!job._holdingSlot && this._canAcquireSlot(slotModelKey) && !this._hasEligibleWaiterAhead(slotModelKey)) {
      this._acquireSlot(job, slotModelKey);
      job.status = 'running';
      job.updated_at = Date.now();

      const createPromise = (async () => {
        await this._ensureThreadForFollowup(job);
        if (job.status === 'failed' || job.status === 'cancelled') {
          return;
        }
        if (job._cancelRequested) {
          this._finalizeCancelled(job);
          return;
        }
        job._turnPromise = this._startTurn(job, message);
      })().finally(() => {
        if (job._createPromise === createPromise) {
          job._createPromise = null;
        }
      });
      job._createPromise = createPromise;

      await createPromise;
      if (job.status === 'failed') {
        throw new Error(job.error || 'Failed to create Codex thread');
      }
      return {
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: job.turn_id,
        status: job.status,
        action: 'turn_followup',
      };
    }

    job.status = 'queued';
    job.updated_at = Date.now();
    this.waitQueue.push({ job, kind: 'followup', promptText: message });
    this._emitEvent({
      type: 'job.queued',
      job_id: job.job_id,
      queue_position: this.waitQueue.length,
      ...this._jobEventMeta(job),
    });
    return {
      job_id: job.job_id,
      thread_id: job.thread_id,
      status: 'queued',
      queue_position: this.waitQueue.length,
      action: 'turn_followup_queued',
    };
  }

  status(jobId = null) {
    if (jobId) {
      const job = this.jobs.get(jobId);
      if (!job) {
        throw new Error(`Unknown job_id: ${jobId}`);
      }
      return sanitizeJobSnapshot(job);
    }
    return {
      jobs: [...this.jobs.values()].map(sanitizeJobSnapshot),
      ...this.getStats(),
    };
  }

  /**
   * Wait until any target job enters a terminal state or `waiting_for_boss`.
   */
  wait({ job_ids = [], timeout_ms = 30_000 } = {}) {
    const ids = Array.isArray(job_ids) ? job_ids.filter(Boolean) : [];
    for (const id of ids) {
      if (!this.jobs.has(id)) {
        return Promise.reject(new Error(`Unknown job_id: ${id}`));
      }
    }

    const targets = ids.length > 0 ? ids.map((id) => this.jobs.get(id)) : [...this.jobs.values()];
    const isTriggerState = (s) => s === 'done' || s === 'failed' || s === 'cancelled' || s === 'waiting_for_boss';

    // Prefer already-triggered job if one matches immediately.
    const already = targets.find((j) => isTriggerState(j.status));
    if (already) {
      return Promise.resolve({
        timed_out: false,
        triggered: sanitizeJobSnapshot(already),
      });
    }

    const targetSet = ids.length > 0 ? new Set(ids) : null;
    const rawTimeout =
      timeout_ms === undefined || timeout_ms === null || timeout_ms === ''
        ? 30_000
        : Number(timeout_ms);
    const timeout = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 30_000;

    if (timeout === 0) {
      const currentJobs = (targetSet ? [...targetSet].map((id) => this.jobs.get(id)) : [...this.jobs.values()])
        .filter(Boolean)
        .map(sanitizeJobSnapshot);
      return Promise.resolve({ timed_out: true, triggered: null, jobs: currentJobs });
    }

    return new Promise((resolve) => {
      let settled = false;
      const waiter = {
        matches(snap) {
          if (!isTriggerState(snap.status)) return false;
          if (targetSet && !targetSet.has(snap.job_id)) return false;
          return true;
        },
        resolve(snap) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.waitersCleanup();
          resolve({ timed_out: false, triggered: snap });
        },
        cancel() {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.waitersCleanup();
          const currentJobs = (targetSet ? [...targetSet].map((id) => this.jobs.get(id)) : [...this.jobs.values()])
            .filter(Boolean)
            .map(sanitizeJobSnapshot);
          resolve({ timed_out: true, triggered: null, jobs: currentJobs });
        },
        waitersCleanup: () => {
          this.waiters.delete(waiter);
        },
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.waiters.delete(waiter);
        const currentJobs = (targetSet ? [...targetSet].map((id) => this.jobs.get(id)) : [...this.jobs.values()])
          .filter(Boolean)
          .map(sanitizeJobSnapshot);
        resolve({ timed_out: true, triggered: null, jobs: currentJobs });
      }, timeout);

      this.waiters.add(waiter);
    });
  }

  /**
   * List or drain inbox items (completion notifications and ask_boss questions).
   */
  getInbox({ caller_id = null, peek = false, include_all = false } = {}) {
    const items = this.inbox.filter((item) => {
      if (!include_all && caller_id && item.caller_id !== caller_id) return false;
      return !item.read;
    });
    if (!peek) {
      for (const item of items) {
        item.read = true;
      }
    }
    return {
      items: items.map(({ read, ...rest }) => rest),
      count: items.length,
    };
  }

  _finalizeCancelled(job) {
    if (job.status === 'cancelled') {
      this._releaseSlot(job);
      return;
    }
    if (job.pending_ask_boss) {
      this._markAskBossInboxRead(job.job_id, job.pending_ask_boss.callId);
      job.pending_ask_boss = null;
    }
    job.status = 'cancelled';
    job.completed_at = Date.now();
    job.updated_at = Date.now();
    job.active_step = null;
    job.active_tool = null;
    job.active_step_label = null;
    job._active_tools?.clear();
    this._releaseSlot(job);
    this._pushInbox({
      type: 'cancelled',
      caller_id: job.caller_id,
      job_id: job.job_id,
      thread_id: job.thread_id,
    });
    this._emitEvent({
      type: 'job.cancelled',
      job_id: job.job_id,
      thread_id: job.thread_id,
      ...this._jobEventMeta(job),
    });
    this._wakeWaiters(job);
    this._pruneCompletedJobs();
  }

  async cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown job_id: ${jobId}`);
    }
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return { job_id: job.job_id, status: job.status, already_terminal: true };
    }

    job._cancelRequested = true;

    if (job.status === 'queued') {
      const idx = this.waitQueue.findIndex((q) => q.job.job_id === jobId);
      if (idx !== -1) this.waitQueue.splice(idx, 1);
      this._finalizeCancelled(job);
      return { job_id: job.job_id, status: 'cancelled' };
    }

    if (job.status === 'waiting_for_boss' && job.pending_ask_boss) {
      const pending = job.pending_ask_boss;
      job.pending_ask_boss = null;
      this._markAskBossInboxRead(job.job_id, pending.callId);
      this.codex.replyResult(pending.rpcId, {
        contentItems: [{ type: 'inputText', text: 'Cancelled by boss.' }],
        success: false,
      });
    }

    if (job._createPromise) {
      await job._createPromise.catch(() => {});
    }

    if (job._launchPromise) {
      await job._launchPromise.catch(() => {});
    }

    if (job._turnPromise) {
      await job._turnPromise.catch(() => {});
    }

    if (job.thread_id && job.turn_id) {
      await this.codex
        .request('turn/interrupt', {
          threadId: job.thread_id,
          turnId: job.turn_id,
        })
        .catch(() => {});
    }

    this._finalizeCancelled(job);
    return { job_id: job.job_id, status: 'cancelled' };
  }

  subscribe({ jobId = null, onEvent }) {
    const sub = { jobId, onEvent };
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }

  _handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    if (method === 'item/tool/call') {
      const job = this.threadToJob.get(params.threadId);
      if (!job) {
        this.codex.replyResult(id, {
          contentItems: [{ type: 'inputText', text: `Unknown thread ${params.threadId}` }],
          success: false,
        });
        return;
      }

      if (params.tool === 'ask_boss') {
        const question = extractQuestion(params.arguments);
        job.status = 'waiting_for_boss';
        job.active_step = 'ask_boss';
        job.active_tool = 'ask_boss';
        job.active_step_label = 'ask_boss: waiting';
        job.updated_at = Date.now();
        job.pending_ask_boss = {
          rpcId: id,
          callId: params.callId,
          turnId: params.turnId,
          question,
          arguments: params.arguments,
          askedAt: Date.now(),
        };
        const safeQuestion = this._redact(question);
        this._pushInbox({
          type: 'ask_boss',
          caller_id: job.caller_id,
          job_id: job.job_id,
          thread_id: job.thread_id,
          turn_id: params.turnId,
          call_id: params.callId,
          question: safeQuestion,
        });
        this._emitEvent({
          type: 'job.ask_boss',
          job_id: job.job_id,
          thread_id: job.thread_id,
          turn_id: params.turnId,
          call_id: params.callId,
          question: safeQuestion,
          ...this._jobEventMeta(job),
        });
        this._wakeWaiters(job);
        return;
      }

      if (job.read_only || job.sandbox === 'read-only') {
        const toolName = typeof params.tool === 'string' ? params.tool : '';
        const namespace = typeof params.namespace === 'string' ? params.namespace : '';
        const isMcpTool =
          toolName === 'mcp_list_tools' ||
          toolName === 'mcp_call_tool' ||
          (toolName.startsWith('mcp_') && toolName.includes('__')) ||
          namespace.startsWith('mcp_');
        if (isMcpTool) {
          this.codex.replyResult(id, {
            contentItems: [{ type: 'inputText', text: 'MCP tools are disabled for read-only jobs' }],
            success: false,
          });
          return;
        }
      }

      if (params.tool === 'mcp_list_tools') {
        const rawArgs =
          typeof params.arguments === 'string'
            ? (() => {
                try {
                  return JSON.parse(params.arguments);
                } catch {
                  return {};
                }
              })()
            : params.arguments;
        const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
        const serverFilter = typeof args.server === 'string' ? args.server.trim().toLowerCase() : '';
        const queryFilter = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const matching = job.mcp_tools
          .filter((t) => {
            if (serverFilter && t.serverName.toLowerCase() !== serverFilter) return false;
            if (queryFilter) {
              const hay = `${t.serverName} ${t.toolName} ${t.description}`.toLowerCase();
              if (!hay.includes(queryFilter)) return false;
            }
            return true;
          })
          .map((t) => ({
            server: t.serverName,
            tool: t.toolName,
            description: t.description,
            inputSchema: t.inputSchema,
          }));
        this.codex.replyResult(id, {
          contentItems: [
            {
              type: 'inputText',
              text: JSON.stringify({
                servers: job.mcp_servers_connected,
                tools: matching,
              }),
            },
          ],
          success: true,
        });
        return;
      }

      if (params.tool === 'mcp_call_tool') {
        void this._handleCatalogMcpCall(id, job, params);
        return;
      }

      const nsKey = params.namespace ? `${params.namespace}\0${params.tool}` : null;
      const mappedTool =
        (nsKey && job.mcp_namespace_map?.get(nsKey)) ||
        job.mcp_dynamic_map?.get(params.tool) ||
        null;
      if (mappedTool) {
        void this._handleMappedMcpCall(id, job, mappedTool, params);
        return;
      }

      this.codex.replyResult(id, {
        contentItems: [{ type: 'inputText', text: `Dynamic tool "${params.tool}" is not registered` }],
        success: false,
      });
      return;
    }

    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval' ||
      method === 'execCommandApproval'
    ) {
      this.codex.replyResult(id, { decision: 'decline' });
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      this.codex.replyResult(id, { permissions: {}, scope: 'turn' });
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      this.codex.replyResult(id, { answers: {} });
      return;
    }
    this.codex.replyError(id, -32601, `Unsupported server request: ${method}`);
  }

  async _handleCatalogMcpCall(rpcId, job, params) {
    try {
      if (job.read_only || job.sandbox === 'read-only') {
        this.codex.replyResult(rpcId, {
          contentItems: [{ type: 'inputText', text: 'MCP tools are disabled for read-only jobs' }],
          success: false,
        });
        return;
      }
      const parsedArgsObj =
        typeof params.arguments === 'string' ? JSON.parse(params.arguments || '{}') : params.arguments;
      if (!parsedArgsObj || typeof parsedArgsObj !== 'object' || Array.isArray(parsedArgsObj)) {
        this.codex.replyResult(rpcId, {
          contentItems: [{ type: 'inputText', text: 'mcp_call_tool requires a JSON object of arguments' }],
          success: false,
        });
        return;
      }
      const serverName = typeof parsedArgsObj.server === 'string' ? parsedArgsObj.server.trim() : '';
      const toolName = typeof parsedArgsObj.tool === 'string' ? parsedArgsObj.tool.trim() : '';
      const toolArgs =
        parsedArgsObj.arguments && typeof parsedArgsObj.arguments === 'object' && !Array.isArray(parsedArgsObj.arguments)
          ? parsedArgsObj.arguments
          : {};

      if (!serverName || !toolName) {
        this.codex.replyResult(rpcId, {
          contentItems: [{ type: 'inputText', text: 'mcp_call_tool requires non-empty "server" and "tool"' }],
          success: false,
        });
        return;
      }
      const spec = job.mcp_server_specs?.get(serverName);
      if (!spec) {
        this.codex.replyResult(rpcId, {
          contentItems: [{ type: 'inputText', text: `MCP server "${serverName}" is not authorized or available in this workspace` }],
          success: false,
        });
        return;
      }
      const response = await this.mcpHub.callTool(spec.scope_key, serverName, toolName, toolArgs, spec);
      this.codex.replyResult(rpcId, response);
    } catch (err) {
      this.codex.replyResult(rpcId, {
        contentItems: [{ type: 'inputText', text: `MCP tool call error: ${err?.message || err}` }],
        success: false,
      });
    }
  }

  async _handleMappedMcpCall(rpcId, job, mappedTool, params) {
    try {
      if (job.read_only || job.sandbox === 'read-only') {
        this.codex.replyResult(rpcId, {
          contentItems: [{ type: 'inputText', text: 'MCP tools are disabled for read-only jobs' }],
          success: false,
        });
        return;
      }
      const parsedArgs =
        typeof params.arguments === 'string'
          ? JSON.parse(params.arguments || '{}')
          : params.arguments;
      const toolArgs =
        parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs) ? parsedArgs : {};
      const spec = job.mcp_server_specs?.get(mappedTool.serverName);
      if (!spec) {
        this.codex.replyResult(rpcId, {
          contentItems: [{ type: 'inputText', text: `MCP server "${mappedTool.serverName}" is not authorized in this workspace` }],
          success: false,
        });
        return;
      }
      const response = await this.mcpHub.callTool(
        mappedTool.scopeKey,
        mappedTool.serverName,
        mappedTool.toolName,
        toolArgs,
        spec,
      );
      this.codex.replyResult(rpcId, response);
    } catch (err) {
      this.codex.replyResult(rpcId, {
        contentItems: [{ type: 'inputText', text: `MCP tool call error: ${err?.message || err}` }],
        success: false,
      });
    }
  }

  _handleNotification(msg) {
    const { method, params = {} } = msg;
    const threadId = params.threadId;
    if (!threadId) return;
    const job = this.threadToJob.get(threadId);
    if (!job) return;

    if (method === 'turn/started') {
      if (params.turn?.id) job.turn_id = params.turn.id;
      job.updated_at = Date.now();
      return;
    }

    if (method === 'item/started') {
      const item = params.item || {};
      if (item.type !== 'userMessage') {
        job.steps += 1;
      }
      const toolLabel = item.tool || item.command || item.type || null;
      const stepLabel = formatStepLabel(item);
      if (item.id && toolLabel) {
        job._active_tools?.set(item.id, { tool: toolLabel, step: item.type || null, label: stepLabel });
      }
      job.active_step = item.type || null;
      job.active_tool = toolLabel;
      if (stepLabel) {
        job.active_step_label = stepLabel;
      }
      job.updated_at = Date.now();

      if (
        item.type === 'commandExecution' ||
        item.type === 'fileChange' ||
        item.type === 'mcpToolCall' ||
        item.type === 'dynamicToolCall' ||
        item.type === 'webSearch'
      ) {
        const displayTool =
          item.type === 'mcpToolCall' && item.server && item.tool
            ? `${item.server}/${item.tool}`
            : item.type === 'commandExecution' && item.command
              ? formatCommandPreview(item.command, 120)
              : item.tool || item.command || item.query || item.type;
        job.tool_calls.push({
          id: item.id,
          type: item.type,
          tool: displayTool,
          status: item.status || 'inProgress',
          started_at: Date.now(),
        });
      }

      const safeActiveTool = typeof job.active_tool === 'string'
        ? this._redact(job.active_tool)
        : Array.isArray(job.active_tool)
          ? this._redact(formatCommandPreview(job.active_tool, 120))
          : job.active_tool;
      this._emitEvent({
        type: 'job.step',
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: params.turnId || job.turn_id,
        phase: 'started',
        item_type: item.type,
        item_id: item.id,
        tool: safeActiveTool,
        step: job.steps,
        ...this._jobEventMeta(job),
      });
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = params.delta || '';
      job._streaming_text += delta;
      job.active_step_label = 'writing answer...';
      job.updated_at = Date.now();
      this._emitEvent({
        type: 'job.step',
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: params.turnId || job.turn_id,
        phase: 'delta',
        item_type: 'agentMessage',
        item_id: params.itemId,
        delta: this._redact(delta),
        ...this._jobEventMeta(job, { includeToolCalls: false }),
      });
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      job.reasoning_text += params.delta || '';
      if (!job.active_step_label) {
        job.active_step_label = 'thinking...';
      }
      job.updated_at = Date.now();
      return;
    }

    if (method === 'item/completed') {
      const item = params.item || {};
      if (item.type === 'agentMessage') {
        job.output_text = typeof item.text === 'string' && item.text.length > 0 ? item.text : job._streaming_text;
        job._streaming_text = '';
      } else {
        const entry = job.tool_calls.find((t) => t.id === item.id);
        if (entry) {
          entry.status = item.status || 'completed';
          if (item.exitCode !== undefined) entry.exit_code = item.exitCode;
          if (item.success !== undefined) entry.success = item.success;
          if (item.durationMs !== undefined) {
            entry.duration_ms = item.durationMs;
          } else if (entry.started_at !== undefined) {
            entry.duration_ms = Math.max(0, Date.now() - entry.started_at);
          }
        }
      }
      if (item.id) {
        job._active_tools?.delete(item.id);
      }
      if (job.status !== 'waiting_for_boss') {
        if (job._active_tools && job._active_tools.size > 0) {
          const remaining = [...job._active_tools.values()].pop();
          job.active_step = remaining.step;
          job.active_tool = remaining.tool;
          job.active_step_label = remaining.label || null;
        } else {
          job.active_step = null;
          job.active_tool = null;
          job.active_step_label = null;
        }
      }
      job.updated_at = Date.now();
      this._emitEvent({
        type: 'job.step',
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: params.turnId || job.turn_id,
        phase: 'completed',
        item_type: item.type,
        item_id: item.id,
        status: item.status || 'completed',
        ...this._jobEventMeta(job),
      });
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      job.usage = normalizeUsage(params.tokenUsage) || params.tokenUsage || null;
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn || {};
      if (job.turn_id && turn.id && turn.id !== job.turn_id) {
        return;
      }

      if (!job.output_text && job._streaming_text) {
        job.output_text = job._streaming_text;
        job._streaming_text = '';
      }
      if (job.pending_ask_boss) {
        this._markAskBossInboxRead(job.job_id, job.pending_ask_boss.callId);
        job.pending_ask_boss = null;
      }
      job.active_step = null;
      job.active_tool = null;
      job.active_step_label = null;
      job._active_tools?.clear();
      job.completed_at = Date.now();
      job.updated_at = Date.now();

      if (job.status === 'cancelled' || turn.status === 'interrupted') {
        this._finalizeCancelled(job);
        return;
      }

      if (turn.status === 'failed') {
        this._failJob(job, turn.error?.message || 'Turn failed');
        return;
      }

      const safeOutput = this._redact(job.output_text);
      job.output_text = safeOutput;
      job.status = 'done';
      this._releaseSlot(job);
      this._pushInbox({
        type: 'done',
        caller_id: job.caller_id,
        job_id: job.job_id,
        thread_id: job.thread_id,
        output_text: safeOutput,
      });
      this._emitEvent({
        type: 'job.done',
        job_id: job.job_id,
        thread_id: job.thread_id,
        turn_id: turn.id || job.turn_id,
        output_text: safeOutput,
        ...this._jobEventMeta(job),
      });
      this._wakeWaiters(job);
      this._pruneCompletedJobs();
    }
  }

  _handleCodexCrash(reason) {
    this._lastExtraRootsKey = null;
    this._codexGeneration += 1;
    for (const job of this.jobs.values()) {
      if (job.status === 'running' || job.status === 'waiting_for_boss') {
        this._failJob(job, reason);
      }
    }
  }

  async shutdown() {
    for (const waiter of [...this.waiters]) {
      waiter.cancel?.();
      this.waiters.delete(waiter);
    }
    this.subscribers.clear();
    await Promise.allSettled([this.codex.shutdown(), this.mcpHub.shutdown()]);
  }
}
