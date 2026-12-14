import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { byPerson, main } from '../../hosts/node/cli'
import { makeNodeDeps } from '../../hosts/node/deps'
import type { CliIo } from '../../hosts/node/session'
import { runCli, STUB_KEY, tempHome } from './helpers'

test('AC5 + D12: source add and source key write 0600 key under 0700 keys/, redact output, and rotate cleanly', async () => {
  const th = tempHome()
  try {
    const addRes = await runCli(
      ['source', 'add', 'lab', '--base-url', 'http://localhost:1/v1', '--model', 'm'],
      { home: th.home },
    )
    assert.equal(addRes.exitCode, 0, addRes.stdout + addRes.stderr)

    const cfgDir = join(th.home, '.config', 'mutualist')
    const epPath = join(cfgDir, 'endpoints.json')
    const keyPath = join(cfgDir, 'keys', 'lab.key')

    const keyRes = await runCli(['source', 'key', 'lab'], {
      home: th.home,
      stdin: `  ${STUB_KEY}\n`,
    })
    assert.equal(keyRes.exitCode, 0, keyRes.stdout + keyRes.stderr)
    assert.ok(keyRes.stdout.includes(`Saved ${keyPath} for lab; ${epPath} now uses it.`))
    assert.ok(!keyRes.stdout.includes(STUB_KEY) && !keyRes.stderr.includes(STUB_KEY))

    assert.equal(statSync(cfgDir).mode & 0o777, 0o700)
    assert.equal(statSync(join(cfgDir, 'keys')).mode & 0o777, 0o700)
    assert.equal(statSync(keyPath).mode & 0o777, 0o600)
    assert.equal(statSync(epPath).mode & 0o777, 0o600)
    assert.equal(statSync(epPath + '.bak').mode & 0o777, 0o600)
    assert.equal(readFileSync(keyPath, 'utf8'), STUB_KEY + '\n')

    const epText = readFileSync(epPath, 'utf8')
    assert.equal(epText.includes(STUB_KEY), false)
    const doc = JSON.parse(epText) as { endpoints: Array<{ name: string; api_key_file?: string; api_key?: string }> }
    assert.equal(doc.endpoints[0]!.api_key_file, keyPath)
    assert.equal('api_key' in doc.endpoints[0]!, false)

    // Key rotation overwrites lab.key without failing on existing file
    const rotatedKey = 'mut06-rotated-key-z9y8'
    const rotRes = await runCli(['source', 'key', 'lab'], {
      home: th.home,
      stdin: rotatedKey,
    })
    assert.equal(rotRes.exitCode, 0, rotRes.stderr)
    assert.equal(statSync(keyPath).mode & 0o777, 0o600)
    assert.equal(readFileSync(keyPath, 'utf8'), rotatedKey + '\n')
    assert.equal(rotRes.stdout.includes(rotatedKey) || rotRes.stderr.includes(rotatedKey), false)
    assert.equal(readFileSync(epPath, 'utf8').includes(rotatedKey), false)
  } finally {
    th.cleanup()
  }
})

test('AC5: argv key arguments and invalid key inputs are refused without modifying files', async () => {
  const th = tempHome()
  try {
    await runCli(['source', 'add', 'lab', '--base-url', 'http://localhost:1/v1', '--model', 'm'], { home: th.home })
    const cfgDir = join(th.home, '.config', 'mutualist')
    const epPath = join(cfgDir, 'endpoints.json')
    const epBefore = readFileSync(epPath, 'utf8')
    const secretArg = 'argv-secret-must-not-echo-99'

    const rKeyArgv = await runCli(['source', 'key', 'lab', secretArg], { home: th.home })
    assert.equal(rKeyArgv.exitCode, 1)
    assert.ok(rKeyArgv.stderr.includes('takes only a name; the key is read from the terminal or stdin'))
    assert.equal(rKeyArgv.stdout.includes(secretArg) || rKeyArgv.stderr.includes(secretArg), false)

    const rAddArgv = await runCli(
      ['source', 'add', 'x', '--base-url', 'http://localhost:1/v1', '--model', 'm', '--api-key', secretArg],
      { home: th.home },
    )
    assert.equal(rAddArgv.exitCode, 1)
    assert.equal(rAddArgv.stdout.includes(secretArg) || rAddArgv.stderr.includes(secretArg), false)

    const rEditArgv = await runCli(['source', 'edit', 'lab', `--key=${secretArg}`], { home: th.home })
    assert.equal(rEditArgv.exitCode, 1)
    assert.equal(rEditArgv.stdout.includes(secretArg) || rEditArgv.stderr.includes(secretArg), false)

    assert.equal(readFileSync(epPath, 'utf8'), epBefore)
    assert.equal(existsSync(join(cfgDir, 'keys', 'lab.key')), false)

    // Missing/invalid name -> exit 2 usage error
    for (const bad of [['source', 'key'], ['source', 'key', '../x'], ['source', 'key', '.'], ['source', 'key', '..']]) {
      const r = await runCli(bad, { home: th.home })
      assert.equal(r.exitCode, 2, `${JSON.stringify(bad)}: ${r.stderr}`)
      assert.ok(r.stderr.includes('mutualist: usage: mutualist source key <name>'))
    }

    // Missing entry -> exit 1, no key file created
    const rMissing = await runCli(['source', 'key', 'nope'], { home: th.home, stdin: STUB_KEY })
    assert.equal(rMissing.exitCode, 1)
    assert.equal(existsSync(join(cfgDir, 'keys', 'nope.key')), false)

    // Non-builtin runner entry -> exit 1, no key file created
    await runCli(['source', 'add', 'oc', '--runner', 'opencode', '--model', 'm'], { home: th.home })
    const rRunner = await runCli(['source', 'key', 'oc'], { home: th.home, stdin: STUB_KEY })
    assert.equal(rRunner.exitCode, 1)
    assert.ok(rRunner.stderr.includes('api_key_file is only for runner builtin'))
    assert.equal(existsSync(join(cfgDir, 'keys', 'oc.key')), false)

    // Empty, oversized (> 4096), non-ASCII, or multi-line key content -> exit 1, no key file created; exact 4096 succeeds
    for (const badKey of ['', '   \n', 'line1\nline2', 'has space', 'a'.repeat(4097), 'secret-\u00e9']) {
      const rBad = await runCli(['source', 'key', 'lab'], { home: th.home, stdin: badKey })
      assert.equal(rBad.exitCode, 1)
      assert.equal(existsSync(join(cfgDir, 'keys', 'lab.key')), false)
    }
    const rMax = await runCli(['source', 'key', 'lab'], { home: th.home, stdin: 'k'.repeat(4096) })
    assert.equal(rMax.exitCode, 0, rMax.stderr)
    assert.equal(readFileSync(join(cfgDir, 'keys', 'lab.key'), 'utf8'), 'k'.repeat(4096) + '\n')

    // M21: Configure endpoint ("default" in config.json) is refused by source key default
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ base_url: 'http://localhost:1/v1', model: 'm-cfg' }))
    const rDefault = await runCli(['source', 'key', 'default'], { home: th.home, stdin: STUB_KEY })
    assert.equal(rDefault.exitCode, 1)
    assert.ok(rDefault.stderr.includes('mutualist: default is the config.json endpoint; change it in config.json'), rDefault.stderr)
    assert.equal(existsSync(join(cfgDir, 'keys', 'default.key')), false)
  } finally {
    th.cleanup()
  }
})

test('D14: byPerson is false when any host agent signal is set; write subcommands and source key refuse with T15', async () => {
  assert.equal(byPerson({}), true)
  for (const k of [
    'CLAUDECODE',
    'CODEX_THREAD_ID',
    'ANTIGRAVITY_AGENT',
    'ANTIGRAVITY_CONVERSATION_ID',
    'OPENCODE',
    'OPENCODE_PID',
    'KIMI_PLUGIN_ROOT',
  ]) {
    assert.equal(byPerson({ [k]: '1' }), false)
  }

  const th = tempHome()
  try {
    await runCli(['source', 'add', 'lab', '--base-url', 'http://localhost:1/v1', '--model', 'm'], { home: th.home })
    const cfgDir = join(th.home, '.config', 'mutualist')
    const epPath = join(cfgDir, 'endpoints.json')
    const epBefore = readFileSync(epPath, 'utf8')

    for (const cmd of [
      ['source', 'add', 'y', '--base-url', 'http://localhost:2/v1', '--model', 'm2'],
      ['source', 'edit', 'lab', '--model', 'm2'],
      ['source', 'remove', 'lab'],
      ['source', 'default', 'lab'],
      ['source', 'priority', 'lab', '1'],
      ['source', 'key', 'lab'],
    ]) {
      const r = await runCli(cmd, { home: th.home, env: { CODEX_THREAD_ID: 't' }, stdin: STUB_KEY })
      assert.equal(r.exitCode, 1, `${JSON.stringify(cmd)}`)
      const combined = r.stdout + r.stderr
      assert.ok(combined.includes('mutualist source changes sources only when you type it; nothing was changed.'), combined)
    }
    assert.equal(readFileSync(epPath, 'utf8'), epBefore)
    assert.equal(existsSync(join(cfgDir, 'keys', 'lab.key')), false)

    // list and test still run inside an agent
    const listRes = await runCli(['source', 'list'], { home: th.home, env: { CODEX_THREAD_ID: 't' } })
    assert.equal(listRes.exitCode, 0)
    assert.ok(listRes.stdout.includes('lab'))

    // SA-2: prototype subcommands under agent env (byPerson: false) are rejected without altering priority
    await runCli(['source', 'priority', 'lab', '5'], { home: th.home })
    const epWithPrio = readFileSync(epPath, 'utf8')
    for (const protoSub of ['constructor', 'toString', '__proto__']) {
      const rProto = await runCli(['source', protoSub, 'lab'], { home: th.home, env: { CODEX_THREAD_ID: 't' } })
      assert.equal(rProto.exitCode, 2, `${protoSub}: ${rProto.stdout}`)
      assert.ok(rProto.stdout.includes('unknown subcommand'), rProto.stdout)
      assert.equal(readFileSync(epPath, 'utf8'), epWithPrio)
    }
  } finally {
    th.cleanup()
  }
})

test('D31 + TTY + D16: refuses pre-existing unused key file, handles TTY prompt & Ctrl+C, and sums pinned conversations across Node data dirs', async () => {
  const th = tempHome()
  try {
    await runCli(['source', 'add', 'lab', '--base-url', 'http://localhost:1/v1', '--model', 'm'], { home: th.home })
    await runCli(['source', 'add', 'fresh', '--base-url', 'http://localhost:2/v1', '--model', 'm2'], { home: th.home })

    const cfgDir = join(th.home, '.config', 'mutualist')
    const keysDir = join(cfgDir, 'keys')
    mkdirSync(keysDir, { recursive: true })
    const freshKey = join(keysDir, 'fresh.key')
    writeFileSync(freshKey, 'preexisting-secret\n', { mode: 0o600 })

    // D31: fresh does not use keys/fresh.key yet -> refuse without touching existing file or endpoints.json
    const d31 = await runCli(['source', 'key', 'fresh'], { home: th.home, stdin: 'new-secret' })
    assert.equal(d31.exitCode, 1)
    assert.ok(d31.stderr.includes(`mutualist: ${freshKey} exists and fresh does not use it; remove it first; nothing was changed`))
    assert.equal(readFileSync(freshKey, 'utf8'), 'preexisting-secret\n')

    // In-process TTY readKeyFromTty success & interrupt
    let sawPrompt = ''
    const ttyIo: CliIo = {
      env: { HOME: th.home },
      cwd: th.home,
      selfPath: '/usr/local/bin',
      isTTY: true,
      readStdin: async () => '',
      readKeyFromTty: async prompt => {
        sawPrompt = prompt
        return { key: 'tty-secret-42' }
      },
    }
    const rcOk = await main(['source', 'key', 'lab'], ttyIo)
    assert.equal(rcOk, 0)
    assert.equal(sawPrompt, 'Key for lab (not shown): ')
    const labKey = join(keysDir, 'lab.key')
    assert.equal(readFileSync(labKey, 'utf8'), 'tty-secret-42\n')

    const interruptIo: CliIo = {
      ...ttyIo,
      readKeyFromTty: async () => ({ interrupted: true }),
    }
    const rcInt = await main(['source', 'key', 'lab'], interruptIo)
    assert.equal(rcInt, 1)
    assert.equal(readFileSync(labKey, 'utf8'), 'tty-secret-42\n')

    // D16: count pinned conversations across Codex and fallback Node data dirs (ignores unrelated endpoint names)
    const codexConvs = join(th.home, '.codex', 'junk-drawer', 'mutualist', 'conversations')
    const localConvs = join(th.home, '.local', 'share', 'mutualist', 'conversations')
    const claudeConvs = join(th.home, '.claude', 'junk-drawer', 'mutualist', 'conversations')
    mkdirSync(codexConvs, { recursive: true })
    mkdirSync(localConvs, { recursive: true })
    mkdirSync(claudeConvs, { recursive: true })
    writeFileSync(join(codexConvs, 'c1.json'), JSON.stringify({ endpoint: 'lab' }))
    writeFileSync(join(localConvs, 'c2.json'), JSON.stringify({ endpoint: 'lab' }))
    writeFileSync(join(claudeConvs, 'c3.json'), JSON.stringify({ endpoint: 'other' }))

    const rem = await runCli(['source', 'remove', 'lab'], { home: th.home })
    assert.equal(rem.exitCode, 0, rem.stdout + rem.stderr)
    assert.ok(rem.stdout.includes('Warning: 2 saved conversation(s) are pinned to lab;'), rem.stdout)

    // M20: non-ENOENT error checking a Node data dir returns undefined -> T9 unknown pinned count warning
    const thT9 = tempHome()
    try {
      await runCli(['source', 'add', 'labt9', '--base-url', 'http://localhost:4/v1', '--model', 'm4'], { home: thT9.home })
      const cxParent = join(thT9.home, '.codex')
      mkdirSync(cxParent, { recursive: true })
      // Regular file at .codex/junk-drawer causes stat(.codex/junk-drawer/mutualist) to fail with ENOTDIR (!== ENOENT)
      writeFileSync(join(cxParent, 'junk-drawer'), 'blocker')
      const remT9 = await runCli(['source', 'remove', 'labt9'], { home: thT9.home })
      assert.equal(remT9.exitCode, 0, remT9.stdout + remT9.stderr)
      assert.ok(remT9.stdout.includes('Warning: saved conversations could not be counted;'), remT9.stdout)
    } finally {
      thT9.cleanup()
    }

    // Bad source subcommand exits 2 (usage: true); empty source list exits 0
    const badSrc = await runCli(['source', 'nope'], { home: th.home })
    assert.equal(badSrc.exitCode, 2)
    assert.ok(badSrc.stdout.includes('mutualist source list'))

    // Step 7 rollback: if editSource fails (readonly configDir prevents writing endpoints.json), new key file is removed
    if (process.getuid?.() !== 0) {
      await runCli(['source', 'add', 'rb', '--base-url', 'http://localhost:3/v1', '--model', 'm3'], { home: th.home })
      const rbKey = join(keysDir, 'rb.key')
      chmodSync(cfgDir, 0o500)
      try {
        const rbRes = await runCli(['source', 'key', 'rb'], { home: th.home, stdin: 'rb-secret-77' })
        assert.equal(rbRes.exitCode, 1)
        assert.equal(rbRes.stdout.includes('rb-secret-77') || rbRes.stderr.includes('rb-secret-77'), false)
        assert.equal(existsSync(rbKey), false, 'failed editSource should remove newly moved key file')
      } finally {
        chmodSync(cfgDir, 0o700)
      }
    }
  } finally {
    th.cleanup()
  }
})

test('SA-3: symlinked endpoints.json targeting outside configDir and external endpoints_file enforce 0600 on target and .bak', async () => {
  const th = tempHome()
  try {
    const cfgDir = join(th.home, '.config', 'mutualist')
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
    const outsideDir = join(th.root, 'outside-store')
    mkdirSync(outsideDir, { recursive: true, mode: 0o755 })

    // 1. Symlinked <configDir>/endpoints.json -> outside target
    const realTarget = join(outsideDir, 'real-endpoints.json')
    writeFileSync(
      realTarget,
      JSON.stringify({ endpoints: [{ name: 'lab', base_url: 'http://localhost:1/v1', model: 'm', api_key: STUB_KEY }] }, null, 2) + '\n',
      { mode: 0o600 },
    )
    const linkPath = join(cfgDir, 'endpoints.json')
    symlinkSync(realTarget, linkPath)

    const symRes = await runCli(['source', 'priority', 'lab', '3'], { home: th.home })
    assert.equal(symRes.exitCode, 0, symRes.stdout + symRes.stderr)
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, 'symlink itself must remain a symlink')
    assert.equal(statSync(realTarget).mode & 0o777, 0o600, 'symlink target must keep 0600 mode')
    assert.equal(statSync(linkPath + '.bak').mode & 0o777, 0o600, 'symlink .bak must have 0600 mode')

    // 2. External endpoints_file outside configDir (starts at 0644 + pre-existing 0644 .bak)
    const extEp = join(outsideDir, 'ext-endpoints.json')
    writeFileSync(
      extEp,
      JSON.stringify({ endpoints: [{ name: 'ext', base_url: 'http://localhost:2/v1', model: 'm2', api_key: STUB_KEY }] }, null, 2) + '\n',
      { mode: 0o644 },
    )
    chmodSync(extEp, 0o644)
    writeFileSync(extEp + '.bak', '{}', { mode: 0o644 })
    chmodSync(extEp + '.bak', 0o644)

    const extRes = await runCli(['source', 'priority', 'ext', '4'], {
      home: th.home,
      env: { MUTUALIST_ENDPOINTS_FILE: extEp },
    })
    assert.equal(extRes.exitCode, 0, extRes.stdout + extRes.stderr)
    assert.equal(statSync(extEp).mode & 0o777, 0o600, 'external endpoints_file must have 0600 mode')
    assert.equal(statSync(extEp + '.bak').mode & 0o777, 0o600, 'external .bak must have 0600 mode')

    // 3. Direct makeNodeDeps.writeFile with explicit { mode: 0o600 } tightens a pre-existing 0644 file outside dataDir/configDir
    const existingOutside = join(outsideDir, 'preexisting.txt')
    writeFileSync(existingOutside, 'old', { mode: 0o644 })
    chmodSync(existingOutside, 0o644)
    const deps = makeNodeDeps({
      dataDir: join(th.home, '.local', 'share', 'mutualist'),
      configDir: cfgDir,
      readDenyRoots: [],
      sessionCwd: th.home,
      policy: { allowWrite: false, allowShell: false, allowRunners: false, configPath: join(cfgDir, 'config.json') },
      newId: () => 'id1',
      signal: new AbortController().signal,
    })
    await deps.writeFile(existingOutside, 'secret', { mode: 0o600 })
    assert.equal(statSync(existingOutside).mode & 0o777, 0o600, 'overwriting existing file with private mode must chmod to 0600')
  } finally {
    th.cleanup()
  }
})
