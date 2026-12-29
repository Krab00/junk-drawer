#!/usr/bin/env node
/**
 * Endpoint, authentication, concurrency, and state-path resolution for relay.
 * Zero external dependencies — Node.js built-ins only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = '';
export const MISSING_BASE_URL_ERROR =
  'base_url is not configured. Set it via `relayctl init --base-url <url>`, `relayctl config set base_url <url>`, or `RELAY_BASE_URL`.';
export const LEGACY_LANDLOCK_WORKSPACE_WRITE_ERROR =
  'sandbox "workspace-write" is unavailable while legacy Landlock fallback mode (features.use_legacy_landlock = true) is active (Codex exits 101 in this mode); pass read_only: true (or sandbox: "read-only"), or repair bubblewrap (bwrap)';
export const DEFAULT_MAX_CONCURRENT = 8;
export const MIN_MAX_CONCURRENT = 1;
export const MAX_MAX_CONCURRENT = 64;
export const DEFAULT_WIRE_MODE = 'chat_bridge';
export const VALID_WIRE_MODES = new Set(['chat_bridge', 'responses']);
export const VALID_REASONING_EFFORTS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
]);
const VALID_REASONING_EFFORT_SET = new Set(VALID_REASONING_EFFORTS);
export const DEFAULT_RETRY_MAX_ATTEMPTS = 4;
export const DEFAULT_RETRY_MAX_WAIT_MS = 60_000;
export const DEFAULT_MCP_IDLE_TTL_MS = 600_000;
export const DEFAULT_MCP_DIRECT_TOOL_LIMIT = 16;
export const MAX_MODEL_DESCRIPTION_LENGTH = 512;
export const REDACTED_VALUE = '<redacted>';

export const SUPPORTED_CONFIG_KEYS = Object.freeze([
  'base_url',
  'api_key',
  'api_key_file',
  'model',
  'reasoning_effort',
  'max_concurrent',
  'wire_mode',
  'retry_max_attempts',
  'retry_max_wait_ms',
  'mcp_idle_ttl_ms',
  'mcp_idle_ttl_s',
  'mcp_direct_tool_limit',
]);
export const SUPPORTED_CONFIG_KEY_SET = new Set(SUPPORTED_CONFIG_KEYS);

export const SUPPORTED_MODEL_ENTRY_KEYS = Object.freeze([
  'model',
  'description',
  'base_url',
  'api_key',
  'api_key_file',
  'wire_mode',
  'reasoning_effort',
  'max_concurrent',
]);
const SUPPORTED_MODEL_ENTRY_KEY_SET = new Set(SUPPORTED_MODEL_ENTRY_KEYS);
const RESERVED_MODEL_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate and normalize a model catalog alias/name.
 */
export function validateModelName(rawName) {
  if (typeof rawName !== 'string') {
    throw new Error('Invalid model name: expected a non-empty string');
  }
  if (hasControlNewlineOrNull(rawName)) {
    throw new Error('Invalid model name: must not contain control characters or newlines');
  }
  const name = rawName.trim();
  if (!name) {
    throw new Error('Invalid model name: must not be empty');
  }
  if (name.length > 128) {
    throw new Error(`Invalid model name "${name.slice(0, 32)}...": length must be <= 128`);
  }
  if (RESERVED_MODEL_NAMES.has(name)) {
    throw new Error(`Invalid model name "${name}": reserved property name`);
  }
  return name;
}

/**
 * Validate and normalize one entry in config.json `models`.
 */
export function validateModelEntry(name, rawEntry) {
  const validName = validateModelName(name);
  if (!isPlainObject(rawEntry)) {
    throw new Error(`Invalid model entry "${validName}": expected a JSON object`);
  }

  for (const key of Object.keys(rawEntry)) {
    if (!SUPPORTED_MODEL_ENTRY_KEY_SET.has(key)) {
      throw new Error(
        `Unknown key "${key}" in model "${validName}". Supported keys: ${SUPPORTED_MODEL_ENTRY_KEYS.join(', ')}`,
      );
    }
  }

  if (typeof rawEntry.description !== 'string' || hasControlNewlineOrNull(rawEntry.description)) {
    throw new Error(`Invalid description for model "${validName}": expected a single-line non-empty string`);
  }
  const description = rawEntry.description.trim();
  if (!description) {
    throw new Error(`Invalid description for model "${validName}": must not be empty`);
  }
  if (description.length > MAX_MODEL_DESCRIPTION_LENGTH) {
    throw new Error(
      `Invalid description for model "${validName}": length must be <= ${MAX_MODEL_DESCRIPTION_LENGTH}`,
    );
  }

  let model = validName;
  if (rawEntry.model !== undefined) {
    if (typeof rawEntry.model !== 'string' || hasControlNewlineOrNull(rawEntry.model)) {
      throw new Error(`Invalid model ID for model "${validName}": expected a single-line non-empty string`);
    }
    const trimmedModel = rawEntry.model.trim();
    if (!trimmedModel) {
      throw new Error(`Invalid model ID for model "${validName}": must not be empty`);
    }
    model = trimmedModel;
  }

  const entry = {
    name: validName,
    model,
    description,
  };

  if (rawEntry.base_url !== undefined) {
    if (typeof rawEntry.base_url !== 'string') {
      throw new Error(`Invalid base_url for model "${validName}": expected an http:// or https:// URL string`);
    }
    entry.base_url = normalizeBaseUrl(rawEntry.base_url);
  }

  if (rawEntry.api_key !== undefined) {
    if (typeof rawEntry.api_key !== 'string') {
      throw new Error(`Invalid api_key for model "${validName}": expected a non-empty string`);
    }
    const trimmedKey = rawEntry.api_key.trim();
    if (!trimmedKey) {
      throw new Error(`Invalid api_key for model "${validName}": must not be empty`);
    }
    if (hasControlNewlineOrNull(trimmedKey)) {
      throw new Error(`Invalid api_key for model "${validName}": must be a single-line secret`);
    }
    entry.api_key = trimmedKey;
  }

  if (rawEntry.api_key_file !== undefined) {
    if (typeof rawEntry.api_key_file !== 'string' || hasControlNewlineOrNull(rawEntry.api_key_file)) {
      throw new Error(`Invalid api_key_file for model "${validName}": expected a single-line non-empty path`);
    }
    const trimmedFile = rawEntry.api_key_file.trim();
    if (!trimmedFile) {
      throw new Error(`Invalid api_key_file for model "${validName}": must not be empty`);
    }
    entry.api_key_file = trimmedFile;
  }

  if (rawEntry.wire_mode !== undefined) {
    if (typeof rawEntry.wire_mode !== 'string' || !rawEntry.wire_mode.trim()) {
      throw new Error(`Invalid wire_mode for model "${validName}": expected "chat_bridge" or "responses"`);
    }
    entry.wire_mode = parseWireMode(rawEntry.wire_mode);
  }

  if (rawEntry.reasoning_effort !== undefined) {
    entry.reasoning_effort = normalizeReasoningEffort(
      rawEntry.reasoning_effort,
      `reasoning_effort for model "${validName}"`,
    );
  }

  if (rawEntry.max_concurrent !== undefined) {
    entry.max_concurrent = parseStrictIntInRange(
      rawEntry.max_concurrent,
      MIN_MAX_CONCURRENT,
      MAX_MAX_CONCURRENT,
      `max_concurrent for model "${validName}"`,
    );
  }

  return entry;
}

/**
 * Validate and normalize the optional `models` map from config.json.
 * Fail-closed when present and not a plain object.
 */
export function normalizeModelsCatalog(rawModels) {
  if (rawModels === undefined) {
    return {};
  }
  if (!isPlainObject(rawModels)) {
    throw new Error('Invalid models config: expected a JSON object mapping model names to profiles');
  }
  const catalog = {};
  for (const [rawName, rawEntry] of Object.entries(rawModels)) {
    const entry = validateModelEntry(rawName, rawEntry);
    if (Object.prototype.hasOwnProperty.call(catalog, entry.name)) {
      throw new Error(`Duplicate model name "${entry.name}" in models config`);
    }
    Object.defineProperty(catalog, entry.name, {
      value: entry,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return catalog;
}

/**
 * Exact-key lookup of a requested model alias in a normalized models catalog.
 */
export function resolveModelProfile(catalog, requestedModel) {
  if (!catalog || typeof catalog !== 'object' || typeof requestedModel !== 'string') {
    return null;
  }
  const key = requestedModel.trim();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(catalog, key) ? catalog[key] : null;
}

/**
 * Return a redacted array view of the normalized models catalog (never includes raw api_key).
 */
export function redactModelsCatalog(catalog, defaultModel = '') {
  const def = typeof defaultModel === 'string' ? defaultModel.trim() : '';
  const out = [];
  for (const entry of Object.values(catalog || {})) {
    if (!entry || typeof entry !== 'object') continue;
    out.push({
      name: entry.name,
      model: entry.model,
      description: entry.description,
      is_default: Boolean(def) && entry.name === def,
      base_url: entry.base_url ? stripUrlCredentials(entry.base_url) : null,
      wire_mode: entry.wire_mode || null,
      reasoning_effort: entry.reasoning_effort || null,
      max_concurrent: entry.max_concurrent ?? null,
      api_key_configured: Boolean(entry.api_key || entry.api_key_file),
      api_key_file: entry.api_key_file || null,
    });
  }
  return out;
}

/**
 * Format the normalized models catalog into a compact, secret-free prompt block.
 */
export function formatModelsCatalogForPrompt(catalog, defaultModel = '') {
  const entries = Object.values(catalog || {}).filter((e) => e && typeof e === 'object');
  if (entries.length === 0) return '';
  const def =
    typeof defaultModel === 'string'
      ? defaultModel
          .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
          .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
          .replace(/\u001b[@-Z\\-_]/g, '')
          .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  const lines = [`Configured relay models (pass \`model\` as alias or raw ID; default: ${def || 'none'}):`];
  for (const entry of entries) {
    let line = `- ${entry.name}`;
    if (def && entry.name === def) {
      line += ' (default)';
    }
    if (entry.model && entry.model !== entry.name) {
      line += ` [${entry.model}]`;
    }
    const hints = [];
    if (entry.wire_mode) hints.push(entry.wire_mode);
    if (entry.reasoning_effort) hints.push(`effort ${entry.reasoning_effort}`);
    if (entry.base_url) hints.push('custom endpoint');
    if (entry.max_concurrent !== undefined) hints.push(`max ${entry.max_concurrent}`);
    if (hints.length > 0) {
      line += ` (${hints.join(', ')})`;
    }
    line += `: ${entry.description}`;
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Collect all configured secrets (top-level, resolved, env, and per-model api_key / readable api_key_file values)
 * of length >= 4 for output/log redaction.
 */
export function collectConfigSecrets(cfgDetails, env = process.env) {
  const secrets = new Set();
  const add = (val) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length >= 4) secrets.add(trimmed);
    }
  };
  const configFile = cfgDetails?.config?.paths?.configFile;
  const home = cfgDetails?.config?.paths?.home || path.resolve(firstNonEmpty(env?.HOME) || os.homedir());
  const addKeyFile = (rawFile) => {
    if (!configFile || typeof rawFile !== 'string' || !rawFile.trim()) return;
    try {
      const resolved = path.resolve(path.dirname(configFile), expandHome(rawFile.trim(), home));
      add(readSafeRegularFile(resolved, { maxBytes: 8192, label: 'api_key_file' }));
    } catch {}
  };

  add(cfgDetails?.config?.api_key);
  add(cfgDetails?.fileCfg?.api_key);
  addKeyFile(cfgDetails?.fileCfg?.api_key_file);
  add(env?.RELAY_API_KEY);

  const rawModels = cfgDetails?.fileCfg?.models;
  if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
    for (const entry of Object.values(rawModels)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        add(entry.api_key);
        addKeyFile(entry.api_key_file);
      }
    }
  }
  const catalog = cfgDetails?.modelsCatalog;
  if (catalog && typeof catalog === 'object') {
    for (const entry of Object.values(catalog)) {
      if (entry && typeof entry === 'object') {
        add(entry.api_key);
        addKeyFile(entry.api_key_file);
      }
    }
  }
  return secrets;
}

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
  return /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(str);
}

/**
 * Extract the normalized origin (scheme + host + port) of an HTTP/HTTPS URL, or '' if invalid.
 */
export function getUrlOrigin(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  if (hasControlNewlineOrNull(rawUrl)) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

/**
 * Strip embedded userinfo credentials (user:pass@) from a URL string as defense in depth.
 */
export function stripUrlCredentials(rawUrl) {
  if (typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString().replace(/\/+$/, '');
    }
    return rawUrl;
  } catch {
    if (trimmed.includes('@')) {
      return trimmed.replace(/(^|:\/\/)[^/]*@/, '$1');
    }
    return rawUrl;
  }
}

/**
 * Read a bounded UTF-8 regular file, rejecting symlinks, non-regular files (FIFOs, dirs, devices),
 * and files larger than maxBytes with O_NOFOLLOW + fstatSync TOCTOU protection.
 */
export function readSafeRegularFile(filePath, { maxBytes = 8192, label = 'file' } = {}) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to read symlink for ${label}: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Refusing to read non-regular file for ${label}: ${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes: ${filePath}`);
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fd = null;
  try {
    try {
      fd = fs.openSync(filePath, openFlags);
    } catch (err) {
      if (err && err.code === 'ELOOP') {
        throw new Error(`Refusing to read symlink for ${label}: ${filePath}`);
      }
      throw err;
    }
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refusing to read non-regular file for ${label}: ${filePath}`);
    }
    if (fst.size > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes: ${filePath}`);
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset <= maxBytes) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes: ${filePath}`);
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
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
    case 'reasoning_effort':
      return normalizeReasoningEffort(rawValue, 'reasoning_effort');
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
    throw new Error(trimmed.includes('@') ? 'Invalid base_url' : `Invalid base_url: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported base_url protocol "${parsed.protocol}" (expected http: or https:)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid base_url: embedded URL credentials are not allowed; use api_key or api_key_file instead');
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
 * Format an actionable error when a per-call max_concurrent override exceeds config.json.
 */
export function formatMaxConcurrentCeilingError(requested, ceiling) {
  return `max_concurrent (${requested}) exceeds configured ceiling (${ceiling}) in config.json. To raise it, run: relayctl config set max_concurrent ${requested}`;
}

/**
 * Enforce an explicit config.json global max_concurrent ceiling if configured.
 */
export function assertMaxConcurrentWithinCeiling(requested, ceiling) {
  if (ceiling !== null && ceiling !== undefined && requested > ceiling) {
    throw new Error(formatMaxConcurrentCeilingError(requested, ceiling));
  }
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
 * Validate and normalize reasoning_effort (trimmed, lowercased).
 */
export function normalizeReasoningEffort(raw, label = 'reasoning_effort') {
  const allowed = VALID_REASONING_EFFORTS.join(', ');
  if (typeof raw !== 'string' || hasControlNewlineOrNull(raw)) {
    throw new Error(`Invalid ${label}: expected one of ${allowed}`);
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !VALID_REASONING_EFFORT_SET.has(normalized)) {
    throw new Error(`Invalid ${label} "${normalized}": expected one of ${allowed}`);
  }
  return normalized;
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
    raw = readSafeRegularFile(configFile, { maxBytes: 262_144, label: 'relay config' });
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
export function resolveConfigWithDetails(
  options = {},
  env = process.env,
  { tolerateMissingKeyFile = false, resolveModelProfiles = true } = {},
) {
  const paths = resolvePaths(options, env);
  const fileCfg = readConfigFile(paths.configFile);
  const sources = {};

  let rawModel = '';
  if (firstNonEmpty(options.model)) {
    rawModel = firstNonEmpty(options.model);
    sources.model = 'flag';
  } else if (firstNonEmpty(env.RELAY_MODEL)) {
    rawModel = firstNonEmpty(env.RELAY_MODEL);
    sources.model = 'env:RELAY_MODEL';
  } else if (firstNonEmpty(fileCfg.model)) {
    rawModel = firstNonEmpty(fileCfg.model);
    sources.model = 'config_file';
  } else {
    sources.model = 'unset';
  }

  const modelsCatalog = normalizeModelsCatalog(fileCfg.models);
  const matchedProfile = resolveModelProfiles ? resolveModelProfile(modelsCatalog, rawModel) : null;
  const model = matchedProfile ? matchedProfile.model : rawModel;
  const model_profile = matchedProfile ? matchedProfile.name : null;

  let reasoning_effort = null;
  if (options.reasoning_effort !== undefined && options.reasoning_effort !== null) {
    reasoning_effort = normalizeReasoningEffort(options.reasoning_effort, 'reasoning_effort');
    sources.reasoning_effort = 'flag';
  } else if (matchedProfile?.reasoning_effort) {
    reasoning_effort = matchedProfile.reasoning_effort;
    sources.reasoning_effort = 'model_profile';
  } else if (firstNonEmpty(env.RELAY_REASONING_EFFORT)) {
    reasoning_effort = normalizeReasoningEffort(env.RELAY_REASONING_EFFORT, 'RELAY_REASONING_EFFORT');
    sources.reasoning_effort = 'env:RELAY_REASONING_EFFORT';
  } else if (fileCfg.reasoning_effort !== undefined && fileCfg.reasoning_effort !== null) {
    reasoning_effort = normalizeReasoningEffort(fileCfg.reasoning_effort, 'reasoning_effort');
    sources.reasoning_effort = 'config_file';
  } else {
    reasoning_effort = null;
    sources.reasoning_effort = 'unset';
  }

  let base_url = '';
  if (firstNonEmpty(options.base_url)) {
    base_url = normalizeBaseUrl(options.base_url);
    sources.base_url = 'flag';
  } else if (matchedProfile?.base_url) {
    base_url = matchedProfile.base_url;
    sources.base_url = 'model_profile';
  } else if (firstNonEmpty(env.RELAY_BASE_URL)) {
    base_url = normalizeBaseUrl(env.RELAY_BASE_URL);
    sources.base_url = 'env:RELAY_BASE_URL';
  } else if (firstNonEmpty(fileCfg.base_url)) {
    base_url = normalizeBaseUrl(fileCfg.base_url);
    sources.base_url = 'config_file';
  } else {
    base_url = DEFAULT_BASE_URL;
    sources.base_url = 'unset';
  }

  const tryNormalizeBaseUrl = (raw) => {
    if (!firstNonEmpty(raw)) return '';
    try {
      return normalizeBaseUrl(raw);
    } catch {
      return '';
    }
  };
  const envBaseUrl = tryNormalizeBaseUrl(env.RELAY_BASE_URL);
  const fileBaseUrl = tryNormalizeBaseUrl(fileCfg.base_url);
  const topLevelBaseUrl = envBaseUrl || fileBaseUrl || '';
  const topLevelOrigin = getUrlOrigin(topLevelBaseUrl);
  const effectiveOrigin = getUrlOrigin(base_url);
  const profileBaseUrl = matchedProfile?.base_url || fileBaseUrl || envBaseUrl;
  const profileOrigin = getUrlOrigin(profileBaseUrl);

  const baseUrlOverridden = sources.base_url === 'flag' || sources.base_url === 'model_profile';
  const allowProfileApiKey =
    (sources.base_url !== 'flag' &&
      (sources.base_url !== 'env:RELAY_BASE_URL' ||
        !fileBaseUrl ||
        Boolean(matchedProfile?.base_url))) ||
    (effectiveOrigin !== '' && effectiveOrigin === profileOrigin);
  const allowTopLevelApiKey =
    !baseUrlOverridden || (topLevelOrigin !== '' && effectiveOrigin === topLevelOrigin);
  const allowFileApiKey =
    allowTopLevelApiKey &&
    (sources.base_url !== 'env:RELAY_BASE_URL' ||
      !fileBaseUrl ||
      (effectiveOrigin !== '' && effectiveOrigin === getUrlOrigin(fileBaseUrl)));

  const readSecretKeyFile = (rawKeyFilePath, sourceOk, sourceErr) => {
    const keyFile = path.resolve(path.dirname(paths.configFile), expandHome(rawKeyFilePath.trim(), paths.home));
    try {
      const content = readSafeRegularFile(keyFile, { maxBytes: 8192, label: 'api_key_file' }).trim();
      if (content && hasControlNewlineOrNull(content)) {
        throw new Error('must contain a single-line secret without control characters');
      }
      api_key = content;
      sources.api_key = api_key ? sourceOk : 'none';
    } catch (err) {
      if (!tolerateMissingKeyFile) {
        throw new Error(`Failed to read api_key_file ${keyFile}: ${err.message}`);
      }
      api_key_error = `Failed to read api_key_file ${keyFile}: ${err.message}`;
      sources.api_key = sourceErr;
    }
  };

  let api_key = '';
  let api_key_error = null;
  if (firstNonEmpty(options.api_key)) {
    api_key = firstNonEmpty(options.api_key);
    sources.api_key = 'flag';
  } else if (allowProfileApiKey && matchedProfile?.api_key) {
    api_key = matchedProfile.api_key;
    sources.api_key = 'model_profile';
  } else if (allowProfileApiKey && matchedProfile?.api_key_file) {
    readSecretKeyFile(
      matchedProfile.api_key_file,
      'model_profile:api_key_file',
      'model_profile:api_key_file_error',
    );
  } else if (allowTopLevelApiKey && firstNonEmpty(env.RELAY_API_KEY)) {
    api_key = firstNonEmpty(env.RELAY_API_KEY);
    sources.api_key = 'env:RELAY_API_KEY';
  } else if (allowFileApiKey && firstNonEmpty(fileCfg.api_key)) {
    api_key = firstNonEmpty(fileCfg.api_key);
    sources.api_key = 'config_file';
  } else if (allowFileApiKey && typeof fileCfg.api_key_file === 'string' && fileCfg.api_key_file.trim()) {
    readSecretKeyFile(fileCfg.api_key_file, 'api_key_file', 'api_key_file_error');
  } else {
    sources.api_key = 'none';
  }

  const max_concurrent_ceiling =
    fileCfg.max_concurrent !== undefined && fileCfg.max_concurrent !== null
      ? parseMaxConcurrent(fileCfg.max_concurrent)
      : null;

  let rawMaxConcurrent;
  if (options.max_concurrent !== undefined && options.max_concurrent !== null) {
    rawMaxConcurrent = options.max_concurrent;
    sources.max_concurrent = 'flag';
  } else if (env.RELAY_MAX_CONCURRENT !== undefined && env.RELAY_MAX_CONCURRENT !== '') {
    rawMaxConcurrent = env.RELAY_MAX_CONCURRENT;
    sources.max_concurrent = 'env:RELAY_MAX_CONCURRENT';
  } else if (max_concurrent_ceiling !== null) {
    rawMaxConcurrent = max_concurrent_ceiling;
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
  } else if (matchedProfile?.wire_mode) {
    rawWireMode = matchedProfile.wire_mode;
    sources.wire_mode = 'model_profile';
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

  const models = redactModelsCatalog(modelsCatalog, typeof fileCfg.model === 'string' ? fileCfg.model : '');

  return {
    config: {
      base_url,
      api_key,
      model,
      model_profile,
      reasoning_effort,
      models,
      max_concurrent,
      wire_mode,
      retry_max_attempts,
      retry_max_wait_ms,
      mcp_idle_ttl_ms,
      mcp_direct_tool_limit,
      paths,
    },
    fileCfg,
    modelsCatalog,
    matchedProfile,
    max_concurrent_ceiling,
    sources,
    api_key_error,
  };
}

/**
 * Resolve effective relay configuration.
 *
 * Precedence:
 * - base_url: options.base_url -> model_profile.base_url -> RELAY_BASE_URL -> config.base_url -> "" (unset)
 * - api_key:  options.api_key (when non-empty) -> model_profile.api_key -> model_profile.api_key_file -> RELAY_API_KEY -> config.api_key -> config.api_key_file -> ""
 * - model:    options.model -> RELAY_MODEL -> config.model -> "" (resolved via config.models alias if matched)
 * - reasoning_effort: options.reasoning_effort -> model_profile.reasoning_effort -> RELAY_REASONING_EFFORT -> config.reasoning_effort -> null (unset)
 * - max_concurrent: options.max_concurrent -> RELAY_MAX_CONCURRENT -> config.max_concurrent -> 8
 * - wire_mode: options.wire_mode -> model_profile.wire_mode -> RELAY_WIRE_MODE -> config.wire_mode -> "chat_bridge"
 */
export function resolveConfig(options = {}, env = process.env) {
  return resolveConfigWithDetails(options, env).config;
}

/**
 * Return a redacted copy of raw stored config.json data.
 */
export function redactFileConfig(fileCfg) {
  const out = Object.create(null);
  for (const [key, val] of Object.entries(fileCfg || {})) {
    if (key === 'api_key') {
      out[key] = typeof val === 'string' && val.trim() ? REDACTED_VALUE : null;
    } else if (key === 'base_url') {
      out[key] = typeof val === 'string' ? stripUrlCredentials(val) : val;
    } else if (key === 'models' && val && typeof val === 'object' && !Array.isArray(val)) {
      const redactedModels = Object.create(null);
      for (const [modelName, entry] of Object.entries(val)) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const entryCopy = { ...entry };
          if (Object.prototype.hasOwnProperty.call(entryCopy, 'api_key')) {
            entryCopy.api_key =
              typeof entryCopy.api_key === 'string' && entryCopy.api_key.trim() ? REDACTED_VALUE : null;
          }
          if (typeof entryCopy.base_url === 'string') {
            entryCopy.base_url = stripUrlCredentials(entryCopy.base_url);
          }
          redactedModels[modelName] = entryCopy;
        } else {
          redactedModels[modelName] = entry;
        }
      }
      out[key] = redactedModels;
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
    base_url: cfg.base_url ? stripUrlCredentials(cfg.base_url) : '',
    base_url_configured: Boolean(cfg.base_url),
    api_key_configured: Boolean(cfg.api_key),
    model: cfg.model || null,
    model_profile: cfg.model_profile || null,
    reasoning_effort: cfg.reasoning_effort || null,
    models_count: Array.isArray(cfg.models) ? cfg.models.length : 0,
    models: Array.isArray(cfg.models) ? cfg.models : [],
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
