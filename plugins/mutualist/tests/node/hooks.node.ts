// MUT-16 on the Node host: hooks need allow_shell (AC10), deny_commands comes before shellRefusal (AC5), and a hook is a
// real process with a clean environment, stdin, a timeout that kills the whole process group, and the OS sandbox rules (AC18, AC23).
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Deps, HttpResponse, Settings } from '../../core/contract'
import { runAgent } from '../../core/loop'
import { loadNodeConfig } from '../../hosts/node/config'
import { makeNodeDeps } from '../../hosts/node/deps'
import { checkPolicy } from '../../hosts/node/policy'
import type { Policy } from '../../hosts/node/policy'

const SECRET = 'mut16-plugin-secret-xyz'
const noSandbox = () => ({ backend: 'none' as const, available: false, reason: 'test: no sandbox' })

function tmp(): { dir: string; cleanup: () => void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mut16-node-')))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function depsFor(dir: string, policy: Partial<Policy>, id: string) {
  return makeNodeDeps({
    dataDir: join(dir, 'data'),
    readDenyRoots: [],
    sessionCwd: dir,
    mode: 'write',
    writeRoot: dir,
    policy: { allowWrite: true, writeRoot: dir, allowShell: true, allowRunners: false, configPath: join(dir, 'config.json'), ...policy },
    newId: () => id,
    signal: new AbortController().signal,
    sandboxProbe: noSandbox,
  })
}

const chat = (message: Record<string, unknown>): HttpResponse => ({
  status: 200,
  ok: true,
  headers: { 'content-type': 'application/json' },
  text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }] }),
})
const toolCall = (name: string, args: unknown): HttpResponse =>
  chat({ content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] })

function scripted(deps: Deps, replies: HttpResponse[]) {
  const bodies: { messages: { role: string; content: string }[] }[] = []
  delete deps.fetchStream // the scripted fetch answers: no stream, no network
  deps.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    const r = replies.shift()
    if (!r) throw new Error('no reply queued')
    return r
  }
  return bodies
}
const CFG: Settings = { baseUrl: 'http://localhost/v1', apiKey: SECRET, model: 'm' }

test('AC10: hooks "repo" is refused by the policy without allow_shell, like verify; allowed with it; off needs nothing', async () => {
  const base: Policy = { allowWrite: true, writeRoot: '/w', allowShell: false, allowRunners: false, configPath: '/cfg/config.json' }
  const real = async (p: string) => p
  const off = await checkPolicy({ prompt: 'p', mode: 'write', hooks: 'repo' }, base, real)
  assert.equal(off.allow, false)
  if (!off.allow) {
    assert.equal(off.key, 'allow_shell')
    assert.ok(off.message.includes('hooks') && off.message.includes('allow_shell') && off.message.includes('/cfg/config.json'))
  }
  assert.equal((await checkPolicy({ prompt: 'p', mode: 'write', hooks: 'repo' }, { ...base, allowShell: true }, real)).allow, true)
  assert.equal((await checkPolicy({ prompt: 'p', mode: 'write', hooks: 'off' }, base, real)).allow, true)
  assert.equal((await checkPolicy({ prompt: 'p', mode: 'write' }, base, real)).allow, true)
})

test('AC1/AC5: deny_commands is a config.json key, and on the Node host it is checked before shellRefusal', async () => {
  const t = tmp()
  try {
    const cfgDir = mkdtempSync(join(tmpdir(), 'mut16-cfg-'))
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ deny_commands: '\\bgit\\s+push', allow_write: true, write_root: t.dir }))
    const loaded = await loadNodeConfig({}, { configDir: cfgDir, dataDirs: [], pluginRoot: '/plugin' }, { readFile: p => Promise.resolve(readFileSync(p, 'utf8')), realPath: async p => p })
    if ('error' in loaded) assert.fail(loaded.error)
    assert.equal(loaded.settings.denyCommands, '\\bgit\\s+push')
    // allow_shell is off: shellRefusal is set. A matching command gets the deny_commands text, another the refusal.
    const deps = depsFor(t.dir, { allowShell: false }, 'deny-node-1')
    assert.ok(deps.shellRefusal)
    const bodies = scripted(deps, [toolCall('shell', { command: 'git push origin main' }), toolCall('shell', { command: 'ls' }), chat({ content: 'done' })])
    await runAgent({ prompt: 'p', mode: 'write', write_root: t.dir }, { ...CFG, denyCommands: loaded.settings.denyCommands as string }, deps)
    const tool = (i: number) => bodies[i]!.messages.filter(m => m.role === 'tool').map(m => m.content)
    assert.equal(tool(1)[0], 'error: tool shell denied by deny_commands: \\bgit\\s+push')
    assert.equal(tool(2)[1], deps.shellRefusal)
    rmSync(cfgDir, { recursive: true, force: true })
  } finally {
    t.cleanup()
  }
})

test('AC18/AC23: execHook runs bash with stdin, the call cwd, a clean environment (no plugin secret) and CLAUDE_PROJECT_DIR; a timeout kills the whole process group', async () => {
  const t = tmp()
  const saved = process.env.MUT16_SECRET
  process.env.MUT16_SECRET = SECRET
  try {
    const deps = depsFor(t.dir, { allowUnsandboxedShell: true }, 'hook-real-1')
    const r = await deps.execHook!(`cat > in.json; env > env.txt; pwd > pwd.txt; echo out; echo err >&2; exit 3`, {
      cwd: t.dir,
      timeoutMs: 10_000,
      stdin: '{"hello":"stdin"}',
      env: { CLAUDE_PROJECT_DIR: '/the/root' },
    })
    assert.equal(r.exitCode, 3)
    assert.equal(r.stdout.trim(), 'out')
    assert.equal(r.stderr.trim(), 'err')
    assert.equal(readFileSync(join(t.dir, 'in.json'), 'utf8'), '{"hello":"stdin"}')
    assert.equal(readFileSync(join(t.dir, 'pwd.txt'), 'utf8').trim(), t.dir)
    const env = readFileSync(join(t.dir, 'env.txt'), 'utf8')
    assert.ok(env.includes('CLAUDE_PROJECT_DIR=/the/root'))
    assert.ok(!env.includes(SECRET), 'the plugin secret leaked into the hook environment')
    assert.ok(!env.includes('MUT16_SECRET'))
    // a timeout: the command and the child it started are both gone
    const pidFile = join(t.dir, 'pid.txt')
    const t0 = Date.now()
    const slow = await deps.execHook!(`sleep 30 & echo $! > ${pidFile}; wait`, { cwd: t.dir, timeoutMs: 400, stdin: '', env: {} })
    assert.equal(slow.timedOut, true)
    assert.ok(Date.now() - t0 < 5000)
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    assert.ok(pid > 1)
    let alive = true
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(pid, 0) } catch { alive = false }
      if (alive) await new Promise(res => setTimeout(res, 50))
    }
    assert.equal(alive, false, 'the child of a timed-out hook is still running')
  } finally {
    if (saved === undefined) delete process.env.MUT16_SECRET
    else process.env.MUT16_SECRET = saved
    t.cleanup()
  }
})

test('AC18: execHook is fail-closed like exec: no sandbox and no allow_unsandboxed_shell means no run; allow_shell off refuses', async () => {
  const t = tmp()
  try {
    const marker = join(t.dir, 'ran.flag')
    const blocked = depsFor(t.dir, {}, 'hook-closed-1')
    await assert.rejects(
      () => blocked.execHook!(`touch ${marker}`, { cwd: t.dir, timeoutMs: 3000, stdin: '', env: {} }),
      (err: Error) => err.message.includes('sandbox_unavailable') && err.message.includes('allow_unsandboxed_shell'),
    )
    const off = depsFor(t.dir, { allowShell: false, allowUnsandboxedShell: true }, 'hook-off-1')
    await assert.rejects(() => off.execHook!(`touch ${marker}`, { cwd: t.dir, timeoutMs: 3000, stdin: '', env: {} }), /allow_shell/)
    assert.deepEqual(await off.askHooksPermission!([], { conversationId: 'x', root: t.dir, cwd: t.dir }), { allowed: false, reason: `shell commands are off ("allow_shell" in ${join(t.dir, 'config.json')})` })
    assert.deepEqual(await blocked.askHooksPermission!([], { conversationId: 'x', root: t.dir, cwd: t.dir }), { allowed: true })
    await assert.rejects(() => import('node:fs').then(fs => fs.promises.access(marker)))
  } finally {
    t.cleanup()
  }
})

test('AC11/AC19/AC22: a repo hook blocks a shell call (exit 2) and appends to a result (PostToolUse), end to end with real processes', async () => {
  const t = tmp()
  try {
    mkdirSync(join(t.dir, '.git'), { recursive: true })
    mkdirSync(join(t.dir, '.claude'), { recursive: true })
    writeFileSync(join(t.dir, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `grep -q 'rm -rf' && { echo 'no rm here' >&2; exit 2; }; exit 0` }] }],
        PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `echo '{"hookSpecificOutput":{"additionalContext":"post saw '$CLAUDE_PROJECT_DIR'"}}'` }] }],
      },
    }))
    const deps = depsFor(t.dir, { allowUnsandboxedShell: true }, 'hook-e2e-1')
    const bodies = scripted(deps, [toolCall('shell', { command: 'rm -rf x' }), toolCall('shell', { command: 'echo fine' }), chat({ content: 'done' })])
    const r = await runAgent({ prompt: 'p', mode: 'write', write_root: t.dir, hooks: 'repo' }, CFG, deps)
    if (!('result' in r)) assert.fail(r.deny)
    const out = JSON.parse(r.result) as { hooks_run: { event: string; runs: number; blocked: number }[]; steps: number }
    const texts = bodies[2]!.messages.filter(m => m.role === 'tool').map(m => m.content)
    assert.equal(texts[0], 'error: tool shell blocked by a PreToolUse hook: no rm here')
    assert.ok(texts[1]!.includes('stdout:\nfine'))
    assert.ok(texts[1]!.includes('[PostToolUse hook] post saw ' + t.dir))
    assert.deepEqual(out.hooks_run.map(h => [h.event, h.runs, h.blocked]), [['PreToolUse', 2, 1], ['PostToolUse', 1, 0]])
    assert.equal(out.steps, 1)
  } finally {
    t.cleanup()
  }
})
