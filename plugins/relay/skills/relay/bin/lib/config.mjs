#!/usr/bin/env node
/**
 * Endpoint, authentication, concurrency, and state-path resolution for relay.
 * Zero external dependencies — Node.js built-ins only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://llm.elibra.ai/v1';
export const DEFAULT_MAX_CONCURRENT = 8;
export const MIN_MAX_CONCURRENT = 1;
export const MAX_MAX_CONCURRENT = 64;
export const DEFAULT_WIRE_MODE = 'chat_bridge';
export const VALID_WIRE_MODES = new Set(['chat_bridge', 'responses']);
export const DEFAULT_RETRY_MAX_ATTEMPTS = 4;
export const DEFAULT_RETRY_MAX_WAIT_MS = 60_000;
export const DEFAULT_MCP_IDLE_TTL_MS = 600_000;
export const DEFAULT_MCP_DIRECT_TOOL_LIMIT = 16;
export const REDACTED_VALUE = '<redacted>';

export const SUPPORTED_CONFIG_KEYS = Object.freeze([
  'base_url',
  'api_key',
  'api_key_file',
  'model',
  'max_concurrent',
  'wire_mode',
  'retry_max_attempts',
  'retry_max_wait_ms',
  'mcp_idle_ttl_ms',
  'mcp_idle_ttl_s',
  'mcp_direct_tool_limit',
]);
export const SUPPORTED_CONFIG_KEY_SET = new Set(SUPPORTED_CONFIG_KEYS);

/**
 * Expand a leading `~` or `~/` path segment relative to `home`.
 */
export function expandHome(rawPath, home) {
  if (typeof rawPath !== 'string') return rawPath;
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(home, rawPath.slice(2));
  }
  return rawPath;
}

function isSubpathOrSame(targetPath, parentPath) {
  const rel = path.relative(parentPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasControlNewlineOrNull(str) {
  return /[\r\n\0]/.test(str);
}

function parseStrictIntInRange(raw, min, max, name) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < min || raw > max) {
      throw new Error(`Invalid ${name} "${raw}": expected an integer between ${min} and ${max}`);
    }
    return raw;
  }
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${name} "${raw}": expected an integer between ${min} and ${max}`);
  }
  const s = raw.trim();
  if (!/^-?\d+$/.test(s)) {
    throw new Error(`Invalid ${name} "${raw}": expected an integer between ${min} and ${max}`);
  }
  const num = Number(s);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${name} "${raw}": expected an integer between ${min} and ${max}`);
  }
  return num;
}

function parseStrictNumberInRange(raw, min, max, name) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < min || raw > max) {
      throw new Error(`Invalid ${name} "${raw}": expected a number between ${min} and ${max}`);
    }
    return raw;
  }
  if (typeof raw !== 'string') {
    throw new Error(`Invalid ${name} "${raw}": expected a number between ${min} and ${max}`);
  }
  const s = raw.trim();
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    throw new Error(`Invalid ${name} "${raw}": expected a number between ${min} and ${max}`);
  }
  const num = Number(s);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`Invalid ${name} "${raw}": expected a number between ${min} and ${max}`);
  }
  return num;
}

/**
 * Validate and normalize a config key/value pair for `relayctl init` and `relayctl config set`.
 */
export function validateConfigEntry(key, rawValue) {
  if (!SUPPORTED_CONFIG_KEY_SET.has(key)) {
    throw new Error(`Unknown config key "${key}". Supported keys: ${SUPPORTED_CONFIG_KEYS.join(', ')}`);
  }

  switch (key) {
    case 'base_url': {
      if (typeof rawValue !== 'string') {
        throw new Error('Invalid base_url: expected an http:// or https:// URL string');
      }
      return normalizeBaseUrl(rawValue);
    }
    case 'api_key': {
      if (typeof rawValue !== 'string') {
        throw new Error('Invalid api_key: expected a non-empty string');
      }
      const trimmed = rawValue.trim();
      if (!trimmed) {
        throw new Error('api_key must not be empty (use "relayctl config unset api_key" to clear)');
      }
      if (hasControlNewlineOrNull(trimmed)) {
        throw new Error('Invalid api_key: must be a single-line secret');
      }
      return trimmed;
    }
    case 'api_key_file': {
      if (typeof rawValue !== 'string') {
        throw new Error('Invalid api_key_file: expected a non-empty path string');
      }
      const trimmed = rawValue.trim();
      if (!trimmed) {
        throw new Error('api_key_file must not be empty (use "relayctl config unset api_key_file" to clear)');
      }
      if (hasControlNewlineOrNull(trimmed)) {
        throw new Error('Invalid api_key_file: must be a single-line path');
      }
      return trimmed;
    }
    case 'model': {
      if (typeof rawValue !== 'string') {
        throw new Error('Invalid model: expected a non-empty string');
      }
      const trimmed = rawValue.trim();
      if (!trimmed) {
        throw new Error('model must not be empty (use "relayctl config unset model" to clear)');
      }
      if (hasControlNewlineOrNull(trimmed)) {
        throw new Error('Invalid model: must be a single-line model identifier');
      }
      return trimmed;
    }
    case 'max_concurrent':
      return parseStrictIntInRange(rawValue, MIN_MAX_CONCURRENT, MAX_MAX_CONCURRENT, 'max_concurrent');
    case 'wire_mode': {
      if (typeof rawValue !== 'string' || !rawValue.trim()) {
        throw new Error('Invalid wire_mode: expected "chat_bridge" or "responses"');
      }
      return parseWireMode(rawValue);
    }
    case 'retry_max_attempts':
      return parseStrictIntInRange(rawValue, 0, 10, 'retry_max_attempts');
    case 'retry_max_wait_ms':
      return parseStrictIntInRange(rawValue, 0, 300_000, 'retry_max_wait_ms');
    case 'mcp_idle_ttl_ms':
      return parseStrictIntInRange(rawValue, 0, 86_400_000, 'mcp_idle_ttl_ms');
    case 'mcp_idle_ttl_s':
      return parseStrictNumberInRange(rawValue, 0, 86_400, 'mcp_idle_ttl_s');
    case 'mcp_direct_tool_limit':
      return parseStrictIntInRange(rawValue, 0, 128, 'mcp_direct_tool_limit');
    default:
      throw new Error(`Unsupported config key "${key}"`);
  }
}

/**
 * Return the first non-empty string among candidates, or fallback.
 */
function firstNonEmpty(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

/**
 * Normalize and validate an HTTP/HTTPS base URL.
 */
export function normalizeBaseUrl(rawUrl) {
  const raw = String(rawUrl ?? '');
  if (hasControlNewlineOrNull(raw)) {
    throw new Error('Invalid base_url: must not contain control characters');
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('base_url must not be empty');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid base_url: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported base_url protocol "${parsed.protocol}" (expected http: or https:)`);
  }
  return trimmed;
}

/**
 * Parse and validate max_concurrent in [1, 64] (rejects empty string, NaN, non-integers, and out-of-range values).
 */
export function parseMaxConcurrent(raw, fallback = DEFAULT_MAX_CONCURRENT) {
  if (raw === undefined || raw === null) {
    return fallback;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^-?\d+$/.test(trimmed)) {
      throw new Error(`Invalid max_concurrent "${raw}": expected an integer between ${MIN_MAX_CONCURRENT} and ${MAX_MAX_CONCURRENT}`);
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num < MIN_MAX_CONCURRENT || num > MAX_MAX_CONCURRENT) {
      throw new Error(`Invalid max_concurrent "${raw}": expected an integer between ${MIN_MAX_CONCURRENT} and ${MAX_MAX_CONCURRENT}`);
    }
    return num;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < MIN_MAX_CONCURRENT || raw > MAX_MAX_CONCURRENT) {
    throw new Error(`Invalid max_concurrent "${raw}": expected an integer between ${MIN_MAX_CONCURRENT} and ${MAX_MAX_CONCURRENT}`);
  }
  return raw;
}

/**
 * Parse a bounded non-negative integer setting.
 */
function parseBoundedInt(raw, fallback, min, max, name) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw new Error(`Invalid ${name} "${raw}": expected integer`);
  }
  return Math.max(min, Math.min(max, num));
}

/**
 * Validate wire_mode ('chat_bridge' | 'responses').
 */
export function parseWireMode(raw, fallback = DEFAULT_WIRE_MODE) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const mode = String(raw).trim();
  if (!VALID_WIRE_MODES.has(mode)) {
    throw new Error(`Invalid wire_mode "${mode}": expected "chat_bridge" or "responses"`);
  }
  return mode;
}

/**
 * Resolve config/state paths for relayd and relayctl under unified ~/.junk-drawer/relay/.
 */
export function resolvePaths(options = {}, env = process.env) {
  const home = path.resolve(firstNonEmpty(env.HOME) || os.homedir());
  const explicitJunkDrawerHome = firstNonEmpty(options.junk_drawer_home, env.JUNK_DRAWER_HOME);
  const junkDrawerHome = explicitJunkDrawerHome
    ? path.resolve(expandHome(explicitJunkDrawerHome, home))
    : path.join(home, '.junk-drawer');

  const explicitRelayHome = firstNonEmpty(options.relay_home, env.RELAY_HOME);
  const relayHome = explicitRelayHome
    ? path.resolve(expandHome(explicitRelayHome, home))
    : path.join(junkDrawerHome, 'relay');

  const explicitConfigFile = firstNonEmpty(options.config_path, env.RELAY_CONFIG);
  const configFile = explicitConfigFile
    ? path.resolve(expandHome(explicitConfigFile, home))
    : path.join(relayHome, 'config.json');
  const configDir = path.dirname(configFile);

  const explicitSock = firstNonEmpty(options.socket_path, env.RELAY_SOCK);
  const explicitStateDir = firstNonEmpty(options.state_dir, env.RELAY_STATE_DIR);

  let stateDir;
  if (explicitStateDir) {
    stateDir = path.resolve(expandHome(explicitStateDir, home));
  } else if (explicitSock) {
    stateDir = path.dirname(path.resolve(expandHome(explicitSock, home)));
  } else {
    stateDir = path.join(relayHome, 'state');
  }

  const socketPath = explicitSock
    ? path.resolve(expandHome(explicitSock, home))
    : path.join(stateDir, 'relayd.sock');

  return {
    home,
    junkDrawerHome,
    relayHome,
    configDir,
    configFile,
    stateDir,
    socketPath,
    pidPath: path.join(stateDir, 'relayd.pid'),
    lockPath: path.join(stateDir, 'relayd.lock'),
    logPath: path.join(stateDir, 'relayd.log'),
    codexHome: path.join(stateDir, 'codex-home'),
  };
}

function assertSafeDirPath(dirPath) {
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to use symlink as relay directory: ${dirPath}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Expected directory at ${dirPath}`);
  }
  return st;
}

/**
 * Create relay home/config/state directories with strict 0700 permissions.
 * Rejects symlinks (via lstatSync) before calling chmodSync.
 * Parent `junkDrawerHome` (~/.junk-drawer) is created with 0700 when needed.
 */
export function ensureRelayDirs(
  paths,
  { includeRelayHome = false, includeConfigDir = false, includeState = false } = {},
) {
  const targets = [];
  if (includeRelayHome) targets.push(paths.relayHome);
  if (includeConfigDir) targets.push(paths.configDir);
  if (includeState) targets.push(paths.stateDir);

  const touchesJunkDrawer = targets.some((t) => isSubpathOrSame(t, paths.junkDrawerHome));
  if (touchesJunkDrawer) {
    const existingJd = assertSafeDirPath(paths.junkDrawerHome);
    if (!existingJd) {
      fs.mkdirSync(paths.junkDrawerHome, { recursive: true, mode: 0o700 });
      assertSafeDirPath(paths.junkDrawerHome);
      fs.chmodSync(paths.junkDrawerHome, 0o700);
    }
  }

  const touchesRelayHome = includeRelayHome || targets.some((t) => isSubpathOrSame(t, paths.relayHome));
  if (touchesRelayHome) {
    const existingRelay = assertSafeDirPath(paths.relayHome);
    if (!existingRelay) {
      fs.mkdirSync(paths.relayHome, { recursive: true, mode: 0o700 });
    }
    assertSafeDirPath(paths.relayHome);
    fs.chmodSync(paths.relayHome, 0o700);
  }

  if (includeConfigDir && paths.configDir !== paths.relayHome) {
    const existingCfgDir = assertSafeDirPath(paths.configDir);
    if (!existingCfgDir) {
      fs.mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
      assertSafeDirPath(paths.configDir);
      fs.chmodSync(paths.configDir, 0o700);
    }
  }

  if (includeState) {
    const existingState = assertSafeDirPath(paths.stateDir);
    if (!existingState) {
      fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
    }
    assertSafeDirPath(paths.stateDir);
    fs.chmodSync(paths.stateDir, 0o700);
  }
}

/**
 * Write config JSON atomically via temp file + rename in the same directory with 0600 permissions.
 */
export function writeConfigFileAtomic(configFile, data) {
  const dir = path.dirname(configFile);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpName = `.${path.basename(configFile)}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, configFile);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

/**
 * Read relay config JSON from disk if present.
 */
export function readConfigFile(configFile) {
  let raw;
  try {
    raw = fs.readFileSync(configFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {};
    }
    throw new Error(`Failed to read relay config ${configFile}: ${err.message}`);
  }
  if (!raw.trim()) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in relay config ${configFile}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid relay config ${configFile}: expected JSON object`);
  }
  return parsed;
}

/**
 * Resolve effective relay configuration alongside source metadata.
 * When `tolerateMissingKeyFile` is true, an unreadable `api_key_file` yields `api_key_error`
 * instead of throwing so inspection commands (`config show`/`config get`) remain usable.
 */
export function resolveConfigWithDetails(options = {}, env = process.env, { tolerateMissingKeyFile = false } = {}) {
  const paths = resolvePaths(options, env);
  const fileCfg = readConfigFile(paths.configFile);
  const sources = {};

  let rawBaseUrl;
  if (firstNonEmpty(options.base_url)) {
    rawBaseUrl = options.base_url;
    sources.base_url = 'flag';
  } else if (firstNonEmpty(env.RELAY_BASE_URL)) {
    rawBaseUrl = env.RELAY_BASE_URL;
    sources.base_url = 'env:RELAY_BASE_URL';
  } else if (firstNonEmpty(env.ASV_BASE_URL)) {
    rawBaseUrl = env.ASV_BASE_URL;
    sources.base_url = 'env:ASV_BASE_URL';
  } else if (firstNonEmpty(fileCfg.base_url)) {
    rawBaseUrl = fileCfg.base_url;
    sources.base_url = 'config_file';
  } else {
    rawBaseUrl = DEFAULT_BASE_URL;
    sources.base_url = 'default';
  }
  const base_url = normalizeBaseUrl(rawBaseUrl);

  let api_key = '';
  let api_key_error = null;
  if (firstNonEmpty(options.api_key)) {
    api_key = firstNonEmpty(options.api_key);
    sources.api_key = 'flag';
  } else if (firstNonEmpty(env.ASV_API_KEY)) {
    api_key = firstNonEmpty(env.ASV_API_KEY);
    sources.api_key = 'env:ASV_API_KEY';
  } else if (firstNonEmpty(env.RELAY_API_KEY)) {
    api_key = firstNonEmpty(env.RELAY_API_KEY);
    sources.api_key = 'env:RELAY_API_KEY';
  } else if (firstNonEmpty(fileCfg.api_key)) {
    api_key = firstNonEmpty(fileCfg.api_key);
    sources.api_key = 'config_file';
  } else if (typeof fileCfg.api_key_file === 'string' && fileCfg.api_key_file.trim()) {
    const keyFile = path.resolve(path.dirname(paths.configFile), expandHome(fileCfg.api_key_file.trim(), paths.home));
    try {
      api_key = fs.readFileSync(keyFile, 'utf8').trim();
      sources.api_key = api_key ? 'api_key_file' : 'none';
    } catch (err) {
      if (!tolerateMissingKeyFile) {
        throw new Error(`Failed to read api_key_file ${keyFile}: ${err.message}`);
      }
      api_key_error = `Failed to read api_key_file ${keyFile}: ${err.message}`;
      sources.api_key = 'api_key_file_error';
    }
  } else {
    sources.api_key = 'none';
  }

  let model = '';
  if (firstNonEmpty(options.model)) {
    model = firstNonEmpty(options.model);
    sources.model = 'flag';
  } else if (firstNonEmpty(env.RELAY_MODEL)) {
    model = firstNonEmpty(env.RELAY_MODEL);
    sources.model = 'env:RELAY_MODEL';
  } else if (firstNonEmpty(env.ASV_MODEL)) {
    model = firstNonEmpty(env.ASV_MODEL);
    sources.model = 'env:ASV_MODEL';
  } else if (firstNonEmpty(fileCfg.model)) {
    model = firstNonEmpty(fileCfg.model);
    sources.model = 'config_file';
  } else {
    sources.model = 'unset';
  }

  let rawMaxConcurrent;
  if (options.max_concurrent !== undefined && options.max_concurrent !== null) {
    rawMaxConcurrent = options.max_concurrent;
    sources.max_concurrent = 'flag';
  } else if (env.RELAY_MAX_CONCURRENT !== undefined && env.RELAY_MAX_CONCURRENT !== '') {
    rawMaxConcurrent = env.RELAY_MAX_CONCURRENT;
    sources.max_concurrent = 'env:RELAY_MAX_CONCURRENT';
  } else if (fileCfg.max_concurrent !== undefined && fileCfg.max_concurrent !== null) {
    rawMaxConcurrent = fileCfg.max_concurrent;
    sources.max_concurrent = 'config_file';
  } else {
    rawMaxConcurrent = undefined;
    sources.max_concurrent = 'default';
  }
  const max_concurrent = parseMaxConcurrent(rawMaxConcurrent, DEFAULT_MAX_CONCURRENT);

  let rawWireMode;
  if (firstNonEmpty(options.wire_mode)) {
    rawWireMode = options.wire_mode;
    sources.wire_mode = 'flag';
  } else if (firstNonEmpty(env.RELAY_WIRE_MODE)) {
    rawWireMode = env.RELAY_WIRE_MODE;
    sources.wire_mode = 'env:RELAY_WIRE_MODE';
  } else if (firstNonEmpty(fileCfg.wire_mode)) {
    rawWireMode = fileCfg.wire_mode;
    sources.wire_mode = 'config_file';
  } else {
    rawWireMode = DEFAULT_WIRE_MODE;
    sources.wire_mode = 'default';
  }
  const wire_mode = parseWireMode(rawWireMode, DEFAULT_WIRE_MODE);

  const retry_max_attempts = parseBoundedInt(
    options.retry_max_attempts ?? (firstNonEmpty(env.RELAY_RETRY_MAX_ATTEMPTS) || fileCfg.retry_max_attempts),
    DEFAULT_RETRY_MAX_ATTEMPTS,
    0,
    10,
    'retry_max_attempts',
  );
  sources.retry_max_attempts =
    options.retry_max_attempts !== undefined
      ? 'flag'
      : firstNonEmpty(env.RELAY_RETRY_MAX_ATTEMPTS)
        ? 'env:RELAY_RETRY_MAX_ATTEMPTS'
        : fileCfg.retry_max_attempts !== undefined
          ? 'config_file'
          : 'default';

  const retry_max_wait_ms = parseBoundedInt(
    options.retry_max_wait_ms ?? (firstNonEmpty(env.RELAY_RETRY_MAX_WAIT_MS) || fileCfg.retry_max_wait_ms),
    DEFAULT_RETRY_MAX_WAIT_MS,
    0,
    300_000,
    'retry_max_wait_ms',
  );
  sources.retry_max_wait_ms =
    options.retry_max_wait_ms !== undefined
      ? 'flag'
      : firstNonEmpty(env.RELAY_RETRY_MAX_WAIT_MS)
        ? 'env:RELAY_RETRY_MAX_WAIT_MS'
        : fileCfg.retry_max_wait_ms !== undefined
          ? 'config_file'
          : 'default';

  let mcp_idle_ttl_ms = DEFAULT_MCP_IDLE_TTL_MS;
  sources.mcp_idle_ttl_ms = 'default';
  if (options.mcp_idle_ttl_ms !== undefined && options.mcp_idle_ttl_ms !== null && options.mcp_idle_ttl_ms !== '') {
    mcp_idle_ttl_ms = parseBoundedInt(options.mcp_idle_ttl_ms, DEFAULT_MCP_IDLE_TTL_MS, 0, 86_400_000, 'mcp_idle_ttl_ms');
    sources.mcp_idle_ttl_ms = 'flag';
  } else if (options.mcp_idle_ttl_s !== undefined && options.mcp_idle_ttl_s !== null && options.mcp_idle_ttl_s !== '') {
    const secs = Number(options.mcp_idle_ttl_s);
    if (!Number.isFinite(secs) || secs < 0) {
      throw new Error(`Invalid mcp_idle_ttl_s "${options.mcp_idle_ttl_s}": expected non-negative number`);
    }
    mcp_idle_ttl_ms = Math.min(86_400_000, Math.round(secs * 1000));
    sources.mcp_idle_ttl_ms = 'flag';
  } else if (firstNonEmpty(env.RELAY_MCP_IDLE_TTL_MS)) {
    mcp_idle_ttl_ms = parseBoundedInt(env.RELAY_MCP_IDLE_TTL_MS, DEFAULT_MCP_IDLE_TTL_MS, 0, 86_400_000, 'RELAY_MCP_IDLE_TTL_MS');
    sources.mcp_idle_ttl_ms = 'env:RELAY_MCP_IDLE_TTL_MS';
  } else if (firstNonEmpty(env.RELAY_MCP_IDLE_TTL_S)) {
    const secs = Number(env.RELAY_MCP_IDLE_TTL_S.trim());
    if (!Number.isFinite(secs) || secs < 0) {
      throw new Error(`Invalid RELAY_MCP_IDLE_TTL_S "${env.RELAY_MCP_IDLE_TTL_S}": expected non-negative number`);
    }
    mcp_idle_ttl_ms = Math.min(86_400_000, Math.round(secs * 1000));
    sources.mcp_idle_ttl_ms = 'env:RELAY_MCP_IDLE_TTL_S';
  } else if (fileCfg.mcp_idle_ttl_ms !== undefined && fileCfg.mcp_idle_ttl_ms !== null) {
    mcp_idle_ttl_ms = parseBoundedInt(fileCfg.mcp_idle_ttl_ms, DEFAULT_MCP_IDLE_TTL_MS, 0, 86_400_000, 'mcp_idle_ttl_ms');
    sources.mcp_idle_ttl_ms = 'config_file';
  } else if (fileCfg.mcp_idle_ttl_s !== undefined && fileCfg.mcp_idle_ttl_s !== null) {
    const secs = Number(fileCfg.mcp_idle_ttl_s);
    if (!Number.isFinite(secs) || secs < 0) {
      throw new Error(`Invalid mcp_idle_ttl_s "${fileCfg.mcp_idle_ttl_s}": expected non-negative number`);
    }
    mcp_idle_ttl_ms = Math.min(86_400_000, Math.round(secs * 1000));
    sources.mcp_idle_ttl_ms = 'config_file';
  }

  const mcp_direct_tool_limit = parseBoundedInt(
    options.mcp_direct_tool_limit ?? (firstNonEmpty(env.RELAY_MCP_DIRECT_TOOL_LIMIT) || fileCfg.mcp_direct_tool_limit),
    DEFAULT_MCP_DIRECT_TOOL_LIMIT,
    0,
    128,
    'mcp_direct_tool_limit',
  );
  sources.mcp_direct_tool_limit =
    options.mcp_direct_tool_limit !== undefined
      ? 'flag'
      : firstNonEmpty(env.RELAY_MCP_DIRECT_TOOL_LIMIT)
        ? 'env:RELAY_MCP_DIRECT_TOOL_LIMIT'
        : fileCfg.mcp_direct_tool_limit !== undefined
          ? 'config_file'
          : 'default';

  return {
    config: {
      base_url,
      api_key,
      model,
      max_concurrent,
      wire_mode,
      retry_max_attempts,
      retry_max_wait_ms,
      mcp_idle_ttl_ms,
      mcp_direct_tool_limit,
      paths,
    },
    fileCfg,
    sources,
    api_key_error,
  };
}

/**
 * Resolve effective relay configuration.
 *
 * Precedence:
 * - base_url: options.base_url -> RELAY_BASE_URL -> ASV_BASE_URL -> config.base_url -> DEFAULT_BASE_URL
 * - api_key:  options.api_key (when non-empty) -> ASV_API_KEY -> RELAY_API_KEY -> config.api_key -> config.api_key_file -> ""
 * - model:    options.model -> RELAY_MODEL -> ASV_MODEL -> config.model -> ""
 * - max_concurrent: options.max_concurrent -> RELAY_MAX_CONCURRENT -> config.max_concurrent -> 8
 * - wire_mode: options.wire_mode -> RELAY_WIRE_MODE -> config.wire_mode -> "chat_bridge"
 */
export function resolveConfig(options = {}, env = process.env) {
  return resolveConfigWithDetails(options, env).config;
}

/**
 * Return a redacted copy of raw stored config.json data.
 */
export function redactFileConfig(fileCfg) {
  const out = {};
  for (const [key, val] of Object.entries(fileCfg || {})) {
    if (key === 'api_key') {
      out[key] = typeof val === 'string' && val.trim() ? REDACTED_VALUE : null;
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Return a safe non-secret view of configuration for status/doctor output.
 */
export function redactConfig(cfg) {
  return {
    base_url: cfg.base_url,
    api_key_configured: Boolean(cfg.api_key),
    model: cfg.model || null,
    max_concurrent: cfg.max_concurrent,
    wire_mode: cfg.wire_mode,
    retry_max_attempts: cfg.retry_max_attempts,
    retry_max_wait_ms: cfg.retry_max_wait_ms,
    mcp_idle_ttl_ms: cfg.mcp_idle_ttl_ms ?? DEFAULT_MCP_IDLE_TTL_MS,
    mcp_direct_tool_limit: cfg.mcp_direct_tool_limit ?? DEFAULT_MCP_DIRECT_TOOL_LIMIT,
    relay_home: cfg.paths?.relayHome ?? null,
    config_file: cfg.paths?.configFile ?? null,
    state_dir: cfg.paths?.stateDir ?? null,
    socket_path: cfg.paths?.socketPath ?? null,
  };
}
