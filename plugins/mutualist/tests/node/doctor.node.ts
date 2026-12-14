import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { MUTUALIST_VERSION } from '../../core/version'
import { probeSandbox } from '../../hosts/node/sandbox'
import { msgReply, runCli, startStub, STUB_KEY, tempHome } from './helpers'

test('AC7 + D22: mutualist doctor reports policy, endpoints, permission sample, portable tools, probe, and skips creating dataDir', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    stub.modelsBody = { data: [{ id: 'ma', context_length: 16384 }] }
    const cfgDir = join(th.home, '.config', 'mutualist')
    const keysDir = join(cfgDir, 'keys')
    const projDir = join(th.root, 'proj')
    mkdirSync(keysDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })

    const keyFile = join(keysDir, 'b.key')
    writeFileSync(keyFile, STUB_KEY + '\n', { mode: 0o600 })
    const cfgPath = join(cfgDir, 'config.json')
    writeFileSync(
      cfgPath,
      JSON.stringify({
        allow_write: true,
        write_root: projDir,
        allow_shell: false,
        allow_runners: true,
      }),
    )
    const epPath = join(cfgDir, 'endpoints.json')
    writeFileSync(
      epPath,
      JSON.stringify({
        endpoints: [
          { name: 'a', base_url: stub.baseUrl, model: 'ma', default: true },
          { name: 'b', base_url: stub.baseUrl, model: 'mb', priority: 2, api_key_file: keyFile },
        ],
      }),
    )

    const res = await runCli(['doctor'], {
      home: th.home,
      env: { CODEX_THREAD_ID: 't-doc' },
    })
    assert.equal(res.exitCode, 0, res.stderr)
    assert.equal(res.stdout.includes(STUB_KEY) || res.stderr.includes(STUB_KEY), false)

    // doctor must not create dataDir when none exists
    const expectedDataDir = join(th.home, '.codex', 'junk-drawer', 'mutualist')
    assert.equal(existsSync(expectedDataDir), false)

    const report = JSON.parse(res.stdout) as {
      version: string
      endpoints_file: { source: string; path: string }
      endpoints: Array<{
        name: string
        order: number
        is_default: boolean
        key_configured: boolean
        model_listed: boolean | null
        reachable: boolean
        models_count?: number
        probe_ok?: boolean
      }>
      available_tools: string[]
      missing_required_tools: { read_only: string[]; write: string[] }
      missing_optional_tools: string[]
      permission_sample: Record<string, { decision: string; reason?: string }>
      policy: {
        config_file: string
        allow_write: boolean
        write_root: string | null
        allow_shell: boolean
        allow_runners: boolean
        sandbox_backend: 'bwrap' | 'seatbelt' | 'none'
        sandbox_available: boolean
        sandbox_reason: string | null
        shell_sandboxed: boolean
        runners_sandboxed: boolean
        host: string
        data_dir: string
      }
    }

    assert.equal(report.version, MUTUALIST_VERSION)
    assert.deepEqual(report.endpoints_file, { source: 'shared', path: epPath })
    assert.equal(report.endpoints.length, 2)
    assert.equal(report.endpoints[0]!.name, 'a')
    assert.equal(report.endpoints[0]!.order, 1)
    assert.equal(report.endpoints[0]!.is_default, true)
    assert.equal(report.endpoints[0]!.key_configured, false)
    assert.equal(report.endpoints[0]!.reachable, true)
    assert.equal(report.endpoints[0]!.model_listed, true)

    assert.equal(report.endpoints[1]!.name, 'b')
    assert.equal(report.endpoints[1]!.order, 2)
    assert.equal(report.endpoints[1]!.is_default, false)
    assert.equal(report.endpoints[1]!.key_configured, true)
    assert.equal(report.endpoints[1]!.model_listed, false)

    assert.deepEqual(report.missing_required_tools, { read_only: [], write: [] })
    assert.deepEqual(report.missing_optional_tools, [])
    assert.ok(report.available_tools.includes('write_file'))
    assert.ok(!report.available_tools.includes('shell'))

    assert.deepEqual(report.permission_sample, {
      Read: { decision: 'allow' },
      Edit: { decision: 'allow' },
      Bash: { decision: 'deny', reason: 'allow_shell' },
    })

    const liveProbe = probeSandbox()
    assert.deepEqual(report.policy, {
      config_file: cfgPath,
      allow_write: true,
      write_root: projDir,
      allow_shell: false,
      allow_runners: true,
      sandbox_backend: liveProbe.backend,
      sandbox_available: liveProbe.available,
      sandbox_reason: liveProbe.reason ?? null,
      shell_sandboxed: liveProbe.available,
      runners_sandboxed: liveProbe.available,
      host: 'codex',
      data_dir: expectedDataDir,
    })

    // --probe-model & --endpoint filter sends 1 completion probe to selected endpoint
    stub.chatRequests.length = 0
    stub.replies.push(msgReply({ content: 'ok' }))
    const probed = await runCli(['doctor', '--probe-model', '--endpoint', 'a'], { home: th.home })
    assert.equal(probed.exitCode, 0)
    assert.equal(stub.chatRequests.length, 1)
    const probedReport = JSON.parse(probed.stdout) as { endpoints: Array<{ name: string; probe_ok?: boolean }> }
    assert.equal(probedReport.endpoints.length, 1)
    assert.equal(probedReport.endpoints[0]!.name, 'a')
    assert.equal(probedReport.endpoints[0]!.probe_ok, true)

    // With allow_write: false and allow_shell: true -> Edit denied (allow_write), Bash allowed, shell in available_tools
    writeFileSync(cfgPath, JSON.stringify({ allow_write: false, allow_shell: true }))
    const swapped = await runCli(['doctor'], { home: th.home })
    assert.equal(swapped.exitCode, 0)
    const swappedReport = JSON.parse(swapped.stdout) as typeof report
    assert.deepEqual(swappedReport.permission_sample, {
      Read: { decision: 'allow' },
      Edit: { decision: 'deny', reason: 'allow_write' },
      Bash: { decision: 'allow' },
    })
    assert.ok(swappedReport.available_tools.includes('shell'))
  } finally {
    th.cleanup()
    await stub.close()
  }
})
