import type { Deps, ToolCall, ToolSchema } from './contract'

// PLACEHOLDER bodies (slice B replaces them).

// The five agent tools: read_file, write_file, edit_file, shell, ask_caller (OpenAI function format).
export const TOOL_SCHEMAS: ToolSchema[] = ['read_file', 'write_file', 'edit_file', 'shell', 'ask_caller'].map(name => ({
  type: 'function' as const,
  function: { name, description: name, parameters: { type: 'object', properties: {} } },
}))

// Runs one tool call (not ask_caller: the loop handles it) and returns the text for the role:tool message.
// Never throws: every failure is returned as text. The loop, not runTool, applies truncateToolOutput.
export async function runTool(call: ToolCall, cwd: string, deps: Deps): Promise<string> {
  return 'not implemented: ' + call.function.name
}
