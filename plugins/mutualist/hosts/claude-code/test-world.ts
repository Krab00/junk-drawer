// Test helpers for the adapter tests: a world beneath the plugin answered from memory (no network, no process, no disk).
import type { HttpResponse, On } from 'claude-code'
import type { PromptOrigin } from 'claude-code'
import type { Engine, MockClock } from 'claude-code/testing'
import { mock } from 'claude-code/testing'
import { HOST_TOOL_SCHEMAS, resolvePath } from '../../core/tools'

export const KEY = 'test-key-123'
export const BASE = 'https://api.example.invalid/v1'
export const URL_ = BASE + '/chat/completions'
export const MODEL = 'test-model'
export const OPTS = { options: { base_url: BASE, api_key: KEY, model: MODEL } }
export const DATA = '/data/mutualist'
export const SESSION_CWD = '/work'
export const TOOL = 'mcp__mutualist__Agent'
export const DOCTOR_TOOL = 'mcp__mutualist__Doctor'

export interface Sent { url: string; init: { method: string; headers: Record<string, string>; body: string; timeoutMs: number } }
export interface Run { argv: string[]; init?: Record<string, unknown>; cwd?: string; timeoutMs?: number; sandbox?: boolean }
export interface ExecAnswer { exitCode: number; stdout: string; stderr: string; isStdoutTruncated?: boolean; isStderrTruncated?: boolean }

export interface World {
  files: Map<string, string>
  fileMtimes: Map<string, number>
  symlinks: Map<string, string>
  dirs: Set<string>
  fsCalls: string[]
  sent: Sent[]
  replies: HttpResponse[]
  modelsReplies: HttpResponse[] // answers for GET /models and GET /models/<id>
  modelGets: string[] // every GET /models URL, answered or not
  runs: Run[]
  commandRuns: { command: string; args: string }[]
  registered: Record<string, unknown>[]
  toolChecks: { tool: string; input: unknown; tool_use_id?: string | null }[]
  toolCalls: { tool: string; input: Record<string, unknown> }[]
  askCalls: { question: string; options: string[] }[]
  askUser?: (question: string, options: string[]) => string | Promise<string> | Error | { deny: string }
  checkTool: (tool: string, input: unknown) => { decision: 'allow' | 'ask' | 'deny'; reason?: string }
  callTool?: (tool: string, input: Record<string, unknown>) => { deny?: string; isError?: boolean; result?: unknown; text?: string } | Promise<{ deny?: string; isError?: boolean; result?: unknown; text?: string }>
  exec: (argv: string[]) => ExecAnswer | Error // an Error makes $.process.run reject (as on a timeout)
  gitInfo: { branch: string | null; dirtyCount?: number } | null
  platform: 'linux' | 'macos' | 'windows' | 'wsl' | 'unknown'
  body(i: number): { model: string; messages: { role: string; content: string | null; tool_call_id?: string; reasoning_content?: string }[]; tools: unknown[]; stream?: boolean; stream_options?: { include_usage: boolean }; max_tokens?: number; reasoning_effort?: string; chat_template_kwargs?: { enable_thinking: boolean } }
}

function isModelsAnswer(r: HttpResponse): boolean {
  try {
    const j = JSON.parse(r.text) as Record<string, unknown>
    return typeof j === 'object' && j !== null && !('choices' in j) && (Array.isArray(j.data) || 'context_length' in j)
  } catch {
    return false
  }
}

const DEFAULT_HOST_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash']

export function world(
  on: On,
  o: { dataDir?: string; hookEnvDeny?: string; env?: Record<string, string>; envDeny?: string; hostTools?: string[]; availableHostTools?: string[]; platform?: 'linux' | 'macos' | 'windows' | 'wsl' | 'unknown'; git?: { branch: string | null; dirtyCount?: number } | null; onChatFetch?: (e: Sent) => Promise<HttpResponse> | HttpResponse } = {},
): World {
  const w: World = {
    files: new Map(),
    fileMtimes: new Map(),
    symlinks: new Map(),
    dirs: new Set(['/', SESSION_CWD]),
    fsCalls: [],
    sent: [],
    replies: [],
    modelsReplies: [],
    modelGets: [],
    runs: [],
    commandRuns: [],
    registered: [],
    toolChecks: [],
    toolCalls: [],
    askCalls: [],
    checkTool: () => ({ decision: 'allow' }),
    exec: () => ({ exitCode: 0, stdout: '', stderr: '' }),
    gitInfo: o.git ?? null,
    platform: o.platform ?? 'linux',
    body: i => JSON.parse(w.sent[i]!.init.body),
  }

  const resolveSymlinks = (raw: string): { path: string; isLink: boolean; dangling: boolean } => {
    let cur = resolvePath(SESSION_CWD, raw)
    let isLink = false
    for (let depth = 0; depth < 20; depth++) {
      if (w.symlinks.has(cur)) {
        isLink = true
        const target = w.symlinks.get(cur)!
        const parent = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) || '/' : '/'
        cur = resolvePath(parent, target)
        continue
      }
      // Check ancestor symlinks
      let replaced = false
      const parts = cur.split('/').filter(Boolean)
      let prefix = ''
      for (let i = 0; i < parts.length; i++) {
        prefix += '/' + parts[i]
        if (w.symlinks.has(prefix)) {
          isLink = true
          const target = w.symlinks.get(prefix)!
          const parent = prefix.slice(0, prefix.lastIndexOf('/')) || '/'
          const base = resolvePath(parent, target)
          const rest = parts.slice(i + 1).join('/')
          cur = rest ? (base === '/' ? '/' + rest : base + '/' + rest) : base
          replaced = true
          break
        }
      }
      if (!replaced) break
    }
    const dangling = isLink && !w.files.has(cur) && !w.dirs.has(cur)
      && ![...w.files.keys()].some(p => p.startsWith((cur === '/' ? '' : cur) + '/'))
    return { path: cur, isLink, dangling }
  }

  const isExistingDir = (p: string): boolean => {
    if (p === '/' || w.dirs.has(p)) return true
    const prefix = p + '/'
    for (const k of w.files.keys()) if (k.startsWith(prefix)) return true
    for (const k of w.symlinks.keys()) if (k.startsWith(prefix)) return true
    return false
  }

  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.run', (_$, e) => { w.commandRuns.push({ command: e.command, args: e.args }); return {} })
  on('tool.register', (_$, e) => { w.registered.push(e as never); return { value: { tool: 'mcp__mutualist__' + e.name } } })
  if (o.hostTools !== undefined) {
    on('tool.list', () => ({ value: o.hostTools!.map(name => ({ name, description: name })) as never }))
  }
  on('session.cwd', () => ({ value: SESSION_CWD }))
  on('config.set', (_$, e) => ({ value: e.value }))
  on('process.hookEnv', () => (o.hookEnvDeny ? { deny: o.hookEnvDeny } : { value: { CLAUDE_PLUGIN_DATA: o.dataDir ?? DATA } }))
  if (o.envDeny !== undefined) {
    on('env.get', () => ({ deny: o.envDeny! }))
  } else {
    mock.env(on, o.env ?? { HOME: '/home/u' })
  }
  on('fs.exists', (_$, e) => {
    const r = resolveSymlinks(e.path)
    if (r.dangling) return { value: false }
    return { value: w.files.has(r.path) || isExistingDir(r.path) }
  })
  on('fs.stat', (_$, e) => {
    const norm = resolvePath(SESSION_CWD, e.path)
    const r = resolveSymlinks(norm)
    if (r.dangling) {
      return { value: { kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true } }
    }
    if (w.files.has(r.path)) {
      return {
        value: {
          kind: 'file' as const,
          size: w.files.get(r.path)!.length,
          mtimeMs: w.fileMtimes.get(r.path) ?? 0,
          isLink: r.isLink,
          ...(e.resolve ? { realPath: r.path } : {}),
        },
      }
    }
    if (isExistingDir(r.path)) {
      return {
        value: {
          kind: 'dir' as const,
          size: 0,
          mtimeMs: w.fileMtimes.get(r.path) ?? 0,
          isLink: r.isLink,
          ...(e.resolve ? { realPath: r.path } : {}),
        },
      }
    }
    return { deny: 'stat failed: ENOENT' }
  })
  on('fs.read', (_$, e) => {
    w.fsCalls.push('read ' + e.path)
    const t = w.files.get(e.path)
    return t === undefined ? { deny: 'ENOENT ' + e.path } : { value: t }
  })
  on('fs.write', (_$, e) => {
    w.fsCalls.push('write ' + e.path)
    w.files.set(e.path, String(e.text))
    w.fileMtimes.set(e.path, Math.max(Date.now(), (w.fileMtimes.get(e.path) ?? 0) + 1))
    return { value: undefined }
  })
  on('fs.list', (_$, e) => {
    const dir = resolvePath(SESSION_CWD, e.path ?? SESSION_CWD)
    const prefix = dir === '/' ? '/' : dir + '/'
    const seen = new Map<string, { name: string; kind: 'file' | 'dir' | 'other'; size: number; mtimeMs: number; isLink: boolean }>()
    for (const [p, text] of w.files) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash === -1) {
        seen.set(rest, { name: rest, kind: 'file', size: text.length, mtimeMs: w.fileMtimes.get(p) ?? 0, isLink: false })
      } else {
        const sub = rest.slice(0, slash)
        if (!seen.has(sub)) seen.set(sub, { name: sub, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
      }
    }
    for (const d of w.dirs) {
      if (!d.startsWith(prefix)) continue
      const rest = d.slice(prefix.length)
      if (!rest || rest.includes('/')) continue
      if (!seen.has(rest)) seen.set(rest, { name: rest, kind: 'dir', size: 0, mtimeMs: w.fileMtimes.get(d) ?? 0, isLink: false })
    }
    for (const s of w.symlinks.keys()) {
      if (!s.startsWith(prefix)) continue
      const rest = s.slice(prefix.length)
      if (!rest || rest.includes('/')) continue
      if (!seen.has(rest)) seen.set(rest, { name: rest, kind: 'other', size: 0, mtimeMs: 0, isLink: true })
    }
    if (!isExistingDir(dir) && seen.size === 0) return { deny: 'ENOENT ' + dir }
    return { value: [...seen.values()] }
  })
  on('fs.remove', (_$, e) => {
    const norm = resolvePath(SESSION_CWD, e.path)
    w.fsCalls.push('remove ' + norm)
    if (w.files.delete(norm)) {
      w.fileMtimes.delete(norm)
      return { value: undefined }
    }
    if (w.dirs.delete(norm)) return { value: undefined }
    return { deny: 'ENOENT ' + norm }
  })
  on('fs.rename', (_$, e) => {
    const from = resolvePath(SESSION_CWD, e.from)
    const to = resolvePath(SESSION_CWD, e.to)
    if (!w.files.has(from) || w.symlinks.has(from)) return { deny: 'ENOENT ' + from }
    const text = w.files.get(from)!
    const mtime = w.fileMtimes.get(from)
    w.files.set(to, text)
    if (mtime !== undefined) w.fileMtimes.set(to, mtime)
    else w.fileMtimes.delete(to)
    w.files.delete(from)
    w.fileMtimes.delete(from)
    w.fsCalls.push('rename ' + from + ' -> ' + to)
    return { value: undefined }
  })
  on('session.info', () => ({ value: { transcriptPath: '', platform: w.platform, isHosted: false } }))
  on('vcs.detect', (_$, e) => {
    if (!w.gitInfo) return null
    const p = resolvePath(SESSION_CWD, e.path)
    if (p !== SESSION_CWD && !p.startsWith(SESSION_CWD + '/')) return null
    return { vcs: 'git', root: SESSION_CWD, mainRoot: SESSION_CWD, revision: 'abc1234', branch: w.gitInfo.branch, defaultBranch: 'main', remote: null }
  })
  on('vcs.status', () => {
    if (!w.gitInfo) return { unknown: 'no repo' }
    const count = w.gitInfo.dirtyCount ?? 0
    const changes = Array.from({ length: count }, (_, idx) => ({ path: `f${idx}.ts`, state: 'modified' as const }))
    return { changes, unpublished: 0 }
  })
  on('process.run', (_$, e) => {
    const init = (e as { init?: { cwd?: string; timeoutMs?: number; sandbox?: boolean } }).init
    w.runs.push({ argv: [...e.argv], init, cwd: init?.cwd, timeoutMs: init?.timeoutMs, sandbox: init?.sandbox })
    const r = w.exec([...e.argv])
    return r instanceof Error
      ? { deny: r.message }
      : { value: { isStdoutTruncated: false, isStderrTruncated: false, ...r } }
  })
  const availTools = o.availableHostTools ?? DEFAULT_HOST_TOOLS
  for (const name of availTools) {
    on('tool.check', { tool: name }, (_$, e) => {
      w.toolChecks.push({ tool: e.tool, input: e.input, tool_use_id: e.tool_use_id })
      const v = w.checkTool(e.tool, e.input)
      // Mirror real Claude Code (claude-code.d.ts): $.tool.call sets e.tool_use_id and treats 'ask' as 'allow'
      // (only 'deny' blocks $.tool.call), whereas direct $.tool.check (!e.tool_use_id) reports 'ask'.
      if (e.tool_use_id && v.decision === 'ask') return { decision: 'allow' }
      return v
    })
  }
  on('tool.call', async (_$, e) => {
    const raw = e as unknown as Record<string, unknown>
    const input: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (k !== 'tool' && k !== 'tool_use_id' && k !== 'agentId') input[k] = v
    }
    if (e.tool === 'AskUserQuestion') {
      const qs = (input.questions as Array<{ question: string; options?: Array<{ label: string }> }> | undefined) ?? []
      const q = qs[0]?.question ?? ''
      const opts = (qs[0]?.options ?? []).map(x => x.label)
      w.askCalls.push({ question: q, options: opts })
      if (!w.askUser) return { deny: 'no UI available (-p)' } as never
      const ans = await w.askUser(q, opts)
      if (ans instanceof Error) return { deny: ans.message } as never
      if (typeof ans === 'object' && ans !== null && 'deny' in ans) return ans as never
      return { result: { questions: qs, answers: { [q]: ans } }, text: ans } as never
    }
    w.toolCalls.push({ tool: e.tool, input })
    if (w.callTool) return w.callTool(e.tool, input) as never
    switch (e.tool) {
      case 'Read': {
        const p = String(input.file_path ?? '')
        const t = w.files.get(p)
        return (t === undefined ? { isError: true, result: 'ENOENT: ' + p, text: 'ENOENT: ' + p } : { result: { text: t }, text: t }) as never
      }
      case 'Write': {
        const p = String(input.file_path ?? '')
        const c = String(input.content ?? '')
        w.files.set(p, c)
        w.fileMtimes.set(p, Math.max(Date.now(), (w.fileMtimes.get(p) ?? 0) + 1))
        return { result: {}, text: 'Wrote ' + c.length + ' chars to ' + p } as never
      }
      case 'Edit': {
        const p = String(input.file_path ?? '')
        const oldStr = String(input.old_string ?? '')
        const newStr = String(input.new_string ?? '')
        const t = w.files.get(p)
        if (t === undefined) return { isError: true, result: 'ENOENT: ' + p, text: 'ENOENT: ' + p } as never
        const at = t.indexOf(oldStr)
        if (at === -1) return { isError: true, result: 'old_string not found', text: 'old_string not found' } as never
        w.files.set(p, t.slice(0, at) + newStr + t.slice(at + oldStr.length))
        w.fileMtimes.set(p, Math.max(Date.now(), (w.fileMtimes.get(p) ?? 0) + 1))
        return { result: {}, text: 'Edited ' + p } as never
      }
      case 'Grep': {
        const pat = String(input.pattern ?? '')
        const prefix = typeof input.path === 'string' ? input.path : ''
        const hits: string[] = []
        for (const [p, content] of w.files) {
          if (prefix && !p.startsWith(prefix)) continue
          if (new RegExp(pat).test(content)) hits.push(p)
        }
        const out = hits.join('\n')
        return { result: { matches: hits }, text: out } as never
      }
      case 'Glob': {
        const pat = String(input.pattern ?? '')
        const prefix = typeof input.path === 'string' ? input.path : ''
        const re = new RegExp('^.*' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
        const hits = [...w.files.keys()].filter(p => (!prefix || p.startsWith(prefix)) && re.test(p))
        return { result: { files: hits }, text: hits.join('\n') } as never
      }
      case 'Bash': {
        const cmd = String(input.command ?? '')
        const argv = ['bash', '-c', cmd]
        w.runs.push({ argv, init: { cwd: SESSION_CWD, timeoutMs: input.timeout ?? 120_000 } })
        const r = w.exec(argv)
        if (r instanceof Error) return { isError: true, result: r.message, text: r.message } as never
        const isVerifyWrap = cmd.includes('_mf=$(mktemp') && cmd.includes('__MUTUALIST_RC__=%d')
        if (isVerifyWrap) {
          if (r.isStdoutTruncated || r.stdout.includes('</persisted-output>')) {
            const out = `exit code: ${r.exitCode}\nstdout:\n${r.stdout}${r.stderr ? '\nstderr:\n' + r.stderr : ''}`
            return (r.exitCode !== 0 ? { isError: true, result: out, text: out } : { result: r, text: out }) as never
          }
          let body = r.stdout
          if (!body.includes('__MUTUALIST_RC__=')) {
            const combined = r.stderr ? (body ? body + (body.endsWith('\n') ? '' : '\n') + r.stderr : r.stderr) : body
            const lines = combined.split('\n')
            const bytes = new TextEncoder().encode(combined)
            let formatted = combined
            if (lines.length > 120 || bytes.length > 7000) {
              const head = lines.slice(0, 60).join('\n')
              const tail = lines.slice(-60).join('\n')
              const headCut = head.length > 3500 ? head.slice(0, 3500) : head
              const tailCut = tail.length > 3500 ? tail.slice(tail.length - 3500) : tail
              formatted = `${headCut}\n... [verify output truncated: ${lines.length} lines] ...\n${tailCut}`
            }
            body = formatted + (formatted && !formatted.endsWith('\n') ? '\n' : '') + `__MUTUALIST_RC__=${r.exitCode}\n`
          }
          const out = `exit code: 0\nstdout:\n${body}`
          return { result: { ...r, exitCode: 0, stdout: body }, text: out } as never
        }
        const out = `exit code: ${r.exitCode}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`
        return (r.exitCode !== 0 ? { isError: true, result: out, text: out } : { result: r, text: out }) as never
      }
      default:
        return { deny: 'unknown tool ' + e.tool } as never
    }
  })
  on('http.fetch', (_$, e) => {
    // D1: GET /models and GET /models/<id> (context discovery) are answered from w.modelsReplies, else from the head of
    // w.replies only when that head is a models answer (Doctor tests), else 404; an unanswered GET is not put in w.sent.
    const ev = e as unknown as Sent
    if ((ev.init?.method ?? 'GET').toUpperCase() === 'GET' && /\/models(?:\/[^/]+)?$/.test(ev.url)) {
      w.modelGets.push(ev.url)
      const head = w.replies[0]
      const r = w.modelsReplies.shift() ?? (head && isModelsAnswer(head) ? w.replies.shift() : undefined)
      if (!r) return { value: { status: 404, ok: false, headers: {}, text: '{}' } as HttpResponse }
      w.sent.push(e as never)
      return { value: r }
    }
    w.sent.push(e as never)
    if (o.onChatFetch) {
      return Promise.resolve(o.onChatFetch(ev)).then(value => ({ value }))
    }
    const r = w.replies.shift()
    return r ? { value: r } : { deny: 'test: no reply queued' }
  })
  return w
}

export const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

export const run = ($: Engine, args: Record<string, unknown>) =>
  $.tool.run({ tool: TOOL, tool_use_id: 'tu1', ...args } as never) as Promise<{ result?: string; deny?: string }>

export const runDoctorTool = ($: Engine, args: Record<string, unknown> = {}) =>
  $.tool.run({ tool: DOCTOR_TOOL, tool_use_id: 'tu_doc', ...args } as never) as Promise<{ result?: string; deny?: string }>

export const sourceCommand = ($: Engine, args: string, o?: { origin?: PromptOrigin }) =>
  $.command.run({
    command: 'mutualist:source',
    args,
    origin: o?.origin ?? { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  }) as Promise<{ text?: string; isTextDisplayOnly?: true; exitCode?: number }>

// Moves a mocked clock on until the call settles (backoff waits of any length).
export async function drain<T>(clock: MockClock, p: Promise<T>): Promise<T> {
  let done = false
  p.then(() => { done = true }, () => { done = true })
  for (let i = 0; i < 200 && !done; i++) await clock.advance(60_000)
  return p
}

// Arguments for a host agent tool, named as its schema names them.
export function args(tool: string, v: { path?: string; content?: string; old?: string; new?: string; command?: string; pattern?: string }): Record<string, unknown> {
  const schema = HOST_TOOL_SCHEMAS.find(s => s.function.name === tool)
  const keys = Object.keys((schema?.function.parameters as { properties?: object } | undefined)?.properties ?? {})
  const pick = (re: RegExp, fallback: string) => keys.find(k => re.test(k)) ?? fallback
  const out: Record<string, unknown> = {}
  if (v.path !== undefined) out[pick(/file_path|path/i, 'file_path')] = v.path
  if (v.content !== undefined) out[pick(/content|text|data/i, 'content')] = v.content
  if (v.old !== undefined) out[pick(/old/i, 'old_string')] = v.old
  if (v.new !== undefined) out[pick(/new/i, 'new_string')] = v.new
  if (v.command !== undefined) out.command = v.command
  if (v.pattern !== undefined) out.pattern = v.pattern
  return out
}
