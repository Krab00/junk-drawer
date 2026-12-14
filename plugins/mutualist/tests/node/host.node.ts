import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { allDataDirs, dataDirFor, detectHost, under } from '../../hosts/node/host'
import { BIN_PATH, msgReply, runCli, startStub, STUB_KEY, tempHome } from './helpers'

test('under handles prefix boundaries, trailing slashes, root, and empty dir', () => {
  assert.equal(under('/a/b', '/a/b'), true)
  assert.equal(under('/a/b/c', '/a/b'), true)
  assert.equal(under('/a/b/', '/a/b///'), true)
  assert.equal(under('/a/bc', '/a/b'), false)
  assert.equal(under('/a/b', ''), false)
  assert.equal(under('/a/b', '/'), true)
})

test('detectHost follows every precedence step of jd_host', () => {
  // Step 1: JUNK_DRAWER_RUNTIME overrides contrary signals; kimi/opencode map to none; invalid errors
  assert.deepEqual(detectHost({ JUNK_DRAWER_RUNTIME: 'codex', CLAUDECODE: '1' }, '/usr/bin'), { host: 'codex' })
  assert.deepEqual(detectHost({ JUNK_DRAWER_RUNTIME: 'claude', CODEX_THREAD_ID: 't' }, '/usr/bin'), { host: 'claude' })
  assert.deepEqual(detectHost({ JUNK_DRAWER_RUNTIME: 'agy', CLAUDECODE: '1' }, '/usr/bin'), { host: 'agy' })
  assert.deepEqual(detectHost({ JUNK_DRAWER_RUNTIME: 'kimi', CLAUDECODE: '1' }, '/usr/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ JUNK_DRAWER_RUNTIME: 'opencode', CLAUDECODE: '1' }, '/usr/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ JUNK_DRAWER_RUNTIME: '', CLAUDECODE: '1' }, '/usr/bin'), { host: 'claude' })
  const badRt = detectHost({ JUNK_DRAWER_RUNTIME: 'bogus' }, '/usr/bin')
  assert.equal(
    'error' in badRt ? badRt.error : '',
    "mutualist: JUNK_DRAWER_RUNTIME 'bogus' is not claude, codex, kimi, opencode or agy",
  )

  // Steps 2 & 3: CLAUDECODE > CODEX_THREAD_ID > PLUGIN_ROOT / CLAUDE_CONFIG_DIR
  assert.deepEqual(detectHost({ CLAUDECODE: '1', CODEX_THREAD_ID: 't' }, '/usr/bin'), { host: 'claude' })
  assert.deepEqual(
    detectHost({ CODEX_THREAD_ID: 't', CLAUDE_PLUGIN_ROOT: '/cc', CLAUDE_CONFIG_DIR: '/cc' }, '/usr/bin'),
    { host: 'codex' },
  )

  // Step 4: PLUGIN_ROOT under .codex or CODEX_HOME beats CLAUDE_PLUGIN_ROOT
  assert.deepEqual(
    detectHost({ PLUGIN_ROOT: '/h/.codex/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/h/.codex/plugins/mutualist' }, '/usr/bin'),
    { host: 'codex' },
  )
  assert.deepEqual(
    detectHost({ CODEX_HOME: '/cx', PLUGIN_ROOT: '/cx/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/cx/plugins/mutualist' }, '/usr/bin'),
    { host: 'codex' },
  )
  // Path substring or sibling suffix is NOT inside CODEX_HOME -> falls through to CLAUDE_PLUGIN_ROOT
  assert.deepEqual(
    detectHost({ CODEX_HOME: '/cx', PLUGIN_ROOT: '/elsewhere/cx/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/elsewhere/cx/plugins/mutualist' }, '/usr/bin'),
    { host: 'claude' },
  )
  assert.deepEqual(
    detectHost({ CODEX_HOME: '/cx', PLUGIN_ROOT: '/cx2/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/cx2/plugins/mutualist' }, '/usr/bin'),
    { host: 'claude' },
  )

  // Step 5: PLUGIN_ROOT under agy markers or ANTIGRAVITY_APP_DATA_DIR beats CLAUDE_PLUGIN_ROOT
  assert.deepEqual(
    detectHost({ PLUGIN_ROOT: '/h/.gemini/config/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/p' }, '/usr/bin'),
    { host: 'agy' },
  )
  assert.deepEqual(
    detectHost({ PLUGIN_ROOT: '/h/.antigravity-plugin/mutualist', CLAUDE_PLUGIN_ROOT: '/p' }, '/usr/bin'),
    { host: 'agy' },
  )
  assert.deepEqual(
    detectHost({ PLUGIN_ROOT: '/opt/antigravity-cli/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/p' }, '/usr/bin'),
    { host: 'agy' },
  )
  assert.deepEqual(
    detectHost({ ANTIGRAVITY_APP_DATA_DIR: '/agy', PLUGIN_ROOT: '/agy/plugins/mutualist', CLAUDE_PLUGIN_ROOT: '/p' }, '/usr/bin'),
    { host: 'agy' },
  )

  // Step 6: CLAUDE_PLUGIN_ROOT beats KIMI_PLUGIN_ROOT & selfPath
  assert.deepEqual(detectHost({ CLAUDE_PLUGIN_ROOT: '/p', KIMI_PLUGIN_ROOT: '/k' }, '/u/plugins/managed/m'), { host: 'claude' })

  // Step 7: KIMI_PLUGIN_ROOT or selfPath under plugins/managed -> none (beats OPENCODE / ANTIGRAVITY_AGENT)
  assert.deepEqual(detectHost({ KIMI_PLUGIN_ROOT: '/k', ANTIGRAVITY_AGENT: '1' }, '/usr/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ ANTIGRAVITY_AGENT: '1' }, '/h/plugins/managed/mutualist/bin'), { host: 'none' })

  // Step 8: selfPath under agy paths -> agy (beats OPENCODE)
  assert.deepEqual(detectHost({ OPENCODE: '1' }, '/h/.gemini/config/plugins/mutualist/bin'), { host: 'agy' })
  assert.deepEqual(detectHost({ OPENCODE_PID: '9' }, '/h/.antigravity-plugin/mutualist/bin'), { host: 'agy' })
  assert.deepEqual(detectHost({ OPENCODE: '1' }, '/h/antigravity-cli/plugins/mutualist/bin'), { host: 'agy' })

  // Step 9: ANTIGRAVITY_* & PLUGIN_DATA -> agy, beating .agents/skills and OPENCODE
  for (const k of ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_LS_ADDRESS', 'PLUGIN_DATA'] as const) {
    assert.deepEqual(detectHost({ [k]: '1', OPENCODE: '1' }, '/proj/.agents/skills/mutualist/bin'), { host: 'agy' })
  }

  // Step 10: OPENCODE / OPENCODE_PID / .agents/skills / .opencode -> none (beats CLAUDE_CONFIG_DIR)
  assert.deepEqual(detectHost({ OPENCODE: '1', CLAUDE_CONFIG_DIR: '/cc' }, '/usr/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ OPENCODE_PID: '42', CLAUDE_CONFIG_DIR: '/cc' }, '/usr/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ CLAUDE_CONFIG_DIR: '/cc' }, '/proj/.agents/skills/mutualist/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ CLAUDE_CONFIG_DIR: '/cc' }, '/proj/.opencode/skills/mutualist/bin'), { host: 'none' })

  // Step 11 order: CLAUDE_CONFIG_DIR > CODEX_HOME > KIMI_CODE_HOME > ANTIGRAVITY_APP_DATA_DIR
  assert.deepEqual(detectHost({ CLAUDE_CONFIG_DIR: '/cc', CODEX_HOME: '/cx' }, '/usr/bin'), { host: 'claude' })
  assert.deepEqual(detectHost({ CODEX_HOME: '/cx', KIMI_CODE_HOME: '/km' }, '/usr/bin'), { host: 'codex' })
  assert.deepEqual(detectHost({ KIMI_CODE_HOME: '/km', ANTIGRAVITY_APP_DATA_DIR: '/agy' }, '/usr/bin'), { host: 'none' })
  assert.deepEqual(detectHost({ ANTIGRAVITY_APP_DATA_DIR: '/agy' }, '/usr/bin'), { host: 'agy' })

  // Step 12: empty env -> none
  assert.deepEqual(detectHost({}, '/home/u/.local/bin'), { host: 'none' })
})

test('dataDirFor and allDataDirs validate paths and deduplicate', () => {
  assert.deepEqual(dataDirFor('claude', { HOME: '/h/' }), { dataDir: '/h/.claude/junk-drawer/mutualist' })
  assert.deepEqual(dataDirFor('claude', { CLAUDE_CONFIG_DIR: '/cc///', HOME: '/h' }), { dataDir: '/cc/junk-drawer/mutualist' })
  assert.deepEqual(dataDirFor('codex', { CODEX_HOME: '/cx/', HOME: '/h' }), { dataDir: '/cx/junk-drawer/mutualist' })
  assert.deepEqual(dataDirFor('agy', { HOME: '/h' }), { dataDir: '/h/.gemini/antigravity-cli/junk-drawer/mutualist' })
  assert.deepEqual(dataDirFor('none', { XDG_DATA_HOME: '/xdg/', HOME: '/h' }), { dataDir: '/xdg/mutualist' })

  // Non-absolute env overrides count as unset; missing/relative HOME is an error when needed
  assert.deepEqual(dataDirFor('codex', { CODEX_HOME: 'relative', HOME: '/h' }), { dataDir: '/h/.codex/junk-drawer/mutualist' })
  const badHome = dataDirFor('codex', { HOME: 'relative' })
  assert.equal(
    'error' in badHome ? badHome.error : '',
    'mutualist: HOME is not an absolute path; set JUNK_DRAWER_RUNTIME and the host folder variable, or HOME',
  )

  assert.deepEqual(allDataDirs({ HOME: '/h' }), [
    '/h/.claude/junk-drawer/mutualist',
    '/h/.codex/junk-drawer/mutualist',
    '/h/.gemini/antigravity-cli/junk-drawer/mutualist',
    '/h/.local/share/mutualist',
  ])
  // Deduplicates colliding roots and omits entries that need an unusable HOME
  assert.deepEqual(
    allDataDirs({ HOME: 'rel', CLAUDE_CONFIG_DIR: '/same', CODEX_HOME: '/same/', XDG_DATA_HOME: '/xd' }),
    ['/same/junk-drawer/mutualist', '/xd/mutualist'],
  )
})

test('AC4 e2e: host signals choose exact data folder and never write under ~/.claude on a guess', async () => {
  const stub = await startStub()
  try {
    const cases: Array<{
      name: string
      env: Record<string, string>
      relDataDir: string
      expectClaudeDir: boolean
    }> = [
      {
        name: 'claude',
        env: { CLAUDECODE: '1' },
        relDataDir: join('.claude', 'junk-drawer', 'mutualist'),
        expectClaudeDir: true,
      },
      {
        name: 'codex',
        env: { CODEX_THREAD_ID: '0199c3a2-7b1e-7cc0-9a51-3f2b8d7e6a10' },
        relDataDir: join('.codex', 'junk-drawer', 'mutualist'),
        expectClaudeDir: false,
      },
      {
        name: 'agy',
        env: { ANTIGRAVITY_AGENT: '1' },
        relDataDir: join('.gemini', 'antigravity-cli', 'junk-drawer', 'mutualist'),
        expectClaudeDir: false,
      },
      {
        name: 'none',
        env: {},
        relDataDir: join('.local', 'share', 'mutualist'),
        expectClaudeDir: false,
      },
    ]

    for (const c of cases) {
      const th = tempHome()
      try {
        const cfgDir = join(th.home, '.config', 'mutualist')
        mkdirSync(cfgDir, { recursive: true })
        writeFileSync(
          join(cfgDir, 'endpoints.json'),
          JSON.stringify({
            endpoints: [{ name: 'lab', base_url: stub.baseUrl, model: 'm', api_key: STUB_KEY }],
          }),
        )
        stub.replies.push(msgReply({ content: `ok-${c.name}` }))

        const res = await runCli(['run'], {
          home: th.home,
          env: c.env,
          stdin: JSON.stringify({ prompt: `hello-${c.name}` }),
        })
        assert.equal(res.exitCode, 0, `${c.name}: stderr=${res.stderr} stdout=${res.stdout}`)
        const parsed = JSON.parse(res.stdout) as { status: string; result: string; mutualist_id: string }
        assert.equal(parsed.status, 'done')
        assert.equal(parsed.result, `ok-${c.name}`)

        const expectedConv = join(th.home, c.relDataDir, 'conversations', `${parsed.mutualist_id}.json`)
        assert.equal(existsSync(expectedConv), true, `${c.name}: expected ${expectedConv}`)

        assert.equal(existsSync(join(th.home, '.claude')), c.expectClaudeDir, `${c.name}: .claude presence`)
        const topLevel = readdirSync(th.home).sort()
        const expectedTop = ['.config', c.relDataDir.split('/')[0]!].sort()
        assert.deepEqual(topLevel, expectedTop, `${c.name}: unexpected top-level dirs under HOME`)
      } finally {
        th.cleanup()
      }
    }
  } finally {
    await stub.close()
  }
})

test('AC4 e2e: symlinked ~/.local/bin wrapper uses env signals and invalid JUNK_DRAWER_RUNTIME / HOME fail exit 2', async () => {
  const th = tempHome()
  try {
    const localBin = join(th.home, '.local', 'bin')
    mkdirSync(localBin, { recursive: true })
    const linkPath = join(localBin, 'mutualist')
    symlinkSync(BIN_PATH, linkPath)

    const badRt = await runCli(['doctor'], {
      home: th.home,
      binPath: linkPath,
      env: { JUNK_DRAWER_RUNTIME: 'badhost' },
    })
    assert.equal(badRt.exitCode, 2)
    assert.ok(badRt.stderr.includes("JUNK_DRAWER_RUNTIME 'badhost'"))

    const badHome = await runCli(['doctor'], {
      home: th.home,
      binPath: linkPath,
      env: { HOME: 'relative/home' },
    })
    assert.equal(badHome.exitCode, 2)
    assert.ok(badHome.stderr.includes('HOME is not an absolute path'))

    // Through ~/.local/bin symlink with CODEX_THREAD_ID=t, host resolves to codex
    const doc = await runCli(['doctor'], {
      home: th.home,
      binPath: linkPath,
      env: { CODEX_THREAD_ID: 't1' },
    })
    assert.equal(doc.exitCode, 0)
    const report = JSON.parse(doc.stdout) as { policy: { host: string; data_dir: string } }
    assert.equal(report.policy.host, 'codex')
    assert.equal(report.policy.data_dir, join(th.home, '.codex', 'junk-drawer', 'mutualist'))
  } finally {
    th.cleanup()
  }
})
