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

const HOST_TOOL_NAMES = new Set(['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'])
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
const resolve = (cwd: string, path: string) => {
  if (path.startsWith('/')) return path
  const base = normDir(cwd)
  if (path === '.' || path === './') return base
  const clean = path.startsWith('./') ? path.slice(2) : path
  return base === '/' ? '/' + clean : base + '/' + clean
}

async function runHost(name: string, args: Record<string, unknown>, cwd: string, deps: Deps, mode: AgentMode): Promise<string> {
  if (name === 'ask_caller') return 'Error: ask_caller is handled by the agent loop, not by runTool'
  if (!HOST_TOOL_NAMES.has(name)) return 'Error: unknown tool ' + name
  if (deps.hostTools !== undefined && !deps.hostTools.includes(name)) return 'Error: tool ' + name + ' is not enabled'
  if (mode === 'read_only' && !READ_ONLY_HOST_TOOLS.has(name)) {
    return 'Error: tool ' + name + ' is not allowed in read_only mode'
  }
  const need = (...fields: string[]) => fields.find(f => typeof args[f] !== 'string' || args[f] === '')
  const resolved: Record<string, unknown> = { ...args }
  delete resolved.tool
  delete resolved.tool_use_id
  delete resolved.consent
  delete resolved.agentId

  switch (name) {
    case 'Read': {
      if (need('file_path')) return 'Error: Read needs a non-empty string file_path'
      resolved.file_path = resolve(cwd, args.file_path as string)
      break
    }
    case 'Edit': {
      const missing = need('file_path', 'old_string')
      if (missing) return 'Error: Edit needs a non-empty string ' + missing
      if (typeof args.new_string !== 'string') return 'Error: Edit needs a string new_string'
      resolved.file_path = resolve(cwd, args.file_path as string)
      break
    }
    case 'Write': {
      if (need('file_path')) return 'Error: Write needs a non-empty string file_path'
      if (typeof args.content !== 'string') return 'Error: Write needs a string content'
      resolved.file_path = resolve(cwd, args.file_path as string)
      break
    }
    case 'Grep':
    case 'Glob': {
      if (need('pattern')) return 'Error: ' + name + ' needs a non-empty string pattern'
      if (args.path !== undefined) {
        if (typeof args.path !== 'string') return 'Error: ' + name + ' path must be a string'
        if (args.path === '') delete resolved.path
        else resolved.path = resolve(cwd, args.path)
      }
      if (resolved.path === undefined && normDir(cwd) !== normDir(deps.sessionCwd)) {
        resolved.path = normDir(cwd)
      }
      break
    }
    case 'Bash': {
      if (need('command')) return 'Error: Bash needs a non-empty string command'
      if (args.timeout !== undefined) {
        if (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0) {
          return 'Error: timeout must be a positive number of milliseconds'
        }
        resolved.timeout = Math.min(args.timeout, SHELL_MAX_TIMEOUT_S * 1000)
      }
      if (normDir(cwd) !== normDir(deps.sessionCwd)) {
        resolved.command = 'cd ' + shellQuote(normDir(cwd)) + ' && ' + (args.command as string)
      }
      break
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
      const path = resolve(cwd, s('path'))
      try { return await deps.readFile(path) } catch (e) { return 'Error: cannot read ' + path + ': ' + message(e) }
    }
    case 'write_file': {
      const missing = need('path', 'content')
      if (missing) return 'Error: write_file needs a string ' + missing
      const path = resolve(cwd, s('path'))
      try { await deps.writeFile(path, s('content')) } catch (e) { return 'Error: cannot write ' + path + ': ' + message(e) }
      return 'Wrote ' + s('content').length + ' characters to ' + path
    }
    case 'edit_file': {
      const missing = need('path', 'old_string', 'new_string')
      if (missing) return 'Error: edit_file needs a string ' + missing
      const old = s('old_string')
      if (!old) return 'Error: old_string must not be empty'
      const path = resolve(cwd, s('path'))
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
