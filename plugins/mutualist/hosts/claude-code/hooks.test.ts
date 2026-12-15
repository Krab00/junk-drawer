// MUT-16 on the Claude Code host: deny_commands from the plugin option (AC1, AC4, AC5) and repo hooks run as processes with a
// clean environment, behind one permission request that judges every command (AC14, AC17, AC18, AC23, AC28).
import { expect, test } from 'claude-code/testing'
import { reply, toolReply } from '../../tests/fake-deps'
import { KEY, OPTS, SESSION_CWD, args, run, start, world } from './test-world'

const withOptions = (extra: Record<string, unknown>) => ({ options: { ...OPTS.options, ...extra } })
const parsed = (r: { result?: string; deny?: string }) => JSON.parse(r.result!) as Record<string, any>
const hookRuns = (w: ReturnType<typeof world>) => w.runs.filter(r => r.argv[0] === 'env')
const toolMsgs = (w: ReturnType<typeof world>, i: number) => w.body(i).messages.filter(m => m.role === 'tool').map(m => m.content as string)

function repoWithHooks(w: ReturnType<typeof world>, commands: string[], event: 'PreToolUse' | 'PostToolUse' = 'PreToolUse') {
  w.dirs.add(SESSION_CWD + '/.git')
  w.files.set(SESSION_CWD + '/.claude/settings.json', JSON.stringify({ hooks: { [event]: [{ matcher: 'Bash', hooks: commands.map(command => ({ type: 'command', command })) }] } }))
}

test('AC1/AC4/AC5: the deny_commands plugin option refuses a matching Bash command before the permission gate on the Claude Code host', withOptions({ deny_commands: '\\bgit\\s+push,\\bsed\\s+-i' }), async ($, on) => {
  const w = world(on)
  w.replies.push(
    toolReply([['Bash', args('Bash', { command: 'git push origin main' })]]),
    toolReply([['Bash', args('Bash', { command: 'echo fine' })]]),
    reply({ content: 'done' }),
  )
  await start($)
  const r = parsed(await run($, { prompt: 'p' }))
  expect(r.status).toBe('done')
  expect(toolMsgs(w, 1)[0]).toBe('error: tool Bash denied by deny_commands: \\bgit\\s+push')
  expect(w.toolChecks.filter(c => c.tool === 'Bash').map(c => (c.input as { command: string }).command).join('\n')).not.toContain('git push')
  expect(w.toolCalls).toHaveLength(1) // only the allowed one reached the host Bash tool
  expect(String(w.toolCalls[0]!.input.command)).toContain('echo fine')
})

test('AC3: an invalid deny_commands plugin option fails the call before any model request', withOptions({ deny_commands: 'ok,(' }), async ($, on) => {
  const w = world(on)
  await start($)
  const r = await run($, { prompt: 'p' })
  expect(JSON.parse(r.deny!).message).toContain('deny_commands pattern "(" is not a valid regular expression')
  expect(w.sent).toHaveLength(0)
})

test('AC6: verify is not refused by deny_commands on the host', withOptions({ deny_commands: '.*' }), async ($, on) => {
  const w = world(on)
  w.exec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' })
  w.replies.push(reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', verify: 'git push' }))
  expect(r.verify.exit_code).toBe(0)
  expect(r.verify.denied).toBeUndefined()
})

test('AC17/AC18: a hook runs as `env -i` with PATH, HOME and CLAUDE_PROJECT_DIR only, in the call cwd, with the JSON on stdin; no key anywhere', { options: { ...OPTS.options }, }, async ($, on) => {
  const w = world(on, { env: { HOME: '/home/u', PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'sk-ant-host-secret', MUTUALIST_API_KEY: KEY } })
  repoWithHooks(w, ['guard.sh'])
  w.checkTool = () => ({ decision: 'allow' })
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  const hooks = hookRuns(w)
  expect(hooks).toHaveLength(1)
  const h = hooks[0]!
  expect(h.argv).toEqual(['env', '-i', 'PATH=/usr/bin:/bin', 'HOME=/home/u', 'CLAUDE_PROJECT_DIR=' + SESSION_CWD, 'bash', '-c', 'guard.sh'])
  expect(h.cwd).toBe(SESSION_CWD)
  const stdin = JSON.parse((h.init as { stdin: string }).stdin)
  expect(stdin).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: SESSION_CWD, session_id: r.mutualist_id, transcript_path: '' })
  expect(JSON.stringify(hooks)).not.toContain(KEY)
  expect(JSON.stringify(hooks)).not.toContain('sk-ant-host-secret')
  expect(r.hooks_run[0]).toMatchObject({ event: 'PreToolUse', matcher: 'Bash', command: 'guard.sh', runs: 1, blocked: 0 })
})

test('AC19: a hook that exits 2 stops the Bash call on the host: the gate is never asked and stderr is the tool error', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['guard.sh'])
  w.exec = argv => (argv[0] === 'env' ? { exitCode: 2, stdout: '', stderr: 'blocked by repo rule' } : { exitCode: 0, stdout: 'x', stderr: '' })
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'rm -rf x' })]]), reply({ content: 'done' }))
  await start($)
  await run($, { prompt: 'p', hooks: 'repo' })
  expect(toolMsgs(w, 1)[0]).toBe('error: tool Bash blocked by a PreToolUse hook: blocked by repo rule')
  expect(w.toolCalls).toEqual([])
  expect(w.toolChecks.filter(c => (c.input as { command?: string }).command?.includes('rm -rf'))).toEqual([])
})

test('AC14: the permission path judges every command on its own; one that needs asking leads to one request with the full list', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['lint-ok.sh', 'format.sh'])
  w.checkTool = (tool, input) => (tool === 'Bash' && (input as { command: string }).command === 'format.sh' ? { decision: 'ask' } : { decision: 'allow' })
  w.askUser = () => 'Allow these hooks for this conversation'
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), toolReply([['Bash', args('Bash', { command: 'pwd' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  const asks = w.askCalls.filter(a => a.question.includes('repo hook'))
  expect(asks).toHaveLength(1)
  expect(asks[0]!.question).toContain('lint-ok.sh')
  expect(asks[0]!.question).toContain('format.sh')
  expect(asks[0]!.question).toContain('without a new request')
  expect(asks[0]!.question).toContain('is trusted as it is at run time')
  expect(hookRuns(w)).toHaveLength(4) // two hooks, two calls, still one request
  expect(r.hooks_run.map((h: { runs: number }) => h.runs)).toEqual([2, 2])
})

test('AC14: a list whose first command is allowed and whose second is refused is not approved silently', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['allowed.sh', 'refused.sh'])
  w.checkTool = (tool, input) => (tool === 'Bash' && (input as { command: string }).command === 'refused.sh' ? { decision: 'deny', reason: 'rule' } : { decision: 'allow' })
  w.askUser = () => 'Allow these hooks for this conversation'
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(hookRuns(w)).toHaveLength(0)
  expect(w.askCalls.filter(a => a.question.includes('repo hook'))).toHaveLength(0) // a deny is final: nothing to ask
  expect(r.warnings.join('\n')).toContain('hooks are off for this conversation')
  expect(r.warnings.join('\n')).toContain('denied by permission policy: rule')
  expect(toolMsgs(w, 1)[0]).toContain('exit code: 0') // the Bash call itself still went through the normal gate
})

test('AC14: the user can deny the request', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['x.sh'])
  w.checkTool = () => ({ decision: 'ask' })
  w.askUser = (_q, opts) => (opts.includes('Allow these hooks for this conversation') ? 'Deny' : 'Allow once')
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(hookRuns(w)).toHaveLength(0)
  expect(r.warnings.join('\n')).toContain('denied by user (Deny)')
})

test('AC14: a prompt that cannot be shown (no UI) counts as denied', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['x.sh'])
  w.checkTool = () => ({ decision: 'ask' })
  w.askUser = undefined // no UI: $.ui.ask rejects
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(r.warnings.join('\n')).toContain('hooks are off')
  expect(hookRuns(w)).toHaveLength(0)
})

test('AC14: every command allowed by the permission rules runs without a prompt', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['a.sh', 'b.sh'])
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  await run($, { prompt: 'p', hooks: 'repo' })
  expect(w.askCalls).toHaveLength(0)
  expect(hookRuns(w)).toHaveLength(2)
})

test('AC18: a hook runs inside the session sandbox like the Bash tool; where the sandbox is unavailable it runs plain, and the host remembers', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['a.sh'])
  w.exec = argv => {
    const last = w.runs.at(-1)!
    return argv[0] === 'env' && last.sandbox ? new Error('the sandbox is unavailable on this host') : { exitCode: 0, stdout: '', stderr: '' }
  }
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), toolReply([['Bash', args('Bash', { command: 'pwd' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(hookRuns(w).map(h => h.sandbox)).toEqual([true, undefined, undefined])
  expect(r.hooks_run[0]).toMatchObject({ runs: 2, failed: 0 })
})

test('AC18: with a working session sandbox every hook runs inside it', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['a.sh'])
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), toolReply([['Bash', args('Bash', { command: 'pwd' })]]), reply({ content: 'done' }))
  await start($)
  await run($, { prompt: 'p', hooks: 'repo' })
  expect(hookRuns(w).map(h => h.sandbox)).toEqual([true, true])
})

test('AC23: a hook that runs past its timeout is counted and does not block the call', OPTS, async ($, on) => {
  const w = world(on)
  w.dirs.add(SESSION_CWD + '/.git')
  w.files.set(SESSION_CWD + '/.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'slow.sh', timeout: 3 }] }] } }))
  w.exec = argv => (argv[0] === 'env' ? new Error('the command timed out') : { exitCode: 0, stdout: 'x', stderr: '' })
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(hookRuns(w).map(h => h.timeoutMs)).toEqual([3000]) // one attempt: a timeout is not "sandbox unavailable", so no plain retry
  expect(r.hooks_run[0]).toMatchObject({ failed: 1, timed_out: 1, blocked: 0 })
  expect(w.toolCalls.map(c => c.tool)).toEqual(['Bash'])
})

test('AC14: a hook command list too long to show in full is denied without a prompt', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['x'.repeat(2500), 'y'.repeat(2500)])
  w.checkTool = () => ({ decision: 'ask' })
  w.askUser = () => 'Allow these hooks for this conversation'
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(w.askCalls.filter(a => a.question.includes('repo hook'))).toHaveLength(0)
  expect(hookRuns(w)).toHaveLength(0)
  expect(r.warnings.join('\n')).toContain('exceeds the safe approval preview length')
})

test('AC14: a permission check that throws fails closed: hooks are off, no prompt, no hook runs', OPTS, async ($, on) => {
  const w = world(on)
  repoWithHooks(w, ['first.sh', 'second.sh'])
  let checks = 0
  w.checkTool = (tool, input) => {
    if (tool === 'Bash' && (input as { command: string }).command === 'first.sh') { checks++; throw new Error('permission engine unavailable') }
    return { decision: 'allow' }
  }
  w.askUser = () => 'Allow these hooks for this conversation'
  w.replies.push(toolReply([['Bash', args('Bash', { command: 'ls' })]]), reply({ content: 'done' }))
  await start($)
  const r = parsed(await run($, { prompt: 'p', hooks: 'repo' }))
  expect(checks).toBe(1)
  expect(hookRuns(w)).toHaveLength(0)
  expect(w.askCalls.filter(a => a.question.includes('repo hook'))).toHaveLength(0)
  expect(r.warnings.join('\n')).toContain('hooks are off for this conversation')
  expect(r.warnings.join('\n')).toContain('was denied (')
})
