// Shared contract of the mutualist core. Plain TypeScript: no host API, no Node module.
// The core gets every effect through Deps; a host adapter (hosts/<host>/) builds Deps from its own API.

export const TOOL_NAME = 'Agent'
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const MAX_REQUESTS = 50 // model requests per tool call
export const MAX_ATTEMPTS = 5 // HTTP attempts per model request
export const RETRY_STATUSES = [429, 503, 504, 529]
export const REQUEST_TIMEOUT_MS = 600_000
export const MAX_TOOL_OUTPUT_CHARS = 30_000
export const MAX_BODY_BYTES = 1_000_000
export const SHELL_DEFAULT_TIMEOUT_S = 120
export const SHELL_MAX_TIMEOUT_S = 600

// JSON schema of the tool input, registered by the host.
export const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'The task, or the answer to the question of a needs_input result' },
    mutualist_id: { type: 'string', description: 'Continue this conversation (from an earlier result)' },
    model: { type: 'string', description: 'Model id for this call (default: the configured model)' },
    cwd: { type: 'string', description: 'Working directory for relative paths and the shell (default: the session directory)' },
  },
  required: ['prompt'],
} as const

// Tool input as the host hands it over. Values are unchecked: runAgent checks their types.
export interface AgentInput {
  prompt: string
  mutualist_id?: string
  model?: string
  cwd?: string
}

// One endpoint's connection settings.
export interface Config {
  baseUrl: string // may end with '/'; the request URL is <baseUrl without trailing slashes>/chat/completions
  apiKey: string // '' = no Authorization header
  model: string // the endpoint's model
}

export const DEFAULT_ENDPOINT = 'default' // the name of the /config endpoint

export interface Endpoint extends Config {
  name: string
}

// What the host hands over: the /config endpoint (fields '' when unset) and the endpoints file path ('' or absent = none).
// The file holds { "endpoints": [ { "name", "base_url", "model", "api_key"? } ] } and is read through Deps.readFile.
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

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface Deps {
  fetch(url: string, init: FetchInit): Promise<HttpResponse> // rejects on a network error or timeout
  sleep(ms: number): Promise<void>
  readFile(path: string): Promise<string> // absolute path; rejects when missing or unreadable
  writeFile(path: string, text: string): Promise<void> // absolute path; creates missing parent folders
  exec(command: string, opts: { cwd: string; timeoutMs: number }): Promise<ExecResult> // bash -c; rejects on timeout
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
export interface AssistantMessage { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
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
}

// History file <dataDir>/conversations/<id>.json
export interface History {
  endpoint: string // the NAME of the endpoint that serves the conversation; never a URL or key
  model: string
  cwd: string
  messages: Message[]
  pending_tool_call_id?: string // set while an ask_caller question waits for the caller's answer
}

// The JSON text of a successful tool result.
export type TurnResult =
  | { status: 'done'; mutualist_id: string; endpoint: string; result: string }
  | { status: 'needs_input'; mutualist_id: string; endpoint: string; question: string }
  | { status: 'incomplete'; mutualist_id: string; endpoint: string; result: string }

// What the tool returns to the host: result = JSON.stringify(TurnResult), or deny = an error text.
export type ToolOutcome = { result: string } | { deny: string }
