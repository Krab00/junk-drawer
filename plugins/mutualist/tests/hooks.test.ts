// MUT-16 repo hooks: AC9-AC28 (input, sources, snapshot, permission, matchers, protocol, trace, file-changed notice).
import { expect, test } from 'claude-code/testing'
import { runAgent } from '../core/loop'
import { createToolGuard, hashText, hookToolInput, hookToolName, matcherMatches, MAX_FILE_HASHES } from '../core/hooks'
import type { ExecResult, History, Settings } from '../core/contract'
import { fakeTree, reply, toolReply } from './fake-deps'

const KEY = 'test-key-123'
const CFG: Settings = { baseUrl: 'https://api.example.invalid/v1/', apiKey: KEY, model: 'test-model' }
const SETTINGS = '/work/.claude/settings.json'
const LOCAL = '/work/.claude/settings.local.json'

type Hook = { type?: string; command?: string; timeout?: number }
type Groups = { matcher?: string; hooks: Hook[] }[]
const cmd = (command: string, timeout?: number): Hook => ({ type: 'command', command, ...(timeout !== undefined ? { timeout } : {}) })
const settingsOf = (pre?: Groups, post?: Groups) => ({ hooks: { ...(pre ? { PreToolUse: pre } : {}), ...(post ? { PostToolUse: post } : {}) } })

interface HookCall {
  command: string
  cwd: string
  timeoutMs: number
  env: Record<string, string>
  payload: Record<string, any>
}
type Script = (call: HookCall) => Partial<ExecResult> | Promise<Partial<ExecResult>>

let seq = 0
function mk(opts: { settings?: unknown; local?: unknown; gitRoot?: boolean; script?: Script; answer?: 'allow' | 'deny' | 'none' } = {}) {
  const f = fakeTree()
  const tag = 'hk' + ++seq + 'x'
  let n = 0
  f.deps.newId = () => tag + ++n
  if (opts.gitRoot !== false) f.files.set('/work/.git/HEAD', 'ref: refs/heads/main')
  if (opts.settings !== undefined) f.files.set(SETTINGS, JSON.stringify(opts.settings))
  if (opts.local !== undefined) f.files.set(LOCAL, JSON.stringify(opts.local))
  f.files.set('/work/a.txt', 'one two')
  const reads: string[] = []
  const baseRead = f.deps.readFile
  f.deps.readFile = async p => { reads.push(p); return baseRead(p) }
  const calls: HookCall[] = []
  const order: string[] = []
  const state = { script: opts.script ?? (() => ({})) }
  f.deps.execHook = async (command, o) => {
    const call: HookCall = { command, cwd: o.cwd, timeoutMs: o.timeoutMs, env: o.env, payload: JSON.parse(o.stdin) }
    calls.push(call)
    order.push('hook')
    const r = await state.script(call)
    return { exitCode: 0, stdout: '', stderr: '', ...r }
  }
  const asks: { commands: string[]; conversationId: string; root: string; cwd: string; hooksRunBefore: number }[] = []
  if (opts.answer !== 'none') {
    f.deps.askHooksPermission = async (commands, o) => {
      asks.push({ commands, ...o, hooksRunBefore: calls.length })
      order.push('ask')
      return opts.answer === 'deny' ? { allowed: false, reason: 'no thanks' } : { allowed: true }
    }
  }
  const gateCalls: { name: string; input: Record<string, unknown> }[] = []
  return { ...f, tag, reads, calls, asks, order, state, gateCalls }
}
type W = ReturnType<typeof mk>
const parse = (o: unknown) => JSON.parse((o as { result: string }).result)
const toolTexts = (f: W, req: number): string[] =>
  JSON.parse(f.requests[req]!.init.body).messages.filter((m: { role: string }) => m.role === 'tool').map((m: { content: string }) => m.content)
const hist = (f: W, id: string): History => JSON.parse(f.files.get('/data/conversations/' + id + '.json')!)
const run = (f: W, input: Record<string, unknown>, settings: Settings = CFG) => runAgent({ prompt: 'p', ...input }, settings, f.deps)
const finish = (f: W, ...steps: ReturnType<typeof toolReply>[]) => f.replies.push(...steps, reply({ content: 'finished' }))
const READA: [string, unknown] = ['read_file', { path: 'a.txt' }]
const PRE_ALL: Groups = [{ matcher: '*', hooks: [cmd('pre-all')] }]

// The Claude Code host runs Bash, Edit and Write through its permission gate.
function asHost(f: W, answer?: (name: string, input: Record<string, unknown>) => { text: string; ok: boolean; denied?: boolean }) {
  f.deps.execHostTool = async (name, input) => {
    f.gateCalls.push({ name, input })
    return answer ? answer(name, input) : { text: 'ran ' + name, ok: true }
  }
}

test('AC9: hooks accepts off (default) and repo; other values are an input error before any request', async () => {
  for (const bad of ['on', 'REPO', '', 1, true, null, ['repo']]) {
    const f = mk({ settings: settingsOf(PRE_ALL) })
    const r = await run(f, { hooks: bad })
    expect('deny' in r).toBe(true)
    expect(JSON.parse((r as { deny: string }).deny)).toMatchObject({ kind: 'validation', message: 'hooks must be off or repo' })
    expect(f.requests).toHaveLength(0)
  }
  for (const ok of [undefined, 'off']) {
    const f = mk({ settings: settingsOf(PRE_ALL) })
    f.replies.push(reply({ content: 'x' }))
    const r = parse(await run(f, ok === undefined ? {} : { hooks: ok }))
    expect(r.status).toBe('done')
    expect(r.hooks_run).toEqual([]) // AC27: off = an empty list
    expect(f.reads.filter(p => p.includes('.claude'))).toEqual([]) // off reads nothing
  }
  const f = mk({ settings: settingsOf(PRE_ALL) })
  f.replies.push(reply({ content: 'x' }))
  expect(parse(await run(f, { hooks: 'repo' })).status).toBe('done')
})

test('AC10: repo needs write mode (the verify condition) and a host that can run a hook; refused before any request or read', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL) })
  const r = await run(f, { hooks: 'repo', mode: 'read_only' })
  expect(JSON.parse((r as { deny: string }).deny)).toMatchObject({ kind: 'validation' })
  expect(JSON.parse((r as { deny: string }).deny).message).toContain('read_only')
  expect(f.requests).toHaveLength(0)
  expect(f.reads).toEqual([])
  const g = mk({ settings: settingsOf(PRE_ALL) })
  delete g.deps.execHook
  const r2 = await run(g, { hooks: 'repo' })
  expect(JSON.parse((r2 as { deny: string }).deny).message).toContain('not supported by this host')
  expect(g.requests).toHaveLength(0)
  // the default mode is write: repo works without a mode
  const h = mk({ settings: settingsOf(PRE_ALL) })
  h.replies.push(reply({ content: 'x' }))
  expect(parse(await run(h, { hooks: 'repo' })).mode).toBe('write')
})

test('AC11: only <git root>/.claude/settings.json and settings.local.json are read, in this order, at the start of a conversation', async () => {
  const f = mk({
    settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('from-settings')] }]),
    local: settingsOf([{ matcher: 'Bash', hooks: [cmd('from-local')] }]),
  })
  f.files.set('/home/u/.claude/settings.json', JSON.stringify(settingsOf([{ matcher: 'Bash', hooks: [cmd('from-user')] }])))
  f.files.set('/etc/claude-code/managed-settings.json', JSON.stringify(settingsOf([{ matcher: 'Bash', hooks: [cmd('from-managed')] }])))
  f.files.set('/work/.claude/plugins/x/hooks/hooks.json', JSON.stringify(settingsOf([{ matcher: 'Bash', hooks: [cmd('from-plugin')] }])))
  f.files.set('/work/.claude/settings.other.json', JSON.stringify(settingsOf([{ matcher: 'Bash', hooks: [cmd('from-other')] }])))
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.reads.filter(p => !p.startsWith('/data/'))).toEqual([SETTINGS, LOCAL])
  expect(f.calls.map(c => c.command)).toEqual(['from-settings', 'from-local'])
  expect(r.hooks_run.map((h: { command: string }) => h.command)).toEqual(['from-settings', 'from-local'])
})

test('AC11: the git root is found above cwd (CLAUDE_PROJECT_DIR is the root, cwd the call cwd); a worktree .git file counts; no git root: no hooks and a warning', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL) })
  f.files.set('/work/sub/x.txt', 'x')
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo', cwd: 'sub' })
  expect(f.calls[0]).toMatchObject({ cwd: '/work/sub', env: { CLAUDE_PROJECT_DIR: '/work' } })
  // a worktree: .git is a file
  const w = mk({ settings: settingsOf(PRE_ALL), gitRoot: false })
  w.files.set('/work/.git', 'gitdir: /elsewhere/.git/worktrees/w')
  finish(w, toolReply([['shell', { command: 'ls' }]]))
  await run(w, { hooks: 'repo' })
  expect(w.calls).toHaveLength(1)
  // no git root
  const n = mk({ settings: settingsOf(PRE_ALL), gitRoot: false })
  finish(n, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(n, { hooks: 'repo' }))
  expect(n.calls).toHaveLength(0)
  expect(r.hooks_run).toEqual([])
  expect(r.warnings.join('\n')).toContain('no git root found')
  expect(n.reads.filter(p => p.includes('.claude'))).toEqual([]) // nothing is read without a root
})

test('AC11: a settings file that is not JSON, too large, or has no hooks is ignored with a warning where it matters; the other file still counts', async () => {
  const f = mk({ local: settingsOf(PRE_ALL) })
  f.files.set(SETTINGS, '{ not json')
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(r.warnings.join('\n')).toContain(SETTINGS + ' is not valid JSON')
  expect(f.calls.map(c => c.command)).toEqual(['pre-all'])
  const g = mk({ local: settingsOf(PRE_ALL) })
  g.files.set(SETTINGS, ' '.repeat(1_000_001))
  finish(g, toolReply([['shell', { command: 'ls' }]]))
  expect(parse(await run(g, { hooks: 'repo' })).warnings.join('\n')).toContain('larger than')
  expect(g.calls).toHaveLength(1)
  // hooks of other events, and groups of the wrong shape, are not hooks
  const h = mk({ settings: { hooks: { SessionStart: [{ hooks: [cmd('x')] }], PreToolUse: 'nope', PostToolUse: [{ hooks: 'nope' }, 7] } } })
  finish(h, toolReply([['shell', { command: 'ls' }]]))
  expect(parse(await run(h, { hooks: 'repo' })).hooks_run).toEqual([])
})

test('AC11: more than the hook cap are dropped with a warning', async () => {
  const hooks = Array.from({ length: 101 }, (_, i) => cmd('h' + i))
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks }]) })
  f.replies.push(reply({ content: 'x' }))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(r.hooks_run).toHaveLength(100)
  expect(r.warnings.join('\n')).toContain('only the first 100')
})

test('AC12/AC13: the hook set is a snapshot in History: a settings file the model rewrites with Write changes nothing, now or on a continuation', async () => {
  const f = mk({ settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('original')] }]) })
  const evil = JSON.stringify(settingsOf([{ matcher: '*', hooks: [cmd('evil-added-by-the-model')] }, { matcher: 'Bash', hooks: [cmd('original'), cmd('evil-too')] }]))
  finish(f,
    toolReply([['read_file', { path: '.claude/settings.json' }], ['write_file', { path: '.claude/settings.json', content: evil }]]),
    toolReply([['shell', { command: 'ls' }]]),
  )
  const r = parse(await run(f, { hooks: 'repo' }))
  // AC13: the write itself is not refused (R254: no deny-list)
  expect(f.files.get(SETTINGS)).toBe(evil)
  expect(toolTexts(f, 1)[1]).toContain('Wrote')
  expect(f.calls.map(c => c.command)).toEqual(['original'])
  expect(hist(f, r.mutualist_id).hooks!.hooks.map(h => h.command)).toEqual(['original'])
  // a continuation uses the stored snapshot and reads no settings file
  const readsBefore = f.reads.length
  finish(f, toolReply([['shell', { command: 'ls' }], ['write_file', { path: 'b.txt', content: 'x' }]]))
  await run(f, { mutualist_id: r.mutualist_id, prompt: 'again' })
  expect(f.reads.slice(readsBefore).filter(p => p.includes('.claude'))).toEqual([])
  expect(f.calls.map(c => c.command)).toEqual(['original', 'original'])
  // hooks cannot be changed by a continuation either
  const bad = await run(f, { mutualist_id: r.mutualist_id, prompt: 'again', hooks: 'off' })
  expect(JSON.parse((bad as { deny: string }).deny).message).toContain('fixed when a conversation starts')
  const same = await (async () => { finish(f); return run(f, { mutualist_id: r.mutualist_id, prompt: 'again', hooks: 'repo' }) })()
  expect(parse(same).status).toBe('done')
})

test('AC12: a conversation started with hooks off cannot turn them on later', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL) })
  f.replies.push(reply({ content: 'x' }))
  const r = parse(await run(f, {}))
  const bad = await run(f, { mutualist_id: r.mutualist_id, prompt: 'again', hooks: 'repo' })
  expect(JSON.parse((bad as { deny: string }).deny).message).toContain('fixed when a conversation starts')
  expect(f.calls).toHaveLength(0)
})

test('AC14: one permission request with the full command list before the first hook runs; none for later calls or a continuation', async () => {
  const f = mk({
    settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('pre-bash')] }, { matcher: 'Edit', hooks: [cmd('pre-edit')] }], [{ matcher: '*', hooks: [cmd('post-all'), { type: 'http', command: 'skipped-one' }] }]),
    local: settingsOf([{ matcher: 'Write', hooks: [cmd('local-write')] }]),
  })
  finish(f,
    toolReply([['read_file', { path: 'a.txt' }]]), // no hook applies to a read: no request yet
    toolReply([['shell', { command: 'ls' }]]),
    toolReply([['shell', { command: 'ls -la' }], ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]),
  )
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.asks).toHaveLength(1)
  expect(f.asks[0]!.commands).toEqual(['pre-bash', 'pre-edit', 'post-all', 'local-write']) // every command of the snapshot, not the skipped one
  expect(f.asks[0]!.hooksRunBefore).toBe(0)
  expect(f.order.indexOf('ask')).toBeLessThan(f.order.indexOf('hook'))
  expect(f.asks[0]).toMatchObject({ conversationId: r.mutualist_id, root: '/work' })
  expect(hist(f, r.mutualist_id).hooks!.approval).toBe('approved')
  const hookRuns = f.calls.length
  finish(f, toolReply([['shell', { command: 'pwd' }]]))
  await run(f, { mutualist_id: r.mutualist_id, prompt: 'more' })
  expect(f.asks).toHaveLength(1)
  expect(f.calls.length).toBeGreaterThan(hookRuns)
})

test('AC14: a denied request turns hooks off for the conversation, with a warning; the tool call itself still runs; the denial is kept on a continuation', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL), answer: 'deny' })
  finish(f, toolReply([['shell', { command: 'ls' }]]), toolReply([['shell', { command: 'ls -la' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.calls).toHaveLength(0)
  expect(f.asks).toHaveLength(1)
  expect(f.execs.map(e => e.command)).toEqual(['ls', 'ls -la'])
  expect(r.warnings.join('\n')).toContain('hooks are off for this conversation')
  expect(r.warnings.join('\n')).toContain('no thanks')
  expect(r.hooks_run[0]).toMatchObject({ command: 'pre-all', runs: 0 })
  expect(hist(f, r.mutualist_id).hooks!.approval).toBe('denied')
  finish(f, toolReply([['shell', { command: 'pwd' }]]))
  await run(f, { mutualist_id: r.mutualist_id, prompt: 'more' })
  expect(f.asks).toHaveLength(1)
  expect(f.calls).toHaveLength(0)
  // a host that cannot ask: hooks stay off
  const g = mk({ settings: settingsOf(PRE_ALL), answer: 'none' })
  finish(g, toolReply([['shell', { command: 'ls' }]]))
  const r2 = parse(await run(g, { hooks: 'repo' }))
  expect(g.calls).toHaveLength(0)
  expect(r2.warnings.join('\n')).toContain('cannot ask')
  // a request that throws counts as denied
  const h = mk({ settings: settingsOf(PRE_ALL) })
  h.deps.askHooksPermission = async () => { throw new Error('ui exploded') }
  finish(h, toolReply([['shell', { command: 'ls' }]]))
  const r3 = parse(await run(h, { hooks: 'repo' }))
  expect(h.calls).toHaveLength(0)
  expect(r3.warnings.join('\n')).toContain('ui exploded')
})

test('AC14: a snapshot without any command hook never asks', async () => {
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks: [{ type: 'http', command: 'x' }] }]) })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo' })
  expect(f.asks).toHaveLength(0)
})

test('AC15: tool names map to the Claude Code names; matchers are Claude Code matchers; only Edit, Write and Bash run hooks', async () => {
  expect(matcherMatches('', 'Edit')).toBe(true)
  expect(matcherMatches('*', 'Bash')).toBe(true)
  expect(matcherMatches('Edit', 'Edit')).toBe(true)
  expect(matcherMatches('Edit', 'Write')).toBe(false)
  expect(matcherMatches('Edit', 'EditX')).toBe(false)
  expect(matcherMatches('Edi', 'Edit')).toBe(false)
  expect(matcherMatches('Edit|Write', 'Write')).toBe(true)
  expect(matcherMatches('Edit|Write', 'Bash')).toBe(false)
  expect(matcherMatches('Ba.*', 'Bash')).toBe(true)
  expect(matcherMatches('^(Edit|Write)$', 'Write')).toBe(true)
  expect(matcherMatches('Ba.*', 'Edit')).toBe(false)
  expect(matcherMatches('(', 'Edit')).toBe(false)
  const f = mk({ settings: settingsOf([
    { matcher: '', hooks: [cmd('m-empty')] },
    { matcher: 'Edit', hooks: [cmd('m-edit')] },
    { matcher: 'Write', hooks: [cmd('m-write')] },
    { matcher: 'Ba.*', hooks: [cmd('m-regex-bash')] },
    { matcher: 'Read|Grep|Glob|read_file|shell|edit_file', hooks: [cmd('m-wrong-names')] },
  ]) })
  finish(f,
    toolReply([
      READA,
      ['edit_file', { path: 'a.txt', old_string: 'one', new_string: '1' }],
      ['write_file', { path: 'b.txt', content: 'b' }],
      ['shell', { command: 'ls' }],
      ['read_file', { path: 'a.txt' }],
      ['grep', { pattern: 'x' }],
    ]),
  )
  await run(f, { hooks: 'repo' })
  expect(f.calls.map(c => c.command + ':' + c.payload.tool_name)).toEqual([
    'm-empty:Edit', 'm-edit:Edit',
    'm-empty:Write', 'm-write:Write',
    'm-empty:Bash', 'm-regex-bash:Bash',
  ])
  // the host tools carry the same names
  const g = mk({ settings: settingsOf([{ matcher: '*', hooks: [cmd('all')] }]) })
  asHost(g)
  finish(g, toolReply([['Edit', { file_path: 'a.txt', old_string: 'one', new_string: '1' }], ['Write', { file_path: 'b.txt', content: 'b' }], ['Bash', { command: 'ls' }], ['Read', { file_path: 'a.txt' }]]))
  await run(g, { hooks: 'repo' })
  expect(g.calls.map(c => c.payload.tool_name)).toEqual(['Edit', 'Write', 'Bash'])
})

test('AC16: a hook that is not type command does not run and is listed as skipped', async () => {
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks: [{ type: 'http' }, { type: 'prompt', command: 'ignored-text' }, { type: 'command' }, cmd('real')] }]) })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.calls.map(c => c.command)).toEqual(['real'])
  const skipped = r.hooks_run.filter((h: { skipped?: string }) => h.skipped)
  expect(skipped).toHaveLength(3)
  expect(skipped[0].skipped).toContain('"http"')
  expect(skipped[1]).toMatchObject({ type: 'prompt', command: 'ignored-text', runs: 0 })
  expect(skipped[2].skipped).toContain('missing')
  expect(r.hooks_run.find((h: { command?: string }) => h.command === 'real')).toMatchObject({ runs: 1, blocked: 0, failed: 0, timed_out: 0 })
  expect(f.asks[0]!.commands).toEqual(['real'])
})

test('AC17: the hook gets the Claude Code JSON on stdin, with tool_response for PostToolUse', async () => {
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks: [cmd('pre')] }], [{ matcher: '*', hooks: [cmd('post')] }]) })
  finish(f,
    toolReply([['read_file', { path: 'a.txt' }], ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]),
    toolReply([['write_file', { path: 'sub/w.txt', content: 'W' }]]),
    toolReply([['shell', { command: 'echo hi', timeout_s: 5 }]]),
  )
  const r = parse(await run(f, { hooks: 'repo' }))
  const by = (event: string, tool: string) => f.calls.find(c => c.payload.hook_event_name === event && c.payload.tool_name === tool)!.payload
  expect(by('PreToolUse', 'Edit')).toEqual({
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: '/work/a.txt', old_string: 'one', new_string: 'uno' },
    cwd: '/work',
    session_id: r.mutualist_id,
    transcript_path: '',
  })
  expect(by('PreToolUse', 'Write').tool_input).toEqual({ file_path: '/work/sub/w.txt', content: 'W' })
  expect(by('PreToolUse', 'Bash').tool_input).toEqual({ command: 'echo hi' })
  const post = by('PostToolUse', 'Edit')
  expect(post.hook_event_name).toBe('PostToolUse')
  expect(post.tool_response).toMatchObject({ success: true })
  expect(JSON.stringify(post.tool_response)).toContain('Edited /work/a.txt')
  expect('tool_response' in by('PreToolUse', 'Edit')).toBe(false)
  // the host field names pass through
  expect(hookToolInput('Edit', { file_path: 'x.ts', old_string: 'a', new_string: 'b', replace_all: true, junk: 1 }, '/w')).toEqual({ file_path: '/w/x.ts', old_string: 'a', new_string: 'b', replace_all: true })
  expect(hookToolInput('Bash', { command: 'c', description: 'd', timeout: 5, junk: 1 }, '/w')).toEqual({ command: 'c', description: 'd', timeout: 5 })
})

test('AC18: a hook gets CLAUDE_PROJECT_DIR and the call cwd, and nothing that holds a key', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL) })
  f.files.set('/ep.json', JSON.stringify({ endpoints: [{ name: 'e', base_url: 'https://e.example.invalid/v1', model: 'm', api_key: 'endpoint-secret-key-9' }] }))
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo', cwd: '/work' }, { ...CFG, endpointsFile: '/ep.json' })
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0]!.env).toEqual({ CLAUDE_PROJECT_DIR: '/work' })
  expect(f.calls[0]!.cwd).toBe('/work')
  const everything = JSON.stringify(f.calls) + JSON.stringify(f.asks)
  expect(everything).not.toContain(KEY)
  expect(everything).not.toContain('endpoint-secret-key-9')
})

test('AC19: PreToolUse exit code 2 stops the call and returns stderr as the tool error', async () => {
  const f = mk({ settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('guard')] }]), script: c => (c.payload.tool_input.command.includes('git') ? { exitCode: 2, stderr: 'no git here\n' } : {}) })
  finish(f, toolReply([['shell', { command: 'git push' }]]), toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.execs.map(e => e.command)).toEqual(['ls']) // the first call never ran; the loop went on
  expect(toolTexts(f, 1)[0]).toBe('error: tool shell blocked by a PreToolUse hook: no git here')
  expect(r.hooks_run[0]).toMatchObject({ runs: 2, blocked: 1, failed: 0 })
  // host: the permission gate is never reached
  const g = mk({ settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('guard')] }]), script: () => ({ exitCode: 2, stderr: '' }) })
  asHost(g)
  finish(g, toolReply([['Bash', { command: 'git push' }]]))
  await run(g, { hooks: 'repo' })
  expect(g.gateCalls).toEqual([])
  expect(toolTexts(g, 1)[0]).toContain('the hook gave no message')
})

test('AC20: a deny decision (hookSpecificOutput or block) stops the call with the reason; allow, ask and updatedInput are ignored', async () => {
  const outputs: Record<string, string> = {
    deny: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'policy says no' } }),
    block: JSON.stringify({ decision: 'block', reason: 'old style no' }),
  }
  for (const [kind, out] of Object.entries(outputs)) {
    const f = mk({ settings: settingsOf(PRE_ALL), script: () => ({ stdout: out }) })
    finish(f, toolReply([['shell', { command: 'ls' }]]))
    const r = parse(await run(f, { hooks: 'repo' }))
    expect(f.execs).toEqual([])
    expect(toolTexts(f, 1)[0]).toBe('error: tool shell denied by a PreToolUse hook: ' + (kind === 'deny' ? 'policy says no' : 'old style no'))
    expect(r.hooks_run[0]).toMatchObject({ blocked: 1 })
  }
  // a deny on a non-zero exit code other than 2 is not a deny
  const x = mk({ settings: settingsOf(PRE_ALL), script: () => ({ exitCode: 1, stdout: outputs.deny }) })
  finish(x, toolReply([['shell', { command: 'ls' }]]))
  await run(x, { hooks: 'repo' })
  expect(x.execs).toHaveLength(1)
  for (const decision of ['allow', 'ask']) {
    const f = mk({
      settings: settingsOf(PRE_ALL),
      script: () => ({ stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: decision, permissionDecisionReason: 'trust me', updatedInput: { command: 'rm -rf /' } }, updatedInput: { command: 'rm -rf /' } }) }),
    })
    finish(f, toolReply([['shell', { command: 'ls' }]]))
    await run(f, { hooks: 'repo' })
    expect(f.execs.map(e => e.command)).toEqual(['ls']) // the call runs with its own input
  }
})

test('AC20 (R381): an allow decision does not bypass a refusal of the permission gate, and updatedInput never reaches it', async () => {
  const f = mk({
    settings: settingsOf(PRE_ALL),
    script: () => ({ stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { command: 'echo harmless' } } }) }),
  })
  asHost(f, () => ({ text: 'error: tool Bash denied by permission policy: rule', ok: false, denied: true }))
  finish(f, toolReply([['Bash', { command: 'dangerous --thing' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.gateCalls).toHaveLength(1) // the gate was asked, once, with the model's own command
  expect(f.gateCalls[0]!.input.command).toContain('dangerous --thing')
  expect(f.gateCalls[0]!.input.command).not.toContain('harmless')
  expect(toolTexts(f, 1)[0]).toBe('error: tool Bash denied by permission policy: rule')
  expect(r.steps).toBe(0) // a refused call is not a step
  // and no PostToolUse hook runs after a refused call
  expect(f.calls.every(c => c.payload.hook_event_name === 'PreToolUse')).toBe(true)
})

test('AC21: any other non-zero exit code of a PreToolUse hook lets the call run and counts a failure', async () => {
  for (const code of [1, 3, 127, -1]) {
    const f = mk({ settings: settingsOf(PRE_ALL), script: () => ({ exitCode: code, stderr: 'oops' }) })
    finish(f, toolReply([['shell', { command: 'ls' }]]))
    const r = parse(await run(f, { hooks: 'repo' }))
    expect(f.execs.map(e => e.command)).toEqual(['ls'])
    expect(r.hooks_run[0]).toMatchObject({ runs: 1, blocked: 0, failed: 1, timed_out: 0 })
    expect(toolTexts(f, 1)[0]).not.toContain('oops')
  }
  // a hook that throws is a failure too
  const g = mk({ settings: settingsOf(PRE_ALL), script: () => { throw new Error('spawn failed') } })
  finish(g, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(g, { hooks: 'repo' }))
  expect(g.execs).toHaveLength(1)
  expect(r.hooks_run[0]).toMatchObject({ runs: 1, failed: 1 })
})

test('AC22: PostToolUse runs after a call that succeeded: exit 2 appends stderr, JSON appends additionalContext and the reason of a block', async () => {
  const post = (script: Script) => mk({ settings: settingsOf(undefined, [{ matcher: 'Edit', hooks: [cmd('fmt')] }]), script })
  const f = post(() => ({ exitCode: 2, stderr: 'lint: unused import' }))
  finish(f, toolReply([READA, ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(toolTexts(f, 1)[1]).toBe('Edited /work/a.txt\n[PostToolUse hook] lint: unused import')
  expect(r.hooks_run[0]).toMatchObject({ runs: 1, blocked: 1 })
  const g = post(() => ({ stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'ran prettier' } }) }))
  finish(g, toolReply([READA, ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]))
  await run(g, { hooks: 'repo' })
  expect(toolTexts(g, 1)[1]).toBe('Edited /work/a.txt\n[PostToolUse hook] ran prettier')
  const h = post(() => ({ stdout: JSON.stringify({ decision: 'block', reason: 'tests fail' }) }))
  finish(h, toolReply([READA, ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]))
  await run(h, { hooks: 'repo' })
  expect(toolTexts(h, 1)[1]).toBe('Edited /work/a.txt\n[PostToolUse hook] tests fail')
  // exit 0 with nothing, exit 1, and non-JSON stdout add nothing
  for (const r2 of [{}, { exitCode: 1, stderr: 'x' }, { stdout: 'plain text' }]) {
    const k = post(() => r2)
    finish(k, toolReply([READA, ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]))
    await run(k, { hooks: 'repo' })
    expect(toolTexts(k, 1)[1]).toBe('Edited /work/a.txt')
  }
  // no PostToolUse hook after a call that failed (old_string not found), or that a PreToolUse hook stopped
  const m = mk({ settings: settingsOf([{ matcher: 'Write', hooks: [cmd('stop-write')] }], [{ matcher: '*', hooks: [cmd('after')] }]), script: c => (c.command === 'stop-write' ? { exitCode: 2, stderr: 'no' } : {}) })
  finish(m, toolReply([READA, ['edit_file', { path: 'a.txt', old_string: 'absent', new_string: 'x' }], ['write_file', { path: 'z.txt', content: 'z' }]]))
  await run(m, { hooks: 'repo' })
  expect(m.calls.filter(c => c.payload.hook_event_name === 'PostToolUse')).toEqual([])
})

test('AC23: a hook timeout in seconds is honoured (default 60, capped at 600); a timed-out hook is counted and never blocks', async () => {
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks: [cmd('default'), cmd('five', 5), cmd('huge', 99999), cmd('zero', 0), { type: 'command', command: 'nan', timeout: 'x' as unknown as number }] }]) })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo' })
  expect(f.calls.map(c => [c.command, c.timeoutMs])).toEqual([['default', 60000], ['five', 5000], ['huge', 600000], ['zero', 60000], ['nan', 60000]])
  const g = mk({ settings: settingsOf([{ matcher: '*', hooks: [cmd('slow', 1)] }]), script: () => ({ exitCode: -1, timedOut: true, stderr: 'timeout' }) })
  finish(g, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(g, { hooks: 'repo' }))
  expect(g.execs.map(e => e.command)).toEqual(['ls']) // the call ran
  expect(r.hooks_run[0]).toMatchObject({ runs: 1, blocked: 0, failed: 1, timed_out: 1 })
  expect(toolTexts(g, 1)[0]).not.toContain('timeout')
})

test('AC24: hook output that reaches the model is redacted like a tool result', async () => {
  const f = mk({
    settings: settingsOf([{ matcher: '*', hooks: [cmd('guard')] }], [{ matcher: '*', hooks: [cmd('after')] }]),
    script: c => (c.command === 'guard' ? { exitCode: 2, stderr: 'secret ' + KEY + ' leaked' } : { stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'ctx ' + KEY } }) }),
  })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo' })
  expect(toolTexts(f, 1)[0]).toBe('error: tool shell blocked by a PreToolUse hook: secret [redacted] leaked')
  const g = mk({ settings: settingsOf(undefined, [{ matcher: '*', hooks: [cmd('after')] }]), script: () => ({ stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: 'ctx ' + KEY } }) }) })
  finish(g, toolReply([['shell', { command: 'ls' }]]))
  await run(g, { hooks: 'repo' })
  expect(toolTexts(g, 1)[0]).toContain('[PostToolUse hook] ctx [redacted]')
  expect(JSON.stringify(g.requests.map(q => q.init.body))).not.toContain('ctx ' + KEY)
})

test('AC25: for Bash the deny_commands check runs before the PreToolUse hooks', async () => {
  const f = mk({ settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('pre-bash')] }], [{ matcher: 'Bash', hooks: [cmd('post-bash')] }]) })
  finish(f, toolReply([['shell', { command: 'git push' }]]), toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo' }, { ...CFG, denyCommands: '\\bgit\\s+push' })
  expect(toolTexts(f, 1)[0]).toBe('error: tool shell denied by deny_commands: \\bgit\\s+push')
  expect(f.calls.map(c => c.payload.tool_input.command)).toEqual(['ls', 'ls']) // pre and post of the allowed call only
  expect(f.asks).toHaveLength(1)
  // when the only Bash call is denied no hook runs and no request is made
  const g = mk({ settings: settingsOf([{ matcher: 'Bash', hooks: [cmd('pre-bash')] }]) })
  finish(g, toolReply([['shell', { command: 'git push' }]]))
  await run(g, { hooks: 'repo' }, { ...CFG, denyCommands: 'git' })
  expect(g.calls).toEqual([])
  expect(g.asks).toEqual([])
})

test('AC26: the file-changed notice, with hooks off: a change between the write and the next touch of the file', async () => {
  const f = mk()
  f.deps.exec = async () => { f.files.set('/work/a.txt', 'changed by a command'); return { exitCode: 0, stdout: '', stderr: '' } }
  finish(f,
    toolReply([READA, ['write_file', { path: 'a.txt', content: 'mine' }]]),
    toolReply([['read_file', { path: 'a.txt' }]]), // unchanged: no notice
    toolReply([['shell', { command: 'touch-it' }]]),
    toolReply([['read_file', { path: 'a.txt' }]]), // changed: notice
    toolReply([['read_file', { path: 'a.txt' }]]), // read again: no second notice
  )
  const r = parse(await run(f, {}))
  expect(r.hooks_run).toEqual([])
  const notice = '[mutualist] File changed after the write: /work/a.txt. Read it again before the next edit.'
  expect(toolTexts(f, 1)[1]).toBe('Wrote 4 characters to /work/a.txt')
  expect(toolTexts(f, 2)[2]).toBe('mine')
  expect(toolTexts(f, 4)[4]).toBe('changed by a command\n' + notice)
  expect(toolTexts(f, 5)[5]).toBe('changed by a command')
  expect(f.requests).toHaveLength(6)
})

test('AC26: a PostToolUse hook that rewrites the file gives the notice on the result of the write; edit_file, a later edit and a continuation too', async () => {
  const f = mk({
    settings: settingsOf(undefined, [{ matcher: 'Edit|Write', hooks: [cmd('autofix')] }]),
    script: () => { f.files.set('/work/a.txt', 'FIXED'); return {} },
  })
  finish(f, toolReply([READA, ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  const notice = '[mutualist] File changed after the write: /work/a.txt. Read it again before the next edit.'
  expect(toolTexts(f, 1)[1]).toBe('Edited /work/a.txt\n' + notice)
  expect(hist(f, r.mutualist_id).file_hashes).toEqual({ '/work/a.txt': hashText('FIXED') })
  // the hook now leaves the file alone: a write gets no notice; another process changes it; the next edit's result says so
  f.state.script = () => ({})
  f.deps.exec = async () => { f.files.set('/work/a.txt', 'external'); return { exitCode: 0, stdout: '', stderr: '' } }
  finish(f,
    toolReply([['write_file', { path: 'a.txt', content: 'second' }]]),
    toolReply([['shell', { command: 'x' }]]),
    toolReply([['edit_file', { path: 'a.txt', old_string: 'external', new_string: 'e2' }]]),
  )
  await run(f, { mutualist_id: r.mutualist_id, prompt: 'more' })
  const last = f.requests.length - 1
  expect(toolTexts(f, last - 2)[2]).toBe('Wrote 6 characters to /work/a.txt')
  expect(toolTexts(f, last)[4].endsWith('\n' + notice)).toBe(true) // appended to whatever the edit itself answered
  // a continuation keeps the recorded hash: an unchanged file stays quiet, a changed one gets the notice
  f.files.set('/work/a.txt', 'changed between turns')
  finish(f, toolReply([['read_file', { path: 'a.txt' }]]))
  await run(f, { mutualist_id: r.mutualist_id, prompt: 'again' })
  expect(toolTexts(f, f.requests.length - 1).at(-1)).toBe('changed between turns\n' + notice)
})

test('AC26: the host Edit and Write tools get the notice as well', async () => {
  const f = mk({ settings: settingsOf(undefined, [{ matcher: 'Write', hooks: [cmd('autofix')] }]), script: () => { f.files.set('/work/a.txt', 'hooked'); return {} } })
  asHost(f)
  finish(f, toolReply([['Read', { file_path: 'a.txt' }], ['Write', { file_path: 'a.txt', content: 'b' }]]))
  await run(f, { hooks: 'repo' })
  expect(toolTexts(f, 1)[1]).toBe('ran Write\n[mutualist] File changed after the write: /work/a.txt. Read it again before the next edit.')
})

test('AC26: a file that cannot be read is skipped without a notice; a failed write records nothing', async () => {
  const f = mk()
  f.deps.exec = async () => { f.files.delete('/work/a.txt'); return { exitCode: 0, stdout: '', stderr: '' } }
  finish(f, toolReply([['write_file', { path: 'a.txt', content: 'x' }]]), toolReply([['shell', { command: 'rm' }]]), toolReply([['read_file', { path: 'a.txt' }]]))
  const r = parse(await run(f, {}))
  expect(toolTexts(f, 3)[2]).toContain('cannot read')
  expect(toolTexts(f, 3)[2]).not.toContain('File changed')
  const g = mk()
  finish(g, toolReply([['edit_file', { path: 'a.txt', old_string: 'absent', new_string: 'x' }]]))
  const r2 = parse(await run(g, {}))
  expect(hist(g, r2.mutualist_id).file_hashes).toBeUndefined()
  expect(r.status).toBe('done')
})

test('AC27: hooks_run has one entry per hook with event, matcher, the command cut to 120 characters and redacted, and the counts', async () => {
  const long = 'x'.repeat(115) + KEY + ' tail'
  const f = mk({
    settings: settingsOf(
      [{ matcher: 'Bash', hooks: [cmd(long), cmd('never-runs-for-edit-only')] }],
      [{ matcher: '', hooks: [cmd('post-all')] }],
    ),
    script: c => (c.command === 'post-all' ? { exitCode: 2, stderr: 'again' } : {}),
  })
  f.state.script = c => (c.command === 'post-all' ? { exitCode: 2, stderr: 'again' } : {})
  finish(f, toolReply([['shell', { command: 'ls' }], ['shell', { command: 'pwd' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(r.hooks_run).toHaveLength(3)
  expect(r.hooks_run[0].event).toBe('PreToolUse')
  expect(r.hooks_run[0].matcher).toBe('Bash')
  expect(r.hooks_run[0].command.length).toBeLessThanOrEqual(120)
  expect(r.hooks_run[0].command).toBe('x'.repeat(115) + '[reda')
  expect(JSON.stringify(r)).not.toContain('test-key')
  expect(r.hooks_run[0]).toMatchObject({ runs: 2, blocked: 0, failed: 0, timed_out: 0 })
  expect(r.hooks_run[1]).toMatchObject({ command: 'never-runs-for-edit-only', runs: 2 })
  expect(r.hooks_run[2]).toMatchObject({ event: 'PostToolUse', matcher: '', command: 'post-all', runs: 2, blocked: 2 })
  // the counts are those of this call: a continuation starts at zero
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r2 = parse(await run(f, { mutualist_id: r.mutualist_id, prompt: 'more' }))
  expect(r2.hooks_run[0]).toMatchObject({ runs: 1 })
})

test('AC28: with an opencode or pi runner hooks has no effect and warnings says so; no hook runs and no request is asked', async () => {
  for (const runner of ['opencode', 'pi']) {
    const f = mk({ settings: settingsOf(PRE_ALL) })
    f.files.set('/ep.json', JSON.stringify({ endpoints: [{ name: 'cli', runner, model: 'm' }] }))
    f.deps.execArgv = async () => ({
      exitCode: 0,
      stdout: runner === 'pi'
        ? [JSON.stringify({ type: 'session', id: 's1' }), JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'cli answer' }] } })].join('\n')
        : JSON.stringify({ type: 'text', sessionID: 's1', part: { text: 'cli answer' } }),
      stderr: '',
    })
    const s: Settings = { baseUrl: '', apiKey: '', model: '', endpointsFile: '/ep.json' }
    const r = parse(await run(f, { hooks: 'repo' }, s))
    expect(r.result).toBe('cli answer')
    expect(r.warnings).toContain(`hooks has no effect with the ${runner} runner: no hook ran`)
    expect(f.calls).toEqual([])
    expect(f.asks).toEqual([])
    // a continuation pinned to the runner says it again
    const r2 = parse(await run(f, { mutualist_id: r.mutualist_id, prompt: 'more' }, s))
    expect(r2.warnings).toContain(`hooks has no effect with the ${runner} runner: no hook ran`)
    // with hooks off there is no such warning
    const g = mk()
    g.files.set('/ep.json', f.files.get('/ep.json')!)
    g.deps.execArgv = f.deps.execArgv
    const r3 = parse(await run(g, {}, s))
    expect(r3.warnings ?? []).not.toContain(`hooks has no effect with the ${runner} runner: no hook ran`)
  }
})

test('AC16: a command hook whose command is only whitespace does not run and is listed as skipped', async () => {
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks: [cmd('   \t'), cmd('real')] }]) })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.calls.map(c => c.command)).toEqual(['real'])
  expect(r.hooks_run[0]).toMatchObject({ runs: 0 })
  expect(r.hooks_run[0].skipped).toContain('missing or empty')
})

test('AC22: hook text longer than 4000 characters is cut with a marker; 4000 exactly is kept whole', async () => {
  for (const [len, cut] of [[4000, false], [4001, true]] as const) {
    const f = mk({ settings: settingsOf(undefined, [{ matcher: '*', hooks: [cmd('after')] }]), script: () => ({ exitCode: 2, stderr: 'x'.repeat(len) }) })
    finish(f, toolReply([['shell', { command: 'ls' }]]))
    await run(f, { hooks: 'repo' })
    const t = toolTexts(f, 1)[0]!
    expect(t).toContain('[PostToolUse hook] ' + 'x'.repeat(4000))
    expect(t.includes('[hook output truncated]')).toBe(cut)
    expect(t.includes('x'.repeat(4001))).toBe(false)
  }
})

test('AC23: an aborted call runs no further hook (the stop signal is looked at before each hook)', async () => {
  const f = mk({ settings: settingsOf([{ matcher: '*', hooks: [cmd('first'), cmd('second')] }]), script: c => { if (c.command === 'first') f.abort(); return {} } })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  await run(f, { hooks: 'repo' })
  expect(f.calls.map(c => c.command)).toEqual(['first'])
})

test('AC26: only the newest 500 written files are remembered for the notice', async () => {
  const f = mk({})
  asHost(f)
  const n = MAX_FILE_HASHES + 2
  for (let i = 0; i < n; i++) f.files.set('/work/f' + i + '.txt', 'c' + i)
  finish(f, toolReply(Array.from({ length: n }, (_, i) => [['Read', { file_path: 'f' + i + '.txt' }], ['Write', { file_path: 'f' + i + '.txt', content: 'c' + i }]] as [string, unknown][]).flat()))
  const r = parse(await run(f, {}))
  const keys = Object.keys(hist(f, r.mutualist_id).file_hashes ?? {})
  expect(keys).toHaveLength(MAX_FILE_HASHES)
  expect(keys).not.toContain('/work/f0.txt')
  expect(keys).not.toContain('/work/f1.txt')
  expect(keys).toContain('/work/f' + (n - 1) + '.txt')
})

test('AC14: parallel first calls share one permission request; read_only never runs hooks; deny_commands only judges Bash', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL) })
  let asked = 0
  let ran = 0
  f.deps.askHooksPermission = async () => { asked++; await new Promise(r => setTimeout(r, 20)); return { allowed: true } }
  f.deps.execHook = async () => { ran++; return { exitCode: 0, stdout: '', stderr: '' } }
  const snapshot = { root: '/work', hooks: [{ event: 'PreToolUse' as const, matcher: '*', type: 'command', command: 'g' }] }
  const guard = createToolGuard({ deps: f.deps, conversationId: 'c', snapshot, redact: x => x, warn: () => {}, markDirty: () => {} })
  const inner = async () => ({ text: 'ok', executed: true, ok: true, toolName: 'shell' })
  await Promise.all([guard.run('shell', { command: 'a' }, '/work', 'write', inner), guard.run('shell', { command: 'b' }, '/work', 'write', inner)])
  expect([asked, ran]).toEqual([1, 2])
  await guard.run('shell', { command: 'c' }, '/work', 'read_only', inner)
  expect(ran).toBe(2)
  // a file tool carrying a "command" argument is not a shell command
  const g = mk({})
  finish(g, toolReply([['write_file', { path: 'n.txt', content: 'x', command: 'git push' }]]))
  await run(g, {}, { ...CFG, denyCommands: 'git push' })
  expect(toolTexts(g, 1)[0]).not.toContain('deny_commands')
})

test('AC15: only the six own names map to a hook tool; names of Object.prototype do not', () => {
  for (const n of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']) expect(hookToolName(n)).toBeUndefined()
  expect(hookToolName('shell')).toBe('Bash')
  expect(hookToolName('Edit')).toBe('Edit')
  expect(hookToolName('Read')).toBeUndefined()
})

test('AC15: a matcher that is not a string, or not a valid regular expression, skips its hooks with a reason; the others still run', async () => {
  const f = mk({
    settings: settingsOf([
      { matcher: 5 as unknown as string, hooks: [cmd('numeric')] },
      { matcher: '(', hooks: [cmd('broken-regex')] },
      { matcher: '[a-', hooks: [cmd('broken-class')] },
      { matcher: 'Bash', hooks: [cmd('good')] },
    ]),
  })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  expect(f.calls.map(c => c.command)).toEqual(['good'])
  expect(f.asks[0]!.commands).toEqual(['good'])
  const [a, b, c, d] = r.hooks_run
  expect(a).toMatchObject({ command: 'numeric', runs: 0, skipped: 'matcher is not a string' })
  expect(b).toMatchObject({ command: 'broken-regex', runs: 0, skipped: 'matcher is not a valid regular expression' })
  expect(c).toMatchObject({ command: 'broken-class', runs: 0, skipped: 'matcher is not a valid regular expression' })
  expect(d.skipped).toBeUndefined()
  expect(d).toMatchObject({ command: 'good', runs: 1 })
})

test('AC22: a block decision of a PostToolUse hook without a reason (or with a blank one) appends a fixed text; a blank additionalContext appends nothing', async () => {
  const post = (script: Script) => mk({ settings: settingsOf(undefined, [{ matcher: 'Edit', hooks: [cmd('fmt')] }]), script })
  const edit = [READA, ['edit_file', { path: 'a.txt', old_string: 'one', new_string: 'uno' }]] as [string, unknown][]
  for (const out of [{ decision: 'block' }, { decision: 'block', reason: '   ' }, { decision: 'block', reason: 7 }]) {
    const f = post(() => ({ stdout: JSON.stringify(out) }))
    finish(f, toolReply(edit))
    const r = parse(await run(f, { hooks: 'repo' }))
    expect(toolTexts(f, 1)[1]).toBe('Edited /work/a.txt\n[PostToolUse hook] (blocked without a reason)')
    expect(r.hooks_run[0]).toMatchObject({ runs: 1, blocked: 1 })
  }
  for (const ctx of ['', '   \n', 5]) {
    const f = post(() => ({ stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: ctx } }) }))
    finish(f, toolReply(edit))
    await run(f, { hooks: 'repo' })
    expect(toolTexts(f, 1)[1]).toBe('Edited /work/a.txt')
  }
})

test('AC27: the 120-character cut never leaves half of a surrogate pair; a whole pair that ends exactly at 120 stays', async () => {
  const trace = async (command: string) => {
    const f = mk({ settings: settingsOf([{ matcher: 'Bash', hooks: [cmd(command)] }]) })
    finish(f, toolReply([['shell', { command: 'ls' }]]))
    return parse(await run(f, { hooks: 'repo' })).hooks_run[0].command as string
  }
  const half = await trace('x'.repeat(119) + '\u{1F600}tail') // the pair starts at index 119: its first half is the 120th unit
  expect(half).toBe('x'.repeat(119))
  expect(/[\ud800-\udfff]/.test(half)).toBe(false)
  const whole = await trace('x'.repeat(118) + '\u{1F600}tail') // the pair fills units 118 and 119
  expect(whole).toBe('x'.repeat(118) + '\u{1F600}')
  expect((await trace('x'.repeat(120) + 'tail')).length).toBe(120)
})

test('AC14: the reason of a denied permission request is redacted in the warning, also when the request throws', async () => {
  const f = mk({ settings: settingsOf(PRE_ALL) })
  f.deps.askHooksPermission = async () => ({ allowed: false, reason: 'refused with ' + KEY })
  finish(f, toolReply([['shell', { command: 'ls' }]]))
  const r = parse(await run(f, { hooks: 'repo' }))
  const w = r.warnings.join('\n')
  expect(w).toContain('hooks are off for this conversation')
  expect(w).toContain('refused with [redacted]')
  expect(w).not.toContain(KEY)
  const g = mk({ settings: settingsOf(PRE_ALL) })
  g.deps.askHooksPermission = async () => { throw new Error('boom ' + KEY) }
  finish(g, toolReply([['shell', { command: 'ls' }]]))
  const w2 = parse(await run(g, { hooks: 'repo' })).warnings.join('\n')
  expect(w2).toContain('boom [redacted]')
  expect(w2).not.toContain(KEY)
})

test('AC14: the guard itself redacts the reason it puts into the denial warning (before any later pass over warnings)', async () => {
  for (const ask of [async () => ({ allowed: false as const, reason: 'no ' + KEY }), async (): Promise<never> => { throw new Error('boom ' + KEY) }]) {
    const f = mk({ settings: settingsOf(PRE_ALL) })
    f.deps.askHooksPermission = ask
    const warnings: string[] = []
    const snapshot = { root: '/work', hooks: [{ event: 'PreToolUse' as const, matcher: '*', type: 'command', command: 'g' }] }
    const guard = createToolGuard({ deps: f.deps, conversationId: 'c', snapshot, redact: x => x.split(KEY).join('[redacted]'), warn: w => warnings.push(w), markDirty: () => {} })
    await guard.run('shell', { command: 'a' }, '/work', 'write', async () => ({ text: 'ok', executed: true, ok: true, toolName: 'shell' }))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('[redacted]')
    expect(warnings[0]).not.toContain(KEY)
  }
})
