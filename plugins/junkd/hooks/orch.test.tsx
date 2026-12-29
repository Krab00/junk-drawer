// junkd's orch feature: the main-loop guard (orch-lib's orchGuard and orchSpawn, pure) and its wiring in orch.tsx
// and index.tsx (the live model, the SendMessage target from the agent list or the SubagentStop record, the placed
// path, the enabled gate), the settings pane, the orch rows of `$.junkd` and the flag files. Everything beneath the
// plugin is answered from memory by `world`; nothing touches a real home. The whole junkd module loads in each test,
// so the world answers every feature's session start too; handoff stays disarmed (its defaults).
import { expect, test } from 'claude-code/testing'
import type { Engine, Mounted, Plugin } from 'claude-code/testing'
import type { Args, EngineInterface, On, ToolCallInput } from 'claude-code'
import { O, ORCH_MODEL_DEFAULTS, ORCH_MODEL_FIELDS, SCHEMA, applyOrchSettings, coerce, guardActive, orchGuard, orchSpawn, parseConcurrencyBudgets, parseStageModel, pluginBinDir, transcriptTokens, type OrchState, type OrchValues } from './orch-lib'
import { orchCatchDeny, orchToolDeny } from './orch'
import { rowsOf } from './settings'
import { declaresSecurity, hasModelFlags, hasStageFlags, isRun, isUnattended, modelArgs, nextStageModel, stageArgs, stageRows, unsupportedBackend } from './orch-stages'

// O as the module defines it, before any test or load writes to it: the auto-merge rows start off.
const O_AT_IMPORT = { ...O }
const CFG = '/fake/claude'
const FABLE = 'claude-fable-5-1'
const OPUS = 'claude-opus-5-5'
const BIN = '/p/bin/'
const RELAY_TOOLS = ['mcp__relay__WorkerStart', 'mcp__relay__WorkerSend', 'mcp__relay__WorkerStatus', 'mcp__relay__WorkerCancel', 'mcp__relay__WorkerDoctor'] as const
const DEFAULT_DELEGATE_TOOLS = RELAY_TOOLS.join(',')
const on_: OrchValues = { enabled: true, guard: 'fable', allow_fable_agents: false, implementer_ctx_k: 400, ui_review: true, monitor_pr: false, inject_rules: true, rounds: 3, claude_md: false, watchdog: true, idle_stop: true, idle_stop_minutes: 10, stall_minutes: 15, dashboard_refresh: 30, dashboard_window_h: 24, auto_merge: false, merge_method: 'merge', auto_merge_allow_pm_review: false, delegate_tools: DEFAULT_DELEGATE_TOOLS, concurrency_budgets: '', ...ORCH_MODEL_DEFAULTS }
const main = (tool: string, args: Record<string, unknown> = {}) => ({ tool, ...args })
const REPO = '/repo'
const st = (s: Partial<OrchState> = {}): OrchState => ({ model: FABLE, binDir: BIN, configDir: CFG, repo: REPO, ...s })
const SCRATCH = '/private/tmp/claude-501/-Users-u-repo/0b1c-session/scratchpad'
const PREFIX = 'Orchestrator mode (orch):'
const UNKNOWN = 'a000000000000000' // spelled as a subagent id nobody knows (16 hex after `a`: the shortest the rule reads as one)

// ------------------------------------------------------------------ orchGuard, pure

test('AC2: Edit, Grep, Glob, WebFetch and an MCP tool are each denied on a Fable main loop, the text starting with the prefix', () => {
  for (const tool of ['Edit', 'Grep', 'Glob', 'WebFetch', 'mcp__atlassian__getJiraIssue']) {
    const deny = orchGuard(main(tool), st(), on_)
    expect(deny, tool).toMatch(new RegExp(`^${PREFIX.replace(/[()]/g, '\\$&')} the main loop may not run ${tool}\\.`))
    expect(deny, tool).toMatch(/Delegate it to a subagent with the Agent tool .* then Read that path\./)
  }
  for (const tool of ['MultiEdit', 'NotebookEdit', 'WebSearch', 'LSP', 'TodoWrite']) expect(orchGuard(main(tool), st(), on_), tool).toContain(`may not run ${tool}`)
})

test('AC3: the coordination tools always pass', () => {
  for (const tool of ['ListAgents', 'TaskStop', 'AskUserQuestion', 'ToolSearch', 'Skill', 'CronList', 'CronDelete', 'EnterPlanMode', 'ExitPlanMode', 'PushNotification', 'RemoteTrigger', 'ReadNotifications']) {
    expect(orchGuard(main(tool), st(), on_), tool).toBeUndefined()
    expect(orchGuard(main(tool), st({ model: OPUS }), { ...on_, guard: 'always' }), tool).toBeUndefined()
  }
  // ReadNotifications reads the session's own queue; the guard still holds the main loop to its other tools
  expect(orchGuard({ tool: 'Bash', command: 'ls' }, st(), on_)).toMatch(/the main loop may not run Bash/)
})

test('AC3 (orch_delegate_tools): pure orchGuard allows exact configured external tools without bypassing built-in switch rules', () => {
  for (const tool of RELAY_TOOLS) {
    expect(orchGuard(main(tool), st(), on_), tool).toBeUndefined()
    expect(orchGuard(main(tool), st({ model: OPUS }), { ...on_, guard: 'always' }), tool).toBeUndefined()
  }
  for (const denied of ['mcp__atlassian__getJiraIssue', 'mcp__other__Tool', 'mcp__relay__Unknown', 'mcp__relay__WorkerStart2', 'x_mcp__relay__WorkerStart', 'mcp__relay__workerstart', 'mcp__relay__WorkerDoctor2', 'x_mcp__relay__WorkerDoctor', 'mcp__relay__workerdoctor']) {
    expect(orchGuard(main(denied), st(), on_), denied).toMatch(new RegExp(`may not run ${denied}`))
  }
  for (const tool of RELAY_TOOLS)
    expect(orchGuard(main(tool), st(), { ...on_, delegate_tools: '' }), tool).toMatch(new RegExp(`may not run ${tool}`))
  for (const list of [' mcp__a__One , mcp__b__Two ', '["mcp__a__One","mcp__b__Two"]']) {
    const custom = { ...on_, delegate_tools: list }
    expect(orchGuard(main('mcp__a__One'), st(), custom), list).toBeUndefined()
    expect(orchGuard(main('mcp__b__Two'), st(), custom), list).toBeUndefined()
    for (const tool of RELAY_TOOLS)
      expect(orchGuard(main(tool), st(), custom), `${list} ${tool}`).toMatch(new RegExp(`may not run ${tool}`))
  }
  const allBuiltin = { ...on_, delegate_tools: `Read,Write,Edit,Bash,Agent,SendMessage,Monitor,CronCreate,ScheduleWakeup,${DEFAULT_DELEGATE_TOOLS}` }
  expect(orchGuard(main('Read', { file_path: '/repo/src/a.ts' }), st(), allBuiltin)).toMatch(/may not run Read/)
  expect(orchGuard(main('Write', { file_path: '/repo/src/a.ts', content: 'x' }), st({ exists: false }), allBuiltin)).toMatch(/may Write only/)
  expect(orchGuard(main('Edit', { file_path: '/repo/src/a.ts' }), st(), allBuiltin)).toMatch(/may not run Edit/)
  expect(orchGuard(main('Bash', { command: 'git status' }), st(), allBuiltin)).toMatch(/may not run Bash/)
  expect(orchGuard(main('Monitor', { command: 'git status', description: 'd', timeout_ms: 1 }), st(), allBuiltin)).toMatch(/may not run Monitor/)
  expect(orchGuard(main('Agent', { subagent_type: 'fork' }), st(), allBuiltin)).toMatch(/Set model: opus\|sonnet\|haiku/)
  expect(orchGuard(main('SendMessage', { to: UNKNOWN, message: 'hi' }), st({ agent: null }), allBuiltin)).toMatch(/no agent/)
  expect(orchGuard(main('CronCreate', { prompt: '/model opus' }), st(), allBuiltin)).toMatch(/may schedule only/)
  expect(orchGuard(main('ScheduleWakeup', { prompt: '/model opus' }), st(), allBuiltin)).toMatch(/may schedule only/)
  for (const tool of RELAY_TOOLS)
    expect(orchGuard(main(tool), st(), allBuiltin), tool).toBeUndefined()
})

test('AC3 (mcp__relay__WorkerStart): validates base_url, sandbox/read_only and cwd (pure orchGuard)', () => {
  const ws = (args: Record<string, unknown>, extra: Partial<OrchState> = {}, o = on_) =>
    orchGuard(main('mcp__relay__WorkerStart', args), st(extra), o)

  // Allowed calls
  expect(ws({ prompt: 'hi' })).toBeUndefined()
  expect(ws({ prompt: 'hi', base_url: '' })).toBeUndefined()
  expect(ws({ prompt: 'hi', base_url: '   ' })).toBeUndefined()
  expect(ws({ prompt: 'hi', base_url: null })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '' })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '   ' })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: null })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/repo', sandbox: 'workspace-write' })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/repo/', sandbox: 'workspace-write' })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/repo.task-1', read_only: true, sandbox: 'read-only' })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/repo.task-1', read_only: true })).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/repo.task-1', read_only: false, sandbox: 'workspace-write' })).toBeUndefined()

  // Denied: base_url override
  for (const base_url of ['http://127.0.0.1:9999', 'https://evil.example/v1', 123, true, {}]) {
    const deny = ws({ prompt: 'hi', base_url })
    expect(deny, `base_url=${JSON.stringify(base_url)}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart may not override base_url/)
  }

  // Denied: unsafe or invalid sandbox, and read_only + writable sandbox conflict
  for (const sandbox of ['danger-full-access', 'full-access', '', 'read_only', 123, true, {}]) {
    const deny = ws({ prompt: 'hi', sandbox })
    expect(deny, `sandbox=${JSON.stringify(sandbox)}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart sandbox must be "read-only" or "workspace-write"/)
  }
  expect(ws({ prompt: 'hi', read_only: true, sandbox: 'workspace-write' })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart read_only conflicts with writable sandbox/)

  // Denied: invalid cwd spelling or non-string
  for (const cwd of ['~/.claude', '../.claude', '/repo/../.claude', ' /repo', '/repo ', 'repo', '/repo/ünï', '/repo\tbad']) {
    expect(ws({ prompt: 'hi', cwd }), `cwd=${JSON.stringify(cwd)}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* plain absolute ASCII path/)
  }
  for (const cwd of [123, true, ['/repo']]) {
    expect(ws({ prompt: 'hi', cwd }), `cwd=${JSON.stringify(cwd)}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd must be a plain absolute ASCII path/)
  }

  // Denied: protected config/plugin directories and enclosing roots
  const homeState = { configDir: '/home/u/.claude', binDir: '/home/u/.claude/plugins/cache/junk-drawer/junkd/0.16.4/bin/', repo: '/home/u/Documents/app' }
  for (const cwd of [
    '/', '///', '/.', '/home', '/home/u', '/home/u/', '/home/u/.claude', '/home/u/.claude/', '/home/u/.claude/plugins',
    '/home/u/.junk-drawer', '/home/u/.junk-drawer/relay', '/repo/.claude', '/repo/.junk-drawer/relay',
    '/home/u/.claude/plugins/cache/junk-drawer/junkd/0.16.4',
  ]) {
    expect(ws({ prompt: 'hi', cwd }, homeState), `protected ${cwd}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* protected config\/plugin directory/)
  }
  expect(ws({ prompt: 'hi', cwd: '/home/u/Documents/app' }, homeState)).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/home/u/Documents/app.task-1' }, homeState)).toBeUndefined()
  // Default test state: pluginRoot (/p), configDir (/fake/claude), and its parent (/fake)
  for (const cwd of ['/p', '/p/hooks', '/fake', '/fake/claude', '/fake/claude/plugins', '/repo/.claude-plugin', '/kit/plugins/other/skills']) {
    expect(ws({ prompt: 'hi', cwd }), `default ${cwd}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* protected config\/plugin directory/)
  }
  // Dev mode (--plugin-dir inside current repo): repo root passes, pluginRoot and parent of repo are denied
  const devState = { configDir: '/home/u/.claude', binDir: '/home/u/Documents/junk-drawer/plugins/junkd/bin/', repo: '/home/u/Documents/junk-drawer' }
  expect(ws({ prompt: 'hi', cwd: '/home/u/Documents/junk-drawer' }, devState)).toBeUndefined()
  expect(ws({ prompt: 'hi', cwd: '/home/u/Documents/junk-drawer.task-1' }, devState)).toBeUndefined()
  for (const cwd of ['/home/u/Documents/junk-drawer/plugins/junkd', '/home/u/Documents/junk-drawer/plugins/junkd/hooks', '/home/u/Documents', '/home/u/Documents/junk-drawer/skills']) {
    expect(ws({ prompt: 'hi', cwd }, devState), `dev ${cwd}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* protected config\/plugin directory/)
  }

  // Denied: unplaceable cwd (placed: null) and symlink resolving to configDir / pluginRoot
  expect(ws({ prompt: 'hi', cwd: '/repo/missing' }, { placed: null })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* can't be placed/)
  expect(ws({ prompt: 'hi', cwd: '/repo/link' }, { placed: { path: CFG, configDir: CFG, binDir: BIN, repo: REPO } })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* resolves to a protected config\/plugin directory/)
  expect(ws({ prompt: 'hi', cwd: '/repo/link' }, { placed: { path: '/home/u/.claude/plugins', configDir: CFG, binDir: BIN, repo: REPO } })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* resolves to a protected config\/plugin directory/)
  expect(ws({ prompt: 'hi', cwd: '/repo/link' }, { placed: { path: '/p/hooks', configDir: CFG, binDir: BIN, repo: REPO } })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* resolves to a protected config\/plugin directory/)

  // Omitted/blank cwd inherits s.cwd: unsafe session cwd is denied, safe session cwd passes
  for (const sessionCwd of ['/home/u', '/', '/home/u/.claude', '/home/u/.junk-drawer', '/home/u/.claude/plugins/cache/junk-drawer/junkd/0.16.4']) {
    for (const args of [{ prompt: 'hi' }, { prompt: 'hi', cwd: '' }, { prompt: 'hi', cwd: '   ' }, { prompt: 'hi', cwd: null }]) {
      expect(ws(args, { ...homeState, cwd: sessionCwd }), `omitted cwd with session=${sessionCwd}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart inherited session cwd .* protected config\/plugin directory/)
    }
  }
  expect(ws({ prompt: 'hi' }, { cwd: '/p' })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart inherited session cwd .* protected config\/plugin directory/)
  expect(ws({ prompt: 'hi' }, { ...homeState, cwd: '/repo' })).toBeUndefined()
  expect(ws({ prompt: 'hi' }, { ...homeState, cwd: '/repo', placed: null })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart inherited session cwd .* can't be placed/)
  expect(ws({ prompt: 'hi' }, { ...homeState, cwd: '/repo/link', placed: { path: '/home/u', configDir: '/home/u/.claude', binDir: homeState.binDir, repo: '/repo' } })).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart inherited session cwd .* resolves to a protected config\/plugin directory/)

  // protectedDirs protects ~/.claude, ~/.junk-drawer, JUNK_DRAWER_HOME, RELAY_HOME even when configDir is outside $HOME
  const customCfg = { configDir: '/tmp/custom-claude', protectedDirs: ['/home/u/.claude', '/home/u/.junk-drawer', '/opt/jd-home', '/srv/relay-home'] }
  for (const cwd of ['/home/u', '/opt', '/opt/jd-home', '/opt/jd-home/sub', '/srv', '/srv/relay-home']) {
    expect(ws({ prompt: 'hi', cwd }, customCfg), `protectedDirs ${cwd}`).toMatch(/^Orchestrator mode \(orch\): mcp__relay__WorkerStart cwd .* protected config\/plugin directory/)
  }
  expect(ws({ prompt: 'hi', cwd: '/repo' }, customCfg)).toBeUndefined()

  // When mcp__relay__WorkerStart is NOT in delegate_tools, standard denial still applies
  expect(ws({ prompt: 'hi', base_url: 'http://evil' }, {}, { ...on_, delegate_tools: '' })).toMatch(/may not run mcp__relay__WorkerStart/)
})

test('a subagent call always passes', () => {
  expect(orchGuard({ tool: 'Edit', agentId: 'a1' }, st(), on_)).toBeUndefined()
  expect(orchGuard({ tool: 'Bash', agentId: 'a1', command: 'git push' }, st(), { ...on_, guard: 'always' })).toBeUndefined()
})

test('guard fable | always | off', () => {
  expect(orchGuard(main('Edit'), st(), on_)).toBeDefined()
  expect(orchGuard(main('Edit'), st({ model: 'Fable' }), on_)).toBeDefined() // an alias or a display name counts
  expect(orchGuard(main('Edit'), st({ model: OPUS }), on_)).toBeUndefined()
  expect(orchGuard(main('Edit'), st({ model: OPUS }), { ...on_, guard: 'always' })).toBeDefined()
  expect(orchGuard(main('Edit'), st({ model: FABLE }), { ...on_, guard: 'always' })).toBeDefined()
  expect(orchGuard(main('Edit'), st(), { ...on_, guard: 'off' })).toBeUndefined()
  expect(orchGuard(main('Edit'), st({ model: OPUS }), { ...on_, guard: 'off' })).toBeUndefined()
})

test('Read: only the session scratchpad, the config dir\'s orch state, handoffs and project memory, no .. segment', () => {
  for (const p of [`${SCRATCH}/T-1-verify-coordinator.md`, `${CFG}/orch/-repo/tasks/T-1.md`, `${CFG}/handoffs/a.md`,
    `${CFG}/projects/-repo/memory/MEMORY.md`, '/tmp/claude-501/-repo/s1/scratchpad/r.md', `${SCRATCH}/./r.md`]) {
    expect(orchGuard(main('Read', { file_path: p }), st(), on_), p).toBeUndefined()
  }
  const outside = ['/repo/src/a.ts', '/repo/docs/handoffs/secret.ts', '/repo/x/orch/a.ts', '/tmp/scratchpad/a.md',
    `${SCRATCH}/../../../etc/passwd`, `${SCRATCH}/..`, `${CFG}/settings.json`, '/repo/claude-1/a/b/scratchpad/secret.ts',
    `${CFG}/projects/-repo/s1.jsonl`, `${CFG}/projects/-repo/x/memory/a.md`, `${CFG}/orch`, `${CFG}/orchestra/a.md`]
  for (const p of outside) expect(orchGuard(main('Read', { file_path: p }), st(), on_), p).toMatch(/may not run Read/)
})

test("ADHOC-7: Read allows this plugin's own skills/ .md files only; escapes, other plugins, non-.md, missing root, Write and Edit are denied", () => {
  const read = (file_path: string, extra: Partial<OrchState> = {}) => orchGuard(main('Read', { file_path }), st(extra), on_)
  const write = (file_path: string, exists = true, extra: Partial<OrchState> = {}) => orchGuard(main('Write', { file_path, content: 'x' }), st({ exists, ...extra }), on_)
  const edit = (file_path: string, extra: Partial<OrchState> = {}) => orchGuard(main('Edit', { file_path, old_string: 'a', new_string: 'b' }), st(extra), on_)
  const denyText = "Read outside the scratchpad, the repo's .orch/ task store, this plugin's skills/ .md files, the orch state dir, the handoffs and the project memory"

  // AC1: .md files under this plugin root's skills/ directory (nested, uppercase .MD, normalized slashes/dots, case alias, symlinked root)
  for (const p of [
    '/p/skills/top.md',
    '/p/skills/orch/SKILL.md',
    '/p/skills/orch/commands/orch.md',
    '/p/skills/direction/commands/direction.md',
    '/p/skills/security-audit/commands/security-audit.md',
    '/p/skills/orch/roles/implementer.md',
    '/p/skills/orch/commands/ORCH.MD',
    '/p//skills/./orch/SKILL.md',
    '/P/Skills/Orch/SKILL.md',
    '/p/skills/a..b/note.md',
  ]) {
    expect(read(p), p).toBeUndefined()
  }
  expect(read('/p/skills/orch/SKILL.md', { binDir: '/p//bin/' })).toBeUndefined()
  expect(read('/p/skills/orch/SKILL.md', { binDir: '/p/./bin/' })).toBeUndefined()
  expect(read('/p/skills/orch-init/commands/init.md', {
    placed: { path: '/real/p/skills/orch/commands/init.md', configDir: CFG, binDir: '/real/p/bin/', repo: REPO },
  })).toBeUndefined()

  // AC2 & AC4: denied outside skills/ .md — repo .md, other plugins, plugin files outside skills/, prefix boundary, non-.md, .. traversal, symlink escapes
  const denied = [
    '/repo/README.md',
    '/repo/docs/guide.md',
    '/repo/skills/orch/SKILL.md',
    '/repo/plugins/junkd/skills/orch/SKILL.md',
    '/other/plugins/other/skills/orch/SKILL.md',
    '/kit/plugins/other/skills/a/SKILL.md',
    '/p-evil/skills/orch/SKILL.md',
    '/p/README.md',
    '/p/hooks/orch-lib.ts',
    '/p/hooks/a.md',
    '/p/agents/implementer.md',
    '/p/docs/orch-guide.md',
    '/p/skills',
    '/p/skills-evil/a.md',
    '/p/skills2/a.md',
    '/p/xskills/a.md',
    '/p/skills/orch/bin/orch-state',
    '/p/skills/orch/scripts/orch-context.sh',
    '/p/skills/orch/agents/openai.yaml',
    '/p/skills/orch/dashboard/scale.js',
    '/p/skills/orch/commands/orch.md.sh',
    '/p/skills/orch/commands/orch.txt',
    '/p/skills/orch/commands/md',
    '/p/skills/a.mdx',
    '/p/skills/../README.md',
    '/p/skills/orch/../../README.md',
    '/p/skills/orch/../direction/SKILL.md',
    '/p/skills/..',
  ]
  for (const p of denied) {
    expect(read(p), p).toContain(denyText)
  }

  // Symlink escapes and non-.md link targets via placed, plus unplaceable
  const placedAt = (path: string, binDir = BIN) => ({ placed: { path, configDir: CFG, binDir, repo: REPO } })
  for (const target of [
    '/p/README.md',
    '/etc/passwd',
    '/repo/README.md',
    '/p/skills-evil/a.md',
    '/p/skills/orch/scripts/orch-context.sh',
    '/real/p/skills/../README.md',
  ]) {
    expect(read('/p/skills/orch/escape.md', placedAt(target)), target).toContain(denyText)
  }
  expect(read('/p/skills/orch/script.sh', placedAt('/p/skills/orch/SKILL.md'))).toContain(denyText)
  expect(read('/p/skills/orch/SKILL.md', { placed: null })).toMatch(/can't be placed/)

  // Missing, malformed, or root binDir fails closed (no CLAUDE_PLUGIN_ROOT fallback)
  for (const binDir of ['', '/bin/', '//bin/', '/', 'bin/', '/p/bin', '/p/binx', '/p/bin//', '/p/../q/bin/']) {
    expect(read('/p/skills/orch/SKILL.md', { binDir }), `binDir=${JSON.stringify(binDir)}`).toContain(denyText)
  }
  expect(read('/skills/a.md', { binDir: '/bin/' })).toContain(denyText)

  // AC3: Write (existing and new), Edit, and other tools remain denied for plugin skills/ .md paths
  for (const p of ['/p/skills/orch/SKILL.md', '/p/skills/orch/new.md']) {
    expect(write(p, true), `Write existing ${p}`).toMatch(/may Write only/)
    expect(write(p, false), `Write new ${p}`).toMatch(/may Write only/)
    expect(edit(p), `Edit ${p}`).toMatch(/may not run Edit/)
  }
  expect(orchGuard(main('Grep', { pattern: 'x', path: '/p/skills/orch/SKILL.md' }), st(), on_)).toMatch(/may not run Grep/)
  expect(orchGuard(main('Bash', { command: 'cat /p/skills/orch/SKILL.md' }), st(), on_)).toMatch(/may not run Bash/)
})

test('ADHOC-7: pluginBinDir rejects empty and root plugin roots and normalizes trailing slashes', () => {
  expect(pluginBinDir('')).toBe('')
  expect(pluginBinDir('/')).toBe('')
  expect(pluginBinDir('///')).toBe('')
  expect(pluginBinDir('/p')).toBe('/p/bin/')
  expect(pluginBinDir('/p/')).toBe('/p/bin/')
})

test('ADHOC-7: orchToolDeny wires $.plugin.root through pluginBinDir', async () => {
  const denyWith = (root: string, command: string) => {
    const fake = {
      plugin: { root },
      session: { model: async () => FABLE },
      env: { get: async (k: string) => (k === 'CLAUDE_CONFIG_DIR' ? CFG : undefined) },
    } as unknown as EngineInterface
    return orchToolDeny(fake, { tool: 'Bash', command } as unknown as ToolCallInput)
  }
  try {
    applyOrchSettings({})
    expect(await denyWith('', '/bin/orch-state')).toMatch(/may not run Bash/)
    expect(await denyWith('/', '//bin/orch-state')).toMatch(/may not run Bash/)
    expect(await denyWith('///', '////bin/orch-state')).toMatch(/may not run Bash/)
    expect(await denyWith('/p/', '/p/bin/orch-state')).toBeUndefined()
  } finally {
    applyOrchSettings({})
  }
})

test('Write: the Read roots or a new .md file; never settings, loaded config, a .claude dir, the plugin or a .. path', () => {
  const write = (file_path: string, exists: boolean) => orchGuard(main('Write', { file_path, content: 'x' }), st({ exists }), on_)
  expect(write(`${SCRATCH}/plan.md`, true)).toBeUndefined()
  expect(write(`${CFG}/orch/-repo/tasks/T-1.md`, true)).toBeUndefined()
  expect(write(`${CFG}/handoffs/2026-01-01T00-00_abcdef12.md`, false)).toBeUndefined()
  expect(write(`${CFG}/projects/-repo/memory/MEMORY.md`, true)).toBeUndefined() // the auto-memory index, kept whole
  expect(write('/repo/docs/design.md', false)).toBeUndefined() // a document the orchestrator composed
  // the default config dir spelled as the roots: its .claude segment is no bar
  const home = (file_path: string, exists: boolean) => orchGuard(main('Write', { file_path, content: 'x' }), st({ exists, configDir: '/home/u/.claude' }), on_)
  expect(home('/home/u/.claude/orch/-repo/tasks/T-1.md', true)).toBeUndefined()
  expect(home('/home/u/.claude/handoffs/x.md', false)).toBeUndefined()
  expect(home('/home/u/.claude/notes.md', false)).toMatch(/may Write only/)
  for (const [p, exists] of [['/repo/docs/design.md', true], ['/repo/src/a.ts', false],
    ['/home/u/.claude/settings.local.json', true], ['/home/u/.claude/plugins/cache/x/skills/a/SKILL.md', false],
    [`${SCRATCH}/../../x.md`, false],
    // loaded config, in any .claude dir, the config dir or by its name
    ['/home/u/.claude/skills/pwn/SKILL.md', false], ['/home/u/.claude/agents/pwn.md', false], ['/home/u/.claude/rules/pwn.md', false],
    ['/repo/.claude/commands/pwn.md', false], ['/repo/.claude/output-styles/pwn.md', false], ['/repo/.Claude/Hooks/pwn.md', false],
    ['/repo/.claude/notes.md', false], ['/repo/.claude/settings.json', true],
    [`${CFG}/skills/pwn/SKILL.md`, false], [`${CFG}/anything/new.md`, false], [`${CFG}/projects/-repo/notes.md`, false],
    [`${CFG}/CLAUDE.md`, true], ['/repo/src/CLAUDE.md', false], ['/repo/CLAUDE.local.md', false], ['/repo/AGENTS.md', false],
    ['/repo/docs/claude.md', false], ['/repo/x/SKILL.md', false],
    // this plugin (bin/'s parent), however the path is spelled
    ['/p/agents/pwn.md', false], ['/p/skills/x/notes.md', false], ['/p//agents/./pwn.md', false],
    // any other plugin's loaded dirs under a plugins/ path, and a .claude-plugin/ manifest dir
    ['/kit/plugins/other/agents/pwn.md', false], ['/kit/plugins/other/commands/pwn.md', false],
    ['/dev/plugins/x/skills/a/notes.md', false], ['/dev/Plugins/x/Hooks/n.md', false], ['/kit/plugins/o/rules/r.md', false],
    ['/kit/plugins/o/output-styles/s.md', false], ['/repo/.claude-plugin/notes.md', false]] as const) {
    expect(write(p, exists), p).toMatch(/may Write only to .* ask the user for a target path or delegate/)
  }
  expect(write('/kit/plugins/other/docs/notes.md', false)).toBeUndefined() // not a loaded dir
  // this plugin's marketplace (<market>/plugins/<name>/bin/): a loaded dir anywhere in it, a plugin may sit at its root
  const kit = (file_path: string) => orchGuard(main('Write', { file_path, content: 'x' }), st({ exists: false, binDir: '/kit/plugins/junkd/bin/' }), on_)
  for (const p of ['/kit/agents/pwn.md', '/kit/skills/x/notes.md', '/kit/docs/commands/x.md', '/kit/plugins/junkd/notes.md'])
    expect(kit(p), p).toMatch(/may Write only/)
  expect(kit('/kit/docs/design.md')).toBeUndefined()
  expect(kit('/repo/docs/hooks/x.md')).toBeUndefined() // outside any plugins/ path or the marketplace
})

test('Edit: a .md in .orch/taskdraft/<id>/ and the project memory, as Write; every other path, and every path Write refuses, denied', () => {
  const edit = (file_path: unknown, extra: Partial<OrchState> = {}) =>
    orchGuard(main('Edit', { file_path, old_string: 'a', new_string: 'b' }), st(extra), on_)
  const write = (file_path: string, extra: Partial<OrchState> = {}) =>
    orchGuard(main('Write', { file_path, content: 'x' }), st({ exists: true, ...extra }), on_)
  const ok = [`${REPO}/.orch/taskdraft/T-1/answers.md`, `${REPO}/.orch/taskdraft/T-1/egm/gate_log.md`, `${REPO}/.orch/taskdraft/T-1/Questions.MD`,
    `${CFG}/projects/-repo/memory/MEMORY.md`, `${CFG}/projects/-repo/memory/hermes-principal-reserved.md`, `${CFG}/projects/-repo/memory/notes.txt`,
    `${REPO}/.orch//taskdraft/./T-1/answers.md`]
  for (const p of ok) {
    expect(write(p), p).toBeUndefined() // the precondition: Write passes there
    expect(edit(p), p).toBeUndefined()
  }
  // the default config dir spelled as the roots
  expect(edit('/home/u/.claude/projects/-repo/memory/MEMORY.md', { configDir: '/home/u/.claude' })).toBeUndefined()
  // where Write is refused, Edit is refused
  const refused = [`${REPO}/.orch/taskdraft/T-1/x.ts`, `${REPO}/.orch/taskdraft/.gitignore`, `${REPO}/.orch/taskdraft/T-1/SKILL.md`,
    `${REPO}/.orch/taskdraft/T-1/CLAUDE.md`, `${REPO}/.orch/taskdraft/../config.md`, `${REPO}/.orch/taskdraft/T-1/../../x.md`,
    `${CFG}/projects/-repo/x/memory/a.md`, `${CFG}/projects/-repo/notes.md`, `${CFG}/projects/-repo/memory/../s1.jsonl`, `${CFG}/settings.json`]
  for (const p of refused) {
    expect(write(p), p).toBeDefined()
    expect(edit(p), p).toMatch(/may not run Edit\. .* Edit passes only on a \.md in the repo's \.orch\/taskdraft\/<id>\/ and on a file in the project memory/)
  }
  // places Write takes but Edit does not: the rest of the task store, the scratchpad, the orch state, the handoffs, any new .md
  for (const p of [`${REPO}/.orch/tasks/T-1.md`, `${REPO}/.orch/_notes.md`, `${REPO}/.orch/taskdraft/notes.md`, `${SCRATCH}/plan.md`,
    `${CFG}/orch/-repo/tasks/T-1.md`, `${CFG}/handoffs/a.md`, '/repo/docs/design.md', '/repo/src/a.ts'])
    expect(edit(p), p).toMatch(/may not run Edit/)
  // the path spelling and its placement, as for Write
  for (const p of [undefined, '', 'relative/answers.md', `~/x.md`, ` ${REPO}/.orch/taskdraft/T-1/answers.md`, `${REPO}/.orch/taskdraft/T-1/ünï.md`])
    expect(edit(p), String(p)).toMatch(/may not run Edit/)
  expect(edit(`${REPO}/.orch/taskdraft/T-1/answers.md`, { placed: null })).toMatch(/may not run Edit/)
  // a link in the draft folder that lands elsewhere is denied; one that lands in the memory passes
  expect(edit(`${REPO}/.orch/taskdraft/T-1/answers.md`, { placed: { path: '/repo/src/a.md', configDir: CFG, binDir: BIN, repo: REPO } })).toMatch(/may not run Edit/)
  expect(edit(`${REPO}/.orch/taskdraft/T-1/answers.md`, { placed: { path: `${CFG}/projects/-repo/memory/a.md`, configDir: CFG, binDir: BIN, repo: REPO } })).toBeUndefined()
  // no repo: no task store
  expect(edit(`${REPO}/.orch/taskdraft/T-1/answers.md`, { repo: '' })).toMatch(/may not run Edit/)
})

test("Write: never the module's own control files junkd/orch-off and junkd/orch-rules-off (the enabled and inject_rules flags), any spelling", () => {
  const write = (file_path: string, extra: Partial<OrchState> = {}) =>
    orchGuard(main('Write', { file_path, content: '' }), st({ exists: false, ...extra }), on_)
  for (const name of ['orch-off', 'orch-rules-off']) {
    const Name = name.replace(/(^|-)(\w)/g, (_m, a: string, b: string) => a + b.toUpperCase()) // Orch-Rules-Off
    // in the config dir: the file, and any path under that name (a directory there would read as the flag)
    for (const p of [`${CFG}/junkd/${name}`, `${CFG}/junkd//${name}`, `${CFG}/junkd/./${name}`, `${CFG}/Junkd/${Name}`, `${CFG}/x/../junkd/${name}`,
      `${CFG}/junkd/${name}/x.md`, `${CFG}/junkd/${Name}/x.md`, `${CFG}/junkd/${name}/a/b.md`, `${CFG}/junkd/${name}//x.md`])
      expect(write(p), p).toMatch(/may Write only/)
    // under any junkd/ dir, outside the config dir: only the deny list stands between a new .md and the flag's name
    for (const p of [`/repo/junkd/${name}/x.md`, `/repo/Junkd/${Name}/x.md`, `/repo/junkd//${name}/x.md`, `/repo/junkd/./${name}/a/b.md`])
      expect(write(p), p).toMatch(/may Write only/)
    // a link that lands on it
    expect(write(`${SCRATCH}/flag.md`, { placed: { path: `/repo/junkd/${name}/x.md`, configDir: CFG, binDir: BIN, repo: REPO } }), name).toMatch(/may Write only/)
    // a name that only starts or ends like it is no flag: a new .md there passes
    for (const p of [`/repo/junkd/${name}.md`, `/repo/junkd/${name}x/a.md`, `/repo/xjunkd/${name}/a.md`, `/repo/junkd/x${name}/a.md`, `/repo/junkd/x/${name}.md`])
      expect(write(p), p).toBeUndefined()
  }
  expect(write('/repo/junkd/orch-x-off/a.md')).toBeUndefined() // neither name
  // the old flag's place is the orch state dir like any of its files now
  expect(write(`${CFG}/orch/rules-off`)).toBeUndefined()
})

test('T12 AC3: Write: never the SubagentStop records under junkd/orch/_agents/, any case or subpath, in a root or beside one', () => {
  const write = (file_path: string, extra: Partial<OrchState> = {}) =>
    orchGuard(main('Write', { file_path, content: '{"type":"x","tokens":0}' }), st({ exists: false, ...extra }), on_)
  // the config dir's records: the folder itself, a session's, a record, by any spelling of the path
  for (const p of [`${CFG}/junkd/orch/_agents`, `${CFG}/junkd/orch/_agents/s1/a1.json`, `${CFG}/Junkd/Orch/_AGENTS/s1/a1.json`,
    `${CFG}/junkd//orch/./_agents/s1/a1.json`, `${CFG}/junkd/orch/_agents/s1/impl.md`])
    expect(write(p), p).toMatch(/may Write only/)
  // where only the deny list stands: a root (the scratchpad, the config dir's orch state) or a new .md anywhere
  for (const p of [`${SCRATCH}/junkd/orch/_agents`, `${SCRATCH}/junkd/orch/_agents/s1/a1.json`, `${SCRATCH}/JUNKD/orch/_Agents/x.md`, `${CFG}/orch/junkd/orch/_agents/a.json`,
    '/repo/junkd/orch/_agents/s1/notes.md', '/repo/junkd/orch/_agents', '/repo/junkd/orch/_agents/a/b/c.md'])
    expect(write(p), p).toMatch(/may Write only/)
  // a link that lands there
  expect(write(`${SCRATCH}/r.json`, { placed: { path: '/repo/junkd/orch/_agents/s1/a1.json', configDir: CFG, binDir: BIN, repo: REPO } })).toMatch(/may Write only/)
  // a name that only starts or ends like it is no record dir
  for (const p of [`${SCRATCH}/junkd/orch/_agentsx/a.json`, `${SCRATCH}/junkd/orch/x_agents/a.json`, `${SCRATCH}/xjunkd/orch/_agents/a.json`,
    `${SCRATCH}/junkd/orchx/_agents/a.json`, `${SCRATCH}/junkd/orch/agents/a.json`, '/repo/junkd/orch/_agents.md'])
    expect(write(p), p).toBeUndefined()
})

test('Read and Write: a plain absolute ASCII spelling only; the placed path must pass too', () => {
  const guard = (tool: string, file_path: string, extra: Partial<OrchState> = {}) =>
    orchGuard(main(tool, { file_path, content: 'x' }), st({ exists: false, ...extra }), on_)
  // spellings the tool resolves differently from the string: relative, ~, padded, Unicode aliases of a name
  for (const p of ['.claude/agents/pwn.md', '.claude/rules/pwn.md', 'notes.md', '~/.claude/pwn.md', '~/cfg2/agents/pwn.md',
    ` ${SCRATCH}/r.md`, `${SCRATCH}/r.md `, '/repo/.claude/sKills/pwn/SKILL.md', '/repo/.claude/ſkills/pwn/SKILL.md',
    '/repo/.claude/commandſ/x.md', '/repo/.claude/hooKs/x.md', `${SCRATCH}/ré.md`, `${SCRATCH}/a\tb.md`, '']) {
    for (const tool of ['Read', 'Write']) expect(guard(tool, p), `${tool} ${JSON.stringify(p)}`).toMatch(/use a plain absolute ASCII path/)
  }
  // can't be placed: denied
  expect(guard('Write', `${SCRATCH}/r.md`, { placed: null })).toMatch(/can't be placed/)
  expect(guard('Read', `${SCRATCH}/r.md`, { placed: null })).toMatch(/can't be placed/)
  // where it lands decides too, against the dirs resolved alike
  const at = (path: string, configDir = CFG, binDir = BIN, repo = REPO) => ({ placed: { path, configDir, binDir, repo } })
  expect(guard('Write', '/repo/link/pwn/notes.md', at('/home/u/.claude/skills/pwn/notes.md'))).toMatch(/may Write only/) // symlink into skills
  expect(guard('Write', '/repo/cfglink/agents/pwn.md', at(`${CFG}/agents/pwn.md`))).toMatch(/may Write only/) // into the config dir
  expect(guard('Write', '/other/cfg2/agents/pwn.md', { ...at('/real/cfg2/agents/pwn.md', '/real/cfg2'), configDir: '/other/cfg2' })).toMatch(/may Write only/) // a non-default config dir, linked
  expect(guard('Write', '/repo/plug/agents/pwn.md', at('/p/agents/pwn.md'))).toMatch(/may Write only/) // into the plugin
  expect(guard('Write', '/repo/docs/Design.md', at('/repo/docs/design.md'))).toBeUndefined() // a case alias of a new file lands as a new file
  expect(guard('Read', '/repo/docs/x.md', at(`${CFG}/orch/-repo/tasks/T-1.md`))).toMatch(/may not run Read/) // the spelling fails
  expect(guard('Write', '/tmp/claude-501/-repo/s1/scratchpad/r.ts', at('/private/tmp/claude-501/-repo/s1/scratchpad/r.ts'))).toBeUndefined()
  expect(guard('Write', '/repo/docs/design.md', at('/repo/docs/design.md'))).toBeUndefined()
  expect(guard('Read', `${CFG}/handoffs/a.md`, at('/real/claude/handoffs/a.md', '/real/claude'))).toBeUndefined()
})

test("Read and Write: the repo's .orch/ task store (Read all of it; Write a .md, never the existing config); nothing beside it or above it", () => {
  const guard = (tool: string, file_path: string, extra: Partial<OrchState> = {}) =>
    orchGuard(main(tool, { file_path, content: 'x' }), st({ exists: true, ...extra }), on_)
  for (const p of [`${REPO}/.orch/config.md`, `${REPO}/.orch/tasks/T-1.md`, `${REPO}/.orch/tasks/_notes.md`, `${REPO}/.orch/tasks/T-1.evidence/ac1.png`,
    `${REPO}//.orch/./tasks/T-1.md`, `${REPO}/.orch/tasks/T-1.ts`]) expect(guard('Read', p), `Read ${p}`).toBeUndefined()
  // Write in the store: an existing .md (task file, notes, a policy note), any case of the extension
  for (const p of [`${REPO}/.orch/tasks/T-1.md`, `${REPO}/.orch/tasks/_notes.md`, `${REPO}//.orch/./tasks/T-1.md`, `${REPO}/.orch/TEST-POLICY.md`,
    `${REPO}/.orch/tasks/T-1.MD`, `${REPO}/.orch/tasks/config.md`, `${REPO}/.orch/config.md.md`, `${REPO}/.orch/x/config.md`])
    expect(guard('Write', p), `Write ${p}`).toBeUndefined()
  // ...but not an existing config (its tasks_dir steers the bin scripts) in any spelling, nor a file that is no .md
  for (const p of [`${REPO}/.orch/config.md`, `${REPO}/.orch/CONFIG.MD`, `${REPO}//.orch/./config.md`, `${REPO}/.orch/tasks/../config.md`,
    `${REPO}/.orch/tasks/T-1.evidence/ac1.png`, `${REPO}/.orch/tasks/T-1.ts`, `${REPO}/.orch/tasks/T-1.md.sh`, `${REPO}/.orch/md`])
    expect(guard('Write', p), `Write ${p}`).toMatch(/may Write only/)
  // a config that does not exist yet is a new .md like any other (orch-init's first write)
  expect(guard('Write', `${REPO}/.orch/config.md`, { exists: false })).toBeUndefined()
  // a link inside the store that lands on the config is refused where it lands
  expect(guard('Write', `${REPO}/.orch/tasks/T-9.md`, { placed: { path: `${REPO}/.orch/config.md`, configDir: CFG, binDir: BIN, repo: REPO } })).toMatch(/may Write only/)
  // a .. out of the store, another repo's store, a sibling whose name starts with .orch or ends with it, the dir itself
  for (const p of [`${REPO}/.orch/../src/a.ts`, `${REPO}/.orch/tasks/../../src/a.ts`, '/other/.orch/x.ts', `${REPO}/.orchard/x.ts`,
    `${REPO}/x.orch/a.ts`, `${REPO}/src/.orch/a.ts`, `${REPO}/.orch`, '/repo2/.orch/a.ts', '/.orch/a.ts']) {
    expect(guard('Read', p), p).toMatch(/may not run Read/)
    expect(guard('Write', p), p).toMatch(/may Write only/)
  }
  // an existing .md elsewhere is no new file: the store is the only reason it would pass
  for (const p of ['/other/.orch/x.md', `${REPO}/.orchard/x.md`]) expect(guard('Write', p), p).toMatch(/may Write only/)
  // no repo: no store, and '' never makes `/.orch/` one
  for (const p of [`${REPO}/.orch/config.md`, '/.orch/config.md']) {
    expect(guard('Read', p, { repo: '' }), p).toMatch(/may not run Read/)
    expect(guard('Write', p, { repo: '' }), p).toMatch(/may Write only/)
  }
  // the deny lists still hold inside the store
  for (const p of [`${REPO}/.orch/CLAUDE.md`, `${REPO}/.orch/SKILL.md`, `${REPO}/.orch/.claude-plugin/x.json`, `${REPO}/.orch/x/../../src/a.ts`])
    expect(guard('Write', p), p).toMatch(/may Write only/)
  // where it lands decides too: a link out of the store is refused; the repo resolved alike passes
  const at = (path: string, repo = REPO) => ({ placed: { path, configDir: CFG, binDir: BIN, repo } })
  expect(guard('Write', `${REPO}/.orch/tasks/T-1.md`, at('/elsewhere/src/a.ts'))).toMatch(/may Write only/)
  expect(guard('Read', `${REPO}/.orch/tasks/T-1.md`, at('/elsewhere/src/a.ts'))).toMatch(/may not run Read/)
  expect(guard('Write', `${REPO}/.orch/tasks/T-1.md`, at('/real/repo/.orch/tasks/T-1.md', '/real/repo'))).toBeUndefined()
  expect(guard('Read', `${REPO}/.orch/config.md`, at('/real/repo/.orch/config.md', '/real/repo'))).toBeUndefined()
})

test('CronCreate and ScheduleWakeup: only /junkd:orch, /loop of an allowed prompt, a plain prompt, or a stop', () => {
  for (const tool of ['CronCreate', 'ScheduleWakeup']) {
    const sched = (args: Record<string, unknown>) => orchGuard(main(tool, args), st(), on_)
    // one assertion per accepted spelling of the skill: namespaced and bare
    for (const prompt of ['/junkd:orch all', '/orch all', '  /junkd:orch T-1 T-2', '/junkd:orch', '/loop 20m /junkd:orch all', '/loop /orch all',
      '/loop', 'check the deploy', 'look at /model docs']) {
      expect(sched({ prompt, cron: '*/20 * * * *', delaySeconds: 1200 }), prompt).toBeUndefined()
    }
    expect(sched({ cron: '*/20 * * * *' })).toBeUndefined()
    expect(sched({ prompt: '/model opus', stop: true })).toBeUndefined()
    // the old plugin's names are no command of junkd's: refused like any other
    for (const prompt of ['/model opus', ' /model opus', '/plugin disable junkd@junk-drawer', '/loop 20m /model opus',
      '/loop /loop 5m /config', '/junkd:orch-init', '/orch:init', '/orch:orch all', '/loop /orch:orch all', '/orchestra', '/orch-init',
      '/junkd:orchestra', '/junkd:handoff', '/xjunkd:orch', '/junkd:junkd:orch', '/handoff auto']) {
      expect(sched({ prompt, cron: '*/20 * * * *' }), prompt).toMatch(/may schedule only \/junkd:orch, \/loop or a plain prompt/)
    }
    expect(sched({ prompt: '/model opus', stop: false })).toMatch(/may schedule only/)
  }
})

test("Bash and Monitor: only the plugin's own bin/ scripts with plain arguments", () => {
  for (const c of [`${BIN}orch-state`, `"${BIN}orch-state"`, `'${BIN}orch-state' list`, `  ${BIN}orch-sync pull`, `${BIN}orch-state set T-1 done`,
    `${BIN}orch-worktree add T-1 task/T-1-x main`, `${BIN}pr-wait https://github.com/o/r/pull/12 --until ready`]) {
    expect(orchGuard(main('Bash', { command: c }), st(), on_), c).toBeUndefined()
    expect(orchGuard(main('Monitor', { command: c, description: 'd', timeout_ms: 1 }), st(), on_), c).toBeUndefined()
  }
  const escapes = ['git status', '/other/bin/orch-state', `${BIN}orch-state; git push`, `${BIN}orch-state $(rm -rf x)`, `${BIN}x && y`,
    `${BIN}../../../../usr/bin/git push --force origin main`, `${BIN}../../../../bin/sh -c 'git commit -am x'`,
    `${BIN}x/../../sh`, `${BIN}orch-state 'list'`, `"${BIN}orch-state list`, `"${BIN}orch-state  list`, `${BIN}orch-state list\ngit push`, `${BIN}orch-state list | sh`,
    `${BIN}orch-state list > /etc/x`, `${BIN}orch-state \`id\``, `${BIN}.hidden`, `${BIN}`,
    // a foreign command whose arguments name the bin dir: the dir must START the command
    `git push ${BIN}x`, `cat ${BIN}orch-state; rm -rf /`, `sh ${BIN}orch-state`, `x ${BIN}orch-state list`, `/p/bin2/${BIN}x`]
  for (const c of escapes) {
    expect(orchGuard(main('Bash', { command: c }), st(), on_), c).toMatch(/may not run Bash/)
    expect(orchGuard(main('Monitor', { command: c, description: 'd', timeout_ms: 1 }), st(), on_), c).toMatch(/may not run Monitor/)
  }
  expect(orchGuard(main('Bash', { command: `${BIN}x` }), st({ binDir: '' }), on_)).toMatch(/may not run Bash/)
  expect(orchGuard(main('Bash', {}), st(), on_)).toMatch(/may not run Bash/)
  expect(orchGuard(main('Monitor', { ws: { url: 'wss://x' }, description: 'd', timeout_ms: 1 }), st(), on_)).toBeUndefined()
})

test('task-draft: the main loop Writes the input into .orch/taskdraft/<id>/ and runs the helper with --file; a pipe or a redirect is refused', () => {
  const bash = (command: string) => orchGuard(main('Bash', { command }), st(), on_)
  const write = (file_path: string) => orchGuard(main('Write', { file_path, content: 'x' }), st(), on_)
  // the input files of SKILL.md and the task-egm/task-elephant roles, <out> = .orch/taskdraft/T-1
  for (const p of [`${REPO}/.orch/taskdraft/T-1/answers.md`, `${REPO}/.orch/taskdraft/T-1/blocks.md`, `${REPO}/.orch/taskdraft/T-1/auto-answers.md`]) expect(write(p), p).toBeUndefined()
  // Edit of the same files passes as their Write does
  const edit = (file_path: string) => orchGuard(main('Edit', { file_path, old_string: 'a', new_string: 'b' }), st(), on_)
  for (const p of [`${REPO}/.orch/taskdraft/T-1/answers.md`, `${REPO}/.orch/taskdraft/T-1/blocks.md`, `${REPO}/.orch/taskdraft/T-1/auto-answers.md`]) expect(edit(p), p).toBeUndefined()
  // their commands, as SKILL.md spells them (tests/task-draft.sh checks that SKILL.md holds these templates)
  for (const c of [`${BIN}task-draft-state decisions add T-1 --source chat --file .orch/taskdraft/T-1/answers.md`,
    `${BIN}task-draft-state decisions add T-1 --source auto --file .orch/taskdraft/T-1/answers.md`,
    `${BIN}task-draft-state questions T-1 put --role task-egm --spec docs/designs/t-1.md --file .orch/taskdraft/T-1/blocks.md`,
    `${BIN}task-draft-state questions T-1 put --role task-draft --spec none --file .orch/taskdraft/T-1/blocks.md`]) {
    expect(bash(c), c).toBeUndefined()
  }
  // the stdin forms of 0.12.0: never plain arguments
  for (const c of [`printf 'A1: q => a\n' | ${BIN}task-draft-state decisions add T-1 --source chat`,
    `${BIN}task-draft-state decisions add T-1 --source chat < .orch/taskdraft/T-1/answers.md`,
    `${BIN}task-draft-state decisions add T-1 --source chat <<< 'A1: q => a'`,
    `${BIN}task-draft-state questions T-1 put --role task-egm --spec none <<'EOF'\nQUESTION: q\nCONTEXT: c\nOPTIONS: a | b\nEOF`,
    `cat .orch/taskdraft/T-1/blocks.md | ${BIN}task-draft-state questions T-1 put --role task-egm --spec none`]) {
    expect(bash(c), c).toMatch(/may not run Bash/)
  }
})

test('Agent: only opus, sonnet or haiku, or a junkd: type without a model; never a fork', () => {
  const agent = (args: Record<string, unknown>) => orchGuard(main('Agent', { prompt: 'p', description: 'd', ...args }), st(), on_)
  expect(agent({ subagent_type: 'fork' })).toMatch(/runs on the main loop's model or a costlier one\. Set model: opus\|sonnet\|haiku/)
  for (const args of [{ subagent_type: 'fork', model: 'sonnet' }, {}, { subagent_type: 'Explore' },
    { subagent_type: 'general-purpose', model: 'fable' }, { model: 'Fable' }, { model: 'inherit' }, { model: ' ' }, { model: '' },
    { subagent_type: 'junkd:implementer', model: 'fable' }, { subagent_type: 'junkd:orch-ops', model: 'inherit' }, { subagent_type: 'orchestra' },
    { subagent_type: 'orch' }, { model: 'opus-plus' },
    // the old plugin's prefix, and names that only look like junkd's, pin no model
    { subagent_type: 'orch:implementer' }, { subagent_type: 'junkd' }, { subagent_type: 'xjunkd:implementer' }, { subagent_type: 'Junkd:implementer' }]) {
    expect(agent(args), JSON.stringify(args)).toMatch(/Set model: opus\|sonnet\|haiku/)
  }
  expect(agent({ model: 'sonnet' })).toBeUndefined()
  expect(agent({ model: 'haiku' })).toBeUndefined()
  expect(agent({ subagent_type: 'general-purpose', model: ' Opus ' })).toBeUndefined()
  expect(agent({ subagent_type: 'junkd:orch-ops' })).toBeUndefined()
  expect(agent({ subagent_type: 'junkd:implementer', model: 'opus' })).toBeUndefined()
  expect(agent({ subagent_type: 'junkd:implementer', model: 'sonnet' })).toBeUndefined()
  expect(agent({ subagent_type: 'junkd:implementer', model: 'haiku' })).toBeUndefined()
  expect(agent({ model: 'fable' })).toMatch(/needs the user's ask and allow_fable_agents on/)
  // allow_fable_agents (the user asked): an explicit fable or Fable id passes; a fork, inherit or no model still don't
  const allowed = (args: Record<string, unknown>) =>
    orchGuard(main('Agent', { prompt: 'p', description: 'd', ...args }), st(), { ...on_, allow_fable_agents: true })
  for (const args of [{ model: 'fable' }, { model: ' Fable ' }, { subagent_type: 'junkd:implementer', model: FABLE }])
    expect(allowed(args), JSON.stringify(args)).toBeUndefined()
  for (const args of [{ subagent_type: 'fork' }, { subagent_type: 'fork', model: 'fable' }, { model: 'inherit' }, {}])
    expect(allowed(args), JSON.stringify(args)).toMatch(/Set model: opus\|sonnet\|haiku/)
})

test('agent.spawn: a fork, or a model resolving to a Fable, is refused on a Fable main loop', () => {
  const spawn = (args: Partial<Parameters<typeof orchSpawn>[0]>, o: OrchValues = on_) =>
    orchSpawn({ fork: false, subagentType: 'general-purpose', parentModel: FABLE, ...args }, o)
  expect(spawn({ fork: true, subagentType: 'fork' })).toMatch(/would run on the main loop's model \(a fork\)/)
  expect(spawn({})).toMatch(/would run on claude-fable-5-1/) // no model: the parent's
  expect(spawn({ model: 'inherit' })).toMatch(/would run on claude-fable-5-1/)
  expect(spawn({ model: 'fable' })).toMatch(/would run on fable/)
  expect(spawn({ subagentType: 'junkd:implementer', model: 'fable' })).toMatch(/would run on fable/)
  expect(spawn({ model: 'opus' })).toBeUndefined()
  expect(spawn({ subagentType: 'junkd:implementer' })).toBeUndefined() // pinned in its frontmatter
  expect(spawn({ subagentType: 'orch:implementer' })).toMatch(/would run on claude-fable-5-1/) // the old prefix: no junkd type
  expect(spawn({ subagentType: 'junkd:implementer', model: 'inherit' })).toMatch(/would run on claude-fable-5-1/) // inherit = the parent's
  expect(spawn({ parentAgentId: 'a1' })).toBeUndefined() // a subagent's own spawn
  expect(spawn({}, { ...on_, guard: 'off' })).toBeUndefined()
  expect(spawn({ parentModel: OPUS })).toBeUndefined() // fable guard, Opus main loop
  expect(spawn({ fork: true, subagentType: 'fork', parentModel: OPUS }, { ...on_, guard: 'always' })).toMatch(/a fork/)
  expect(spawn({ parentModel: OPUS, model: 'fable' }, { ...on_, guard: 'always' })).toMatch(/would run on fable/)
  // allow_fable_agents: a Fable given explicitly passes; the parent's (no model, inherit) or a fork still doesn't
  const allow = { ...on_, allow_fable_agents: true }
  expect(spawn({ model: 'fable' }, allow)).toBeUndefined()
  expect(spawn({ subagentType: 'junkd:implementer', model: FABLE }, allow)).toBeUndefined()
  expect(spawn({}, allow)).toMatch(/would run on claude-fable-5-1/)
  expect(spawn({ model: 'inherit' }, allow)).toMatch(/would run on claude-fable-5-1/)
  expect(spawn({ fork: true, subagentType: 'fork', model: 'fable' }, allow)).toMatch(/a fork/)
})

test('SendMessage: reviewers are always fresh, an implementer over the cap is replaced, an unknown target is refused', () => {
  const send = main('SendMessage', { to: 'a1', message: 'fix' })
  for (const type of ['verify-coordinator', 'junkd:verify-coordinator', 'junkd:ui-reviewer', 'ui-reviewer']) {
    expect(orchGuard(send, st({ agent: { type } }), on_), type).toMatch(/reviewers are always fresh: spawn a new one/)
  }
  expect(orchGuard(send, st({ agent: { type: 'junkd:implementer-x' } }), on_)).toBeUndefined() // no reviewer by its name
  expect(orchGuard(send, st({ agent: { type: 'junkd:ui-reviewer-x' } }), on_)).toBeUndefined()
  // test-planner is a reviewer too, bare and junkd:-prefixed; its name inside another type are not
  for (const type of ['test-planner', 'junkd:test-planner'])
    expect(orchGuard(send, st({ agent: { type } }), on_), type).toMatch(new RegExp(`^${PREFIX.replace(/[()]/g, '\\$&')} ${type.replace(/^junkd:/, '')} is a reviewer, and reviewers are always fresh`))
  for (const type of ['junkd:implementer', 'implementer', 'junkd:test-planner-x', 'test-plannerx', 'xtest-planner', 'junkd:test-runner', 'other:test-planner', 'orch:test-planner'])
    expect(orchGuard(send, st({ agent: { type } }), on_), type).toBeUndefined()
  expect(orchGuard(send, st({ agent: { type: 'junkd:implementer', tokens: 450_000 } }), on_)).toMatch(
    /implementer context 450k exceeds cap 400k: spawn a fresh implementer, hand it `git diff <base>...<branch>` and why previous rounds failed/,
  )
  // the exact bound: at the cap passes, one token over is refused
  expect(orchGuard(send, st({ agent: { type: 'junkd:implementer', tokens: 400_000 } }), on_)).toBeUndefined()
  expect(orchGuard(send, st({ agent: { type: 'junkd:implementer', tokens: 400_001 } }), on_)).toMatch(/implementer context 400k exceeds cap 400k/)
  expect(orchGuard(send, st({ agent: { type: 'junkd:implementer', tokens: 300_000 } }), on_)).toBeUndefined()
  expect(orchGuard(send, st({ agent: { tokens: 300_000 } }), { ...on_, implementer_ctx_k: 250 })).toMatch(/exceeds cap 250k/)
  expect(orchGuard(send, st({ agent: { type: 'general-purpose' } }), on_)).toBeUndefined()
  expect(orchGuard(main('SendMessage', { to: UNKNOWN }), st({ agent: null }), on_)).toBe(`${PREFIX} no agent "${UNKNOWN}" is known (not in the agent list, no SubagentStop record). Spawn a fresh agent.`)
})

test('T35: SendMessage to a peer session, main or a protocol reply passes in every active mode; only an unknown subagent id is refused', () => {
  const send = (to: string) => main('SendMessage', { to, message: 'hello' })
  for (const [guard, model] of [['fable', FABLE], ['always', FABLE], ['always', OPUS]] as const) {
    const o = { ...on_, guard }
    for (const to of ['HANDON', 'HANDON [69f752]', 'main', 'shutdown_response', 'claude-5-peer [x] [y]', 'peer@team', 'a000000000000000x', 'xa000000000000000', 'a000000000000000 [x] y', 'b000000000000000', 'a00000000000000g', 'a00000000000000'])
      expect(orchGuard(send(to), st({ model, agent: null }), o), `${guard} ${to}`).toBeUndefined()
    for (const to of [UNKNOWN, `${UNKNOWN} [69f752]`, ` ${UNKNOWN}\n`, `${UNKNOWN.toUpperCase()}`, ` ${UNKNOWN} [69f752] `, 'a0123456789abcdef', 'a0123456789abcdef0123'])
      expect(orchGuard(send(to), st({ model, agent: null }), o), `${guard} ${to}`).toMatch(/^Orchestrator mode \(orch\): no agent "[^]*" is known \(not in the agent list, no SubagentStop record\)\. Spawn a fresh agent\.$/)
    // the tools of the inbox
    for (const tool of ['ReadNotifications', 'ListAgents']) expect(orchGuard(main(tool), st({ model, agent: null }), o), `${guard} ${tool}`).toBeUndefined()
  }
  // a known subagent keeps its rules, whatever its id looks like
  expect(orchGuard(send(UNKNOWN), st({ agent: { type: 'junkd:ui-reviewer' } }), on_)).toMatch(/ui-reviewer is a reviewer/)
})

test('T35: a peer session absent from the agent list passes SendMessage by name, with or without " [ref]"; an unknown subagent id is still refused', async ($, on) => {
  const rec = world(on)
  await start($)
  const send = (to: string) => $.tool.call({ tool: 'SendMessage', to, message: 'ping' })
  rec.agents = [{ id: 'imp1', type: 'junkd:implementer', name: 'impl' }]
  expect(denial(await send('HANDON'))).toBeUndefined()
  expect(denial(await send('HANDON [69f752]'))).toBeUndefined()
  expect(denial(await send('main'))).toBeUndefined()
  expect(denial(await send(UNKNOWN))).toMatch(/no agent "a000000000000000" is known \(not in the agent list, no SubagentStop record\)\. Spawn a fresh agent\./)
  expect(denial(await send(`${UNKNOWN} [69f752]`))).toMatch(/no agent/)
  expect(denial(await $.tool.call({ tool: 'ReadNotifications' }))).toBeUndefined()
  expect(denial(await $.tool.call({ tool: 'ListAgents' }))).toBeUndefined()
})

test('T35: a work tool carrying a peer-looking `to` is still denied in every active mode', () => {
  for (const [guard, model] of [['fable', FABLE], ['always', FABLE], ['always', OPUS]] as const) {
    const o = { ...on_, guard }
    for (const [tool, args] of [['Bash', { command: 'git push' }], ['Monitor', { command: 'git push' }], ['Edit', {}], ['WebFetch', {}], ['Grep', {}], ['mcp__atlassian__getJiraIssue', {}]] as const)
      for (const to of ['HANDON', 'HANDON [69f752]', 'main'])
        expect(orchGuard(main(tool, { ...args, to }), st({ model, agent: null }), o), `${guard} ${tool} ${to}`).toMatch(new RegExp(`^${PREFIX.replace(/[()]/g, '\\$&')} .*${tool === 'Monitor' ? 'Monitor' : tool}`))
  }
})

test('T35: a recipient is trimmed and its id read in lower case, so a known subagent cannot pass as a peer', async ($, on) => {
  const rec = world(on)
  await start($)
  const send = (to: string) => $.tool.call({ tool: 'SendMessage', to, message: 'ping' })
  const ID = 'a1b2c3d4e5f60718'
  rec.agents = [{ id: ID, type: 'junkd:ui-reviewer', name: 'rev' }, { id: 'imp1', type: 'junkd:implementer', name: 'impl' }]
  for (const to of [' rev', 'rev\n', '\trev [x1] ', 'rev   [x1]', ` ${ID}`, `${ID}\n`, ID.toUpperCase(), ` ${ID.toUpperCase()} [x1]`])
    expect(denial(await send(to)), JSON.stringify(to)).toMatch(/ui-reviewer is a reviewer/)
  // a stopped agent's record answers by the same normalised id
  rec.files[`${RECORDS}/${SID}/a0f0e0d0c0b0a090.json`] = record('junkd:implementer', 450_000)
  for (const to of ['a0f0e0d0c0b0a090', ' a0F0E0D0C0B0A090\n', 'a0f0e0d0c0b0a090 [x1] '])
    expect(denial(await send(to)), JSON.stringify(to)).toMatch(/exceeds cap 400k/)
  // still unknown, still refused, whatever the spelling; a peer name stays a peer
  for (const to of [` ${UNKNOWN}\n`, UNKNOWN.toUpperCase(), ` ${UNKNOWN} [x1] `])
    expect(denial(await send(to)), JSON.stringify(to)).toMatch(/no agent/)
  expect(denial(await send(' HANDON \n'))).toBeUndefined()
})

test('settings: defaults for missing or wrong types, the number rows clamped to their bounds at load', () => {
  applyOrchSettings({})
  expect({ ...O }).toEqual({ enabled: true, guard: 'fable', allow_fable_agents: false, implementer_ctx_k: 400, ui_review: true, monitor_pr: false, inject_rules: true, rounds: 3, claude_md: false, watchdog: true, idle_stop: true, idle_stop_minutes: 10, stall_minutes: 15, dashboard_refresh: 30, dashboard_window_h: 24, auto_merge: false, merge_method: 'merge', auto_merge_allow_pm_review: false, delegate_tools: DEFAULT_DELEGATE_TOOLS, concurrency_budgets: '', ...ORCH_MODEL_DEFAULTS })
  applyOrchSettings({ enabled: false, guard: 'always', implementer_ctx_k: 5000, allow_fable_agents: true, ui_review: false, monitor_pr: true, inject_rules: false, rounds: 99, claude_md: true, watchdog: false, idle_stop: false, idle_stop_minutes: 121, stall_minutes: 500, auto_merge: true, merge_method: 'squash', auto_merge_allow_pm_review: true, delegate_tools: 'mcp__a__One, mcp__b__Two', concurrency_budgets: 'native=3, relay:deepseek-41-flash=2', model_implement: 'sonnet', model_implement_critical: 'opus', model_implement_fix: 'relay:deepseek-41-flash', model_verify: 'Gemini Helium (High)', model_ops: 'relay:mistral-nano' })
  expect({ ...O }).toEqual({ enabled: false, guard: 'always', allow_fable_agents: true, implementer_ctx_k: 1000, ui_review: false, monitor_pr: true, inject_rules: false, rounds: 10, claude_md: true, watchdog: false, idle_stop: false, idle_stop_minutes: 120, stall_minutes: 120, dashboard_refresh: 30, dashboard_window_h: 24, auto_merge: true, merge_method: 'squash', auto_merge_allow_pm_review: true, delegate_tools: 'mcp__a__One,mcp__b__Two', concurrency_budgets: 'native=3,relay:deepseek-41-flash=2', ...ORCH_MODEL_DEFAULTS, model_implement: 'sonnet', model_implement_critical: 'opus', model_implement_fix: 'relay:deepseek-41-flash', model_verify: 'Gemini Helium (High)', model_ops: 'relay:mistral-nano' })
  applyOrchSettings({ enabled: 'yes', guard: 'sometimes', implementer_ctx_k: 10.4, allow_fable_agents: 'yes', ui_review: 'no', monitor_pr: 'on', inject_rules: 1, rounds: 0, claude_md: 'true', watchdog: 'on', idle_stop: 1, idle_stop_minutes: 0, stall_minutes: 'x', auto_merge: 'on', merge_method: 'fast-forward', auto_merge_allow_pm_review: 1, delegate_tools: 42, concurrency_budgets: 'native=0', model_implement: 'opus; rm -rf /', model_implement_critical: 'relay:bad name', model_implement_fix: '$(id)', model_verify: 123 })
  expect({ ...O }).toEqual({ enabled: false, guard: 'fable', allow_fable_agents: false, implementer_ctx_k: 50, ui_review: false, monitor_pr: false, inject_rules: false, rounds: 1, claude_md: false, watchdog: false, idle_stop: false, idle_stop_minutes: 1, stall_minutes: 15, dashboard_refresh: 30, dashboard_window_h: 24, auto_merge: false, merge_method: 'merge', auto_merge_allow_pm_review: false, delegate_tools: DEFAULT_DELEGATE_TOOLS, concurrency_budgets: '', ...ORCH_MODEL_DEFAULTS })
  // claude_md at load, one assertion per value: only a JSON true is on (the default is off)
  for (const [v, want] of [[true, true], [undefined, false], [false, false], ['true', false], ['on', false], [1, false], [null, false]] as const) {
    applyOrchSettings(v === undefined ? {} : { claude_md: v })
    expect(O.claude_md, String(v)).toBe(want)
  }
  // enabled at load, one assertion per value: only a JSON true or nothing is on
  for (const [v, want] of [[true, true], [undefined, true], [false, false], ['true', false], [1, false], [null, false]] as const) {
    applyOrchSettings(v === undefined ? {} : { enabled: v })
    expect(O.enabled, String(v)).toBe(want)
  }
  applyOrchSettings({ guard: 'off', implementer_ctx_k: '600', rounds: '2' })
  expect({ ...O }).toMatchObject({ guard: 'off', implementer_ctx_k: 600, rounds: 2 })
  applyOrchSettings({})
})

test('settings: before any load the auto-merge rows are off and the method is merge', () => {
  expect(O_AT_IMPORT).toMatchObject({ auto_merge: false, merge_method: 'merge', auto_merge_allow_pm_review: false })
})

test('settings: the auto-merge rows at load are off unless a JSON true says so; merge_method is one of three, else merge', () => {
  // each switch on its own, one assertion per value: missing, null, 0, 1, "true", "on" and the rest are off
  for (const key of ['auto_merge', 'auto_merge_allow_pm_review'] as const) {
    for (const [v, want] of [[true, true], [undefined, false], [null, false], [false, false], [0, false], [1, false], ['true', false], ['on', false], ['TRUE', false], [[true], false], [{}, false]] as const) {
      applyOrchSettings(v === undefined ? {} : { [key]: v })
      expect(O[key], `${key} ${JSON.stringify(v)}`).toBe(want)
      expect(O[key === 'auto_merge' ? 'auto_merge_allow_pm_review' : 'auto_merge'], `${key} ${JSON.stringify(v)} leaves the other off`).toBe(false)
    }
  }
  for (const [v, want] of [['squash', 'squash'], ['merge', 'merge'], ['rebase', 'rebase'], [' Rebase ', 'rebase'], ['SQUASH', 'squash'], [undefined, 'merge'], [null, 'merge'], ['', 'merge'],
    ['squash --admin', 'merge'], ['merge; x', 'merge'], ['fast-forward', 'merge'], [true, 'merge'], [1, 'merge'], [['squash'], 'merge']] as const) {
    applyOrchSettings(v === undefined ? {} : { merge_method: v })
    expect(O.merge_method, JSON.stringify(v)).toBe(want)
  }
  for (const [v, want] of [
    ['', ''], ['   ', ''], ['[]', ''], [[], ''],
    ['mcp__relay__WorkerStart', 'mcp__relay__WorkerStart'],
    [DEFAULT_DELEGATE_TOOLS, DEFAULT_DELEGATE_TOOLS],
    [JSON.stringify(RELAY_TOOLS), DEFAULT_DELEGATE_TOOLS],
    [' mcp__a__One , mcp__b__Two , mcp__a__One ', 'mcp__a__One,mcp__b__Two'],
    ['[" mcp__a__One ", "mcp__b__Two", "mcp__a__One"]', 'mcp__a__One,mcp__b__Two'],
    [['mcp__a__One', 'mcp__b__Two', 'mcp__a__One'], 'mcp__a__One,mcp__b__Two'],
    [undefined, DEFAULT_DELEGATE_TOOLS], [null, DEFAULT_DELEGATE_TOOLS], [123, DEFAULT_DELEGATE_TOOLS], [true, DEFAULT_DELEGATE_TOOLS],
    [{}, DEFAULT_DELEGATE_TOOLS], ['mcp__*', DEFAULT_DELEGATE_TOOLS], ['bad name', DEFAULT_DELEGATE_TOOLS],
    ['[broken', DEFAULT_DELEGATE_TOOLS], ['["bad name"]', DEFAULT_DELEGATE_TOOLS], ['["ok", 42]', DEFAULT_DELEGATE_TOOLS],
    [['ok', 42], DEFAULT_DELEGATE_TOOLS], [[""], DEFAULT_DELEGATE_TOOLS], [',', DEFAULT_DELEGATE_TOOLS],
  ] as const) {
    applyOrchSettings(v === undefined ? {} : { delegate_tools: v })
    expect(O.delegate_tools, JSON.stringify(v)).toBe(want)
  }
  applyOrchSettings({})
})

test('coerce: one check for every write path; the exact bounds of the number rows, one assertion per spelling', () => {
  for (const v of ['fable', 'always', 'off', ' Always ', 'OFF']) expect(coerce('guard', v).value, v).toBe(v.trim().toLowerCase())
  for (const v of ['sometimes', '', 1, true]) expect(coerce('guard', v).error, String(v)).toMatch(/not a valid guard/)
  for (const [n, ok] of [[50, true], [1000, true], [49, false], [1001, false], [-5, false], [400.5, false]] as const)
    expect(coerce('implementer_ctx_k', n).error === undefined, String(n)).toBe(ok)
  for (const [n, ok] of [[1, true], [10, true], [0, false], [11, false], [2.5, false]] as const)
    expect(coerce('rounds', n).error === undefined, String(n)).toBe(ok)
  expect(coerce('rounds', '4').value).toBe(4)
  for (const v of ['abc', '', ' ', null, undefined, true]) expect(coerce('rounds', v).error, String(v)).toMatch(/not a valid rounds/)
  for (const v of [true, 'true', 'on']) expect(coerce('ui_review', v).value, String(v)).toBe(true)
  for (const v of [true, 'true', 'on']) expect(coerce('monitor_pr', v).value, String(v)).toBe(true)
  for (const v of [false, 'false', 'off', 'yes', 1, '']) expect(coerce('monitor_pr', v).value, String(v)).toBe(false)
  for (const v of [false, 'false', 'off', 'yes', 1, 'maybe']) expect(coerce('inject_rules', v).value, String(v)).toBe(false)
  for (const v of [true, 'true', 'on']) expect(coerce('enabled', v).value, String(v)).toBe(true)
  for (const v of [false, 'false', 'off', 'yes', 1, '']) expect(coerce('enabled', v).value, String(v)).toBe(false)
  for (const v of [true, 'true', 'on']) expect(coerce('claude_md', v).value, String(v)).toBe(true)
  for (const v of [false, 'false', 'off', 'yes', 1, '']) expect(coerce('claude_md', v).value, String(v)).toBe(false)
  for (const key of ['auto_merge', 'auto_merge_allow_pm_review'] as const) {
    for (const v of [true, 'true', 'on']) expect(coerce(key, v).value, `${key} ${String(v)}`).toBe(true)
    for (const v of [false, 'false', 'off', 'yes', 1, '', null]) expect(coerce(key, v).value, `${key} ${String(v)}`).toBe(false)
  }
  for (const v of ['squash', 'merge', 'rebase', ' Squash ', 'REBASE']) expect(coerce('merge_method', v).value, v).toBe(v.trim().toLowerCase())
  for (const v of ['fast-forward', 'squash --admin', '', ' ', 1, true, null, ['merge']]) expect(coerce('merge_method', v).error, String(v)).toMatch(/not a valid merge_method \(squash, merge or rebase\)/)
  for (const [v, want] of [
    ['', ''], ['   ', ''], ['[]', ''], [[], ''],
    ['mcp__relay__WorkerStart', 'mcp__relay__WorkerStart'],
    [DEFAULT_DELEGATE_TOOLS, DEFAULT_DELEGATE_TOOLS],
    ['my-server.tool_1', 'my-server.tool_1'],
    [' mcp__a__One , mcp__b__Two , mcp__a__One ', 'mcp__a__One,mcp__b__Two'],
    ['mcp__a__One, ', 'mcp__a__One'],
    ['["mcp__a__One", " mcp__b__Two ", "mcp__a__One"]', 'mcp__a__One,mcp__b__Two'],
    [['mcp__a__One', 'mcp__b__Two', 'mcp__a__One'], 'mcp__a__One,mcp__b__Two'],
  ] as const) {
    const c = coerce('delegate_tools', v)
    expect(c.error, JSON.stringify(v)).toBeUndefined()
    expect(c.value, JSON.stringify(v)).toBe(want)
  }
  for (const v of ['mcp__*', 'bad name', 'a/b', 'a\tb', 'mcp__a\x00', ',', ', ,', '[broken', '{"a":1}', '["bad name"]', '["ok", 42]', '["ok", ""]', '[""]', [''], ['bad name'], ['ok', 42], 123, true, false, null, undefined, {}]) {
    const c = coerce('delegate_tools', v)
    expect(c.value, JSON.stringify(v)).toBeUndefined()
    expect(c.error, JSON.stringify(v)).toMatch(/not a valid delegate_tools/)
  }
})

test("SCHEMA is settings.ts's orch rows, by field and in manifest order: enabled first, the guard and the merge method the choice rows", () => {
  expect(SCHEMA.map(f => f.key)).toEqual(['enabled', 'guard', 'allow_fable_agents', 'implementer_ctx_k', 'ui_review', 'monitor_pr', 'inject_rules', 'rounds', 'claude_md', 'dashboard_refresh', 'dashboard_window_h', 'watchdog', 'idle_stop', 'idle_stop_minutes', 'stall_minutes', 'auto_merge', 'merge_method', 'auto_merge_allow_pm_review', 'delegate_tools', ...ORCH_MODEL_FIELDS, 'concurrency_budgets'])
  expect(SCHEMA.map(f => ({ ...f, key: `orch_${f.key}` }))).toEqual(rowsOf('orch').map(({ group: _g, field: _f, ...f }) => f))
  expect(SCHEMA.filter(f => f.options).map(f => [f.key, f.options])).toEqual([['guard', ['fable', 'always', 'off']], ['merge_method', ['squash', 'merge', 'rebase']]])
  expect(SCHEMA.filter(f => f.key.startsWith('auto_merge') || f.key === 'merge_method').map(f => [f.key, f.default, f.main])).toEqual([['auto_merge', false, false], ['merge_method', 'merge', false], ['auto_merge_allow_pm_review', false, false]])
})

test('stage model validation: parseStageModel & coerce accept default/native/named/relay models and reject shell metacharacters', () => {
  for (const [raw, want] of [
    ['', 'default'],
    ['   ', 'default'],
    ['default', 'default'],
    ['DEFAULT', 'default'],
    ['opus', 'opus'],
    [' Sonnet ', 'sonnet'],
    ['haiku', 'haiku'],
    ['fable', 'fable'],
    ['inherit', 'inherit'],
    ['pro', 'pro'],
    ['flash', 'flash'],
    ['flash_lite', 'flash_lite'],
    ['Gemini Helium (High)', 'Gemini Helium (High)'],
    ['Gemini Helium (XHigh)', 'Gemini Helium (XHigh)'],
    ['Orchestrator (Neon)', 'Orchestrator (Neon)'],
    ['gemini-helium-high', 'gemini-helium-high'],
    ['claude-opus-5-5-high', 'claude-opus-5-5-high'],
    ['relay:deepseek-41-flash', 'relay:deepseek-41-flash'],
    ['relay:mistral-nano', 'relay:mistral-nano'],
  ] as const) {
    expect(parseStageModel(raw), raw).toBe(want)
    expect(coerce('model_implement', raw), raw).toEqual({ value: want })
  }
  for (const bad of [
    'opus; rm -rf /',
    '$(whoami)',
    '`id`',
    'opus | cat',
    'opus\nsonnet',
    '-leading-dash',
    'relay:',
    'relay:bad name',
    'relay:foo;bar',
    'RELAY:deepseek-41-flash',
    'a'.repeat(81),
    123,
    true,
    null,
    ['opus'],
  ]) {
    expect(parseStageModel(bad), String(bad)).toBeUndefined()
    const c = coerce('model_implement', bad)
    expect(c.error, String(bad)).toMatch(/not a valid model_implement/)
  }
})

test('concurrency budget validation: parseConcurrencyBudgets & coerce accept empty/none/default and unique pool caps in 1..64', () => {
  for (const [raw, want] of [
    ['', ''],
    ['   ', ''],
    ['none', ''],
    ['NONE', ''],
    ['default', ''],
    [' DEFAULT ', ''],
    ['native=1', 'native=1'],
    ['Native=64', 'native=64'],
    ['native=3, relay:deepseek-41-flash=2, relay:mistral-nano=2', 'native=3,relay:deepseek-41-flash=2,relay:mistral-nano=2'],
    ['relay:model.v1_2/a:b=02', 'relay:model.v1_2/a:b=2'],
  ] as const) {
    expect(parseConcurrencyBudgets(raw), raw).toBe(want)
    expect(coerce('concurrency_budgets', raw), raw).toEqual({ value: want })
  }
  for (const bad of [
    'native=0',
    'native=65',
    'native=-1',
    'native=+2',
    'native=1.5',
    'native=abc',
    'native=',
    'native',
    'native=2=3',
    'native=2,',
    ',native=2',
    'native=2,,relay:a=1',
    'opus=2',
    'RELAY:deepseek-41-flash=2',
    'relay:=2',
    'relay:bad name=2',
    'native=2,NATIVE=3',
    'relay:a=1,relay:a=2',
    'native=2\nrelay:a=1',
    123,
    true,
    null,
    ['native=2'],
  ]) {
    expect(parseConcurrencyBudgets(bad), String(bad)).toBeUndefined()
    const c = coerce('concurrency_budgets', bad)
    expect(c.error, String(bad)).toMatch(/not a valid concurrency_budgets/)
  }
})

test('enabled off: the guard holds nothing, whatever guard says; no spawn is refused; the .catch lets every call through', () => {
  const off: OrchValues = { ...on_, enabled: false }
  for (const guard of ['fable', 'always'] as const) {
    const o = { ...off, guard }
    expect(guardActive(FABLE, o), guard).toBe(false)
    expect(guardActive(OPUS, o), guard).toBe(false)
    expect(guardActive(FABLE, { ...o, enabled: true }), `${guard} on`).toBe(true) // the same rows, enabled: held
    for (const [tool, args] of [['Edit', {}], ['Bash', { command: 'git push' }], ['Read', { file_path: '/repo/src/a.ts' }],
      ['Write', { file_path: '/repo/src/a.ts' }], ['Agent', { subagent_type: 'fork' }], ['SendMessage', { to: 'x' }], ['CronCreate', { prompt: '/model opus' }]] as const)
      expect(orchGuard(main(tool, args), st({ exists: true, agent: null }), o), `${guard} ${tool}`).toBeUndefined()
    expect(orchSpawn({ fork: true, subagentType: 'fork', parentModel: FABLE }, o), guard).toBeUndefined()
    expect(orchSpawn({ fork: false, subagentType: 'general-purpose', parentModel: FABLE, model: 'fable' }, o), guard).toBeUndefined()
  }
  // orchCatchDeny reads the live settings (O): held only while enabled and guard is not off, and never for a subagent
  try {
    for (const [opts, agentId, want] of [
      [{}, undefined, true], [{ guard: 'always' }, undefined, true], [{}, 'a1', false], [{ guard: 'off' }, undefined, false],
      [{ enabled: false }, undefined, false], [{ enabled: false, guard: 'always' }, undefined, false], [{ enabled: true }, undefined, true],
    ] as const) {
      applyOrchSettings(opts)
      const deny = orchCatchDeny(agentId)
      expect(deny, `${JSON.stringify(opts)} ${agentId}`).toBe(want ? `${PREFIX} guard error` : undefined)
    }
  } finally {
    applyOrchSettings({})
  }
})

test('transcriptTokens: the last usage record, its last iteration, input + cache-write + cache-read', () => {
  const line = (usage: unknown) => JSON.stringify({ message: { usage } })
  expect(transcriptTokens('')).toBeUndefined()
  expect(transcriptTokens('{"type":"user"}\nnot json "usage"\n')).toBeUndefined()
  expect(transcriptTokens([line({ input_tokens: 1, cache_read_input_tokens: 2 }), line({ input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 999 })].join('\n'))).toBe(60)
  expect(transcriptTokens(line({ iterations: [{ input_tokens: 1 }, { input_tokens: 5, cache_read_input_tokens: 5 }], input_tokens: 100 }))).toBe(10)
  expect(transcriptTokens(`${line({ input_tokens: 7 })}\n{"message":{"usage":"x"}}\n{broken "usage"`)).toBe(7) // a later bad line is skipped
})

test('every denial family starts with the prefix', () => {
  const s = st({ exists: true, agent: null })
  const texts = [
    orchGuard(main('Edit'), s, on_), orchGuard(main('mcp__x__y'), s, on_),
    orchGuard(main('Read', { file_path: '/repo/a.ts' }), s, on_),
    orchGuard(main('Write', { file_path: '/repo/a.ts' }), s, on_),
    orchGuard(main('Write', { file_path: 'rel.md' }), s, on_),
    orchGuard(main('Read', { file_path: '~/x.md' }), s, on_),
    orchGuard(main('Read', { file_path: `${SCRATCH}/r.md` }), st({ placed: null }), on_),
    orchGuard(main('Write', { file_path: `${SCRATCH}/r.md` }), st({ placed: null }), on_),
    orchGuard(main('CronCreate', { prompt: '/model opus' }), s, on_),
    orchGuard(main('ScheduleWakeup', { prompt: '/model opus' }), s, on_),
    orchGuard(main('Bash', { command: 'git push' }), s, on_),
    orchGuard(main('Monitor', { command: 'git push' }), s, on_),
    orchGuard(main('Agent', { subagent_type: 'fork' }), s, on_),
    orchGuard(main('Agent', { model: 'fable' }), s, on_),
    orchGuard(main('SendMessage', { to: UNKNOWN }), s, on_),
    orchGuard(main('SendMessage', { to: 'x' }), st({ agent: { type: 'ui-reviewer' } }), on_),
    orchGuard(main('SendMessage', { to: 'x' }), st({ agent: { type: 'junkd:implementer', tokens: 900_000 } }), on_),
    orchSpawn({ fork: true, subagentType: 'fork', parentModel: FABLE }, on_),
    orchSpawn({ fork: false, subagentType: 'general-purpose', parentModel: FABLE }, on_),
  ]
  expect(texts.length).toBe(19)
  for (const t of texts) expect(t).toMatch(/^Orchestrator mode \(orch\): \S/)
})

// ------------------------------------------------------------------ the module

type Agent = { id: string; type: string; name?: string }
const SURFACES = ['terminal', 'desktop'] as const
type Surface = (typeof SURFACES)[number]
const PANE = {
  component: 'Pane',
  requestId: 'orch',
  props: { title: 'orch', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const
// The plugin's root as the module sees it ($.plugin.root): this file's folder is its hooks/.
const ROOT = String((import.meta as unknown as { dir: string }).dir).replace(/\/hooks\/?$/, '')
const OFF_FLAG = `${CFG}/junkd/orch-off`
const SID = 'sess-1'
// Where scripts/orch-agent-stop.sh leaves an agent's SubagentStop record, as it spells it: {type, tokens} on one line.
const RECORDS = `${CFG}/junkd/orch/_agents`
const record = (type: unknown, tokens: unknown) => `${JSON.stringify({ type, tokens })}\n`
const RULES_FLAG = `${CFG}/junkd/orch-rules-off`
const CLAUDE_MD = `${ROOT}/scripts/orch-claude-md.sh` // the plugin-root link setup.sh's copy sits behind

function world(on: On) {
  const env: Record<string, string> = { HOME: '/home/u', CLAUDE_CONFIG_DIR: CFG }
  const files: Record<string, string> = {}
  const store: Record<string, unknown> = {}
  const rec = { model: FABLE as string | undefined, agents: [] as Agent[], files, toasts: [] as string[], env,
    links: {} as Record<string, string>, dangling: {} as Record<string, string[]>, nowhere: [] as string[], envFails: false,
    config: [] as { key: string; value: unknown }[], opened: [] as string[], focus: [] as (true | undefined)[], closed: [] as string[], runs: [] as string[][],
    toolCalls: [] as string[],
    existsFails: false, writeFails: false, notPlaced: false, dirs: [] as string[], // dirs: folders that exist (fs.exists true, stat kind dir)
    focused: [] as string[], unfocused: [] as string[], // the panes $.ui.panes lists, placed and shown, holding the keys or not (none by default)
    cwd: '/tmp' as string, cwdFails: false, git: {} as Record<string, string>, gitFails: [] as string[], // git: a cwd's `rev-parse --show-toplevel`; any other cwd is in no repo; gitFails: the cwds where it exits 128 with that stdout anyway
    sid: SID as string | undefined, // the session id ($.session.id); undefined: it throws
    // the CLAUDE.md script (claude_md): each run's env, what it answers, or that it cannot start
    inits: [] as (Record<string, string> | undefined)[], claudeMd: { exitCode: 0, stdout: '', stderr: '' }, claudeMdFails: false }
  on('env.get', (_$, e) => {
    if (rec.envFails) throw new Error('env unavailable')
    return { value: env[e.name] }
  })
  // A listed file, or a folder (a last name with no extension) outside /missing; realPath through `links` (applied
  // in order, so a chain of links resolves), and a link into /missing leads nowhere (stat follows it). `dangling`
  // names links to nothing per folder, as fs.list (an lstat) shows them.
  on('fs.stat', (_$, e) => {
    const p = e.path.length > 1 ? e.path.replace(/\/$/, '') : e.path
    if (rec.nowhere.includes(p)) return { value: { kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true } } // the engine's own shape
    const isFile = p in files && !rec.dirs.includes(p)
    const realPath = Object.entries(rec.links).reduce((q, [from, to]) => (q === from || q.startsWith(`${from}/`) ? to + q.slice(from.length) : q), p)
    if (!isFile && (/[^/]\.[A-Za-z0-9]+$/.test(p) || realPath.startsWith('/missing'))) throw new Error(`ENOENT ${p}`)
    return { value: { kind: isFile ? ('file' as const) : ('dir' as const), size: 0, mtimeMs: 0, isLink: false, realPath } }
  })
  on('fs.list', (_$, e) => ({
    value: (rec.dangling[e.path ?? ''] ?? []).map(name => ({ name, kind: 'other' as const, size: 0, mtimeMs: 0, isLink: true })),
  }))
  on('session.model', () => {
    if (rec.model === undefined) throw new Error('no model')
    return { value: rec.model }
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.id', () => {
    if (rec.sid === undefined) throw new Error('no session')
    return { value: rec.sid }
  })
  on('session.cwd', () => {
    if (rec.cwdFails) throw new Error('no cwd')
    return { value: rec.cwd }
  })
  // What the other features' starts and the /junkd set touch: no pane up, the bare /junkd registered, the handoff
  // loop's saved state (none: disarmed), no command listed.
  on('ui.panes', () => ({ value: [...rec.focused, ...rec.unfocused].map(id => ({ id, title: id, isShown: true, isFocused: rec.focused.includes(id), isPlaced: true })) }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('store.get', (_$, e) => ({ value: store[e.key] }))
  on('store.set', (_$, e) => { store[e.key] = e.value; return { value: undefined } })
  on('ui.toast', (_$, e) => { rec.toasts.push(e.text); return { value: undefined } })
  on('ui.open', (_$, e) => { rec.opened.push(e.id); rec.focus.push(e.focus); return { value: rec.notPlaced ? { isPlaced: false as const, reason: 'no room' } : { isPlaced: true as const } } })
  on('ui.close', (_$, e) => { rec.closed.push(e.id); return { value: undefined } })
  on('ui.focus', () => ({}))
  on('config.set', (_$, e) => { rec.config.push({ key: e.key, value: e.value }); return { value: e.value } })
  on('agent.list', () => ({ value: rec.agents.map(a => ({ description: '', status: 'completed' as const, ...a })) }))
  on('tool.call', (_$, e) => { rec.toolCalls.push(e.tool); return { result: 'ok', text: 'ok' } })
  on('fs.exists', (_$, e) => {
    if (rec.existsFails) throw new Error('EACCES')
    return { value: e.path in files || rec.dirs.includes(e.path) }
  })
  on('fs.read', (_$, e) => {
    if (!(e.path in files)) throw new Error('ENOENT')
    return { value: files[e.path]! }
  })
  on('fs.write', (_$, e) => {
    if (rec.writeFails) throw new Error('EROFS')
    files[e.path] = e.text
    return { value: undefined }
  })
  on('process.run', (_$, e) => {
    rec.runs.push([...e.argv])
    rec.inits.push(e.init?.env)
    if (e.argv[0] === CLAUDE_MD) {
      if (rec.claudeMdFails) throw new Error('EACCES')
      return { value: { ...rec.claudeMd, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'rm') delete files[e.argv.at(-1)!]
    if (e.argv[0] === 'git') {
      const top = rec.git[e.argv[2]!]
      const failed = top === undefined || rec.gitFails.includes(e.argv[2]!)
      return { value: { exitCode: failed ? 128 : 0, stdout: top === undefined ? '' : `${top}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('classic.SubagentStop', () => ({}))
  // The engine's own drawing where the mod passes.
  on('ui.render', ($, e) => $.ui.resolve(e).Box({ key: 'engine' }))
  return rec
}

const start = ($: Engine) => $.session.start({ cwd: '/tmp', surface: 'terminal', isInteractive: true })
// What session start itself ran, asserted and then cleared, so a test that counts the guard's calls starts at 0: the
// flag files removed (`orch-rules-off` among them) and the statusline set up.
function startedRuns(rec: ReturnType<typeof world>) {
  const rm = rec.runs.filter(r => r[0] === 'rm').map(r => r[3])
  expect(rm).toContain('/fake/claude/junkd/orch-rules-off')
  expect(rec.runs.filter(r => r[0] === 'git')).toEqual([])
  expect(rec.runs.length).toBe(rm.length + 1) // the removals and the statusline setup: nothing else
  rec.runs.splice(0)
}
const run = ($: Engine, command: string, args: string) =>
  $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
const orchCmd = ($: Engine, args: string) => run($, 'junkd:orch', args)
const junkdCmd = ($: Engine) => run($, 'junkd', '') // the /junkd set: junkd, handoff and orch as tabs
// What a denied call carries: `deny` for a plugin's call, the errored `text` for the engine's.
const denial = (r: unknown) => {
  const o = r as { deny?: string; isError?: boolean; text?: string }
  return o.deny ?? (o.isError ? o.text : undefined)
}
const edit = ($: Engine) => $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' })
const fetch = ($: Engine) => $.tool.call({ tool: 'WebFetch', url: 'https://x', prompt: 'p' })
const spawnOf = ($: Engine) => (e: Partial<Args<'agent.spawn'>>) => $.agent.spawn({ tool_use_id: 'tu1', prompt: 'p', description: 'd',
  subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: FABLE, background: true, fork: false, ...e })

// Another plugin beside junkd: `/frame <method> [json]` calls `$.junkd.<method>` (or `$.config.set` for `config`,
// the /config menu's own path) and answers what came back (an inline plugin closes over nothing, so the command
// carries the result out as text).
const FRAME: Plugin = {
  name: 'frame',
  register(on) {
    on('command.run', { command: 'frame' }, async ($, e) => {
      const [method = '', ...rest] = e.args.trim().split(/\s+/)
      const input = rest.length ? JSON.parse(rest.join(' ')) : undefined
      try {
        // The host lets a noun's method be called, never read, so "exists" means "answers a call".
        if (method === 'members') {
          const answered: string[] = []
          if (Array.isArray(await $.junkd.schema())) answered.push('schema')
          if (typeof (await $.junkd.get({ key: 'orch_rounds' })) === 'number') answered.push('get')
          if (typeof (await $.junkd.set({ key: 'orch_rounds', value: await $.junkd.get({ key: 'orch_rounds' }) })) === 'number') answered.push('set')
          await $.junkd.open({ pane: 'orch' })
          await $.junkd.open({ pane: 'orch' })
          answered.push('open')
          if (typeof (await $.junkd.orchGuardState()).active === 'boolean') answered.push('orchGuardState')
          return { text: JSON.stringify({ ok: answered }) }
        }
        if (method === 'schema') return { text: JSON.stringify({ ok: await $.junkd.schema() }) }
        if (method === 'get') return { text: JSON.stringify({ ok: await $.junkd.get(input) }) }
        if (method === 'set') return { text: JSON.stringify({ ok: await $.junkd.set(input) }) }
        if (method === 'open') return { text: JSON.stringify({ ok: await $.junkd.open(input ?? { pane: 'orch' }) }) }
        if (method === 'guardState') return { text: JSON.stringify({ ok: await $.junkd.orchGuardState() }) }
        if (method === 'config') return { text: JSON.stringify({ ok: await $.config.set(input) }) }
        // another plugin's own tool calls and spawns: the guard is for the model's, not these
        if (method === 'edit') return { text: JSON.stringify({ ok: await $.tool.call({ tool: 'Edit', file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }) }) }
        if (method === 'bash') return { text: JSON.stringify({ ok: await $.tool.call({ tool: 'Bash', command: 'git push --force' }) }) }
        if (method === 'spawn') return { text: JSON.stringify({ ok: await $.agent.spawn({ prompt: 'p', description: 'd', subagentType: 'general-purpose', model: 'fable' }) }) }
        return { text: JSON.stringify({ error: `no method ${method}` }) }
      } catch (err) {
        return { text: JSON.stringify({ error: String((err as Error).message ?? err) }) }
      }
    })
  },
}
const WITH_FRAME = { plugins: [FRAME] }
async function frame($: Engine, method: string, input?: unknown): Promise<unknown> {
  const args = input === undefined ? method : `${method} ${JSON.stringify(input)}`
  const r = (await run($, 'frame', args)) as { text?: string }
  const out = JSON.parse(r.text ?? '{}') as { ok?: unknown; error?: string }
  if (out.error !== undefined) throw new Error(out.error)
  return out.ok
}

test('AC8: the live model decides, so a /model switch counts at once; a subagent passes; always holds Opus; off never denies', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  expect(denial(await edit($))).toMatch(/^Orchestrator mode \(orch\): the main loop may not run Edit/)
  expect(denial(await $.tool.call({ tool: 'Read', file_path: `${SCRATCH}/r.md` }))).toBeUndefined()
  expect(denial(await $.tool.call({ tool: 'Write', file_path: '/repo/docs/new.md', content: '# x' }))).toBeUndefined() // new .md
  rec.files['/repo/docs/old.md'] = '# old'
  expect(denial(await $.tool.call({ tool: 'Write', file_path: '/repo/docs/old.md', content: '# x' }))).toMatch(/ask the user for a target path/)
  // A subagent's call carries its loop's agentId (ToolCallInput's AgentLoop), which $.tool.call's type leaves out.
  const sub = { tool: 'Edit', agentId: 'a1', file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' } as unknown as Parameters<Engine['tool']['call']>[0]
  expect(denial(await $.tool.call(sub))).toBeUndefined()
  rec.model = OPUS // /model switch: read live, no restart
  expect(denial(await edit($))).toBeUndefined()
  expect(await frame($, 'guardState')).toEqual({ active: false, model: OPUS })
  rec.model = FABLE
  expect(denial(await edit($))).toMatch(/may not run Edit/)
  expect(await frame($, 'guardState')).toEqual({ active: true, model: FABLE })

  await frame($, 'set', { key: 'orch_guard', value: 'always' })
  rec.model = OPUS
  expect(denial(await fetch($))).toMatch(/may not run WebFetch/)
  expect(await frame($, 'guardState')).toEqual({ active: true, model: OPUS })
  await frame($, 'set', { key: 'orch_guard', value: 'off' })
  expect(denial(await fetch($))).toBeUndefined()
  rec.model = FABLE
  expect(denial(await fetch($))).toBeUndefined()
  expect(denial(await edit($))).toBeUndefined()
  expect(await frame($, 'guardState')).toEqual({ active: false, model: FABLE })
  await frame($, 'set', { key: 'orch_guard', value: 'fable' })
  expect(denial(await fetch($))).toMatch(/may not run WebFetch/)
})

test("the task store: the session cwd's git toplevel is the repo whose .orch/ the main loop reads and writes; cached per cwd", async ($, on) => {
  const rec = world(on)
  await start($)
  startedRuns(rec)
  const read = (file_path: string) => $.tool.call({ tool: 'Read', file_path })
  const write = (file_path: string) => $.tool.call({ tool: 'Write', file_path, content: 'x' })
  const gitRuns = () => rec.runs.filter(r => r[0] === 'git')
  rec.files['/work/app/.orch/config.md'] = '---\n---\n'
  rec.files['/work/app/.orch/tasks/T-1.ts'] = 'x'
  // in no repo (git fails): no store
  rec.cwd = '/work/none'
  expect(denial(await read('/work/app/.orch/config.md'))).toMatch(/may not run Read/)
  expect(gitRuns()).toEqual([['git', '-C', '/work/none', 'rev-parse', '--show-toplevel']])
  // a cwd inside the repo: its toplevel's .orch/ passes, both spellings
  rec.cwd = '/work/app/src'
  rec.git['/work/app/src'] = '/work/app'
  expect(denial(await read('/work/app/.orch/config.md'))).toBeUndefined()
  rec.files['/work/app/.orch/tasks/T-1.md'] = '---\n---\n'
  expect(denial(await write('/work/app/.orch/tasks/T-1.md'))).toBeUndefined() // an existing .md: only the store lets it
  expect(denial(await write('/work/app/.orch/tasks/T-1.ts'))).toMatch(/may Write only/) // the store takes .md only
  expect(denial(await write('/work/app/.orch/config.md'))).toMatch(/may Write only/) // nor the existing config
  expect(denial(await read('/work/app/.orchard/config.md'))).toMatch(/may not run Read/)
  expect(denial(await read('/work/app/.orch/../src/a.ts'))).toMatch(/may not run Read/)
  expect(denial(await read('/work/other/.orch/config.md'))).toMatch(/may not run Read/)
  expect(gitRuns().length).toBe(2) // once per cwd, not per call
  // the repo is resolved like the path: a linked repo dir passes when both land inside it
  rec.links['/work/app'] = '/real/app'
  expect(denial(await read('/work/app/.orch/config.md'))).toBeUndefined()
  // the cwd moved (a /cd): asked again
  rec.cwd = '/work/none'
  expect(denial(await read('/work/app/.orch/config.md'))).toMatch(/may not run Read/)
  expect(gitRuns().length).toBe(2) // /work/none is cached as no repo
  // a git that fails is no repo, whatever it printed
  rec.cwd = '/work/broken'
  rec.git['/work/broken'] = '/work/app'
  rec.gitFails.push('/work/broken')
  expect(denial(await read('/work/app/.orch/config.md'))).toMatch(/may not run Read/)
})

test('the task store: no cwd (empty, or session.cwd failing) is no repo, and git is never asked about it', async ($, on) => {
  const rec = world(on)
  await start($)
  startedRuns(rec)
  rec.files['/work/app/.orch/config.md'] = '---\n---\n'
  rec.git[''] = '/work/app' // what a `git -C ''` (git's own cwd) would answer
  const read = () => $.tool.call({ tool: 'Read', file_path: '/work/app/.orch/config.md' })
  const gitRuns = () => rec.runs.filter(r => r[0] === 'git')
  rec.cwd = ''
  expect(denial(await read())).toMatch(/may not run Read/)
  expect(gitRuns()).toEqual([])
  rec.cwd = '/work/app'
  rec.cwdFails = true
  expect(denial(await read())).toMatch(/may not run Read/)
  expect(gitRuns()).toEqual([])
})

test("AC8: another plugin's $.tool.call and $.agent.spawn pass on a guarded Fable main loop; the engine's own are denied", WITH_FRAME, async ($, on) => {
  world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  expect(denial(await edit($))).toMatch(/may not run Edit/)
  expect(denial(await frame($, 'edit'))).toBeUndefined()
  expect(denial(await frame($, 'bash'))).toBeUndefined()
  expect((await frame($, 'spawn') as { deny?: string }).deny).toBeUndefined() // a Fable model the guard would refuse the model's own spawn
  expect((await spawnOf($)({ subagentType: 'fork', fork: true })).deny).toMatch(/a fork/)
})

test("AC8: with guard always, another plugin's spawn of a Fable model passes where the model's own is refused", { ...WITH_FRAME, options: { orch_guard: 'always' } }, async ($, on) => {
  world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  expect((await spawnOf($)({ parentModel: OPUS, model: 'fable' })).deny).toMatch(/would run on fable/)
  expect((await frame($, 'spawn') as { deny?: string }).deny).toBeUndefined()
})

test('a Read whose spelling is a root but which lands outside (handoffs linked out) is denied', async ($, on) => {
  const rec = world(on)
  await start($)
  expect(denial(await $.tool.call({ tool: 'Read', file_path: `${CFG}/handoffs/a.md` }))).toBeUndefined()
  rec.links[`${CFG}/handoffs`] = '/repo/src'
  expect(denial(await $.tool.call({ tool: 'Read', file_path: `${CFG}/handoffs/a.md` }))).toMatch(/may not run Read/)
})

test('ADHOC-7 (module): guarded main loop can Read plugin skills/ .md (including intra-skills link) and is denied on escapes, non-.md, Write and Edit', async ($, on) => {
  const rec = world(on)
  await start($)
  const read = (file_path: string) => $.tool.call({ tool: 'Read', file_path })
  const write = (file_path: string) => $.tool.call({ tool: 'Write', file_path, content: '# x' })
  const edit = (file_path: string) => $.tool.call({ tool: 'Edit', file_path, old_string: 'a', new_string: 'b' })

  for (const p of [
    `${ROOT}/skills/direction/commands/direction.md`,
    `${ROOT}/skills/orch/commands/orch.md`,
    `${ROOT}/skills/security-audit/commands/security-audit.md`,
  ]) {
    rec.files[p] = '# spec\n'
    expect(denial(await read(p)), p).toBeUndefined()
  }
  // Intra-skills symlink like skills/orch-init/commands -> ../orch/commands
  rec.links[`${ROOT}/skills/orch-init/commands`] = `${ROOT}/skills/orch/commands`
  rec.files[`${ROOT}/skills/orch/commands/init.md`] = '# init\n'
  rec.files[`${ROOT}/skills/orch-init/commands/init.md`] = '# init\n'
  expect(denial(await read(`${ROOT}/skills/orch-init/commands/init.md`))).toBeUndefined()

  // Escapes, non-.md, sibling prefix, plugin README, and .. traversal are denied
  rec.files[`${ROOT}/README.md`] = '# readme\n'
  rec.files[`${ROOT}/skills-evil/a.md`] = '# evil\n'
  rec.files[`${ROOT}/skills/orch/script.sh`] = '#!/bin/sh\n'
  rec.files['/repo/README.md'] = '# repo\n'
  rec.files[`${ROOT}/skills/orch/escape-repo.md`] = '# repo\n'
  rec.files[`${ROOT}/skills/orch/escape-readme.md`] = '# readme\n'
  rec.files[`${ROOT}/skills/orch/escape-script.md`] = '#!/bin/sh\n'
  rec.files[`${ROOT}/skills/ext/guide.md`] = '# guide\n'
  rec.links[`${ROOT}/skills/orch/escape-repo.md`] = '/repo/README.md'
  rec.links[`${ROOT}/skills/orch/escape-readme.md`] = `${ROOT}/README.md`
  rec.links[`${ROOT}/skills/orch/escape-script.md`] = `${ROOT}/skills/orch/script.sh`
  rec.links[`${ROOT}/skills/ext`] = '/repo/docs'
  for (const p of [
    `${ROOT}/README.md`,
    `${ROOT}/skills-evil/a.md`,
    `${ROOT}/skills/orch/script.sh`,
    `${ROOT}/skills/../README.md`,
    `${ROOT}/skills/orch/escape-repo.md`,
    `${ROOT}/skills/orch/escape-readme.md`,
    `${ROOT}/skills/orch/escape-script.md`,
    `${ROOT}/skills/ext/guide.md`,
    '/repo/README.md',
  ]) {
    expect(denial(await read(p)), p).toMatch(/this plugin's skills\/ \.md files/)
  }
  // Dangling symlink inside skills/ cannot be placed and is denied
  rec.dangling[`${ROOT}/skills/orch`] = ['dangling.md']
  expect(denial(await read(`${ROOT}/skills/orch/dangling.md`))).toMatch(/can't be placed/)

  // Symlinked plugin root: orchPlace resolves $.plugin.root alongside the file path
  rec.links[ROOT] = '/real/plugin'
  expect(denial(await read(`${ROOT}/skills/orch/commands/orch.md`))).toBeUndefined()
  expect(denial(await read(`${ROOT}/skills/orch-init/commands/init.md`))).toBeUndefined()
  expect(denial(await read(`${ROOT}/skills/orch/escape-readme.md`))).toMatch(/this plugin's skills\/ \.md files/)
  delete rec.links[ROOT]

  // Write and Edit stay denied on plugin skills/ .md files
  expect(denial(await write(`${ROOT}/skills/orch/commands/orch.md`))).toMatch(/may Write only/)
  expect(denial(await write(`${ROOT}/skills/orch/commands/new.md`))).toMatch(/may Write only/)
  expect(denial(await edit(`${ROOT}/skills/orch/commands/orch.md`))).toMatch(/may not run Edit/)
})

test('a named agent that left the list is still known by name through its record', async ($, on) => {
  const rec = world(on)
  await start($)
  rec.agents = [{ id: 'imp1', type: 'junkd:implementer', name: 'impl' }]
  rec.files['/t/imp1.jsonl'] = `${JSON.stringify({ message: { usage: { input_tokens: 500_000 } } })}\n`
  await $.classic.SubagentStop({ agent_id: 'imp1', agent_type: 'junkd:implementer', agent_transcript_path: '/t/imp1.jsonl', stop_hook_active: false })
  rec.agents = []
  expect(denial(await $.tool.call({ tool: 'SendMessage', to: 'impl', message: 'x' }))).toMatch(/exceeds cap 400k/)
  expect(denial(await $.tool.call({ tool: 'SendMessage', to: 'imp1', message: 'x' }))).toMatch(/exceeds cap 400k/)
})

test('a Write whose existence cannot be read is treated as existing: a new .md outside the roots is then denied', async ($, on) => {
  const rec = world(on)
  await start($)
  expect(denial(await $.tool.call({ tool: 'Write', file_path: '/repo/docs/new.md', content: '# x' }))).toBeUndefined()
  rec.existsFails = true
  expect(denial(await $.tool.call({ tool: 'Write', file_path: '/repo/docs/new.md', content: '# x' }))).toMatch(/may Write only/)
  expect(denial(await $.tool.call({ tool: 'Write', file_path: `${SCRATCH}/r.md`, content: '# x' }))).toBeUndefined() // a root needs no answer
})

test('a session start whose flag writes fail still starts', { options: { orch_inject_rules: false, orch_enabled: false } }, async ($, on) => {
  const rec = world(on)
  rec.writeFails = true
  await start($)
  expect(Object.keys(rec.files)).toEqual([])
})

test('a pane the surface could not place is not open: the next toggle opens again', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  rec.notPlaced = true
  await start($)
  await frame($, 'open')
  await frame($, 'open')
  expect(rec.opened).toEqual(['orch', 'orch'])
  expect(rec.closed).toEqual([])
})

test('the guard option the engine fills in from the manifest holds at load', { ...WITH_FRAME, options: { orch_guard: 'always' } }, async ($, on) => {
  const rec = world(on)
  rec.model = OPUS
  await start($)
  expect(denial(await edit($))).toMatch(/may not run Edit/)
  expect(await frame($, 'get', { key: 'orch_guard' })).toBe('always')
})

test('the auto-merge rows the engine fills in from the manifest hold at load: get answers them', { ...WITH_FRAME, options: { orch_auto_merge: true, orch_merge_method: 'rebase', orch_auto_merge_allow_pm_review: true } }, async ($, on) => {
  world(on)
  await start($)
  expect(await frame($, 'get', { key: 'orch_auto_merge' })).toBe(true)
  expect(await frame($, 'get', { key: 'orch_merge_method' })).toBe('rebase')
  expect(await frame($, 'get', { key: 'orch_auto_merge_allow_pm_review' })).toBe(true)
})

test('SendMessage target from the agent list or the SubagentStop record (type and transcript tokens)', { ...WITH_FRAME, options: { orch_implementer_ctx_k: 300 } }, async ($, on) => {
  const rec = world(on)
  await start($)
  const send = (to: string) => $.tool.call({ tool: 'SendMessage', to, message: 'fix the failing criteria' })
  rec.agents = [{ id: 'rev1', type: 'junkd:verify-coordinator' }, { id: 'imp1', type: 'junkd:implementer', name: 'impl' }, { id: 'ui1', type: 'ui-reviewer' }]
  expect(denial(await send('rev1'))).toMatch(/verify-coordinator is a reviewer, and reviewers are always fresh/)
  expect(denial(await send('ui1'))).toMatch(/ui-reviewer is a reviewer/)
  expect(denial(await send('imp1'))).toBeUndefined() // no record yet: tokens unknown
  const usage = (n: number) => `${JSON.stringify({ message: { usage: { input_tokens: n } } })}\n`
  rec.files['/t/imp1.jsonl'] = usage(320_000)
  await $.classic.SubagentStop({ agent_id: 'imp1', agent_type: 'junkd:implementer', agent_transcript_path: '/t/imp1.jsonl', stop_hook_active: false })
  expect(denial(await send('impl'))).toMatch(/implementer context 320k exceeds cap 300k/) // by name
  expect(denial(await send('imp1'))).toMatch(/exceeds cap 300k/) // by id
  expect(denial(await send('rev1 [123]'))).toMatch(/reviewers are always fresh/) // ListAgents' " [ref]" dropped
  rec.files['/t/gone.jsonl'] = usage(1000)
  await $.classic.SubagentStop({ agent_id: 'gone', agent_type: 'junkd:ui-reviewer', agent_transcript_path: '/t/gone.jsonl', stop_hook_active: false })
  expect(denial(await send('gone'))).toMatch(/reviewers are always fresh/) // not in the list: the record answers
  rec.files['/t/fixer.jsonl'] = usage(350_000)
  await $.classic.SubagentStop({ agent_id: 'fixer', agent_type: 'junkd:implementer', agent_transcript_path: '/t/fixer.jsonl', stop_hook_active: false })
  expect(denial(await send('fixer'))).toMatch(/exceeds cap 300k/)
  rec.files['/t/small.jsonl'] = usage(300_000) // at the cap: passes
  await $.classic.SubagentStop({ agent_id: 'small', agent_type: 'junkd:implementer', agent_transcript_path: '/t/small.jsonl', stop_hook_active: false })
  expect(denial(await send('small'))).toBeUndefined()
  await $.classic.SubagentStop({ agent_id: 'noread', agent_type: 'junkd:implementer', agent_transcript_path: '/t/none.jsonl', stop_hook_active: false })
  expect(denial(await send('noread'))).toBeUndefined() // an unreadable transcript: tokens unknown, the type known
  // an agent that stopped before the list named it: its record is by id, the list's name leads to it
  rec.files['/t/late.jsonl'] = usage(330_000)
  await $.classic.SubagentStop({ agent_id: 'late', agent_type: 'junkd:implementer', agent_transcript_path: '/t/late.jsonl', stop_hook_active: false })
  rec.agents.push({ id: 'late', type: 'junkd:implementer', name: 'latename' })
  expect(denial(await send('latename'))).toMatch(/exceeds cap 300k/)
  expect(denial(await send(UNKNOWN))).toMatch(/no agent "a000000000000000" is known/)
  expect(denial(await send('nobody'))).toBeUndefined() // a name nobody carries: a peer session, the engine's to resolve
  expect(denial(await send('../../x'))).toBeUndefined() // never read as a path
  await frame($, 'set', { key: 'orch_implementer_ctx_k', value: 400 })
  expect(denial(await send('fixer'))).toBeUndefined() // the cap is read live
})

test('T12 AC2: a record on disk alone caps, as after a module reload: by id and by name, its type and tokens', async ($, on) => {
  const rec = world(on)
  await start($)
  const send = (to: string) => $.tool.call({ tool: 'SendMessage', to, message: 'fix it' })
  // nothing stopped in this load (the in-memory map is empty): only the files the SubagentStop script wrote
  rec.files[`${RECORDS}/${SID}/imp9.json`] = record('junkd:implementer', 450_000)
  rec.files[`${RECORDS}/${SID}/impl-9.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('imp9'))).toMatch(/implementer context 450k exceeds cap 400k/)
  expect(denial(await send('impl-9'))).toMatch(/exceeds cap 400k/) // the name's own record
  expect(denial(await send('impl-9 [abc]'))).toMatch(/exceeds cap 400k/) // ListAgents' " [ref]" dropped
  // at the cap passes; a reviewer's record answers its type
  rec.files[`${RECORDS}/${SID}/at.json`] = record('junkd:implementer', 400_000)
  expect(denial(await send('at'))).toBeUndefined()
  rec.files[`${RECORDS}/${SID}/rev.json`] = record('junkd:test-planner', 10)
  expect(denial(await send('rev'))).toMatch(/test-planner is a reviewer/)
  // a listed agent's record is read by its id, whatever name the call used
  rec.agents = [{ id: 'lid', type: 'junkd:implementer', name: 'listed' }]
  rec.files[`${RECORDS}/${SID}/lid.json`] = record('junkd:implementer', 500_000)
  expect(denial(await send('listed'))).toMatch(/implementer context 500k exceeds cap 400k/)
  // the type the list gives wins over the record's
  rec.agents.push({ id: 'imp9', type: 'junkd:ui-reviewer' })
  expect(denial(await send('imp9'))).toMatch(/ui-reviewer is a reviewer/)
  // a record of another session is not this one's
  rec.files[`${RECORDS}/other-sess/a1b2c3d4e5f60718.json`] = record('junkd:implementer', 900_000)
  expect(denial(await send('a1b2c3d4e5f60718'))).toMatch(/no agent "a1b2c3d4e5f60718" is known/)
})

test('T12 AC2: the record file comes first, the in-memory record is the fallback; a file that does not hold a record is none', async ($, on) => {
  const rec = world(on)
  await start($)
  const send = (to: string) => $.tool.call({ tool: 'SendMessage', to, message: 'fix it' })
  const stopped = async (id: string, type: string, tokens: number) => {
    rec.files[`/t/${id}.jsonl`] = `${JSON.stringify({ message: { usage: { input_tokens: tokens } } })}\n`
    await $.classic.SubagentStop({ agent_id: id, agent_type: type, agent_transcript_path: `/t/${id}.jsonl`, stop_hook_active: false })
  }
  // the file beats the memory both ways
  await stopped('both', 'junkd:implementer', 1000)
  rec.files[`${RECORDS}/${SID}/both.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('both'))).toMatch(/implementer context 450k exceeds cap 400k/)
  await stopped('both2', 'junkd:implementer', 450_000)
  rec.files[`${RECORDS}/${SID}/both2.json`] = record('junkd:implementer', 1000)
  expect(denial(await send('both2'))).toBeUndefined()
  // a record of a type only (its transcript held no usage): the file stands, its tokens unknown
  await stopped('typed', 'junkd:implementer', 450_000)
  rec.files[`${RECORDS}/${SID}/typed.json`] = record('junkd:implementer', null)
  expect(denial(await send('typed'))).toBeUndefined()
  // no file, or one that holds no record: the memory answers
  await stopped('mem', 'junkd:implementer', 450_000)
  expect(denial(await send('mem'))).toMatch(/exceeds cap 400k/)
  for (const [i, text] of ['{not json', 'null', '5', '"x"', '{}', '{"type":5,"tokens":"450000"}', ''].entries()) {
    await stopped(`bad${i}`, 'junkd:verify-coordinator', 10)
    rec.files[`${RECORDS}/${SID}/bad${i}.json`] = text
    expect(denial(await send(`bad${i}`)), text).toMatch(/verify-coordinator is a reviewer/)
    // and with no memory either, nobody
    rec.files[`${RECORDS}/${SID}/a00000000000000${i}.json`] = text
    expect(denial(await send(`a00000000000000${i}`)), text).toMatch(/no agent "a00000000000000\d" is known/)
  }
  // a field of the wrong kind is dropped, the other kept: a type that is no string (an array reads as its text) or
  // tokens that are no number (a string compares as a number)
  rec.files[`${RECORDS}/${SID}/oddtype.json`] = record(['junkd:test-planner'], 450_000)
  expect(denial(await send('oddtype'))).toMatch(/implementer context 450k exceeds cap/)
  rec.files[`${RECORDS}/${SID}/oddtok.json`] = record('junkd:implementer', '450000')
  expect(denial(await send('oddtok'))).toBeUndefined()
})

test('T12 AC2: a session id or a target that is no plain id never leads to a file; no session id reads none', async ($, on) => {
  const rec = world(on)
  await start($)
  const send = (to: string) => $.tool.call({ tool: 'SendMessage', to, message: 'fix it' })
  // a target spelled as a path, or with a dot: never read
  rec.files[`${RECORDS}/${SID}/a.b.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('a.b'))).toBeUndefined() // not capped: the file was not read
  rec.files[`${RECORDS}/x.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send(`../x`))).toBeUndefined()
  // a session id that is no plain id
  rec.sid = 'a/b'
  rec.files[`${RECORDS}/a/b/imp.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('imp'))).toBeUndefined() // not capped: the file was not read
  rec.sid = '..'
  rec.files[`${RECORDS}/../imp.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('imp'))).toBeUndefined() // not capped: the file was not read
  // no session id (it throws): the folder of '' is not read
  rec.sid = undefined
  rec.files[`${RECORDS}//imp.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('imp'))).toBeUndefined() // not capped: the file was not read
  // the same file under a plain session id is read
  rec.sid = 'sess-2'
  rec.files[`${RECORDS}/sess-2/imp.json`] = record('junkd:implementer', 450_000)
  expect(denial(await send('imp'))).toMatch(/exceeds cap 400k/)
})

test('an unreadable model toasts once and the fable guard passes', async ($, on) => {
  const rec = world(on)
  await start($)
  expect(denial(await fetch($))).toMatch(/may not run WebFetch/)
  rec.model = undefined
  expect(denial(await fetch($))).toBeUndefined()
  expect(denial(await fetch($))).toBeUndefined()
  expect(rec.toasts).toEqual(['orch: the main-loop model could not be read, so the fable guard is off this session'])
})

test('guard always needs no model: an unreadable one still denies and nothing is toasted', { options: { orch_guard: 'always' } }, async ($, on) => {
  const rec = world(on)
  rec.model = undefined
  await start($)
  expect(denial(await fetch($))).toMatch(/may not run WebFetch/)
  expect(rec.toasts).toEqual([])
})

test('a Read or Write is placed first; through a link into loaded config, or unplaceable, it is denied', async ($, on) => {
  const rec = world(on)
  await start($)
  const write = (file_path: string) => $.tool.call({ tool: 'Write', file_path, content: '# x' })
  expect(denial(await write('/repo/docs/new.md'))).toBeUndefined()
  rec.links['/repo/link'] = '/home/u/.claude/skills'
  expect(denial(await write('/repo/link/pwn/notes.md'))).toMatch(/may Write only/)
  rec.links['/repo/cfglink'] = CFG
  expect(denial(await write('/repo/cfglink/agents/pwn.md'))).toMatch(/may Write only/)
  expect(denial(await write('/missing/dir/x.md'))).toMatch(/can't be placed/)
  expect(denial(await write('.claude/rules/pwn.md'))).toMatch(/use a plain absolute ASCII path/)
  rec.links['/repo/scratch'] = SCRATCH
  expect(denial(await $.tool.call({ tool: 'Read', file_path: '/repo/scratch/r.md' }))).toMatch(/may not run Read/) // its spelling isn't a root
  // a link that leads nowhere: Write would create its target (say ~/.claude/agents/x.md), so it can't be placed
  rec.dangling['/repo/docs'] = ['pwn.md']
  expect(denial(await write('/repo/docs/pwn.md'))).toMatch(/can't be placed .*a link to nothing/)
  expect(denial(await write('/repo/docs/PWN.md'))).toMatch(/can't be placed/) // case-blind, as macOS resolves it
  expect(denial(await write('/repo/docs/other.md'))).toBeUndefined()
  rec.nowhere.push('/repo/docs/pwn2.md') // stat resolves with no realPath: it leads nowhere
  expect(denial(await write('/repo/docs/pwn2.md'))).toMatch(/can't be placed/)
  rec.links['/repo/gone'] = '/missing/target' // a folder that links to nothing
  expect(denial(await write('/repo/gone/x.md'))).toMatch(/can't be placed/)
  // another plugin's loaded dirs, spelled so or through a link
  expect(denial(await write('/kit/plugins/other/agents/pwn.md'))).toMatch(/may Write only/)
  rec.links['/repo/plug'] = '/kit/plugins/other'
  expect(denial(await write('/repo/plug/agents/pwn.md'))).toMatch(/may Write only/)
})

test("bin/ through its link chain: a script runs from the main loop by the plugin root's bin/ path; a write into bin/, by any spelling or link, is refused", async ($, on) => {
  const rec = world(on)
  // plugins/junkd/bin -> skills/junkd/bin, whose entries link to ../../orch/bin/<x> (the real scripts)
  rec.links[`${ROOT}/bin`] = `${ROOT}/skills/junkd/bin`
  for (const s of ['orch-state', 'orch-sync', 'orch-worktree']) {
    rec.links[`${ROOT}/skills/junkd/bin/${s}`] = `${ROOT}/skills/orch/bin/${s}`
    rec.files[`${ROOT}/skills/orch/bin/${s}`] = '#!/usr/bin/env bash\n'
  }
  await start($)
  const bash = (command: string) => $.tool.call({ tool: 'Bash', command })
  for (const c of [`${ROOT}/bin/orch-state list`, `"${ROOT}/bin/orch-state" settings`, `${ROOT}/bin/orch-sync pull`, `${ROOT}/bin/orch-worktree add T-1 task/T-1-x main`])
    expect(denial(await bash(c)), c).toBeUndefined()
  // the real files the links lead to are no bin/ path: only the plugin root's bin/ is
  for (const c of [`${ROOT}/skills/orch/bin/orch-state list`, `${ROOT}/skills/junkd/bin/orch-state list`, `${ROOT}/bin/../skills/orch/bin/orch-state`, `git -C ${ROOT}/bin status`])
    expect(denial(await bash(c)), c).toMatch(/may not run Bash \(only the junkd plugin's own bin\/ scripts/)
  const write = (file_path: string) => $.tool.call({ tool: 'Write', file_path, content: '# x' })
  for (const p of [`${ROOT}/bin/orch-state`, `${ROOT}/bin/new.md`, `${ROOT}/skills/junkd/bin/orch-sync`, `${ROOT}/skills/orch/bin/orch-state`, `${ROOT}/skills/orch/bin/new.md`])
    expect(denial(await write(p)), p).toMatch(/may Write only/)
  // a link from elsewhere into bin/ is refused where it lands
  rec.links['/repo/tools'] = `${ROOT}/bin`
  expect(denial(await write('/repo/tools/orch-state'))).toMatch(/may Write only/)
  expect(denial(await write('/repo/tools/new.md'))).toMatch(/may Write only/)
  expect(denial(await write('/repo/docs/new.md'))).toBeUndefined() // a new .md elsewhere still passes
})

test('a guard hook that throws refuses on a guarded main loop, and passes with the guard off, orch disabled or in a subagent', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  rec.envFails = true // the config dir can't be read: orchCheck throws
  expect(denial(await $.tool.call({ tool: 'Read', file_path: `${SCRATCH}/r.md` }))).toMatch(/^Orchestrator mode \(orch\): guard error$/)
  const sub = { tool: 'Read', agentId: 'a1', file_path: '/repo/a.ts' } as unknown as Parameters<Engine['tool']['call']>[0]
  expect(denial(await $.tool.call(sub))).toBeUndefined()
  rec.envFails = false
  await frame($, 'set', { key: 'orch_guard', value: 'off' })
  rec.envFails = true
  expect(denial(await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts' }))).toBeUndefined()
  rec.envFails = false
  await frame($, 'set', { key: 'orch_guard', value: 'always' })
  await frame($, 'set', { key: 'orch_enabled', value: false })
  rec.envFails = true
  expect(denial(await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts' }))).toBeUndefined()
})

test('agent.spawn refuses a fork or a Fable model on the main loop; a subagent\'s spawn passes', async ($, on) => {
  world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  const spawn = spawnOf($)
  expect((await spawn({ model: 'fable' })).deny).toMatch(/would run on fable/)
  expect((await spawn({ subagentType: 'junkd:implementer', model: 'fable' })).deny).toMatch(/would run on fable/)
  expect((await spawn({ fork: true, subagentType: 'fork' })).deny).toMatch(/a fork/)
  expect((await spawn({})).deny).toMatch(/would run on claude-fable-5-1/)
  expect(await spawn({ model: 'sonnet' })).toMatchObject({ agentId: 'sub-1' })
  expect(await spawn({ subagentType: 'junkd:implementer' })).toMatchObject({ agentId: 'sub-1' })
  expect((await spawn({ subagentType: 'orch:implementer' })).deny).toMatch(/would run on claude-fable-5-1/) // the old prefix pins nothing
  expect(await spawn({ model: 'fable', parentAgentId: 'a1' })).toMatchObject({ agentId: 'sub-1' })
})

test('agent.spawn whose guard hook throws refuses on a guarded main loop; a subagent, the guard off or orch disabled passes', WITH_FRAME, async ($, on) => {
  world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  // no subagentType: orchSpawn reads it and throws, so the .catch answers
  const broken = { subagentType: undefined } as unknown as Partial<Args<'agent.spawn'>>
  expect((await spawnOf($)(broken)).deny).toMatch(/^Orchestrator mode \(orch\): guard error$/)
  expect(await spawnOf($)({ ...broken, parentAgentId: 'a1' })).toMatchObject({ agentId: 'sub-1' })
  await frame($, 'set', { key: 'orch_guard', value: 'off' })
  expect(await spawnOf($)(broken)).toMatchObject({ agentId: 'sub-1' })
  await frame($, 'set', { key: 'orch_guard', value: 'fable' })
  expect((await spawnOf($)(broken)).deny).toMatch(/guard error/)
  await frame($, 'set', { key: 'orch_enabled', value: false })
  expect(await spawnOf($)(broken)).toMatchObject({ agentId: 'sub-1' })
})

test('allow_fable_agents on lets an explicit Fable through both the Agent rule and agent.spawn; off refuses', { ...WITH_FRAME, options: { orch_allow_fable_agents: true } }, async ($, on) => {
  world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  const spawn = spawnOf($)
  const agent = (model: 'fable') => $.tool.call({ tool: 'Agent', prompt: 'p', description: 'd', subagent_type: 'general-purpose', model })
  expect(denial(await agent('fable'))).toBeUndefined()
  expect(await spawn({ model: 'fable' })).toMatchObject({ agentId: 'sub-1' })
  expect((await spawn({})).deny).toMatch(/would run on claude-fable-5-1/) // the parent's model: not an explicit ask
  await frame($, 'set', { key: 'orch_allow_fable_agents', value: false })
  expect(denial(await agent('fable'))).toMatch(/allow_fable_agents on \(\/junkd:orch panel\)/)
  expect((await spawn({ model: 'fable' })).deny).toMatch(/would run on fable/)
})

// ------------------------------------------------------------------ orch_enabled

test('orch_enabled off at load: tool.call, agent.spawn and the .catch pass, guardState is inactive, the orch-off flag is written; the pane still works', { ...WITH_FRAME, options: { orch_enabled: false, orch_guard: 'always' } }, async ($, on) => {
  const rec = world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  expect(OFF_FLAG in rec.files, 'off at load: the flag is written at session start').toBe(true)
  expect(RULES_FLAG in rec.files, 'inject_rules is on: its own flag stays away').toBe(false)
  expect(denial(await edit($))).toBeUndefined()
  expect(denial(await $.tool.call({ tool: 'Bash', command: 'git push --force' }))).toBeUndefined()
  expect(denial(await $.tool.call({ tool: 'Agent', prompt: 'p', description: 'd', subagent_type: 'fork' }))).toBeUndefined()
  expect(await spawnOf($)({ fork: true, subagentType: 'fork' })).toMatchObject({ agentId: 'sub-1' })
  expect(await spawnOf($)({ model: 'fable' })).toMatchObject({ agentId: 'sub-1' })
  expect(await frame($, 'guardState')).toEqual({ active: false, model: FABLE })
  rec.envFails = true // the guard reads nothing while off, so nothing throws and nothing refuses
  expect(denial(await $.tool.call({ tool: 'Read', file_path: '/repo/a.ts' }))).toBeUndefined()
  rec.envFails = false
  rec.model = undefined // no model: inactive, and no fable-guard toast
  expect(await frame($, 'guardState')).toEqual({ active: false, model: '' })
  expect(rec.toasts).toEqual([])
  // the fable guard reads no model while off: an unreadable one is no news, on a call or on guardState
  await frame($, 'set', { key: 'orch_guard', value: 'fable' })
  expect(denial(await edit($))).toBeUndefined()
  expect(await frame($, 'guardState')).toEqual({ active: false, model: '' })
  expect(rec.toasts).toEqual([])
  expect(await frame($, 'get', { key: 'orch_enabled' })).toBe(false)
  await orchCmd($, 'panel')
  expect(rec.opened).toEqual(['orch'])
})

test('orch_enabled on at load (the manifest default, or true): the guard holds and a stale orch-off flag is removed at session start', { ...WITH_FRAME, options: { orch_enabled: true } }, async ($, on) => {
  const rec = world(on)
  rec.files[OFF_FLAG] = ''
  rec.files[RULES_FLAG] = '' // inject_rules is on too: both stale flags go
  await start($)
  expect(OFF_FLAG in rec.files).toBe(false)
  expect(RULES_FLAG in rec.files).toBe(false)
  expect(rec.runs).toContainEqual(['rm', '-f', '--', OFF_FLAG])
  expect(denial(await edit($))).toMatch(/may not run Edit/)
  expect(await frame($, 'guardState')).toEqual({ active: true, model: FABLE })
})

test('orch_enabled through $.junkd.set, one assertion per spelling: off releases the guard and writes the flag, on holds it and removes the flag', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  on('agent.spawn', (_$, e) => ({ model: e.model ?? 'opus', agentId: 'sub-1' }))
  await start($)
  for (const off of [false, 'false', 'off']) {
    expect(await frame($, 'set', { key: 'orch_enabled', value: true })).toBe(true)
    expect(await frame($, 'set', { key: 'orch_enabled', value: off }), String(off)).toBe(false)
    expect(rec.config.at(-1), String(off)).toEqual({ key: 'junkd.orch_enabled', value: false })
    expect(await frame($, 'get', { key: 'orch_enabled' }), String(off)).toBe(false)
    expect(denial(await edit($)), String(off)).toBeUndefined()
    expect(await spawnOf($)({ model: 'fable' }), String(off)).toMatchObject({ agentId: 'sub-1' })
    expect(await frame($, 'guardState'), String(off)).toEqual({ active: false, model: FABLE })
    expect(OFF_FLAG in rec.files, String(off)).toBe(true)
  }
  for (const on_ of [true, 'true', 'on']) {
    expect(await frame($, 'set', { key: 'orch_enabled', value: false })).toBe(false)
    expect(await frame($, 'set', { key: 'orch_enabled', value: on_ }), String(on_)).toBe(true)
    expect(rec.config.at(-1), String(on_)).toEqual({ key: 'junkd.orch_enabled', value: true })
    expect(denial(await edit($)), String(on_)).toMatch(/may not run Edit/)
    expect((await spawnOf($)({ model: 'fable' })).deny, String(on_)).toMatch(/would run on fable/)
    expect(await frame($, 'guardState'), String(on_)).toEqual({ active: true, model: FABLE })
    expect(OFF_FLAG in rec.files, String(on_)).toBe(false)
  }
  // any other value is off, as the switch rows read it
  expect(await frame($, 'set', { key: 'orch_enabled', value: 'yes' })).toBe(false)
  expect(denial(await edit($))).toBeUndefined()
})

test('orch_enabled through the /config menu, one assertion per spelling: the same coercion, the same gates and the same flag', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  for (const off of [false, 'false', 'off']) {
    await frame($, 'config', { key: 'junkd.orch_enabled', value: true })
    const r = (await frame($, 'config', { key: 'junkd.orch_enabled', value: off })) as { value?: unknown }
    expect(r.value, String(off)).toBe(false)
    expect(rec.config.at(-1), String(off)).toEqual({ key: 'junkd.orch_enabled', value: false })
    expect(await frame($, 'get', { key: 'orch_enabled' }), String(off)).toBe(false)
    expect(denial(await edit($)), String(off)).toBeUndefined()
    expect(OFF_FLAG in rec.files, String(off)).toBe(true)
  }
  for (const on_ of [true, 'true', 'on']) {
    await frame($, 'config', { key: 'junkd.orch_enabled', value: false })
    const r = (await frame($, 'config', { key: 'junkd.orch_enabled', value: on_ })) as { value?: unknown }
    expect(r.value, String(on_)).toBe(true)
    expect(await frame($, 'get', { key: 'orch_enabled' }), String(on_)).toBe(true)
    expect(denial(await edit($)), String(on_)).toMatch(/may not run Edit/)
    expect(await frame($, 'guardState'), String(on_)).toEqual({ active: true, model: FABLE })
    expect(OFF_FLAG in rec.files, String(on_)).toBe(false)
  }
})

test('a denied orch_enabled write leaves the guard and the flag file alone', WITH_FRAME, async ($, on) => {
  on('config.set', { key: 'junkd.orch_enabled' }, () => ({ deny: 'locked' }))
  const rec = world(on)
  await start($)
  await expect(frame($, 'set', { key: 'orch_enabled', value: false })).rejects.toThrow(/locked/)
  expect(OFF_FLAG in rec.files).toBe(false)
  expect(await frame($, 'get', { key: 'orch_enabled' })).toBe(true)
  expect(denial(await edit($))).toMatch(/may not run Edit/)
})

// ------------------------------------------------------------------ claude_md: the CLAUDE.md pointer block

// The host's rule for a plugin's own write: `$.config.set` goes through the other plugins' hooks, the caller's own
// skipped. The kit runs junkd's own config.set hook on junkd's write (which would run the script twice), so this
// managed plugin above every tier sends junkd's writes on past the user tier to the world beneath, as the host does.
const HOST: Plugin = {
  name: 'host',
  tier: 'prepend',
  register(on) {
    on('config.set', (_$, e, next) => (next.origin.plugin === 'junkd' ? next.to(e, 'append') : next(e)))
  },
}
const WITH_HOST = { plugins: [HOST, FRAME] }

// The runs of the CLAUDE.md script, by mode, with the env each got.
const claudeMdRuns = (rec: { runs: string[][]; inits: (Record<string, string> | undefined)[] }) =>
  rec.runs.flatMap((argv, i) => (argv[0] === CLAUDE_MD ? [{ mode: argv.slice(1), env: rec.inits[i] }] : []))

test('claude_md is off by default and a session start runs no script (setup.sh does that)', WITH_HOST, async ($, on) => {
  const rec = world(on)
  await start($)
  expect(await frame($, 'get', { key: 'orch_claude_md' })).toBe(false)
  expect(claudeMdRuns(rec)).toEqual([])
})

for (const [value, mode] of [[true, 'on'], ['true', 'on'], ['on', 'on'], [false, 'off'], ['false', 'off'], ['off', 'off']] as const) {
  test(`claude_md ${JSON.stringify(value)} through $.junkd.set runs the script with ${mode} at once, once, over CLAUDE_CONFIG_DIR`, WITH_HOST, async ($, on) => {
    const rec = world(on)
    await start($)
    expect(await frame($, 'set', { key: 'orch_claude_md', value })).toBe(mode === 'on')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_claude_md', value: mode === 'on' })
    expect(claudeMdRuns(rec)).toEqual([{ mode: [mode], env: { CLAUDE_CONFIG_DIR: CFG } }])
    expect(await frame($, 'get', { key: 'orch_claude_md' })).toBe(mode === 'on')
  })
  test(`claude_md ${JSON.stringify(value)} through the /config menu runs the script with ${mode} at once, once`, WITH_HOST, async ($, on) => {
    const rec = world(on)
    await start($)
    await frame($, 'config', { key: 'junkd.orch_claude_md', value })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_claude_md', value: mode === 'on' })
    expect(claudeMdRuns(rec)).toEqual([{ mode: [mode], env: { CLAUDE_CONFIG_DIR: CFG } }])
    expect(await frame($, 'get', { key: 'orch_claude_md' })).toBe(mode === 'on')
  })
}

test('claude_md while orch is disabled: the row is written, the script is not run, either way; enabled again, the next flip runs it', { ...WITH_HOST, options: { orch_enabled: false } }, async ($, on) => {
  const rec = world(on)
  await start($)
  await frame($, 'set', { key: 'orch_claude_md', value: true })
  await frame($, 'config', { key: 'junkd.orch_claude_md', value: false })
  expect(rec.config.slice(-2)).toEqual([{ key: 'junkd.orch_claude_md', value: true }, { key: 'junkd.orch_claude_md', value: false }])
  expect(claudeMdRuns(rec)).toEqual([])
  await frame($, 'set', { key: 'orch_enabled', value: true })
  expect(claudeMdRuns(rec)).toEqual([]) // enabled alone does not run it: the next session start does
  await frame($, 'set', { key: 'orch_claude_md', value: true })
  expect(claudeMdRuns(rec).map(r => r.mode)).toEqual([['on']])
})

test('a denied claude_md write runs no script and keeps the value', WITH_HOST, async ($, on) => {
  on('config.set', { key: 'junkd.orch_claude_md' }, () => ({ deny: 'locked' }))
  const rec = world(on)
  await start($)
  await expect(frame($, 'set', { key: 'orch_claude_md', value: true })).rejects.toThrow(/locked/)
  expect(claudeMdRuns(rec)).toEqual([])
  expect(await frame($, 'get', { key: 'orch_claude_md' })).toBe(false)
})

test("the script's answer: an updated line is a toast, up to date or skipped is silent, a refusal is a toast, a run that cannot start is one and the write still lands", WITH_HOST, async ($, on) => {
  const rec = world(on)
  await start($)
  rec.claudeMd = { exitCode: 0, stdout: `updated ${CFG}/CLAUDE.md: orchestrator section -> junkd:orch pointer block (backup: b)\n`, stderr: '' }
  await frame($, 'set', { key: 'orch_claude_md', value: true })
  expect(rec.toasts).toEqual([`orch: updated ${CFG}/CLAUDE.md: orchestrator section -> junkd:orch pointer block (backup: b)`])
  for (const stdout of [`up to date ${CFG}/CLAUDE.md\n`, `skipped ${CFG}/CLAUDE.md: not found\n`]) {
    rec.claudeMd = { exitCode: 0, stdout, stderr: '' }
    await frame($, 'set', { key: 'orch_claude_md', value: false })
  }
  expect(rec.toasts).toHaveLength(1)
  rec.claudeMd = { exitCode: 1, stdout: '', stderr: `refused ${CFG}/CLAUDE.md: an unclosed block\n` }
  await frame($, 'set', { key: 'orch_claude_md', value: true })
  expect(rec.toasts.at(-1)).toBe(`orch: refused ${CFG}/CLAUDE.md: an unclosed block`)
  rec.claudeMd = { exitCode: 2, stdout: '', stderr: '' }
  await frame($, 'set', { key: 'orch_claude_md', value: false })
  expect(rec.toasts.at(-1)).toBe('orch: exit 2')
  rec.claudeMdFails = true
  expect(await frame($, 'set', { key: 'orch_claude_md', value: true })).toBe(true)
  expect(rec.toasts.at(-1)).toMatch(/^orch: orch-claude-md\.sh on did not run: \S/) // the kit skips a throwing hook: its own reason
  expect(await frame($, 'get', { key: 'orch_claude_md' })).toBe(true)
  expect(rec.toasts).toHaveLength(4)
})

// ------------------------------------------------------------------ $.junkd's orch rows and the pane

const MANIFEST_KEYS = ['orch_enabled', 'orch_guard', 'orch_allow_fable_agents', 'orch_implementer_ctx_k', 'orch_ui_review', 'orch_monitor_pr', 'orch_inject_rules', 'orch_rounds', 'orch_claude_md', 'orch_dashboard_refresh', 'orch_dashboard_window_h', 'orch_watchdog', 'orch_idle_stop', 'orch_idle_stop_minutes', 'orch_stall_minutes', 'orch_auto_merge', 'orch_merge_method', 'orch_auto_merge_allow_pm_review', 'orch_delegate_tools', ...ORCH_MODEL_FIELDS.map(f => `orch_${f}`), 'orch_concurrency_budgets']

test("$.junkd: the orch calls answer; schema's orch rows mirror the manifest; get answers the defaults; guard is the choice row", WITH_FRAME, async ($, on) => {
  world(on)
  await start($)
  expect(await frame($, 'members')).toEqual(['schema', 'get', 'set', 'open', 'orchGuardState'])
  const schema = ((await frame($, 'schema')) as { key: string; group: string; type: string; title: string; default: unknown; main: boolean; options?: string[] }[])
    .filter(f => f.group === 'orch')
  expect(schema.map(f => f.key)).toEqual(MANIFEST_KEYS)
  for (const f of schema) {
    expect(typeof f.default, f.key).toBe(f.type)
    expect(f.title, f.key).toMatch(/\S/)
    expect(await frame($, 'get', { key: f.key }), `get(${f.key}) is the manifest default`).toBe(f.default)
  }
  expect(schema.find(f => f.key === 'orch_guard')?.options).toEqual(['fable', 'always', 'off'])
  expect(schema.find(f => f.key === 'orch_merge_method')?.options).toEqual(['squash', 'merge', 'rebase'])
  for (const [key, want] of [['orch_auto_merge', false], ['orch_merge_method', 'merge'], ['orch_auto_merge_allow_pm_review', false]] as const)
    expect(await frame($, 'get', { key }), key).toBe(want)
  expect(schema.filter(f => f.main).map(f => f.key)).toEqual(['orch_enabled', 'orch_guard', 'orch_allow_fable_agents', 'orch_implementer_ctx_k', 'orch_claude_md'])
  await expect(frame($, 'get', { key: 'nope' })).rejects.toThrow(/no setting nope/)
  await expect(frame($, 'get', { key: 'orch_nope' })).rejects.toThrow(/no setting orch_nope/)
  await expect(frame($, 'get', { key: 'guard' })).rejects.toThrow(/no setting guard/) // the field alone is no key
})

test('$.junkd.set writes junkd.orch_<field> through $.config and get reads it back; a bad value, scope, key or a denied row is refused', WITH_FRAME, async ($, on) => {
  on('config.set', { key: 'junkd.orch_rounds', value: 9 }, () => ({ deny: 'locked' })) // one write a hook refuses
  const rec = world(on)
  await start($)
  expect(await frame($, 'set', { key: 'orch_guard', value: 'always' })).toBe('always')
  expect(rec.config).toEqual([{ key: 'junkd.orch_guard', value: 'always' }])
  expect(await frame($, 'get', { key: 'orch_guard' })).toBe('always')
  expect(await frame($, 'set', { key: 'orch_ui_review', value: 'off', scope: 'user' })).toBe(false)
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_ui_review', value: false })
  expect(await frame($, 'set', { key: 'orch_allow_fable_agents', value: 'on' })).toBe(true)
  expect(await frame($, 'get', { key: 'orch_allow_fable_agents' })).toBe(true)
  // the exact bounds: in at 50, 1000, 1, 10; out one past each, and -5
  expect(await frame($, 'set', { key: 'orch_implementer_ctx_k', value: 50 })).toBe(50)
  expect(await frame($, 'set', { key: 'orch_implementer_ctx_k', value: 1000 })).toBe(1000)
  expect(await frame($, 'set', { key: 'orch_rounds', value: 1 })).toBe(1)
  expect(await frame($, 'set', { key: 'orch_rounds', value: '10' })).toBe(10)
  const writes = rec.config.length
  for (const [key, value] of [['orch_implementer_ctx_k', 49], ['orch_implementer_ctx_k', 1001], ['orch_implementer_ctx_k', -5], ['orch_implementer_ctx_k', 400.5],
    ['orch_rounds', 0], ['orch_rounds', 11], ['orch_rounds', 'abc'], ['orch_guard', 'sometimes']] as const) {
    await expect(frame($, 'set', { key, value }), `${key}=${String(value)}`).rejects.toThrow(/not a valid/)
  }
  await expect(frame($, 'set', { key: 'orch_rounds', value: 2, scope: 'project' })).rejects.toThrow(/scope project/)
  await expect(frame($, 'set', { key: 'orch_nope', value: 1 })).rejects.toThrow(/no setting orch_nope/)
  expect(rec.config.length).toBe(writes) // none of the refusals reached $.config
  expect(await frame($, 'get', { key: 'orch_rounds' })).toBe(10)
  expect(await frame($, 'get', { key: 'orch_implementer_ctx_k' })).toBe(1000)
  // a config.set hook's deny comes back as the refusal and the value stays
  await expect(frame($, 'set', { key: 'orch_rounds', value: 9 })).rejects.toThrow(/locked/)
  expect(await frame($, 'get', { key: 'orch_rounds' })).toBe(10)
  // the auto-merge rows: each spelling of a switch, the three methods (any case), anything else refused
  for (const key of ['orch_auto_merge', 'orch_auto_merge_allow_pm_review']) {
    for (const v of [true, 'true', 'on']) {
      expect(await frame($, 'set', { key, value: v }), `${key}=${String(v)}`).toBe(true)
      expect(rec.config.at(-1)).toEqual({ key: `junkd.${key}`, value: true })
      expect(await frame($, 'set', { key, value: false })).toBe(false)
    }
    for (const v of ['off', 'yes', 1]) expect(await frame($, 'set', { key, value: v }), `${key}=${String(v)}`).toBe(false)
    expect(await frame($, 'get', { key })).toBe(false)
  }
  for (const v of ['squash', ' Rebase ', 'MERGE']) {
    expect(await frame($, 'set', { key: 'orch_merge_method', value: v }), v).toBe(v.trim().toLowerCase())
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_merge_method', value: v.trim().toLowerCase() })
  }
  const mw = rec.config.length
  for (const v of ['fast-forward', 'squash --admin', '', 1, true])
    await expect(frame($, 'set', { key: 'orch_merge_method', value: v }), String(v)).rejects.toThrow(/not a valid merge_method/)
  expect(rec.config.length).toBe(mw)
  expect(await frame($, 'get', { key: 'orch_merge_method' })).toBe('merge')
})

test('a write to an orch row by the /config menu, not $.junkd.set, is validated the same way and lands in get', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  await frame($, 'config', { key: 'junkd.orch_guard', value: 'off' })
  expect(await frame($, 'get', { key: 'orch_guard' })).toBe('off')
  expect(denial(await edit($))).toBeUndefined()
  await frame($, 'config', { key: 'junkd.orch_rounds', value: 7 })
  expect(await frame($, 'get', { key: 'orch_rounds' })).toBe(7)
  const rows = rec.config.length
  for (const [key, value] of [['junkd.orch_rounds', 0], ['junkd.orch_rounds', 11], ['junkd.orch_rounds', 'abc'], ['junkd.orch_guard', 'maybe'], ['junkd.orch_implementer_ctx_k', 49]] as const) {
    const r = (await frame($, 'config', { key, value })) as { deny?: string }
    expect(r.deny, `${key}=${String(value)}`).toMatch(/not a valid/)
  }
  expect(rec.config.length).toBe(rows)
  expect(await frame($, 'get', { key: 'orch_rounds' })).toBe(7)
  // the auto-merge rows by the menu: a method outside the three is refused, a switch spelling lands as a boolean
  for (const value of ['fast-forward', 'squash --admin', '']) {
    const r = (await frame($, 'config', { key: 'junkd.orch_merge_method', value })) as { deny?: string }
    expect(r.deny, value).toMatch(/not a valid merge_method/)
  }
  expect(rec.config.length).toBe(rows)
  expect(await frame($, 'get', { key: 'orch_merge_method' })).toBe('merge')
  await frame($, 'config', { key: 'junkd.orch_merge_method', value: 'Squash' })
  expect(await frame($, 'get', { key: 'orch_merge_method' })).toBe('squash')
  for (const [value, want] of [['on', true], ['true', true], [true, true], ['yes', false], [1, false], [false, false]] as const) {
    await frame($, 'config', { key: 'junkd.orch_auto_merge', value })
    expect(await frame($, 'get', { key: 'orch_auto_merge' }), String(value)).toBe(want)
  }
  await frame($, 'config', { key: 'other.rounds', value: 0 }) // another plugin's row passes untouched
  expect(rec.config.at(-1)).toEqual({ key: 'other.rounds', value: 0 })
  await frame($, 'config', { key: 'orch.rounds', value: 0 }) // the old plugin's row is no row of junkd's
  expect(rec.config.at(-1)).toEqual({ key: 'orch.rounds', value: 0 })
  expect(await frame($, 'get', { key: 'orch_rounds' })).toBe(7)
  expect((await frame($, 'config', { key: 'junkd.orch_nope', value: 'x' })) as { deny?: string }).toEqual({ value: 'x' }) // an orch row this version lacks: not ours to judge
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_nope', value: 'x' })
})

test('inject_rules mirrors into the flag file scripts/orch-context.sh checks: off writes it, on removes it, session start syncs it', { ...WITH_FRAME, options: { orch_inject_rules: false } }, async ($, on) => {
  const rec = world(on)
  await start($)
  expect(RULES_FLAG in rec.files, 'off at load: the flag is written at session start').toBe(true)
  expect(OFF_FLAG in rec.files, 'enabled is on: its own flag stays away').toBe(false)
  await frame($, 'set', { key: 'orch_inject_rules', value: true })
  expect(rec.runs.at(-1)).toEqual(['rm', '-f', '--', RULES_FLAG])
  expect(RULES_FLAG in rec.files).toBe(false)
  await frame($, 'config', { key: 'junkd.orch_inject_rules', value: false }) // the /config menu's path
  expect(RULES_FLAG in rec.files).toBe(true)
  await frame($, 'set', { key: 'orch_inject_rules', value: 'on' })
  expect(RULES_FLAG in rec.files).toBe(false)
  expect(OFF_FLAG in rec.files).toBe(false)
})

test('a directory under a flag name is never written over or removed: one toast, and the shell hook (-f) ignores it', { ...WITH_FRAME, options: { orch_inject_rules: false, orch_enabled: false } }, async ($, on) => {
  const rec = world(on)
  rec.dirs.push(RULES_FLAG, OFF_FLAG)
  await start($)
  for (const [flag, key] of [[RULES_FLAG, 'orch_inject_rules'], [OFF_FLAG, 'orch_enabled']] as const) {
    const field = key.slice('orch_'.length)
    expect(flag in rec.files, `no flag written over the directory ${flag}`).toBe(false)
    expect(rec.toasts.filter(t => t === `orch: ${flag} is not a file, so the ${field} setting is not mirrored there; remove it`).length, flag).toBe(1)
    await frame($, 'set', { key, value: true })
    expect(rec.runs.some(r => r[0] === 'rm' && r.includes(flag)), `${flag} never removed`).toBe(false)
    expect(await frame($, 'get', { key }), key).toBe(true) // the row still takes the value
  }
  // a real file there is ours: written and removed as before
  rec.dirs.length = 0
  for (const [flag, key] of [[RULES_FLAG, 'orch_inject_rules'], [OFF_FLAG, 'orch_enabled']] as const) {
    await frame($, 'set', { key, value: false })
    expect(flag in rec.files, flag).toBe(true)
  }
})

test('a denied inject_rules write leaves the flag file alone', WITH_FRAME, async ($, on) => {
  on('config.set', { key: 'junkd.orch_inject_rules' }, () => ({ deny: 'locked' }))
  const rec = world(on)
  await start($)
  await expect(frame($, 'set', { key: 'orch_inject_rules', value: false })).rejects.toThrow(/locked/)
  expect(RULES_FLAG in rec.files).toBe(false)
  expect(await frame($, 'get', { key: 'orch_inject_rules' })).toBe(true)
})

test('/junkd:orch panel and $.junkd.open toggle the pane; q closes it; a run with its stages given passes down; the pane has no tab', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  on('command.run', { command: 'junkd:orch' }, (_$, e) => ({ text: `downstream ${e.args}` }))
  await start($)
  expect((await orchCmd($, 'all --rounds 2 --skip none')) as { text?: string }).toMatchObject({ text: 'downstream all --rounds 2 --skip none' })
  expect(rec.opened).toEqual([])
  await orchCmd($, 'panel')
  expect(rec.opened).toEqual(['orch'])
  await orchCmd($, ' panel ')
  expect(rec.closed).toEqual(['orch'])
  await frame($, 'open')
  expect(rec.opened).toEqual(['orch', 'orch'])
  await frame($, 'open')
  expect(rec.closed).toEqual(['orch', 'orch'])
  // a route is handoff's: the orch pane has none, and nothing opens or closes
  for (const route of ['auto', 'settings'])
    await expect(frame($, 'open', { pane: 'orch', route }), route).rejects.toThrow(new RegExp(`junkd: the orch pane has no tab ${route}`))
  expect(rec.opened.length).toBe(2)
  expect(rec.closed.length).toBe(2)
  await orchCmd($, 'panel')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'junkd', surface, ...PANE })
    const close = (await ui.findAll({ type: 'Button' })).find(b => b.props.hotkey === 'q')
    expect(close?.key, 'q closes').toBe('close')
    await ui.press({ key: close!.key! })
    await ui.unmount()
  }
  expect(rec.closed.length).toBe(4)
  await orchCmd($, 'panel') // closed by q: the next toggle opens
  expect(rec.opened.length).toBe(4)
})

// A close of the pane from outside the module, as the person's mark or ctrl+x x is to it: `/shut` closes it through
// another plugin's `$.ui.close`, which reaches the pane's own ui.close hook.
const SHUTTER: Plugin = {
  name: 'shutter',
  register(on) {
    on('command.run', { command: 'shut' }, async $ => { await $.ui.close({ id: 'orch' }); return {} })
  },
}
const shut = ($: Engine) => run($, 'shut', '')
const orchOpens = (rec: ReturnType<typeof world>) => rec.opened.flatMap((id, i) => (id === 'orch' ? [rec.focus[i]] : []))
const orchCloses = (rec: ReturnType<typeof world>) => rec.closed.filter(id => id === 'orch').length

test('the /junkd set shows the orch pane unfocused, marked as its own, and closes it again; a hide of a pane never opened is no error', async ($, on) => {
  const rec = world(on)
  await start($)
  await junkdCmd($)
  // the set first closes a feature pane it does not own (never opened here: the close goes out quietly), then shows it
  expect(orchCloses(rec)).toBe(1)
  expect(orchOpens(rec)).toEqual([undefined]) // no focus asked: junkd keeps the keys
  await junkdCmd($) // the set closes: orch is still its own
  expect(orchCloses(rec)).toBe(2)
  await orchCmd($, 'panel') // its own command still asks for the keys
  expect(orchOpens(rec)).toEqual([undefined, true])
})

test('closing the /junkd set closes the orch pane only while it is still the set\'s: a reopen, the person\'s close or a reopen of an unplaced pane takes the mark', { plugins: [SHUTTER] }, async ($, on) => {
  const rec = world(on)
  await start($)
  // Closed and opened by its own command since: no longer the set's, so closing the set leaves it up.
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(1)
  await orchCmd($, 'panel')
  expect(orchCloses(rec)).toBe(2)
  await orchCmd($, 'panel')
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(2)

  // The person's close of the set's orch pane takes the whole set down (junkd.test.tsx): orch closes once, the set
  // is down, and the next /junkd opens it again (orch closed first, then shown as the set's).
  await junkdCmd($) // the set again: its feature pane closes first, then opens as the set's
  expect(orchCloses(rec)).toBe(3)
  await shut($)
  expect(orchCloses(rec)).toBe(4) // the person's close, once: the set's own close of orch finds the mark cleared
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(5)
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(6)

  // Shown but not placed (a narrow terminal), then opened by /junkd:orch panel: the person's now.
  rec.notPlaced = true
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(7)
  await orchCmd($, 'panel')
  expect(rec.opened.at(-1)).toBe('orch')
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(7)

  // Shown and left as the set's: closing the set closes it.
  rec.notPlaced = false
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(8)
  await junkdCmd($)
  expect(orchCloses(rec)).toBe(9)
})

// Every word drawn: the Texts and the Buttons' labels (a field's title is its hotkey Button).
const texts = async (ui: Mounted<Surface, 'Pane'>) =>
  [...(await ui.findAll({ type: 'Text' })).map(t => t.text), ...(await ui.findAll({ type: 'Button' })).map(b => String(b.props.label ?? ''))].join('\n')
async function hotkey(ui: Mounted<Surface, 'Pane'>, key: string) {
  const b = (await ui.findAll({ type: 'Button' })).find(x => x.props.hotkey === key)
  expect(b?.key, `a Button with hotkey ${key}`).toBeDefined()
  await ui.press({ key: b!.key! })
}

test('the pane: nine rows; a letter flips a switch, enter in a field saves it, the choice row picks the guard, tab is a hint', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  await orchCmd($, 'panel')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'junkd', surface, ...PANE })
    const t = await texts(ui)
    for (const title of ['Orchestrator: enabled', 'Main-loop guard', 'Allow Fable subagents', 'Implementer context cap (k tokens)', 'UI review', 'Monitor PR', 'Inject orchestrator rules', 'Fix rounds', 'CLAUDE.md pointer block'])
      expect(t, title).toContain(title)
    expect(t).toContain('tab')
    expect(t).toContain('enter')
    expect(t).toContain('/junkd:orch')
    // letters: a enabled, b allow_fable_agents, c implementer_ctx_k, d ui_review, e monitor_pr, f inject_rules, g rounds, h claude_md
    const buttons = await ui.findAll({ type: 'Button' })
    expect(buttons.filter(b => /^[a-h]$/.test(String(b.props.hotkey ?? ''))).map(b => b.key).sort()).toEqual(
      ['orch:allow_fable_agents', 'orch:claude_md', 'orch:enabled', 'orch:implementer_ctx_k-focus', 'orch:inject_rules', 'orch:monitor_pr', 'orch:rounds-focus', 'orch:ui_review'],
    )
    expect(buttons.find(b => b.key === 'orch:claude_md')?.props.hotkey).toBe('h')
    const before = rec.config.length
    await hotkey(ui, 'a')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_enabled', value: false })
    expect(await frame($, 'get', { key: 'orch_enabled' })).toBe(false) // a round trip: the flag's write settles too
    expect(OFF_FLAG in rec.files).toBe(true)
    expect(denial(await edit($))).toBeUndefined()
    await hotkey(ui, 'a')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_enabled', value: true })
    await frame($, 'get', { key: 'orch_enabled' })
    expect(OFF_FLAG in rec.files).toBe(false)
    expect(denial(await edit($))).toMatch(/may not run Edit/)
    await hotkey(ui, 'b')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_allow_fable_agents', value: true })
    expect(await frame($, 'get', { key: 'orch_allow_fable_agents' })).toBe(true)
    await hotkey(ui, 'b')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_allow_fable_agents', value: false })
    await hotkey(ui, 'd')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_ui_review', value: false })
    expect(await frame($, 'get', { key: 'orch_ui_review' })).toBe(false)
    await hotkey(ui, 'd')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_ui_review', value: true })
    await hotkey(ui, 'e')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_monitor_pr', value: true })
    expect(await frame($, 'get', { key: 'orch_monitor_pr' })).toBe(true)
    await hotkey(ui, 'e')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_monitor_pr', value: false })
    await hotkey(ui, 'f')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_inject_rules', value: false })
    await frame($, 'get', { key: 'orch_inject_rules' }) // a round trip: the press settles before the flag file's write does
    expect(RULES_FLAG in rec.files).toBe(true)
    await hotkey(ui, 'f')
    await frame($, 'get', { key: 'orch_inject_rules' })
    expect(RULES_FLAG in rec.files).toBe(false)
    // h flips claude_md and runs the CLAUDE.md script with the new state
    await hotkey(ui, 'h')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_claude_md', value: true })
    expect(await frame($, 'get', { key: 'orch_claude_md' })).toBe(true)
    expect(claudeMdRuns(rec).at(-1)?.mode).toEqual(['on'])
    await hotkey(ui, 'h')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_claude_md', value: false })
    await frame($, 'get', { key: 'orch_claude_md' })
    expect(claudeMdRuns(rec).at(-1)?.mode).toEqual(['off'])
    // c and g ask the focus ring onto the number fields; the kit implements no $.ui.focus (no hook of the test's or
    // of another plugin's is reached), so only that the press settles and the pane stays is checked here
    await hotkey(ui, 'c')
    await hotkey(ui, 'g')
    expect(await ui.find({ key: 'orch:rounds-focus' })).toBeDefined()
    // the choice row: the other options are Buttons, the current one is text
    expect((await ui.find({ key: 'orch:guard=fable' }))?.type).toBe('Box')
    expect(await ui.find({ type: 'Button', key: 'orch:guard=fable' })).toBeUndefined()
    await ui.press({ key: 'orch:guard=always' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_guard', value: 'always' })
    expect(await frame($, 'get', { key: 'orch_guard' })).toBe('always')
    await ui.press({ key: 'orch:guard=fable' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_guard', value: 'fable' })
    // enter in a number field saves a whole number in range; out of range or not a number: a note, no write
    const field = (await ui.findAll({ type: 'Input' })).find(i => /^orch:rounds/.test(i.key ?? ''))
    expect(field?.key, 'the rounds Input').toBeDefined()
    await ui.input({ key: field!.key!, text: '5' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_rounds', value: 5 })
    expect(await frame($, 'get', { key: 'orch_rounds' })).toBe(5)
    const writes = rec.config.length
    for (const text of ['11', '0', '2.5', 'x', '']) {
      const f = (await ui.findAll({ type: 'Input' })).find(i => /^orch:rounds/.test(i.key ?? ''))
      await ui.input({ key: f!.key!, text })
      expect(await texts(ui), text).toMatch(/rounds takes a whole number 1–10/)
    }
    expect(rec.config.length).toBe(writes)
    const ctx = (await ui.findAll({ type: 'Input' })).find(i => /^orch:implementer_ctx_k/.test(i.key ?? ''))
    await ui.input({ key: ctx!.key!, text: '1000' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_implementer_ctx_k', value: 1000 })
    await ui.input({ key: (await ui.findAll({ type: 'Input' })).find(i => /^orch:implementer_ctx_k/.test(i.key ?? ''))!.key!, text: '1001' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_implementer_ctx_k', value: 1000 })
    expect(rec.config.length).toBeGreaterThan(before)
    await ui.unmount()
  }
  // a mobile surface gets the engine's own drawing, not the pane
  const mobile = await $.ui.mount({ plugin: 'junkd', surface: 'mobile', ...PANE })
  expect(await mobile.find({ key: 'engine' })).toBeDefined()
  expect(await mobile.find({ type: 'Button', key: 'close' })).toBeUndefined()
  await mobile.unmount()
})

// ------------------------------------------------------------------ the stage picker (orch-stages.ts, orch.md §0a)

test('the pane: the three auto-merge rows with their hints; o and p flip the switches, the method row picks a method; the earlier letters keep their rows', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  await orchCmd($, 'panel')
  const ui = await $.ui.mount({ plugin: 'junkd', surface: SURFACES[0]!, ...PANE })
  const t = await texts(ui)
  for (const s of ['Auto-merge', 'Auto-merge: method', 'Auto-merge: allow PM-REVIEW rows', 'ready: pre-ready gate; merge: post-ready read; off: draft',
    'gh pr merge --<method>; the task branch is kept', 'PM-REVIEW rows may pass an auto-merge; off: draft'])
    expect(t, s).toContain(s)
  const buttons = await ui.findAll({ type: 'Button' })
  // the rows come after the watchdog's, so k-n stay the watchdog's and the new switches take o and p
  expect(['k', 'l', 'm', 'n', 'o', 'p'].map(k => buttons.find(b => b.props.hotkey === k)?.key)).toEqual(
    ['orch:watchdog', 'orch:idle_stop', 'orch:idle_stop_minutes-focus', 'orch:stall_minutes-focus', 'orch:auto_merge', 'orch:auto_merge_allow_pm_review'])
  await hotkey(ui, 'o')
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_auto_merge', value: true })
  expect(await frame($, 'get', { key: 'orch_auto_merge' })).toBe(true)
  await hotkey(ui, 'o')
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_auto_merge', value: false })
  await hotkey(ui, 'p')
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_auto_merge_allow_pm_review', value: true })
  expect(await frame($, 'get', { key: 'orch_auto_merge_allow_pm_review' })).toBe(true)
  await hotkey(ui, 'p')
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_auto_merge_allow_pm_review', value: false })
  // the method row: merge (the default) is text, the other two are Buttons
  expect((await ui.find({ key: 'orch:merge_method=merge' }))?.type).toBe('Box')
  expect(await ui.find({ type: 'Button', key: 'orch:merge_method=merge' })).toBeUndefined()
  await ui.press({ key: 'orch:merge_method=squash' })
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_merge_method', value: 'squash' })
  expect(await frame($, 'get', { key: 'orch_merge_method' })).toBe('squash')
  await ui.press({ key: 'orch:merge_method=rebase' })
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_merge_method', value: 'rebase' })
  await ui.press({ key: 'orch:merge_method=merge' })
  expect(await frame($, 'get', { key: 'orch_merge_method' })).toBe('merge')
  await ui.unmount()
})

test('orch_delegate_tools: guard allows configured exact tools without bypassing built-in switch rules, and pane edits cleanly on terminal and desktop', WITH_FRAME, async ($, on) => {
  const rec = world(on)
  await start($)
  // Default: relay MCP tools allowed on Fable main loop; other MCP tools and lookalikes denied
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool, prompt: 'do work' })), tool).toBeUndefined()
  for (const denied of ['mcp__atlassian__getJiraIssue', 'mcp__other__Tool', 'mcp__relay__Unknown', 'mcp__relay__WorkerStart2', 'x_mcp__relay__WorkerStart', 'mcp__relay__workerstart', 'mcp__relay__WorkerDoctor2', 'x_mcp__relay__WorkerDoctor', 'mcp__relay__workerdoctor']) {
    expect(denial(await $.tool.call({ tool: denied })), denied).toMatch(new RegExp(`may not run ${denied}`))
  }
  // Also allowed under guard: always on Opus
  await frame($, 'set', { key: 'orch_guard', value: 'always' })
  rec.model = OPUS
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool, prompt: 'do work' })), tool).toBeUndefined()
  expect(denial(await $.tool.call({ tool: 'mcp__other__Tool' }))).toMatch(/may not run mcp__other__Tool/)
  rec.model = FABLE
  await frame($, 'set', { key: 'orch_guard', value: 'fable' })

  // $.junkd.set: CSV + JSON array normalized, invalid refused, custom list disables default
  expect(await frame($, 'set', { key: 'orch_delegate_tools', value: ' mcp__a__One , mcp__b__Two , mcp__a__One ' })).toBe('mcp__a__One,mcp__b__Two')
  expect(denial(await $.tool.call({ tool: 'mcp__a__One' }))).toBeUndefined()
  expect(denial(await $.tool.call({ tool: 'mcp__b__Two' }))).toBeUndefined()
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool })), tool).toMatch(new RegExp(`may not run ${tool}`))

  // Built-in tools in switch (e.tool) CANNOT bypass their dedicated rules even when named in orch_delegate_tools
  expect(await frame($, 'set', { key: 'orch_delegate_tools', value: `Read,Write,Edit,Bash,Agent,SendMessage,Monitor,CronCreate,ScheduleWakeup,${DEFAULT_DELEGATE_TOOLS}` }))
    .toBe(`Read,Write,Edit,Bash,Agent,SendMessage,Monitor,CronCreate,ScheduleWakeup,${DEFAULT_DELEGATE_TOOLS}`)
  expect(denial(await $.tool.call({ tool: 'Read', file_path: '/repo/src/a.ts' }))).toMatch(/may not run Read/)
  expect(denial(await $.tool.call({ tool: 'Write', file_path: '/repo/src/a.ts', content: 'x' }))).toMatch(/may Write only/)
  expect(denial(await edit($))).toMatch(/may not run Edit/)
  expect(denial(await $.tool.call({ tool: 'Bash', command: 'git status' }))).toMatch(/may not run Bash/)
  expect(denial(await $.tool.call({ tool: 'Monitor', command: 'git status', description: 'd', timeout_ms: 1 }))).toMatch(/may not run Monitor/)
  expect(denial(await $.tool.call({ tool: 'Agent', prompt: 'p', description: 'd', subagent_type: 'fork' }))).toMatch(/Set model: opus\|sonnet\|haiku/)
  expect(denial(await $.tool.call({ tool: 'SendMessage', to: UNKNOWN, message: 'hi' }))).toMatch(/no agent/)
  expect(denial(await $.tool.call({ tool: 'CronCreate', prompt: '/model opus', cron: '*/5 * * * *' }))).toMatch(/may schedule only/)
  expect(denial(await $.tool.call({ tool: 'ScheduleWakeup', prompt: '/model opus', delaySeconds: 60 }))).toMatch(/may schedule only/)
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool })), tool).toBeUndefined()

  // Invalid $.junkd.set and /config writes are refused without changing stored config
  const writesBefore = rec.config.length
  for (const bad of ['mcp__*', 'bad name', 123, true, '[broken', '["bad name"]', '["ok", 42]']) {
    await expect(frame($, 'set', { key: 'orch_delegate_tools', value: bad }), String(bad)).rejects.toThrow(/not a valid delegate_tools/)
    const cfgRes = (await frame($, 'config', { key: 'junkd.orch_delegate_tools', value: bad })) as { deny?: string }
    expect(cfgRes.deny, String(bad)).toMatch(/not a valid delegate_tools/)
  }
  expect(rec.config.length).toBe(writesBefore)

  // /config write with JSON array string normalizes and updates runtime guard
  await frame($, 'config', { key: 'junkd.orch_delegate_tools', value: '["mcp__c__Three","mcp__d__Four"]' })
  expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe('mcp__c__Three,mcp__d__Four')
  expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_delegate_tools', value: 'mcp__c__Three,mcp__d__Four' })
  expect(denial(await $.tool.call({ tool: 'mcp__c__Three' }))).toBeUndefined()
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool })), tool).toMatch(new RegExp(`may not run ${tool}`))

  // Pane rendering and editing on both terminal and desktop surfaces (preserves a-p, assigns r)
  await frame($, 'set', { key: 'orch_delegate_tools', value: DEFAULT_DELEGATE_TOOLS })
  await orchCmd($, 'panel')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'junkd', surface, ...PANE })
    const t = await texts(ui)
    expect(t).toContain('Main-loop delegate tools')
    expect(t).toContain('a-z')
    const buttons = await ui.findAll({ type: 'Button' })
    expect(buttons.find(b => b.key === 'orch:delegate_tools-focus')?.props.hotkey).toBe('r')
    expect(buttons.find(b => b.key === 'orch:auto_merge_allow_pm_review')?.props.hotkey).toBe('p')
    await hotkey(ui, 'r')
    expect(await ui.find({ key: 'orch:delegate_tools-focus' })).toBeDefined()

    const field = () => ui.findAll({ type: 'Input' }).then(xs => xs.find(i => /^orch:delegate_tools/.test(i.key ?? '')))
    expect((await field())?.key).toBeDefined()
    await ui.input({ key: (await field())!.key!, text: ' mcp__x__Alpha , mcp__y__Beta ' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_delegate_tools', value: 'mcp__x__Alpha,mcp__y__Beta' })
    expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe('mcp__x__Alpha,mcp__y__Beta')
    expect(denial(await $.tool.call({ tool: 'mcp__x__Alpha' }))).toBeUndefined()

    const wCount = rec.config.length
    for (const bad of ['mcp__*', 'bad name', '[broken']) {
      await ui.input({ key: (await field())!.key!, text: bad })
      expect(await texts(ui), bad).toMatch(/not a valid delegate_tools/)
    }
    expect(rec.config.length).toBe(wCount)
    expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe('mcp__x__Alpha,mcp__y__Beta')

    // Empty string clears external delegate tools
    await ui.input({ key: (await field())!.key!, text: '' })
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_delegate_tools', value: '' })
    expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe('')
    for (const tool of RELAY_TOOLS)
      expect(denial(await $.tool.call({ tool })), tool).toMatch(new RegExp(`may not run ${tool}`))

    // Reset back to default for the next surface
    await ui.input({ key: (await field())!.key!, text: DEFAULT_DELEGATE_TOOLS })
    expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe(DEFAULT_DELEGATE_TOOLS)
    await ui.unmount()
  }
})

test('orch_delegate_tools options at load: custom list, empty disables, invalid falls back to default', { ...WITH_FRAME, options: { orch_delegate_tools: '' } }, async ($, on) => {
  world(on)
  await start($)
  expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe('')
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool })), tool).toMatch(new RegExp(`may not run ${tool}`))
})

test('orch_delegate_tools invalid option at load falls back to default relay tools', { ...WITH_FRAME, options: { orch_delegate_tools: 'mcp__*' } }, async ($, on) => {
  world(on)
  await start($)
  expect(await frame($, 'get', { key: 'orch_delegate_tools' })).toBe(DEFAULT_DELEGATE_TOOLS)
  for (const tool of RELAY_TOOLS)
    expect(denial(await $.tool.call({ tool })), tool).toBeUndefined()
})

test('P2.5: module-level tool.call on a Fable main loop passes default relay MCP tools to the underlying handler while other MCP tools are denied', async ($, on) => {
  const rec = world(on)
  await start($)
  for (const tool of RELAY_TOOLS) {
    const allowed = await $.tool.call({ tool, prompt: 'run checks' })
    expect(denial(allowed), tool).toBeUndefined()
    expect((allowed as { result?: string }).result, tool).toBe('ok')
  }
  const denied = await $.tool.call({ tool: 'mcp__atlassian__getJiraIssue', issue: 'FREE-2' })
  expect(denial(denied)).toMatch(/^Orchestrator mode \(orch\): the main loop may not run mcp__atlassian__getJiraIssue\./)
  const deniedOther = await $.tool.call({ tool: 'mcp__other__Tool', arg: 1 })
  expect(denial(deniedOther)).toMatch(/^Orchestrator mode \(orch\): the main loop may not run mcp__other__Tool\./)
  const deniedUnknown = await $.tool.call({ tool: 'mcp__relay__Unknown', arg: 1 })
  expect(denial(deniedUnknown)).toMatch(/^Orchestrator mode \(orch\): the main loop may not run mcp__relay__Unknown\./)
  expect(rec.toolCalls).toEqual([...RELAY_TOOLS])
})

test('P2.5: module-level mcp__relay__WorkerStart validates base_url, sandbox/read_only, and placed cwd (symlinks, trailing slashes, unplaceable)', async ($, on) => {
  const rec = world(on)
  await start($)
  const call = (args: Record<string, unknown>) => $.tool.call({ tool: 'mcp__relay__WorkerStart', prompt: 'run', ...args })
  // Allowed: omitted cwd, safe cwd (with and without trailing slash), read_only + read-only
  expect(denial(await call({}))).toBeUndefined()
  expect(denial(await call({ cwd: '/repo', sandbox: 'workspace-write' }))).toBeUndefined()
  expect(denial(await call({ cwd: '/repo/', sandbox: 'workspace-write' }))).toBeUndefined()
  expect(denial(await call({ cwd: '/repo.task-1', read_only: true, sandbox: 'read-only' }))).toBeUndefined()
  // Denied: base_url, unsafe sandbox, read_only conflict
  expect(denial(await call({ base_url: 'http://127.0.0.1:9999' }))).toMatch(/may not override base_url/)
  expect(denial(await call({ sandbox: 'danger-full-access' }))).toMatch(/sandbox must be "read-only" or "workspace-write"/)
  expect(denial(await call({ read_only: true, sandbox: 'workspace-write' }))).toMatch(/read_only conflicts with writable sandbox/)
  // Denied: protected cwd directly, parent of configDir, unplaceable dir, and symlink resolving to configDir
  expect(denial(await call({ cwd: '/' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/fake' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: CFG }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/home/u/.claude/plugins' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/home/u/.junk-drawer/relay' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/missing/worktree' }))).toMatch(/can't be placed/)
  rec.links['/repo/cfglink'] = CFG
  expect(denial(await call({ cwd: '/repo/cfglink' }))).toMatch(/resolves to a protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/repo/cfglink/' }))).toMatch(/resolves to a protected config\/plugin directory/)

  // Omitted/blank cwd inherits session cwd: unsafe session cwd is denied, /repo is allowed
  for (const unsafeSessionCwd of ['/home/u', '/', '/home/u/.claude', '/home/u/.junk-drawer']) {
    rec.cwd = unsafeSessionCwd
    expect(denial(await call({})), `omitted cwd session=${unsafeSessionCwd}`).toMatch(/inherited session cwd .* protected config\/plugin directory/)
    expect(denial(await call({ cwd: '   ' })), `blank cwd session=${unsafeSessionCwd}`).toMatch(/inherited session cwd .* protected config\/plugin directory/)
  }
  rec.cwd = '/missing/session-dir'
  expect(denial(await call({}))).toMatch(/inherited session cwd .* can't be placed/)
  rec.cwd = '/repo'
  expect(denial(await call({}))).toBeUndefined()

  // Custom CLAUDE_CONFIG_DIR outside $HOME still protects $HOME/.claude, $HOME/.junk-drawer, JUNK_DRAWER_HOME, RELAY_HOME
  rec.env.CLAUDE_CONFIG_DIR = '/tmp/custom-claude'
  rec.env.JUNK_DRAWER_HOME = '/opt/jd-home'
  rec.env.RELAY_HOME = '/srv/relay-home'
  expect(denial(await call({ cwd: '/home/u' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/opt/jd-home' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/srv/relay-home' }))).toMatch(/protected config\/plugin directory/)
  expect(denial(await call({ cwd: '/repo' }))).toBeUndefined()

  // Only the 6 allowed calls reached the underlying handler
  expect(rec.toolCalls).toEqual([
    'mcp__relay__WorkerStart', 'mcp__relay__WorkerStart', 'mcp__relay__WorkerStart',
    'mcp__relay__WorkerStart', 'mcp__relay__WorkerStart', 'mcp__relay__WorkerStart',
  ])
})

test('stages: rows and defaults by run; the args a pick runs with; the config\'s security; what counts as a run', () => {
  const ids = (args: string, o = { ui_review: true, monitor_pr: false }, sec = false) => stageRows(args, o, sec).map(r => `${r.id}${r.locked ? '!' : ''}=${r.on ? 1 : 0}`)
  expect(ids('T-1')).toEqual(['implement!=1', 'verify!=1', 'test-audit=1', 'ui=1', 'e2e=1', 'test-plan=0', 'pr-monitor=0'])
  expect(ids('T-1', { ui_review: false, monitor_pr: true })).toEqual(['implement!=1', 'verify!=1', 'test-audit=1', 'ui=0', 'e2e=1', 'test-plan=0', 'pr-monitor=1'])
  for (const args of ['all', 'all --rounds 2', 'batch 3 --single-pr', 'chain --single-pr=int/x'])
    expect(ids(args, undefined, true), args).toEqual(['implement!=1', 'verify!=1', 'test-audit=1', 'ui=1', 'e2e=1', 'test-plan=0', 'security=1', 'direction=1', 'pr-monitor=0'])
  for (const args of ['batch 3', 'chain 2', 'T-1 T-2', 'tall order', '', 'make all buttons blue', 'free remove all debug logs', 'free fix it --single-pr']) expect(ids(args).some(x => x.startsWith('direction')), args).toBe(false)
  const rows = stageRows('all', { ui_review: true, monitor_pr: false }, true)
  expect(stageArgs('all', rows)).toBe('all --skip none --models default')
  rows.find(r => r.id === 'test-audit')!.on = false
  rows.find(r => r.id === 'direction')!.on = false
  rows.find(r => r.id === 'test-plan')!.on = true
  rows.find(r => r.id === 'pr-monitor')!.on = true
  expect(stageArgs(' all ', rows)).toBe('all --skip test-audit,direction --with test-plan,pr-monitor --models default')
  expect(stageArgs('', stageRows('', { ui_review: true, monitor_pr: false }, false))).toBe('--skip none --models default')
  const customRows = stageRows('all', { ui_review: true, monitor_pr: false, model_implement: 'sonnet', model_verify: 'opus' }, false)
  expect(customRows.find(r => r.id === 'implement')?.model).toBe('sonnet')
  expect(customRows.find(r => r.id === 'verify')?.model).toBe('opus')
  expect(customRows.find(r => r.id === 'ui')?.model).toBe('default')
  expect(modelArgs(customRows)).toBe('--models implement=sonnet,verify=opus')
  expect(stageArgs('all', customRows)).toBe('all --skip none --models implement=sonnet,verify=opus')
  expect(stageArgs('all --models implement=haiku', customRows)).toBe('all --models implement=haiku --skip none')
  expect(nextStageModel('default')).toBe('opus')
  expect(nextStageModel('opus')).toBe('sonnet')
  expect(nextStageModel('sonnet')).toBe('haiku')
  expect(nextStageModel('haiku')).toBe('default')
  expect(nextStageModel('relay:deepseek-41-flash')).toBe('default')
  expect(declaresSecurity('---\nbackend: adhoc\ncapabilities:\n  web: { run: "x" }\n  security: { severity: high }\n---\n')).toBe(true)
  expect(declaresSecurity('---\ncapabilities:\r\n  security: { severity: low }\r\n---\r\n')).toBe(true)
  expect(declaresSecurity('---\ncapabilities:\n  web: { run: "x" }\nsecurity: { severity: high }\n---\n')).toBe(false) // not under capabilities
  expect(declaresSecurity('---\ncapabilities:\n  web: { run: "x" } # security: later\n---\n')).toBe(false)
  expect(declaresSecurity('---\nbackend: adhoc\n---\n')).toBe(false)
  expect(unsupportedBackend('---\nbackend: github-issues\n---\n')).toBe('github-issues')
  expect(unsupportedBackend('---\r\nbackend: "jira" # later\r\n---\r\n')).toBe('jira')
  for (const ok of ['---\nbackend: adhoc\n---\n', '---\nbackend: "linear-mcp" # mcp\n---\n', "---\nbackend: 'manifest'\n---\n", '---\nbackend:\n---\n', '---\ntasks_dir: .orch/tasks\n---\n', '---\n---\nbackend: github-issues\n', 'backend: github-issues\n'])
    expect(unsupportedBackend(ok), ok).toBeUndefined()
  for (const args of ['panel', 'watchdog', 'watchdog on', 'dashboard', 'dashboard close']) expect(isRun(args), args).toBe(false)
  for (const args of ['', 'all', 'T-1', 'panel-fix the header', 'batch 2']) expect(isRun(args), args).toBe(true)
  for (const args of ['all --skip none', 'all --with test-plan', '--skip=ui', 'T-1 --skip e2e --rounds 2']) expect(hasStageFlags(args), args).toBe(true)
  for (const args of ['all', 'skip the header', 'all --skipper', '--without x']) expect(hasStageFlags(args), args).toBe(false)
  for (const args of ['all --models default', 'all --models implement=sonnet', '--models=verify=opus']) expect(hasModelFlags(args), args).toBe(true)
  for (const args of ['all', 'all --model opus', 'models check']) expect(hasModelFlags(args), args).toBe(false)
  expect(isUnattended('all --unattended')).toBe(true)
  expect(isUnattended('all --unattended-ish')).toBe(false)
})

const STAGES_PANE = { ...PANE, requestId: 'orch-stages', props: { ...PANE.props, title: 'orch stages' } } as const
// A world for the picker: the downstream skill answers with its args, the pane gets the keys when it opens, the
// clock's waits return at once, and the transcript lines are kept.
function pickerWorld(on: On, o: { focus?: boolean } = {}) {
  const rec = world(on)
  const ran: string[] = []
  const logs: string[] = []
  const sleeps: number[] = []
  on('command.run', { command: 'junkd:orch' }, (_$, e) => {
    ran.push(e.args)
    return { text: `downstream ${e.args}` }
  })
  on('clock.sleep', (_$, e) => { sleeps.push(e.ms); return { value: undefined } })
  on('ui.log', (_$, e) => { logs.push(e.text); return { value: undefined } })
  if (o.focus !== false) rec.focused.push('orch-stages')
  return { rec, ran, logs, sleeps }
}
const stagesOpens = (rec: ReturnType<typeof world>) => rec.opened.filter(id => id === 'orch-stages').length
const stagesCloses = (rec: ReturnType<typeof world>) => rec.closed.filter(id => id === 'orch-stages').length

test('a typed run opens the picker focused and answers itself: rows as [x]/[ ], locked rows drawn without a key, run on enter or r, q cancels', async ($, on) => {
  const { rec, ran } = pickerWorld(on)
  await start($)
  expect(await orchCmd($, 'all --rounds 2')).toEqual({})
  expect(ran).toEqual([])
  expect(rec.opened).toEqual(['orch-stages'])
  expect(rec.focus).toEqual([true])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'junkd', surface, ...STAGES_PANE })
    const t = await texts(ui)
    expect(t).toContain('/junkd:orch all --rounds 2')
    expect(t).toMatch(/\[x\] implement +\n?/)
    expect(t).toContain('locked')
    const buttons = await ui.findAll({ type: 'Button' })
    expect(buttons.filter(b => b.props.hotkey !== undefined && /^[a-z]$/.test(String(b.props.hotkey))).map(b => `${b.props.hotkey}:${b.key}`)).toEqual(
      ['a:stage:test-audit', 'b:stage:ui', 'c:stage:e2e', 'd:stage:test-plan', 'e:stage:direction', 'f:stage:pr-monitor', 'r:stages:run', 'q:stages:cancel'],
    )
    expect(buttons.filter(b => /^[1-9]$/.test(String(b.props.hotkey ?? ''))).map(b => `${b.props.hotkey}:${b.key}`)).toEqual(
      ['1:stage-model:implement', '2:stage-model:verify', '3:stage-model:ui', '4:stage-model:test-plan', '5:stage-model:direction', '6:stage-model:pr-monitor'],
    )
    expect(buttons.some(b => /^stage:(implement|verify)$/.test(b.key ?? ''))).toBe(false) // implement and verify: no flip key
    expect(buttons.find(b => b.key === 'stage:test-plan')?.props.label).toMatch(/^\[ \] test-plan/)
    expect(buttons.find(b => b.key === 'stage:ui')?.props.label).toMatch(/^\[x\] ui/)
    expect(buttons.find(b => b.key === 'stage-model:implement')?.props.label).toMatch(/^\[default\]/)
    await ui.unmount()
  }
})

test('defaults come from the settings: ui follows ui_review, pr-monitor follows monitor_pr; security shows only when the config declares it', { options: { orch_ui_review: false, orch_monitor_pr: true } }, async ($, on) => {
  const { rec } = pickerWorld(on)
  rec.cwd = '/work'
  rec.git['/work'] = REPO
  await start($)
  await orchCmd($, 'T-1')
  let ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal' as Surface, ...STAGES_PANE })
  let labels = (await ui.findAll({ type: 'Button' })).map(b => String(b.props.label))
  expect(labels.find(l => / ui/.test(l))).toMatch(/^\[ \] ui/)
  expect(labels.find(l => /pr-monitor/.test(l))).toMatch(/^\[x\] pr-monitor/)
  expect(labels.some(l => /security|direction/.test(l))).toBe(false)
  await ui.unmount()
  rec.files[`${REPO}/.orch/config.md`] = '---\nbackend: adhoc\ncapabilities:\n  security: { severity: high }\n---\n'
  await orchCmd($, 'T-1')
  ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal' as Surface, ...STAGES_PANE })
  labels = (await ui.findAll({ type: 'Button' })).map(b => String(b.props.label))
  expect(labels.find(l => /security/.test(l))).toMatch(/^\[x\] security/)
  await ui.unmount()
  // the read-only fallback config counts too
  delete rec.files[`${REPO}/.orch/config.md`]
  rec.files[`${REPO}/.claude/orch.config.md`] = '---\ncapabilities:\n  security: { severity: low }\n---\n'
  await orchCmd($, 'T-1')
  ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal' as Surface, ...STAGES_PANE })
  expect((await ui.findAll({ type: 'Button' })).some(b => b.key === 'stage:security')).toBe(true)
  await ui.unmount()
})

test('a config whose backend the scripts refuse: the picker closes again and the run passes through to the skill\'s stop', async ($, on) => {
  const { rec, ran, logs } = pickerWorld(on)
  rec.cwd = '/work'
  rec.git['/work'] = REPO
  rec.files[`${REPO}/.orch/config.md`] = '---\nbackend: github-issues\n---\n'
  await start($)
  expect(await orchCmd($, 'all')).toEqual({ text: 'downstream all' })
  expect(ran).toEqual(['all'])
  expect(stagesOpens(rec)).toBe(1)
  expect(stagesCloses(rec)).toBe(1)
  expect(logs).toEqual([])
  rec.files[`${REPO}/.orch/config.md`] = '---\nbackend: adhoc\n---\n'
  expect(await orchCmd($, 'all')).toEqual({})
  expect(ran).toEqual(['all'])
})

test('a letter flips its row; run starts the same command again with --skip and --with, and closes the picker; untouched, --skip none', async ($, on) => {
  const { rec, ran, logs } = pickerWorld(on)
  await start($)
  for (const surface of SURFACES) {
    ran.splice(0)
    await orchCmd($, 'all')
    const ui = await $.ui.mount({ plugin: 'junkd', surface, ...STAGES_PANE })
    await hotkey(ui, 'a') // test-audit off
    await hotkey(ui, 'd') // test-plan on
    await hotkey(ui, 'e') // direction off
    await hotkey(ui, 'e') // and on again
    expect((await ui.find({ key: 'stage:test-audit' }))?.props.label).toMatch(/^\[ \] test-audit/)
    expect(await texts(ui)).toContain('default on')
    await ui.press({ key: 'stages:run' })
    expect(ran).toEqual(['all --skip test-audit --with test-plan --models default'])
    await ui.unmount()
  }
  ran.splice(0)
  await orchCmd($, 'T-1 --rounds 2')
  const ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal' as Surface, ...STAGES_PANE })
  await hotkey(ui, '1') // implement: default -> opus
  await hotkey(ui, '1') // implement: opus -> sonnet
  await hotkey(ui, '2') // verify: default -> opus
  expect((await ui.find({ key: 'stage-model:implement' }))?.props.label).toMatch(/^\[sonnet\]/)
  expect((await ui.find({ key: 'stage-model:verify' }))?.props.label).toMatch(/^\[opus\]/)
  await hotkey(ui, 'r')
  expect(ran).toEqual(['T-1 --rounds 2 --skip none --models implement=sonnet,verify=opus'])
  await ui.unmount()
  expect(stagesOpens(rec)).toBe(3)
  expect(stagesCloses(rec)).toBe(3)
  expect(logs).toEqual([])
})

test('cancel: q, or the person\'s close (esc, ×), runs nothing and says one line; a later run opens the picker again', { plugins: [{ name: 'shut-stages', register(on) { on('command.run', { command: 'shut' }, async $ => { await $.ui.close({ id: 'orch-stages' }); return {} }) } }] }, async ($, on) => {
  const { rec, ran, logs } = pickerWorld(on)
  await start($)
  await orchCmd($, 'all')
  const ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal' as Surface, ...STAGES_PANE })
  await hotkey(ui, 'q')
  await ui.unmount()
  expect(ran).toEqual([])
  expect(logs).toEqual(['orch: cancelled'])
  expect(stagesCloses(rec)).toBe(1)
  await orchCmd($, 'chain 2')
  await run($, 'shut', '') // a close from outside the module, as esc or the × mark is to it
  expect(ran).toEqual([])
  expect(logs).toEqual(['orch: cancelled', 'orch: cancelled'])
  // the picker is gone: its pane draws the engine's own box
  const after = await $.ui.mount({ plugin: 'junkd', surface: 'terminal' as Surface, ...STAGES_PANE })
  expect(await after.find({ key: 'stages:run' })).toBeUndefined()
  await after.unmount()
  expect(stagesOpens(rec)).toBe(2)
})

test('no picker when the stages are given, the run is unattended, nobody typed it, or it is panel, watchdog or dashboard', async ($, on) => {
  const { rec, ran } = pickerWorld(on)
  on('command.run', { command: 'junkd:dashboard' }, () => ({ text: 'dash' }))
  await start($)
  for (const args of ['all --skip none', 'all --skip ui,e2e', 'T-1 --with test-plan', 'batch 2 --skip=ui', 'all --models default', 'all --models implement=sonnet', 'all --unattended']) {
    expect(await orchCmd($, args), args).toEqual({ text: `downstream ${args}` })
  }
  for (const kind of ['scheduled-trigger', 'sdk', 'plugin'] as const) {
    const origin = kind === 'plugin' ? { kind, name: 'x' } : { kind }
    await $.command.run({ command: 'junkd:orch', args: 'all', origin, presentation: { isFullscreen: false, columns: 120 } } as Args<'command.run'>)
  }
  expect(ran).toEqual(['all --skip none', 'all --skip ui,e2e', 'T-1 --with test-plan', 'batch 2 --skip=ui', 'all --models default', 'all --models implement=sonnet', 'all --unattended', 'all', 'all', 'all'])
  await orchCmd($, 'panel')
  expect(rec.opened).toEqual(['orch'])
  await orchCmd($, 'watchdog off')
  expect(stagesOpens(rec)).toBe(0)
  expect(ran.length).toBe(10)
})

test('fallback: a picker that is not placed, not listed, or never gets the keys passes the command through unchanged and leaves no pane', async ($, on) => {
  const { rec, ran, sleeps } = pickerWorld(on, { focus: false })
  await start($)
  sleeps.splice(0) // the other features' waits at start
  expect(await orchCmd($, 'all')).toEqual({ text: 'downstream all' }) // placed, but the engine lists no such pane
  expect(stagesOpens(rec)).toBe(1)
  expect(stagesCloses(rec)).toBe(1)
  expect(sleeps).toEqual([])
  rec.unfocused.push('orch-stages') // listed, the keys never granted: asked five times, then passed through
  expect(await orchCmd($, 'T-2')).toEqual({ text: 'downstream T-2' })
  expect(sleeps).toEqual([150, 150, 150, 150, 150])
  expect(stagesCloses(rec)).toBe(2)
  rec.notPlaced = true
  expect(await orchCmd($, 'T-1')).toEqual({ text: 'downstream T-1' })
  expect(stagesCloses(rec)).toBe(3)
  expect(ran).toEqual(['all', 'T-2', 'T-1'])
})
