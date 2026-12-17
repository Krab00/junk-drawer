import type { Settings } from '../../core/contract'
import type { HostText } from '../../core/endpoints'
import { isRunnerKind } from '../../core/endpoints'
import { settingsFromOptions } from '../../core/settings'
import { checkWriteRootOverlap } from './policy'
import type { Policy } from './policy'

export type ConfigKeyType = 'string' | 'number' | 'boolean'
export interface ConfigKeySpec {
  name: string
  type: ConfigKeyType
  target: 'settings' | 'policy'
}

export const CONFIG_KEYS: readonly ConfigKeySpec[] = [
  { name: 'base_url', type: 'string', target: 'settings' },
  { name: 'api_key', type: 'string', target: 'settings' },
  { name: 'model', type: 'string', target: 'settings' },
  { name: 'runner', type: 'string', target: 'settings' },
  { name: 'endpoints_file', type: 'string', target: 'settings' },
  { name: 'context_tokens', type: 'number', target: 'settings' },
  { name: 'compact_at_pct', type: 'number', target: 'settings' },
  { name: 'retention_days', type: 'number', target: 'settings' },
  { name: 'max_concurrent', type: 'number', target: 'settings' },
  { name: 'send_chat_template_kwargs', type: 'boolean', target: 'settings' },
  { name: 'reasoning_off_mode', type: 'string', target: 'settings' },
  { name: 'allow_unsandboxed_runners', type: 'boolean', target: 'settings' },
  { name: 'allow_unsandboxed_shell', type: 'boolean', target: 'settings' },
  { name: 'strip_think_tags', type: 'boolean', target: 'settings' },
  { name: 'prefilled_think_tag', type: 'boolean', target: 'settings' },
  { name: 'snapshot_ignore', type: 'string', target: 'settings' },
  { name: 'deny_commands', type: 'string', target: 'settings' },
  { name: 'standing_prompt', type: 'string', target: 'settings' },
  { name: 'allow_write', type: 'boolean', target: 'policy' },
  { name: 'write_root', type: 'string', target: 'policy' },
  { name: 'allow_shell', type: 'boolean', target: 'policy' },
  { name: 'allow_runners', type: 'boolean', target: 'policy' },
] as const

const CONFIG_KEY_MAP = new Map<string, ConfigKeySpec>(CONFIG_KEYS.map(k => [k.name, k]))

export const NO_CONFIG_HOME_PATH = '<config home>/mutualist/config.json (no config home: set HOME or XDG_CONFIG_HOME)'

export const NODE_HOST_TEXT: HostText = {
  settingsName: 'config.json',
  noEndpointHint: ' (or MUTUALIST_ENDPOINTS_FILE), or run: mutualist source add <name> --base-url <url> --model <id>',
  commandName: 'mutualist source',
  reloadHint: 'The next mutualist run uses it.',
}

export function readConfigDir(env: Record<string, string | undefined>): string | undefined {
  const xdg = env.XDG_CONFIG_HOME
  if (typeof xdg === 'string' && xdg.startsWith('/')) {
    const base = xdg.replace(/\/+$/, '') || '/'
    return (base === '/' ? '' : base) + '/mutualist'
  }
  const home = env.HOME
  if (typeof home === 'string' && home.startsWith('/')) {
    const base = home.replace(/\/+$/, '') || '/'
    return (base === '/' ? '' : base) + '/.config/mutualist'
  }
  return undefined
}

const isNotFoundErr = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code
  if (code === 'ENOENT') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /\bENOENT\b|no such file|not found/i.test(msg)
}

export async function loadNodeConfig(
  env: Record<string, string | undefined>,
  paths: { configDir?: string; dataDirs: string[]; pluginRoot: string },
  fs: { readFile: (p: string) => Promise<string>; realPath: (p: string) => Promise<string | undefined> },
): Promise<{ settings: Settings; policy: Policy; configPath: string } | { error: string }> {
  const configDir = paths.configDir
  const configPath = configDir
    ? (configDir.length > 1 ? configDir.replace(/\/+$/, '') : configDir).replace(/^\/$/, '') + '/config.json'
    : NO_CONFIG_HOME_PATH

  let rawObj: Record<string, unknown> = {}
  if (configDir) {
    let text: string | undefined
    try {
      text = await fs.readFile(configPath)
    } catch (err) {
      if (!isNotFoundErr(err)) {
        return { error: `config.json ${configPath} cannot be read` }
      }
    }
    if (text !== undefined) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        return { error: `config.json ${configPath} is not valid JSON` }
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { error: `config.json ${configPath}: expected a JSON object` }
      }
      const rec = parsed as Record<string, unknown>
      for (const [key, val] of Object.entries(rec)) {
        const spec = CONFIG_KEY_MAP.get(key)
        if (!spec) {
          return { error: `config.json ${configPath}: unknown key ${key}` }
        }
        if (spec.type === 'boolean' && typeof val !== 'boolean') {
          return { error: `config.json ${configPath}: ${key} must be a boolean` }
        }
        if (spec.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
          return { error: `config.json ${configPath}: ${key} must be a number` }
        }
        if (spec.type === 'string' && typeof val !== 'string') {
          return { error: `config.json ${configPath}: ${key} must be a string` }
        }
        if (key === 'runner' && !isRunnerKind(val)) {
          return { error: `config.json ${configPath}: runner must be builtin, opencode or pi` }
        }
        if (key === 'write_root' && !(val as string).startsWith('/')) {
          return { error: `config.json ${configPath}: write_root must be an absolute path` }
        }
      }
      rawObj = rec
    }
  }

  const settings = settingsFromOptions(rawObj)
  const envEndpointsFile = env.MUTUALIST_ENDPOINTS_FILE
  if (typeof envEndpointsFile === 'string' && envEndpointsFile !== '') {
    settings.endpointsFile = envEndpointsFile
  }

  const writeRoot = typeof rawObj.write_root === 'string' ? rawObj.write_root : undefined
  const policy: Policy = {
    allowWrite: rawObj.allow_write === true,
    ...(writeRoot !== undefined ? { writeRoot } : {}),
    allowShell: rawObj.allow_shell === true,
    allowRunners: rawObj.allow_runners === true,
    ...(rawObj.allow_unsandboxed_shell === true ? { allowUnsandboxedShell: true } : {}),
    ...(rawObj.allow_unsandboxed_runners === true ? { allowUnsandboxedRunners: true } : {}),
    configPath,
  }

  if (writeRoot !== undefined) {
    const protectedPaths = [
      ...(configDir ? [configDir] : []),
      ...paths.dataDirs,
      paths.pluginRoot,
    ]
    const overlap = await checkWriteRootOverlap(writeRoot, protectedPaths, fs.realPath)
    if ('error' in overlap) return { error: overlap.error }
  }

  return { settings, policy, configPath }
}
