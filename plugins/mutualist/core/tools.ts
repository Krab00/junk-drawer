import { SHELL_DEFAULT_TIMEOUT_S, SHELL_MAX_TIMEOUT_S } from './contract'
import type { Deps, ToolCall, ToolSchema } from './contract'

function schema(name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolSchema {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } }
}
const str = (description: string) => ({ type: 'string', description })

// The five agent tools: read_file, write_file, edit_file, shell, ask_caller (OpenAI function format).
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
  schema('ask_caller', 'Ask the calling agent a question and wait for its answer. Use only when you cannot proceed.', {
    question: str('The question'),
  }, ['question']),
]

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const resolve = (cwd: string, path: string) => (path.startsWith('/') ? path : cwd.replace(/\/+$/, '') + '/' + path)

async function run(call: ToolCall, cwd: string, deps: Deps): Promise<string> {
  const name = call.function.name
  let args: Record<string, unknown>
  try {
    args = JSON.parse(call.function.arguments)
  } catch {
    return 'Error: the arguments of ' + name + ' are not valid JSON'
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return 'Error: the arguments of ' + name + ' must be a JSON object'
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
export async function runTool(call: ToolCall, cwd: string, deps: Deps): Promise<string> {
  try {
    return await run(call, cwd, deps)
  } catch (e) {
    return 'Error: ' + message(e)
  }
}
