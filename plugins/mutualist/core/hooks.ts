// Repo hooks (input hooks: "repo") and the file-changed notice for the built-in Edit, Write and Bash tools.
//
// A hook is a command from <git root>/.claude/settings.json or settings.local.json (hooks.PreToolUse, hooks.PostToolUse).
// The hook set is read once, when a conversation starts, and stored in History: a later write to a settings file changes
// nothing in that conversation. A hook never approves a tool call and never changes its input (R381): only a deny
// decision or exit code 2 of a PreToolUse hook has an effect on the call. R254 stays: no deny-list for settings writes.
// No imports of values from other core files: core/tools.ts imports this file.
import type {
  AgentMode,
  Deps,
  ExecResult,
  HookDef,
  HookEvent,
  HookRunEntry,
  HookSnapshot,
  ToolCall,
} from './contract'
import { denyCommandText, matchDenyCommand } from './deny'
import type { ToolRunContext, ToolRunDetailedResult } from './tools'

export const DEFAULT_HOOK_TIMEOUT_S = 60
export const MAX_HOOK_TIMEOUT_S = 600
export const MAX_HOOKS = 100 // hooks of one snapshot; more are dropped with a warning
export const MAX_HOOK_TEXT_CHARS = 4000 // hook output appended to one tool result
export const MAX_SETTINGS_CHARS = 1_000_000 // a settings file larger than this is ignored
export const MAX_FILE_HASHES = 500 // files kept in History for the file-changed notice
export const TRACE_COMMAND_CHARS = 120

const SETTINGS_FILES = ['settings.json', 'settings.local.json'] as const
const EVENTS: readonly HookEvent[] = ['PreToolUse', 'PostToolUse']

// Tool names of the built-in runner mapped to the Claude Code names a matcher is written for. Hooks run for these only.
const HOOK_TOOL_NAMES: Record<string, 'Edit' | 'Write' | 'Bash'> = {
  Edit: 'Edit',
  edit_file: 'Edit',
  Write: 'Write',
  write_file: 'Write',
  Bash: 'Bash',
  shell: 'Bash',
}
const WRITE_TOOLS = new Set(['Edit', 'edit_file', 'Write', 'write_file'])
const FILE_TOOLS = new Set([...WRITE_TOOLS, 'Read', 'read_file'])

export const hookToolName = (name: string): 'Edit' | 'Write' | 'Bash' | undefined =>
  Object.prototype.hasOwnProperty.call(HOOK_TOOL_NAMES, name) ? HOOK_TOOL_NAMES[name] : undefined

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Claude Code's matcher: empty or * matches every tool; letters, digits, _ and | are exact names; anything else is a
// regular expression searched in the tool name.
export function matcherMatches(matcher: string, toolName: string): boolean {
  if (matcher === '' || matcher === '*') return true
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) return matcher.split('|').includes(toolName)
  try {
    return new RegExp(matcher).test(toolName)
  } catch {
    return false
  }
}

function parseSettingsHooks(data: unknown, out: HookDef[]): void {
  if (!isRecord(data) || !isRecord(data.hooks)) return
  for (const event of EVENTS) {
    const groups = data.hooks[event]
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) continue
      const matcher = typeof group.matcher === 'string' ? group.matcher : ''
      let matcherError: string | undefined
      if (group.matcher !== undefined && typeof group.matcher !== 'string') matcherError = 'matcher is not a string'
      else if (!/^[A-Za-z0-9_|]*$/.test(matcher) && matcher !== '*') {
        try { new RegExp(matcher) } catch { matcherError = 'matcher is not a valid regular expression' }
      }
      for (const h of group.hooks) {
        if (!isRecord(h)) continue
        const type = typeof h.type === 'string' ? h.type : ''
        const command = typeof h.command === 'string' ? h.command : undefined
        const timeout = typeof h.timeout === 'number' && Number.isFinite(h.timeout) && h.timeout > 0 ? h.timeout : undefined
        const def: HookDef = { event, matcher, type, ...(command !== undefined ? { command } : {}), ...(timeout !== undefined ? { timeout } : {}) }
        if (type !== 'command') def.skipped = `type ${JSON.stringify(type)} is not supported (only "command" hooks run)`
        else if (command === undefined || command.trim() === '') def.skipped = 'the command is missing or empty'
        else if (matcherError) def.skipped = matcherError
        out.push(def)
      }
    }
  }
}

// Walks up from cwd to the first folder that holds a .git entry (a folder, or the file of a worktree).
async function findGitRoot(deps: Deps, cwd: string): Promise<string | undefined> {
  const exists = async (p: string): Promise<boolean> => {
    if (deps.statFile) {
      try {
        const st = await deps.statFile(p)
        return st.kind === 'dir' || st.kind === 'file'
      } catch {
        return false
      }
    }
    if (deps.fileExists) return await deps.fileExists(p).catch(() => false)
    return false
  }
  let dir = cwd.length > 1 ? cwd.replace(/\/+$/, '') : cwd
  for (let i = 0; i < 64; i++) {
    if (await exists((dir === '/' ? '' : dir) + '/.git')) return dir
    if (dir === '/' || dir === '' || !dir.includes('/')) return undefined
    dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
  }
  return undefined
}

// Reads the hook set of a new conversation: the two settings files of the git root, no other source (no user settings,
// no plugin hooks, no managed settings).
export async function loadHookSnapshot(deps: Deps, cwd: string, warn: (w: string) => void): Promise<HookSnapshot> {
  const root = await findGitRoot(deps, cwd)
  if (root === undefined) {
    warn(`hooks: no git root found at or above ${cwd}; no hooks will run`)
    return { root: '', hooks: [] }
  }
  const hooks: HookDef[] = []
  for (const file of SETTINGS_FILES) {
    const path = (root === '/' ? '' : root) + '/.claude/' + file
    let text: string
    try {
      text = await deps.readFile(path)
    } catch {
      continue // a missing settings file is the normal case
    }
    if (text.length > MAX_SETTINGS_CHARS) {
      warn(`hooks: ${path} is larger than ${MAX_SETTINGS_CHARS} characters and was ignored`)
      continue
    }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      warn(`hooks: ${path} is not valid JSON and was ignored`)
      continue
    }
    parseSettingsHooks(data, hooks)
  }
  if (hooks.length > MAX_HOOKS) {
    warn(`hooks: ${hooks.length} hooks found; only the first ${MAX_HOOKS} are kept`)
    hooks.length = MAX_HOOKS
  }
  return { root, hooks }
}

// A change detector, not a security hash (cyrb53 plus the length).
export function hashText(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0)
  return n.toString(16) + '-' + text.length.toString(16)
}

export const fileChangedNotice = (path: string): string =>
  `[mutualist] File changed after the write: ${path}. Read it again before the next edit.`

const clip = (s: string): string => {
  const t = s.trim()
  return t.length > MAX_HOOK_TEXT_CHARS ? t.slice(0, MAX_HOOK_TEXT_CHARS) + ' ...[hook output truncated]' : t
}

const cutCommand = (s: string): string => {
  const cut = s.slice(0, TRACE_COMMAND_CHARS)
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut
}

export interface ToolGuard {
  run(
    name: string,
    args: Record<string, unknown>,
    cwd: string,
    mode: AgentMode,
    inner: () => Promise<ToolRunDetailedResult>,
  ): Promise<ToolRunDetailedResult>
  trace(): HookRunEntry[]
  hashes(): Record<string, string>
}

export interface ToolGuardOptions {
  deps: Deps
  conversationId: string
  snapshot?: HookSnapshot // the hook set; the object is changed in place (approval) and saved with the History
  hashes?: Record<string, string>
  redact: (s: string) => string
  warn: (w: string) => void
  markDirty: () => void
}

type Counts = { runs: number; blocked: number; failed: number; timed_out: number }
type HookOutcome = { kind: 'exit'; r: ExecResult } | { kind: 'timeout' } | { kind: 'error' }

export function createToolGuard(o: ToolGuardOptions): ToolGuard {
  const { deps, snapshot } = o
  const counts = new Map<HookDef, Counts>()
  for (const h of snapshot?.hooks ?? []) counts.set(h, { runs: 0, blocked: 0, failed: 0, timed_out: 0 })
  const hashes = new Map<string, string>(Object.entries(o.hashes ?? {}))
  let asking: Promise<boolean> | undefined

  const setHash = (path: string, h: string) => {
    hashes.delete(path)
    hashes.set(path, h)
    while (hashes.size > MAX_FILE_HASHES) hashes.delete(hashes.keys().next().value as string)
    o.markDirty()
  }
  const readHash = async (path: string): Promise<string | undefined> => {
    try {
      return hashText(await deps.readFile(path))
    } catch {
      return undefined
    }
  }

  const ensureApproved = (): Promise<boolean> => {
    if (!snapshot) return Promise.resolve(false)
    if (snapshot.approval !== undefined) return Promise.resolve(snapshot.approval === 'approved')
    asking ??= (async () => {
      const commands = snapshot.hooks.filter(h => !h.skipped && h.command !== undefined).map(h => h.command!) // the host redacts what it shows
      let answer: Awaited<ReturnType<NonNullable<Deps['askHooksPermission']>>>
      try {
        answer = deps.askHooksPermission
          ? await deps.askHooksPermission(commands, { conversationId: o.conversationId, root: snapshot.root, cwd: snapshot.root })
          : { allowed: false, reason: 'this host cannot ask for permission to run hooks' }
      } catch (e) {
        answer = { allowed: false, reason: e instanceof Error ? e.message : String(e) }
      }
      snapshot.approval = answer.allowed ? 'approved' : 'denied'
      o.markDirty()
      if (!answer.allowed) {
        o.warn(`hooks are off for this conversation: the permission request for ${commands.length} hook command(s) was denied (${o.redact(answer.reason)})`)
      }
      return answer.allowed
    })()
    return asking
  }

  const matching = (event: HookEvent, ccName: string): HookDef[] =>
    (snapshot?.hooks ?? []).filter(h => h.event === event && !h.skipped && h.command !== undefined && matcherMatches(h.matcher, ccName))

  const runHook = async (def: HookDef, payload: Record<string, unknown>, cwd: string): Promise<HookOutcome> => {
    const c = counts.get(def)!
    c.runs++
    const seconds = def.timeout !== undefined ? Math.min(def.timeout, MAX_HOOK_TIMEOUT_S) : DEFAULT_HOOK_TIMEOUT_S
    try {
      const r = await deps.execHook!(def.command!, {
        cwd,
        timeoutMs: Math.round(seconds * 1000),
        stdin: JSON.stringify(payload),
        env: { CLAUDE_PROJECT_DIR: snapshot!.root },
      })
      if (r.timedOut) {
        c.failed++
        c.timed_out++
        return { kind: 'timeout' }
      }
      return { kind: 'exit', r }
    } catch {
      c.failed++
      return { kind: 'error' }
    }
  }

  const payloadOf = (event: HookEvent, name: string, args: Record<string, unknown>, cwd: string, response?: unknown) => ({
    hook_event_name: event,
    tool_name: hookToolName(name)!,
    tool_input: hookToolInput(name, args, cwd),
    cwd,
    session_id: o.conversationId,
    transcript_path: '',
    ...(response !== undefined ? { tool_response: response } : {}),
  })

  // PreToolUse: exit 2, or exit 0 with a deny decision, stops the call. Everything else (allow, ask, updatedInput,
  // other exit codes, a timeout) leaves the call and its input as they are.
  const runPre = async (name: string, args: Record<string, unknown>, cwd: string): Promise<string | undefined> => {
    const ccName = hookToolName(name)!
    for (const def of matching('PreToolUse', ccName)) {
      if (!(await ensureApproved())) return undefined
      if (deps.signal?.aborted) return undefined
      const out = await runHook(def, payloadOf('PreToolUse', name, args, cwd), cwd)
      if (out.kind !== 'exit') continue
      const c = counts.get(def)!
      const { exitCode, stdout, stderr } = out.r
      if (exitCode === 2) {
        c.blocked++
        return `error: tool ${name} blocked by a PreToolUse hook: ${clip(stderr) || '(the hook gave no message)'}`
      }
      if (exitCode !== 0) {
        c.failed++
        continue
      }
      const j = parseJson(stdout)
      const decision = isRecord(j?.hookSpecificOutput) ? j.hookSpecificOutput.permissionDecision : undefined
      if (decision === 'deny' || j?.decision === 'block') {
        c.blocked++
        const reason = isRecord(j?.hookSpecificOutput) && typeof j.hookSpecificOutput.permissionDecisionReason === 'string'
          ? j.hookSpecificOutput.permissionDecisionReason
          : typeof j?.reason === 'string' ? j.reason : ''
        return `error: tool ${name} denied by a PreToolUse hook: ${clip(reason) || '(the hook gave no reason)'}`
      }
    }
    return undefined
  }

  // PostToolUse (after a call that succeeded): exit 2 appends stderr; JSON appends additionalContext and the reason of
  // a block decision.
  const runPost = async (name: string, args: Record<string, unknown>, cwd: string, text: string): Promise<string> => {
    const ccName = hookToolName(name)!
    const extra: string[] = []
    for (const def of matching('PostToolUse', ccName)) {
      if (!(await ensureApproved())) break
      if (deps.signal?.aborted) break
      const out = await runHook(def, payloadOf('PostToolUse', name, args, cwd, { success: true, text }), cwd)
      if (out.kind !== 'exit') continue
      const c = counts.get(def)!
      const { exitCode, stdout, stderr } = out.r
      if (exitCode === 2) {
        c.blocked++
        extra.push('[PostToolUse hook] ' + (clip(stderr) || '(the hook gave no message)'))
        continue
      }
      if (exitCode !== 0) {
        c.failed++
        continue
      }
      const j = parseJson(stdout)
      if (!j) continue
      if (isRecord(j.hookSpecificOutput) && typeof j.hookSpecificOutput.additionalContext === 'string' && j.hookSpecificOutput.additionalContext.trim() !== '') {
        extra.push('[PostToolUse hook] ' + clip(j.hookSpecificOutput.additionalContext))
      }
      if (j.decision === 'block') {
        c.blocked++
        extra.push('[PostToolUse hook] ' + (typeof j.reason === 'string' && j.reason.trim() !== '' ? clip(j.reason) : '(blocked without a reason)'))
      }
    }
    return extra.join('\n')
  }

  return {
    async run(name, args, cwd, mode, inner) {
      const filePath = FILE_TOOLS.has(name) ? absPath(cwd, args.file_path ?? args.path) : undefined
      const isWrite = WRITE_TOOLS.has(name)
      const notes: string[] = []
      // The file changed since the model's last write: say so, whatever the tool does next.
      if (filePath !== undefined && hashes.has(filePath)) {
        const cur = await readHash(filePath)
        if (cur !== undefined && cur !== hashes.get(filePath)) {
          notes.push(fileChangedNotice(filePath))
          setHash(filePath, cur)
        }
      }
      const hooked = hookToolName(name) !== undefined && mode === 'write' && snapshot !== undefined && snapshot.approval !== 'denied'
      if (hooked) {
        const blocked = await runPre(name, args, cwd)
        if (blocked !== undefined) return { text: blocked, executed: false, ok: false, toolName: name }
      }
      const res = await inner()
      let text = res.text
      const wrote = isWrite && res.ok && filePath !== undefined
      const afterWrite = wrote ? await readHash(filePath!) : undefined
      if (afterWrite !== undefined) setHash(filePath!, afterWrite)
      if (hooked && res.ok && res.executed && snapshot!.approval !== 'denied') {
        const more = await runPost(name, args, cwd, text)
        if (more !== '') text += '\n' + more
        if (afterWrite !== undefined) {
          const afterHooks = await readHash(filePath!)
          if (afterHooks !== undefined && afterHooks !== afterWrite) {
            notes.push(fileChangedNotice(filePath!))
            setHash(filePath!, afterHooks)
          }
        }
      }
      if (notes.length > 0) text += '\n' + notes.join('\n')
      return text === res.text ? res : { ...res, text }
    },
    trace() {
      return (snapshot?.hooks ?? []).map(h => {
        const c = counts.get(h)!
        return {
          event: h.event,
          matcher: h.matcher,
          type: h.type,
          ...(h.command !== undefined ? { command: cutCommand(o.redact(h.command)) } : {}),
          runs: c.runs,
          blocked: c.blocked,
          failed: c.failed,
          timed_out: c.timed_out,
          ...(h.skipped !== undefined ? { skipped: h.skipped } : {}),
        }
      })
    },
    // A path that holds a key is not stored (History must never hold a key).
    hashes: () => Object.fromEntries([...hashes].filter(([path]) => o.redact(path) === path)),
  }
}

function parseJson(text: string): Record<string, unknown> | undefined {
  const t = text.trim()
  if (!t.startsWith('{')) return undefined
  try {
    const v: unknown = JSON.parse(t)
    return isRecord(v) ? v : undefined
  } catch {
    return undefined
  }
}

function absPath(cwd: string, p: unknown): string | undefined {
  if (typeof p !== 'string' || p === '') return undefined
  if (p.startsWith('/')) return p
  return (cwd === '/' ? '' : cwd.replace(/\/+$/, '')) + '/' + p.replace(/^\.\//, '')
}

// The tool input as Claude Code names the fields.
export function hookToolInput(name: string, args: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const cc = hookToolName(name)
  const out: Record<string, unknown> = {}
  if (cc === 'Bash') {
    if (typeof args.command === 'string') out.command = args.command
    if (typeof args.description === 'string') out.description = args.description
    if (typeof args.timeout === 'number') out.timeout = args.timeout
    return out
  }
  const fp = absPath(cwd, args.file_path ?? args.path)
  if (fp !== undefined) out.file_path = fp
  if (cc === 'Edit') {
    if (typeof args.old_string === 'string') out.old_string = args.old_string
    if (typeof args.new_string === 'string') out.new_string = args.new_string
    if (typeof args.replace_all === 'boolean') out.replace_all = args.replace_all
  } else if (typeof args.content === 'string') {
    out.content = args.content
  }
  return out
}

// The one entry point of core/tools.ts: the deny_commands check first (before the permission gate and before any
// PreToolUse hook), then the hooks and the file-changed notice. With neither in use the call is untouched.
export async function guardToolRun(
  call: ToolCall,
  cwd: string,
  mode: AgentMode,
  ctx: ToolRunContext | undefined,
  inner: () => Promise<ToolRunDetailedResult>,
): Promise<ToolRunDetailedResult> {
  const deny = ctx?.denyCommands
  const guard = ctx?.guard
  if (!(deny && deny.length > 0) && !guard) return await inner()
  let args: unknown
  try {
    args = JSON.parse(call.function.arguments)
  } catch {
    return await inner()
  }
  if (!isRecord(args)) return await inner()
  const name = call.function.name
  if (deny && deny.length > 0 && hookToolName(name) === 'Bash' && typeof args.command === 'string') {
    const hit = matchDenyCommand(deny, args.command)
    if (hit !== undefined) return { text: denyCommandText(name, hit), executed: false, ok: false, toolName: name }
  }
  return guard ? await guard.run(name, args, cwd, mode, inner) : await inner()
}
