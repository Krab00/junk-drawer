import { DEFAULT_SNAPSHOT_IGNORES, DEFAULT_SNAPSHOT_MAX_ENTRIES, ID_PATTERN, MAX_TOOL_OUTPUT_CHARS, SHELL_DEFAULT_TIMEOUT_S, SHELL_MAX_TIMEOUT_S } from './contract'
import type { AgentMode, Deps, FileChange, FsDirEntry, FsStat, SnapshotFileEntry, ToolCall, ToolSchema } from './contract'

function schema(name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolSchema {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } }
}
const str = (description: string) => ({ type: 'string', description })
const num = (description: string) => ({ type: 'number', description })
const bool = (description: string) => ({ type: 'boolean', description })

const ASK_CALLER_SCHEMA = schema(
  'ask_caller',
  'Ask the calling agent a question and wait for its answer. Use only when you cannot proceed.',
  { question: str('The question') },
  ['question'],
)

// Portable fallback tool schemas when no host tool runner is injected (read_file, write_file, edit_file, shell, ask_caller).
export const TOOL_SCHEMAS: ToolSchema[] = [
  schema('read_file', 'Read a text file and return its content.', { path: str('File path, absolute or relative to the working directory') }, ['path']),
  schema('write_file', 'Write a text file (created or replaced), creating missing folders.', {
    path: str('File path, absolute or relative to the working directory'),
    content: str('The whole new content'),
  }, ['path', 'content']),
  schema('edit_file', 'Replace old_string by new_string in a file; old_string must occur exactly once.', {
    path: str('File path, absolute or relative to the working directory'),
    old_string: str('Exact text to replace; must match exactly once'),
    new_string: str('Replacement text'),
  }, ['path', 'old_string', 'new_string']),
  schema('shell', 'Run a bash command in the working directory; returns the exit code, stdout and stderr.', {
    command: str('The bash command'),
    timeout_s: { type: 'number', description: 'Timeout in seconds (default ' + SHELL_DEFAULT_TIMEOUT_S + ', max ' + SHELL_MAX_TIMEOUT_S + ')' },
  }, ['command']),
  ASK_CALLER_SCHEMA,
]

// Claude Code native built-in tool schemas (exact parameter names matching Claude Code's built-in tools).
export const HOST_TOOL_SCHEMAS: ToolSchema[] = [
  schema('Read', 'Read a file from the local filesystem (text, images, PDFs, notebooks).', {
    file_path: str('File path, absolute or relative to the working directory'),
    offset: num('Line number to start reading from'),
    limit: num('Number of lines to read'),
    pages: str('Page range for PDF files (e.g. "1-5")'),
    allow_large: bool('Allow reading large text files'),
  }, ['file_path']),
  schema('Edit', 'Perform exact string replacements in an existing file.', {
    file_path: str('File path, absolute or relative to the working directory'),
    old_string: str('Exact text to find and replace'),
    new_string: str('Replacement text'),
    replace_all: bool('Replace all occurrences of old_string (default false)'),
  }, ['file_path', 'old_string', 'new_string']),
  schema('Write', 'Write a file to the local filesystem, creating or overwriting it.', {
    file_path: str('File path, absolute or relative to the working directory'),
    content: str('The content to write'),
  }, ['file_path', 'content']),
  schema('Grep', 'Search file contents with regular expressions (ripgrep).', {
    pattern: str('Regular expression pattern to search for'),
    path: str('Optional file or directory to search in'),
    glob: str('Optional glob pattern to filter files'),
    type: str('Optional file type filter (e.g. ts, py, js)'),
    output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'Output mode (default files_with_matches)' },
    '-i': bool('Case insensitive search'),
    '-o': bool('Print only matched parts of each line'),
    '-n': bool('Show line numbers'),
    '-B': num('Lines to show before each match'),
    '-A': num('Lines to show after each match'),
    '-C': num('Context lines before and after each match'),
    context: num('Alias for -C'),
    head_limit: num('Limit output lines or entries'),
    offset: num('Skip first N lines or entries'),
    multiline: bool('Enable multiline matching'),
  }, ['pattern']),
  schema('Glob', 'Find files matching a glob pattern.', {
    pattern: str('Glob pattern to match files against (e.g. "**/*.ts")'),
    path: str('Optional directory to search in'),
  }, ['pattern']),
  schema('Bash', 'Execute a shell command.', {
    command: str('The shell command to execute'),
    timeout: num('Optional timeout in milliseconds (max ' + (SHELL_MAX_TIMEOUT_S * 1000) + ')'),
    description: str('Short plain description of what the command does'),
  }, ['command']),
  ASK_CALLER_SCHEMA,
]

type FieldSpec = { type?: string; enum?: readonly string[] }

const HOST_TOOL_PROPS = new Map<string, Record<string, FieldSpec>>(
  HOST_TOOL_SCHEMAS
    .filter(s => s.function.name !== 'ask_caller')
    .map(s => [
      s.function.name,
      ((s.function.parameters as { properties?: Record<string, FieldSpec> }).properties ?? {}),
    ]),
)

export const REQUIRED_HOST_TOOLS_READ_ONLY = ['Read'] as const
export const REQUIRED_HOST_TOOLS_WRITE = ['Read', 'Edit', 'Write', 'Bash'] as const
export const OPTIONAL_HOST_TOOLS = ['Grep', 'Glob'] as const
export const ALL_HOST_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'] as const

export function requiredHostTools(mode: AgentMode): readonly string[] {
  return mode === 'read_only' ? REQUIRED_HOST_TOOLS_READ_ONLY : REQUIRED_HOST_TOOLS_WRITE
}

export interface FileReadState {
  full: boolean
  mtimeMs?: number
}

export interface FileChangeMeta {
  source?: 'tool' | 'snapshot'
  unread_overwrite?: boolean
}

export interface ToolRunContext {
  writeRoot?: string
  conversationId?: string
  filesRead?: Set<string> | Map<string, FileReadState>
  everReadPaths?: Set<string>
  filesCreated?: Set<string>
  createdMtimes?: Map<string, number>
  filesChanged?: Map<string, 'created' | 'modified' | 'deleted'>
  filesChangedMeta?: Map<string, FileChangeMeta>
  filesChangedComplete?: boolean
  hostTools?: readonly string[]
  snapshotIgnore?: readonly string[]
  snapshotTaken?: boolean
  snapshotCapExceeded?: boolean
  possibleOutsideWrite?: boolean
  outsideWriteCommands?: string[]
  historyDirty?: boolean
}

export interface ToolRunDetailedResult {
  text: string
  executed: boolean
  ok: boolean
  toolName?: string
  readMeta?: {
    filePath: string
    sourceLines?: number
    sourceSize?: number
    hostTruncated?: boolean
    isSpill?: boolean
  }
}

const BLOCKED_HOST_ARG_KEYS = new Set([
  'dangerouslyDisableSandbox',
  'run_in_background',
  'tool',
  'tool_use_id',
  'consent',
  'agentId',
])

const utf8Encoder = new TextEncoder()
const utf8ByteLength = (s: string) => utf8Encoder.encode(s).length

const HOST_TOOL_NAMES = new Set(HOST_TOOL_PROPS.keys())
const READ_ONLY_HOST_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ask_caller'])
const READ_ONLY_PORTABLE_TOOLS = new Set(['read_file', 'ask_caller'])

export function toolSchemas(
  deps: Deps,
  mode: AgentMode = 'write',
  hostToolsOverride?: readonly string[],
  allowQuestions: boolean = true,
): ToolSchema[] {
  const activeHostTools = hostToolsOverride ?? deps.hostTools
  if (deps.execHostTool || deps.callHostTool) {
    return HOST_TOOL_SCHEMAS.filter(s => {
      const name = s.function.name
      if (name === 'ask_caller' && !allowQuestions) return false
      if (mode === 'read_only' && !READ_ONLY_HOST_TOOLS.has(name)) return false
      if (name !== 'ask_caller' && activeHostTools !== undefined && !activeHostTools.includes(name)) return false
      return true
    })
  }
  return TOOL_SCHEMAS.filter(s => {
    const name = s.function.name
    if (name === 'ask_caller' && !allowQuestions) return false
    if (mode === 'read_only' && !READ_ONLY_PORTABLE_TOOLS.has(name)) return false
    return true
  })
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const normDir = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"

export function wrapBashCommand(rawCmd: string, cwd: string, sessionCwd: string): { command: string; checkCommand: string } {
  const end = rawCmd.includes('\n') || rawCmd.includes('#') ? '\n)' : ')'
  if (normDir(cwd) === normDir(sessionCwd)) {
    const open = rawCmd.trimStart().startsWith('(') ? '( ' : '('
    return { command: open + rawCmd + end, checkCommand: rawCmd }
  }
  return { command: '(cd ' + shellQuote(normDir(cwd)) + ' && ' + rawCmd + end, checkCommand: rawCmd }
}

const normalizePosix = (p: string): string => {
  if (!p.startsWith('/')) return p
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return '/' + parts.join('/')
}

// Resolve a relative path against cwd and normalize POSIX dot segments.
export const resolvePath = (cwd: string, path: string): string => {
  if (path.startsWith('/')) return normalizePosix(path)
  const base = normDir(cwd)
  if (path === '.' || path === './') return normalizePosix(base)
  const clean = path.startsWith('./') ? path.slice(2) : path
  return normalizePosix(base === '/' ? '/' + clean : base + '/' + clean)
}

// Check strict POSIX directory boundary containment (both paths normalized).
export function isWithinRoot(target: string, root: string): boolean {
  const normTarget = normalizePosix(target)
  const normRoot = normalizePosix(root)
  if (normRoot === '/') return normTarget.startsWith('/')
  return normTarget === normRoot || normTarget.startsWith(normRoot + '/')
}

export function isRefusedStatSentinel(st: FsStat): boolean {
  return st.kind === 'other' && st.size === 0 && st.mtimeMs === 0 && st.isLink && !st.realPath
}

const HARMLESS_ABS_PATHS = new Set(['/dev/null', '/dev/stderr', '/dev/stdout'])
const MUTATING_COMMANDS = new Set([
  'tee', 'cp', 'mv', 'rm', 'touch', 'mkdir', 'rmdir', 'ln', 'chmod', 'chown', 'install',
  'dd', 'tar', 'unzip', 'curl', 'wget', 'rsync', 'truncate', 'mktemp',
  'python', 'python3', 'node', 'ruby', 'sh', 'bash', 'dash', 'zsh', 'git',
])
const COMMAND_WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'time'])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function stripShellComments(cmd: string): string {
  let out = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  let atBoundary = true
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!
    if (escaped) {
      out += ch
      escaped = false
      atBoundary = false
      continue
    }
    if (!inSingle && ch === '\\') {
      out += ch
      escaped = true
      atBoundary = false
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      out += ch
      atBoundary = false
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      out += ch
      atBoundary = false
      continue
    }
    if (!inSingle && !inDouble && ch === '#' && atBoundary) {
      while (i < cmd.length && cmd[i] !== '\n') i++
      if (i < cmd.length) {
        out += '\n'
        atBoundary = true
      }
      continue
    }
    out += ch
    atBoundary = /[\s;|&()<>]/.test(ch)
  }
  return out
}

function splitShellWords(seg: string): string[] {
  const words: string[] = []
  let cur = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (!inSingle && ch === '\\') {
      escaped = true
      cur += ch
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      cur += ch
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      cur += ch
      continue
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (cur !== '') {
        words.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur !== '') words.push(cur)
  return words
}

function splitShellSegments(s: string): string[] {
  const segments: string[] = []
  let cur = ''
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (!inSingle && ch === '\\') {
      cur += ch
      escaped = true
      continue
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle
      cur += ch
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      cur += ch
      continue
    }
    if (!inSingle && !inDouble) {
      const two = s.slice(i, i + 2)
      if (two === '&&' || two === '||') {
        segments.push(cur)
        cur = ''
        i++
        continue
      }
      if (ch === ';' || ch === '|' || ch === '\n' || ch === '(' || ch === ')') {
        segments.push(cur)
        cur = ''
        continue
      }
      if (ch === '&' && s[i - 1] !== '>' && s[i - 1] !== '<' && s[i + 1] !== '>') {
        segments.push(cur)
        cur = ''
        continue
      }
    }
    cur += ch
  }
  if (cur !== '') segments.push(cur)
  return segments
}

const unquoteEdge = (t: string): string => t.replace(/^['"]+|['"]+$/g, '')

function isMutatingSegment(words: string[]): { cmdBase: string; argStartIdx: number; mutating: boolean } {
  let idx = 0
  while (idx < words.length) {
    const w = unquoteEdge(words[idx]!)
    if (ENV_ASSIGN_RE.test(w)) {
      idx++
      continue
    }
    const base = w.split('/').pop() ?? w
    if (COMMAND_WRAPPERS.has(base)) {
      idx++
      if (base === 'env') {
        while (idx < words.length) {
          const ew = unquoteEdge(words[idx]!)
          if (ew === '-u' || ew === '-C' || ew === '-S') { idx += 2; continue }
          if (ew.startsWith('-') || ENV_ASSIGN_RE.test(ew)) { idx++; continue }
          break
        }
      }
      continue
    }
    break
  }
  if (idx >= words.length) return { cmdBase: '', argStartIdx: words.length, mutating: false }
  const cmdWord = unquoteEdge(words[idx]!)
  const cmdBase = cmdWord.split('/').pop() ?? cmdWord
  const args = words.slice(idx + 1)
  let mutating = MUTATING_COMMANDS.has(cmdBase)
  if (!mutating && (cmdBase === 'sed' || cmdBase === 'perl' || cmdBase === 'awk')) {
    mutating = args.some(a => {
      const ua = unquoteEdge(a)
      return ua === '-i' || ua.startsWith('-i') || ua === '--in-place' || /^-[a-zA-Z]*i/.test(ua)
    })
  }
  return { cmdBase, argStartIdx: idx + 1, mutating }
}

// Heuristic check for whether a shell command may write to paths outside writeRoot.
export function commandMayWriteOutsideWriteRoot(cmd: string, cwd: string, writeRoot: string): boolean {
  const uncommented = stripShellComments(cmd)
  const stripped = uncommented.replace(/https?:\/\/[^\s"'<>|;&)]+/g, ' ')
  const hasFileRedirect = /(?:^|[^-])>(?!&\d|&-)/.test(stripped)
  const segments = splitShellSegments(stripped)
  const parsedSegs = segments.map(seg => {
    const words = splitShellWords(seg)
    return { words, ...isMutatingSegment(words) }
  })
  const hasMutatingCmd = parsedSegs.some(s => s.mutating)
  if (!hasFileRedirect && !hasMutatingCmd) return false

  let hasCd = false
  const inspectTokens: { raw: string; isRedirectTarget: boolean }[] = []
  for (const seg of parsedSegs) {
    if (seg.cmdBase === 'cd') hasCd = true
    let nextIsRedirect = false
    for (let i = 0; i < seg.words.length; i++) {
      const w = seg.words[i]!
      if (/^(?:\d+)?>>?$/.test(w) || w === '&>' || w === '&>>') {
        nextIsRedirect = true
        continue
      }
      const redirInline = /^(?:\d+)?>>?(.+)$/.exec(w) ?? /^&>>?(.+)$/.exec(w)
      if (redirInline && !/^&\d+$/.test(redirInline[1]!) && redirInline[1] !== '-') {
        inspectTokens.push({ raw: redirInline[1]!, isRedirectTarget: true })
        nextIsRedirect = false
        continue
      }
      if (nextIsRedirect) {
        inspectTokens.push({ raw: w, isRedirectTarget: true })
        nextIsRedirect = false
        continue
      }
      if (i < seg.argStartIdx) {
        if (ENV_ASSIGN_RE.test(unquoteEdge(w))) {
          inspectTokens.push({ raw: w, isRedirectTarget: false })
        }
        continue
      }
      inspectTokens.push({ raw: w, isRedirectTarget: false })
    }
  }

  for (const { raw, isRedirectTarget } of inspectTokens) {
    const tok = unquoteEdge(raw)
    if (!tok || HARMLESS_ABS_PATHS.has(tok)) continue
    if (/(?:^|[=:])~(?:[A-Za-z0-9._-]*(?:\/|$))/.test(tok)) return true
    if (isRedirectTarget && /(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\(|`)/.test(tok)) return true
    if (/\$(?:\{[^}]*(?:PWD|OLDPWD|HOME|TMPDIR)[^}]*\}|(?:PWD|OLDPWD|HOME|TMPDIR)\b)|(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\(|`[^`]+`)\//.test(tok)) {
      return true
    }
    const parts = tok.split(/[\s"'|;&<>()=,:`]+/).filter(Boolean)
    for (const part of parts) {
      if (HARMLESS_ABS_PATHS.has(part)) continue
      if (part.startsWith('/') && !isWithinRoot(part, writeRoot)) return true
      if (part === '..' || part.startsWith('../') || part.endsWith('/..') || part.includes('/../')) {
        if (!isWithinRoot(resolvePath(cwd, part), writeRoot) || hasCd) return true
      }
    }
  }
  return false
}

// Pick only declared HOST_TOOL_SCHEMAS fields for a host tool and check primitive types.
export function pickHostToolArgs(
  name: string,
  args: Record<string, unknown>,
): { args: Record<string, unknown> } | { error: string } {
  const props = HOST_TOOL_PROPS.get(name)
  if (!props) return { error: 'Error: unknown tool ' + name }
  const out: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries(props)) {
    if (BLOCKED_HOST_ARG_KEYS.has(key)) continue
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue
    const val = args[key]
    if (val === undefined) continue
    if (spec.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return { error: `Error: ${name} ${key} must be a finite number` }
      }
    } else if (spec.type === 'boolean') {
      if (typeof val !== 'boolean') {
        return { error: `Error: ${name} ${key} must be a boolean` }
      }
    } else if (spec.type === 'string') {
      if (typeof val !== 'string') {
        return { error: `Error: ${name} ${key} must be a string` }
      }
      if (spec.enum && !spec.enum.includes(val)) {
        return { error: `Error: ${name} ${key} must be one of: ${spec.enum.join(', ')}` }
      }
    }
    out[key] = val
  }
  return { args: out }
}

async function checkFileExists(normPath: string, deps: Deps): Promise<boolean> {
  if (deps.fileExists) return await deps.fileExists(normPath)
  try {
    await deps.readFile(normPath)
    return true
  } catch {
    return false
  }
}

async function checkWriteContainment(
  normPath: string,
  writeRoot: string,
  cwd: string,
  deps: Deps,
  action: 'edit' | 'write',
): Promise<string | undefined> {
  if (!isWithinRoot(normPath, writeRoot)) {
    return (
      'Error: refusing to ' + action + ' outside write_root (' + writeRoot + '; cwd=' + cwd + '): ' +
      normPath + '. Relative paths resolve from cwd, not write_root.'
    )
  }
  if (deps.realPath) {
    const [realRoot, realTarget] = await Promise.all([deps.realPath(writeRoot), deps.realPath(normPath)])
    if (!realRoot || !realTarget || !isWithinRoot(realTarget, realRoot)) {
      return (
        'Error: refusing to ' + action + ' outside write_root (' + writeRoot + '; cwd=' + cwd + ') after resolving symlinks: ' +
        normPath + '. Relative paths resolve from cwd, not write_root.'
      )
    }
  }
  return undefined
}

async function checkReadOutsideRoot(
  normPath: string,
  writeRoot: string | undefined,
  deps: Deps,
): Promise<{ outside: boolean; realTarget?: string }> {
  const realTarget = deps.realPath ? await deps.realPath(normPath) : normPath
  if (!writeRoot) return { outside: false, realTarget }
  if (!isWithinRoot(normPath, writeRoot)) return { outside: true, realTarget }
  if (deps.realPath) {
    const realRoot = await deps.realPath(writeRoot)
    if (!realRoot || !realTarget || !isWithinRoot(realTarget, realRoot)) return { outside: true, realTarget }
  }
  return { outside: false, realTarget }
}

export interface SnapshotEntry {
  size: number
  mtimeMs: number
  gitStatus?: SnapshotFileEntry['gitStatus']
}

export interface WriteRootSnapshot {
  complete: boolean
  files: Map<string, SnapshotEntry>
  capExceeded?: boolean
  isGitStatus?: boolean
}

function globToRegex(pattern: string): RegExp {
  let re = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  return new RegExp(re + '$')
}

function buildSnapshotIgnoreMatcher(patterns: readonly string[]): (relPath: string, name: string) => boolean {
  const exactNames = new Set<string>()
  const exactRel = new Set<string>()
  const prefixRel: string[] = []
  const globRel: RegExp[] = []
  const globName: RegExp[] = []
  for (const raw of patterns) {
    let p = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '')
    if (!p) continue
    if (p.endsWith('/**')) {
      const base = p.slice(0, -3).replace(/\/+$/, '')
      if (base) {
        if (!base.includes('/') && !base.includes('*') && !base.includes('?')) exactNames.add(base)
        else prefixRel.push(base)
      }
      continue
    }
    if (p.includes('*') || p.includes('?')) {
      if (p.includes('/')) globRel.push(globToRegex(p))
      else globName.push(globToRegex(p))
      continue
    }
    if (!p.includes('/')) exactNames.add(p)
    else exactRel.add(p)
  }
  return (relPath: string, name: string) => {
    if (exactNames.has(name)) return true
    if (exactRel.has(relPath)) return true
    for (const pre of prefixRel) {
      if (relPath === pre || relPath.startsWith(pre + '/')) return true
    }
    for (const re of globName) if (re.test(name)) return true
    for (const re of globRel) if (re.test(relPath)) return true
    return false
  }
}

export async function snapshotWriteRoot(
  root: string,
  deps: Deps,
  maxEntries: number = deps.snapshotMaxEntries ?? DEFAULT_SNAPSHOT_MAX_ENTRIES,
  extraIgnore?: readonly string[],
  ctx?: ToolRunContext,
): Promise<WriteRootSnapshot> {
  const files = new Map<string, SnapshotEntry>()
  if (ctx?.snapshotCapExceeded) {
    return { complete: false, files, capExceeded: true }
  }
  if (!deps.listDir || !deps.statFile || maxEntries <= 0) {
    return { complete: false, files }
  }
  const normRoot = normalizePosix(root)
  let realRoot: string
  try {
    const rootStat = await deps.statFile(normRoot, { resolve: true })
    if (isRefusedStatSentinel(rootStat) || rootStat.kind !== 'dir') return { complete: false, files }
    realRoot = rootStat.realPath ? normalizePosix(rootStat.realPath) : normRoot
  } catch (err) {
    if (/ENOENT|not found|no such file/i.test(message(err))) return { complete: true, files }
    return { complete: false, files }
  }

  const ignorePatterns = [
    ...DEFAULT_SNAPSHOT_IGNORES,
    ...(deps.snapshotIgnore ?? []),
    ...(extraIgnore ?? []),
  ]
  const isIgnored = buildSnapshotIgnoreMatcher(ignorePatterns)
  const visitedDirs = new Set<string>([realRoot])
  const queue: { dir: string; rel: string }[] = [{ dir: normRoot, rel: '' }]
  let seenEntries = 0
  let complete = true

  while (queue.length > 0) {
    const { dir, rel } = queue.shift()!
    let entries: FsDirEntry[]
    try {
      entries = await deps.listDir(dir)
    } catch {
      return { complete: false, files }
    }
    for (const ent of entries) {
      if (ent.name === '.' || ent.name === '..') continue
      const relPath = rel ? rel + '/' + ent.name : ent.name
      if (isIgnored(relPath, ent.name)) continue
      seenEntries++
      if (seenEntries > maxEntries) {
        if (ctx) ctx.snapshotCapExceeded = true
        return { complete: false, files, capExceeded: true }
      }
      const childPath = dir === '/' ? '/' + ent.name : dir + '/' + ent.name
      if (ent.kind === 'dir') {
        if (ent.isLink) continue
        try {
          const st = await deps.statFile(childPath, { resolve: true })
          if (isRefusedStatSentinel(st)) {
            complete = false
            continue
          }
          if (st.kind !== 'dir') continue
          const realChild = st.realPath ? normalizePosix(st.realPath) : childPath
          if (!isWithinRoot(realChild, realRoot)) continue
          if (visitedDirs.has(realChild)) continue
          visitedDirs.add(realChild)
          queue.push({ dir: childPath, rel: relPath })
        } catch {
          return { complete: false, files }
        }
      } else if (ent.kind === 'file') {
        if (ent.isLink) continue
        let size = ent.size
        let mtimeMs = ent.mtimeMs
        if (mtimeMs === 0 && size === 0) {
          try {
            const st = await deps.statFile(childPath)
            if (isRefusedStatSentinel(st)) {
              complete = false
              continue
            }
            size = st.size
            mtimeMs = st.mtimeMs
          } catch {
            return { complete: false, files }
          }
        }
        files.set(childPath, { size, mtimeMs })
      }
    }
  }
  return { complete, files }
}

export async function takeWriteRootSnapshot(
  root: string,
  deps: Deps,
  ctx?: ToolRunContext,
  forceFullWalk?: boolean,
): Promise<WriteRootSnapshot> {
  if (ctx?.snapshotCapExceeded) {
    return { complete: false, files: new Map(), capExceeded: true }
  }
  const normRoot = normalizePosix(root)
  if (!forceFullWalk && deps.gitStatusSnapshot) {
    try {
      const gitMap = await deps.gitStatusSnapshot(normRoot)
      if (gitMap !== null) {
        const ignorePatterns = [
          ...DEFAULT_SNAPSHOT_IGNORES,
          ...(deps.snapshotIgnore ?? []),
          ...(ctx?.snapshotIgnore ?? []),
        ]
        const isIgnored = buildSnapshotIgnoreMatcher(ignorePatterns)
        const files = new Map<string, SnapshotEntry>()
        const prefix = normRoot === '/' ? '/' : normRoot + '/'
        for (const [absPath, entry] of Object.entries(gitMap)) {
          const normPath = normalizePosix(absPath)
          const relPath = normPath.startsWith(prefix) ? normPath.slice(prefix.length) : normPath
          const parts = relPath.split('/').filter(Boolean)
          let ignored = false
          let partialRel = ''
          for (const seg of parts) {
            partialRel = partialRel ? partialRel + '/' + seg : seg
            if (isIgnored(partialRel, seg)) {
              ignored = true
              break
            }
          }
          if (ignored) continue
          files.set(normPath, {
            size: entry.size,
            mtimeMs: entry.mtimeMs,
            ...(entry.gitStatus ? { gitStatus: entry.gitStatus } : {}),
          })
        }
        return { complete: true, files, isGitStatus: true }
      }
    } catch {
      // Fall back to full directory snapshot if git status probe fails.
    }
  }
  return snapshotWriteRoot(normRoot, deps, undefined, ctx?.snapshotIgnore, ctx)
}

export function applyFileChange(
  filesChanged: Map<string, FileChange['change']>,
  path: string,
  change: FileChange['change'],
  filesCreated?: Set<string>,
  filesRead?: Set<string> | Map<string, FileReadState>,
  createdMtimes?: Map<string, number>,
): void {
  const existing = filesChanged.get(path)
  if (existing === undefined) {
    filesChanged.set(path, change)
  } else if (existing === 'created') {
    if (change === 'deleted') filesChanged.delete(path)
  } else if (existing === 'modified') {
    if (change === 'deleted') filesChanged.set(path, 'deleted')
  } else if (existing === 'deleted') {
    if (change === 'created' || change === 'modified') filesChanged.set(path, 'modified')
  }
  if (change === 'deleted') {
    filesCreated?.delete(path)
    createdMtimes?.delete(path)
    filesRead?.delete(path)
  }
}

const isDerivedBuildArtifactPath = (path: string): boolean =>
  /(?:^|\/)__pycache__(?:\/|$)/i.test(path) || /\.(?:pyc|pyo)$/i.test(path)

function wasKnownBeforeSnapshot(path: string, ctx: ToolRunContext): boolean {
  if (ctx.filesCreated?.has(path) || ctx.everReadPaths?.has(path)) return true
  if (!ctx.filesRead) return false
  return ctx.filesRead instanceof Set ? ctx.filesRead.has(path) : ctx.filesRead.has(path)
}

function invalidateFileReadOnSnapshotChange(path: string, postEntry: SnapshotEntry, preEntry: SnapshotEntry | undefined, ctx: ToolRunContext): void {
  const sizeChanged = preEntry === undefined || postEntry.size !== preEntry.size
  if (ctx.filesRead instanceof Map) {
    const prevRead = ctx.filesRead.get(path)
    if (prevRead && (sizeChanged || (prevRead.mtimeMs !== undefined && prevRead.mtimeMs !== postEntry.mtimeMs))) {
      ctx.filesRead.delete(path)
      ctx.historyDirty = true
    }
  }
  if (ctx.createdMtimes) {
    const prevCreatedMtime = ctx.createdMtimes.get(path)
    if (prevCreatedMtime !== undefined && (sizeChanged || prevCreatedMtime !== postEntry.mtimeMs)) {
      ctx.createdMtimes.delete(path)
    }
  }
}

export function recordSnapshotDiff(
  pre: WriteRootSnapshot,
  post: WriteRootSnapshot,
  ctx?: ToolRunContext,
): void {
  if (ctx) ctx.snapshotTaken = true
  if (!pre.complete || !post.complete) {
    if (ctx) ctx.filesChangedComplete = false
  }
  if (!ctx?.filesChanged) return

  if (pre.isGitStatus || post.isGitStatus) {
    if (!pre.isGitStatus || !post.isGitStatus) {
      ctx.filesChangedComplete = false
      return
    }
    if (pre.complete) {
      for (const [path, postEntry] of post.files) {
        const preEntry = pre.files.get(path)
        if (postEntry.gitStatus === 'deleted') {
          if (!preEntry || preEntry.gitStatus !== 'deleted') {
            applyFileChange(ctx.filesChanged, path, 'deleted', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
            ctx.historyDirty = true
            if (ctx.filesChangedMeta) {
              if (ctx.filesChanged.has(path)) ctx.filesChangedMeta.set(path, { source: 'snapshot' })
              else ctx.filesChangedMeta.delete(path)
            }
          }
          continue
        }
        if (!preEntry) {
          const prevChange = ctx.filesChanged.get(path)
          const wasTracked = wasKnownBeforeSnapshot(path, ctx)
          const prevMeta = ctx.filesChangedMeta?.get(path)
          const changeKind: FileChange['change'] =
            postEntry.gitStatus === 'untracked' || postEntry.gitStatus === 'added' ? 'created' : 'modified'
          applyFileChange(ctx.filesChanged, path, changeKind, ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
          ctx.historyDirty = true
          const nowChange = ctx.filesChanged.get(path)
          if (ctx.filesChangedMeta && nowChange) {
            if (nowChange === 'created') {
              ctx.filesChangedMeta.set(path, { source: prevMeta?.source ?? 'snapshot' })
            } else if (changeKind === 'modified' || prevChange === 'deleted') {
              const unread = !isDerivedBuildArtifactPath(path) && (!wasTracked || Boolean(prevMeta?.unread_overwrite))
              ctx.filesChangedMeta.set(path, { source: 'snapshot', ...(unread ? { unread_overwrite: true } : {}) })
            } else {
              ctx.filesChangedMeta.set(path, { source: 'snapshot' })
            }
          }
          if (changeKind === 'modified') invalidateFileReadOnSnapshotChange(path, postEntry, undefined, ctx)
        } else if (preEntry.gitStatus === 'deleted' || postEntry.mtimeMs !== preEntry.mtimeMs || postEntry.size !== preEntry.size) {
          const wasTracked = wasKnownBeforeSnapshot(path, ctx)
          const prevMeta = ctx.filesChangedMeta?.get(path)
          applyFileChange(ctx.filesChanged, path, 'modified', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
          ctx.historyDirty = true
          const nowChange = ctx.filesChanged.get(path)
          if (ctx.filesChangedMeta && nowChange) {
            if (nowChange === 'created') {
              ctx.filesChangedMeta.set(path, { source: prevMeta?.source ?? 'snapshot' })
            } else {
              const unread = !isDerivedBuildArtifactPath(path) && (!wasTracked || Boolean(prevMeta?.unread_overwrite))
              ctx.filesChangedMeta.set(path, { source: 'snapshot', ...(unread ? { unread_overwrite: true } : {}) })
            }
          }
          invalidateFileReadOnSnapshotChange(path, postEntry, preEntry, ctx)
        }
      }
      for (const [path, preEntry] of pre.files) {
        if (!post.files.has(path) && preEntry.gitStatus === 'untracked') {
          applyFileChange(ctx.filesChanged, path, 'deleted', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
          ctx.historyDirty = true
          if (ctx.filesChangedMeta) {
            if (ctx.filesChanged.has(path)) ctx.filesChangedMeta.set(path, { source: 'snapshot' })
            else ctx.filesChangedMeta.delete(path)
          }
        }
      }
    }
    return
  }

  if (pre.complete) {
    for (const [path, postEntry] of post.files) {
      const preEntry = pre.files.get(path)
      if (!preEntry) {
        const prevChange = ctx.filesChanged.get(path)
        const wasTracked = wasKnownBeforeSnapshot(path, ctx)
        applyFileChange(ctx.filesChanged, path, 'created', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
        ctx.historyDirty = true
        const nowChange = ctx.filesChanged.get(path)
        if (ctx.filesChangedMeta && nowChange) {
          if (nowChange === 'modified' && prevChange === 'deleted') {
            const prevMeta = ctx.filesChangedMeta.get(path)
            const unread = !isDerivedBuildArtifactPath(path) && (!wasTracked || Boolean(prevMeta?.unread_overwrite))
            ctx.filesChangedMeta.set(path, { source: 'snapshot', ...(unread ? { unread_overwrite: true } : {}) })
          } else {
            ctx.filesChangedMeta.set(path, { source: 'snapshot' })
          }
        }
      } else if (postEntry.mtimeMs !== preEntry.mtimeMs || postEntry.size !== preEntry.size) {
        const wasTracked = wasKnownBeforeSnapshot(path, ctx)
        const prevMeta = ctx.filesChangedMeta?.get(path)
        applyFileChange(ctx.filesChanged, path, 'modified', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
        ctx.historyDirty = true
        const nowChange = ctx.filesChanged.get(path)
        if (ctx.filesChangedMeta && nowChange) {
          if (nowChange === 'created') {
            ctx.filesChangedMeta.set(path, { source: prevMeta?.source ?? 'snapshot' })
          } else {
            const unread = !isDerivedBuildArtifactPath(path) && (!wasTracked || Boolean(prevMeta?.unread_overwrite))
            ctx.filesChangedMeta.set(path, { source: 'snapshot', ...(unread ? { unread_overwrite: true } : {}) })
          }
        }
        invalidateFileReadOnSnapshotChange(path, postEntry, preEntry, ctx)
      }
    }
  }
  if (pre.complete && post.complete) {
    for (const path of pre.files.keys()) {
      if (!post.files.has(path)) {
        applyFileChange(ctx.filesChanged, path, 'deleted', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
        ctx.historyDirty = true
        if (ctx.filesChangedMeta) {
          if (ctx.filesChanged.has(path)) ctx.filesChangedMeta.set(path, { source: 'snapshot' })
          else ctx.filesChangedMeta.delete(path)
        }
      }
    }
  }
}

function getReadEntry(
  filesRead: Set<string> | Map<string, FileReadState> | undefined,
  normPath: string,
  realTarget?: string,
): FileReadState | undefined {
  if (!filesRead) return undefined
  if (filesRead instanceof Set) {
    if (filesRead.has(normPath) || (realTarget !== undefined && filesRead.has(realTarget))) {
      return { full: true }
    }
    return undefined
  }
  return filesRead.get(normPath) ?? (realTarget !== undefined ? filesRead.get(realTarget) : undefined)
}

function setReadEntry(
  filesRead: Set<string> | Map<string, FileReadState> | undefined,
  normPath: string,
  realTarget: string | undefined,
  entry: FileReadState,
): void {
  if (!filesRead) return
  if (filesRead instanceof Set) {
    filesRead.add(normPath)
    if (realTarget !== undefined) filesRead.add(realTarget)
    return
  }
  const prev = filesRead.get(normPath) ?? (realTarget !== undefined ? filesRead.get(realTarget) : undefined)
  const keepFull = Boolean(prev?.full && (entry.mtimeMs === undefined || prev.mtimeMs === undefined || prev.mtimeMs === entry.mtimeMs))
  const merged: FileReadState = {
    full: entry.full || keepFull,
    ...(entry.mtimeMs !== undefined
      ? { mtimeMs: entry.mtimeMs }
      : prev?.mtimeMs !== undefined
        ? { mtimeMs: prev.mtimeMs }
        : {}),
  }
  filesRead.set(normPath, merged)
  if (realTarget !== undefined) filesRead.set(realTarget, merged)
}

function recordRead(
  normPath: string,
  realTarget: string | undefined,
  full: boolean,
  mtimeMs: number | undefined,
  ctx?: ToolRunContext,
): void {
  setReadEntry(ctx?.filesRead, normPath, realTarget, { full, ...(mtimeMs !== undefined ? { mtimeMs } : {}) })
  if (ctx) {
    ctx.everReadPaths?.add(normPath)
    if (realTarget !== undefined) ctx.everReadPaths?.add(realTarget)
    ctx.historyDirty = true
  }
}

async function refreshTrackedMtime(
  normPath: string,
  deps: Deps,
  action: 'edit' | 'write',
  ctx?: ToolRunContext,
): Promise<void> {
  if (!deps.statFile) return
  let mtimeMs: number | undefined
  let realTarget: string | undefined
  try {
    const st = await deps.statFile(normPath, { resolve: true })
    mtimeMs = st.mtimeMs
    realTarget = st.realPath ?? normPath
  } catch {
    return
  }
  if (ctx?.filesCreated?.has(normPath) || (realTarget && ctx?.filesCreated?.has(realTarget))) {
    ctx.createdMtimes?.set(normPath, mtimeMs)
    if (realTarget) ctx.createdMtimes?.set(realTarget, mtimeMs)
  }
  if (ctx?.filesRead instanceof Map) {
    const existing = getReadEntry(ctx.filesRead, normPath, realTarget)
    if (existing) {
      const updated: FileReadState = { full: action === 'write' ? true : existing.full, mtimeMs }
      ctx.filesRead.set(normPath, updated)
      if (realTarget) ctx.filesRead.set(realTarget, updated)
    }
  }
}

function recordChange(normPath: string, existedBefore: boolean, ctx?: ToolRunContext): void {
  if (!existedBefore) {
    ctx?.filesCreated?.add(normPath)
    ctx?.everReadPaths?.add(normPath)
  }
  if (ctx) ctx.historyDirty = true
  if (!ctx?.filesChanged) return
  applyFileChange(ctx.filesChanged, normPath, existedBefore ? 'modified' : 'created')
  if (ctx.filesChangedMeta && ctx.filesChanged.has(normPath)) {
    const prevMeta = ctx.filesChangedMeta.get(normPath)
    ctx.filesChangedMeta.set(normPath, {
      source: 'tool',
      ...(prevMeta?.unread_overwrite ? { unread_overwrite: true } : {}),
    })
  }
}

async function invokeHostTool(
  name: string,
  input: Record<string, unknown>,
  deps: Deps,
  opts?: { outsideWriteRoot?: boolean; conversationId?: string; checkCommand?: string; cwd?: string },
): Promise<{ text: string; ok: boolean; denied?: boolean }> {
  if (deps.execHostTool) return await deps.execHostTool(name, input, opts)
  const text = await deps.callHostTool!(name, input)
  return { text, ok: !text.startsWith('Error:') && !text.startsWith('error:') }
}

async function checkWritableTarget(
  normPath: string,
  cwd: string,
  deps: Deps,
  action: 'edit' | 'write',
  ctx?: ToolRunContext,
): Promise<{ error: string } | { existed: boolean }> {
  if (ctx?.writeRoot) {
    const err = await checkWriteContainment(normPath, ctx.writeRoot, cwd, deps, action)
    if (err) return { error: err }
  }
  const existed = (ctx?.filesRead || ctx?.filesChanged || ctx?.filesCreated) ? await checkFileExists(normPath, deps) : false
  if (ctx?.filesRead) {
    const realTarget = deps.realPath ? await deps.realPath(normPath) : normPath
    const isCreated = Boolean(ctx.filesCreated?.has(normPath) || (realTarget !== undefined && ctx.filesCreated?.has(realTarget)))
    const readEntry = getReadEntry(ctx.filesRead, normPath, realTarget)
    if (existed) {
      if (!isCreated && !readEntry) {
        return {
          error: 'Error: refusing to modify existing unread file ' + normPath + '. Read it first before editing or overwriting; never invent file contents.',
        }
      }
      if (action === 'write' && !isCreated && !readEntry?.full) {
        return {
          error: 'Error: refusing to overwrite existing file ' + normPath + ' after a partial or truncated Read. Read the full file without offset/limit first, or use Edit.',
        }
      }
      const recordedMtime = readEntry?.mtimeMs ?? ctx.createdMtimes?.get(normPath) ?? (realTarget !== undefined ? ctx.createdMtimes?.get(realTarget) : undefined)
      if (deps.statFile && recordedMtime !== undefined) {
        try {
          const st = await deps.statFile(normPath, { resolve: true })
          if (st.mtimeMs !== recordedMtime) {
            return {
              error: 'Error: refusing to ' + action + ' ' + normPath + ' because it changed on disk since last read (stale read). Read it again first.',
            }
          }
        } catch {
          // If stat fails on an existing file, let host tool handle or avoid passing stale check silently
        }
      }
    }
  }
  return { existed }
}

function isConvSpillPath(filePath: string, cwd: string, deps: Deps, convId?: string): { spillDir: string; inside: boolean } {
  if (!deps.dataDir || !convId || !ID_PATTERN.test(convId)) return { spillDir: '', inside: false }
  const spillDir = resolvePath(cwd, deps.dataDir + '/outputs/' + convId)
  return { spillDir, inside: isWithinRoot(filePath, spillDir) && filePath !== spillDir }
}

const HOST_TRUNCATED_RE = /\[.*truncat|exceeds?\s+max|lines?\s+omitted|showing\s+lines|token\s+limit/i
const NUMBERED_LINE_RE = /^\s*\d+[→\t]/
const SPILL_READ_MAX_LINES = 400
const SPILL_READ_MAX_CHARS = 25_000

function countFileLines(text: string): number {
  if (text === '') return 0
  const body = text.endsWith('\n') ? text.slice(0, text.endsWith('\r\n') ? -2 : -1) : text
  return body === '' ? 1 : body.split('\n').length
}

function splitOutputLines(text: string): string[] {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, text.endsWith('\r\n') ? -2 : -1) : text
  return body === '' ? [''] : body.split(/\r?\n/)
}

async function readSpillInPlugin(
  filePath: string,
  spillDir: string,
  resolved: Record<string, unknown>,
  deps: Deps,
): Promise<ToolRunDetailedResult> {
  if (deps.realPath) {
    const [realSpillDir, realTarget] = await Promise.all([deps.realPath(spillDir), deps.realPath(filePath)])
    if (!realSpillDir || !realTarget || !isWithinRoot(realTarget, realSpillDir)) {
      return {
        text: 'Error: refusing to read symlink escaping spill outputs directory: ' + filePath,
        executed: false,
        ok: false,
        toolName: 'Read',
      }
    }
  }
  try {
    const raw = await deps.readFile(filePath)
    if (raw === '') {
      return { text: `[spill file ${filePath} is empty (0 lines)]`, executed: true, ok: true, toolName: 'Read', readMeta: { filePath, isSpill: true } }
    }
    const lines = raw.split('\n')
    const totalLines = lines.length
    const startLine = typeof resolved.offset === 'number' && resolved.offset >= 1 ? Math.floor(resolved.offset) : 1
    const limit = typeof resolved.limit === 'number' && resolved.limit >= 1 ? Math.floor(resolved.limit) : undefined
    if (startLine > totalLines) {
      return {
        text: `[offset ${startLine} is past end of spill file ${filePath} (${totalLines} lines)]`,
        executed: true,
        ok: true,
        toolName: 'Read',
        readMeta: { filePath, sourceLines: totalLines, isSpill: true },
      }
    }
    const maxEnd = limit !== undefined
      ? Math.min(totalLines, startLine - 1 + limit)
      : Math.min(totalLines, startLine - 1 + SPILL_READ_MAX_LINES)
    const kept: string[] = []
    let usedChars = 0
    let charTruncated = false
    for (let idx = startLine - 1; idx < maxEnd; idx++) {
      const line = lines[idx]!
      const addLen = (kept.length > 0 ? 1 : 0) + line.length
      if (kept.length > 0 && usedChars + addLen > SPILL_READ_MAX_CHARS) {
        charTruncated = true
        break
      }
      if (kept.length === 0 && line.length > SPILL_READ_MAX_CHARS) {
        kept.push(line.slice(0, SPILL_READ_MAX_CHARS))
        charTruncated = true
        break
      }
      kept.push(line)
      usedChars += addLen
    }
    const endLine = startLine - 1 + kept.length
    const wasCapped = (limit === undefined && endLine < totalLines) || charTruncated
    const slice = kept.join('\n')
    const footer = wasCapped
      ? `\n[spill file truncated to fit (lines ${startLine}-${endLine} of ${totalLines}); pass offset/limit to read further lines]`
      : ''
    return {
      text: `[spill file ${filePath}: lines ${startLine}-${endLine} of ${totalLines}]\n${slice}${footer}`,
      executed: true,
      ok: true,
      toolName: 'Read',
      readMeta: { filePath, sourceLines: totalLines, isSpill: true },
    }
  } catch (e) {
    return {
      text: 'Error: cannot read spill file ' + filePath + ': ' + message(e),
      executed: true,
      ok: false,
      toolName: 'Read',
    }
  }
}

async function runHost(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  deps: Deps,
  mode: AgentMode,
  ctx?: ToolRunContext,
): Promise<ToolRunDetailedResult> {
  if (name === 'ask_caller') return { text: 'Error: ask_caller is handled by the agent loop, not by runTool', executed: false, ok: false, toolName: name }
  if (!HOST_TOOL_NAMES.has(name)) return { text: 'Error: unknown tool ' + name, executed: false, ok: false, toolName: name }
  const activeHostTools = ctx?.hostTools ?? deps.hostTools
  if (activeHostTools !== undefined && !activeHostTools.includes(name)) return { text: 'Error: tool ' + name + ' is not enabled', executed: false, ok: false, toolName: name }
  if (mode === 'read_only' && !READ_ONLY_HOST_TOOLS.has(name)) {
    return { text: 'Error: tool ' + name + ' is not allowed in read_only mode', executed: false, ok: false, toolName: name }
  }
  const need = (...fields: string[]) => fields.find(f => typeof args[f] !== 'string' || args[f] === '')
  switch (name) {
    case 'Read':
      if (need('file_path')) return { text: 'Error: Read needs a non-empty string file_path', executed: false, ok: false, toolName: name }
      break
    case 'Edit': {
      const missing = need('file_path', 'old_string')
      if (missing) return { text: 'Error: Edit needs a non-empty string ' + missing, executed: false, ok: false, toolName: name }
      if (typeof args.new_string !== 'string') return { text: 'Error: Edit needs a string new_string', executed: false, ok: false, toolName: name }
      break
    }
    case 'Write':
      if (need('file_path')) return { text: 'Error: Write needs a non-empty string file_path', executed: false, ok: false, toolName: name }
      if (typeof args.content !== 'string') return { text: 'Error: Write needs a string content', executed: false, ok: false, toolName: name }
      break
    case 'Grep':
    case 'Glob':
      if (need('pattern')) return { text: 'Error: ' + name + ' needs a non-empty string pattern', executed: false, ok: false, toolName: name }
      break
    case 'Bash':
      if (need('command')) return { text: 'Error: Bash needs a non-empty string command', executed: false, ok: false, toolName: name }
      if (args.timeout !== undefined && (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0)) {
        return { text: 'Error: timeout must be a positive number of milliseconds', executed: false, ok: false, toolName: name }
      }
      break
  }

  const picked = pickHostToolArgs(name, args)
  if ('error' in picked) return { text: picked.error, executed: false, ok: false, toolName: name }
  const resolved = picked.args

  if (typeof resolved.file_path === 'string') {
    resolved.file_path = resolvePath(cwd, resolved.file_path)
  }
  let searchOutsideWriteRoot = false
  if (name === 'Grep' || name === 'Glob') {
    if (resolved.path === '') delete resolved.path
    else if (typeof resolved.path === 'string') resolved.path = resolvePath(cwd, resolved.path)
    if (resolved.path === undefined && normDir(cwd) !== normDir(deps.sessionCwd)) {
      resolved.path = normDir(cwd)
    }
    const searchTarget = typeof resolved.path === 'string' ? resolved.path : normDir(cwd)
    searchOutsideWriteRoot = (await checkReadOutsideRoot(searchTarget, ctx?.writeRoot, deps)).outside
  }
  let checkCommand: string | undefined
  if (name === 'Bash') {
    if (typeof resolved.timeout === 'number') {
      resolved.timeout = Math.min(resolved.timeout, SHELL_MAX_TIMEOUT_S * 1000)
    }
    const wrapped = wrapBashCommand(resolved.command as string, cwd, deps.sessionCwd)
    resolved.command = wrapped.command
    checkCommand = wrapped.checkCommand
  }

  if (name === 'Read') {
    const filePath = resolved.file_path as string
    const spillCheck = isConvSpillPath(filePath, cwd, deps, ctx?.conversationId)
    if (spillCheck.inside) {
      return await readSpillInPlugin(filePath, spillCheck.spillDir, resolved, deps)
    }
    const { outside, realTarget } = await checkReadOutsideRoot(filePath, ctx?.writeRoot, deps)
    const r = await invokeHostTool(name, resolved, deps, { outsideWriteRoot: outside, conversationId: ctx?.conversationId, cwd })
    if (!r.ok) return { text: r.text, executed: !r.denied, ok: false, toolName: name }

    const requestedPartial = resolved.offset !== undefined || resolved.limit !== undefined || resolved.pages !== undefined
    let mtimeMs: number | undefined
    let sourceSize: number | undefined
    let sourceLines: number | undefined
    let fullSource: string | undefined
    if (deps.statFile) {
      try {
        const st = await deps.statFile(filePath, { resolve: true })
        mtimeMs = st.mtimeMs
        sourceSize = st.size
      } catch { /* ignore */ }
    }
    if (!outside && (sourceSize === undefined || sourceSize <= 2_000_000)) {
      try {
        fullSource = await deps.readFile(filePath)
        sourceLines = countFileLines(fullSource)
      } catch { /* ignore */ }
    }
    const rawLines = splitOutputLines(r.text)
    const numberedLines = rawLines.filter(l => NUMBERED_LINE_RE.test(l))
    const nonNumberedLines = rawLines.filter(l => !NUMBERED_LINE_RE.test(l))
    const usesNumbered = numberedLines.length > 0
    const returnedContentLines = usesNumbered ? numberedLines.length : rawLines.length
    const exactUnnumberedFullMatch = !usesNumbered && fullSource !== undefined && r.text === fullSource
    const nonNumberedMatchesNotice = !exactUnnumberedFullMatch && nonNumberedLines.some(l => HOST_TRUNCATED_RE.test(l))

    let hostTruncated = false
    if (requestedPartial) {
      hostTruncated = nonNumberedMatchesNotice
    } else if (sourceLines !== undefined && returnedContentLines > 0) {
      hostTruncated = (returnedContentLines < sourceLines) || nonNumberedMatchesNotice
      if (!hostTruncated && usesNumbered && sourceSize !== undefined && sourceSize > 30_000 && returnedContentLines === sourceLines) {
        const strippedContent = numberedLines.map(l => l.replace(NUMBERED_LINE_RE, '')).join('\n')
        const contentBytes = utf8ByteLength(strippedContent)
        const crCount = fullSource !== undefined ? (fullSource.match(/\r\n/g)?.length ?? 0) : 0
        if (sourceSize - crCount - contentBytes > 4096) {
          hostTruncated = true
        }
      }
    } else {
      const rBytes = utf8ByteLength(r.text)
      hostTruncated = nonNumberedMatchesNotice
        || (sourceSize !== undefined && sourceSize > 30_000 && rBytes < sourceSize * 0.8)
    }

    const pluginTruncated = r.text.length > MAX_TOOL_OUTPUT_CHARS
    const isFull = !requestedPartial && !hostTruncated && !pluginTruncated

    recordRead(filePath, realTarget, isFull, mtimeMs, ctx)

    let outText = r.text
    if (hostTruncated && !pluginTruncated) {
      const hasGrep = activeHostTools === undefined || activeHostTools.includes('Grep')
      const grepHint = hasGrep ? ' or search with Grep' : ''
      const sizeInfo = sourceLines !== undefined
        ? ` (${sourceLines} lines total)`
        : sourceSize !== undefined
          ? ` (${sourceSize} bytes total)`
          : ''
      outText += `\n[Read output truncated by host: returned ${r.text.length} chars of ${filePath}${sizeInfo}; the full source file was NOT read — use Read with offset/limit on ${filePath}${grepHint}]`
    }

    return {
      text: outText,
      executed: true,
      ok: true,
      toolName: name,
      readMeta: {
        filePath,
        ...(sourceLines !== undefined ? { sourceLines } : {}),
        ...(sourceSize !== undefined ? { sourceSize } : {}),
        ...(hostTruncated ? { hostTruncated: true } : {}),
      },
    }
  }

  if (name === 'Edit') {
    const filePath = resolved.file_path as string
    const checked = await checkWritableTarget(filePath, cwd, deps, 'edit', ctx)
    if ('error' in checked) return { text: checked.error, executed: false, ok: false, toolName: name }
    const r = await invokeHostTool(name, resolved, deps, { conversationId: ctx?.conversationId, cwd })
    if (r.ok) {
      recordChange(filePath, true, ctx)
      await refreshTrackedMtime(filePath, deps, 'edit', ctx)
    }
    return { text: r.text, executed: !r.denied, ok: r.ok, toolName: name }
  }

  if (name === 'Write') {
    const filePath = resolved.file_path as string
    const checked = await checkWritableTarget(filePath, cwd, deps, 'write', ctx)
    if ('error' in checked) return { text: checked.error, executed: false, ok: false, toolName: name }
    const r = await invokeHostTool(name, resolved, deps, { conversationId: ctx?.conversationId, cwd })
    if (r.ok) {
      const createdEarlier = Boolean(ctx?.filesCreated?.has(filePath))
      recordChange(filePath, checked.existed && !createdEarlier, ctx)
      await refreshTrackedMtime(filePath, deps, 'write', ctx)
    }
    return { text: r.text, executed: !r.denied, ok: r.ok, toolName: name }
  }

  if (name === 'Bash') {
    const root = ctx?.writeRoot ?? cwd
    const pre = await takeWriteRootSnapshot(root, deps, ctx)
    const r = await invokeHostTool(name, resolved, deps, {
      conversationId: ctx?.conversationId,
      ...(checkCommand !== undefined ? { checkCommand } : {}),
      cwd,
    })
    if (!r.denied) {
      const post = await takeWriteRootSnapshot(root, deps, ctx, !pre.isGitStatus)
      recordSnapshotDiff(pre, post, ctx)
      const rawBashCmd = checkCommand ?? String(resolved.command ?? '')
      if (commandMayWriteOutsideWriteRoot(rawBashCmd, cwd, root) && ctx) {
        ctx.possibleOutsideWrite = true
        ctx.outsideWriteCommands ??= []
        ctx.outsideWriteCommands.push(rawBashCmd)
      }
    }
    return { text: r.text, executed: !r.denied, ok: r.ok, toolName: name }
  }

  const r = await invokeHostTool(name, resolved, deps, {
    ...(searchOutsideWriteRoot ? { outsideWriteRoot: true } : {}),
    conversationId: ctx?.conversationId,
    cwd,
  })
  return { text: r.text, executed: !r.denied, ok: r.ok, toolName: name }
}

async function runDetailed(
  call: ToolCall,
  cwd: string,
  deps: Deps,
  mode: AgentMode,
  ctx?: ToolRunContext,
): Promise<ToolRunDetailedResult> {
  const name = call.function.name
  let args: Record<string, unknown>
  try {
    args = JSON.parse(call.function.arguments)
  } catch {
    return { text: 'Error: the arguments of ' + name + ' are not valid JSON', executed: false, ok: false, toolName: name }
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { text: 'Error: the arguments of ' + name + ' must be a JSON object', executed: false, ok: false, toolName: name }
  }
  if (deps.execHostTool || deps.callHostTool) return await runHost(name, args, cwd, deps, mode, ctx)

  if (mode === 'read_only' && !READ_ONLY_PORTABLE_TOOLS.has(name)) {
    return { text: 'Error: tool ' + name + ' is not allowed in read_only mode', executed: false, ok: false, toolName: name }
  }
  const need = (...fields: string[]) => fields.find(f => typeof args[f] !== 'string')
  const s = (f: string) => args[f] as string

  switch (name) {
    case 'read_file': {
      if (need('path')) return { text: 'Error: read_file needs a string path', executed: false, ok: false, toolName: name }
      const path = resolvePath(cwd, s('path'))
      try {
        const text = await deps.readFile(path)
        const realTarget = deps.realPath ? await deps.realPath(path) : path
        let mtimeMs: number | undefined
        if (deps.statFile) {
          try { mtimeMs = (await deps.statFile(path, { resolve: true })).mtimeMs } catch { /* ignore */ }
        }
        const sourceLines = countFileLines(text)
        const isFull = text.length <= MAX_TOOL_OUTPUT_CHARS
        recordRead(path, realTarget, isFull, mtimeMs, ctx)
        return { text, executed: true, ok: true, toolName: name, readMeta: { filePath: path, sourceLines } }
      } catch (e) {
        return { text: 'Error: cannot read ' + path + ': ' + message(e), executed: true, ok: false, toolName: name }
      }
    }
    case 'write_file': {
      const missing = need('path', 'content')
      if (missing) return { text: 'Error: write_file needs a string ' + missing, executed: false, ok: false, toolName: name }
      const path = resolvePath(cwd, s('path'))
      const checked = await checkWritableTarget(path, cwd, deps, 'write', ctx)
      if ('error' in checked) return { text: checked.error, executed: false, ok: false, toolName: name }
      try { await deps.writeFile(path, s('content')) } catch (e) { return { text: 'Error: cannot write ' + path + ': ' + message(e), executed: true, ok: false, toolName: name } }
      const createdEarlier = Boolean(ctx?.filesCreated?.has(path))
      recordChange(path, checked.existed && !createdEarlier, ctx)
      await refreshTrackedMtime(path, deps, 'write', ctx)
      return { text: 'Wrote ' + s('content').length + ' characters to ' + path, executed: true, ok: true, toolName: name }
    }
    case 'edit_file': {
      const missing = need('path', 'old_string', 'new_string')
      if (missing) return { text: 'Error: edit_file needs a string ' + missing, executed: false, ok: false, toolName: name }
      const old = s('old_string')
      if (!old) return { text: 'Error: old_string must not be empty', executed: false, ok: false, toolName: name }
      const path = resolvePath(cwd, s('path'))
      const checked = await checkWritableTarget(path, cwd, deps, 'edit', ctx)
      if ('error' in checked) return { text: checked.error, executed: false, ok: false, toolName: name }
      let text: string
      try { text = await deps.readFile(path) } catch (e) { return { text: 'Error: cannot read ' + path + ': ' + message(e), executed: true, ok: false, toolName: name } }
      const at = text.indexOf(old)
      if (at === -1) return { text: 'Error: old_string not found in ' + path, executed: true, ok: false, toolName: name }
      if (text.indexOf(old, at + 1) !== -1) return { text: 'Error: old_string occurs more than once in ' + path + '; give more context', executed: true, ok: false, toolName: name }
      try { await deps.writeFile(path, text.slice(0, at) + s('new_string') + text.slice(at + old.length)) } catch (e) { return { text: 'Error: cannot write ' + path + ': ' + message(e), executed: true, ok: false, toolName: name } }
      recordChange(path, true, ctx)
      await refreshTrackedMtime(path, deps, 'edit', ctx)
      return { text: 'Edited ' + path, executed: true, ok: true, toolName: name }
    }
    case 'shell': {
      if (need('command')) return { text: 'Error: shell needs a string command', executed: false, ok: false, toolName: name }
      let seconds = SHELL_DEFAULT_TIMEOUT_S
      if (args.timeout_s !== undefined) {
        const t = args.timeout_s
        if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return { text: 'Error: timeout_s must be a positive number of seconds', executed: false, ok: false, toolName: name }
        seconds = Math.min(t, SHELL_MAX_TIMEOUT_S)
      }
      const root = ctx?.writeRoot ?? cwd
      const cmd = s('command')
      const pre = await takeWriteRootSnapshot(root, deps, ctx)
      try {
        const r = await deps.exec(cmd, { cwd, timeoutMs: seconds * 1000 })
        const post = await takeWriteRootSnapshot(root, deps, ctx, !pre.isGitStatus)
        recordSnapshotDiff(pre, post, ctx)
        if (commandMayWriteOutsideWriteRoot(cmd, cwd, root) && ctx) {
          ctx.possibleOutsideWrite = true
          ctx.outsideWriteCommands ??= []
          ctx.outsideWriteCommands.push(cmd)
        }
        return { text: 'exit code: ' + r.exitCode + '\nstdout:\n' + r.stdout + '\nstderr:\n' + r.stderr, executed: true, ok: r.exitCode === 0, toolName: name }
      } catch (e) {
        const post = await takeWriteRootSnapshot(root, deps, ctx, !pre.isGitStatus)
        recordSnapshotDiff(pre, post, ctx)
        if (commandMayWriteOutsideWriteRoot(cmd, cwd, root) && ctx) {
          ctx.possibleOutsideWrite = true
          ctx.outsideWriteCommands ??= []
          ctx.outsideWriteCommands.push(cmd)
        }
        return { text: 'Error: the shell command failed: ' + message(e), executed: true, ok: false, toolName: name }
      }
    }
    case 'ask_caller':
      return { text: 'Error: ask_caller is handled by the agent loop, not by runTool', executed: false, ok: false, toolName: name }
    default:
      return { text: 'Error: unknown tool ' + name, executed: false, ok: false, toolName: name }
  }
}

export async function runToolDetailed(
  call: ToolCall,
  cwd: string,
  deps: Deps,
  mode: AgentMode = 'write',
  ctx?: ToolRunContext,
): Promise<ToolRunDetailedResult> {
  try {
    return await runDetailed(call, cwd, deps, mode, ctx)
  } catch (e) {
    return { text: 'Error: ' + message(e), executed: false, ok: false }
  }
}

// Runs one tool call (not ask_caller: the loop handles it) and returns the text for the role:tool message.
// Never throws: every failure is returned as text. The loop, not runTool, applies truncateToolOutput.
export async function runTool(
  call: ToolCall,
  cwd: string,
  deps: Deps,
  mode: AgentMode = 'write',
  ctx?: ToolRunContext,
): Promise<string> {
  const res = await runToolDetailed(call, cwd, deps, mode, ctx)
  return res.text
}
