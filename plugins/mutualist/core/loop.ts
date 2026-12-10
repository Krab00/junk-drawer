import type { AgentInput, Config, Deps, ToolOutcome } from './contract'

export const SYSTEM_PROMPT = ''

// One tool call: checks the input, loads or creates the history, runs the request / tool loop, saves the history.
export async function runAgent(input: AgentInput, config: Config, deps: Deps): Promise<ToolOutcome> {
  throw new Error('not implemented')
}
