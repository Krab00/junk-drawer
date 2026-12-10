import { SHELL_DEFAULT_TIMEOUT_S, SHELL_MAX_TIMEOUT_S } from './contract'
import type { AgentMode, Deps, ToolCall, ToolSchema } from './contract'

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

const HOST_TOOL_NAMES = new Set(HOST_TOOL_PROPS.keys())
const READ_ONLY_HOST_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ask_caller'])
const READ_ONLY_PORTABLE_TOOLS = new Set(['read_file', 'ask_caller'])

export function toolSchemas(deps: Deps, mode: AgentMode = 'write'): ToolSchema[] {
  if (deps.callHostTool) {
    return HOST_TOOL_SCHEMAS.filter(s => {
      const name = s.function.name
      if (mode === 'read_only' && !READ_ONLY_HOST_TOOLS.has(name)) return false
      if (name !== 'ask_caller' && deps.hostTools !== undefined && !deps.hostTools.includes(name)) return false
      return true
    })
  }
  return mode === 'read_only'
    ? TOOL_SCHEMAS.filter(s => READ_ONLY_PORTABLE_TOOLS.has(s.function.name))
    : TOOL_SCHEMAS
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const normDir = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'"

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

// Pick only declared HOST_TOOL_SCHEMAS fields for a host tool and check primitive types.
export function pickHostToolArgs(
  name: string,
  args: Record<string, unknown>,
): { args: Record<string, unknown> } | { error: string } {
  const props = HOST_TOOL_PROPS.get(name)
  if (!props) return { error: 'Error: unknown tool ' + name }
  const out: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries(props)) {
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

async function runHost(name: string, args: Record<string, unknown>, cwd: string, deps: Deps, mode: AgentMode): Promise<string> {
  if (name === 'ask_caller') return 'Error: ask_caller is handled by the agent loop, not by runTool'
  if (!HOST_TOOL_NAMES.has(name)) return 'Error: unknown tool ' + name
  if (deps.hostTools !== undefined && !deps.hostTools.includes(name)) return 'Error: tool ' + name + ' is not enabled'
  if (mode === 'read_only' && !READ_ONLY_HOST_TOOLS.has(name)) {
    return 'Error: tool ' + name + ' is not allowed in read_only mode'
  }
  const need = (...fields: string[]) => fields.find(f => typeof args[f] !== 'string' || args[f] === '')
  switch (name) {
    case 'Read':
      if (need('file_path')) return 'Error: Read needs a non-empty string file_path'
      break
    case 'Edit': {
      const missing = need('file_path', 'old_string')
      if (missing) return 'Error: Edit needs a non-empty string ' + missing
      if (typeof args.new_string !== 'string') return 'Error: Edit needs a string new_string'
      break
    }
    case 'Write':
      if (need('file_path')) return 'Error: Write needs a non-empty string file_path'
      if (typeof args.content !== 'string') return 'Error: Write needs a string content'
      break
    case 'Grep':
    case 'Glob':
      if (need('pattern')) return 'Error: ' + name + ' needs a non-empty string pattern'
      break
    case 'Bash':
      if (need('command')) return 'Error: Bash needs a non-empty string command'
      if (args.timeout !== undefined && (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0)) {
        return 'Error: timeout must be a positive number of milliseconds'
      }
      break
  }

  const picked = pickHostToolArgs(name, args)
  if ('error' in picked) return picked.error
  const resolved = picked.args

  if (typeof resolved.file_path === 'string') {
    resolved.file_path = resolvePath(cwd, resolved.file_path)
  }
  if (name === 'Grep' || name === 'Glob') {
    if (resolved.path === '') delete resolved.path
    else if (typeof resolved.path === 'string') resolved.path = resolvePath(cwd, resolved.path)
    if (resolved.path === undefined && normDir(cwd) !== normDir(deps.sessionCwd)) {
      resolved.path = normDir(cwd)
    }
  }
  if (name === 'Bash') {
    if (typeof resolved.timeout === 'number') {
      resolved.timeout = Math.min(resolved.timeout, SHELL_MAX_TIMEOUT_S * 1000)
    }
    if (normDir(cwd) !== normDir(deps.sessionCwd)) {
      resolved.command = 'cd ' + shellQuote(normDir(cwd)) + ' && ' + (resolved.command as string)
    }
  }
  return await deps.callHostTool!(name, resolved)
}

async function run(call: ToolCall, cwd: string, deps: Deps, mode: AgentMode): Promise<string> {
  const name = call.function.name
  let args: Record<string, unknown>
  try {
    args = JSON.parse(call.function.arguments)
  } catch {
    return 'Error: the arguments of ' + name + ' are not valid JSON'
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'Error: the arguments of ' + name + ' must be a JSON object'
  if (deps.callHostTool) return await runHost(name, args, cwd, deps, mode)

  if (mode === 'read_only' && !READ_ONLY_PORTABLE_TOOLS.has(name)) {
    return 'Error: tool ' + name + ' is not allowed in read_only mode'
  }
  const need = (...fields: string[]) => fields.find(f => typeof args[f] !== 'string')
  const s = (f: string) => args[f] as string

  switch (name) {
    case 'read_file': {
      if (need('path')) return 'Error: read_file needs a string path'
      const path = resolvePath(cwd, s('path'))
      try { return await deps.readFile(path) } catch (e) { return 'Error: cannot read ' + path + ': ' + message(e) }
    }
    case 'write_file': {
      const missing = need('path', 'content')
      if (missing) return 'Error: write_file needs a string ' + missing
      const path = resolvePath(cwd, s('path'))
      try { await deps.writeFile(path, s('content')) } catch (e) { return 'Error: cannot write ' + path + ': ' + message(e) }
      return 'Wrote ' + s('content').length + ' characters to ' + path
    }
    case 'edit_file': {
      const missing = need('path', 'old_string', 'new_string')
      if (missing) return 'Error: edit_file needs a string ' + missing
      const old = s('old_string')
      if (!old) return 'Error: old_string must not be empty'
      const path = resolvePath(cwd, s('path'))
      let text: string
      try { text = await deps.readFile(path) } catch (e) { return 'Error: cannot read ' + path + ': ' + message(e) }
      const at = text.indexOf(old)
      if (at === -1) return 'Error: old_string not found in ' + path
      if (text.indexOf(old, at + 1) !== -1) return 'Error: old_string occurs more than once in ' + path + '; give more context'
      try { await deps.writeFile(path, text.slice(0, at) + s('new_string') + text.slice(at + old.length)) } catch (e) { return 'Error: cannot write ' + path + ': ' + message(e) }
      return 'Edited ' + path
    }
    case 'shell': {
      if (need('command')) return 'Error: shell needs a string command'
      let seconds = SHELL_DEFAULT_TIMEOUT_S
      if (args.timeout_s !== undefined) {
        const t = args.timeout_s
        if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0) return 'Error: timeout_s must be a positive number of seconds'
        seconds = Math.min(t, SHELL_MAX_TIMEOUT_S)
      }
      try {
        const r = await deps.exec(s('command'), { cwd, timeoutMs: seconds * 1000 })
        return 'exit code: ' + r.exitCode + '\nstdout:\n' + r.stdout + '\nstderr:\n' + r.stderr
      } catch (e) {
        return 'Error: the shell command failed: ' + message(e)
      }
    }
    case 'ask_caller':
      return 'Error: ask_caller is handled by the agent loop, not by runTool'
    default:
      return 'Error: unknown tool ' + name
  }
}

// Runs one tool call (not ask_caller: the loop handles it) and returns the text for the role:tool message.
// Never throws: every failure is returned as text. The loop, not runTool, applies truncateToolOutput.
export async function runTool(call: ToolCall, cwd: string, deps: Deps, mode: AgentMode = 'write'): Promise<string> {
  try {
    return await run(call, cwd, deps, mode)
  } catch (e) {
    return 'Error: ' + message(e)
  }
}
