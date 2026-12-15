import {
  DEFAULT_SNAPSHOT_IGNORES,
  DEFAULT_SNAPSHOT_MAX_ENTRIES,
  ID_PATTERN,
  MAX_TOOL_OUTPUT_CHARS,
  PORTABLE_GREP_MATCH_WINDOW_CHARS,
  PORTABLE_GREP_MAX_FILE_BYTES,
  PORTABLE_GREP_MAX_LINE_CHARS,
  PORTABLE_GREP_MAX_TOTAL_BYTES,
  PORTABLE_SEARCH_MAX_RESULTS,
  SHELL_DEFAULT_TIMEOUT_S,
  SHELL_MAX_TIMEOUT_S,
} from './contract'
import type { AgentMode, Deps, FileChange, FsDirEntry, FsStat, ToolCall, ToolSchema } from './contract'
import { guardToolRun } from './hooks'
import type { ToolGuard } from './hooks'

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

// Portable fallback tool schemas when no host tool runner is injected (read_file, grep, glob, write_file, edit_file, shell, ask_caller).
export const TOOL_SCHEMAS: ToolSchema[] = [
  schema('read_file', 'Read a text file and return its content; pass offset and limit to read a line range.', {
    path: str('File path, absolute or relative to the working directory'),
    offset: num('Line number to start reading from'),
    limit: num('Number of lines to read'),
  }, ['path']),
  schema('grep', 'Search file contents with a JavaScript regular expression, inside write_root. Each line is matched on its first 4096 characters; files over 1 MiB are skipped. Links are not followed; files and folders excluded from the write_root snapshot are skipped.', {
    pattern: str('JavaScript regular expression'),
    path: str('File or folder to search, absolute or relative to the working directory (default: write_root)'),
    glob: str('Only files whose path relative to the searched folder matches this glob pattern (* and ? within a name, **/ across folders)'),
    ignore_case: bool('Case-insensitive match (default false)'),
    output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count'], description: 'Output mode (default files_with_matches)' },
  }, ['pattern']),
  schema('glob', 'Find files whose path relative to the searched folder matches a glob pattern (* and ? within a name, **/ across folders), inside write_root.', {
    pattern: str('Glob pattern, for example **/*.ts'),
    path: str('Folder to search, absolute or relative to the working directory (default: write_root)'),
  }, ['pattern']),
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
  snapshotWarnings?: string[] // why files_changed may be incomplete (shown as result warnings)
  snapshotNotTracked?: Map<string, NotTrackedFolder> // folders not tracked for the rest of the call (absolute path)
  outsideLinks?: Map<string, string> // links whose target lies outside write_root, seen in any snapshot of the call: path -> target
  snapshotRealRoot?: string // write_root with every link resolved (from the last walk)
  deletedLinkPaths?: Set<string> // links reported deleted in this call (a re-created entry there gets no unread mark)
  captureBefore?: (path: string) => Promise<() => void> // report_path: reads the content after the write_root check; the returned commit keeps it once the write succeeded
  denyCommands?: readonly string[] // deny_commands of the serving endpoint: patterns refused for Bash and shell (core/deny.ts)
  guard?: ToolGuard // repo hooks and the file-changed notice (core/hooks.ts)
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
const READ_ONLY_PORTABLE_TOOLS = new Set(['read_file', 'grep', 'glob', 'ask_caller'])

export function portableSearchAvailable(deps: Deps): boolean {
  return Boolean(deps.listDir && deps.realPath && deps.statFile)
}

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
  const hasSearch = portableSearchAvailable(deps)
  return TOOL_SCHEMAS.filter(s => {
    const name = s.function.name
    if (name === 'ask_caller' && !allowQuestions) return false
    if ((name === 'grep' || name === 'glob') && !hasSearch) return false
    if (name === 'shell' && deps.shellRefusal) return false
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

export async function realPathOf(
  statFile: NonNullable<Deps['statFile']>,
  sessionCwd: string,
  targetPath: string,
): Promise<string | undefined> {
  const norm = resolvePath(sessionCwd, targetPath)
  const segments: string[] = []
  let cur = norm
  while (true) {
    try {
      const st = await statFile(cur, { resolve: true })
      if (!st.realPath) return undefined
      const base = st.realPath === '/' ? '' : st.realPath.replace(/\/+$/, '')
      return segments.length ? `${base}/${segments.join('/')}` : (st.realPath || '/')
    } catch (err) {
      const msg = message(err)
      if (!/ENOENT|not found|no such file/i.test(msg)) return undefined
      if (cur === '/') return undefined
      const slash = cur.lastIndexOf('/')
      const seg = cur.slice(slash + 1)
      if (!seg || seg === '.' || seg === '..') return undefined
      segments.unshift(seg)
      cur = slash <= 0 ? '/' : cur.slice(0, slash)
    }
  }
}

type ResolvedDenyRoot = { raw: string; norm: string; real?: string }

async function resolveDenyRoots(deps: Deps): Promise<ResolvedDenyRoot[]> {
  if (!deps.readDenyRoots?.length) return []
  const out: ResolvedDenyRoot[] = []
  for (const raw of deps.readDenyRoots) {
    if (!raw) continue
    const norm = normalizePosix(raw)
    let real: string | undefined
    if (deps.realPath) {
      try {
        real = await deps.realPath(norm)
      } catch {
        real = undefined
      }
    }
    out.push({ raw, norm, ...(real !== undefined ? { real: normalizePosix(real) } : {}) })
  }
  return out
}

function matchDenyRoot(
  roots: readonly ResolvedDenyRoot[],
  lexPath: string,
  realPath?: string,
): string | undefined {
  const normLex = normalizePosix(lexPath)
  const normReal = realPath !== undefined ? normalizePosix(realPath) : undefined
  for (const r of roots) {
    if (
      isWithinRoot(normLex, r.norm) ||
      (r.real !== undefined && isWithinRoot(normLex, r.real)) ||
      (normReal !== undefined && (isWithinRoot(normReal, r.norm) || (r.real !== undefined && isWithinRoot(normReal, r.real))))
    ) {
      return r.raw
    }
  }
  return undefined
}

export async function checkReadDeny(target: string, deps: Deps, roots?: readonly ResolvedDenyRoot[]): Promise<string | undefined> {
  const resolvedRoots = roots ?? (await resolveDenyRoots(deps))
  if (resolvedRoots.length === 0) return undefined
  let realTarget: string | undefined
  if (deps.realPath) {
    try {
      realTarget = await deps.realPath(target)
    } catch {
      realTarget = undefined
    }
  }
  const hit = matchDenyRoot(resolvedRoots, target, realTarget)
  return hit !== undefined ? `Error: refusing to read inside a protected folder (${hit})` : undefined
}

export function isRefusedStatSentinel(st: FsStat): boolean {
  return st.kind === 'other' && st.size === 0 && st.mtimeMs === 0 && st.isLink && !st.realPath
}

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

const HARMLESS_DEV_RE = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
// Commands whose every non-option argument is a write target.
// mv also removes its sources, so all its arguments count.
const PATH_WRITERS = new Set(['tee', 'rm', 'touch', 'mkdir', 'rmdir', 'chmod', 'chown', 'chgrp', 'truncate', 'shred', 'unlink', 'mktemp', 'mv'])
// Commands whose destination (last argument or -t DIR) is the write target; the sources are only read.
const DEST_WRITERS = new Set(['cp', 'ln', 'install', 'rsync'])
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh'])
const INTERPRETERS = new Set(['python', 'python2', 'python3', 'node', 'ruby', 'perl', 'deno', 'bun'])
const READONLY_GIT = new Set([
  'log', 'status', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'shortlog', 'describe',
  'cat-file', 'rev-list', 'for-each-ref', 'show-ref', 'name-rev', 'merge-base', 'var', 'count-objects',
  'check-ignore', 'check-attr', 'whatchanged', 'version', 'help', 'annotate', 'diff-tree', 'diff-files', 'diff-index',
])
// Producers whose output names paths we can see in the pipeline itself (for xargs).
const KNOWN_LISTERS = new Set(['ls', 'find', 'echo', 'printf', 'git', 'grep', 'rg', 'fd'])
const SHELL_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done'])

type ShellToken = { t: 'w'; v: string } | { t: 'op'; v: string } | { t: 'r'; op: string; target: string; body?: string }

// Commands that compress or decompress their file arguments in place (unless writing to stdout).
const INPLACE_CODECS = new Set(['gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz', 'lzma', 'unlzma', 'zstd', 'unzstd', 'compress', 'uncompress'])
// Above this length the line is not analysed: it is flagged unchecked (the analysis must stay cheap).
export const MAX_OUTSIDE_WRITE_ANALYSIS_CHARS = 20000

// Copy a balanced $( ... ), <( ... ), >( ... ), dollar-brace or backtick span starting at i; returns the end index (inclusive).
function scanSubst(s: string, i: number): number {
  if (s[i] === '\x60') {
    let j = i + 1
    while (j < s.length && s[j] !== '\x60') j += s[j] === '\\' ? 2 : 1
    return Math.min(j, s.length - 1)
  }
  const close = s[i + 1] === '(' ? ')' : '}'
  const open = s[i + 1]!
  let depth = 0
  let inS = false
  let inD = false
  for (let j = i + 1; j < s.length; j++) {
    const ch = s[j]!
    if (ch === '\\' && !inS) { j++; continue }
    if (ch === "'" && !inD) inS = !inS
    else if (ch === '"' && !inS) inD = !inD
    else if (!inS && !inD) {
      if (ch === open) depth++
      else if (ch === close && --depth === 0) return j
    }
  }
  return s.length - 1
}

// Quote-aware lexer: words, control operators and redirects (with their target word). A here-document
// body is taken out of the command stream and attached to its << redirect.
function lexShell(s: string): ShellToken[] {
  const toks: ShellToken[] = []
  let cur = ''
  let hasWord = false
  let inSingle = false
  let inDouble = false
  let pendingRedir: string | undefined
  const heredocs: { tok: Extract<ShellToken, { t: 'r' }>; strip: boolean }[] = []
  const endWord = () => {
    if (!hasWord) return
    if (pendingRedir !== undefined) {
      const tok: Extract<ShellToken, { t: 'r' }> = { t: 'r', op: pendingRedir, target: cur }
      toks.push(tok)
      if (isHeredocOp(pendingRedir)) heredocs.push({ tok, strip: pendingRedir.endsWith('-') })
      pendingRedir = undefined
    } else {
      toks.push({ t: 'w', v: cur })
    }
    cur = ''
    hasWord = false
  }
  const pushOp = (op: string) => {
    endWord()
    if (pendingRedir !== undefined) {
      toks.push({ t: 'r', op: pendingRedir, target: '' })
      pendingRedir = undefined
    }
    toks.push({ t: 'op', v: op })
  }
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (inSingle) {
      cur += ch
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '\\') {
      if (s[i + 1] === '\n') { i++; continue } // line continuation
      cur += ch + (s[i + 1] ?? '')
      hasWord = true
      i++
      continue
    }
    if (ch === '\x60' || (ch === '$' && (s[i + 1] === '(' || s[i + 1] === '{'))
      || (!inDouble && !hasWord && (ch === '<' || ch === '>') && s[i + 1] === '(')) {
      const end = scanSubst(s, i)
      cur += s.slice(i, end + 1)
      hasWord = true
      i = end
      continue
    }
    if (inDouble) {
      cur += ch
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'" || ch === '"') {
      if (ch === "'") inSingle = true
      else inDouble = true
      cur += ch
      hasWord = true
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord()
      continue
    }
    if (ch === '>' || ch === '<' || (ch === '&' && s[i + 1] === '>')) {
      let op = ''
      if (/^\d+$/.test(cur) && hasWord && pendingRedir === undefined) {
        op = cur
        cur = ''
        hasWord = false
      } else {
        endWord()
      }
      if (ch === '&') { op += '&>'; i++ } else op += ch
      if (ch === '<' && s.slice(i + 1, i + 3) === '<<') { op += '<<'; i += 2 } else if (ch === '<' && s[i + 1] === '<') {
        op += '<'
        i++
        if (s[i + 1] === '-') { op += '-'; i++ }
      } else if (s[i + 1] === '>' || s[i + 1] === '|' || s[i + 1] === '&') {
        op += s[i + 1]
        i++
      }
      pendingRedir = op
      continue
    }
    if (ch === '\n' && (heredocs.length > 0 || (hasWord && pendingRedir !== undefined && isHeredocOp(pendingRedir)))) {
      pushOp('\n')
      // Here-document bodies follow this newline, one per pending << in order.
      let pos = i + 1
      while (heredocs.length > 0) {
        const h = heredocs.shift()!
        const delim = unquoteAll(h.tok.target)
        const lines: string[] = []
        let found = false
        while (pos <= s.length) {
          let nl = s.indexOf('\n', pos)
          if (nl < 0) nl = s.length
          const line = s.slice(pos, nl)
          pos = nl + 1
          if ((h.strip ? line.replace(/^\t+/, '') : line) === delim) { found = true; break }
          lines.push(line)
          if (nl >= s.length) break
        }
        h.tok.body = lines.join('\n')
        if (!found) pos = s.length
      }
      i = pos - 1
      continue
    }
    const two = s.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '|&' || two === ';;') {
      pushOp(two === '|&' ? '|' : two)
      i++
      continue
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '(' || ch === ')') {
      pushOp(ch)
      continue
    }
    cur += ch
    hasWord = true
  }
  endWord()
  if (pendingRedir !== undefined) toks.push({ t: 'r', op: pendingRedir, target: '' })
  return toks
}

const unquoteEdge = (t: string): string => t.replace(/^['"]+|['"]+$/g, '')
// $'...' (ANSI-C) and $"..." (locale) quoting count as plain quotes.
const unquoteAll = (t: string): string => t.replace(/\$(?=['"])/g, '').replace(/\\(.)/g, '$1').replace(/["']/g, '')
// << and <<- start a here-document; <<< is a here-string (one word, no body).
const isHeredocOp = (op: string): boolean => /<<-?$/.test(op) && !op.endsWith('<<<')
const baseName = (w: string): string => {
  const u = unquoteAll(w) // \rm, r\m and "rm" all name rm
  return u.split('/').pop() ?? u
}
// Strip one level of outer quotes from a code string (sh -c '...', eval "...").
const unquoteCode = (code: string): string => {
  if (/^'.*'$/s.test(code)) return code.slice(1, -1)
  if (/^".*"$/s.test(code)) return code.slice(1, -1).replace(/\\(["\\$\x60])/g, '$1')
  return code
}
const VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g

interface ShellCommand {
  words: string[]
  redirs: { op: string; target: string; body?: string }[]
  sepBefore: string
}

type ShellVars = Map<string, string>

// Expand one level of brace alternatives (pre{a,b}post), bounded.
function expandOneBrace(tok: string): string[] {
  // Linear scan for the first innermost {...} with a comma.
  let open = -1
  for (let i = 0; i < tok.length; i++) {
    if (tok[i] === '{') open = i
    else if (tok[i] === '}' && open >= 0) {
      const inner = tok.slice(open + 1, i)
      if (inner.includes(',')) return inner.split(',').map(a => tok.slice(0, open) + a + tok.slice(i + 1))
      open = -1
    }
  }
  return [tok]
}
const MAX_BRACE_WORDS = 64
// Brace expansion, nested groups included (innermost first). null: more than MAX_BRACE_WORDS words (flagged).
function expandBraces(tok: string): string[] | null {
  let cur = [tok]
  for (let round = 0; round < 8; round++) {
    const next: string[] = []
    for (const t of cur) {
      next.push(...expandOneBrace(t))
      if (next.length > MAX_BRACE_WORDS) return null
    }
    if (next.length === cur.length) return cur
    cur = next
  }
  return null
}

// Bodies of command substitutions in a word: $( ... ) (not arithmetic $(( ))), backticks, <( ... ), >( ... ).
// quotes=false for here-document text, where quotes are literal.
function substitutionBodies(w: string, quotes = true): string[] {
  const out: string[] = []
  if (quotes && /^[<>]\(/.test(w)) out.push(w.slice(2, w.endsWith(')') ? -1 : undefined))
  let inS = false
  let inD = false
  for (let i = 0; i < w.length; i++) {
    const ch = w[i]!
    if (inS) {
      if (ch === "'") inS = false
      continue
    }
    if (ch === '\\') { i++; continue }
    if (quotes && ch === '"') { inD = !inD; continue }
    if (quotes && ch === "'" && !inD) { inS = true; continue }
    if (ch === '$' && w[i + 1] === '(' && w[i + 2] !== '(') {
      const end = scanSubst(w, i)
      out.push(w.slice(i + 2, end))
      i = end
    } else if (ch === '\x60') {
      const end = scanSubst(w, i)
      out.push(w.slice(i + 1, end))
      i = end
    }
  }
  return out
}

// Links (absolute paths) that lead outside write_root: the call's last snapshot plus `ln -s` seen on the line
// (G2b). Set by commandMayWriteOutsideWriteRoot for the synchronous duration of one analysis.
let activeOutsideLinks = new Set<string>()
let activeRealRoot: string | undefined // write_root with links resolved (from the call's last walk)
// selfOp: an operation on the link itself (rm, unlink, mv source, ln destination): a path EQUAL to a link
// is not a write through it; a path below it is.
const underOutsideLink = (p: string, selfOp = false): boolean => {
  if (activeOutsideLinks.size === 0) return false
  for (let q = selfOp ? p.slice(0, p.lastIndexOf('/')) || '/' : p; q.length > 1; q = q.slice(0, q.lastIndexOf('/')) || '/') if (activeOutsideLinks.has(q)) return true
  return false
}

// A literal path that leads outside writeRoot: absolute (not "/" and not under /dev/), home, or ..-escaping.
// Expansions are not judged here (the generic option rule and $CMD arguments use this).
function literalPathOutside(raw: string, cwd: string | null, writeRoot: string): boolean {
  const t = unquoteAll(raw)
  if (!t || t === '/' || t.startsWith('/dev/') || /[$\x60]/.test(t)) return false
  if (t === '~' || t.startsWith('~/')) return true
  if (t.startsWith('/')) return !isWithinRoot(t, writeRoot) || underOutsideLink(normalizePosix(t))
  if (t === '..' || t.startsWith('../') || t.endsWith('/..') || t.includes('/../')) {
    return cwd === null || !isWithinRoot(resolvePath(cwd, t), writeRoot)
  }
  return cwd !== null && underOutsideLink(resolvePath(cwd, t))
}

// Does this word, used as a write target, resolve outside writeRoot? cwd null = unknown directory.
// Literal assignments made earlier on the line are substituted; any other expansion is flagged.
function targetOutside(raw: string, cwd: string | null, writeRoot: string, vars?: ShellVars, depth = 0, selfOp = false): boolean {
  if (/^[<>]\(/.test(raw)) return depth >= 4 || analyzeOutsideWrite(raw.slice(2, raw.endsWith(')') ? -1 : undefined), cwd, writeRoot, depth + 1)
  let tok = unquoteAll(raw)
  if (vars && vars.size > 0) tok = tok.replace(VAR_REF_RE, (all, a, b) => vars.get(a ?? b) ?? all)
  if (!tok || HARMLESS_DEV_RE.test(tok)) return false
  if (tok[0] === '~') return true
  if (/\$[{(A-Za-z_]|\x60/.test(tok)) return true
  const words = expandBraces(tok)
  if (words === null) return true
  for (const t of words) {
    if (HARMLESS_DEV_RE.test(t)) continue
    const self = selfOp && !t.endsWith('/')
    if (t.startsWith('/')) {
      if (!isWithinRoot(t, writeRoot) || underOutsideLink(normalizePosix(t), self)) return true
      continue
    }
    if (cwd === null || !isWithinRoot(resolvePath(cwd, t), writeRoot) || underOutsideLink(resolvePath(cwd, t), self)) return true
  }
  return false
}

// Inline interpreter code: any absolute, parent-relative or home path it names counts as a possible target.
function codeNamesOutside(code: string, cwd: string | null, writeRoot: string): boolean {
  if (/(?:^|[\s"'(=,:])~\//.test(code)) return true
  for (const part of code.split(/[\s"'|;&<>()=,:\x60\[\]{}]+/).filter(Boolean)) {
    if (HARMLESS_DEV_RE.test(part)) continue
    if (part.startsWith('/') && !isWithinRoot(part, writeRoot)) return true
    if (part === '..' || part.startsWith('../') || part.endsWith('/..') || part.includes('/../')) {
      if (cwd === null || !isWithinRoot(resolvePath(cwd, part), writeRoot)) return true
    }
  }
  return false
}

interface CommandVerdict { mutating: boolean; outside: boolean; xargs?: { readsFile: boolean } }

const OPT_WITH_ARG: Record<string, Set<string>> = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T', '--user', '--group', '--chdir', '--prompt']),
  doas: new Set(['-u', '-C']),
  nice: new Set(['-n']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  exec: new Set(['-a']),
  xargs: new Set(['-I', '-n', '-L', '-P', '-d', '-E', '-s', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-lines', '--replace', '--eof', '--max-chars']),
  stdbuf: new Set(['-i', '-o', '-e']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']),
  ionice: new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid']),
}
// Short flags that take no value (sudo(8), env(1)): allowed before a value letter in a cluster.
const NO_VALUE_FLAGS: Record<string, string> = { sudo: 'AbBEeHiKklNnPSsVv', env: 'i0v' }
const WRAPPERS = ['sudo', 'doas', 'env', 'command', 'exec', 'nohup', 'nice', 'time', 'timeout', 'stdbuf', 'xargs', 'busybox', 'setsid', 'ionice', 'taskset']

// Strip wrappers (sudo, env, nohup, timeout, xargs, ...) and leading assignments.
function unwrapCommand(words: string[]): { idx: number; assigns: string[]; xargs?: { readsFile: boolean }; lookupOnly?: boolean; chdir?: string } {
  let idx = 0
  const assigns: string[] = []
  let xargs: { readsFile: boolean } | undefined
  let chdir: string | undefined
  while (idx < words.length) {
    const w = unquoteEdge(words[idx]!)
    if (SHELL_KEYWORDS.has(w)) { idx++; continue }
    if (w === 'function' && idx + 1 < words.length) { idx += 2; continue } // function NAME { ...
    if (w === 'coproc') { idx += words[idx + 2] !== undefined && unquoteEdge(words[idx + 2]!) === '{' ? 2 : 1; continue } // coproc [NAME {] ...
    if (ENV_ASSIGN_RE.test(w)) { assigns.push(w); idx++; continue }
    const base = baseName(words[idx]!)
    if (!WRAPPERS.includes(base)) break
    idx++
    const withArg = OPT_WITH_ARG[base] ?? new Set<string>()
    while (idx < words.length) {
      const o = unquoteEdge(words[idx]!)
      if (o === '--') { idx++; break }
      if (base === 'env' && ENV_ASSIGN_RE.test(o)) { assigns.push(o); idx++; continue }
      if (!o.startsWith('-') || o === '-') break
      if (base === 'command' && (o === '-v' || o === '-V')) return { idx: words.length, assigns, lookupOnly: true }
      if (base === 'xargs' && (o === '-a' || o.startsWith('--arg-file'))) xargs = { readsFile: true }
      // sudo -D DIR / --chdir, env -C DIR / --chdir: the command runs in DIR.
      const cd = base === 'sudo' ? 'D' : base === 'env' ? 'C' : ''
      if (cd && o.startsWith('--chdir=')) { chdir = o.slice('--chdir='.length); idx++; continue }
      if (cd && o === '--chdir') { if (idx + 1 < words.length) chdir = words[idx + 1]!; idx += 2; continue }
      if (cd && !o.startsWith('--')) {
        // Short cluster (K3): the first letter that takes a value ends the flags. Last letter: the next word
        // is its value; otherwise the rest of the word is (sudo -uroot, env -uCC). Letters before it must be
        // known no-value flags, else the word is an unknown option without a value.
        const letters = o.slice(1)
        const k = [...letters].findIndex(ch => withArg.has('-' + ch))
        if (k < 0 || ![...letters.slice(0, k)].every(ch => NO_VALUE_FLAGS[base]!.includes(ch))) { idx++; continue }
        const value = k === letters.length - 1 ? words[idx + 1] : letters.slice(k + 1)
        if (letters[k] === cd && value !== undefined) chdir = value
        idx += k === letters.length - 1 ? 2 : 1
        continue
      }
      idx += withArg.has(o) ? 2 : 1
    }
    if ((base === 'timeout' || base === 'taskset') && idx < words.length) idx++ // DURATION / CPU mask or list
    if (base === 'xargs') xargs ??= { readsFile: false }
  }
  return { idx, assigns, ...(xargs ? { xargs } : {}), ...(chdir !== undefined ? { chdir } : {}) }
}

function gitIsReadOnly(sub: string, rest: string[]): boolean {
  if (READONLY_GIT.has(sub)) return true
  const pos = rest.filter(a => !unquoteEdge(a).startsWith('-'))
  const opts = rest.map(unquoteEdge)
  if (sub === 'branch' || sub === 'tag') return pos.length === 0 || opts.includes('--list') || opts.includes('-l')
  if (sub === 'remote') return pos.length === 0 || ['show', 'get-url'].includes(unquoteEdge(pos[0]!))
  if (sub === 'stash' || sub === 'worktree' || sub === 'submodule' || sub === 'reflog' || sub === 'notes') {
    return pos.length > 0 && ['list', 'show', 'status'].includes(unquoteEdge(pos[0]!)) || (sub === 'reflog' && pos.length === 0)
  }
  if (sub === 'config') return opts.some(o => /^(?:--get|--get-all|--get-regexp|-l|--list|--show-origin|--name-only)$/.test(o))
  return false
}

// Code that is entirely one parameter expansion the line does not resolve ($CMD, ${X}, $1): not analysable.
const OPAQUE_CODE_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\}|[0-9@*#?!$-])$/
const substVars = (s: string, vars: ShellVars): string =>
  vars.size > 0 ? s.replace(VAR_REF_RE, (all, a, b) => vars.get(a ?? b) ?? all) : s
// Commands that only read (or print): the generic option rule does not apply to them.
const KNOWN_READERS = new Set([
  'ls', 'cat', 'grep', 'rg', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df', 'diff', 'cmp', 'less', 'more', 'sort', 'uniq',
  'cut', 'tr', 'ps', 'echo', 'printf', 'test', '[', 'which', 'type', 'date', 'id', 'uname', 'pwd', 'true', 'false', 'basename',
  'dirname', 'realpath', 'readlink', 'sha1sum', 'sha256sum', 'md5sum', 'jq', 'column', 'nl', 'od', 'xxd', 'strings',
])
const AWKS = new Set(['awk', 'gawk', 'mawk', 'nawk'])
// Remote or container wrappers: the paths on their line are not this host's (out of model).
const REMOTE_WRAPPERS = new Set(['ssh', 'docker', 'podman', 'nerdctl', 'kubectl', 'oc', 'docker-compose', 'vagrant'])
// Tools whose -o names their output file.
const OUT_O_TOOLS = new Set(['gcc', 'g++', 'cc', 'c++', 'clang', 'clang++', 'ld', 'ld.lld', 'ld.gold', 'rustc', 'as', 'pandoc', 'dot'])
// npm / pnpm / yarn subcommands that install into the prefix (or cwd).
const PKG_WRITE_SUBS = new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'link', 'rebuild', 'dedupe', 'prune'])
// Option words whose next word is a value (so it is not the subcommand).
const TABLE_VALUE_OPTS = new Set(['--prefix', '--cwd', '--target', '-t', '--root', '--target-dir', '-C', '--directory', '-B', '--destdir', '-o', '-d', '-out'])
// git options whose value is a path the command writes to (after the subcommand, or global).
const GIT_PATH_OPTS = ['--directory', '--work-tree', '--git-dir', '--output', '--output-directory', '--separate-git-dir']

// The cwd a wrapper chdir (sudo -D, env -C) gives the command.
function applyChdir(chdir: string | undefined, cwd: string | null, vars: ShellVars): string | null {
  if (chdir === undefined) return cwd
  const d = unquoteAll(substVars(chdir, vars))
  return /[$\x60~]/.test(d) ? null : d.startsWith('/') ? normalizePosix(d) : cwd === null ? null : resolvePath(cwd, d)
}

function evalCommand(words: string[], cwd: string | null, writeRoot: string, vars: ShellVars, depth: number): CommandVerdict {
  const u = unwrapCommand(words)
  if (u.lookupOnly || u.idx >= words.length) return { mutating: false, outside: false }
  cwd = applyChdir(u.chdir, cwd, vars)
  const cmd = baseName(words[u.idx]!)
  const args = words.slice(u.idx + 1)
  const plain = args.map(unquoteEdge)
  const nonOpt = (list: string[]): string[] => {
    const out: string[] = []
    let endOpts = false
    for (const a of list) {
      const ua = unquoteEdge(a)
      if (!endOpts && ua === '--') { endOpts = true; continue }
      if (!endOpts && ua.startsWith('-') && ua !== '-') continue
      out.push(a)
    }
    return out
  }
  // Values of options: "-t DIR", "-rt DIR" (short-flag cluster ending in the letter), "-t/dir", "--target-directory=DIR".
  const optValue = (names: string[]): string[] => {
    const out: string[] = []
    for (let i = 0; i < plain.length; i++) {
      const a = plain[i]!
      for (const n of names) {
        if (n.startsWith('--')) {
          if (a === n && i + 1 < args.length) out.push(args[i + 1]!)
          else if (a.startsWith(n + '=')) out.push(a.slice(n.length + 1))
          continue
        }
        const letter = n[1]!
        if (a === n || (/^-[A-Za-z]+$/.test(a) && a.endsWith(letter))) {
          if (i + 1 < args.length) out.push(args[i + 1]!)
        } else if (a.startsWith(n) && /^[/.~$]/.test(a.slice(2))) {
          out.push(a.slice(2))
        }
      }
    }
    return out
  }
  const anyOutside = (targets: string[], base: string | null = cwd, selfOp = false) => targets.some(t => targetOutside(t, base, writeRoot, vars, depth, selfOp))
  const assignOutside = u.assigns.some(a => /=~/.test(a))
  // (a) Generic: an outside path as the value of a --out* option (=value or the next word).
  const outOptOutside = (): boolean => {
    for (let k = 0; k < plain.length; k++) {
      const m = /^(--out[-_a-zA-Z]*)(?:=(.*))?$/s.exec(plain[k]!)
      if (!m) continue
      const v = m[2] !== undefined ? m[2] : args[k + 1]
      if (v !== undefined && literalPathOutside(v, cwd, writeRoot)) return true
    }
    return false
  }
  const verdict = (mutating: boolean, outside: boolean): CommandVerdict => ({
    mutating,
    outside: mutating && (outside || assignOutside),
    ...(u.xargs ? { xargs: u.xargs } : {}),
  })

  if ((cmd === 'sed' || cmd === 'perl') && plain.some(a => a.startsWith('--in-place') || /^-[a-zA-Z]*i/.test(a))) {
    return verdict(true, anyOutside(nonOpt(args)))
  }
  if (AWKS.has(cmd)) {
    // The program text is not inspected (documented limit). -i inplace makes the file operands targets.
    let inplace = false
    let program = false
    let endOpts = false
    const operands: string[] = []
    for (let k = 0; k < plain.length; k++) {
      const a = plain[k]!
      if (!endOpts && a === '--') { endOpts = true; continue }
      if (!endOpts && (a === '-i' || a === '--include')) { if (plain[k + 1] === 'inplace') inplace = true; k++; continue }
      if (!endOpts && (a === '-iinplace' || a === '--include=inplace')) { inplace = true; continue }
      if (!endOpts && (a === '-f' || a === '--file')) { program = true; k++; continue }
      if (!endOpts && (a === '-v' || a === '-F' || a === '--assign' || a === '--field-separator')) { k++; continue }
      if (!endOpts && a.startsWith('--file=')) { program = true; continue }
      if (!endOpts && a.startsWith('-') && a !== '-') continue
      if (!program) { program = true; continue }
      operands.push(args[k]!)
    }
    return verdict(inplace, anyOutside(operands))
  }
  // rm, unlink and mv's sources act on a link itself: a path equal to a link to outside is not a write through it.
  if (cmd === 'rm' || cmd === 'unlink') return verdict(true, anyOutside(nonOpt(args), cwd, true))
  if (cmd === 'mv') {
    const pos = nonOpt(args)
    const t = optValue(['-t', '--target-directory'])
    if (t.length > 0) return verdict(true, anyOutside(t) || anyOutside(pos, cwd, true))
    return verdict(true, anyOutside(pos.slice(-1)) || anyOutside(pos.slice(0, -1), cwd, true))
  }
  if (PATH_WRITERS.has(cmd) || (cmd === 'rsync' && plain.includes('--remove-source-files'))) return verdict(true, anyOutside(nonOpt(args)))
  if (DEST_WRITERS.has(cmd)) {
    // ln, cp, install -t DIR / --target-directory[=]DIR: every operand is a source, DIR is the destination (B6).
    const tdir = cmd === 'rsync' ? [] : optValue(['-t', '--target-directory'])
    if (tdir.length > 0) return verdict(true, anyOutside(tdir))
    const pos = nonOpt(args)
    const dest = cmd === 'ln' && pos.length === 1 ? ['.'] : pos.length > 0 ? [pos[pos.length - 1]!] : []
    return verdict(true, anyOutside(optValue(['-t', '--target-directory'])) || anyOutside(dest, cwd, cmd === 'ln'))
  }
  if (cmd === 'scp') {
    const pos = nonOpt(args)
    const dest = pos[pos.length - 1]
    return verdict(true, dest !== undefined && !/^[^/]*:/.test(unquoteEdge(dest)) && anyOutside([dest]))
  }
  if (cmd === 'sort') {
    const o = optValue(['-o', '--output'])
    return verdict(o.length > 0, anyOutside(o))
  }
  if (INPLACE_CODECS.has(cmd)) {
    if (plain.some(a => a === '--stdout' || a === '--test' || a === '--list' || /^-[a-zA-Z]*[ctl]/.test(a))) return verdict(false, false)
    const out = cmd === 'zstd' || cmd === 'unzstd' ? optValue(['-o']) : []
    if (out.length > 0) return verdict(true, anyOutside(out))
    return verdict(true, anyOutside(nonOpt(args)))
  }
  if (cmd === 'zip') return verdict(true, anyOutside(nonOpt(args).slice(0, 1)))
  if (cmd === 'eval') {
    const code = substVars(args.map(unquoteCode).join(' ').trim(), vars)
    return verdict(true, depth >= 4 || OPAQUE_CODE_RE.test(code) || analyzeOutsideWrite(code, cwd, writeRoot, depth + 1))
  }
  if (cmd === 'dd') return verdict(true, anyOutside(plain.filter(a => a.startsWith('of=')).map(a => a.slice(3))))
  if (cmd === 'curl') {
    const targets = optValue(['-o', '--output', '--output-dir'])
    if (plain.some(a => a === '-O' || a === '--remote-name' || /^-[a-zA-Z]*O$/.test(a))) targets.push('.')
    return verdict(targets.length > 0, anyOutside(targets))
  }
  if (cmd === 'wget') {
    const targets = optValue(['-O', '--output-document', '-P', '--directory-prefix']).filter(t => unquoteEdge(t) !== '-')
    if (!plain.some(a => a === '-O' || a === '-O-' || /^-[a-zA-Z]*O-?$/.test(a) || a.startsWith('--output-document'))) targets.push('.')
    return verdict(true, anyOutside(targets))
  }
  if (cmd === 'tar') {
    // List mode (-t, --list) reads the archive only.
    if (plain.some(a => a === '--list' || /^-[a-zA-Z]*t/.test(a)) || (plain[0] !== undefined && !plain[0].startsWith('-') && plain[0].includes('t'))) return verdict(false, false)
    const extract = plain.some(a => a === '-x' || a === '--extract' || a === '--get' || /^-[a-zA-Z]*x/.test(a)) || (plain[0] !== undefined && !plain[0].startsWith('-') && plain[0].includes('x'))
    const dir = optValue(['-C', '--directory'])
    const targets = extract ? (dir.length > 0 ? dir : ['.']) : [...dir, ...optValue(['-f', '--file']), ...nonOpt(args).slice(0, 2)]
    return verdict(true, anyOutside(targets))
  }
  if (cmd === 'unzip') {
    if (plain.some(a => /^-[a-zA-Z]*[lvtpz]/.test(a))) return verdict(false, false)
    const d = optValue(['-d'])
    return verdict(true, anyOutside(d.length > 0 ? d : ['.']))
  }
  if (cmd === 'find') {
    const starts: string[] = []
    let i = 0
    while (i < plain.length && /^-[HLP]$/.test(plain[i]!)) i++
    while (i < plain.length && !/^[-(!]/.test(plain[i]!) && plain[i] !== '\\(' && plain[i] !== '\\!') starts.push(args[i++]!)
    const roots = starts.length > 0 ? starts : ['.']
    // One representative start path: an outside one if there is any.
    const root = roots.find(r => targetOutside(r, cwd, writeRoot, vars, depth)) ?? roots[0]!
    let mutating = false
    let outside = false
    if (plain.includes('-delete')) {
      mutating = true
      outside ||= anyOutside([root])
    }
    for (let j = i; j < plain.length; j++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(plain[j]!)) continue
      let k = j + 1
      const inner: string[] = []
      while (k < args.length && !/^(?:\\;|;|\+)$/.test(unquoteEdge(args[k]!)) && unquoteEdge(args[k]!) !== "';'") inner.push(args[k++]!)
      j = k
      const v = evalCommand(inner.map(w => (unquoteEdge(w) === '{}' ? root : w)), cwd, writeRoot, vars, depth)
      mutating ||= v.mutating
      outside ||= v.outside
    }
    return verdict(mutating, outside)
  }
  if (cmd === 'git') {
    let repo: string | null = cwd
    let i = 0
    while (i < plain.length && plain[i]!.startsWith('-')) {
      const o = plain[i]!
      if (o === '-C' && i + 1 < args.length) {
        const dir = unquoteAll(args[i + 1]!)
        repo = /[$\x60~]/.test(dir) ? null : dir.startsWith('/') ? normalizePosix(dir) : repo === null ? null : resolvePath(repo, dir)
        i += 2
        continue
      }
      if ((o === '--git-dir' || o === '--work-tree') && i + 1 < args.length && targetOutside(args[i + 1]!, cwd, writeRoot, vars, depth)) repo = null
      if (o === '-c' || o === '--git-dir' || o === '--work-tree' || o === '--namespace') { i += 2; continue }
      if (o.startsWith('--git-dir=') || o.startsWith('--work-tree=')) repo = null
      i++
    }
    const sub = plain[i] ?? ''
    // --output names a file git writes, read-only subcommands included (git log/diff/show --output=FILE).
    const gitOut: string[] = []
    for (let k = i + 1; k < plain.length; k++) {
      if (plain[k] === '--output' && k + 1 < args.length) gitOut.push(args[k + 1]!)
      else if (plain[k]!.startsWith('--output=')) gitOut.push(plain[k]!.slice('--output='.length))
    }
    if (anyOutside(gitOut, repo)) return verdict(true, true)
    if (!sub || gitIsReadOnly(sub, args.slice(i + 1))) return verdict(false, false)
    if (sub === 'config') {
      const rest = plain.slice(i + 1)
      if (rest.includes('--global') || rest.includes('--system')) return verdict(true, true) // ~/.gitconfig, /etc/gitconfig
      const file = optValue(['--file', '-f'])
      if (file.length > 0) return verdict(true, anyOutside(file, repo))
    }
    const repoOutside = repo === null || !isWithinRoot(repo, writeRoot)
    // Path values of writing options after the subcommand (git apply --directory=/tmp).
    const optPaths: string[] = []
    for (let k = i + 1; k < plain.length; k++) {
      for (const n of GIT_PATH_OPTS) {
        if (plain[k] === n && k + 1 < args.length) optPaths.push(args[k + 1]!)
        else if (plain[k]!.startsWith(n + '=')) optPaths.push(plain[k]!.slice(n.length + 1))
      }
    }
    return verdict(true, repoOutside || anyOutside(optPaths, repo) || anyOutside(nonOpt(args.slice(i + 1)).filter(a => /^[./~$]/.test(unquoteEdge(a))), repo))
  }
  if (SHELLS.has(cmd)) {
    const ci = plain.findIndex(a => /^-[a-zA-Z]*c$/.test(a))
    const code = ci < 0 ? -1 : plain[ci + 1] === '--' ? ci + 2 : ci + 1
    if (ci >= 0 && code < args.length) {
      const text = unquoteCode(args[code]!)
      return verdict(true, depth >= 4 || OPAQUE_CODE_RE.test(substVars(text.trim(), vars)) || analyzeOutsideWrite(text, cwd, writeRoot, depth + 1))
    }
    const out = outOptOutside() // no inline code: the --out* rule (B6)
    return verdict(out, out)
  }
  if (INTERPRETERS.has(cmd)) {
    const ci = plain.findIndex(a => a === '-c' || a === '-e' || a === '-E' || a === '--eval' || a === '-p' || a === '--print')
    if (ci >= 0 && ci + 1 < args.length) return verdict(true, codeNamesOutside(args[ci + 1]!, cwd, writeRoot))
    // python -m pip ...: the pip row of the tool table (B6)
    const mi = plain.indexOf('-m')
    if (/^python[23]?$/.test(cmd) && mi >= 0 && plain[mi + 1] === 'pip' && depth < 4) return evalCommand(['pip', ...args.slice(mi + 2)], cwd, writeRoot, vars, depth + 1)
    const out = outOptOutside() // no inline code: the --out* rule (B6)
    return verdict(out, out)
  }
  if (REMOTE_WRAPPERS.has(cmd)) return verdict(false, false)
  // A command word the line cannot resolve ($CMD): flagged when it is given a literal outside path.
  const cmdWord = substVars(unquoteAll(words[u.idx]!), vars)
  if (/[$\x60]/.test(cmdWord)) {
    const found = args.some(a => literalPathOutside(a, cwd, writeRoot))
    return verdict(found, found)
  }
  if (cmdWord !== unquoteAll(words[u.idx]!) && depth < 4) return evalCommand([...cmdWord.split(/\s+/).filter(Boolean), ...args], cwd, writeRoot, vars, depth + 1)
  // (b) Tools whose option certainly names where they write (K3 table).
  const optVals = (name: string, attached: 'no' | 'yes' | 'only' = 'no'): string[] => {
    const out: string[] = []
    for (let k = 0; k < plain.length; k++) {
      const a = plain[k]!
      if (attached !== 'only') {
        if (a === name && k + 1 < args.length) out.push(args[k + 1]!)
        else if (a.startsWith(name + '=')) out.push(a.slice(name.length + 1))
      }
      if (attached !== 'no' && a.startsWith(name) && a.length > name.length && a[name.length] !== '=') out.push(a.slice(name.length))
    }
    return out
  }
  const sub0 = plain.find((a, k) => !a.startsWith('-') && !(k > 0 && TABLE_VALUE_OPTS.has(plain[k - 1]!)))
  // npm, pnpm, yarn, pip, pip3, cargo, meson: the subcommand is any non-option word before "--" (B6).
  const dd = plain.indexOf('--')
  const words0 = (dd < 0 ? plain : plain.slice(0, dd)).filter(a => !a.startsWith('-') && !a.startsWith('+'))
  const hasSub = (subs: readonly string[] | Set<string>) => words0.some(a => (subs instanceof Set ? subs.has(a) : subs.includes(a)))
  let vals: string[] = []
  let absVals: string[] = []
  if (OUT_O_TOOLS.has(cmd) || (cmd === 'go' && (sub0 === 'build' || sub0 === 'test'))) vals = optVals('-o', 'yes')
  else if (cmd === '7z' || cmd === '7za' || cmd === '7zr') vals = optVals('-o', 'only')
  else if (cmd === 'openssl') vals = optVals('-out')
  else if (cmd === 'make' || cmd === 'gmake') {
    absVals = [...optVals('-C', 'yes'), ...optVals('--directory')]
    vals = [...plain, ...u.assigns].filter(a => a.startsWith('DESTDIR=')).map(a => a.slice('DESTDIR='.length))
  } else if (cmd === 'ninja') absVals = optVals('-C', 'yes')
  else if ((cmd === 'npm' || cmd === 'pnpm') && hasSub(PKG_WRITE_SUBS)) vals = optVals('--prefix')
  else if (cmd === 'yarn' && hasSub(PKG_WRITE_SUBS)) vals = optVals('--cwd')
  else if ((cmd === 'pip' || cmd === 'pip3') && hasSub(['install', 'download', 'wheel'])) {
    vals = [...optVals('--prefix'), ...optVals('--target'), ...optVals('-t', 'yes'), ...optVals('--root')]
  } else if (cmd === 'cargo') vals = [...optVals('--target-dir'), ...(hasSub(['install']) ? optVals('--root') : [])]
  else if (cmd === 'cmake') vals = [...optVals('-B', 'yes'), ...(plain.includes('--install') ? optVals('--prefix') : [])]
  else if (cmd === 'meson' && hasSub(['install'])) vals = optVals('--destdir')
  else if (cmd === 'patch') vals = [...optVals('-d', 'yes'), ...optVals('--directory')]
  if (vals.some(v => literalPathOutside(v, cwd, writeRoot))) return verdict(true, true)
  if (absVals.some(v => unquoteAll(v).startsWith('/') && literalPathOutside(v, cwd, writeRoot))) return verdict(true, true)
  // (a) Generic: an outside path as the value of a --out* option of a command that is not a known reader.
  if (!KNOWN_READERS.has(cmd) && outOptOutside()) return verdict(true, true)
  return verdict(false, false)
}

function analyzeOutsideWrite(cmd: string, cwd: string | null, writeRoot: string, depth = 0): boolean {
  const stripped = stripShellComments(cmd).replace(/https?:\/\/[^\s"'<>|;&)]+/g, ' ')
  const commands: ShellCommand[] = []
  let current: ShellCommand = { words: [], redirs: [], sepBefore: '' }
  for (const tok of lexShell(stripped)) {
    if (tok.t === 'op') {
      commands.push(current)
      current = { words: [], redirs: [], sepBefore: tok.v }
    } else if (tok.t === 'w') current.words.push(tok.v)
    else current.redirs.push({ op: tok.op, target: tok.target, ...(tok.body !== undefined ? { body: tok.body } : {}) })
  }
  commands.push(current)

  let curCwd = cwd
  let vars: ShellVars = new Map()
  const subshells: { cwd: string | null; vars: ShellVars }[] = []
  const dirStack: (string | null)[] = []
  for (let ci = 0; ci < commands.length; ci++) {
    const c = commands[ci]!
    // A ( ... ) subshell: a cd or an assignment inside it does not leak out.
    if (c.sepBefore === '(') {
      if (subshells.length >= 64) return true // nesting past the limit: not analysed, flagged (keeps the copies bounded)
      subshells.push({ cwd: curCwd, vars: new Map(vars) })
    }
    else if (c.sepBefore === ')' && subshells.length > 0) ({ cwd: curCwd, vars } = subshells.pop()!)
    // Command substitutions in words and redirect targets run as commands (depth-limited).
    for (const w of [...c.words, ...c.redirs.filter(r => !isHeredocOp(r.op)).map(r => r.target)]) {
      for (const body of substitutionBodies(w)) if (depth >= 4 || analyzeOutsideWrite(body, curCwd, writeRoot, depth + 1)) return true
    }
    for (const r of c.redirs) {
      // An unquoted here-document delimiter: $( ... ) in the body is expanded too.
      if (r.body === undefined || /["'\\]/.test(r.target)) continue
      for (const body of substitutionBodies(r.body, false)) if (depth >= 4 || analyzeOutsideWrite(body, curCwd, writeRoot, depth + 1)) return true
    }
    // Output redirects: >, >>, >|, &>, &>>, n>, n>>, <>, >& file (not fd duplications).
    for (const r of c.redirs) {
      if (!r.op.includes('>')) continue
      if (/&$/.test(r.op) && /^(?:\d+|-)$/.test(unquoteEdge(r.target))) continue
      if (r.target === '' || targetOutside(r.target, curCwd, writeRoot, vars, depth)) return true
    }
    const u = unwrapCommand(c.words)
    const first = c.words[u.idx] !== undefined ? baseName(c.words[u.idx]!) : ''
    // Here-documents feeding a shell or an interpreter are code; others are data.
    for (const r of c.redirs) {
      if (r.body === undefined || !first) continue
      const rest = c.words.slice(u.idx + 1).map(unquoteEdge)
      if (SHELLS.has(first) && !rest.some(a => /^-[a-zA-Z]*c$/.test(a))) {
        if (depth >= 4 || analyzeOutsideWrite(r.body, curCwd, writeRoot, depth + 1)) return true
      } else if (INTERPRETERS.has(first) && rest.every(a => a === '-' || a.startsWith('-'))) {
        if (codeNamesOutside(r.body, curCwd, writeRoot)) return true
      } else {
        // cat <<EOF | sh: the body reaches a shell or an interpreter later in the pipeline.
        for (let k = ci + 1; k < commands.length && commands[k]!.sepBefore === '|'; k++) {
          const pw = commands[k]!.words
          const pu = unwrapCommand(pw)
          const reader = pw[pu.idx] !== undefined ? baseName(pw[pu.idx]!) : ''
          const prest = pw.slice(pu.idx + 1).map(unquoteEdge)
          if (SHELLS.has(reader) && !prest.some(a => /^-[a-zA-Z]*c$/.test(a))) {
            if (depth >= 4 || analyzeOutsideWrite(r.body, curCwd, writeRoot, depth + 1)) return true
          } else if (INTERPRETERS.has(reader) && prest.every(a => a === '-' || a.startsWith('-'))) {
            if (codeNamesOutside(r.body, curCwd, writeRoot)) return true
          }
        }
      }
    }
    // Literal assignments (D=/x; export D=/x) are remembered for later targets; anything else is unknown.
    if (u.idx >= c.words.length || first === 'export' || first === 'declare' || first === 'local' || first === 'readonly') {
      const assigns = u.idx >= c.words.length ? u.assigns : c.words.slice(u.idx + 1).map(unquoteEdge).filter(w => ENV_ASSIGN_RE.test(w))
      for (const a of assigns) {
        const eq = a.indexOf('=')
        const value = a.slice(eq + 1)
        if (/[$\x60(]/.test(value)) vars.delete(a.slice(0, eq))
        else vars.set(a.slice(0, eq), unquoteAll(value))
      }
      if (u.idx >= c.words.length) continue
    }
    if (first === 'cd' || first === 'pushd' || first === 'popd') {
      if (first === 'popd') {
        curCwd = dirStack.length > 0 ? dirStack.pop()! : null
        continue
      }
      if (first === 'pushd') dirStack.push(curCwd)
      let arg = c.words.slice(u.idx + 1).map(unquoteEdge).find(a => !a.startsWith('-') || a === '-')
      if (arg !== undefined && vars.size > 0) arg = arg.replace(VAR_REF_RE, (all, a, b) => vars.get(a ?? b) ?? all)
      if (arg === undefined || arg === '-' || /[$\x60~]/.test(arg)) curCwd = null
      else curCwd = arg.startsWith('/') ? normalizePosix(unquoteAll(arg)) : curCwd === null ? null : resolvePath(curCwd, unquoteAll(arg))
      if (curCwd !== null && curCwd.length > 4096) curCwd = null // keeps a long cd chain linear; unknown dir = flagged relative targets
      continue
    }
    const v = evalCommand(c.words, curCwd, writeRoot, vars, depth)
    if (v.outside) return true
    const lnCwd = first === 'ln' ? applyChdir(u.chdir, curCwd, vars) : null
    if (lnCwd !== null) {
      // ln -s SRC... [DEST] with SRC outside write_root: later writes through the link are outside writes.
      // One operand: ./basename(SRC). DEST ending in "/", ".", "./" or 3+ operands: DEST/basename(SRC).
      // (Accepted limit: an existing folder named without a trailing slash is taken as the link itself.)
      // Operands without the values of -S/--suffix and -t/--target-directory; -t DIR: DIR/basename(SRC) (B6).
      const raw = c.words.slice(u.idx + 1)
      const pos: string[] = []
      let symbolic = false
      let tdir: string | undefined
      for (let k = 0, endOpts = false; k < raw.length; k++) {
        const a = unquoteEdge(raw[k]!)
        if (endOpts || !a.startsWith('-') || a === '-') { pos.push(unquoteAll(raw[k]!)); continue }
        if (a === '--') { endOpts = true; continue }
        if (a.startsWith('--')) {
          if (a === '--symbolic') symbolic = true
          else if (a === '--suffix') k++
          else if (a === '--target-directory') { if (k + 1 < raw.length) tdir = unquoteAll(raw[k + 1]!); k++ }
          else if (a.startsWith('--target-directory=')) tdir = unquoteAll(a.slice('--target-directory='.length))
          continue
        }
        for (let j = 1; j < a.length; j++) {
          const ch = a[j]!
          if (ch === 's') symbolic = true
          if (ch === 'S' || ch === 't') {
            const value = j === a.length - 1 ? (k + 1 < raw.length ? unquoteAll(raw[++k]!) : undefined) : unquoteAll(a.slice(j + 1))
            if (ch === 't') tdir = value
            break
          }
        }
      }
      if (symbolic) {
        const inside = (p: string) => isWithinRoot(p, writeRoot) || (activeRealRoot !== undefined && isWithinRoot(p, activeRealRoot))
        const join = (d: string, n: string) => (d === '/' ? '/' + n : d + '/' + n)
        const base = (s: string) => s.replace(/\/+$/, '').split('/').pop() ?? s
        let srcs: string[] = []
        let destDir: string | undefined
        let destLink: string | undefined
        if (tdir !== undefined) { srcs = pos; destDir = resolvePath(lnCwd, tdir) }
        else if (pos.length === 1) { srcs = pos; destDir = lnCwd }
        else if (pos.length >= 2) {
          const d = pos[pos.length - 1]!
          srcs = pos.slice(0, -1)
          if (pos.length >= 3 || d.endsWith('/') || d === '.' || d === './') destDir = resolvePath(lnCwd, d)
          else destLink = resolvePath(lnCwd, d)
        }
        for (const s of srcs) {
          if (!s || /[$\x60~]/.test(s)) continue
          const link = destLink ?? join(destDir!, base(s))
          const linkDir = link.slice(0, link.lastIndexOf('/')) || '/'
          if (!inside(s.startsWith('/') ? normalizePosix(s) : resolvePath(linkDir, s))) activeOutsideLinks.add(link)
        }
      }
    }
    if (v.mutating && v.xargs) {
      // xargs <mutating>: the paths come from stdin. Flag when the pipeline names an outside path
      // or when the source is not a plain listing we can see.
      let lo = ci
      while (lo > 0 && commands[lo]!.sepBefore === '|') lo--
      let hi = ci
      while (hi + 1 < commands.length && commands[hi + 1]!.sepBefore === '|') hi++
      if (lo === ci || v.xargs.readsFile || c.redirs.some(r => r.op === '<')) return true
      for (let k = lo; k <= hi; k++) {
        if (k === ci) continue
        const pw = commands[k]!
        const pu = unwrapCommand(pw.words)
        if (k < ci && !KNOWN_LISTERS.has(baseName(pw.words[pu.idx] ?? ''))) return true
        if (pw.words.slice(pu.idx + 1).some(w => !unquoteEdge(w).startsWith('-') && /^[/.~$]/.test(unquoteEdge(w)) && targetOutside(w, curCwd, writeRoot, vars, depth))) return true
      }
    }
  }
  return false
}

// Heuristic check for whether a shell command may write to paths outside writeRoot. Evaluated per
// command (split on ; && || | & and newlines, quote-aware): a command is flagged when one of its
// output redirects, or one write-target argument of a mutating command (after unwrapping sudo, env,
// xargs, find -exec, eval, ...), resolves outside writeRoot or holds an expansion that cannot be resolved.
// A line longer than MAX_OUTSIDE_WRITE_ANALYSIS_CHARS is not analysed and is flagged; with ctx a
// warning says so.
export function commandMayWriteOutsideWriteRoot(cmd: string, cwd: string, writeRoot: string, ctx?: ToolRunContext): boolean {
  if (cmd.length > MAX_OUTSIDE_WRITE_ANALYSIS_CHARS) {
    if (ctx) {
      ctx.snapshotWarnings ??= []
      const w = 'possible_outside_write: a shell command of ' + cmd.length + ' characters was too long to analyse (limit ' + MAX_OUTSIDE_WRITE_ANALYSIS_CHARS + ') and is flagged unchecked'
      if (!ctx.snapshotWarnings.includes(w)) ctx.snapshotWarnings.push(w)
    }
    return true
  }
  activeOutsideLinks = new Set(ctx?.outsideLinks?.keys() ?? [])
  activeRealRoot = ctx?.snapshotRealRoot
  try {
    return analyzeOutsideWrite(cmd, cwd, writeRoot)
  } finally {
    activeOutsideLinks = new Set()
    activeRealRoot = undefined
  }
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
  link?: string // a symbolic link, compared as a link: where it leads ('' when nowhere or not known); never followed
}

export interface NotTrackedFolder {
  rel: string // relative to write_root
  why: 'cap' | 'list' // more entries than the cap, or could not be listed
}

export interface WriteRootSnapshot {
  complete: boolean // false: no change can be inferred from this snapshot (beyond the not-tracked folders)
  files: Map<string, SnapshotEntry>
  capExceeded?: boolean
  reason?: string // why the snapshot is incomplete
  realRoot?: string // write_root with every link resolved (set by a walk that ran)
  notTracked?: Map<string, NotTrackedFolder> // absolute folder path -> why; nothing below it is compared
}

const SNAPSHOT_CAP_REASON = 'the snapshot entry cap was reached'

export function globToRegex(pattern: string): RegExp {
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
    return { complete: false, files, capExceeded: true, reason: SNAPSHOT_CAP_REASON }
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
  // Folders that are not tracked (G1): cached per call, so later snapshots skip them at once.
  const cached = ctx ? (ctx.snapshotNotTracked ??= new Map()) : new Map<string, NotTrackedFolder>()
  const notTracked = new Map<string, NotTrackedFolder>()
  const markNotTracked = (dir: string, rel: string, why: NotTrackedFolder['why']) => {
    const f = cached.get(dir) ?? { rel, why }
    cached.set(dir, f)
    notTracked.set(dir, f)
  }
  // Breadth-first. Within one listing, folders whose name starts with "." are queued after the others,
  // so hidden trees (.venv, .cache, ...) come last at every level. At the cap (K1, frontier rule): the
  // folder whose listing would pass it, and every folder still queued, are not tracked; the walk stops.
  // Only write_root's own listing passing the cap gives the whole-snapshot fallback.
  while (queue.length > 0) {
    const { dir, rel } = queue.shift()!
    let entries: FsDirEntry[]
    try {
      entries = await deps.listDir(dir)
    } catch {
      if (rel === '') return { complete: false, files }
      markNotTracked(dir, rel, 'list')
      continue
    }
    const items: { ent: FsDirEntry; relPath: string; childPath: string }[] = []
    for (const ent of entries) {
      if (ent.name === '.' || ent.name === '..') continue
      const relPath = rel ? rel + '/' + ent.name : ent.name
      if (isIgnored(relPath, ent.name)) continue
      const childPath = dir === '/' ? '/' + ent.name : dir + '/' + ent.name
      const known = cached.get(childPath)
      if (known) {
        // Skipped only while it is still a real folder; a link or a file in its place is looked at again.
        if (ent.kind === 'dir' && !ent.isLink) {
          notTracked.set(childPath, known)
          continue
        }
        cached.delete(childPath)
      }
      items.push({ ent, relPath, childPath })
    }
    if (seenEntries + items.length > maxEntries) {
      if (rel === '') {
        if (ctx) ctx.snapshotCapExceeded = true
        return { complete: false, files, capExceeded: true, reason: SNAPSHOT_CAP_REASON }
      }
      markNotTracked(dir, rel, 'cap')
      for (const q of queue) markNotTracked(q.dir, q.rel, 'cap')
      queue.length = 0
      break
    }
    seenEntries += items.length
    const plainDirs: { dir: string; rel: string }[] = []
    const hiddenDirs: { dir: string; rel: string }[] = []
    for (const { ent, relPath, childPath } of items) {
      if (ent.isLink) {
        // A symbolic link is recorded as a link (where it leads) and never walked or followed, inside
        // write_root or out of it. (The host's stat follows links, so isLink is checked first.) The host
        // has no readlink: the value is the fully resolved target, not the link's own target string.
        let link = ''
        try {
          const st = await deps.statFile(childPath, { resolve: true })
          if (!isRefusedStatSentinel(st) && st.realPath) link = normalizePosix(st.realPath)
        } catch {
          // leads nowhere
        }
        files.set(childPath, { size: 0, mtimeMs: 0, link })
        continue
      }
      if (ent.kind === 'dir') {
        try {
          const st = await deps.statFile(childPath, { resolve: true })
          if (isRefusedStatSentinel(st)) {
            markNotTracked(childPath, relPath, 'list')
            continue
          }
          if (st.kind !== 'dir' || st.isLink) continue
          const realChild = st.realPath ? normalizePosix(st.realPath) : childPath
          if (!isWithinRoot(realChild, realRoot)) continue
          if (visitedDirs.has(realChild)) continue
          visitedDirs.add(realChild)
          ;(ent.name.startsWith('.') ? hiddenDirs : plainDirs).push({ dir: childPath, rel: relPath })
        } catch {
          markNotTracked(childPath, relPath, 'list') // vanished or unreadable
        }
      } else if (ent.kind === 'file') {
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
    queue.push(...plainDirs, ...hiddenDirs)
  }
  return { complete, files, realRoot, ...(notTracked.size > 0 ? { notTracked } : {}) }
}

function addSnapshotWarning(ctx: ToolRunContext | undefined, text: string): void {
  if (!ctx) return
  ctx.snapshotWarnings ??= []
  const w = 'files_changed may be incomplete: ' + text
  if (!ctx.snapshotWarnings.includes(w)) ctx.snapshotWarnings.push(w)
}

export async function takeWriteRootSnapshot(
  root: string,
  deps: Deps,
  ctx?: ToolRunContext,
): Promise<WriteRootSnapshot> {
  if (ctx?.snapshotCapExceeded) {
    return { complete: false, files: new Map(), capExceeded: true, reason: SNAPSHOT_CAP_REASON }
  }
  const snap = await snapshotWriteRoot(normalizePosix(root), deps, undefined, ctx?.snapshotIgnore, ctx)
  if (ctx && snap.realRoot) {
    // Links that lead outside write_root, from every snapshot of the call (K2: writes through them are
    // flagged, also when the same step then removes the link).
    ctx.outsideLinks ??= new Map()
    for (const [p, e] of snap.files) if (e.link && !isWithinRoot(e.link, snap.realRoot)) ctx.outsideLinks.set(p, e.link)
    ctx.snapshotRealRoot = snap.realRoot
  }
  return snap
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
    addSnapshotWarning(ctx, (!pre.complete ? pre.reason : post.reason) ?? 'the write_root snapshot could not inspect every path')
  }
  // A folder not tracked in either snapshot: nothing below it is compared. One warning per reason per step.
  const notTracked = new Map([...(pre.notTracked ?? []), ...(post.notTracked ?? [])])
  if (notTracked.size > 0 && ctx) {
    ctx.filesChangedComplete = false
    for (const why of ['cap', 'list'] as const) {
      const rels = [...notTracked.values()].filter(f => f.why === why).map(f => f.rel)
      if (rels.length === 0) continue
      rels.sort((x, y) => x.length - y.length || (x < y ? -1 : x > y ? 1 : 0))
      const shown = rels.slice(0, 5).map(r => r + '/').join(', ') + (rels.length > 5 ? ' and ' + (rels.length - 5) + ' more' : '')
      addSnapshotWarning(ctx, rels.length + ' folder(s) not tracked (' + (why === 'cap'
        ? 'snapshot entry cap reached): ' + shown + '; add large folders to snapshot_ignore'
        : 'could not be listed): ' + shown))
    }
  }
  const skip = (p: string) => {
    if (notTracked.size === 0) return false
    for (let q = p.slice(0, p.lastIndexOf('/')); q.length > 1; q = q.slice(0, q.lastIndexOf('/')) || '/') if (notTracked.has(q)) return true
    return false
  }
  if (!ctx?.filesChanged) return
  const newOutsideLinks: string[] = []

  if (pre.complete) {
    for (const [path, postEntry] of post.files) {
      if (skip(path)) continue
      const preEntry = pre.files.get(path)
      // A new or retargeted link that leads outside write_root: informational (K2); a write through it is flagged.
      if (postEntry.link && post.realRoot && !isWithinRoot(postEntry.link, post.realRoot) && preEntry?.link !== postEntry.link) {
        newOutsideLinks.push(path + ' -> ' + postEntry.link)
      }
      // No unread_overwrite when the entry replaced was a link: no file content was overwritten (K2, R4B-6).
      const isLink = preEntry ? preEntry.link !== undefined : ctx.deletedLinkPaths?.has(path) === true
      if (!preEntry) {
        ctx.deletedLinkPaths?.delete(path)
        const prevChange = ctx.filesChanged.get(path)
        const wasTracked = wasKnownBeforeSnapshot(path, ctx)
        applyFileChange(ctx.filesChanged, path, 'created', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
        ctx.historyDirty = true
        const nowChange = ctx.filesChanged.get(path)
        if (ctx.filesChangedMeta && nowChange) {
          if (nowChange === 'modified' && prevChange === 'deleted') {
            const prevMeta = ctx.filesChangedMeta.get(path)
            const unread = !isLink && !isDerivedBuildArtifactPath(path) && (!wasTracked || Boolean(prevMeta?.unread_overwrite))
            ctx.filesChangedMeta.set(path, { source: 'snapshot', ...(unread ? { unread_overwrite: true } : {}) })
          } else {
            ctx.filesChangedMeta.set(path, { source: 'snapshot' })
          }
        }
      } else if (postEntry.mtimeMs !== preEntry.mtimeMs || postEntry.size !== preEntry.size || postEntry.link !== preEntry.link) {
        const wasTracked = wasKnownBeforeSnapshot(path, ctx)
        const prevMeta = ctx.filesChangedMeta?.get(path)
        applyFileChange(ctx.filesChanged, path, 'modified', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
        ctx.historyDirty = true
        const nowChange = ctx.filesChanged.get(path)
        if (ctx.filesChangedMeta && nowChange) {
          if (nowChange === 'created') {
            ctx.filesChangedMeta.set(path, { source: prevMeta?.source ?? 'snapshot' })
          } else {
            const unread = !isLink && !isDerivedBuildArtifactPath(path) && (!wasTracked || Boolean(prevMeta?.unread_overwrite))
            ctx.filesChangedMeta.set(path, { source: 'snapshot', ...(unread ? { unread_overwrite: true } : {}) })
          }
        }
        invalidateFileReadOnSnapshotChange(path, postEntry, preEntry, ctx)
      }
    }
  }
  if (pre.complete && post.complete) {
    for (const [path, preEntry] of pre.files) {
      if (!post.files.has(path) && !skip(path)) {
        if (preEntry.link !== undefined) (ctx.deletedLinkPaths ??= new Set()).add(path)
        applyFileChange(ctx.filesChanged, path, 'deleted', ctx.filesCreated, ctx.filesRead, ctx.createdMtimes)
        ctx.historyDirty = true
        if (ctx.filesChangedMeta) {
          if (ctx.filesChanged.has(path)) ctx.filesChangedMeta.set(path, { source: 'snapshot' })
          else ctx.filesChangedMeta.delete(path)
        }
      }
    }
  }
  if (newOutsideLinks.length > 0) {
    ctx.snapshotWarnings ??= []
    const w = newOutsideLinks.length + ' symbolic link(s) to outside write_root created or retargeted: ' + newOutsideLinks.slice(0, 3).join(', ')
      + (newOutsideLinks.length > 3 ? ' and ' + (newOutsideLinks.length - 3) + ' more' : '') + '; a later write through them is flagged'
    if (!ctx.snapshotWarnings.includes(w)) ctx.snapshotWarnings.push(w)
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
  // N16: mark the history dirty only when this read changes the recorded state.
  const fr = ctx?.filesRead
  const readState = () => JSON.stringify([normPath, realTarget].map(p => p === undefined
    ? null
    : [fr instanceof Map ? fr.get(p) ?? null : fr?.has(p) ?? null, ctx?.everReadPaths?.has(p) ?? null]))
  const before = readState()
  setReadEntry(fr, normPath, realTarget, { full, ...(mtimeMs !== undefined ? { mtimeMs } : {}) })
  if (ctx) {
    ctx.everReadPaths?.add(normPath)
    if (realTarget !== undefined) ctx.everReadPaths?.add(realTarget)
    if (readState() !== before) ctx.historyDirty = true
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

export async function checkWritableTarget(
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
          error: deps.execHostTool || deps.callHostTool
            ? 'Error: refusing to overwrite existing file ' + normPath + ' after a partial or truncated Read. Read the full file without offset/limit first, or use Edit.'
            : 'Error: refusing to overwrite existing file ' + normPath + ' after a partial or truncated read_file. Read the full file with read_file (no offset/limit) first, or use edit_file.',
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
  toolName: 'Read' | 'read_file' = 'Read',
): Promise<ToolRunDetailedResult> {
  if (deps.realPath) {
    const [realSpillDir, realTarget] = await Promise.all([deps.realPath(spillDir), deps.realPath(filePath)])
    if (!realSpillDir || !realTarget || !isWithinRoot(realTarget, realSpillDir)) {
      return {
        text: 'Error: refusing to read symlink escaping spill outputs directory: ' + filePath,
        executed: false,
        ok: false,
        toolName,
      }
    }
  }
  try {
    const raw = await deps.readFile(filePath)
    if (raw === '') {
      return { text: `[spill file ${filePath} is empty (0 lines)]`, executed: true, ok: true, toolName, readMeta: { filePath, isSpill: true } }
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
        toolName,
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
      toolName,
      readMeta: { filePath, sourceLines: totalLines, isSpill: true },
    }
  } catch (e) {
    return {
      text: 'Error: cannot read spill file ' + filePath + ': ' + message(e),
      executed: true,
      ok: false,
      toolName,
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
    const keepBefore = await ctx?.captureBefore?.(filePath)
    const r = await invokeHostTool(name, resolved, deps, { conversationId: ctx?.conversationId, cwd })
    if (r.ok) {
      keepBefore?.()
      recordChange(filePath, true, ctx)
      await refreshTrackedMtime(filePath, deps, 'edit', ctx)
    }
    return { text: r.text, executed: !r.denied, ok: r.ok, toolName: name }
  }

  if (name === 'Write') {
    const filePath = resolved.file_path as string
    const checked = await checkWritableTarget(filePath, cwd, deps, 'write', ctx)
    if ('error' in checked) return { text: checked.error, executed: false, ok: false, toolName: name }
    const keepBefore = await ctx?.captureBefore?.(filePath)
    const r = await invokeHostTool(name, resolved, deps, { conversationId: ctx?.conversationId, cwd })
    if (r.ok) {
      keepBefore?.()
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
      const post = await takeWriteRootSnapshot(root, deps, ctx)
      recordSnapshotDiff(pre, post, ctx)
      const rawBashCmd = checkCommand ?? String(resolved.command ?? '')
      if (commandMayWriteOutsideWriteRoot(rawBashCmd, cwd, root, ctx) && ctx) {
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

function validatePortableGlobPattern(tool: 'grep' | 'glob', pattern: string): string | undefined {
  if (/[{}\[\]]/.test(pattern)) {
    return `Error: ${tool}: { } and [ ] are not supported in glob patterns; use *, ? and **/ (one call per alternative)`
  }
  if (pattern.startsWith('/')) {
    return `Error: ${tool}: the glob pattern is relative to the searched folder; put the folder in path`
  }
  return undefined
}

async function runPortableSearch(
  tool: 'grep' | 'glob',
  args: Record<string, unknown>,
  cwd: string,
  deps: Deps,
  ctx?: ToolRunContext,
): Promise<ToolRunDetailedResult> {
  const fail = (text: string): ToolRunDetailedResult => ({ text, executed: false, ok: false, toolName: tool })

  if (typeof args.pattern !== 'string' || args.pattern === '') {
    return fail(`Error: ${tool} needs a string pattern`)
  }
  const pattern = args.pattern

  if (args.path !== undefined && typeof args.path !== 'string') {
    return fail(`Error: ${tool}: path must be a string`)
  }
  const rawPath = typeof args.path === 'string' && args.path !== '' ? args.path : undefined

  let grepGlob: string | undefined
  let ignoreCase = false
  let outputMode: 'files_with_matches' | 'content' | 'count' = 'files_with_matches'

  if (tool === 'grep') {
    if (args.glob !== undefined && typeof args.glob !== 'string') {
      return fail('Error: grep: glob must be a string')
    }
    if (typeof args.glob === 'string' && args.glob !== '') {
      grepGlob = args.glob
    }
    if (args.ignore_case !== undefined && typeof args.ignore_case !== 'boolean') {
      return fail('Error: grep: ignore_case must be a boolean')
    }
    ignoreCase = args.ignore_case === true
    if (
      args.output_mode !== undefined &&
      args.output_mode !== 'files_with_matches' &&
      args.output_mode !== 'content' &&
      args.output_mode !== 'count'
    ) {
      return fail('Error: grep: output_mode must be files_with_matches, content or count')
    }
    if (args.output_mode !== undefined) {
      outputMode = args.output_mode
    }
  }

  const globToValidate = tool === 'glob' ? pattern : grepGlob
  if (globToValidate !== undefined) {
    const globErr = validatePortableGlobPattern(tool, globToValidate)
    if (globErr) return fail(globErr)
  }

  let regex: RegExp | undefined
  if (tool === 'grep') {
    try {
      regex = new RegExp(pattern, ignoreCase ? 'i' : '')
    } catch (e) {
      return fail(`Error: grep: invalid regular expression: ${message(e)}`)
    }
  }

  const globRegex = globToValidate !== undefined ? globToRegex(globToValidate) : undefined
  const root = normalizePosix(ctx?.writeRoot ?? cwd)
  const target = rawPath !== undefined ? resolvePath(cwd, rawPath) : root

  if (!isWithinRoot(target, root)) {
    return fail(`Error: ${tool} searches only inside write_root ${root}; ${target} is outside`)
  }

  const denyRoots = await resolveDenyRoots(deps)
  const targetDeny = await checkReadDeny(target, deps, denyRoots)
  if (targetDeny) return fail(targetDeny)

  let targetStat: FsStat
  try {
    targetStat = await deps.statFile!(target)
  } catch {
    return fail(`Error: ${tool}: ${target} does not exist`)
  }
  if (isRefusedStatSentinel(targetStat)) {
    return fail(`Error: ${tool}: ${target} could not be read`)
  }

  if ((await checkReadOutsideRoot(target, root, deps)).outside) {
    return fail(`Error: ${tool} searches only inside write_root ${root}; ${target} is outside`)
  }

  if (targetStat.kind === 'file') {
    if (tool === 'glob') {
      return fail(`Error: glob: ${target} is not a folder`)
    }
  } else if (targetStat.kind !== 'dir') {
    return fail(`Error: ${tool}: ${target} is not a file or folder`)
  }

  const ignorePatterns = [
    ...DEFAULT_SNAPSHOT_IGNORES,
    ...(deps.snapshotIgnore ?? []),
    ...(ctx?.snapshotIgnore ?? []),
  ]
  const isIgnored = buildSnapshotIgnoreMatcher(ignorePatterns)
  const targetRelFromRoot = target === root
    ? ''
    : root === '/'
      ? target.slice(1)
      : target.slice(root.length + 1)
  const targetName = target === '/' ? '' : target.slice(target.lastIndexOf('/') + 1)
  const applyIgnore = !(target !== root && isIgnored(targetRelFromRoot, targetName))

  const maxEntries = deps.snapshotMaxEntries ?? DEFAULT_SNAPSHOT_MAX_ENTRIES
  let seenEntries = 0
  let stopLine: string | undefined
  let unreadableDirs = 0
  let skippedFiles = 0
  let totalBytesRead = 0

  const grepResults: string[] = []
  let grepExtra = 0
  const globMatches: string[] = []

  const processGrepFile = async (filePath: string, relFromTarget: string, listedSize: number): Promise<boolean> => {
    if (globRegex && !globRegex.test(relFromTarget)) return true
    if (deps.signal?.aborted) {
      stopLine = '[search aborted]'
      return false
    }
    if (totalBytesRead >= PORTABLE_GREP_MAX_TOTAL_BYTES) {
      stopLine = '[search stopped after reading 32 MiB; give a narrower path or glob]'
      return false
    }
    if (listedSize > PORTABLE_GREP_MAX_FILE_BYTES) {
      skippedFiles++
      return true
    }
    let text: string
    try {
      text = await deps.readFile(filePath)
    } catch {
      skippedFiles++
      return true
    }
    const bytes = utf8ByteLength(text)
    totalBytesRead += bytes
    if (bytes > PORTABLE_GREP_MAX_FILE_BYTES || text.includes('\0')) {
      skippedFiles++
      return true
    }
    const lines = text === ''
      ? []
      : (text.endsWith('\n') ? text.slice(0, -1) : text)
          .split('\n')
          .map(l => (l.endsWith('\r') ? l.slice(0, -1) : l))

    let fileMatches = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      const matchSlice = line.length > PORTABLE_GREP_MATCH_WINDOW_CHARS
        ? line.slice(0, PORTABLE_GREP_MATCH_WINDOW_CHARS)
        : line
      if (!regex!.test(matchSlice)) continue

      if (outputMode === 'files_with_matches') {
        if (grepResults.length < PORTABLE_SEARCH_MAX_RESULTS) grepResults.push(filePath)
        else grepExtra++
        break
      }
      if (outputMode === 'content') {
        if (grepResults.length < PORTABLE_SEARCH_MAX_RESULTS) {
          const shown = line.length > PORTABLE_GREP_MAX_LINE_CHARS
            ? line.slice(0, PORTABLE_GREP_MAX_LINE_CHARS) + '...'
            : line
          grepResults.push(`${filePath}:${i + 1}:${shown}`)
        } else {
          grepExtra++
        }
      } else {
        fileMatches++
      }
    }
    if (outputMode === 'count' && fileMatches > 0) {
      if (grepResults.length < PORTABLE_SEARCH_MAX_RESULTS) grepResults.push(`${filePath}:${fileMatches}`)
      else grepExtra++
    }
    return true
  }

  if (targetStat.kind === 'file') {
    await processGrepFile(target, targetName, targetStat.size)
  } else {
    const queue: { dir: string; relTarget: string; relRoot: string }[] = [
      { dir: target, relTarget: '', relRoot: targetRelFromRoot },
    ]
    outer: while (queue.length > 0) {
      if (deps.signal?.aborted) {
        stopLine = '[search aborted]'
        break
      }
      const { dir, relTarget, relRoot } = queue.shift()!
      let realDir: string | undefined
      if (denyRoots.length > 0 && deps.realPath) {
        try {
          realDir = await deps.realPath(dir)
        } catch {
          realDir = undefined
        }
      }
      if (denyRoots.length > 0 && matchDenyRoot(denyRoots, dir, realDir) !== undefined) {
        continue
      }
      let entries: FsDirEntry[]
      try {
        entries = await deps.listDir!(dir)
      } catch {
        unreadableDirs++
        continue
      }
      const kept: { ent: FsDirEntry; childPath: string; childRelTarget: string; childRelRoot: string }[] = []
      const sorted = entries
        .filter(ent => ent.name !== '.' && ent.name !== '..')
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      for (const ent of sorted) {
        const childRelRoot = relRoot ? relRoot + '/' + ent.name : ent.name
        if (applyIgnore && isIgnored(childRelRoot, ent.name)) continue
        const childPath = dir === '/' ? '/' + ent.name : dir + '/' + ent.name
        if (denyRoots.length > 0) {
          const realChild = realDir !== undefined ? (realDir === '/' ? '/' + ent.name : realDir + '/' + ent.name) : undefined
          if (matchDenyRoot(denyRoots, childPath, realChild) !== undefined) continue
        }
        const childRelTarget = relTarget ? relTarget + '/' + ent.name : ent.name
        kept.push({ ent, childPath, childRelTarget, childRelRoot })
      }
      if (seenEntries + kept.length > maxEntries) {
        stopLine = `[search stopped after ${seenEntries} entries; give a narrower path]`
        queue.length = 0
        break
      }
      seenEntries += kept.length
      const plainDirs: { dir: string; relTarget: string; relRoot: string }[] = []
      const hiddenDirs: { dir: string; relTarget: string; relRoot: string }[] = []
      for (const { ent, childPath, childRelTarget, childRelRoot } of kept) {
        if (ent.isLink) continue
        if (ent.kind === 'dir') {
          ;(ent.name.startsWith('.') ? hiddenDirs : plainDirs).push({
            dir: childPath,
            relTarget: childRelTarget,
            relRoot: childRelRoot,
          })
        } else if (ent.kind === 'file') {
          if (tool === 'glob') {
            if (globRegex!.test(childRelTarget)) globMatches.push(childPath)
          } else {
            const cont = await processGrepFile(childPath, childRelTarget, ent.size)
            if (!cont) break outer
          }
        }
      }
      queue.push(...plainDirs, ...hiddenDirs)
    }
  }

  let outLines: string[]
  let extra = 0
  if (tool === 'glob') {
    globMatches.sort()
    const shown = globMatches.slice(0, PORTABLE_SEARCH_MAX_RESULTS)
    extra = globMatches.length - shown.length
    outLines = shown.length > 0 ? shown : ['No files']
  } else {
    extra = grepExtra
    outLines = grepResults.length > 0 ? grepResults : ['No matches']
  }

  if (extra > 0) {
    outLines.push(
      tool === 'grep'
        ? `[${extra} more not shown; give a narrower path, glob or pattern]`
        : `[${extra} more not shown; give a narrower path or pattern]`,
    )
  }
  if (stopLine) outLines.push(stopLine)
  if (unreadableDirs > 0) outLines.push(`[${unreadableDirs} folder(s) could not be read]`)
  if (tool === 'grep' && skippedFiles > 0) {
    outLines.push(`[${skippedFiles} file(s) skipped: larger than 1 MiB, binary or unreadable]`)
  }

  return { text: outLines.join('\n'), executed: true, ok: true, toolName: tool }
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
      const spillCheck = isConvSpillPath(path, cwd, deps, ctx?.conversationId)
      if (spillCheck.inside) return await readSpillInPlugin(path, spillCheck.spillDir, args, deps, 'read_file')
      const denyErr = await checkReadDeny(path, deps)
      if (denyErr) return { text: denyErr, executed: false, ok: false, toolName: name }
      // null counts as absent: OpenAI-format models often send null for an unused optional parameter.
      const ranged = (args.offset !== undefined && args.offset !== null) || (args.limit !== undefined && args.limit !== null)
      try {
        const text = await deps.readFile(path)
        const realTarget = deps.realPath ? await deps.realPath(path) : path
        let mtimeMs: number | undefined
        if (deps.statFile) {
          try { mtimeMs = (await deps.statFile(path, { resolve: true })).mtimeMs } catch { /* ignore */ }
        }
        const sourceLines = countFileLines(text)
        const isFull = !ranged && text.length <= MAX_TOOL_OUTPUT_CHARS
        recordRead(path, realTarget, isFull, mtimeMs, ctx)
        if (!ranged) return { text, executed: true, ok: true, toolName: name, readMeta: { filePath: path, sourceLines } }
        const lines = splitOutputLines(text)
        const total = lines.length
        const startLine = typeof args.offset === 'number' && args.offset >= 1 ? Math.floor(args.offset) : 1
        const limit = typeof args.limit === 'number' && args.limit >= 1 ? Math.floor(args.limit) : undefined
        const readMeta = { filePath: path, sourceLines }
        if (total === 0) return { text: `[file ${path} is empty (0 lines)]`, executed: true, ok: true, toolName: name, readMeta }
        if (startLine > total) {
          return { text: `[offset ${startLine} is past end of file ${path} (${total} lines)]`, executed: true, ok: true, toolName: name, readMeta }
        }
        const endLine = limit !== undefined ? Math.min(total, startLine - 1 + limit) : total
        return {
          text: `[file ${path}: lines ${startLine}-${endLine} of ${total}]\n${lines.slice(startLine - 1, endLine).join('\n')}`,
          executed: true,
          ok: true,
          toolName: name,
          readMeta,
        }
      } catch (e) {
        return { text: 'Error: cannot read ' + path + ': ' + message(e), executed: true, ok: false, toolName: name }
      }
    }
    case 'grep':
    case 'glob':
      if (!portableSearchAvailable(deps)) return { text: 'Error: unknown tool ' + name, executed: false, ok: false, toolName: name }
      return await runPortableSearch(name, args, cwd, deps, ctx)
    case 'write_file': {
      const missing = need('path', 'content')
      if (missing) return { text: 'Error: write_file needs a string ' + missing, executed: false, ok: false, toolName: name }
      const path = resolvePath(cwd, s('path'))
      const checked = await checkWritableTarget(path, cwd, deps, 'write', ctx)
      if ('error' in checked) return { text: checked.error, executed: false, ok: false, toolName: name }
      const keepBefore = await ctx?.captureBefore?.(path)
      try { await deps.writeFile(path, s('content')) } catch (e) { return { text: 'Error: cannot write ' + path + ': ' + message(e), executed: true, ok: false, toolName: name } }
      keepBefore?.()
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
      const keepBefore = await ctx?.captureBefore?.(path)
      try { await deps.writeFile(path, text.slice(0, at) + s('new_string') + text.slice(at + old.length)) } catch (e) { return { text: 'Error: cannot write ' + path + ': ' + message(e), executed: true, ok: false, toolName: name } }
      keepBefore?.()
      recordChange(path, true, ctx)
      await refreshTrackedMtime(path, deps, 'edit', ctx)
      return { text: 'Edited ' + path, executed: true, ok: true, toolName: name }
    }
    case 'shell': {
      if (deps.shellRefusal) {
        return { text: deps.shellRefusal, executed: false, ok: false, toolName: name }
      }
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
        const post = await takeWriteRootSnapshot(root, deps, ctx)
        recordSnapshotDiff(pre, post, ctx)
        if (commandMayWriteOutsideWriteRoot(cmd, cwd, root, ctx) && ctx) {
          ctx.possibleOutsideWrite = true
          ctx.outsideWriteCommands ??= []
          ctx.outsideWriteCommands.push(cmd)
        }
        return { text: 'exit code: ' + r.exitCode + '\nstdout:\n' + r.stdout + '\nstderr:\n' + r.stderr, executed: true, ok: r.exitCode === 0, toolName: name }
      } catch (e) {
        const post = await takeWriteRootSnapshot(root, deps, ctx)
        recordSnapshotDiff(pre, post, ctx)
        if (commandMayWriteOutsideWriteRoot(cmd, cwd, root, ctx) && ctx) {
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
    return await guardToolRun(call, cwd, mode, ctx, () => runDetailed(call, cwd, deps, mode, ctx))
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
