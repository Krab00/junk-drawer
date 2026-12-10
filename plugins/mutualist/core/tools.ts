import type { Deps, ToolCall, ToolSchema } from './contract'

// The five agent tools: read_file, write_file, edit_file, shell, ask_caller (OpenAI function format).
export const TOOL_SCHEMAS: ToolSchema[] = []

// Runs one tool call (not ask_caller: the loop handles it) and returns the text for the role:tool message.
// Never throws: every failure is returned as text.
export async function runTool(call: ToolCall, cwd: string, deps: Deps): Promise<string> {
  throw new Error('not implemented')
}
