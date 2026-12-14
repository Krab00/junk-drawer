import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { AgentInput, Deps, Settings } from '../../core/contract'
import { runAgent } from '../../core/loop'
import { prepareSession, runOnce } from '../../hosts/node/session'
import { BIN_PATH, cleanEnv, filesHoldingSecret, msgReply, runCli, startStub, STUB_KEY, tempHome } from './helpers'

function setupEndpoint(home: string, baseUrl: string, extraEp?: Record<string, unknown>, extraCfg?: Record<string, unknown>) {
  const cfgDir = join(home, '.config', 'mutualist')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'endpoints.json'),
    JSON.stringify({
      endpoints: [{ name: 'lab', base_url: baseUrl, model: 'm', api_key: STUB_KEY, ...extraEp }],
    }),
  )
  if (extraCfg) {
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify(extraCfg))
  }
}

function makeInMemoryDeps(replyText: string): Deps {
  const files = new Map<string, string>()
  let ids = 0
  return {
    async fetch() {
      return {
        status: 200,
        ok: true,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }] }),
      }
    },
    async sleep() {},
    async readFile(p) {
      const v = files.get(p)
      if (v === undefined) throw new Error('ENOENT: ' + p)
      return v
    },
    async writeFile(p, text) { files.set(p, text) },
    async exec() { return { exitCode: 0, stdout: '', stderr: '' } },
    newId: () => 'core-id-' + ++ids,
    dataDir: '/mem-data',
    sessionCwd: '/mem-work',
    signal: { aborted: false },
  }
}

test('AC2: read-only mutualist run sends Bearer STUB_KEY, matches runAgent key set, and continues via --mutualist-id', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    setupEndpoint(th.home, stub.baseUrl)
    stub.replies.push(msgReply({ content: 'first answer' }))

    const res1 = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'first prompt' }),
    })
    assert.equal(res1.exitCode, 0, res1.stderr + res1.stdout)
    assert.equal(stub.chatRequests.length, 1)
    assert.equal(stub.chatRequests[0]!.headers.authorization, 'Bearer ' + STUB_KEY)
    const body1 = stub.chatRequests[0]!.bodyJson as {
      messages: Array<{ role: string; content: string }>
      tools?: Array<{ function: { name: string } }>
    }
    assert.ok(body1.messages.some(m => m.role === 'user' && m.content.includes('first prompt')))
    // Read-only default offers only read-only portable tools (never write_file, edit_file, shell)
    const toolNames = (body1.tools ?? []).map(t => t.function.name)
    assert.ok(!toolNames.includes('write_file'))
    assert.ok(!toolNames.includes('edit_file'))
    assert.ok(!toolNames.includes('shell'))

    const cliOut = JSON.parse(res1.stdout) as Record<string, unknown>
    assert.equal(cliOut.status, 'done')
    assert.equal(cliOut.result, 'first answer')
    const convId = String(cliOut.mutualist_id)

    // Compare stdout JSON key set directly against core's runAgent (what Claude Code adapter returns)
    const memDeps = makeInMemoryDeps('first answer')
    const coreSettings: Settings = {
      baseUrl: 'http://localhost/v1',
      apiKey: STUB_KEY,
      model: 'm',
      runner: 'builtin',
    }
    const coreRes = await runAgent({ prompt: 'first prompt', mode: 'read_only' }, coreSettings, memDeps)
    if (!('result' in coreRes)) assert.fail('expected core result')
    const coreOut = JSON.parse(coreRes.result) as Record<string, unknown>
    assert.deepEqual(Object.keys(cliOut).sort(), Object.keys(coreOut).sort())

    // Turn 2: --input + --mutualist-id continuation
    const inputFile = join(th.home, 'turn2.json')
    writeFileSync(inputFile, JSON.stringify({ prompt: 'second prompt' }))
    stub.replies.push(msgReply({ content: 'second answer' }))
    const res2 = await runCli(['run', '--input', inputFile, '--mutualist-id', convId], {
      home: th.home,
    })
    assert.equal(res2.exitCode, 0, res2.stderr + res2.stdout)
    const cliOut2 = JSON.parse(res2.stdout) as { mutualist_id: string; result: string; status: string }
    assert.equal(cliOut2.status, 'done')
    assert.equal(cliOut2.mutualist_id, convId)
    assert.equal(cliOut2.result, 'second answer')

    const body2 = stub.chatRequests[1]!.bodyJson as { messages: Array<{ role: string; content: unknown }> }
    const serializedMsgs = JSON.stringify(body2.messages)
    assert.ok(serializedMsgs.includes('first prompt'))
    assert.ok(serializedMsgs.includes('first answer'))
    assert.ok(serializedMsgs.includes('second prompt'))

    // AC8: stub key is absent from stdout, stderr, and all files under dataDir
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    assert.ok(!res1.stdout.includes(STUB_KEY) && !res1.stderr.includes(STUB_KEY))
    assert.ok(!res2.stdout.includes(STUB_KEY) && !res2.stderr.includes(STUB_KEY))
    assert.deepEqual(filesHoldingSecret(dataDir, STUB_KEY), [])
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC8: HTTP error echoing key leaks no key in stdout, stderr, or data files', async () => {
  const stub = await startStub([
    { status: 401, body: { error: { message: 'bad token ' + STUB_KEY } } },
  ])
  const th = tempHome()
  try {
    setupEndpoint(th.home, stub.baseUrl)
    const res = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'test' }),
    })
    assert.equal(res.exitCode, 1)
    assert.ok(!res.stdout.includes(STUB_KEY))
    assert.ok(!res.stderr.includes(STUB_KEY))
    assert.ok(res.stdout.includes('[redacted]'))
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    if (existsSync(dataDir)) assert.deepEqual(filesHoldingSecret(dataDir, STUB_KEY), [])
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('D20: PID lock rejects live PID (busy deny) and clears stale / dead-PID locks and SIGTERM lock', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    setupEndpoint(th.home, stub.baseUrl)
    stub.replies.push(msgReply({ content: 'turn 1' }))
    const r1 = await runCli(['run'], { home: th.home, stdin: JSON.stringify({ prompt: 'init' }) })
    assert.equal(r1.exitCode, 0)
    const id = (JSON.parse(r1.stdout) as { mutualist_id: string }).mutualist_id
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    const lockPath = join(dataDir, 'conversations', `${id}.lock`)
    assert.equal(existsSync(lockPath), false)

    // Alive PID -> busy deny, 0 requests to stub
    stub.chatRequests.length = 0
    writeFileSync(lockPath, String(process.pid))
    const busy = await runCli(['run', '--mutualist-id', id], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'blocked' }),
    })
    assert.equal(busy.exitCode, 1)
    const busyJson = JSON.parse(busy.stdout) as { kind: string; retryable: boolean; mutualist_id: string }
    assert.equal(busyJson.kind, 'busy')
    assert.equal(busyJson.retryable, true)
    assert.equal(busyJson.mutualist_id, id)
    assert.equal(stub.chatRequests.length, 0)

    // Exited child PID -> stale lock replaced, runs, removes lock
    const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    assert.ok(exited.pid && exited.pid > 0)
    writeFileSync(lockPath, String(exited.pid))
    stub.replies.push(msgReply({ content: 'after dead pid' }))
    const r2 = await runCli(['run', '--mutualist-id', id], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 't2' }),
    })
    assert.equal(r2.exitCode, 0)
    assert.equal((JSON.parse(r2.stdout) as { result: string }).result, 'after dead pid')
    assert.equal(existsSync(lockPath), false)

    // Empty lock file -> stale lock replaced, runs, removes lock
    writeFileSync(lockPath, '')
    stub.replies.push(msgReply({ content: 'after empty lock' }))
    const r3 = await runCli(['run', '--mutualist-id', id], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 't3' }),
    })
    assert.equal(r3.exitCode, 0)
    assert.equal((JSON.parse(r3.stdout) as { result: string }).result, 'after empty lock')
    assert.equal(existsSync(lockPath), false)

    // SIGTERM removes lock file during an in-flight call
    stub.chatRequests.length = 0
    stub.replies.push(msgReply({ content: 'slow reply' }, { delayMs: 4000 }))
    const child = spawn(BIN_PATH, ['run', '--mutualist-id', id], {
      env: cleanEnv(th.home),
      cwd: th.home,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdin.write(JSON.stringify({ prompt: 't4' }))
    child.stdin.end()

    const deadline = Date.now() + 3000
    while ((!existsSync(lockPath) || stub.chatRequests.length === 0) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(existsSync(lockPath), true, 'lock file should exist while in-flight')
    child.kill('SIGTERM')
    await new Promise<void>(res => child.on('close', () => res()))
    assert.equal(existsSync(lockPath), false, 'SIGTERM should remove lock file')
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('D25: unwritable dataDir parent denies before sending any network request', async () => {
  if (process.getuid?.() === 0) return // root ignores mode 0500
  const stub = await startStub()
  const th = tempHome()
  const shareDir = join(th.home, '.local', 'share')
  try {
    setupEndpoint(th.home, stub.baseUrl)
    mkdirSync(shareDir, { recursive: true })
    chmodSync(shareDir, 0o500)
    const res = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'hi' }),
    })
    assert.equal(res.exitCode, 1)
    assert.equal(stub.chatRequests.length, 0)
    const deny = JSON.parse(res.stdout) as { kind: string; message: string }
    assert.equal(deny.kind, 'config')
    assert.ok(deny.message.includes('cannot write the data folder'))
    assert.ok(deny.message.includes(join(shareDir, 'mutualist')))
  } finally {
    try { chmodSync(shareDir, 0o755) } catch { /* ignore */ }
    th.cleanup()
    await stub.close()
  }
})

test('D12 & pruning: creates 0700 dirs and 0600 data files, prunes when stale, skips when .last-prune is recent', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    // Seed config with 1 day retention, and large response so output spills under outputs/<id>/
    setupEndpoint(th.home, stub.baseUrl, undefined, { retention_days: 1 })
    const big = 'line\n'.repeat(10000)
    stub.replies.push(msgReply({ content: big }))
    const r = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'big' }),
    })
    assert.equal(r.exitCode, 0, r.stderr)
    const id = (JSON.parse(r.stdout) as { mutualist_id: string }).mutualist_id
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    const convDir = join(dataDir, 'conversations')
    const outDir = join(dataDir, 'outputs')
    assert.equal(statSync(dataDir).mode & 0o777, 0o700)
    assert.equal(statSync(convDir).mode & 0o777, 0o700)
    assert.equal(statSync(join(convDir, `${id}.json`)).mode & 0o777, 0o600)
    assert.equal(statSync(join(convDir, `${id}.transcript.json`)).mode & 0o777, 0o600)
    assert.equal(statSync(join(dataDir, '.last-prune')).mode & 0o777, 0o600)
    if (existsSync(outDir)) assert.equal(statSync(outDir).mode & 0o777, 0o700)

    // Plant an expired conversation file and keep recent .last-prune -> NOT pruned yet
    const expiredFile = join(convDir, 'old1.json')
    writeFileSync(expiredFile, '{}', { mode: 0o600 })
    const oldMs = Date.now() - 5 * 86_400_000
    utimesSync(expiredFile, oldMs / 1000, oldMs / 1000)

    stub.replies.push(msgReply({ content: 'fast' }))
    const rSkip = await runCli(['run'], { home: th.home, stdin: JSON.stringify({ prompt: 'p2' }) })
    assert.equal(rSkip.exitCode, 0)
    assert.equal(existsSync(expiredFile), true)

    // Age .last-prune by > 24h -> prune runs and removes expiredFile
    const pruneMarker = join(dataDir, '.last-prune')
    const oldMarker = Date.now() - 25 * 3_600_000
    utimesSync(pruneMarker, oldMarker / 1000, oldMarker / 1000)
    stub.replies.push(msgReply({ content: 'fast2' }))
    const rPrune = await runCli(['run'], { home: th.home, stdin: JSON.stringify({ prompt: 'p3' }) })
    assert.equal(rPrune.exitCode, 0)
    assert.equal(existsSync(expiredFile), false)
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('CLI usage checks return exit 0 for help and exit 2 for bad argv or bad input', async () => {
  const help = await runCli(['help'])
  assert.equal(help.exitCode, 0)
  assert.equal(help.stdout.trim().split('\n').length, 4)

  for (const args of [
    [],
    ['unknown'],
    ['run', '--bogus'],
    ['run', 'positional'],
    ['run', '--input', 'a.json', '--input', 'b.json'],
    ['run', '--input'],
    ['run', '--input='],
    ['run', '--mutualist-id', '../bad'],
    ['run', '--input', '/definitely-missing-mut06-file.json'],
    ['doctor', '--nope'],
    ['doctor', '--probe-model=yes'],
    ['doctor', '--endpoint'],
    ['doctor', 'extra'],
  ]) {
    const r = await runCli(args)
    assert.equal(r.exitCode, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${r.exitCode}: ${r.stderr}`)
  }

  for (const badStdin of ['not json', '[1,2]', '"str"', 'null', '123']) {
    const r = await runCli(['run'], { stdin: badStdin })
    assert.equal(r.exitCode, 2, `expected exit 2 for stdin ${badStdin}`)
  }

  const mismatch = await runCli(['run', '--mutualist-id', 'id-a'], {
    stdin: JSON.stringify({ prompt: 'p', mutualist_id: 'id-b' }),
  })
  assert.equal(mismatch.exitCode, 2)
})

test('SA-1: traversal or non-string mutualist_id in JSON input without --mutualist-id denies without touching locks or dataDir', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    setupEndpoint(th.home, stub.baseUrl)
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    const convDir = join(dataDir, 'conversations')
    const victimId = '../../victim'
    const freshId = '../../fresh-victim'
    // Exact traversal targets that join(convDir, `${convId}.lock`) would hit: <home>/.local/share/*.lock (outside dataDir)
    const victimLock = resolve(convDir, `${victimId}.lock`)
    const freshLock = resolve(convDir, `${freshId}.lock`)
    assert.equal(victimLock, join(th.home, '.local', 'share', 'victim.lock'))
    assert.equal(freshLock, join(th.home, '.local', 'share', 'fresh-victim.lock'))
    mkdirSync(join(th.home, '.local', 'share'), { recursive: true })
    writeFileSync(victimLock, 'non-pid-sentinel-keep-me\n')

    // 1. CLI run without --mutualist-id (default read_only / allow_write: false) with pre-existing outside *.lock
    const cliExisting = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'hi', mutualist_id: victimId }),
    })
    assert.equal(cliExisting.exitCode, 1, cliExisting.stderr + cliExisting.stdout)
    assert.deepEqual(JSON.parse(cliExisting.stdout), {
      kind: 'validation',
      retryable: false,
      message: 'invalid mutualist_id',
    })
    assert.equal(existsSync(victimLock), true, 'pre-existing outside *.lock must not be deleted')
    assert.equal(readFileSync(victimLock, 'utf8'), 'non-pid-sentinel-keep-me\n')
    assert.equal(existsSync(dataDir), false, 'dataDir must not be created on invalid mutualist_id')
    assert.equal(stub.chatRequests.length, 0)

    // 2. CLI run with non-existent traversal target must not create *.lock outside dataDir
    const cliFresh = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'hi', mutualist_id: freshId }),
    })
    assert.equal(cliFresh.exitCode, 1)
    assert.equal((JSON.parse(cliFresh.stdout) as { kind: string }).kind, 'validation')
    assert.equal(existsSync(freshLock), false, 'outside *.lock must not be created')
    assert.equal(existsSync(dataDir), false)

    // 3. Direct runOnce with traversal, empty, and non-string (number, null, object, array) mutualist_id
    const session = await prepareSession({ env: { HOME: th.home }, selfPath: BIN_PATH })
    if ('error' in session || 'configError' in session) {
      throw new Error('unexpected session error')
    }
    assert.equal(session.policy.allowWrite, false)

    for (const badStrId of [victimId, freshId, '']) {
      const rBadStr = await runOnce({ prompt: 'hi', mutualist_id: badStrId }, session, { cwd: th.home })
      assert.equal(rBadStr.exitCode, 1)
      assert.deepEqual(JSON.parse(rBadStr.stdout), {
        kind: 'validation',
        retryable: false,
        message: 'invalid mutualist_id',
      })
      assert.equal(existsSync(victimLock), true)
      assert.equal(readFileSync(victimLock, 'utf8'), 'non-pid-sentinel-keep-me\n')
      assert.equal(existsSync(freshLock), false)
      assert.equal(existsSync(dataDir), false)
    }

    for (const nonStrId of [123, null, { toString: () => 'ok' }, ['ok']]) {
      const rNonStr = await runOnce(
        { prompt: 'hi', mutualist_id: nonStrId as unknown as AgentInput['mutualist_id'] },
        session,
        { cwd: th.home },
      )
      assert.equal(rNonStr.exitCode, 1)
      assert.deepEqual(JSON.parse(rNonStr.stdout), {
        kind: 'validation',
        retryable: false,
        message: 'mutualist_id must be a string',
      })
      assert.equal(existsSync(victimLock), true)
      assert.equal(existsSync(freshLock), false)
      assert.equal(existsSync(dataDir), false)
    }
    assert.equal(stub.chatRequests.length, 0)
  } finally {
    th.cleanup()
    await stub.close()
  }
})
