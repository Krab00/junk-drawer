// MUT-15: real files and real links through the Node host, plus the documentation sentences.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { msgReply, PLUGIN_ROOT, runCli, startStub, STUB_KEY, tempHome } from './helpers'

function setup(home: string, baseUrl: string) {
  const cfgDir = join(home, '.config', 'mutualist')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(join(cfgDir, 'endpoints.json'), JSON.stringify({ endpoints: [{ name: 'lab', base_url: baseUrl, model: 'm', api_key: STUB_KEY }] }))
}

const wr = (p: string, t: string) => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, t)
}

test('AC4 + AC30: with real links, an instruction file, a rule or a skill that leads out of the git root is never sent; files inside the root are', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    setup(th.home, stub.baseUrl)
    const root = realpathSync(th.root)
    const proj = join(root, 'proj')
    const out = join(root, 'outside')
    mkdirSync(join(proj, '.git'), { recursive: true })
    wr(join(proj, 'AGENTS.md'), 'ROOT RULES')
    wr(join(out, 'secret.md'), 'OUTSIDE SECRET')
    symlinkSync(join(out, 'secret.md'), join(proj, 'CLAUDE.md'))
    wr(join(out, 'rule.md'), 'OUTSIDE RULE')
    mkdirSync(join(proj, '.claude', 'rules'), { recursive: true })
    symlinkSync(join(out, 'rule.md'), join(proj, '.claude', 'rules', 'linked.md'))
    wr(join(proj, '.claude', 'rules', 'inside.md'), 'INSIDE RULE')
    wr(join(proj, '.claude', 'skills', 'ok', 'SKILL.md'), 'OK SKILL')
    wr(join(out, 'evil', 'SKILL.md'), 'EVIL SKILL')
    symlinkSync(join(out, 'evil'), join(proj, '.claude', 'skills', 'evil'))
    wr(join(out, 'file', 'SKILL.md'), 'FILE SKILL')
    mkdirSync(join(proj, '.claude', 'skills', 'file'), { recursive: true })
    symlinkSync(join(out, 'file', 'SKILL.md'), join(proj, '.claude', 'skills', 'file', 'SKILL.md'))

    stub.replies.push(msgReply({ content: 'done' }))
    const res = await runCli(['run'], { home: th.home, stdin: JSON.stringify({ prompt: 'task', cwd: proj, skills: ['ok'] }) })
    assert.equal(res.exitCode, 0, res.stderr + res.stdout)
    const req = JSON.stringify(stub.chatRequests[0]!.bodyJson)
    for (const w of ['ROOT RULES', 'INSIDE RULE', 'OK SKILL']) assert.ok(req.includes(w), w)
    for (const w of ['OUTSIDE SECRET', 'OUTSIDE RULE']) assert.ok(!req.includes(w), w)
    const entries = (JSON.parse(res.stdout) as { instructions_loaded: { entries: { path: string; skipped?: string }[] } }).instructions_loaded.entries
    assert.equal(entries.find(e => e.path === 'CLAUDE.md')?.skipped, 'outside the git root')
    assert.ok(!entries.some(e => e.path === '.claude/rules/linked.md' && e.skipped === undefined)) // a linked rule is never loaded

    for (const name of ['evil', 'file']) {
      stub.chatRequests.length = 0
      const bad = await runCli(['run'], { home: th.home, stdin: JSON.stringify({ prompt: 'task', cwd: proj, skills: [name] }) })
      assert.equal(bad.exitCode, 1, bad.stdout)
      assert.match((JSON.parse(bad.stdout) as { message: string }).message, /resolves outside the git root/)
      assert.equal(stub.chatRequests.length, 0)
    }
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC4 + AC30: on the Node host ~/.claude is a read deny root, so a skill there is refused with the reason', async () => {
  const stub = await startStub()
  const th = tempHome()
  try {
    setup(th.home, stub.baseUrl)
    const proj = join(realpathSync(th.root), 'proj')
    mkdirSync(join(proj, '.git'), { recursive: true })
    wr(join(th.home, '.claude', 'skills', 'mine', 'SKILL.md'), 'HOME SKILL')
    const bad = await runCli(['run'], { home: th.home, stdin: JSON.stringify({ prompt: 'task', cwd: proj, skills: ['mine'] }) })
    assert.equal(bad.exitCode, 1)
    assert.match((JSON.parse(bad.stdout) as { message: string }).message, /\.claude\/skills\/mine\/SKILL\.md \(under a read deny root\)/)
    assert.equal(stub.chatRequests.length, 0)
  } finally {
    th.cleanup()
    await stub.close()
  }
})

test('AC30: the node host takes standing_prompt as a config key', async () => {
  const { CONFIG_KEYS } = await import('../../hosts/node/config')
  assert.ok(CONFIG_KEYS.some(k => k.name === 'standing_prompt' && k.type === 'string' && k.target === 'settings'))
})

const README = readFileSync(resolve(PLUGIN_ROOT, 'README.md'), 'utf8')
const SKILL = readFileSync(resolve(PLUGIN_ROOT, 'skills', 'mutualist', 'SKILL.md'), 'utf8')
const PLUGIN_JSON = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { userConfig: Record<string, { type: string }> }

test('AC16 + AC25 + AC35 + AC36 + AC15: README and SKILL.md describe the inputs, rule loading, standing prompt, skills and the CLI runners', () => {
  for (const [name, text] of [['README', README], ['SKILL', SKILL]] as const) {
    for (const w of ['instructions_loaded', '`instructions`', '`skills`', 'standing_prompt', '.claude/rules']) assert.ok(text.includes(w), name + ': ' + w)
  }
  const both = [
    'The default `"auto"` changes the request for existing callers in a repo that has instruction files.',
    'For the `opencode` and `pi` runners `instructions`, `skills` and `standing_prompt` have no effect and `instructions_loaded` is an empty list.',
    'On a continuation call `instructions` and `skills` are ignored with an entry in `warnings`.',
    'A rule without `paths:` is loaded at the start; a rule with `paths:` is appended to the result of the first built-in file tool call on a matching file.',
    'No new runtime dependency is added for the glob matching of `paths:`; the matcher of the `write_root` snapshot ignores is reused.',
    'Doctor shows `standing_prompt: set` or `not set` for each endpoint, never the text.',
  ]
  for (const s of both) {
    assert.ok(README.includes(s), 'README: ' + s)
    assert.ok(SKILL.includes(s), 'SKILL: ' + s)
  }
  assert.ok(README.includes('With `instructions: "off"` the request is the same as without this feature.'))
})

test('AC26: the plugin option standing_prompt exists', () => {
  assert.equal(PLUGIN_JSON.userConfig.standing_prompt?.type, 'string')
})
