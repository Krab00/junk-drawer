// MUT-14 on the Node host: R222 (verify without allow_shell is still refused), report_path through the CLI, and the
// documentation checks (AC12, AC23): every text that lists the statuses also lists verify_failed.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { buildToolDescription } from '../../core/endpoints'
import { msgReply, PLUGIN_ROOT, runCli, startStub, STUB_KEY, tempHome, toolCallReply } from './helpers'

function setup(th: ReturnType<typeof tempHome>, baseUrl: string, config: Record<string, unknown>) {
  const cfgDir = join(th.home, '.config', 'mutualist')
  const proj = join(th.root, 'proj')
  mkdirSync(cfgDir, { recursive: true })
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(cfgDir, 'endpoints.json'), JSON.stringify({ endpoints: [{ name: 'lab', base_url: baseUrl, model: 'm', api_key: STUB_KEY }] }))
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ allow_write: true, write_root: proj, ...config }))
  return { proj }
}

test('R222 (AC10): verify is refused without allow_shell, whatever verify_retries says, before any model request', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    const { proj } = setup(th, stub.baseUrl, {})
    const res = await runCli(['run'], {
      home: th.home,
      cwd: proj,
      stdin: JSON.stringify({ prompt: 'p', mode: 'write', verify: 'true', verify_retries: 3 }),
    })
    assert.equal(res.exitCode, 1)
    assert.equal((JSON.parse(res.stdout) as { config_key: string }).config_key, 'allow_shell')
    assert.equal(stub.chatRequests.length, 0)
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC13 + AC14 + AC15 + AC21 (Node): report_path is written by the plugin inside write_root; outside it is refused before any request', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    const { proj } = setup(th, stub.baseUrl, {})
    writeFileSync(join(proj, 'report.md'), 'OLD')
    stub.replies.push(
      toolCallReply([['write_file', { path: join(proj, 'made.txt'), content: 'made by the worker\n' }]]),
      msgReply({ content: 'worker is done' }),
    )
    const ok = await runCli(['run'], { home: th.home, cwd: proj, stdin: JSON.stringify({ prompt: 'p', mode: 'write', report_path: 'report.md' }) })
    assert.equal(ok.exitCode, 0, ok.stderr + ok.stdout)
    const out = JSON.parse(ok.stdout) as { status: string; report_path: string; report_written: boolean; files_changed: { path: string }[] }
    assert.equal(out.status, 'done')
    assert.equal(out.report_written, true)
    assert.equal(readFileSync(out.report_path, 'utf8').startsWith('# mutualist report\n'), true)
    assert.equal(out.report_path.endsWith(join('proj', 'report.md')), true)
    const md = readFileSync(out.report_path, 'utf8')
    assert.ok(md.includes('worker is done'))
    assert.ok(md.includes('+made by the worker'))
    assert.ok(!md.includes('OLD'))
    assert.deepEqual(out.files_changed.map(c => c.path.split('/').pop()), ['made.txt'])

    // read_only mode accepts report_path too
    stub.replies.push(msgReply({ content: 'read only answer' }))
    const ro = await runCli(['run'], { home: th.home, cwd: proj, stdin: JSON.stringify({ prompt: 'p', mode: 'read_only', report_path: 'ro.md' }) })
    assert.equal(ro.exitCode, 0, ro.stderr + ro.stdout)
    assert.ok(readFileSync(join(proj, 'ro.md'), 'utf8').includes('read only answer'))

    // outside write_root: validation, no model request, no file
    const before = stub.chatRequests.length
    const outside = join(th.root, 'outside-report.md')
    const bad = await runCli(['run'], { home: th.home, cwd: proj, stdin: JSON.stringify({ prompt: 'p', mode: 'write', report_path: outside }) })
    assert.equal(bad.exitCode, 1)
    assert.equal((JSON.parse(bad.stdout) as { kind: string }).kind, 'validation')
    assert.equal(stub.chatRequests.length, before)
    assert.equal(existsSync(outside), false)
  } finally {
    th.cleanup()
    await stub.close()
  }
})

const PLUGINS_ROOT = join(PLUGIN_ROOT, '..')

function textFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) textFiles(full, out)
    else if (/\.(md|ts|mjs|json|sh)$/.test(name) && !/\.(test|node)\.ts$/.test(name) && !full.includes('/tests/')) out.push(full)
  }
  return out
}

test('AC12: every text under plugins/ that lists the statuses done, needs_input and incomplete also lists verify_failed', () => {
  const offenders: string[] = []
  let listing = 0
  for (const file of textFiles(PLUGINS_ROOT)) {
    const text = readFileSync(file, 'utf8')
    if (/needs_input/.test(text) && /incomplete/.test(text) && /\bdone\b/.test(text)) {
      listing++
      if (!text.includes('verify_failed')) offenders.push(relative(PLUGINS_ROOT, file))
    }
  }
  assert.deepEqual(offenders, [])
  assert.ok(listing >= 4, 'the sweep must find the README, SKILL.md, endpoints.ts and loop.ts')
})

test('AC12 + AC23: the tool description, the README and SKILL.md describe verify_retries, verify_attempts, verify_failed, report_path and report_written', () => {
  const description = buildToolDescription({ baseUrl: 'https://api.example.invalid/v1', apiKey: 'k', model: 'm' }, { endpoints: [] }, true)
  const readme = readFileSync(join(PLUGIN_ROOT, 'README.md'), 'utf8')
  const skill = readFileSync(join(PLUGIN_ROOT, 'skills', 'mutualist', 'SKILL.md'), 'utf8')
  for (const [name, text] of [['tool description', description], ['README', readme], ['SKILL.md', skill]] as const) {
    for (const word of ['verify_retries', 'verify_attempts', 'verify_failed', 'report_path', 'report_written']) {
      assert.ok(text.includes(word), `${name} must mention ${word}`)
    }
  }
  // the README table row and the report content sentence
  assert.ok(/\| `verify_retries` \| no \|/.test(readme))
  assert.ok(/\| `report_path` \| no \|/.test(readme))
  assert.ok(readme.includes("runs the command after the model's final answer, and again after each repair round, in a fresh non-interactive `bash`"))
  assert.ok(!readme.includes('runs the command once'))
  assert.ok(readme.includes('no diff (changed by Bash)'))
  assert.ok(readme.includes('The diff section is cut at 200 KB and the report says so.'))
  assert.ok(skill.includes('a unified diff per file changed by `Edit`/`Write`'))
})
