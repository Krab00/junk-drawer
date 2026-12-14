export type HostName = 'claude' | 'codex' | 'agy' | 'none'

const HOME_ERROR = 'mutualist: HOME is not an absolute path; set JUNK_DRAWER_RUNTIME and the host folder variable, or HOME'

const AGY_MARKERS = ['/.gemini/config/plugins/', '/.antigravity-plugin/', '/antigravity-cli/'] as const
const OPENCODE_MARKERS = ['/.agents/skills/', '/.opencode/'] as const

const stripTrailing = (p: string): string => {
  const s = p.replace(/\/+$/, '')
  return s === '' && p.startsWith('/') ? '/' : s
}

const withTrailingSlash = (p: string): string => {
  const s = stripTrailing(p)
  return s === '/' ? '/' : s + '/'
}

const absDir = (v: string | undefined): string | undefined => {
  if (typeof v !== 'string' || !v.startsWith('/')) return undefined
  return stripTrailing(v)
}

const joinAbs = (base: string, rel: string): string =>
  (base === '/' ? '' : base) + '/' + rel

const hasAnyMarker = (p: string, markers: readonly string[]): boolean => {
  const s = withTrailingSlash(p)
  return markers.some(m => s.includes(m))
}

export function under(path: string, dir: string): boolean {
  if (!dir) return false
  const d = stripTrailing(dir)
  if (!d) return false
  const p = stripTrailing(path)
  const dp = d === '/' ? '/' : d + '/'
  const pp = p === '/' ? '/' : p + '/'
  return pp.startsWith(dp)
}

export function detectHost(
  env: Record<string, string | undefined>,
  selfPath: string,
): { host: HostName } | { error: string } {
  const rt = env.JUNK_DRAWER_RUNTIME
  if (rt !== undefined && rt !== '') {
    if (rt === 'claude' || rt === 'codex' || rt === 'agy') return { host: rt }
    if (rt === 'kimi' || rt === 'opencode') return { host: 'none' }
    return {
      error: `mutualist: JUNK_DRAWER_RUNTIME '${rt}' is not claude, codex, kimi, opencode or agy`,
    }
  }

  if (env.CLAUDECODE) return { host: 'claude' }
  if (env.CODEX_THREAD_ID) return { host: 'codex' }

  const pluginRoot = env.PLUGIN_ROOT
  if (pluginRoot) {
    if (hasAnyMarker(pluginRoot, ['/.codex/']) || under(pluginRoot, env.CODEX_HOME ?? '')) {
      return { host: 'codex' }
    }
    if (hasAnyMarker(pluginRoot, AGY_MARKERS) || under(pluginRoot, env.ANTIGRAVITY_APP_DATA_DIR ?? '')) {
      return { host: 'agy' }
    }
  }

  if (env.CLAUDE_PLUGIN_ROOT) return { host: 'claude' }
  if (env.KIMI_PLUGIN_ROOT || hasAnyMarker(selfPath, ['/plugins/managed/'])) return { host: 'none' }
  if (hasAnyMarker(selfPath, AGY_MARKERS)) return { host: 'agy' }

  if (
    env.ANTIGRAVITY_AGENT ||
    env.ANTIGRAVITY_CONVERSATION_ID ||
    env.ANTIGRAVITY_LS_ADDRESS ||
    env.PLUGIN_DATA
  ) {
    return { host: 'agy' }
  }

  if (env.OPENCODE || env.OPENCODE_PID || hasAnyMarker(selfPath, OPENCODE_MARKERS)) {
    return { host: 'none' }
  }

  if (env.CLAUDE_CONFIG_DIR) return { host: 'claude' }
  if (env.CODEX_HOME) return { host: 'codex' }
  if (env.KIMI_CODE_HOME) return { host: 'none' }
  if (env.ANTIGRAVITY_APP_DATA_DIR) return { host: 'agy' }

  return { host: 'none' }
}

export function dataDirFor(
  host: HostName,
  env: Record<string, string | undefined>,
): { dataDir: string } | { error: string } {
  const home = absDir(env.HOME)
  switch (host) {
    case 'claude': {
      const base = absDir(env.CLAUDE_CONFIG_DIR) ?? (home ? joinAbs(home, '.claude') : undefined)
      return base ? { dataDir: joinAbs(base, 'junk-drawer/mutualist') } : { error: HOME_ERROR }
    }
    case 'codex': {
      const base = absDir(env.CODEX_HOME) ?? (home ? joinAbs(home, '.codex') : undefined)
      return base ? { dataDir: joinAbs(base, 'junk-drawer/mutualist') } : { error: HOME_ERROR }
    }
    case 'agy': {
      const base = absDir(env.ANTIGRAVITY_APP_DATA_DIR) ?? (home ? joinAbs(home, '.gemini/antigravity-cli') : undefined)
      return base ? { dataDir: joinAbs(base, 'junk-drawer/mutualist') } : { error: HOME_ERROR }
    }
    case 'none': {
      const base = absDir(env.XDG_DATA_HOME) ?? (home ? joinAbs(home, '.local/share') : undefined)
      return base ? { dataDir: joinAbs(base, 'mutualist') } : { error: HOME_ERROR }
    }
  }
}

export function allDataDirs(env: Record<string, string | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const host of ['claude', 'codex', 'agy', 'none'] as const) {
    const res = dataDirFor(host, env)
    if ('dataDir' in res && !seen.has(res.dataDir)) {
      seen.add(res.dataDir)
      out.push(res.dataDir)
    }
  }
  return out
}
