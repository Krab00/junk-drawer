import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentInput, Settings } from '../../core/contract'
import { runAgent } from '../../core/loop'
import { loadNodeConfig, NO_CONFIG_HOME_PATH, readConfigDir } from '../../hosts/node/config'
import { makeNodeDeps } from '../../hosts/node/deps'
import { checkPolicy, policyDenyJson } from '../../hosts/node/policy'
import type { Policy } from '../../hosts/node/policy'
import { MUTUALIST_VERSION } from '../../core/version'
import { filesHoldingSecret, msgReply, PLUGIN_ROOT, runCli, startStub, STUB_KEY, tempHome, toolCallReply } from './helpers'

test('checkPolicy covers mode defaults, allow_write, write_root containment, symlinks, and verify', async () => {
  const basePolicy: Policy = {
    allowWrite: false,
    allowShell: false,
    allowRunners: false,
    configPath: '/cfg/config.json',
  }
  const identityReal = async (p: string) => p

  // Omitting mode defaults to read_only
  const rDefault = await checkPolicy({ prompt: 'p' }, basePolicy, identityReal)
  assert.deepEqual(rDefault, { allow: true, input: { prompt: 'p', mode: 'read_only' } })

  // Non-string mode passes through to core validation
  const rBadType = await checkPolicy({ prompt: 'p', mode: 123 as unknown as AgentInput['mode'] }, basePolicy, identityReal)
  assert.deepEqual(rBadType, { allow: true, input: { prompt: 'p', mode: 123 as unknown as AgentInput['mode'] } })

  // write without allowWrite
  const rNoAllow = await checkPolicy({ prompt: 'p', mode: 'write' }, basePolicy, identityReal)
  assert.equal(rNoAllow.allow, false)
  if (!rNoAllow.allow) {
    assert.equal(rNoAllow.key, 'allow_write')
    assert.ok(rNoAllow.message.includes('allow_write') && rNoAllow.message.includes('/cfg/config.json'))
    assert.deepEqual(JSON.parse(policyDenyJson(rNoAllow)), {
      kind: 'permission_denied',
      retryable: false,
      message: rNoAllow.message,
      config_key: 'allow_write',
    })
  }

  // write without writeRoot
  const rNoRoot = await checkPolicy({ prompt: 'p', mode: 'write' }, { ...basePolicy, allowWrite: true }, identityReal)
  assert.equal(rNoRoot.allow, false)
  if (!rNoRoot.allow) {
    assert.equal(rNoRoot.key, 'write_root')
    assert.ok(rNoRoot.message.includes('write_root') && rNoRoot.message.includes('/cfg/config.json'))
  }

  const writePolicy: Policy = { ...basePolicy, allowWrite: true, writeRoot: '/work/proj' }

  // Relative input write_root denied
  const rRel = await checkPolicy({ prompt: 'p', mode: 'write', write_root: 'sub' }, writePolicy, identityReal)
  assert.equal(rRel.allow, false)
  if (!rRel.allow) assert.equal(rRel.key, 'write_root')

  // Outside input write_root denied
  const rOut = await checkPolicy({ prompt: 'p', mode: 'write', write_root: '/etc' }, writePolicy, identityReal)
  assert.equal(rOut.allow, false)
  if (!rOut.allow) assert.equal(rOut.key, 'write_root')

  // Symlinked input write_root pointing outside denied
  const symReal = async (p: string) => (p === '/work/proj/escape' ? '/outside' : p)
  const rSym = await checkPolicy({ prompt: 'p', mode: 'write', write_root: '/work/proj/escape' }, writePolicy, symReal)
  assert.equal(rSym.allow, false)
  if (!rSym.allow) assert.equal(rSym.key, 'write_root')

  // Unresolvable realPath denied
  const rUndef = await checkPolicy({ prompt: 'p', mode: 'write', write_root: '/work/proj/sub' }, writePolicy, async () => undefined)
  assert.equal(rUndef.allow, false)
  if (!rUndef.allow) assert.equal(rUndef.key, 'write_root')

  // Inside input write_root resolved to realPath
  const aliasReal = async (p: string) => (p === '/work/proj' ? '/real/proj' : p === '/work/proj/link' ? '/real/proj/sub' : p)
  const rIn = await checkPolicy({ prompt: 'p', mode: 'write', write_root: '/work/proj/link' }, writePolicy, aliasReal)
  assert.deepEqual(rIn, { allow: true, input: { prompt: 'p', mode: 'write', write_root: '/real/proj/sub' } })

  // verify without allowShell
  const rVerifyOff = await checkPolicy({ prompt: 'p', mode: 'read_only', verify: 'true' }, writePolicy, identityReal)
  assert.equal(rVerifyOff.allow, false)
  if (!rVerifyOff.allow) {
    assert.equal(rVerifyOff.key, 'allow_shell')
    assert.ok(rVerifyOff.message.includes('allow_shell') && rVerifyOff.message.includes('/cfg/config.json'))
  }

  // verify with allowShell allowed
  const rVerifyOn = await checkPolicy(
    { prompt: 'p', mode: 'write', verify: 'true' },
    { ...writePolicy, allowShell: true },
    identityReal,
  )
  assert.equal(rVerifyOn.allow, true)
})

test('D24: write_root overlapping configDir, dataDirs, endpoints_file, api_key_file, pluginRoot, or symlinks is denied', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    mkdirSync(cfgDir, { recursive: true })
    const customEp = join(th.root, 'ext-ep.json')
    const extKey = join(th.root, 'ext-keys', 'k.key')
    mkdirSync(join(th.root, 'ext-keys'), { recursive: true })
    writeFileSync(extKey, STUB_KEY + '\n', { mode: 0o600 })
    writeFileSync(
      customEp,
      JSON.stringify({ endpoints: [{ name: 'lab', base_url: stub.baseUrl, model: 'm', api_key_file: extKey }] }),
    )
    const linkToCfg = join(th.root, 'link-to-cfg')
    symlinkSync(cfgDir, linkToCfg)

    mkdirSync(join(cfgDir, 'keys'), { recursive: true })
    const linkInsideCfgKeys = join(th.root, 'sym-to-keys')
    symlinkSync(join(cfgDir, 'keys'), linkInsideCfgKeys)
    const linkXdg = join(th.root, 'xdg-link')
    const projForContainment = join(th.root, 'proj-contain')
    mkdirSync(join(projForContainment, 'hidden-cfg', 'mutualist'), { recursive: true })
    symlinkSync(join(projForContainment, 'hidden-cfg'), linkXdg)

    const cases: Array<{ name: string; writeRoot: string; extraEnv?: Record<string, string>; seedAt?: string }> = [
      { name: 'contains configDir (HOME)', writeRoot: th.home },
      { name: 'inside data folder', writeRoot: join(th.home, '.codex', 'junk-drawer', 'mutualist', 'sub') },
      { name: 'contains MUTUALIST_ENDPOINTS_FILE', writeRoot: th.root, extraEnv: { MUTUALIST_ENDPOINTS_FILE: customEp } },
      { name: 'contains api_key_file', writeRoot: join(th.root, 'ext-keys'), extraEnv: { MUTUALIST_ENDPOINTS_FILE: customEp } },
      { name: 'contains PLUGIN_ROOT', writeRoot: join(PLUGIN_ROOT, '..') },
      { name: 'symlink pointing to configDir', writeRoot: linkToCfg },
      // M03: realRoot strictly inside realP while lexical paths are disjoint
      { name: 'symlink write_root resolves strictly inside configDir', writeRoot: linkInsideCfgKeys },
      // M17: realP strictly inside realRoot via symlinked XDG_CONFIG_HOME while lexical paths are disjoint
      {
        name: 'write_root strictly contains symlinked XDG configDir',
        writeRoot: projForContainment,
        extraEnv: { XDG_CONFIG_HOME: linkXdg },
        seedAt: join(projForContainment, 'hidden-cfg', 'mutualist'),
      },
    ]

    for (const c of cases) {
      const targetCfgDir = c.seedAt ?? cfgDir
      writeFileSync(join(targetCfgDir, 'config.json'), JSON.stringify({ allow_write: true, write_root: c.writeRoot }))
      if (!existsSync(join(targetCfgDir, 'endpoints.json'))) {
        writeFileSync(
          join(targetCfgDir, 'endpoints.json'),
          JSON.stringify({ endpoints: [{ name: 'lab', base_url: stub.baseUrl, model: 'm', api_key: STUB_KEY }] }),
        )
      }
      const res = await runCli(['run'], {
        home: th.home,
        env: c.extraEnv,
        stdin: JSON.stringify({ prompt: 'test', mode: 'write' }),
      })
      assert.equal(res.exitCode, 1, `${c.name}: expected exit 1`)
      const deny = JSON.parse(res.stdout) as { kind: string; message: string }
      assert.equal(deny.kind, 'config', `${c.name}: ${res.stdout}`)
      assert.ok(deny.message.includes('may not contain or lie inside'), `${c.name}: ${deny.message}`)
    }
    assert.equal(stub.chatRequests.length, 0)
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC3 + D8 + D26 + listDir 2MiB: e2e policy, containment, symlinks, readDenyRoots, shell gate, downgrade', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    const keysDir = join(cfgDir, 'keys')
    const projDir = join(th.root, 'proj')
    const outsideDir = join(th.root, 'outside')
    mkdirSync(keysDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const keyFile = join(keysDir, 'lab.key')
    writeFileSync(keyFile, STUB_KEY + '\n', { mode: 0o600 })
    writeFileSync(
      join(cfgDir, 'endpoints.json'),
      JSON.stringify({ endpoints: [{ name: 'lab', base_url: stub.baseUrl, model: 'm', api_key_file: keyFile }] }),
    )

    // Without allow_write -> mode: write denied with allow_write config_key
    stub.chatRequests.length = 0
    const denyWrite = await runCli(['run'], {
      home: th.home,
      stdin: JSON.stringify({ prompt: 'write something', mode: 'write' }),
    })
    assert.equal(denyWrite.exitCode, 1)
    assert.equal(stub.chatRequests.length, 0)
    const denyObj = JSON.parse(denyWrite.stdout) as { kind: string; config_key: string; message: string }
    assert.equal(denyObj.kind, 'permission_denied')
    assert.equal(denyObj.config_key, 'allow_write')
    assert.ok(denyObj.message.includes('allow_write'))

    // D26: read_file of <configDir>/keys/lab.key is refused and never leaks key to stub
    stub.replies.push(
      toolCallReply([['read_file', { path: keyFile }]]),
      msgReply({ content: 'could not read secret' }),
    )
    const readDenyRun = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'read key' }),
    })
    assert.equal(readDenyRun.exitCode, 0, readDenyRun.stderr + readDenyRun.stdout)
    const req2Body = JSON.stringify(stub.chatRequests[1]!.bodyJson)
    assert.ok(req2Body.includes('refusing to read inside a protected folder'))
    assert.ok(!req2Body.includes(STUB_KEY))

    // Configure allow_write + write_root (allow_shell still false)
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ allow_write: true, write_root: projDir }))
    symlinkSync(outsideDir, join(projDir, 'escape'))
    writeFileSync(join(outsideDir, 'existing.txt'), 'original')
    const shellMarker = join(th.root, 'shell-ran.flag')

    // Enable verify refusal check without allow_shell
    const denyVerify = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'p', mode: 'write', verify: 'true' }),
    })
    assert.equal(denyVerify.exitCode, 1)
    assert.equal((JSON.parse(denyVerify.stdout) as { config_key: string }).config_key, 'allow_shell')

    // Script: write inside ok, write outside refused, write symlink refused, edit symlink refused, shell refused
    stub.chatRequests.length = 0
    stub.replies.push(
      toolCallReply([
        ['write_file', { path: join(projDir, 'inside.txt'), content: 'ok-content' }],
        ['write_file', { path: join(outsideDir, 'outside.txt'), content: 'bad' }],
        ['write_file', { path: join(projDir, 'escape', 'sym-out.txt'), content: 'bad' }],
        ['edit_file', { path: join(projDir, 'escape', 'existing.txt'), old_string: 'original', new_string: 'hacked' }],
        ['shell', { command: `touch ${shellMarker}` }],
      ]),
      msgReply({ content: 'write turn done' }),
    )
    const writeRun = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'do writes', mode: 'write' }),
    })
    assert.equal(writeRun.exitCode, 0, writeRun.stderr + writeRun.stdout)
    const writeOut = JSON.parse(writeRun.stdout) as { status: string; mutualist_id: string }
    assert.equal(writeOut.status, 'done')

    // Request tools schema must omit shell when allow_shell is false
    const firstTools = ((stub.chatRequests[0]!.bodyJson as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map(
      t => t.function.name,
    )
    assert.ok(firstTools.includes('write_file') && firstTools.includes('edit_file'))
    assert.ok(!firstTools.includes('shell'))

    // Verify containment & non-0600 umask write
    assert.equal(readFileSync(join(projDir, 'inside.txt'), 'utf8'), 'ok-content')
    if (statSync(projDir).mode & 0o077) {
      assert.notEqual(statSync(join(projDir, 'inside.txt')).mode & 0o777, 0o600)
    }
    assert.equal(existsSync(join(outsideDir, 'outside.txt')), false)
    assert.equal(existsSync(join(outsideDir, 'sym-out.txt')), false)
    assert.equal(readFileSync(join(outsideDir, 'existing.txt'), 'utf8'), 'original')
    assert.equal(existsSync(shellMarker), false)

    // Tool responses sent back to stub confirm symlink/outside containment & shell refusal
    const toolMsgs = JSON.stringify((stub.chatRequests[1]!.bodyJson as { messages: unknown[] }).messages)
    assert.ok(toolMsgs.includes('refusing to write outside write_root'))
    assert.ok(toolMsgs.includes('after resolving symlinks'))
    assert.ok(toolMsgs.includes('refusing to edit outside write_root'))
    assert.ok(toolMsgs.includes('allow_shell'))

    // Input write_root outside config write_root -> refused by checkPolicy; inside subDir -> narrows containment
    const subDir = join(projDir, 'sub')
    mkdirSync(subDir, { recursive: true })
    stub.chatRequests.length = 0
    const denyNarrow = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'narrow bad', mode: 'write', write_root: outsideDir }),
    })
    assert.equal(denyNarrow.exitCode, 1)
    assert.equal((JSON.parse(denyNarrow.stdout) as { config_key: string }).config_key, 'write_root')
    assert.equal(stub.chatRequests.length, 0)

    stub.replies.push(
      toolCallReply([
        ['write_file', { path: join(projDir, 'sibling-outside-sub.txt'), content: 'bad' }],
        ['write_file', { path: join(subDir, 'in-sub.txt'), content: 'good' }],
      ]),
      msgReply({ content: 'narrowed done' }),
    )
    const allowNarrow = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'narrow ok', mode: 'write', write_root: subDir }),
    })
    assert.equal(allowNarrow.exitCode, 0, allowNarrow.stderr + allowNarrow.stdout)
    assert.equal(existsSync(join(projDir, 'sibling-outside-sub.txt')), false)
    assert.equal(readFileSync(join(subDir, 'in-sub.txt'), 'utf8'), 'good')

    // D8 continuation omitting mode downgrades write -> read_only (mode_changed)
    stub.replies.push(msgReply({ content: 'cont read only' }))
    const contRun = await runCli(['run', '--mutualist-id', writeOut.mutualist_id], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'next' }),
    })
    assert.equal(contRun.exitCode, 0)
    const contJson = JSON.parse(contRun.stdout) as { mode_changed?: string }
    assert.equal(contJson.mode_changed, 'write->read_only')

    // With allow_shell: true (and allow_unsandboxed_shell when host lacks OS sandbox), shell tool is offered and runs
    const inRootMarker = join(projDir, 'shell-ran.flag')
    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify({ allow_write: true, write_root: projDir, allow_shell: true, allow_unsandboxed_shell: true }),
    )
    stub.chatRequests.length = 0
    stub.replies.push(
      toolCallReply([['shell', { command: `touch ${inRootMarker}` }]]),
      msgReply({ content: 'shell done' }),
    )
    const shellRun = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'run shell', mode: 'write' }),
    })
    assert.equal(shellRun.exitCode, 0)
    const shellTools = ((stub.chatRequests[0]!.bodyJson as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map(
      t => t.function.name,
    )
    assert.ok(shellTools.includes('shell'))
    assert.equal(existsSync(inRootMarker), true)

    // listDir real byte sizes & portable grep skipping > 1 MiB file
    const sizeDir = join(projDir, 'grep-sizes')
    mkdirSync(sizeDir, { recursive: true })
    writeFileSync(join(sizeDir, 'small.txt'), 'match')
    writeFileSync(join(sizeDir, 'large.txt'), 'match' + 'x'.repeat(2 * 1024 * 1024 - 5))
    const deps = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      configDir: cfgDir,
      readDenyRoots: [],
      sessionCwd: projDir,
      policy: { allowWrite: false, allowShell: false, allowRunners: false, configPath: join(cfgDir, 'config.json') },
      newId: () => 'id1',
      signal: new AbortController().signal,
    })
    const listed = await deps.listDir!(sizeDir)
    const byName = new Map(listed.map(e => [e.name, e]))
    assert.equal(byName.get('small.txt')?.size, 5)
    assert.equal(byName.get('large.txt')?.size, 2 * 1024 * 1024)

    stub.chatRequests.length = 0
    stub.replies.push(
      toolCallReply([['grep', { pattern: 'match', path: sizeDir }]]),
      msgReply({ content: 'grep done' }),
    )
    const grepRun = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      stdin: JSON.stringify({ prompt: 'grep' }),
    })
    assert.equal(grepRun.exitCode, 0)
    const grepToolRes = JSON.stringify((stub.chatRequests[1]!.bodyJson as { messages: unknown[] }).messages)
    assert.ok(grepToolRes.includes('small.txt'))
    assert.ok(!grepToolRes.includes('large.txt'))
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC3: CLI runner is refused unless allow_runners is true without calling execArgv', async () => {
  const th = tempHome()
  try {
    const cfgPath = join(th.home, '.config', 'mutualist', 'config.json')
    const settings: Settings = { baseUrl: '', apiKey: '', model: 'm', runner: 'opencode' }
    const depsOff = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      readDenyRoots: [],
      sessionCwd: th.home,
      policy: { allowWrite: false, allowShell: false, allowRunners: false, configPath: cfgPath },
      newId: () => 'runner-off-1',
      signal: new AbortController().signal,
    })
    let spyCalled = false
    depsOff.execArgv = async () => {
      spyCalled = true
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    }
    const denied = await runAgent({ prompt: 'hi' }, settings, depsOff)
    if (!('deny' in denied)) assert.fail('expected runner deny')
    assert.ok(denied.deny.includes('allow_runners'))
    assert.equal(spyCalled, false)

    // With allowRunners: true, checkRunnerPermission permits and execArgv runs
    const depsOn = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      readDenyRoots: [],
      sessionCwd: th.home,
      policy: { allowWrite: false, allowShell: false, allowRunners: true, configPath: cfgPath },
      newId: () => 'runner-on-1',
      signal: new AbortController().signal,
    })
    let ranArgv: string[] = []
    depsOn.execArgv = async argv => {
      ranArgv = argv
      return { exitCode: 0, stdout: JSON.stringify({ type: 'text', part: { text: 'runner ok' } }), stderr: '' }
    }
    const allowed = await runAgent({ prompt: 'hi' }, settings, depsOn)
    assert.ok('result' in allowed, 'deny' in allowed ? allowed.deny : '')
    assert.ok(ranArgv.length > 0 && ranArgv[0] === 'opencode')

    const depsReal = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      readDenyRoots: [],
      sessionCwd: th.home,
      policy: {
        allowWrite: false,
        allowShell: false,
        allowRunners: true,
        allowUnsandboxedShell: true,
        allowUnsandboxedRunners: true,
        configPath: cfgPath,
      },
      newId: () => 'runner-real',
      signal: new AbortController().signal,
    })
    const missingBin = await depsReal.execArgv!(['definitely-not-a-real-binary-mut06'], { cwd: th.home, timeoutMs: 2000 })
    assert.equal(missingBin.spawnError, true)
    assert.equal(missingBin.exitCode, -1)

    // D28: exec caps output streams at 4 MiB and marks truncated
    const truncRes = await depsReal.exec('head -c 4300000 /dev/zero | tr "\\0" "a"', { cwd: th.home, timeoutMs: 5000 })
    assert.equal(truncRes.exitCode, 0)
    assert.equal(truncRes.stdout.length, 4 * 1024 * 1024)
    assert.equal(truncRes.stdoutTruncated, true)
    assert.equal(truncRes.stderrTruncated, undefined)
  } finally {
    th.cleanup()
  }
})

test('loadNodeConfig validates JSON, keys, types, runner, write_root, redacts api_key, and handles missing config home (D27, D29)', async () => {
  const realId = async (p: string) => p
  const paths = { configDir: '/cfg/mutualist', dataDirs: ['/data/mutualist'], pluginRoot: '/plugin' }

  const badCases: Array<{ json: string; want: string; forbidden?: string }> = [
    { json: '{bad', want: 'config.json /cfg/mutualist/config.json is not valid JSON' },
    { json: '[]', want: 'config.json /cfg/mutualist/config.json: expected a JSON object' },
    { json: '{"mystery": 1}', want: 'config.json /cfg/mutualist/config.json: unknown key mystery' },
    { json: '{"api_key": 123}', want: 'config.json /cfg/mutualist/config.json: api_key must be a string', forbidden: '123' },
    { json: '{"allow_write": "yes"}', want: 'config.json /cfg/mutualist/config.json: allow_write must be a boolean', forbidden: 'yes' },
    { json: '{"context_tokens": "abc"}', want: 'config.json /cfg/mutualist/config.json: context_tokens must be a number', forbidden: 'abc' },
    { json: '{"max_concurrent": "12"}', want: 'config.json /cfg/mutualist/config.json: max_concurrent must be a number', forbidden: '12' },
    { json: '{"runner": "bogus"}', want: 'config.json /cfg/mutualist/config.json: runner must be builtin, opencode or pi', forbidden: 'bogus' },
    { json: '{"write_root": "relative/dir"}', want: 'config.json /cfg/mutualist/config.json: write_root must be an absolute path' },
  ]
  for (const c of badCases) {
    const res = await loadNodeConfig({}, paths, { readFile: async () => c.json, realPath: realId })
    assert.equal('error' in res, true)
    if ('error' in res) {
      assert.equal(res.error, c.want)
      if (c.forbidden) assert.equal(res.error.includes(c.forbidden), false)
    }
  }

  // With api_key and max_concurrent set in config.json and no config error -> policy loads cleanly; no secret leaked on doctor or run deny
  const loaded = await loadNodeConfig(
    {},
    paths,
    { readFile: async () => JSON.stringify({ api_key: STUB_KEY, max_concurrent: 12 }), realPath: realId },
  )
  assert.equal('settings' in loaded, true)
  if ('settings' in loaded) {
    assert.equal(loaded.settings.apiKey, STUB_KEY)
    assert.equal(loaded.settings.maxConcurrent, 12)
  }

  const thKey = tempHome()
  try {
    const cfgDir = join(thKey.home, '.config', 'mutualist')
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ base_url: 'http://localhost:1/v1', model: 'm', api_key: STUB_KEY }))
    const denyCfgWrite = await runCli(['run'], {
      home: thKey.home,
      stdin: JSON.stringify({ prompt: 'p', mode: 'write' }),
    })
    assert.equal(denyCfgWrite.exitCode, 1)
    assert.equal(denyCfgWrite.stdout.includes(STUB_KEY), false)
    assert.equal(denyCfgWrite.stderr.includes(STUB_KEY), false)
  } finally {
    thKey.cleanup()
  }

  // D27: Missing config home (no HOME, no XDG_CONFIG_HOME) uses read-only defaults & names missing home in deny texts
  assert.equal(readConfigDir({}), undefined)
  const noHomeCfg = await loadNodeConfig({}, { dataDirs: ['/cx/junk-drawer/mutualist'], pluginRoot: '/plugin' }, { readFile: async () => '', realPath: realId })
  assert.equal('policy' in noHomeCfg, true)
  if ('policy' in noHomeCfg) {
    assert.equal(noHomeCfg.configPath, NO_CONFIG_HOME_PATH)
    assert.equal(noHomeCfg.policy.allowWrite, false)
  }

  // E2E without HOME/XDG_CONFIG_HOME (CODEX_HOME provides dataDir, MUTUALIST_ENDPOINTS_FILE provides source):
  // mode write deny names NO_CONFIG_HOME_PATH, source key refuses
  const th = tempHome()
  try {
    const cx = join(th.root, 'cx')
    mkdirSync(cx, { recursive: true })
    const customEp = join(th.root, 'ep.json')
    writeFileSync(customEp, JSON.stringify({ endpoints: [{ name: 'lab', base_url: 'http://localhost:1/v1', model: 'm' }] }))
    const noHomeWrite = await runCli(['run'], {
      home: th.home,
      env: { HOME: undefined, JUNK_DRAWER_RUNTIME: 'codex', CODEX_HOME: cx, MUTUALIST_ENDPOINTS_FILE: customEp },
      stdin: JSON.stringify({ prompt: 'p', mode: 'write' }),
    })
    assert.equal(noHomeWrite.exitCode, 1)
    assert.ok(noHomeWrite.stdout.includes(NO_CONFIG_HOME_PATH), noHomeWrite.stdout)

    const noHomeKey = await runCli(['source', 'key', 'lab'], {
      home: th.home,
      env: { HOME: undefined, JUNK_DRAWER_RUNTIME: 'codex', CODEX_HOME: cx, MUTUALIST_ENDPOINTS_FILE: customEp },
      stdin: STUB_KEY,
    })
    assert.equal(noHomeKey.exitCode, 1)
    assert.ok(noHomeKey.stderr.includes('mutualist: no config home for keys/; set HOME or XDG_CONFIG_HOME'))
  } finally {
    th.cleanup()
  }

  // D29: Broken config.json + endpoints_file -> source add exits 1 without editing either file; doctor prints config_error exit 0
  const th2 = tempHome()
  try {
    const cfgDir = join(th2.home, '.config', 'mutualist')
    mkdirSync(cfgDir, { recursive: true })
    const sharedBefore = JSON.stringify({ endpoints: [] })
    const customEp = join(th2.root, 'custom-ep.json')
    writeFileSync(join(cfgDir, 'endpoints.json'), sharedBefore)
    writeFileSync(customEp, sharedBefore)
    writeFileSync(join(cfgDir, 'config.json'), '{invalid')

    const srcErr = await runCli(['source', 'add', 'x', '--base-url', 'http://localhost:1/v1', '--model', 'm'], {
      home: th2.home,
      env: { MUTUALIST_ENDPOINTS_FILE: customEp },
    })
    assert.equal(srcErr.exitCode, 1)
    assert.ok(srcErr.stderr.includes('fix config.json first; nothing was changed'))
    assert.equal(readFileSync(join(cfgDir, 'endpoints.json'), 'utf8'), sharedBefore)
    assert.equal(readFileSync(customEp, 'utf8'), sharedBefore)

    const docErr = await runCli(['doctor'], { home: th2.home })
    assert.equal(docErr.exitCode, 0)
    const docJson = JSON.parse(docErr.stdout) as { version: string; config_error: string }
    assert.equal(docJson.version, MUTUALIST_VERSION)
    assert.ok(docJson.config_error.includes('is not valid JSON'))
  } finally {
    th2.cleanup()
  }
})

test('Node Deps statFileNode dangling symlink fallback (M18) and fileExistsNode vs endpointsFileExists (M19)', async () => {
  const th = tempHome()
  try {
    const dir = join(th.root, 'deps-fs')
    mkdirSync(dir, { recursive: true })
    const dangling = join(dir, 'dangling-link')
    symlinkSync(join(dir, 'missing-target'), dangling)

    const regFile = join(dir, 'regular.txt')
    writeFileSync(regFile, 'hello')

    const deps = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      readDenyRoots: [],
      sessionCwd: dir,
      policy: { allowWrite: false, allowShell: false, allowRunners: false, configPath: join(th.home, '.config', 'mutualist', 'config.json') },
      newId: () => 'deps-fs-id',
      signal: new AbortController().signal,
    })

    // M18: statFile on dangling symlink resolves with lstat metadata (isLink: true) and no realPath
    const st = await deps.statFile!(dangling, { resolve: true })
    assert.equal(st.isLink, true)
    assert.equal('realPath' in st, false)
    assert.equal(typeof st.mtimeMs, 'number')

    // M19: ENOENT returns false; non-ENOENT (ENOTDIR via regularFile/child) rejects on fileExists and returns false on endpointsFileExists
    assert.equal(await deps.fileExists!(join(dir, 'nope')), false)
    assert.equal(await deps.fileExists!(regFile), true)
    await assert.rejects(
      () => deps.fileExists!(join(regFile, 'child')),
      (err: NodeJS.ErrnoException) => err.code === 'ENOTDIR',
    )
    assert.equal(await deps.endpointsFileExists!(join(regFile, 'child')), false)
  } finally {
    th.cleanup()
  }
})

test('MUT-12 AC2: portable read_file, grep, and glob deny/skip endpoints.json, .bak, and api_key_file inside cwd while host loads normally', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    const projDir = join(th.root, 'proj-secrets')
    mkdirSync(projDir, { recursive: true })

    const primaryKeyFile = join(projDir, 'primary.key')
    const secondaryKeyFile = join(projDir, 'secondary.key')
    const endpointsPath = join(projDir, 'endpoints.json')
    const endpointsBakPath = `${endpointsPath}.bak`
    const safeFile = join(projDir, 'safe.txt')

    const secondarySecret = 'mut12-secondary-secret-z9y8'
    const backupSecret = 'mut12-backup-secret-k7m3'
    writeFileSync(primaryKeyFile, STUB_KEY + '\n', { mode: 0o600 })
    writeFileSync(secondaryKeyFile, secondarySecret + '\n', { mode: 0o600 })
    writeFileSync(
      endpointsPath,
      JSON.stringify({
        endpoints: [
          { name: 'primary', base_url: stub.baseUrl, model: 'm', api_key_file: primaryKeyFile },
          { name: 'secondary', base_url: stub.baseUrl, model: 'm2', api_key_file: secondaryKeyFile },
        ],
      }),
      { mode: 0o600 },
    )
    writeFileSync(
      endpointsBakPath,
      JSON.stringify({
        endpoints: [{ name: 'old', base_url: stub.baseUrl, model: 'm', api_key: backupSecret }],
      }),
      { mode: 0o600 },
    )
    writeFileSync(safeFile, 'public-hello-world\n')

    stub.replies.push(
      toolCallReply([
        ['read_file', { path: 'endpoints.json' }],
        ['read_file', { path: 'endpoints.json.bak' }],
        ['read_file', { path: 'primary.key' }],
        ['read_file', { path: 'secondary.key' }],
        ['read_file', { path: 'safe.txt' }],
        ['grep', { pattern: 'mut06-stub' }],
        ['grep', { pattern: 'mut12-secondary' }],
        ['grep', { pattern: 'mut12-backup' }],
        ['grep', { pattern: 'api_key_file' }],
        ['grep', { pattern: 'public-hello' }],
        ['grep', { pattern: '.', path: 'endpoints.json' }],
        ['grep', { pattern: '.', path: 'endpoints.json.bak' }],
        ['grep', { pattern: '.', path: 'primary.key' }],
        ['grep', { pattern: '.', path: 'secondary.key' }],
        ['glob', { pattern: '**/*' }],
      ]),
      msgReply({ content: 'audit done' }),
    )

    const res = await runCli(['run'], {
      home: th.home,
      cwd: projDir,
      env: { MUTUALIST_ENDPOINTS_FILE: endpointsPath },
      stdin: JSON.stringify({ prompt: 'inspect workspace', mode: 'read_only' }),
    })
    assert.equal(res.exitCode, 0, res.stderr + res.stdout)
    assert.equal(stub.chatRequests.length, 2)
    // Node host still loaded endpoints.json and primary.key normally
    assert.equal(stub.chatRequests[0]!.headers.authorization, 'Bearer ' + STUB_KEY)
    assert.equal((JSON.parse(res.stdout) as { result: string }).result, 'audit done')

    const req2 = stub.chatRequests[1]!.bodyJson as {
      messages: Array<{ role: string; tool_call_id?: string; content: string }>
    }
    const toolMsgs = new Map(
      req2.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id!, m.content]),
    )
    // read_file denied for endpoints.json, .bak, primary.key, secondary.key
    for (const id of ['call1', 'call2', 'call3', 'call4']) {
      assert.ok(toolMsgs.get(id)?.includes('refusing to read inside a protected folder'), `${id}: ${toolMsgs.get(id)}`)
    }
    // read_file still works on non-secret file inside cwd
    assert.ok(toolMsgs.get('call5')?.includes('public-hello-world'))
    // directory grep returns No matches for secret substrings and endpoints.json contents (no match oracle)
    for (const id of ['call6', 'call7', 'call8', 'call9']) {
      assert.equal(toolMsgs.get(id), 'No matches', `${id}: ${toolMsgs.get(id)}`)
    }
    // directory grep still finds non-secret file
    assert.equal(toolMsgs.get('call10'), safeFile)
    // direct-path grep denied on secret files
    for (const id of ['call11', 'call12', 'call13', 'call14']) {
      assert.ok(toolMsgs.get(id)?.includes('refusing to read inside a protected folder'), `${id}: ${toolMsgs.get(id)}`)
    }
    // glob skips endpoints.json, .bak, primary.key, secondary.key and returns only safe.txt
    assert.equal(toolMsgs.get('call15'), safeFile)

    // No secret leaked in requests, stdout, stderr, or dataDir
    const req2Text = JSON.stringify(req2)
    const dataDir = join(th.home, '.local', 'share', 'mutualist')
    for (const secret of [STUB_KEY, secondarySecret, backupSecret]) {
      assert.ok(!req2Text.includes(secret))
      assert.ok(!res.stdout.includes(secret))
      assert.ok(!res.stderr.includes(secret))
      if (existsSync(dataDir)) assert.deepEqual(filesHoldingSecret(dataDir, secret), [])
    }

    // Symlinked endpoints_file targeting inside cwd: both real target and ${realPath}.bak are denied/skipped
    const symProj = join(th.root, 'proj-symlink')
    const linkDir = join(th.root, 'link-holder')
    mkdirSync(symProj, { recursive: true })
    mkdirSync(linkDir, { recursive: true })
    const realEp = join(symProj, 'real-endpoints.json')
    const realEpBak = `${realEp}.bak`
    const symEpLink = join(linkDir, 'endpoints-link.json')
    const symSafe = join(symProj, 'visible.txt')
    const symBakSecret = 'mut12-symlink-bak-secret-42'
    writeFileSync(
      realEp,
      JSON.stringify({ endpoints: [{ name: 'sym', base_url: stub.baseUrl, model: 'm', api_key: STUB_KEY }] }),
      { mode: 0o600 },
    )
    writeFileSync(
      realEpBak,
      JSON.stringify({ endpoints: [{ name: 'sym-old', base_url: stub.baseUrl, model: 'm', api_key: symBakSecret }] }),
      { mode: 0o600 },
    )
    symlinkSync(realEp, symEpLink)
    writeFileSync(symSafe, 'visible-content\n')

    stub.chatRequests.length = 0
    stub.replies.push(
      toolCallReply([
        ['read_file', { path: 'real-endpoints.json' }],
        ['read_file', { path: 'real-endpoints.json.bak' }],
        ['grep', { pattern: 'mut12-symlink-bak' }],
        ['glob', { pattern: '**/*' }],
      ]),
      msgReply({ content: 'symlink audit done' }),
    )
    const symRes = await runCli(['run'], {
      home: th.home,
      cwd: symProj,
      env: { MUTUALIST_ENDPOINTS_FILE: symEpLink },
      stdin: JSON.stringify({ prompt: 'inspect symlinked', mode: 'read_only' }),
    })
    assert.equal(symRes.exitCode, 0, symRes.stderr + symRes.stdout)
    assert.equal(stub.chatRequests[0]!.headers.authorization, 'Bearer ' + STUB_KEY)
    const symReq2 = stub.chatRequests[1]!.bodyJson as {
      messages: Array<{ role: string; tool_call_id?: string; content: string }>
    }
    const symMsgs = new Map(
      symReq2.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id!, m.content]),
    )
    assert.ok(symMsgs.get('call1')?.includes('refusing to read inside a protected folder'))
    assert.ok(symMsgs.get('call2')?.includes('refusing to read inside a protected folder'))
    assert.equal(symMsgs.get('call3'), 'No matches')
    assert.equal(symMsgs.get('call4'), symSafe)
    assert.ok(!JSON.stringify(symReq2).includes(symBakSecret))
  } finally {
    th.cleanup()
    await stub.close()
  }
})
