// Test helpers for the adapter tests: a world beneath the plugin answered from memory (no network, no process, no disk).
import type { HttpResponse, On } from 'claude-code'
import type { Engine, MockClock } from 'claude-code/testing'
import { TOOL_SCHEMAS } from '../../core/tools'

export const KEY = 'test-key-123'
export const BASE = 'https://api.example.invalid/v1'
export const URL_ = BASE + '/chat/completions'
export const MODEL = 'test-model'
export const OPTS = { options: { base_url: BASE, api_key: KEY, model: MODEL } }
export const DATA = '/data/mutualist'
export const SESSION_CWD = '/work'
export const TOOL = 'mcp__mutualist__Agent'

export interface Sent { url: string; init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number } }
export interface Run { argv: string[]; init: Record<string, unknown> }
export interface ExecAnswer { exitCode: number; stdout: string; stderr: string }

export interface World {
  files: Map<string, string>
  fsCalls: string[]
  sent: Sent[]
  replies: HttpResponse[]
  runs: Run[]
  registered: Record<string, unknown>[]
  exec: (argv: string[]) => ExecAnswer | Error // an Error makes $.process.run reject (as on a timeout)
  body(i: number): { model: string; messages: { role: string; content: string | null; tool_call_id?: string }[]; tools: unknown[] }
}

export function world(on: On, o: { dataDir?: string; hookEnvDeny?: string } = {}): World {
  const w: World = {
    files: new Map(),
    fsCalls: [],
    sent: [],
    replies: [],
    runs: [],
    registered: [],
    exec: () => ({ exitCode: 0, stdout: '', stderr: '' }),
    body: i => JSON.parse(w.sent[i]!.init.body),
  }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('tool.register', (_$, e) => { w.registered.push(e as never); return { value: { tool: 'mcp__mutualist__' + e.name } } })
  on('session.cwd', () => ({ value: SESSION_CWD }))
  on('process.hookEnv', () => (o.hookEnvDeny ? { deny: o.hookEnvDeny } : { value: { CLAUDE_PLUGIN_DATA: o.dataDir ?? DATA } }))
  on('fs.read', (_$, e) => {
    w.fsCalls.push('read ' + e.path)
    const t = w.files.get(e.path)
    return t === undefined ? { deny: 'ENOENT ' + e.path } : { value: t }
  })
  on('fs.write', (_$, e) => { w.fsCalls.push('write ' + e.path); w.files.set(e.path, String(e.text)); return { value: undefined } })
  on('process.run', (_$, e) => {
    w.runs.push(e as never)
    const r = w.exec([...e.argv])
    return r instanceof Error ? { deny: r.message } : { value: { ...r, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('http.fetch', (_$, e) => {
    w.sent.push(e as never)
    const r = w.replies.shift()
    return r ? { value: r } : { deny: 'test: no reply queued' }
  })
  return w
}

export const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

export const run = ($: Engine, args: Record<string, unknown>) =>
  $.tool.run({ tool: TOOL, tool_use_id: 'tu1', ...args } as never) as Promise<{ result?: string; deny?: string }>

// Moves a mocked clock on until the call settles (backoff waits of any length).
export async function drain<T>(clock: MockClock, p: Promise<T>): Promise<T> {
  let done = false
  p.then(() => { done = true }, () => { done = true })
  for (let i = 0; i < 200 && !done; i++) await clock.advance(60_000)
  return p
}

// Arguments for an agent tool, named as its schema names them (the argument names are the core's choice).
export function args(tool: string, v: { path?: string; content?: string; old?: string; new?: string; command?: string }): Record<string, unknown> {
  const schema = TOOL_SCHEMAS.find(s => s.function.name === tool)
  const keys = Object.keys((schema?.function.parameters as { properties?: object } | undefined)?.properties ?? {})
  const pick = (re: RegExp, fallback: string) => keys.find(k => re.test(k)) ?? fallback
  const out: Record<string, unknown> = {}
  if (v.path !== undefined) out[pick(/path|file/i, 'path')] = v.path
  if (v.content !== undefined) out[pick(/content|text|data/i, 'content')] = v.content
  if (v.old !== undefined) out[pick(/old/i, 'old_string')] = v.old
  if (v.new !== undefined) out[pick(/new/i, 'new_string')] = v.new
  if (v.command !== undefined) out.command = v.command
  return out
}
