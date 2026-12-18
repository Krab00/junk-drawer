#!/usr/bin/env node
/**
 * Endpoint, authentication, concurrency, and state-path resolution for relay.
 * Zero external dependencies — Node.js built-ins only.
 */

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
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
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
 * Parse and clamp max_concurrent into [1, 64].
 */
export function parseMaxConcurrent(raw, fallback = DEFAULT_MAX_CONCURRENT) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    throw new Error(`Invalid max_concurrent "${raw}": expected an integer between ${MIN_MAX_CONCURRENT} and ${MAX_MAX_CONCURRENT}`);
  }
  return Math.max(MIN_MAX_CONCURRENT, Math.min(MAX_MAX_CONCURRENT, num));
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
 * Resolve config/state paths for relayd and relayctl.
 */
export function resolvePaths(options = {}, env = process.env) {
  const home = env.HOME || os.homedir();
  const configHome = firstNonEmpty(env.XDG_CONFIG_HOME) || path.join(home, '.config');
  const configDir = path.join(configHome, 'relay');
  const configFile = firstNonEmpty(options.config_path, env.RELAY_CONFIG) || path.join(configDir, 'config.json');

  const explicitSock = firstNonEmpty(options.socket_path, env.RELAY_SOCK);
  const explicitStateDir = firstNonEmpty(options.state_dir, env.RELAY_STATE_DIR);

  let stateDir;
  if (explicitStateDir) {
    stateDir = path.resolve(explicitStateDir);
  } else if (explicitSock) {
    stateDir = path.dirname(path.resolve(explicitSock));
  } else {
    const xdgState = firstNonEmpty(env.XDG_STATE_HOME) || path.join(home, '.local', 'state');
    stateDir = path.join(xdgState, 'relay');
  }

  const socketPath = explicitSock ? path.resolve(explicitSock) : path.join(stateDir, 'relayd.sock');

  return {
    configDir,
    configFile: path.resolve(configFile),
    stateDir,
    socketPath,
    pidPath: path.join(stateDir, 'relayd.pid'),
    lockPath: path.join(stateDir, 'relayd.lock'),
    logPath: path.join(stateDir, 'relayd.log'),
    codexHome: path.join(stateDir, 'codex-home'),
  };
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
 * Resolve effective relay configuration.
 *
 * Precedence:
 * - base_url: options.base_url -> RELAY_BASE_URL -> ASV_BASE_URL -> config.base_url -> DEFAULT_BASE_URL
 * - api_key:  options.api_key (when defined) -> ASV_API_KEY -> RELAY_API_KEY -> config.api_key -> config.api_key_file -> ""
 * - model:    options.model -> RELAY_MODEL -> ASV_MODEL -> config.model -> ""
 * - max_concurrent: options.max_concurrent -> RELAY_MAX_CONCURRENT -> config.max_concurrent -> 8
 * - wire_mode: options.wire_mode -> RELAY_WIRE_MODE -> config.wire_mode -> "chat_bridge"
 */
export function resolveConfig(options = {}, env = process.env) {
  const paths = resolvePaths(options, env);
  const fileCfg = readConfigFile(paths.configFile);

  const rawBaseUrl =
    firstNonEmpty(options.base_url, env.RELAY_BASE_URL, env.ASV_BASE_URL, fileCfg.base_url) ||
    DEFAULT_BASE_URL;
  const base_url = normalizeBaseUrl(rawBaseUrl);

  let api_key = '';
  if (options.api_key !== undefined && options.api_key !== null) {
    api_key = String(options.api_key).trim();
  } else {
    api_key = firstNonEmpty(env.ASV_API_KEY, env.RELAY_API_KEY, fileCfg.api_key);
    if (!api_key && typeof fileCfg.api_key_file === 'string' && fileCfg.api_key_file.trim()) {
      const keyFile = path.resolve(path.dirname(paths.configFile), fileCfg.api_key_file.trim());
      try {
        api_key = fs.readFileSync(keyFile, 'utf8').trim();
      } catch (err) {
        throw new Error(`Failed to read api_key_file ${keyFile}: ${err.message}`);
      }
    }
  }

  const model = firstNonEmpty(options.model, env.RELAY_MODEL, env.ASV_MODEL, fileCfg.model);

  const rawMaxConcurrent =
    options.max_concurrent !== undefined && options.max_concurrent !== null
      ? options.max_concurrent
      : firstNonEmpty(env.RELAY_MAX_CONCURRENT) || fileCfg.max_concurrent;
  const max_concurrent = parseMaxConcurrent(rawMaxConcurrent, DEFAULT_MAX_CONCURRENT);

  const rawWireMode =
    firstNonEmpty(options.wire_mode, env.RELAY_WIRE_MODE, fileCfg.wire_mode) || DEFAULT_WIRE_MODE;
  const wire_mode = parseWireMode(rawWireMode, DEFAULT_WIRE_MODE);

  const retry_max_attempts = parseBoundedInt(
    options.retry_max_attempts ?? (firstNonEmpty(env.RELAY_RETRY_MAX_ATTEMPTS) || fileCfg.retry_max_attempts),
    DEFAULT_RETRY_MAX_ATTEMPTS,
    0,
    10,
    'retry_max_attempts',
  );

  const retry_max_wait_ms = parseBoundedInt(
    options.retry_max_wait_ms ?? (firstNonEmpty(env.RELAY_RETRY_MAX_WAIT_MS) || fileCfg.retry_max_wait_ms),
    DEFAULT_RETRY_MAX_WAIT_MS,
    0,
    300_000,
    'retry_max_wait_ms',
  );

  let mcp_idle_ttl_ms = DEFAULT_MCP_IDLE_TTL_MS;
  if (options.mcp_idle_ttl_ms !== undefined && options.mcp_idle_ttl_ms !== null && options.mcp_idle_ttl_ms !== '') {
    mcp_idle_ttl_ms = parseBoundedInt(options.mcp_idle_ttl_ms, DEFAULT_MCP_IDLE_TTL_MS, 0, 86_400_000, 'mcp_idle_ttl_ms');
  } else if (options.mcp_idle_ttl_s !== undefined && options.mcp_idle_ttl_s !== null && options.mcp_idle_ttl_s !== '') {
    const secs = Number(options.mcp_idle_ttl_s);
    if (!Number.isFinite(secs) || secs < 0) {
      throw new Error(`Invalid mcp_idle_ttl_s "${options.mcp_idle_ttl_s}": expected non-negative number`);
    }
    mcp_idle_ttl_ms = Math.min(86_400_000, Math.round(secs * 1000));
  } else if (firstNonEmpty(env.RELAY_MCP_IDLE_TTL_MS)) {
    mcp_idle_ttl_ms = parseBoundedInt(env.RELAY_MCP_IDLE_TTL_MS, DEFAULT_MCP_IDLE_TTL_MS, 0, 86_400_000, 'RELAY_MCP_IDLE_TTL_MS');
  } else if (firstNonEmpty(env.RELAY_MCP_IDLE_TTL_S)) {
    const secs = Number(env.RELAY_MCP_IDLE_TTL_S.trim());
    if (!Number.isFinite(secs) || secs < 0) {
      throw new Error(`Invalid RELAY_MCP_IDLE_TTL_S "${env.RELAY_MCP_IDLE_TTL_S}": expected non-negative number`);
    }
    mcp_idle_ttl_ms = Math.min(86_400_000, Math.round(secs * 1000));
  } else if (fileCfg.mcp_idle_ttl_ms !== undefined && fileCfg.mcp_idle_ttl_ms !== null) {
    mcp_idle_ttl_ms = parseBoundedInt(fileCfg.mcp_idle_ttl_ms, DEFAULT_MCP_IDLE_TTL_MS, 0, 86_400_000, 'mcp_idle_ttl_ms');
  } else if (fileCfg.mcp_idle_ttl_s !== undefined && fileCfg.mcp_idle_ttl_s !== null) {
    const secs = Number(fileCfg.mcp_idle_ttl_s);
    if (!Number.isFinite(secs) || secs < 0) {
      throw new Error(`Invalid mcp_idle_ttl_s "${fileCfg.mcp_idle_ttl_s}": expected non-negative number`);
    }
    mcp_idle_ttl_ms = Math.min(86_400_000, Math.round(secs * 1000));
  }

  const mcp_direct_tool_limit = parseBoundedInt(
    options.mcp_direct_tool_limit ?? (firstNonEmpty(env.RELAY_MCP_DIRECT_TOOL_LIMIT) || fileCfg.mcp_direct_tool_limit),
    DEFAULT_MCP_DIRECT_TOOL_LIMIT,
    0,
    128,
    'mcp_direct_tool_limit',
  );

  return {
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
  };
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
    config_file: cfg.paths?.configFile ?? null,
    state_dir: cfg.paths?.stateDir ?? null,
    socket_path: cfg.paths?.socketPath ?? null,
  };
}
