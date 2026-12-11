// Shared contract of the mutualist core. Plain TypeScript: no host API, no Node module.
// The core gets every effect through Deps; a host adapter (hosts/<host>/) builds Deps from its own API.

export const TOOL_NAME = 'Agent'
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const MAX_REQUESTS = 50 // model requests per tool call
export const MAX_ATTEMPTS = 5 // HTTP attempts per model request
export const RETRY_STATUSES = [429, 503, 529]
export const MAX_INLINE_RETRY_AFTER_S = 3
export const REQUEST_TIMEOUT_MS = 600_000
export const MAX_TOOL_OUTPUT_CHARS = 30_000
export const MAX_BODY_BYTES = 1_000_000
export const SHELL_DEFAULT_TIMEOUT_S = 120
export const SHELL_MAX_TIMEOUT_S = 600
export const MAX_DESCRIPTION_CHARS = 4096

export const RUNNER_KINDS = ['builtin', 'opencode', 'pi'] as const
export type RunnerKind = (typeof RUNNER_KINDS)[number]
export const AGENT_MODES = ['read_only', 'write'] as const
export type AgentMode = (typeof AGENT_MODES)[number]
export const REASONING_LEVELS = ['off', 'low', 'medium', 'high'] as const
export type ReasoningLevel = (typeof REASONING_LEVELS)[number]

// JSON schema of the tool input, registered by the host.
export const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'The task, or the answer to the question of a needs_input result' },
    mutualist_id: { type: 'string', description: 'Continue this conversation (from an earlier result)' },
    model: { type: 'string', description: 'Model id for this call (default: the configured model)' },
    cwd: { type: 'string', description: 'Working directory for relative paths and the shell (default: the session directory)' },
    write_root: { type: 'string', description: 'Directory tree that Edit and Write are confined to (default: cwd)' },
    mode: { type: 'string', enum: ['read_only', 'write'], description: 'Tool access mode: read_only allows only read/search/ask_caller; write (default) allows edits and commands too (persisted across continuations)' },
    reasoning: { type: 'string', enum: ['off', 'low', 'medium', 'high'], description: 'Reasoning effort level passed to compatible endpoints (off | low | medium | high)' },
    max_output_tokens: { type: 'integer', minimum: 1, description: 'Maximum output tokens per model response' },
  },
  required: ['prompt'],
} as const

// Tool input as the host hands it over. Values are unchecked: runAgent checks their types.
export interface AgentInput {
  prompt: string
  mutualist_id?: string
  model?: string
  cwd?: string
  write_root?: string
  mode?: AgentMode
  reasoning?: ReasoningLevel
  max_output_tokens?: number
}

// One endpoint's connection settings.
export interface Config {
  baseUrl: string // may end with '/'; the request URL is <baseUrl without trailing slashes>/chat/completions
  apiKey: string // '' = no Authorization header
  model: string // the endpoint's model
  runner?: RunnerKind
  command?: string
  args?: string[]
}

export const DEFAULT_ENDPOINT = 'default' // the name of the /config endpoint

export interface Endpoint extends Config {
  name: string
}

// What the host hands over: the /config endpoint (fields '' when unset) and the endpoints file path ('' or absent = none).
// The file holds { "endpoints": [ { "name", "model", "base_url"?, "api_key"?, "runner"?, "command"?, "args"? } ] } and is read through Deps.readFile.
export interface Settings extends Config {
  endpointsFile?: string
}

export interface HttpResponse {
  status: number
  ok: boolean
  headers: Record<string, string> // lower-case names
  text: string
}

export interface FetchInit {
  method: 'POST'
  headers: Record<string, string> // lower-case names: 'content-type', and 'authorization' when apiKey is set
  body: string
  timeoutMs: number // REQUEST_TIMEOUT_MS
}

export type FetchStreamResult = AsyncIterable<string> & { readonly result: Promise<HttpResponse> }

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface FileChange {
  path: string
  change: 'created' | 'modified' | 'deleted'
}

export interface Deps {
  fetch(url: string, init: FetchInit): Promise<HttpResponse> // rejects on a network error or timeout
  fetchStream?: (url: string, init: FetchInit) => FetchStreamResult
  sleep(ms: number): Promise<void>
  readFile(path: string): Promise<string> // absolute path; rejects when missing or unreadable
  writeFile(path: string, text: string): Promise<void> // absolute path; creates missing parent folders
  fileExists?: (path: string) => Promise<boolean>
  realPath?: (path: string) => Promise<string | undefined>
  exec(command: string, opts: { cwd: string; timeoutMs: number }): Promise<ExecResult> // bash -c; rejects on timeout
  execArgv?: (argv: string[], opts: { cwd: string; timeoutMs: number }) => Promise<ExecResult>
  callHostTool?: (name: string, input: Record<string, unknown>) => Promise<string>
  execHostTool?: (
    name: string,
    input: Record<string, unknown>,
    opts?: { outsideWriteRoot?: boolean; conversationId?: string },
  ) => Promise<{ text: string; ok: boolean }>
  probeHostTools?: (tools: readonly string[]) => Promise<readonly string[]>
  hostTools?: readonly string[]
  onConversationUpdate?: (info: { id: string; saved: boolean; filesChanged: FileChange[] }) => void
  newId(): string // a fresh random id that matches ID_PATTERN
  dataDir: string // the plugin's data folder; histories live in <dataDir>/conversations/<id>.json
  sessionCwd: string // default working directory
  signal?: { readonly aborted: boolean } // the host's abort signal; once aborted, no further request is sent
}

// OpenAI chat/completions messages.
export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
export interface SystemMessage { role: 'system'; content: string }
export interface UserMessage { role: 'user'; content: string }
export interface AssistantMessage {
  role: 'assistant'
  content: string | null
  tool_calls?: ToolCall[]
  reasoning_content?: string
}
export interface ToolMessage { role: 'tool'; tool_call_id: string; content: string }
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage

export interface ToolSchema {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface ChatRequest {
  model: string
  messages: Message[]
  tools: ToolSchema[]
  max_tokens?: number
  reasoning_effort?: Exclude<ReasoningLevel, 'off'>
  stream?: boolean
}

// History file <dataDir>/conversations/<id>.json
export interface History {
  endpoint: string // the NAME of the endpoint that serves the conversation; never a URL or key
  model: string
  cwd: string
  write_root?: string
  mode?: AgentMode
  files_read?: string[]
  files_created?: string[]
  messages: Message[]
  pending_tool_call_id?: string // set while an ask_caller question waits for the caller's answer
  runner?: RunnerKind
  runner_session_id?: string
}

export interface Usage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

export interface Timing {
  wall_ms: number
  first_token_ms?: number
  tokens_per_s?: number
}

export interface TurnMeta {
  runner: RunnerKind
  model: string
  mode: AgentMode
  mode_changed?: string
  files_changed: FileChange[]
  steps: number
  requests: number
  usage: Usage
  timing: Timing
  served_by?: string
  retry_after_s?: number
}

// The JSON text of a successful tool result.
export type TurnResult = TurnMeta & (
  | { status: 'done'; mutualist_id: string; endpoint: string; result: string }
  | { status: 'needs_input'; mutualist_id: string; endpoint: string; question: string }
  | { status: 'incomplete'; mutualist_id: string; endpoint: string; result: string }
)

// What the tool returns to the host: result = JSON.stringify(TurnResult), or deny = an error text.
export type ToolOutcome = { result: string } | { deny: string }
