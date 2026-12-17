// Shared contract of the mutualist core. Plain TypeScript: no host API, no Node module.
// The core gets every effect through Deps; a host adapter (hosts/<host>/) builds Deps from its own API.

export const TOOL_NAME = 'Agent'
export const DOCTOR_TOOL_NAME = 'Doctor'
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const MAX_REQUESTS = 50 // default model requests per tool call
export const MAX_STEPS_CAP = 100
export const MAX_TIMEOUT_S = 1800
export const MAX_ATTEMPTS = 5 // HTTP attempts per model request
export const RETRY_STATUSES = [429, 503, 529]
export const MAX_INLINE_RETRY_AFTER_S = 15
export const REQUEST_TIMEOUT_MS = 600_000
export const MAX_TOOL_OUTPUT_CHARS = 30_000
export const PORTABLE_SEARCH_MAX_RESULTS = 200
export const PORTABLE_GREP_MAX_LINE_CHARS = 300
export const PORTABLE_GREP_MATCH_WINDOW_CHARS = 4096
export const PORTABLE_GREP_MAX_FILE_BYTES = 1_048_576
export const PORTABLE_GREP_MAX_TOTAL_BYTES = 33_554_432
export const MAX_BODY_BYTES = 1_000_000
export const SHELL_DEFAULT_TIMEOUT_S = 120
export const SHELL_MAX_TIMEOUT_S = 600
export const MAX_DESCRIPTION_CHARS = 4096
export const MAX_ASK_PREVIEW_CHARS = 4000
export const DEFAULT_CONTEXT_TOKENS = 32_768
export const DEFAULT_SNAPSHOT_MAX_ENTRIES = 5000
export const DEFAULT_SNAPSHOT_IGNORES = ['.git', 'node_modules', '.remember'] as const
export const DEFAULT_COMPACT_AT_PCT = 85
export const DEFAULT_RETENTION_DAYS = 30
export const DEFAULT_MAX_CONCURRENT = 8
export const MIN_MAX_CONCURRENT = 1
export const MAX_MAX_CONCURRENT = 64

export const RUNNER_KINDS = ['builtin', 'opencode', 'pi'] as const
export type RunnerKind = (typeof RUNNER_KINDS)[number]
export const AGENT_MODES = ['read_only', 'write'] as const
export type AgentMode = (typeof AGENT_MODES)[number]
export const REASONING_LEVELS = ['off', 'low', 'medium', 'high'] as const
export type ReasoningLevel = (typeof REASONING_LEVELS)[number]
export const REASONING_OFF_MODES = ['chat_template_kwargs', 'reasoning_effort_none', 'map_to_low', 'omit'] as const
export type ReasoningOffMode = (typeof REASONING_OFF_MODES)[number]
export const HOOK_MODES = ['off', 'repo'] as const
export type HookMode = (typeof HOOK_MODES)[number]

// JSON schema of the Agent tool input, registered by the host.
export const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'The task, or the answer to a needs_input question (may be "" when continue is true or continuing an incomplete conversation)' },
    mutualist_id: { type: 'string', description: 'Continue this conversation (from an earlier result)' },
    continue: { type: 'boolean', description: 'Continue an incomplete conversation without pushing a new user turn' },
    endpoint: { type: 'string', description: 'Name of one configured endpoint: only it is tried, with no failover. On a continuation it must equal the endpoint of mutualist_id.' },
    model: { type: 'string', description: 'Model id for this call (default: the endpoint\'s model). Without endpoint, a new conversation tries only the endpoints that list this id in model or models, if at least one endpoint lists it; otherwise all endpoints.' },
    cwd: { type: 'string', description: 'Working directory for relative paths and the shell (default: the session directory)' },
    write_root: { type: 'string', description: 'Directory tree that Edit and Write are confined to (default: cwd; use a separate write_root per concurrent writer)' },
    mode: { type: 'string', enum: ['read_only', 'write'], description: 'Tool access mode: read_only allows only read/search/ask_caller; write (default) allows edits and commands too (persisted across continuations)' },
    reasoning: { type: 'string', enum: ['off', 'low', 'medium', 'high'], description: 'Reasoning effort level passed to compatible endpoints (off | low | medium | high)' },
    allow_questions: { type: 'boolean', description: 'Allow the agent to pause with ask_caller. Omitted: questions allowed, but in read_only a first-action question is auto-answered unless the prompt invites questions. true: every ask_caller question reaches the caller (no auto-answer). false: omits ask_caller and forces direct answers. A continuation without it keeps the stored value.' },
    max_output_tokens: { type: 'integer', minimum: 1, description: 'Maximum output tokens per model response' },
    max_steps: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum model requests per call (1..100, default 50)' },
    timeout_s: { type: 'number', minimum: 1, maximum: MAX_TIMEOUT_S, description: `Whole-call soft deadline in seconds (1..${MAX_TIMEOUT_S}); returns incomplete if exceeded before a model request` },
    verify: { type: 'string', description: 'Shell command the plugin runs after the model\'s final answer, via the permission gate (write mode only); a non-zero exit starts a repair round (see verify_retries), and the status is done or verify_failed; returns verify { command, exit_code, denied?, output }' },
    verify_retries: { type: 'integer', minimum: 0, maximum: 5, description: 'Repair rounds after a failing verify (0..5, default 2): the model gets the exit code and the output tail and fixes the problem. No retries left: status verify_failed' },
    report_path: { type: 'string', description: 'Markdown report file (status, endpoint, model, steps, result, files_changed, verify, a diff per file changed by Edit/Write) written on done, verify_failed or incomplete; resolved against cwd, must be inside write_root; replaces an existing file (use a unique path per concurrent call)' },
    hooks: { type: 'string', enum: ['off', 'repo'], description: 'off (default) | repo: run the PreToolUse and PostToolUse command hooks of <git root>/.claude/settings.json and settings.local.json for the built-in Edit, Write and Bash tools (write mode, one permission request per conversation; fixed when the conversation starts)' },
    instructions: { anyOf: [{ type: 'string', enum: ['auto', 'off'] }, { type: 'array', items: { type: 'string' } }], description: 'Repo instruction files for a new conversation: "auto" (default: AGENTS.md and CLAUDE.md from the git root down to cwd, their @imports, .claude/rules/*.md, and lazy loading below cwd), "off", or an array of paths relative to cwd. Ignored on a continuation and by the opencode and pi runners' },
    skills: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9._-]+$' }, minItems: 1, maxItems: 8, description: 'Names of 1 to 8 skills whose SKILL.md (<git root>/.claude/skills, <git root>/.agents/skills, then ~/.claude/skills) is sent in full to the model. Ignored on a continuation and by the opencode and pi runners' },
  },
  required: ['prompt'],
} as const

export const DOCTOR_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    probe_model: { type: 'boolean', description: 'When true, also send a 1-token chat/completions probe to reachable builtin endpoints' },
    endpoint: { type: 'string', description: 'Report only this endpoint' },
  },
  additionalProperties: false,
} as const

// Tool input as the host hands it over. Values are unchecked: runAgent checks their types.
export interface AgentInput {
  prompt?: string
  mutualist_id?: string
  continue?: boolean
  endpoint?: string
  model?: string
  cwd?: string
  write_root?: string
  mode?: AgentMode
  reasoning?: ReasoningLevel
  allow_questions?: boolean
  max_output_tokens?: number
  max_steps?: number
  timeout_s?: number
  verify?: string
  verify_retries?: number
  report_path?: string
  hooks?: HookMode
  instructions?: 'auto' | 'off' | string[]
  skills?: string[]
}

// One endpoint's connection settings.
export interface Config {
  baseUrl: string // may end with '/'; the request URL is <baseUrl without trailing slashes>/chat/completions
  apiKey: string // '' = no Authorization header
  model: string // the endpoint's model
  runner?: RunnerKind
  command?: string
  args?: string[]
  contextTokens?: number
  compactAtPct?: number
  sendChatTemplateKwargs?: boolean
  reasoningOffMode?: ReasoningOffMode
  allowUnsandboxedRunners?: boolean
  stripThinkTags?: boolean
  prefilledThinkTag?: boolean
  snapshotIgnore?: string[]
  denyCommands?: string[]
  standingPrompt?: string // MUT-15: text added to the system prompt (plugin option standing_prompt or the endpoint's key)
}

export const DEFAULT_ENDPOINT = 'default' // the name of the /config endpoint

export interface Endpoint extends Config {
  name: string
  priority?: number
  models?: string[]
  apiKeyFile?: string
  isDefault?: boolean
}

export type EndpointsFileInfo = { path?: string; source: 'setting' | 'shared' | 'none' }

// What the host hands over: the /config endpoint (fields '' when unset) and the endpoints file path ('' or absent = none; empty falls back to <configDir>/endpoints.json).
// The file holds { "endpoints": [ { "name", "model", "base_url"?, "api_key"?, "api_key_file"?, "priority"?, "default"?, "models"?, "runner"?, "command"?, "args"?, "context_tokens"?, "compact_at_pct"?, "send_chat_template_kwargs"?, "reasoning_off_mode"?, "allow_unsandboxed_runners"?, "strip_think_tags"?, "prefilled_think_tag"?, "snapshot_ignore"?, "deny_commands"? } ] } and is read through Deps.readFile.
export interface Settings extends Omit<Config, 'snapshotIgnore' | 'denyCommands'> {
  endpointsFile?: string
  retentionDays?: number
  maxConcurrent?: number
  snapshotIgnore?: string | string[]
  denyCommands?: string | string[]
}

export interface HttpResponse {
  status: number
  ok: boolean
  headers: Record<string, string> // lower-case names
  text: string
}

export interface FetchInit {
  method: 'GET' | 'POST'
  headers: Record<string, string> // lower-case names: 'content-type', and 'authorization' when apiKey is set
  body: string
  timeoutMs: number // REQUEST_TIMEOUT_MS
}

export type FetchStreamResult = AsyncIterable<string> & { readonly result: Promise<HttpResponse> }

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  spawnError?: boolean
  sandboxUnavailable?: boolean
  permissionDenied?: boolean
  ranUnsandboxed?: boolean
  timedOut?: boolean // execHook only: the command ran past its timeout and was stopped
}

export interface FileChange {
  path: string
  change: 'created' | 'modified' | 'deleted'
  source?: 'tool' | 'snapshot'
  unread_overwrite?: boolean
}

export interface FsDirEntry {
  name: string
  kind: 'file' | 'dir' | 'other'
  size: number
  mtimeMs: number
  isLink: boolean
}

export interface FsStat {
  kind: 'file' | 'dir' | 'other'
  size: number
  mtimeMs: number
  isLink: boolean
  realPath?: string
}

export interface EnvContext {
  os?: string
  date?: string
  git?: string
}

export interface Deps {
  fetch(url: string, init: FetchInit): Promise<HttpResponse> // rejects on a network error or timeout
  fetchStream?: (url: string, init: FetchInit) => FetchStreamResult
  sleep(ms: number): Promise<void>
  readFile(path: string): Promise<string> // absolute path; rejects when missing or unreadable
  writeFile(path: string, text: string, opts?: { mode?: number }): Promise<void> // absolute path; creates missing parent folders
  fileExists?: (path: string) => Promise<boolean>
  endpointsFileExists?: (path: string) => Promise<boolean> // whether the shared endpoints file exists; a refusal is false
  statFile?: (path: string, opts?: { resolve?: boolean }) => Promise<FsStat>
  realPath?: (path: string) => Promise<string | undefined>
  listDir?: (path: string) => Promise<FsDirEntry[]>
  removeFile?: (path: string) => Promise<void>
  renameFile?: (from: string, to: string) => Promise<void> // absolute paths; replaces `to`; used by core/sources.ts
  snapshotMaxEntries?: number
  snapshotIgnore?: readonly string[]
  exec(command: string, opts: { cwd: string; timeoutMs: number }): Promise<ExecResult> // bash -c; rejects on timeout
  shellRefusal?: string // when set, portable mode offers no shell tool; a shell call returns this text and runs nothing
  readDenyRoots?: readonly string[] // protected roots that portable read_file, grep, and glob refuse to read inside
  // Runs one repo hook command (bash -c) for hooks: "repo": stdin gets `stdin`; the environment holds only what the host
  // needs to find programs (PATH, HOME, locale) plus `env`: never an api key or another plugin secret. Past timeoutMs the
  // command is stopped and the result has timedOut: true. Unset: hooks: "repo" is refused.
  execHook?: (command: string, opts: { cwd: string; timeoutMs: number; stdin: string; env: Record<string, string> }) => Promise<ExecResult>
  // The one permission request per conversation, with the full list of the snapshot's hook commands. Unset: hooks stay off.
  askHooksPermission?: (
    commands: string[],
    opts: { conversationId: string; root: string; cwd: string },
  ) => Promise<{ allowed: true } | { allowed: false; reason: string }>
  execArgv?: (
    argv: string[],
    opts: {
      cwd: string
      timeoutMs: number
      allowUnsandboxed?: boolean
      runner?: 'opencode' | 'pi'
      mode?: AgentMode
      conversationId?: string
    },
  ) => Promise<ExecResult>
  callHostTool?: (name: string, input: Record<string, unknown>) => Promise<string>
  execHostTool?: (
    name: string,
    input: Record<string, unknown>,
    opts?: { outsideWriteRoot?: boolean; conversationId?: string; checkCommand?: string; cwd?: string },
  ) => Promise<{ text: string; ok: boolean; denied?: boolean }>
  checkRunnerPermission?: (
    runner: 'opencode' | 'pi',
    argv: string[],
    opts: { cwd: string; mode: AgentMode; conversationId: string; unsandboxed?: boolean },
  ) => Promise<{ allowed: true } | { allowed: false; reason: string }>
  discoverContextTokens?: (ep: Endpoint) => Promise<number | undefined>
  probeHostTools?: (tools: readonly string[]) => Promise<readonly string[]>
  hostTools?: readonly string[]
  envContext?: EnvContext
  now?: () => number
  onConversationUpdate?: (info: { id: string; saved: boolean; filesChanged: FileChange[]; filesChangedComplete?: boolean }) => void
  newId(): string // a fresh random id that matches ID_PATTERN
  dataDir: string // the plugin's data folder; histories live in <dataDir>/conversations/<id>.json
  sessionCwd: string // default working directory
  signal?: { readonly aborted: boolean } // the host's abort signal; once aborted, no further request is sent
  // r13 C1, internal (tests and the A/B only; the host never sets it): the tool set of the think-split retry when the
  // discarded answer held no tool call. Unset: THINK_SPLIT_RETRY_TOOLS_DEFAULT in core/loop.ts.
  thinkSplitRetryTools?: 'read_tools' | 'none' | 'ask_only' | 'all'
  homeDir?: string // MUT-15: the user's home folder (for ~/.claude/skills and ~/ imports)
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
export interface ToolMessage {
  role: 'tool'
  tool_call_id: string
  content: string
  model_saw_truncated?: boolean
  model_content_chars?: number
}
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage

export interface ToolSchema {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface ChatRequest {
  model: string
  messages: Message[]
  tools?: ToolSchema[] // r13 C1: left out on a think-split retry that offers no tools
  max_tokens?: number
  reasoning_effort?: Exclude<ReasoningLevel, 'off'> | 'none'
  chat_template_kwargs?: { enable_thinking: boolean }
  stream?: boolean
  stream_options?: { include_usage: boolean }
}

export interface FileReadEntry {
  path: string
  full: boolean
  mtimeMs?: number
}

// History file <dataDir>/conversations/<id>.json
export interface History {
  endpoint: string // the NAME of the endpoint that serves the conversation; never a URL or key
  model: string
  cwd: string
  cwd_explicit?: boolean
  write_root?: string
  mode?: AgentMode
  reasoning?: ReasoningLevel
  files_read?: Array<string | FileReadEntry>
  files_ever_read?: string[]
  files_created?: string[]
  messages: Message[]
  pending_tool_call_id?: string // set while an ask_caller question waits for the caller's answer
  allow_questions?: boolean // N11 + F2: stored when given explicitly (true or false); a continuation without allow_questions inherits it
  question_invited?: boolean // A-11: the latest non-empty caller prompt invited a question (true only)
  prompt_think_tag?: boolean // r10 F4: a caller prompt sent in this conversation contained a think tag (true only, never cleared, never sent)
  runner?: RunnerKind
  runner_session_id?: string
  last_status?: 'done' | 'needs_input' | 'incomplete' | 'verify_failed'
  last_incomplete_reason?: 'length' | 'max_steps' | 'timeout' | 'rate_limit' | 'aborted' | 'other'
  last_prompt_tokens?: number
  handoff_summary?: string
  next_output_seq?: number
  redacted_fp?: string
  tool_output_refs?: Record<string, { path: string; lines: number }>
  hooks?: HookSnapshot // hooks: "repo": the hook set read when the conversation started; never read again
  file_hashes?: Record<string, string> // hash of each file after a built-in Edit or Write (file-changed notice)
  instructions?: InstructionsState // MUT-15: what the instruction loader loaded and still may load lazily
}

// MUT-15: one entry of the result field instructions_loaded.
export interface InstructionsLoadedEntry {
  path?: string
  kind: 'instructions' | 'rule' | 'skill' | 'standing_prompt'
  tokens: number
  when?: 'start' | 'lazy'
  skipped?: string
  matched_path?: string
  source?: string
}

export interface InstructionsLoaded {
  entries: InstructionsLoadedEntry[]
  total_tokens: number
}

// MUT-15: per-conversation loader state, stored in History.
export interface InstructionsState {
  mode: 'auto' | 'off' | 'list'
  root: string // the git root (or cwd outside a repository)
  seen: string[] // real paths already loaded or skipped
  entries: InstructionsLoadedEntry[]
  pending_rules?: Array<{ path: string; globs: string[] }>
  message?: true // the start sections are the user message after the system message
}

export interface Transcript {
  id: string
  endpoint: string
  model: string
  cwd: string
  messages: Message[]
}

export interface Usage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cached_tokens?: number
  reasoning_tokens?: number
}

export interface Timing {
  wall_ms: number
  generation_ms?: number
  first_token_ms?: number
  tokens_per_s?: number
}

export interface EndpointInfo {
  name: string
  base_url_host?: string
  model: string
  served_by?: string
}

export interface VerifyResult {
  command: string
  exit_code: number | null
  denied?: boolean
  error?: string
  output: string
}

export type HookEvent = 'PreToolUse' | 'PostToolUse'

// One hook of <git root>/.claude/settings.json or settings.local.json. `skipped` is the reason a hook never runs.
export interface HookDef {
  event: HookEvent
  matcher: string
  type: string
  command?: string
  timeout?: number // seconds
  skipped?: string
}

// The hook set of a conversation, stored in History at its start. approval: the one permission request was answered.
export interface HookSnapshot {
  root: string
  hooks: HookDef[]
  approval?: 'approved' | 'denied'
}

// One entry of the result field hooks_run: the counts are those of this call.
export interface HookRunEntry {
  event: HookEvent
  matcher: string
  type?: string
  command?: string
  runs: number
  blocked: number
  failed: number
  timed_out: number
  skipped?: string
}

export interface CompactionMeta {
  step1_pruned_bytes?: number
  step2_handoff?: boolean
  error?: string
}

export type ErrorKind =
  | 'validation'
  | 'config'
  | 'missing_tools'
  | 'permission_denied'
  | 'rate_limit'
  | 'model_unavailable'
  | 'auth'
  | 'http'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'runner'
  | 'context_too_large'
  | 'busy'
  | 'unknown_id'
  | 'internal'

export interface StructuredError {
  kind: ErrorKind
  retryable: boolean
  message: string
  endpoint?: string
  mutualist_id?: string
  http_status?: number
  server_code?: string
  files_changed?: FileChange[]
  files_changed_scope?: 'write_root'
  files_changed_complete?: boolean
}

export type ErrorPayload = StructuredError

// server_limit: lowered from the window an HTTP 400 context-overflow error named (N9).
export type ContextWindowSource = 'configured' | 'discovered' | 'server_limit' | 'default'
export type DoctorContextTokensSource = ContextWindowSource | 'disabled'

export interface TurnMeta {
  runner: RunnerKind
  model: string
  endpoint_info: EndpointInfo
  mode: AgentMode
  mode_changed?: string
  files_changed: FileChange[]
  files_changed_scope: 'write_root'
  files_changed_complete?: boolean
  possible_outside_write?: true
  auto_answered_question?: string // read_only guard answered the model's first ask_caller itself (redacted, <= 300 chars)
  context_window?: { tokens: number; source: ContextWindowSource }
  warnings?: string[]
  steps: number
  requests: number
  usage: Usage
  timing: Timing
  served_by?: string
  retry_after_s?: number
  compacted?: boolean
  compaction_error?: string
  compaction?: CompactionMeta
  verify?: VerifyResult
  verify_attempts?: number // runs of verify in this call, when verify was set
  report_path?: string // absolute, when the report_path input was given
  report_written?: boolean
  hooks_run: HookRunEntry[]
  instructions_loaded?: InstructionsLoaded
}

// The JSON text of a successful tool result.
export type TurnResult = TurnMeta & (
  | { status: 'done'; mutualist_id: string; endpoint: string; result: string }
  | { status: 'needs_input'; mutualist_id: string; endpoint: string; question: string }
  | { status: 'incomplete'; mutualist_id: string; endpoint: string; result: string }
  | { status: 'verify_failed'; mutualist_id: string; endpoint: string; result: string }
)

// What the tool returns to the host: result = JSON.stringify(TurnResult), or deny = an error text (or JSON StructuredError).
export type ToolOutcome = { result: string } | { deny: string }

export interface DoctorPermissionVerdict {
  decision: string
  reason?: string
  sample?: string
}

export interface DoctorEndpointReport {
  name: string
  order?: number
  is_default?: boolean
  key_configured?: boolean
  model_listed?: boolean | null
  runner: RunnerKind
  model: string
  base_url_host?: string
  reachable: boolean
  reachable_note?: string
  model_probed?: boolean
  models_count?: number
  sample_models?: string[]
  context_tokens?: number
  context_tokens_source?: DoctorContextTokensSource
  probe_ok?: boolean
  latency_ms?: number
  runner_version?: string
  warnings?: string[]
  error?: string
  standing_prompt?: 'set' | 'not set'
}

export interface DoctorReport {
  plugin_id: string
  version: string
  plugin_root?: string
  data_dir?: string
  endpoints_file: EndpointsFileInfo
  config_error?: string
  endpoints: DoctorEndpointReport[]
  available_tools: string[]
  missing_required_tools: {
    read_only: string[]
    write: string[]
  }
  missing_optional_tools: string[]
  permission_sample: {
    Read: DoctorPermissionVerdict
    Edit: DoctorPermissionVerdict
    Bash: DoctorPermissionVerdict
  }
}
