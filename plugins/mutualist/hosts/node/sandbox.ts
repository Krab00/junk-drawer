import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { posix } from 'node:path'
import { isWithinRoot } from '../../core/tools'

function normalizeAbsPosix(p: string): string {
  const norm = posix.normalize(p)
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm
}

export const DEFAULT_SECRET_RELATIVE_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.config/gh',
  '.config/mutualist',
  '.gemini/antigravity-cli',
  '.claude',
] as const

const SAFE_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'NODE_ENV',
  'TZ',
])

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const PROBE_TIMEOUT_MS = 5_000

export type SandboxBackend = 'bwrap' | 'seatbelt' | 'none'

export interface SandboxProbeResult {
  backend: SandboxBackend
  available: boolean
  reason?: string
}

export interface PathInspectResult {
  kind: 'file' | 'dir' | 'other'
  realPath?: string
}

export interface SeatbeltProfileSpec {
  cwd: string
  tmpDir: string
  writeRoot?: string
  home?: string
  secretPaths?: readonly string[]
  secretDirs?: readonly string[]
  secretFiles?: readonly string[]
  inspectPath?: (p: string) => PathInspectResult | undefined
}

export interface SandboxBuildSpec extends SeatbeltProfileSpec {
  cmd: string
  args: readonly string[]
}

export interface ProbeRunnerResult {
  status: number | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
}

export interface ProbeSandboxOptions {
  force?: boolean
  platform?: NodeJS.Platform
  runProbe?: (cmd: string, args: readonly string[]) => ProbeRunnerResult
}

let cachedProbe: SandboxProbeResult | undefined
let probeOverride: SandboxProbeResult | undefined

export function defaultHomeSecretPaths(home: string | undefined): string[] {
  if (typeof home !== 'string' || !home.startsWith('/')) return []
  if (CONTROL_CHAR_RE.test(home)) return []
  const base = home.length > 1 ? home.replace(/\/+$/, '') : home
  const prefix = base === '/' ? '' : base
  return DEFAULT_SECRET_RELATIVE_PATHS.map(rel => `${prefix}/${rel}`)
}

export function scrubEnv(
  rawEnv: Record<string, string | undefined>,
  extraAllow?: readonly string[],
): Record<string, string> {
  const extra = extraAllow && extraAllow.length > 0 ? new Set(extraAllow) : undefined
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(rawEnv)) {
    if (val === undefined) continue
    if (SAFE_ENV_EXACT.has(key) || key.startsWith('LC_') || extra?.has(key)) {
      out[key] = val
    }
  }
  return out
}

export function assertSafeSandboxPath(p: string, label = 'path'): string {
  if (typeof p !== 'string' || p.length === 0) {
    throw new Error(`sandbox: ${label} must be a non-empty absolute path`)
  }
  if (!p.startsWith('/')) {
    throw new Error(`sandbox: ${label} must be an absolute path`)
  }
  if (CONTROL_CHAR_RE.test(p)) {
    throw new Error(`sandbox: ${label} contains forbidden control characters`)
  }
  return normalizeAbsPosix(p)
}

export function escapeSbplString(s: string): string {
  if (CONTROL_CHAR_RE.test(s)) {
    throw new Error('sandbox: SBPL literal contains forbidden control characters')
  }
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function defaultInspectPath(p: string): PathInspectResult | undefined {
  try {
    const st = statSync(p)
    const kind: PathInspectResult['kind'] = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'
    let realPath: string | undefined
    try {
      realPath = realpathSync(p)
    } catch {
      realPath = undefined
    }
    return { kind, ...(realPath !== undefined ? { realPath } : {}) }
  } catch {
    return undefined
  }
}

function pathDepth(p: string): number {
  if (p === '/') return 0
  return p.split('/').filter(Boolean).length
}

function assertSafeCommand(cmd: string): void {
  if (typeof cmd !== 'string' || cmd.length === 0) {
    throw new Error('sandbox: command must be a non-empty string')
  }
  if (cmd.includes('\0')) {
    throw new Error('sandbox: command contains NUL byte')
  }
}

function isProtectedSystemPath(p: string): boolean {
  return (
    p === '/' ||
    isWithinRoot(p, '/proc') ||
    isWithinRoot(p, '/dev') ||
    isWithinRoot(p, '/sys')
  )
}

function isForbiddenBwrapBindTarget(p: string): boolean {
  return p === '/tmp' || isProtectedSystemPath(p)
}

export function buildBwrapArgs(spec: SandboxBuildSpec): string[] {
  assertSafeCommand(spec.cmd)
  const inspect = spec.inspectPath ?? defaultInspectPath
  const cwd = assertSafeSandboxPath(spec.cwd, 'cwd')
  const tmpDir = assertSafeSandboxPath(spec.tmpDir, 'tmpDir')
  const writeRoot = spec.writeRoot !== undefined ? assertSafeSandboxPath(spec.writeRoot, 'writeRoot') : undefined

  const cwdInfo = inspect(cwd)
  const canonicalCwd = cwdInfo?.realPath ? assertSafeSandboxPath(cwdInfo.realPath, 'cwd realPath') : cwd

  const tmpInfo = inspect(tmpDir)
  const canonicalTmpDir = tmpInfo?.realPath ? assertSafeSandboxPath(tmpInfo.realPath, 'tmpDir realPath') : tmpDir

  let canonicalWriteRoot: string | undefined
  if (writeRoot !== undefined) {
    const wrInfo = inspect(writeRoot)
    canonicalWriteRoot = wrInfo?.realPath ? assertSafeSandboxPath(wrInfo.realPath, 'writeRoot realPath') : writeRoot
    if (isProtectedSystemPath(canonicalWriteRoot)) {
      throw new Error(`sandbox: refusing to mount protected system path as writeRoot: ${canonicalWriteRoot}`)
    }
  }

  const args: string[] = [
    '--unshare-net',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
  ]

  // Only emit an extra RO bind for canonicalCwd when it lives strictly inside /tmp
  // (everything outside /tmp, /proc, /dev is already exposed RO via `--ro-bind / /`).
  // Canonicalizing prevents symlinked /tmp aliases from bypassing secret masks, and
  // skipping /proc, /dev, /sys, /, and /tmp preserves --dev /dev, --proc /proc, and --tmpfs /tmp.
  if (isWithinRoot(canonicalCwd, '/tmp') && canonicalCwd !== '/tmp') {
    args.push('--ro-bind', canonicalCwd, canonicalCwd)
  }

  // In write mode, bind only canonicalWriteRoot RW AFTER cwd RO bind (never exposing host /tmp or system paths)
  if (canonicalWriteRoot !== undefined && !isForbiddenBwrapBindTarget(canonicalWriteRoot)) {
    args.push('--bind', canonicalWriteRoot, canonicalWriteRoot)
  }

  // Private RW temp dir AFTER cwd/writeRoot binds so an ancestor cwd never shadows tmpDir RO
  if (!isForbiddenBwrapBindTarget(canonicalTmpDir)) {
    args.push('--bind', canonicalTmpDir, canonicalTmpDir)
  }

  // Collect sensitive paths AFTER cwd/writeRoot binds so secret masks ALWAYS win
  const rawCandidates = new Set<string>()
  for (const p of defaultHomeSecretPaths(spec.home)) rawCandidates.add(p)
  for (const p of spec.secretDirs ?? []) rawCandidates.add(p)
  for (const p of spec.secretFiles ?? []) rawCandidates.add(p)
  for (const p of spec.secretPaths ?? []) rawCandidates.add(p)

  const dirMasks = new Set<string>()
  const fileMasks = new Set<string>()

  for (const raw of rawCandidates) {
    if (!raw) continue
    const norm = assertSafeSandboxPath(raw, 'secretPath')
    if (norm === '/') continue
    const info = inspect(norm)
    if (!info) continue // skip non-existent paths gracefully so bwrap never fails on missing ~/.kube
    const targets = [norm]
    if (info.realPath) {
      const normReal = assertSafeSandboxPath(info.realPath, 'secretPath realPath')
      if (normReal !== '/' && normReal !== norm) targets.push(normReal)
    }
    for (const target of targets) {
      if (info.kind === 'dir') {
        dirMasks.add(target)
      } else if (info.kind === 'file') {
        fileMasks.add(target)
      }
    }
  }

  // Apply directory masks shallow-to-deep, skipping descendants already hidden by an ancestor --tmpfs
  const sortedDirs = [...dirMasks].sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : a > b ? 1 : 0))
  const appliedDirs: string[] = []
  for (const dir of sortedDirs) {
    if (appliedDirs.some(parent => isWithinRoot(dir, parent))) continue
    appliedDirs.push(dir)
    args.push('--tmpfs', dir)
  }

  // Apply regular file masks with /dev/null, skipping files inside an already-masked dir
  const sortedFiles = [...fileMasks].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const file of sortedFiles) {
    if (appliedDirs.some(parent => isWithinRoot(file, parent))) continue
    args.push('--ro-bind', '/dev/null', file)
  }

  args.push('--chdir', canonicalCwd, '--', spec.cmd, ...spec.args)
  return args
}

export function buildSeatbeltProfile(spec: SeatbeltProfileSpec): string {
  const inspect = spec.inspectPath ?? defaultInspectPath
  assertSafeSandboxPath(spec.cwd, 'cwd')
  const tmpDir = assertSafeSandboxPath(spec.tmpDir, 'tmpDir')
  const writeRoot = spec.writeRoot !== undefined ? assertSafeSandboxPath(spec.writeRoot, 'writeRoot') : undefined

  const allowWriteClauses: string[] = [
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/tty")',
  ]
  const seenAllowSubpaths = new Set<string>()
  const addAllowSubpath = (raw: string, label: string) => {
    const norm = assertSafeSandboxPath(raw, label)
    if (norm === '/') return
    if (!seenAllowSubpaths.has(norm)) {
      seenAllowSubpaths.add(norm)
      allowWriteClauses.push(`(subpath "${escapeSbplString(norm)}")`)
    }
    const info = inspect(norm)
    if (info?.realPath) {
      const normReal = assertSafeSandboxPath(info.realPath, `${label} realPath`)
      if (normReal !== '/' && !seenAllowSubpaths.has(normReal)) {
        seenAllowSubpaths.add(normReal)
        allowWriteClauses.push(`(subpath "${escapeSbplString(normReal)}")`)
      }
    }
  }

  addAllowSubpath(tmpDir, 'tmpDir')
  if (writeRoot !== undefined) {
    addAllowSubpath(writeRoot, 'writeRoot')
  }

  const denyDirSet = new Set<string>()
  const denyFileSet = new Set<string>()

  const addDenyEntry = (raw: string, forcedKind?: 'dir' | 'file') => {
    if (!raw) return
    const norm = assertSafeSandboxPath(raw, 'secretPath')
    if (norm === '/') return
    const info = inspect(norm)
    const kind: 'dir' | 'file' =
      forcedKind ?? (info?.kind === 'file' ? 'file' : 'dir')
    const targetSet = kind === 'file' ? denyFileSet : denyDirSet
    targetSet.add(norm)
    if (info?.realPath) {
      const normReal = assertSafeSandboxPath(info.realPath, 'secretPath realPath')
      if (normReal !== '/' && normReal !== norm) {
        const realKind: 'dir' | 'file' = info.kind === 'file' ? 'file' : kind
        ;(realKind === 'file' ? denyFileSet : denyDirSet).add(normReal)
      }
    }
  }

  for (const p of defaultHomeSecretPaths(spec.home)) addDenyEntry(p, 'dir')
  for (const p of spec.secretDirs ?? []) addDenyEntry(p, 'dir')
  for (const p of spec.secretFiles ?? []) addDenyEntry(p, 'file')
  for (const p of spec.secretPaths ?? []) addDenyEntry(p)

  const denyClauses: string[] = []
  for (const dir of [...denyDirSet].sort()) {
    denyClauses.push(`(subpath "${escapeSbplString(dir)}")`)
  }
  for (const file of [...denyFileSet].sort()) {
    denyClauses.push(`(literal "${escapeSbplString(file)}")`)
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    `(allow file-write*\n  ${allowWriteClauses.join('\n  ')})`,
  ]
  if (denyClauses.length > 0) {
    lines.push(`(deny file-read* file-write*\n  ${denyClauses.join('\n  ')})`)
  }
  return lines.join('\n') + '\n'
}

export function buildSeatbeltArgs(spec: SandboxBuildSpec): string[] {
  assertSafeCommand(spec.cmd)
  const profile = buildSeatbeltProfile(spec)
  return ['-p', profile, '--', spec.cmd, ...spec.args]
}

export function buildSandboxCommand(
  backend: 'bwrap' | 'seatbelt',
  spec: SandboxBuildSpec,
): { cmd: string; args: string[] } {
  if (backend === 'bwrap') {
    return { cmd: 'bwrap', args: buildBwrapArgs(spec) }
  }
  return { cmd: 'sandbox-exec', args: buildSeatbeltArgs(spec) }
}

const WRAPPER_EXEC_ERR_RE =
  /No such file or directory|Permission denied|Not a directory|Exec format error|Is a directory/i

export function isSandboxWrapperExecError(
  backend: 'bwrap' | 'seatbelt',
  res: { exitCode: number; stdout: string; stderr: string },
): boolean {
  if (res.exitCode === 0 || res.stdout !== '') return false
  const err = res.stderr.trim()
  if (!err || !WRAPPER_EXEC_ERR_RE.test(err)) return false
  if (backend === 'bwrap') {
    return /^bwrap:\s*execvp\b/im.test(err)
  }
  return /^sandbox-exec:\s*/im.test(err)
}

function defaultRunProbe(cmd: string, args: readonly string[]): ProbeRunnerResult {
  const res = spawnSync(cmd, [...args], {
    encoding: 'utf8',
    env: scrubEnv(process.env),
    timeout: PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    ...(res.error ? { error: res.error as NodeJS.ErrnoException } : {}),
  }
}

function formatLinuxBwrapFailure(res: ProbeRunnerResult): string {
  if (res.error?.code === 'ENOENT') {
    return 'bwrap is not installed (install bubblewrap, e.g. sudo apt install bubblewrap)'
  }
  const detail = [res.stderr, res.stdout, res.error?.message]
    .map(s => (s ?? '').trim())
    .filter(Boolean)
    .join('; ')
  const isUsernsOrAppArmor =
    res.error?.code === 'EPERM' ||
    /Operation not permitted|RTM_NEWADDR|userns|apparmor|setting up uid map|No permissions to creating new namespace/i.test(detail)
  if (isUsernsOrAppArmor) {
    return `bwrap blocked by kernel/AppArmor (${detail || 'EPERM'}); on Ubuntu 24.04+ with kernel.apparmor_restrict_unprivileged_userns=1, install an AppArmor profile at /etc/apparmor.d/bwrap for /usr/bin/bwrap and reload apparmor`
  }
  return `bwrap probe failed (exit ${res.status ?? 'null'}${detail ? ': ' + detail : ''})`
}

function formatDarwinSeatbeltFailure(res: ProbeRunnerResult): string {
  if (res.error?.code === 'ENOENT') {
    return 'sandbox-exec is not installed on this macOS host'
  }
  const detail = [res.stderr, res.stdout, res.error?.message]
    .map(s => (s ?? '').trim())
    .filter(Boolean)
    .join('; ')
  return `sandbox-exec probe failed (exit ${res.status ?? 'null'}${detail ? ': ' + detail : ''})`
}

function runSandboxProbe(
  platform: NodeJS.Platform,
  runProbe: (cmd: string, args: readonly string[]) => ProbeRunnerResult,
): SandboxProbeResult {
  if (platform === 'linux') {
    const res = runProbe('bwrap', ['--unshare-net', '--ro-bind', '/', '/', '--', 'true'])
    if (!res.error && res.status === 0) {
      return { backend: 'bwrap', available: true }
    }
    return { backend: 'bwrap', available: false, reason: formatLinuxBwrapFailure(res) }
  }
  if (platform === 'darwin') {
    const res = runProbe('sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'])
    if (!res.error && res.status === 0) {
      return { backend: 'seatbelt', available: true }
    }
    return { backend: 'seatbelt', available: false, reason: formatDarwinSeatbeltFailure(res) }
  }
  return {
    backend: 'none',
    available: false,
    reason: `unsupported platform ${platform} (OS sandbox requires Linux bwrap or macOS sandbox-exec)`,
  }
}

export function probeSandbox(opts?: ProbeSandboxOptions): SandboxProbeResult {
  const hasCustom = opts?.platform !== undefined || opts?.runProbe !== undefined
  if (hasCustom) {
    return runSandboxProbe(opts?.platform ?? process.platform, opts?.runProbe ?? defaultRunProbe)
  }
  if (probeOverride !== undefined) {
    return probeOverride
  }
  if (!opts?.force && cachedProbe !== undefined) {
    return cachedProbe
  }
  cachedProbe = runSandboxProbe(process.platform, defaultRunProbe)
  return cachedProbe
}

export function resetSandboxProbeCache(): void {
  cachedProbe = undefined
  probeOverride = undefined
}

export function setSandboxProbeOverride(result: SandboxProbeResult | undefined): void {
  probeOverride = result
}
