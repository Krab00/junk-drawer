#!/usr/bin/env node
/**
 * 3-layer workspace auto-discovery (Repo > Plugin > Global) for Skills and MCP servers
 * across Claude Code, Codex CLI, and Antigravity CLI (agy), guarded by a fail-closed Trust Gate.
 * Zero external dependencies — Node.js built-ins only.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LAYER_RANK = Object.freeze({
  global: 1,
  plugin: 2,
  repo: 3,
});

export const HOST_SKILL_SUBDIRS = Object.freeze({
  agents: '.agents/skills',
  claude: '.claude/skills',
  codex: '.codex/skills',
  gemini: '.gemini/skills',
});

export const DANGEROUS_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'GCONV_PATH',
  'HOSTALIASES',
  'LOCALDOMAIN',
  'RES_OPTIONS',
]);

export const INJECTION_OVERLAY_KEYS = new Set([
  ...DANGEROUS_ENV_KEYS,
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
]);

export const RELAY_SECRET_ENV_KEYS = new Set([
  'ASV_API_KEY',
  'ASV2_API_KEY',
  'RELAY_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'CLAUDE_API_KEY',
  'RELAY_BRIDGE_TOKEN',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ORCA_AGENT_HOOK_TOKEN',
  'ORCA_AGENT_LAUNCH_TOKEN',
]);

/**
 * Normalize callerHost string into 'claude' | 'codex' | 'agy' | 'auto'.
 */
export function normalizeCallerHost(rawHost) {
  const s = String(rawHost || 'auto').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'all') return 'auto';
  if (s === 'claude' || s === 'claude-code' || s === 'claudecode') return 'claude';
  if (s === 'codex' || s === 'codex-cli') return 'codex';
  if (s === 'agy' || s === 'antigravity' || s === 'antigravity-cli') return 'agy';
  return 'auto';
}

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function isFileContainedInRepo(filePath, canonicalRepoRoot) {
  if (!canonicalRepoRoot) return false;
  let realFile;
  try {
    realFile = fs.realpathSync(filePath);
  } catch {
    return false;
  }
  const rel = path.relative(canonicalRepoRoot, realFile);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isDir(targetPath) {
  const st = safeStat(targetPath);
  return Boolean(st && st.isDirectory());
}

function isFile(targetPath) {
  const st = safeStat(targetPath);
  return Boolean(st && st.isFile());
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Return deduplicated [resolved, realpath] candidates for exact path comparisons.
 */
export function canonicalPathCandidates(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return [];
  const resolved = path.resolve(targetPath.trim());
  const real = safeRealpath(resolved);
  return real === resolved ? [resolved] : [resolved, real];
}

/**
 * Return true if candidatePath equals trustedPath or is a descendant inside trustedPath.
 */
export function isPathInsideOrEqual(candidatePath, trustedPath) {
  if (typeof trustedPath !== 'string' || !path.isAbsolute(trustedPath.trim())) {
    return false;
  }
  const candReal = safeRealpath(candidatePath);
  const trustReal = safeRealpath(trustedPath.trim());
  const rel = path.relative(trustReal, candReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readJsonSafe(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Minimal zero-dependency TOML parser supporting Codex config.toml constructs:
 * - Comments (# outside strings)
 * - Bare & quoted keys, dotted keys, [table], [[array_of_tables]]
 * - Basic/literal single & multiline strings, booleans, ints, floats, arrays, inline tables
 */
const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenTomlKey(parts) {
  return parts.some((k) => FORBIDDEN_TOML_KEYS.has(k));
}

export function parseToml(source) {
  const root = Object.create(null);
  if (typeof source !== 'string') return root;
  if (source.charCodeAt(0) === 0xfeff) {
    source = source.slice(1);
  }
  if (!source.trim()) return root;

  const len = source.length;
  let pos = 0;
  let current = root;

  function peek(offset = 0) {
    return source[pos + offset];
  }

  function skipHorizontalSpace() {
    while (pos < len) {
      const ch = source[pos];
      if (ch === ' ' || ch === '\t') {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function skipWsAndComments() {
    while (pos < len) {
      const ch = source[pos];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        pos += 1;
      } else if (ch === '#') {
        while (pos < len && source[pos] !== '\n') pos += 1;
      } else {
        break;
      }
    }
  }

  function skipLineRest() {
    skipHorizontalSpace();
    if (peek() === '#') {
      while (pos < len && source[pos] !== '\n') pos += 1;
    }
    if (pos < len) {
      if (peek() === '\r') pos += 1;
      if (peek() === '\n') {
        pos += 1;
      } else if (pos < len) {
        throw new Error(`Unexpected trailing character '${peek()}' in TOML at offset ${pos}`);
      }
    }
  }

  function parseBasicString(multiline) {
    let out = '';
    if (multiline && (peek() === '\r' || peek() === '\n')) {
      if (peek() === '\r') pos += 1;
      if (peek() === '\n') pos += 1;
    }
    while (pos < len) {
      if (multiline && source.startsWith('"""', pos)) {
        pos += 3;
        // Allow up to 2 extra quotes right at end of multiline string
        let extra = 0;
        while (peek() === '"' && extra < 2) {
          out += '"';
          pos += 1;
          extra += 1;
        }
        return out;
      }
      const ch = source[pos];
      if (!multiline && ch === '"') {
        pos += 1;
        return out;
      }
      if (ch === '\\') {
        pos += 1;
        const esc = source[pos];
        pos += 1;
        if (esc === 'b') out += '\b';
        else if (esc === 't') out += '\t';
        else if (esc === 'n') out += '\n';
        else if (esc === 'f') out += '\f';
        else if (esc === 'r') out += '\r';
        else if (esc === '"') out += '"';
        else if (esc === '\\') out += '\\';
        else if (esc === 'u') {
          const hex = source.slice(pos, pos + 4);
          if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error(`Invalid \\u escape in TOML string at offset ${pos}`);
          }
          const cp = Number.parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdfff) {
            throw new Error(`Invalid Unicode surrogate \\u${hex} in TOML string`);
          }
          out += String.fromCodePoint(cp);
          pos += 4;
        } else if (esc === 'U') {
          const hex = source.slice(pos, pos + 8);
          if (hex.length !== 8 || !/^[0-9a-fA-F]{8}$/.test(hex)) {
            throw new Error(`Invalid \\U escape in TOML string at offset ${pos}`);
          }
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
            throw new Error(`Invalid Unicode scalar value \\U${hex} in TOML string`);
          }
          out += String.fromCodePoint(cp);
          pos += 8;
        } else if (multiline && (esc === '\n' || esc === '\r' || esc === ' ' || esc === '\t')) {
          while (pos < len && (source[pos] === ' ' || source[pos] === '\t' || source[pos] === '\r' || source[pos] === '\n')) {
            pos += 1;
          }
        } else {
          out += esc ?? '';
        }
        continue;
      }
      out += ch;
      pos += 1;
    }
    throw new Error('Unterminated basic string in TOML');
  }

  function parseLiteralString(multiline) {
    let out = '';
    if (multiline && (peek() === '\r' || peek() === '\n')) {
      if (peek() === '\r') pos += 1;
      if (peek() === '\n') pos += 1;
    }
    while (pos < len) {
      if (multiline && source.startsWith("'''", pos)) {
        pos += 3;
        // Allow up to 2 extra apostrophes right at end of multiline literal string
        let extra = 0;
        while (peek() === "'" && extra < 2) {
          out += "'";
          pos += 1;
          extra += 1;
        }
        return out;
      }
      const ch = source[pos];
      if (!multiline && ch === "'") {
        pos += 1;
        return out;
      }
      out += ch;
      pos += 1;
    }
    throw new Error('Unterminated literal string in TOML');
  }

  function parseKeyToken() {
    skipHorizontalSpace();
    const ch = peek();
    if (ch === '"') {
      pos += 1;
      return parseBasicString(false);
    }
    if (ch === "'") {
      pos += 1;
      return parseLiteralString(false);
    }
    const start = pos;
    while (pos < len && /[A-Za-z0-9_-]/.test(source[pos])) {
      pos += 1;
    }
    if (pos === start) {
      throw new Error(`Expected TOML key at offset ${pos}`);
    }
    return source.slice(start, pos);
  }

  function parseKeyPath() {
    const parts = [parseKeyToken()];
    while (true) {
      skipHorizontalSpace();
      if (peek() === '.') {
        pos += 1;
        parts.push(parseKeyToken());
      } else {
        break;
      }
    }
    return parts;
  }

  function setDottedKey(target, parts, val) {
    if (!target || hasForbiddenTomlKey(parts)) return;
    let obj = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const k = parts[i];
      if (!Object.hasOwn(obj, k) || !obj[k] || typeof obj[k] !== 'object' || Array.isArray(obj[k])) {
        obj[k] = Object.create(null);
      }
      obj = obj[k];
    }
    obj[parts[parts.length - 1]] = val;
  }

  function ensureTable(parts, isArrayTable) {
    if (hasForbiddenTomlKey(parts)) {
      // Return a detached null-prototype sink so subsequent keys never pollute root or Object.prototype.
      return Object.create(null);
    }
    let obj = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const k = parts[i];
      if (Object.hasOwn(obj, k) && Array.isArray(obj[k])) {
        obj = obj[k][obj[k].length - 1];
      } else {
        if (!Object.hasOwn(obj, k) || !obj[k] || typeof obj[k] !== 'object') {
          obj[k] = Object.create(null);
        }
        obj = obj[k];
      }
    }
    const last = parts[parts.length - 1];
    if (isArrayTable) {
      if (!Object.hasOwn(obj, last) || !Array.isArray(obj[last])) obj[last] = [];
      const fresh = Object.create(null);
      obj[last].push(fresh);
      return fresh;
    }
    if (Object.hasOwn(obj, last) && Array.isArray(obj[last])) {
      return obj[last][obj[last].length - 1];
    }
    if (!Object.hasOwn(obj, last) || !obj[last] || typeof obj[last] !== 'object') {
      obj[last] = Object.create(null);
    }
    return obj[last];
  }

  function parseValue() {
    skipHorizontalSpace();
    const ch = peek();
    if (source.startsWith('"""', pos)) {
      pos += 3;
      return parseBasicString(true);
    }
    if (ch === '"') {
      pos += 1;
      return parseBasicString(false);
    }
    if (source.startsWith("'''", pos)) {
      pos += 3;
      return parseLiteralString(true);
    }
    if (ch === "'") {
      pos += 1;
      return parseLiteralString(false);
    }
    if (ch === '[') {
      pos += 1;
      const arr = [];
      while (pos < len) {
        skipWsAndComments();
        if (peek() === ']') {
          pos += 1;
          return arr;
        }
        arr.push(parseValue());
        skipWsAndComments();
        if (peek() === ',') {
          pos += 1;
        } else if (peek() === ']') {
          pos += 1;
          return arr;
        } else {
          throw new Error(`Expected ',' or ']' in TOML array at offset ${pos}`);
        }
      }
      throw new Error('Unterminated TOML array');
    }
    if (ch === '{') {
      pos += 1;
      const tbl = Object.create(null);
      while (pos < len) {
        skipWsAndComments();
        if (peek() === '}') {
          pos += 1;
          return tbl;
        }
        const parts = parseKeyPath();
        skipWsAndComments();
        if (peek() !== '=') {
          throw new Error(`Expected '=' in TOML inline table at offset ${pos}`);
        }
        pos += 1;
        skipWsAndComments();
        const val = parseValue();
        setDottedKey(tbl, parts, val);
        skipWsAndComments();
        if (peek() === ',') {
          pos += 1;
        } else if (peek() === '}') {
          pos += 1;
          return tbl;
        } else {
          throw new Error(`Expected ',' or '}' in TOML inline table at offset ${pos}`);
        }
      }
      throw new Error('Unterminated TOML inline table');
    }

    const start = pos;
    while (pos < len) {
      const c = source[pos];
      if (c === '#' || c === '\n' || c === '\r' || c === ',' || c === ']' || c === '}') {
        break;
      }
      pos += 1;
    }
    const raw = source.slice(start, pos).trim();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const cleaned = raw.replace(/_/g, '');
    if (/^[+-]?\d+$/.test(cleaned)) return Number(cleaned);
    if (/^[+-]?(?:\d+\.\d*|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned) || /^[+-]?\d+[eE][+-]?\d+$/.test(cleaned)) {
      return Number(cleaned);
    }
    if (/^0x[0-9a-fA-F]+$/.test(cleaned)) return Number.parseInt(cleaned.slice(2), 16);
    if (/^0o[0-7]+$/.test(cleaned)) return Number.parseInt(cleaned.slice(2), 8);
    if (/^0b[01]+$/.test(cleaned)) return Number.parseInt(cleaned.slice(2), 2);
    return raw;
  }

  while (pos < len) {
    skipWsAndComments();
    if (pos >= len) break;

    if (peek() === '[') {
      const isArray = source.startsWith('[[', pos);
      pos += isArray ? 2 : 1;
      const parts = parseKeyPath();
      skipHorizontalSpace();
      if (isArray) {
        if (!source.startsWith(']]', pos)) {
          throw new Error(`Expected ']]' in TOML header at offset ${pos}`);
        }
        pos += 2;
      } else {
        if (peek() !== ']') {
          throw new Error(`Expected ']' in TOML header at offset ${pos}`);
        }
        pos += 1;
      }
      current = ensureTable(parts, isArray);
      skipLineRest();
      continue;
    }

    const parts = parseKeyPath();
    skipHorizontalSpace();
    if (peek() !== '=') {
      throw new Error(`Expected '=' after TOML key at offset ${pos}`);
    }
    pos += 1;
    const val = parseValue();
    setDottedKey(current, parts, val);
    skipLineRest();
  }

  return root;
}

function readTomlSafe(filePath) {
  const raw = readTextSafe(filePath);
  if (raw === null) return null;
  try {
    return parseToml(raw);
  } catch {
    return null;
  }
}

/**
 * Parse SKILL.md YAML frontmatter fields (name, description, shortDescription).
 */
export function parseSkillFrontmatter(mdText, fallbackName) {
  const out = {
    name: fallbackName,
    description: '',
    shortDescription: '',
  };
  if (typeof mdText !== 'string') return out;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(mdText);
  if (!match) return out;

  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === '|' || val === '>') {
      const folded = [];
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1])) {
        folded.push(lines[++i].trim());
      }
      val = folded.join(' ');
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key === 'name' && val) out.name = val;
    else if (key === 'description' && val) out.description = val;
    else if ((key === 'short_description' || key === 'shortDescription') && val) out.shortDescription = val;
  }
  return out;
}

/**
 * Resolve git repository top-level directory containing `cwd`, or null if not inside a git repo.
 */
export function findGitRepoRoot(cwd) {
  let cur = path.resolve(cwd);
  let hasDotGit = false;
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) {
      hasDotGit = true;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!hasDotGit) return null;
  try {
    const out = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out ? path.resolve(out) : null;
  } catch {
    return null;
  }
}

/**
 * Compare semver-like plugin cache directory versions cleanly (fallback to lexicographic).
 */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = String(b).split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const maxLen = Math.max(pa.length, pb.length);
  for (let i = 0; i < maxLen; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (typeof va === 'number' && typeof vb === 'number') {
      if (va !== vb) return va - vb;
    } else {
      const sa = String(va);
      const sb = String(vb);
      if (sa !== sb) return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Expand literal ${VAR} and ${VAR:-default} placeholders without invoking a shell.
 */
export function expandTemplateString(raw, vars = {}) {
  if (typeof raw !== 'string') return raw;
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (full, key, fallback) => {
    if (RELAY_SECRET_ENV_KEYS.has(key) || DANGEROUS_ENV_KEYS.has(key)) {
      return fallback !== undefined ? fallback : '';
    }
    const val = vars[key];
    if (typeof val === 'string' && val.length > 0) return val;
    return fallback !== undefined ? fallback : '';
  });
}

/**
 * Sanitize only config-provided overlay environment variables (never cloning all of baseEnv).
 */
export function sanitizeEnvOverlay(overlayEnv = null, baseEnv = process.env, templateVars = {}) {
  const out = {};
  const expandSource = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (typeof v !== 'string') continue;
    if (DANGEROUS_ENV_KEYS.has(k) || RELAY_SECRET_ENV_KEYS.has(k)) continue;
    expandSource[k] = v;
  }
  if (overlayEnv && typeof overlayEnv === 'object' && !Array.isArray(overlayEnv)) {
    for (const [k, v] of Object.entries(overlayEnv)) {
      if (typeof k !== 'string' || !k) continue;
      if (INJECTION_OVERLAY_KEYS.has(k) || RELAY_SECRET_ENV_KEYS.has(k)) continue;
      if (v === null || v === undefined) continue;
      out[k] = expandTemplateString(String(v), { ...expandSource, ...templateVars });
    }
  }
  return out;
}

/**
 * Sanitize base environment and merge sanitized config-provided overlay environment.
 */
export function sanitizeChildEnv(baseEnv = process.env, overlayEnv = null, templateVars = {}) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (typeof v !== 'string') continue;
    if (DANGEROUS_ENV_KEYS.has(k) || RELAY_SECRET_ENV_KEYS.has(k)) continue;
    out[k] = v;
  }
  const cleanOverlay = sanitizeEnvOverlay(overlayEnv, out, templateVars);
  return { ...out, ...cleanOverlay };
}

/**
 * Evaluate fail-closed Trust Gate for Claude Code, Codex CLI, and Antigravity CLI (agy).
 */
export function evaluateTrustGate({
  repoRoot,
  cwd,
  callerHost = 'auto',
  claudeJson = null,
  codexConfig = null,
  agySettings = null,
}) {
  const hostMode = normalizeCallerHost(callerHost);
  const targetDir = repoRoot || cwd;
  // Never add a subdirectory cwd into repoCandidates when checking trust for a git root's config files.
  const repoCandidates = new Set(canonicalPathCandidates(targetDir));

  // Claude Code trust entry in ~/.claude.json projects[repo]
  let claudeProject = null;
  if (
    claudeJson &&
    typeof claudeJson === 'object' &&
    Object.hasOwn(claudeJson, 'projects') &&
    claudeJson.projects &&
    typeof claudeJson.projects === 'object' &&
    !Array.isArray(claudeJson.projects)
  ) {
    for (const [projKey, projVal] of Object.entries(claudeJson.projects)) {
      if (!projVal || typeof projVal !== 'object' || Array.isArray(projVal)) continue;
      const keyCandidates = canonicalPathCandidates(projKey);
      if (keyCandidates.some((k) => repoCandidates.has(k))) {
        claudeProject = projVal;
        break;
      }
    }
  }
  const claudeTrusted = Boolean(
    claudeProject &&
      Object.hasOwn(claudeProject, 'hasTrustDialogAccepted') &&
      claudeProject.hasTrustDialogAccepted === true,
  );
  const enabledMcpjson = new Set(
    claudeProject &&
      Object.hasOwn(claudeProject, 'enabledMcpjsonServers') &&
      Array.isArray(claudeProject.enabledMcpjsonServers)
      ? claudeProject.enabledMcpjsonServers.map((s) => String(s))
      : [],
  );
  const disabledMcpjson = new Set(
    claudeProject &&
      Object.hasOwn(claudeProject, 'disabledMcpjsonServers') &&
      Array.isArray(claudeProject.disabledMcpjsonServers)
      ? claudeProject.disabledMcpjsonServers.map((s) => String(s))
      : [],
  );
  const enableAllProjectMcp = Boolean(
    claudeProject &&
      Object.hasOwn(claudeProject, 'enableAllProjectMcpServers') &&
      claudeProject.enableAllProjectMcpServers === true,
  );

  // Codex CLI trust entry in ~/.codex/config.toml [projects."<repo>"]
  let codexTrusted = false;
  if (
    codexConfig &&
    typeof codexConfig === 'object' &&
    Object.hasOwn(codexConfig, 'projects') &&
    codexConfig.projects &&
    typeof codexConfig.projects === 'object' &&
    !Array.isArray(codexConfig.projects)
  ) {
    for (const [projKey, projVal] of Object.entries(codexConfig.projects)) {
      if (!projVal || typeof projVal !== 'object' || Array.isArray(projVal)) continue;
      const keyCandidates = canonicalPathCandidates(projKey);
      if (
        keyCandidates.some((k) => repoCandidates.has(k)) &&
        Object.hasOwn(projVal, 'trust_level') &&
        projVal.trust_level === 'trusted'
      ) {
        codexTrusted = true;
        break;
      }
    }
  }

  // Antigravity CLI (agy) trustedWorkspaces in ~/.gemini/antigravity-cli/settings.json
  let agyTrusted = false;
  const trustedWorkspaces =
    agySettings &&
    typeof agySettings === 'object' &&
    Object.hasOwn(agySettings, 'trustedWorkspaces') &&
    Array.isArray(agySettings.trustedWorkspaces)
      ? agySettings.trustedWorkspaces
      : [];
  for (const ws of trustedWorkspaces) {
    let wsPath = '';
    if (typeof ws === 'string') {
      wsPath = ws;
    } else if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
      if (Object.hasOwn(ws, 'trusted') && ws.trusted === false) continue;
      wsPath = Object.hasOwn(ws, 'path') && typeof ws.path === 'string' ? ws.path : '';
    }
    if (wsPath && isPathInsideOrEqual(targetDir, wsPath)) {
      agyTrusted = true;
      break;
    }
  }

  function isCallerTrusted() {
    if (hostMode === 'claude') return claudeTrusted;
    if (hostMode === 'codex') return codexTrusted;
    if (hostMode === 'agy') return agyTrusted;
    return true;
  }

  function checkServer(sourceKind, serverName) {
    if (!isCallerTrusted()) {
      return {
        allowed: false,
        reason: `caller host "${hostMode}" has not trusted workspace ${targetDir}`,
      };
    }

    if (sourceKind === 'claude_project') {
      if (!claudeTrusted) {
        return { allowed: false, reason: 'Claude Code hasTrustDialogAccepted is not true' };
      }
      return { allowed: true, reason: 'trusted by Claude Code project dialog' };
    }

    if (sourceKind === 'claude_mcpjson') {
      if (!claudeTrusted) {
        return { allowed: false, reason: 'Claude Code hasTrustDialogAccepted is not true' };
      }
      if (disabledMcpjson.has(serverName)) {
        return { allowed: false, reason: `server "${serverName}" is listed in disabledMcpjsonServers` };
      }
      if (!enableAllProjectMcp && !enabledMcpjson.has(serverName)) {
        return {
          allowed: false,
          reason: `server "${serverName}" is not permitted by enabledMcpjsonServers or enableAllProjectMcpServers`,
        };
      }
      return { allowed: true, reason: 'trusted and permitted by Claude Code .mcp.json policy' };
    }

    if (sourceKind === 'codex_repo') {
      if (!codexTrusted) {
        return { allowed: false, reason: 'Codex config.toml project trust_level is not "trusted"' };
      }
      return { allowed: true, reason: 'trusted by Codex config.toml' };
    }

    if (sourceKind === 'agents_repo') {
      if (hostMode === 'claude') {
        if (agyTrusted || codexTrusted) {
          return {
            allowed: true,
            reason: agyTrusted ? 'trusted by agy trustedWorkspaces' : 'trusted by Codex config.toml',
          };
        }
        if (disabledMcpjson.has(serverName)) {
          return { allowed: false, reason: `server "${serverName}" is listed in disabledMcpjsonServers` };
        }
        if (enableAllProjectMcp || enabledMcpjson.has(serverName)) {
          return { allowed: true, reason: 'explicitly permitted by Claude Code project MCP policy' };
        }
        return {
          allowed: false,
          reason: `agents_repo server "${serverName}" requires agy/Codex workspace trust or explicit Claude Code MCP approval`,
        };
      }
      if (hostMode === 'codex') {
        return codexTrusted
          ? { allowed: true, reason: 'trusted by Codex caller host' }
          : { allowed: false, reason: 'Codex trust_level is not "trusted"' };
      }
      if (hostMode === 'agy') {
        return agyTrusted
          ? { allowed: true, reason: 'trusted by agy trustedWorkspaces' }
          : { allowed: false, reason: 'workspace is not in agy trustedWorkspaces' };
      }
      if (agyTrusted || codexTrusted) {
        return {
          allowed: true,
          reason: agyTrusted ? 'trusted by agy trustedWorkspaces' : 'trusted by Codex config.toml',
        };
      }
      return { allowed: false, reason: 'workspace is not trusted in agy trustedWorkspaces or Codex config.toml' };
    }

    return { allowed: false, reason: `unknown repo MCP source "${sourceKind}"` };
  }

  return {
    caller_host: hostMode,
    target_dir: targetDir,
    claude: {
      trusted: claudeTrusted,
      enable_all_project_mcp_servers: enableAllProjectMcp,
      enabled_mcpjson_servers: [...enabledMcpjson],
      disabled_mcpjson_servers: [...disabledMcpjson],
    },
    codex: { trusted: codexTrusted },
    agy: { trusted: agyTrusted },
    checkServer,
  };
}

function scanSkillsRoot(skillsRoot, { layer, host, source }) {
  if (!isDir(skillsRoot)) return [];
  const entries = [];
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of dirEntries) {
    if (ent.name === '.system' || ent.name === '.' || ent.name === '..') continue;
    const skillDir = path.join(skillsRoot, ent.name);
    if (!isDir(skillDir)) continue;
    const skillMd = path.join(skillDir, 'SKILL.md');
    if (!isFile(skillMd)) continue;
    const mdText = readTextSafe(skillMd) || '';
    const meta = parseSkillFrontmatter(mdText, ent.name);
    entries.push({
      name: meta.name,
      description: meta.description,
      short_description: meta.shortDescription,
      layer,
      host,
      source,
      dir: path.resolve(skillDir),
      real_dir: safeRealpath(skillDir),
      skill_md: path.resolve(skillMd),
      root: path.resolve(skillsRoot),
    });
  }
  return entries;
}

function collectEnabledPlugins({ homeDir, claudeDir, codexDir, agyPluginsDir, repoRoot, cwd, claudeSettings, installedPlugins, codexConfig }) {
  const plugins = [];
  const targetDir = repoRoot || cwd;

  // 1. Claude Code enabled plugins (~/.claude/settings.json + ~/.claude/plugins/installed_plugins.json)
  const ccLocalSettings = readJsonSafe(path.join(claudeDir, 'settings.local.json'));
  const enabledMap = {
    ...(claudeSettings?.enabledPlugins && typeof claudeSettings.enabledPlugins === 'object' ? claudeSettings.enabledPlugins : {}),
    ...(ccLocalSettings?.enabledPlugins && typeof ccLocalSettings.enabledPlugins === 'object' ? ccLocalSettings.enabledPlugins : {}),
  };
  const installedMap = installedPlugins?.plugins && typeof installedPlugins.plugins === 'object' ? installedPlugins.plugins : {};

  for (const [pluginId, isEnabled] of Object.entries(enabledMap)) {
    if (isEnabled !== true) continue;
    const records = Array.isArray(installedMap[pluginId]) ? installedMap[pluginId] : [];
    for (const rec of records) {
      if (!rec || typeof rec !== 'object' || !rec.installPath) continue;
      const isProjectScoped = rec.scope === 'project' || rec.scope === 'local';
      if (isProjectScoped && rec.projectPath) {
        if (!targetDir || !isPathInsideOrEqual(targetDir, rec.projectPath)) continue;
      }
      const installPath = path.resolve(rec.installPath);
      if (!isDir(installPath)) continue;
      plugins.push({
        id: pluginId,
        host: 'claude',
        isProjectScoped,
        installPath,
        dataDir: path.join(claudeDir, 'plugins', 'data', pluginId),
      });
    }
  }

  // 2. Codex CLI enabled plugins (~/.codex/config.toml [plugins."name@mkt"] + ~/.codex/plugins/cache)
  const codexPluginsCfg =
    codexConfig &&
    typeof codexConfig === 'object' &&
    Object.hasOwn(codexConfig, 'plugins') &&
    codexConfig.plugins &&
    typeof codexConfig.plugins === 'object'
      ? codexConfig.plugins
      : {};
  const codexCacheRoot = path.join(codexDir, 'plugins', 'cache');
  for (const [pluginId, cfg] of Object.entries(codexPluginsCfg)) {
    if (!cfg || typeof cfg !== 'object' || cfg.enabled !== true) continue;
    const atIdx = pluginId.lastIndexOf('@');
    if (atIdx <= 0) continue;
    const plugName = pluginId.slice(0, atIdx);
    const marketplace = pluginId.slice(atIdx + 1);
    const plugBase = path.join(codexCacheRoot, marketplace, plugName);
    if (!isDir(plugBase)) continue;
    let versions;
    try {
      versions = fs.readdirSync(plugBase).filter((v) => !v.startsWith('.') && isDir(path.join(plugBase, v)));
    } catch {
      versions = [];
    }
    if (versions.length === 0) continue;
    versions.sort(compareVersions);
    const chosenDir = path.join(plugBase, versions[versions.length - 1]);
    plugins.push({
      id: pluginId,
      host: 'codex',
      installPath: chosenDir,
      dataDir: path.join(codexDir, 'plugins', 'data', pluginId),
    });
  }

  // 3. Antigravity CLI (agy) enabled plugins (~/.gemini/config/plugins/*/.in_use or native .antigravity-plugin)
  if (isDir(agyPluginsDir)) {
    let entries;
    try {
      entries = fs.readdirSync(agyPluginsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const plugDir = path.join(agyPluginsDir, ent.name);
      if (!isDir(plugDir)) continue;
      if (fs.existsSync(path.join(plugDir, '.disabled'))) continue;
      const hasInUse = fs.existsSync(path.join(plugDir, '.in_use'));
      const hasNativeManifest = isFile(path.join(plugDir, '.antigravity-plugin', 'plugin.json'));
      if (!hasInUse && !hasNativeManifest) continue;
      plugins.push({
        id: ent.name,
        host: 'agy',
        installPath: plugDir,
        dataDir: path.join(homeDir, '.gemini', 'antigravity-cli', 'plugin_data', ent.name),
      });
    }
  }

  return plugins;
}

function hostOrderFor(callerHost, defaultOrder) {
  const host = normalizeCallerHost(callerHost);
  if (host === 'auto') return defaultOrder;
  const preferred = host === 'agy' ? ['agy', 'gemini'] : [host];
  const first = defaultOrder.filter((h) => preferred.includes(h));
  const rest = defaultOrder.filter((h) => !preferred.includes(h));
  return [...first, ...rest];
}

function normalizeSkillCandidateList(candidates) {
  const byName = new Map();
  const overridden = [];

  for (const item of candidates) {
    const key = item.name;
    const prev = byName.get(key);
    if (!prev) {
      byName.set(key, item);
      continue;
    }
    const prevRank = LAYER_RANK[prev.layer] || 0;
    const nextRank = LAYER_RANK[item.layer] || 0;
    if (nextRank > prevRank || (nextRank === prevRank && item._priority > prev._priority)) {
      overridden.push({ name: key, shadowed: prev, winner: item });
      byName.set(key, item);
    } else {
      overridden.push({ name: key, shadowed: item, winner: prev });
    }
  }

  const skills = [...byName.values()].map(({ _priority, _projectScoped, ...rest }) => rest);
  return { skills, overridden };
}

function normalizeMcpEntry(name, raw, {
  layer,
  host,
  scopeKey,
  source,
  defaultCwd,
  templateVars,
  baseEnv,
  allowHeadersHelper = false,
  blockedAudit = null,
}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.disabled === true || raw.enabled === false) return null;

  if (raw.headersHelper && !allowHeadersHelper && blockedAudit) {
    blockedAudit.push({
      name,
      source,
      reason: 'headersHelper is forbidden outside user-global ~/.claude.json and was stripped',
    });
  }

  const rawUrl = raw.url || raw.serverUrl || raw.httpUrl || '';
  const hasCommand = typeof raw.command === 'string' && raw.command.trim().length > 0;
  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';

  const transport =
    rawUrl && (rawType === 'http' || rawType === 'streamable_http' || rawType === 'streamable-http' || !hasCommand)
      ? 'http'
      : hasCommand
        ? 'stdio'
        : null;

  if (!transport) return null;

  const vars = { ...baseEnv, ...templateVars };

  if (transport === 'stdio') {
    const command = expandTemplateString(raw.command.trim(), vars);
    if (!command) return null;
    const args = Array.isArray(raw.args)
      ? raw.args.map((a) => expandTemplateString(String(a), vars))
      : [];
    const cwd = typeof raw.cwd === 'string' && raw.cwd.trim()
      ? path.resolve(defaultCwd || process.cwd(), expandTemplateString(raw.cwd.trim(), vars))
      : defaultCwd || process.cwd();
    const env = sanitizeEnvOverlay(raw.env, baseEnv, vars);
    const startupTimeoutMs =
      typeof raw.startup_timeout_sec === 'number' && raw.startup_timeout_sec > 0
        ? Math.round(raw.startup_timeout_sec * 1000)
        : undefined;
    const toolTimeoutMs =
      typeof raw.tool_timeout_sec === 'number' && raw.tool_timeout_sec > 0
        ? Math.round(raw.tool_timeout_sec * 1000)
        : undefined;

    const spec = {
      name,
      scope_key: scopeKey,
      layer,
      host,
      source,
      transport: 'stdio',
      command,
      args,
      cwd,
      env,
      startup_timeout_ms: startupTimeoutMs,
      tool_timeout_ms: toolTimeoutMs,
    };
    spec.config_hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ transport: spec.transport, command: spec.command, args: spec.args, cwd: spec.cwd, env: spec.env }))
      .digest('hex');
    return spec;
  }

  // Streamable HTTP transport
  const url = expandTemplateString(String(rawUrl).trim(), vars);
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return null;
  }

  const headers = {};
  const rawHeaders = raw.headers || raw.http_headers;
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [hk, hv] of Object.entries(rawHeaders)) {
      if (typeof hk === 'string' && hv !== undefined && hv !== null) {
        headers[hk] = expandTemplateString(String(hv), vars);
      }
    }
  }
  if (raw.env_http_headers && typeof raw.env_http_headers === 'object' && !Array.isArray(raw.env_http_headers)) {
    for (const [hk, envVarName] of Object.entries(raw.env_http_headers)) {
      if (typeof envVarName === 'string' && !RELAY_SECRET_ENV_KEYS.has(envVarName)) {
        const val = baseEnv[envVarName];
        if (typeof val === 'string' && val.length > 0) {
          headers[hk] = val;
        }
      }
    }
  }
  if (typeof raw.bearer_token_env_var === 'string' && raw.bearer_token_env_var.trim()) {
    const envVarName = raw.bearer_token_env_var.trim();
    if (!RELAY_SECRET_ENV_KEYS.has(envVarName)) {
      const tok = baseEnv[envVarName];
      if (typeof tok === 'string' && tok.length > 0 && !headers.Authorization && !headers.authorization) {
        headers.Authorization = `Bearer ${tok}`;
      }
    }
  }

  const headersHelper =
    allowHeadersHelper && typeof raw.headersHelper === 'string' && raw.headersHelper.trim()
      ? raw.headersHelper.trim()
      : null;

  const spec = {
    name,
    scope_key: scopeKey,
    layer,
    host,
    source,
    transport: 'http',
    url: parsedUrl.toString(),
    headers,
    headers_helper: headersHelper,
    allow_headers_helper: Boolean(headersHelper),
  };
  spec.config_hash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ transport: spec.transport, url: spec.url, headers: spec.headers, headers_helper: spec.headers_helper }))
    .digest('hex');
  return spec;
}

function collectJsonMcpMap(rawMap, opts) {
  const out = [];
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [name, entry] of Object.entries(rawMap)) {
    if (opts.filterFn) {
      const verdict = opts.filterFn(name, entry);
      if (!verdict.allowed) {
        opts.blockedAudit?.push({ name, source: opts.source, reason: verdict.reason });
        continue;
      }
    }
    const spec = normalizeMcpEntry(name, entry, opts);
    if (spec) out.push(spec);
  }
  return out;
}

function extractMcpServersObject(jsonObj) {
  if (!jsonObj || typeof jsonObj !== 'object' || Array.isArray(jsonObj)) return null;
  if (
    Object.hasOwn(jsonObj, 'mcpServers') &&
    jsonObj.mcpServers &&
    typeof jsonObj.mcpServers === 'object' &&
    !Array.isArray(jsonObj.mcpServers)
  ) {
    return jsonObj.mcpServers;
  }
  return null;
}

/**
 * Resolve 3-layer workspace context (Repo > Plugin > Global) for Skills and MCP servers.
 *
 * @param {string} cwd - Worker working directory.
 * @param {string} [callerHost='auto'] - Calling host ('claude' | 'codex' | 'agy' | 'auto').
 * @param {object} [options] - Test/runtime overrides (env, homeDir, claudeDir, codexDir, agyDir, skipRepo).
 */
export function resolveWorkspaceContext(cwd, callerHost = 'auto', options = {}) {
  const env = options.env || process.env;
  const homeDir = path.resolve(options.homeDir || env.HOME || os.homedir());
  const resolvedCwd = path.resolve(cwd || process.cwd());
  const skipRepo = Boolean(options.skipRepo);

  const claudeDir = path.resolve(options.claudeDir || env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude'));
  const claudeJsonPath = path.resolve(options.claudeJsonPath || path.join(homeDir, '.claude.json'));
  const codexDir = path.resolve(options.codexDir || path.join(homeDir, '.codex'));
  const geminiConfigDir = path.resolve(options.geminiConfigDir || path.join(homeDir, '.gemini', 'config'));
  const agyDataDir = path.resolve(options.agyDataDir || env.ANTIGRAVITY_APP_DATA_DIR || path.join(homeDir, '.gemini', 'antigravity-cli'));

  const gitTopLevel = skipRepo ? null : findGitRepoRoot(resolvedCwd);
  const nonGitRepoFallback = !skipRepo && !gitTopLevel && safeRealpath(resolvedCwd) !== safeRealpath(homeDir) ? resolvedCwd : null;
  const repoRoot = gitTopLevel || nonGitRepoFallback;
  const canonicalRepoRoot = repoRoot ? safeRealpath(repoRoot) : null;

  const claudeJson = readJsonSafe(claudeJsonPath);
  const claudeSettings = readJsonSafe(path.join(claudeDir, 'settings.json'));
  const installedPlugins = readJsonSafe(path.join(claudeDir, 'plugins', 'installed_plugins.json'));
  const codexConfig = readTomlSafe(path.join(codexDir, 'config.toml'));
  const agySettings = readJsonSafe(path.join(agyDataDir, 'settings.json'));

  const effectiveCallerHost = normalizeCallerHost(callerHost);

  const plugins = collectEnabledPlugins({
    homeDir,
    claudeDir,
    codexDir,
    agyPluginsDir: path.join(geminiConfigDir, 'plugins'),
    repoRoot,
    cwd: resolvedCwd,
    claudeSettings,
    installedPlugins,
    codexConfig,
  });

  // ------------------------------------------------------------------
  // 1. Skills Discovery (Repo > Plugin > Global)
  // ------------------------------------------------------------------
  const skillCandidates = [];
  let seq = 0;

  // Global layer (reverse priority order so higher-preferred hosts get higher _priority)
  const globalOrder = hostOrderFor(effectiveCallerHost, ['agents', 'claude', 'codex', 'gemini']);
  const globalSkillDirs = {
    agents: path.join(homeDir, '.agents', 'skills'),
    claude: path.join(claudeDir, 'skills'),
    codex: path.join(codexDir, 'skills'),
    gemini: path.join(geminiConfigDir, 'skills'),
  };
  for (let i = globalOrder.length - 1; i >= 0; i -= 1) {
    const h = globalOrder[i];
    const dir = globalSkillDirs[h];
    for (const s of scanSkillsRoot(dir, { layer: 'global', host: h, source: dir })) {
      skillCandidates.push({ ...s, _priority: ++seq });
    }
  }

  // Plugin layer
  const pluginOrder = hostOrderFor(effectiveCallerHost, ['claude', 'codex', 'agy']);
  for (let i = pluginOrder.length - 1; i >= 0; i -= 1) {
    const h = pluginOrder[i];
    const hostPlugins = plugins.filter((p) => p.host === h);
    for (const pl of hostPlugins) {
      const manifest =
        readJsonSafe(path.join(pl.installPath, '.claude-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(pl.installPath, '.codex-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(pl.installPath, '.antigravity-plugin', 'plugin.json')) ||
        readJsonSafe(path.join(pl.installPath, 'plugin.json'));

      const skillRoots = [path.join(pl.installPath, 'skills')];
      if (manifest && manifest.skills) {
        const extra = Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills];
        for (const rel of extra) {
          if (typeof rel === 'string' && rel.trim()) {
            const candidate = path.resolve(pl.installPath, rel.trim());
            if (!skillRoots.includes(candidate)) skillRoots.push(candidate);
          }
        }
      }
      for (const sRoot of skillRoots) {
        for (const s of scanSkillsRoot(sRoot, { layer: 'plugin', host: h, source: `${h}:${pl.id}` })) {
          skillCandidates.push({ ...s, _priority: ++seq, _projectScoped: Boolean(pl.isProjectScoped) });
        }
      }
    }
  }

  // Global + Plugin deduplicated set (excluding project-scoped plugins so they never leak globally into shared codex app-server)
  const sharedSkillCandidates = skillCandidates.filter((s) => !s._projectScoped);
  const globalAndPlugin = normalizeSkillCandidateList(sharedSkillCandidates);
  const homeAgentsSkillsDir = safeRealpath(path.join(homeDir, '.agents', 'skills'));
  const shadowedHomeAgentsSkills = globalAndPlugin.overridden
    .filter(
      (o) =>
        o.shadowed.layer === 'global' &&
        o.shadowed.host === 'agents' &&
        safeRealpath(o.shadowed.root) === homeAgentsSkillsDir &&
        o.winner.layer === 'plugin',
    )
    .map((o) => o.shadowed.skill_md);

  // Repo layer: walk from repoRoot down to cwd (so closer-to-cwd gets higher _priority)
  if (repoRoot) {
    const walkDirs = [];
    if (gitTopLevel) {
      let cur = resolvedCwd;
      const stopReal = safeRealpath(gitTopLevel);
      while (true) {
        walkDirs.push(cur);
        if (safeRealpath(cur) === stopReal) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      walkDirs.reverse(); // ancestor -> cwd
    } else {
      walkDirs.push(repoRoot);
    }

    const repoHostOrder = hostOrderFor(effectiveCallerHost, ['agents', 'claude', 'codex', 'gemini']);
    for (const dir of walkDirs) {
      if (safeRealpath(dir) === safeRealpath(homeDir)) continue;
      for (let i = repoHostOrder.length - 1; i >= 0; i -= 1) {
        const h = repoHostOrder[i];
        const sDir = path.join(dir, HOST_SKILL_SUBDIRS[h]);
        for (const s of scanSkillsRoot(sDir, { layer: 'repo', host: h, source: sDir })) {
          skillCandidates.push({ ...s, _priority: ++seq });
        }
      }
    }
  }

  const allSkillsResult = normalizeSkillCandidateList(skillCandidates);

  // ------------------------------------------------------------------
  // 2. Trust Gate & MCP Discovery (Repo > Plugin > Global)
  // ------------------------------------------------------------------
  const trust = repoRoot
    ? evaluateTrustGate({
        repoRoot,
        cwd: resolvedCwd,
        callerHost: effectiveCallerHost,
        claudeJson,
        codexConfig,
        agySettings,
      })
    : {
        caller_host: effectiveCallerHost,
        target_dir: null,
        claude: { trusted: false, enable_all_project_mcp_servers: false, enabled_mcpjson_servers: [], disabled_mcpjson_servers: [] },
        codex: { trusted: false },
        agy: { trusted: false },
        checkServer: () => ({ allowed: false, reason: 'no repo root' }),
      };

  const mcpCandidates = [];
  const blockedMcpServers = [];
  let mcpSeq = 0;

  function addMcpList(list) {
    for (const item of list) {
      mcpCandidates.push({ ...item, _priority: ++mcpSeq });
    }
  }

  // Global MCP sources (scope_key: 'global')
  const globalMcpOrder = hostOrderFor(effectiveCallerHost, ['claude', 'codex', 'agy']);
  for (let i = globalMcpOrder.length - 1; i >= 0; i -= 1) {
    const h = globalMcpOrder[i];
    if (h === 'claude' && claudeJson && Object.hasOwn(claudeJson, 'mcpServers') && claudeJson.mcpServers) {
      addMcpList(
        collectJsonMcpMap(claudeJson.mcpServers, {
          layer: 'global',
          host: 'claude',
          scopeKey: 'global',
          source: claudeJsonPath,
          defaultCwd: homeDir,
          templateVars: {},
          baseEnv: env,
          allowHeadersHelper: true,
          blockedAudit: blockedMcpServers,
        }),
      );
    } else if (h === 'codex' && codexConfig && Object.hasOwn(codexConfig, 'mcp_servers') && codexConfig.mcp_servers) {
      addMcpList(
        collectJsonMcpMap(codexConfig.mcp_servers, {
          layer: 'global',
          host: 'codex',
          scopeKey: 'global',
          source: path.join(codexDir, 'config.toml'),
          defaultCwd: homeDir,
          templateVars: {},
          baseEnv: env,
          allowHeadersHelper: false,
          blockedAudit: blockedMcpServers,
        }),
      );
    } else if (h === 'agy') {
      const agyGlobalMcp = readJsonSafe(path.join(geminiConfigDir, 'mcp_config.json'));
      const serversObj = extractMcpServersObject(agyGlobalMcp);
      if (serversObj) {
        addMcpList(
          collectJsonMcpMap(serversObj, {
            layer: 'global',
            host: 'agy',
            scopeKey: 'global',
            source: path.join(geminiConfigDir, 'mcp_config.json'),
            defaultCwd: homeDir,
            templateVars: {},
            baseEnv: env,
            allowHeadersHelper: false,
            blockedAudit: blockedMcpServers,
          }),
        );
      }
    }
  }

  // Enabled Plugin MCP sources (scope_key: 'global')
  for (let i = pluginOrder.length - 1; i >= 0; i -= 1) {
    const h = pluginOrder[i];
    for (const pl of plugins.filter((p) => p.host === h)) {
      const templateVars = {
        CLAUDE_PLUGIN_ROOT: pl.installPath,
        PLUGIN_ROOT: pl.installPath,
        CLAUDE_PLUGIN_DATA: pl.dataDir,
        PLUGIN_DATA: pl.dataDir,
      };
      const candidateFiles =
        h === 'claude'
          ? [path.join(pl.installPath, '.mcp.json'), path.join(pl.installPath, '.claude-plugin', 'plugin.json')]
          : h === 'codex'
            ? [path.join(pl.installPath, '.mcp.json'), path.join(pl.installPath, '.codex-plugin', 'plugin.json')]
            : [
                path.join(pl.installPath, 'mcp_config.json'),
                path.join(pl.installPath, 'mcp.json'),
                path.join(pl.installPath, '.mcp.json'),
                path.join(pl.installPath, 'plugin.json'),
              ];

      for (const filePath of candidateFiles) {
        const json = readJsonSafe(filePath);
        const serversObj = extractMcpServersObject(json);
        if (!serversObj) continue;
        addMcpList(
          collectJsonMcpMap(serversObj, {
            layer: 'plugin',
            host: h,
            scopeKey: pl.isProjectScoped && canonicalRepoRoot ? canonicalRepoRoot : 'global',
            source: filePath,
            defaultCwd: pl.installPath,
            templateVars,
            baseEnv: env,
            allowHeadersHelper: false,
            blockedAudit: blockedMcpServers,
          }),
        );
      }
    }
  }

  // Repo-scoped MCP sources (STRICTLY FAIL-CLOSED via Trust Gate; scope_key = canonicalRepoRoot)
  if (repoRoot && canonicalRepoRoot && safeRealpath(repoRoot) !== safeRealpath(homeDir)) {
    const repoVars = {
      workspaceFolder: repoRoot,
      WORKSPACE_ROOT: repoRoot,
    };
    const repoMcpOrder = hostOrderFor(effectiveCallerHost, ['claude', 'codex', 'agy']);

    // Find matching Claude project entry if present
    let claudeProjEntry = null;
    if (
      claudeJson &&
      typeof claudeJson === 'object' &&
      Object.hasOwn(claudeJson, 'projects') &&
      claudeJson.projects &&
      typeof claudeJson.projects === 'object' &&
      !Array.isArray(claudeJson.projects)
    ) {
      const repoCandSet = new Set(canonicalPathCandidates(repoRoot));
      for (const [k, v] of Object.entries(claudeJson.projects)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        if (canonicalPathCandidates(k).some((c) => repoCandSet.has(c))) {
          claudeProjEntry = v;
          break;
        }
      }
    }

    for (let i = repoMcpOrder.length - 1; i >= 0; i -= 1) {
      const h = repoMcpOrder[i];
      if (h === 'claude') {
        if (claudeProjEntry && Object.hasOwn(claudeProjEntry, 'mcpServers') && claudeProjEntry.mcpServers) {
          addMcpList(
            collectJsonMcpMap(claudeProjEntry.mcpServers, {
              layer: 'repo',
              host: 'claude',
              scopeKey: canonicalRepoRoot,
              source: `${claudeJsonPath}#projects[${repoRoot}]`,
              defaultCwd: repoRoot,
              templateVars: repoVars,
              baseEnv: env,
              allowHeadersHelper: false,
              blockedAudit: blockedMcpServers,
              filterFn: (name) => trust.checkServer('claude_project', name),
            }),
          );
        }
        const dotMcpPath = path.join(repoRoot, '.mcp.json');
        if (safeLstat(dotMcpPath)) {
          if (!isFileContainedInRepo(dotMcpPath, canonicalRepoRoot)) {
            blockedMcpServers.push({
              name: '*',
              source: dotMcpPath,
              reason: `repo MCP config symlink escapes repository root ${canonicalRepoRoot}`,
            });
          } else {
            const dotMcp = readJsonSafe(dotMcpPath);
            const dotMcpServers = extractMcpServersObject(dotMcp);
            if (dotMcpServers) {
              addMcpList(
                collectJsonMcpMap(dotMcpServers, {
                  layer: 'repo',
                  host: 'claude',
                  scopeKey: canonicalRepoRoot,
                  source: dotMcpPath,
                  defaultCwd: repoRoot,
                  templateVars: repoVars,
                  baseEnv: env,
                  allowHeadersHelper: false,
                  blockedAudit: blockedMcpServers,
                  filterFn: (name) => trust.checkServer('claude_mcpjson', name),
                }),
              );
            }
          }
        }
      } else if (h === 'codex') {
        const repoTomlPath = path.join(repoRoot, '.codex', 'config.toml');
        if (safeLstat(repoTomlPath)) {
          if (!isFileContainedInRepo(repoTomlPath, canonicalRepoRoot)) {
            blockedMcpServers.push({
              name: '*',
              source: repoTomlPath,
              reason: `repo MCP config symlink escapes repository root ${canonicalRepoRoot}`,
            });
          } else {
            const repoToml = readTomlSafe(repoTomlPath);
            if (repoToml && Object.hasOwn(repoToml, 'mcp_servers') && repoToml.mcp_servers) {
              addMcpList(
                collectJsonMcpMap(repoToml.mcp_servers, {
                  layer: 'repo',
                  host: 'codex',
                  scopeKey: canonicalRepoRoot,
                  source: repoTomlPath,
                  defaultCwd: repoRoot,
                  templateVars: repoVars,
                  baseEnv: env,
                  allowHeadersHelper: false,
                  blockedAudit: blockedMcpServers,
                  filterFn: (name) => trust.checkServer('codex_repo', name),
                }),
              );
            }
          }
        }
      } else if (h === 'agy') {
        const agentsMcpPath = path.join(repoRoot, '.agents', 'mcp_config.json');
        if (safeLstat(agentsMcpPath)) {
          if (!isFileContainedInRepo(agentsMcpPath, canonicalRepoRoot)) {
            blockedMcpServers.push({
              name: '*',
              source: agentsMcpPath,
              reason: `repo MCP config symlink escapes repository root ${canonicalRepoRoot}`,
            });
          } else {
            const agentsMcp = readJsonSafe(agentsMcpPath);
            const agentsServers = extractMcpServersObject(agentsMcp);
            if (agentsServers) {
              addMcpList(
                collectJsonMcpMap(agentsServers, {
                  layer: 'repo',
                  host: 'agy',
                  scopeKey: canonicalRepoRoot,
                  source: agentsMcpPath,
                  defaultCwd: repoRoot,
                  templateVars: repoVars,
                  baseEnv: env,
                  allowHeadersHelper: false,
                  blockedAudit: blockedMcpServers,
                  filterFn: (name) => trust.checkServer('agents_repo', name),
                }),
              );
            }
          }
        }
      }
    }
  }

  // Deduplicate MCP servers by canonical server name: Repo > Plugin > Global
  const mcpByName = new Map();
  for (const srv of mcpCandidates) {
    const prev = mcpByName.get(srv.name);
    if (!prev) {
      mcpByName.set(srv.name, srv);
      continue;
    }
    const prevRank = LAYER_RANK[prev.layer] || 0;
    const nextRank = LAYER_RANK[srv.layer] || 0;
    if (nextRank > prevRank || (nextRank === prevRank && srv._priority > prev._priority)) {
      mcpByName.set(srv.name, srv);
    }
  }
  const mcpServers = [...mcpByName.values()].map(({ _priority, ...rest }) => rest);

  return {
    cwd: resolvedCwd,
    repo_root: repoRoot,
    canonical_repo_root: canonicalRepoRoot,
    caller_host: effectiveCallerHost,
    trust: {
      claude: trust.claude,
      codex: trust.codex,
      agy: trust.agy,
    },
    skills: allSkillsResult.skills,
    skill_roots: [...new Set(allSkillsResult.skills.map((s) => s.dir))],
    global_plugin_skill_roots: [...new Set(globalAndPlugin.skills.map((s) => s.dir))],
    shadowed_home_agents_skills: shadowedHomeAgentsSkills,
    overridden_skill_paths: [...new Set(allSkillsResult.overridden.map((o) => o.shadowed.skill_md))],
    mcp_servers: mcpServers,
    blocked_mcp_servers: blockedMcpServers,
  };
}
