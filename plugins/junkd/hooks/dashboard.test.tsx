// The orch dashboard: the `$`-free half (dashboard.ts: the task store's parsers, the phases, the merge, the status),
// then the whole module over a world in memory: /junkd:dashboard and /junkd:orch dashboard, the status.js they write
// (atomically, beside a copy of the page), the cadence while the `open` flag is there, the phases each spawn opens and
// its end closes, the history kept across a reload, the two settings rows and the orch pane's `dashboard: open ▸`.
// Nothing touches a real home: every fs, process and session call is answered by `world`.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'
import type { AgentInfo, Args, On } from 'claude-code'
import {
  HOUR, MAX_AGENT_EVENTS, MAX_EVENTS, buildStatus, columnOf, ctxText, isRelayPuppet, isTaskFile, kindOf, mapRelayJobs, mergePhases, openArgv, orchRoot, parseTask,
  parseVerification, readStatusJs, relTo, relaySocketPath, roleOf, shortModel, stateOf, statusJs, stepOf, taskOf, tasksDirOf,
  type Phase, type Status,
} from './dashboard.ts'
import { DASH_OFF } from './dashboard.tsx'

const CFG = '/fake/cfg'
const HOME = '/home/u'
const REPO = '/repo'
const HASH = 'abcd1234'
const DIR = `${CFG}/junkd/orch/dashboard/${HASH}`
const STATUS = `${DIR}/status.js`
const FLAG = `${DIR}/open`
const PAGE = `${DIR}/index.html`
const TASKS = `${REPO}/.orch/tasks`
const SID = 'sess-1'
const RECORDS = `${CFG}/junkd/orch/_agents/${SID}`
const T0 = 1_700_000_000_000
const SEC = 1000
// The plugin's root as the module sees it ($.plugin.root): this file's folder is its hooks/.
const ROOT = String((import.meta as unknown as { dir: string }).dir).replace(/\/hooks\/?$/, '')
const PAGE_SRC = `${ROOT}/skills/orch/dashboard`

const phase = (p: Partial<Phase> = {}): Phase => ({ agent: 'impl', model: 'opus', kind: 'implement', start: 100, end: 200, ctx: '—', ...p })

// the pure parts ----------------------------------------------------------------------------------------------------

test('parseTask: the frontmatter of a task file, CRLF as LF; no frontmatter or an unclosed one is no task', () => {
  const crlf = ['---', 'id: T3', 'title: "the CRLF one"', 'status: in_progress # a comment', 'deps: [T1, "T2"]', '---', 'body'].join('\r\n')
  expect(parseTask('T3.md', crlf)).toEqual({ id: 'T3', title: 'the CRLF one', status: 'in_progress', deps: ['T1', 'T2'] })
  // a block list, a missing id (the file's name) and a missing status (todo)
  expect(parseTask('T9.md', '---\ntitle: nine\ndeps:\n  - T1\n  - T4\n---\n')).toEqual({ id: 'T9', title: 'nine', status: 'todo', deps: ['T1', 'T4'] })
  expect(parseTask('T5.md', '---\nid: T5\ndeps: []\n---\n')).toEqual({ id: 'T5', title: '', status: 'todo', deps: [] })
  expect(parseTask('x.md', '# no frontmatter\nid: X\n')).toBe(undefined)
  expect(parseTask('x.md', '---\nid: X\nno close\n')).toBe(undefined)
  expect(parseTask('x.md', '')).toBe(undefined)
})

test('isTaskFile: *.md not starting with _; tasksDirOf: the config\'s tasks_dir under .orch/, else .orch/tasks', () => {
  expect(['T1.md', 'T10.MD', '_notes.md', '_notes-T1.md', 'T1.template.html', 'README'].filter(isTaskFile)).toEqual(['T1.md', 'T10.MD'])
  expect(tasksDirOf('---\ntasks_dir: .orch/backlog/\n---')).toBe('.orch/backlog')
  expect(tasksDirOf('tasks_dir: ".orch/b" # mine\r\n')).toBe('.orch/b')
  for (const bad of ['tasks_dir: /etc', 'tasks_dir: .orch/../x', 'tasks_dir: tasks', '', undefined]) expect(tasksDirOf(bad), String(bad)).toBe('.orch/tasks')
})

const TABLE = (round: number, rows: string[]) =>
  [`## Verification round ${round}`, '', '| Criterion | Evidence | Verdict |', '|---|:--:|---|', ...rows, ''].join('\n')

test('parseVerification: the last round\'s table: AC and ACX counted apart, PASS passes, FAIL and PM-REVIEW named', () => {
  const text = [
    '# T17', '',
    TABLE(1, ['| AC1 gates | x | FAIL |', '| AC2 page | x | FAIL |']),
    TABLE(2, [
      '| AC1 gates green | log | PASS |',
      '| AC2 the page | shot | PASS (with note) |',
      '| AC3 live | — | PM-REVIEW |',
      '| AC4 zoom | test | FAIL: viewport |',
      '| ACX1 mutants | 5/5 | PASS |',
      '| ACX2 crlf | run | FAIL |',
      '| Standing: lint | run | PASS |', // neither AC nor ACX: not counted
    ]),
    '## Notes', '| Criterion | Verdict |', '| AC9 | FAIL |', // another section's table: not this round's
  ].join('\n')
  expect(parseVerification(text)).toEqual({ round: 2, ac: [2, 4], acx: [1, 2], note: 'round 2: FAIL: AC4, ACX2 · PM-REVIEW: AC3' })
  // CRLF, an Item header, the verdict column found by name, all passing: no note
  const crlf = ['## Verification round 3', '| Item | Verdict | Evidence |', '|-|-|-|', '| AC1 | PASS | a |', '| ACX1 | PASS | b |'].join('\r\n')
  expect(parseVerification(crlf)).toEqual({ round: 3, ac: [1, 1], acx: [1, 1] })
  // a round with no table: the round alone
  expect(parseVerification('## Verification round 1\nnothing yet\n')).toEqual({ round: 1 })
  expect(parseVerification('# no verification\n| Criterion | Verdict |\n| AC1 | PASS |\n')).toBe(undefined)
})

test('parseVerification: the spec\'s `## Verification — <branch>` heading is round 1, the n-th such heading round n; a later round heading wins; `Verifications` is none', () => {
  const rows = ['| AC1 a | x | PASS |', '| AC2 b | x | FAIL |', '| ACX1 c | x | PM-REVIEW |']
  const table = ['| Criterion | Evidence | Verdict |', '|---|---|---|', ...rows, ''].join('\n')
  expect(parseVerification(`## Verification — task/T5-thing\n\n${table}`)).toEqual({ round: 1, ac: [1, 2], acx: [0, 1], note: 'round 1: FAIL: AC2 · PM-REVIEW: ACX1' })
  expect(parseVerification(`## Verification\n\n${table}`)).toMatchObject({ round: 1, ac: [1, 2] })
  expect(parseVerification(`## Verification — b\n\n${table}\n## Verification round 2\n\n| Criterion | Verdict |\n|-|-|\n| AC1 a | PASS |\n`)).toEqual({ round: 2, ac: [1, 1] })
  expect(parseVerification(`## Verification round 1\n\n${table}\n## Verification — b\n\n| Criterion | Verdict |\n|-|-|\n| AC1 a | PASS |\n`)).toEqual({ round: 2, ac: [1, 1] })
  expect(parseVerification(`## Verifications\n\n${table}`)).toBe(undefined)
  // the coordinator appends the same branch heading each re-verify: the n-th is round n; an explicit round keeps its N
  const again = (n: number) => `## Verification — task/T5-thing\n\n| Criterion | Verdict |\n|-|-|\n| AC1 a | ${n === 2 ? 'PASS' : 'FAIL'} |\n\n`
  expect(parseVerification(again(1) + again(2))).toEqual({ round: 2, ac: [1, 1] })
  expect(parseVerification(again(1) + again(2) + again(3))).toMatchObject({ round: 3, ac: [0, 1], note: 'round 3: FAIL: AC1' })
  expect(parseVerification(again(1) + '## Verification round 7\n\n| Criterion | Verdict |\n|-|-|\n| AC1 a | PASS |\n')).toEqual({ round: 7, ac: [1, 1] })
})

test('orchRoot climbs out of a task worktree to the checkout with .orch; relTo draws a path inside the root relative', () => {
  const has = (d: string) => d === '/r'
  expect(orchRoot('/r/.worktrees/T1', has)).toBe('/r')
  expect(orchRoot('/r/.worktrees/orch/.worktrees/T1', has)).toBe('/r')
  expect(orchRoot('/x/.worktrees/T1', has)).toBe('/x/.worktrees/T1') // none has one: the toplevel itself
  expect(orchRoot('/r', has)).toBe('/r')
  expect(relTo('/r', '/r/.worktrees/T1')).toBe('.worktrees/T1')
  expect(relTo('/r/', '/r/a')).toBe('a')
  expect(relTo('/r', '/rr/a')).toBe('/rr/a')
  expect(relTo('', '/a')).toBe('/a')
})

test('kindOf: implementer implements, then fixes after a verify; reviewers verify; others by their words', () => {
  expect(kindOf('junkd:implementer', 'impl-T1', false)).toBe('implement')
  expect(kindOf('junkd:implementer', 'impl-T1 verify', true)).toBe('fix')
  expect(kindOf('junkd:lead-implementer', '', true)).toBe('fix')
  for (const r of ['verify-coordinator', 'ui-reviewer', 'test-planner']) expect(kindOf(`junkd:${r}`, '', false), r).toBe('verify')
  expect(kindOf('general-purpose', 'review the diff', false)).toBe('verify')
  expect(kindOf('junkd:orch-ops', 'git push the branch', false)).toBe('done')
  expect(kindOf('junkd:orch-ops', 'open the PR', false)).toBe('done')
  expect(kindOf('general-purpose', 'write code', false)).toBe('implement')
  expect(kindOf('general-purpose', 'write code', true)).toBe('fix')
  expect(roleOf('junkd:implementer')).toBe('implementer')
  expect(roleOf('implementer')).toBe('implementer')
})

test('taskOf: a .worktrees/<id> folder first, then the earliest whole-word id in name, description, prompt', () => {
  const ids = ['T1', 'T12', 'T2']
  expect(taskOf(ids, { cwd: '/r/.worktrees/T2', name: 'impl-T1' })).toBe('T2')
  expect(taskOf(ids, { cwd: '/r/.worktrees/T2/', name: 'x' })).toBe('T2')
  expect(taskOf(ids, { cwd: '/r/.worktrees/T9', name: 'impl-T12' })).toBe('T12') // T12, not its prefix T1
  expect(taskOf(ids, { name: 'fix T2 then T1' })).toBe('T2')
  expect(taskOf(ids, { name: 'none', description: 'verify T1' })).toBe('T1')
  expect(taskOf(ids, { prompt: 'see T12a and T2' })).toBe('T2') // T12a is no whole word
  expect(taskOf(ids, { name: 'T3', prompt: '' })).toBe(undefined)
})

test('stateOf, shortModel, ctxText, stepOf', () => {
  expect((['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed', undefined] as const).map(stateOf)).toEqual(
    ['queued', 'running', 'waiting', 'waiting', 'done', 'dead', 'dead', 'running'])
  expect(['claude-opus-5-5', 'claude-haiku-5-5', 'Sonnet', 'gpt', ''].map(shortModel)).toEqual(['opus', 'haiku', 'sonnet', 'gpt', '—'])
  expect([undefined, NaN, 0, 999.6, 1000, 148_400].map(ctxText)).toEqual(['—', '—', '0', '1000', '1k', '148k'])
  expect(stepOf('Read', { file_path: '/a/b/c.ts' })).toBe('Read c.ts')
  expect(stepOf('Bash', { command: 'git   status\n-s' })).toBe('Bash git status -s')
  expect(stepOf('TodoWrite', {})).toBe('TodoWrite')
  expect(stepOf('Bash', { command: '  ', description: 'list' })).toBe('Bash list')
  const long = stepOf('Bash', { command: 'x'.repeat(200) })
  expect(long.length).toBe(80)
  expect(long.endsWith('…')).toBe(true)
})

test('mergePhases: the ones in memory win by agent and start, the ones read back are kept, start order', () => {
  const old1 = phase({ id: 'a1', start: 100, end: 150, open: true })
  const old2 = phase({ id: 'a0', agent: 'earlier', start: 50, end: 90 })
  const mine1 = phase({ id: 'a1', start: 100, end: 300, open: false })
  const mine2 = phase({ id: 'a2', start: 400 })
  expect(mergePhases([mine1, mine2], [old1, old2])).toEqual([old2, mine1, mine2])
  expect(mergePhases([], [old1])).toEqual([old1])
  // no id: keyed by agent name
  expect(mergePhases([phase({ agent: 'x', start: 1, end: 9 })], [phase({ agent: 'x', start: 1, end: 2 })])).toEqual([phase({ agent: 'x', start: 1, end: 9 })])
})

test('readStatusJs reads back what statusJs writes; anything else is undefined', () => {
  const s = buildStatus({ now: 5 * HOUR, windowH: 2, repo: 'r', branch: 'b', root: '', tasks: [], phases: {}, agents: [], events: [], usage: [] })
  expect(readStatusJs(statusJs(s))).toEqual(s)
  expect(statusJs(s).startsWith('window.ORCH = {')).toBe(true)
  expect(statusJs(s).endsWith('};\n')).toBe(true)
  for (const bad of [undefined, '', 'window.ORCH = {broken', 'var x = 1', 'window.ORCH = [1];', 'window.ORCH = null;']) expect(readStatusJs(bad), String(bad)).toBe(undefined)
  expect(readStatusJs('  window.ORCH = {"a":1}  ')).toEqual({ a: 1 } as never)
})

test('columnOf: the store\'s status; in_progress is verify while its last phase verifies', () => {
  expect(columnOf('done', [])).toBe('done')
  expect(columnOf(' Blocked ', [])).toBe('blocked')
  expect(columnOf('todo', [phase({ kind: 'verify' })])).toBe('todo')
  expect(columnOf('in_progress', [])).toBe('in_progress')
  expect(columnOf('in_progress', [phase({ kind: 'verify', start: 2 }), phase({ kind: 'fix', start: 3 })])).toBe('in_progress')
  expect(columnOf('in_progress', [phase({ kind: 'fix', start: 3 }), phase({ kind: 'verify', start: 4 })])).toBe('verify')
  expect(columnOf('verify', [])).toBe('verify')
  expect(columnOf('whatever', [])).toBe('todo')
})

test('buildStatus: the window ends now, open phases end now, implementer and verifier the latest of each, usage by kind', () => {
  const now = 100 * HOUR
  const s = buildStatus({
    now, windowH: 24, repo: 'r', branch: 'main', root: '/r',
    tasks: [
      { head: { id: 'T1', title: 'one', status: 'in_progress', deps: ['T0'] }, verdicts: { round: 2, ac: [3, 4], acx: [1, 2], note: 'round 2: FAIL: AC4' } },
      { head: { id: 'T2', title: 'two', status: 'todo', deps: [] } },
    ],
    phases: {
      T1: [
        phase({ agent: 'imp-a', kind: 'implement', start: 10, end: 20 }),
        phase({ agent: 'ver-a', kind: 'verify', start: 30, end: 40 }),
        phase({ agent: 'imp-b', kind: 'fix', start: 50, end: 50, open: true, id: 'x' }),
      ],
    },
    agents: [{ name: 'imp-b', role: 'implementer', model: 'opus', status: 'running', lastCallSec: 1, ctx: '1k', worktree: '.worktrees/T1' }],
    events: Array.from({ length: MAX_EVENTS + 5 }, (_, i) => ({ t: i, text: `e${i}`, kind: 'info' as const })),
    usage: [{ kind: 'five_hour', percentUsed: 41.6 }, { kind: 'seven_day', percentUsed: 12.4 }, { kind: 'spend_limit', percentUsed: 99 }],
  })
  expect(s.window).toEqual({ start: now - 24 * HOUR, end: now })
  expect(s.generatedAt).toBe(now)
  expect(s.mock).toBe(false)
  expect(s.usage).toEqual({ fiveHour: 42, week: 12 })
  expect(s.events.length).toBe(MAX_EVENTS)
  const [t1, t2] = s.tasks
  expect(t1).toMatchObject({ id: 'T1', column: 'in_progress', round: 2, ac: [3, 4], acx: [1, 2], note: 'round 2: FAIL: AC4', deps: ['T0'], implementer: 'imp-b', verifier: 'ver-a', worktree: '.worktrees/T1', lastActivity: now })
  expect(t1!.phases!.at(-1)!.end).toBe(now)
  expect(t2).toEqual({ id: 'T2', title: 'two', column: 'todo' })
})

test('openArgv: open on macOS, xdg-open elsewhere', () => {
  expect(openArgv('Darwin\n', '/p/index.html')).toEqual(['open', '/p/index.html'])
  expect(openArgv('Linux', '/p/index.html')).toEqual(['xdg-open', '/p/index.html'])
  expect(openArgv('', '/p/index.html')).toEqual(['xdg-open', '/p/index.html'])
})

// the module --------------------------------------------------------------------------------------------------------

type Opts = { os?: string; cwd?: string; top?: Record<string, string>; env?: Record<string, string> }
type Fail = { mv?: boolean | 'throw'; open?: 'exit' | 'deny'; hash?: boolean; list?: boolean; read?: string; agents?: boolean; usage?: boolean; write?: string | ((path: string) => boolean); relay?: 'exit' | 'badjson' | 'throw' }
type Rec = ReturnType<typeof world>
const TASK = (id: string, status: string, more = '') => `---\nid: ${id}\ntitle: task ${id}\nstatus: ${status}\ndeps: []\n---\n${more}`

function world(on: On, o: Opts = {}) {
  mock.store(on)
  mock.env(on, { CLAUDE_CONFIG_DIR: CFG, HOME, ...(o.env ?? {}) })
  const clock = mock.clock(on, { now: T0 })
  const files: Record<string, string> = {
    [`${PAGE_SRC}/orch-dashboard.html`]: '<html>the page</html>',
    [`${PAGE_SRC}/scale.js`]: '// the scale',
    [`${REPO}/.orch/config.md`]: '---\ntasks_dir: .orch/tasks\n---\n',
    [`${TASKS}/T1.md`]: TASK('T1', 'done'),
    [`${TASKS}/T2.md`]: TASK('T2', 'in_progress', TABLE(2, ['| AC1 a | x | PASS |', '| AC2 b | x | PM-REVIEW |', '| ACX1 c | x | FAIL |'])).replace(/\n/g, '\r\n'),
    [`${TASKS}/T3.md`]: TASK('T3', 'todo'),
    [`${TASKS}/T10.md`]: TASK('T10', 'blocked'),
    [`${TASKS}/notes.md`]: '# no frontmatter here\n',
    [`${TASKS}/_notes-T2.md`]: TASK('NOTE', 'todo'),
  }
  const rec = {
    clock,
    files,
    writes: [] as string[], // fs.write paths in order
    runs: [] as string[][],
    toasts: [] as string[],
    opened: [] as string[], // ui.open ids
    config: [] as { key: string; value: unknown }[],
    agents: [] as AgentInfo[],
    cwd: o.cwd ?? REPO,
    top: o.top ?? { [REPO]: REPO } as Record<string, string>,
    branch: 'task/T19-dashboard',
    nextAgent: 'a1',
    spawnModel: 'claude-haiku-5-5',
    rateLimits: [{ kind: 'five_hour', percentUsed: 41.6 }, { kind: 'seven_day', percentUsed: 12 }],
    sid: SID,
    tokens: undefined as number | undefined,
    window: 1_000_000,
    onClear: undefined as (() => Promise<void>) | undefined,
    onWrite: undefined as ((path: string) => Promise<void> | void) | undefined,
    onList: undefined as ((path: string) => Promise<void> | void) | undefined,
    denyTool: undefined as ((e: unknown) => boolean) | undefined,
    fail: {} as Fail,
    hashes: {} as Record<string, string>, // a toplevel's own folder hash (else HASH)
    relayJobs: [] as Record<string, unknown>[],
    worktrees: [] as string[],
  }
  const done = (stdout = '', exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  const isDir = (p: string) => Object.keys(files).some(f => f.startsWith(`${p.replace(/\/+$/, '')}/`))
  on('fs.read', (_$, e) => {
    if (rec.fail.read === e.path) throw new Error(`EACCES ${e.path}`)
    if (!(e.path in files)) throw new Error(`ENOENT ${e.path}`)
    return { value: files[e.path]! }
  })
  on('fs.write', async (_$, e) => {
    if (typeof rec.fail.write === 'function' ? rec.fail.write(e.path) : rec.fail.write === e.path) throw new Error(`ENOSPC ${e.path}`)
    if (rec.onWrite) await rec.onWrite(e.path)
    rec.writes.push(e.path)
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.exists', (_$, e) => ({ value: e.path in files || isDir(e.path) }))
  on('fs.stat', (_$, e) => ({ value: { kind: isDir(e.path) ? ('dir' as const) : ('file' as const), size: 0, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('fs.list', async (_$, e) => {
    if (rec.onList) await rec.onList(e.path)
    if (rec.fail.list && e.path === TASKS) throw new Error('EACCES')
    const base = `${e.path.replace(/\/+$/, '')}/`
    const names = new Map<string, 'file' | 'dir'>()
    for (const f of Object.keys(files)) {
      if (!f.startsWith(base)) continue
      const rest = f.slice(base.length)
      const [head, ...more] = rest.split('/')
      names.set(head!, more.length ? 'dir' : 'file')
    }
    if (!names.size && !(e.path in files)) throw new Error(`ENOENT ${e.path}`)
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 1, isLink: false, mtimeMs: 0 })) }
  })
  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    rec.runs.push(argv)
    if (argv[0] === 'bash' && argv[2]?.includes('jd_hash8')) return rec.fail.hash ? done('', 1) : done(`${rec.hashes[argv.at(-1)!] ?? HASH}\n`)
    if (argv[0] === 'git' && argv.includes('--show-toplevel')) {
      const top = rec.top[argv[2]!]
      return top === undefined ? done('', 128) : done(`${top}\n`)
    }
    if (argv[0] === 'git' && argv.includes('--abbrev-ref')) return done(`${rec.branch}\n`)
    if (argv[0] === 'git' && argv.includes('worktree') && argv.includes('--porcelain')) {
      return rec.worktrees.length ? done(rec.worktrees.map(w => `worktree ${w}\n`).join('\n')) : done('', 128)
    }
    if (argv[0] === 'git') return done('', 128)
    if (argv[0] === 'python3' || argv[0] === 'node') {
      if (rec.fail.relay === 'throw') throw new Error('relay probe boom')
      if (rec.fail.relay === 'exit') return done('', 1)
      if (rec.fail.relay === 'badjson') return done('{not json')
      return done(`${JSON.stringify({ jobs: rec.relayJobs, roots: [] })}\n`)
    }
    if (argv[0] === 'uname') return done(`${o.os ?? 'Darwin'}\n`)
    if (argv[0] === 'sh') return done('\n')
    if (argv[0] === 'mv') {
      if (rec.fail.mv === 'throw') throw new Error('mv: no such tool')
      if (rec.fail.mv) return done('', 1)
      const [from, to] = argv.slice(-2) as [string, string]
      files[to] = files[from]!
      delete files[from]
      return done()
    }
    if (argv[0] === 'rm') {
      delete files[argv.at(-1)!]
      return done()
    }
    if (argv[0] === 'open' || argv[0] === 'xdg-open') {
      if (rec.fail.open === 'deny') return { deny: 'spawn failed' } as never
      return done('', rec.fail.open === 'exit' ? 1 : 0)
    }
    return done()
  })
  on('ui.open', (_$, e) => {
    rec.opened.push(e.id)
    return { value: { isPlaced: true as const } }
  })
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] as never }))
  on('ui.focus', () => ({}))
  on('ui.toast', (_$, e) => { rec.toasts.push(e.text); return { value: undefined } })
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] as never }))
  on('config.set', (_$, e) => { rec.config.push({ key: e.key, value: e.value }); return { value: e.value } })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, ev) => ({ sessionId: ev.sessionId }))
  on('session.cwd', () => ({ value: rec.cwd }))
  on('session.id', () => ({ value: rec.sid }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => {
    if (rec.fail.usage) throw new Error('no usage')
    const ctx = rec.tokens === undefined
      ? { breakdown: { mcpTools: [] } }
      : { tokens: rec.tokens, window: rec.window, percent: Math.round((rec.tokens / rec.window) * 100), breakdown: { mcpTools: [] } }
    return { value: { startedAt: 0, context: ctx, rateLimits: rec.rateLimits } as never }
  })
  on('turn.complete', (_$, e) => ({ text: e.answer }) as never)
  on('agent.list', () => {
    if (rec.fail.agents) throw new Error('no list')
    return { value: rec.agents }
  })
  on('agent.spawn', (_$, e) => ({ model: e.model ?? rec.spawnModel, agentId: rec.nextAgent }))
  on('tool.call', (_$, e) => ((e as { tool?: string }).tool === 'Denied' || rec.denyTool?.(e) ? { deny: 'refused' } : { result: 'ok', text: 'ok' }) as never)
  on('command.run', async (_$, e) => {
    if (e.command === 'clear' && rec.onClear) {
      await rec.onClear()
      return { text: '' }
    }
    return { text: `ran ${e.command}` }
  })
  on('classic.SubagentStop', () => ({}))
  on('ui.render', ($, e) => $.ui.resolve(e).Box({ key: 'engine' }))
  return rec
}

const start = ($: Engine, cwd = REPO) => $.session.start({ cwd, surface: 'terminal', isInteractive: true })
const composer = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 } }
const run = ($: Engine, command: string, args = '') => $.command.run({ command, args, ...composer }) as Promise<{ text?: string }>
const dash = ($: Engine, args = '') => run($, 'junkd:dashboard', args)
const turnEnd = ($: Engine) => $.turn.complete({ answer: 'a', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
const spawn = ($: Engine, e: Partial<Args<'agent.spawn'>> = {}) =>
  $.agent.spawn({ tool_use_id: 'tu1', prompt: 'p', description: 'd', subagentType: 'junkd:implementer', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'opus', background: true, fork: false, ...e })
const stop = ($: Engine, id: string, type = 'junkd:implementer') =>
  $.classic.SubagentStop({ agent_id: id, agent_type: type, agent_transcript_path: `/t/${id}.jsonl`, stop_hook_active: false })
const status = (rec: Rec): Status => {
  const s = readStatusJs(rec.files[STATUS])
  expect(s, 'status.js parses').toBeDefined()
  return s as Status
}
const task = (rec: Rec, id: string) => status(rec).tasks.find(t => t.id === id)
const statusWrites = (rec: Rec) => rec.runs.filter(r => r[0] === 'mv' && r.at(-1) === STATUS).length
const record = (tokens: number) => `${JSON.stringify({ type: 'junkd:implementer', tokens })}\n`

test('/junkd:dashboard: the flag, the page copied, status.js from the task store, `open` on macOS, the path toasted', async ($, on) => {
  const rec = world(on)
  await start($)
  expect(rec.files[STATUS]).toBe(undefined) // nothing before an open
  expect(await dash($)).toEqual({})
  expect(FLAG in rec.files).toBe(true)
  expect(rec.files[PAGE]).toBe('<html>the page</html>')
  expect(rec.files[`${DIR}/scale.js`]).toBe('// the scale')
  const s = status(rec)
  expect(s).toMatchObject({ mock: false, generatedAt: T0, repo: 'repo', branch: 'task/T19-dashboard', window: { start: T0 - 24 * HOUR, end: T0 }, usage: { fiveHour: 42, week: 12 } })
  // T1..T10 in id order; the file without frontmatter and the _notes file are no tasks
  expect(s.tasks.map(t => [t.id, t.column])).toEqual([['T1', 'done'], ['T2', 'in_progress'], ['T3', 'todo'], ['T10', 'blocked']])
  // the CRLF file's last table: round 2, AC 1 of 2, ACX 0 of 1, FAIL and PM-REVIEW named
  expect(task(rec, 'T2')).toMatchObject({ round: 2, ac: [1, 2], acx: [0, 1], note: 'round 2: FAIL: ACX1 · PM-REVIEW: AC2' })
  expect(task(rec, 'T3')!.round).toBe(undefined)
  expect(rec.runs.find(r => r[0] === 'open')).toEqual(['open', PAGE])
  expect(rec.runs.some(r => r[0] === 'xdg-open')).toBe(false)
  expect(rec.toasts).toEqual([`✓ dashboard: ${PAGE}`])
  // this is no pane: nothing opened through ui.open
  expect(rec.opened).toEqual([])
})

const TMP_RE = new RegExp(`^${STATUS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+\\.[a-z0-9]+\\.tmp$`)
const isTmpWrite = (p: string) => p.startsWith(`${STATUS}.`) && p.endsWith('.tmp')

test('the write is atomic: unique temp file then mv, no .tmp left; a refused mv preserves previous status.js and removes the .tmp', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  const w1 = rec.writes.filter(p => p.startsWith(STATUS))
  expect(w1.length).toBe(1)
  expect(TMP_RE.test(w1[0]!)).toBe(true) // never status.js itself or fixed .tmp
  expect(rec.runs.find(r => r[0] === 'mv')).toEqual(['mv', '-f', w1[0]!, STATUS])
  expect(Object.keys(rec.files).some(isTmpWrite)).toBe(false)
  expect(status(rec).generatedAt).toBe(T0)
  rec.fail.mv = true
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  const w2 = rec.writes.filter(p => p.startsWith(STATUS))
  expect(w2.length).toBe(2)
  expect(TMP_RE.test(w2[1]!)).toBe(true)
  expect(w2[1]).not.toBe(w2[0]) // unique per-write temp filename
  expect(rec.writes.includes(STATUS)).toBe(false) // never non-atomic direct write to status.js
  expect(rec.runs.at(-1)).toEqual(['rm', '-f', w2[1]!])
  expect(Object.keys(rec.files).some(isTmpWrite)).toBe(false)
  expect(status(rec).generatedAt).toBe(T0)
})

test('xdg-open off macOS; an open that fails or is refused toasts the path to open by hand', async ($, on) => {
  const rec = world(on, { os: 'Linux' })
  await start($)
  await dash($)
  expect(rec.runs.find(r => r[0] === 'xdg-open')).toEqual(['xdg-open', PAGE])
  expect(rec.runs.some(r => r[0] === 'open')).toBe(false)
  expect(rec.toasts).toEqual([`✓ dashboard: ${PAGE}`])
  rec.fail.open = 'exit'
  await dash($, 'open')
  expect(rec.toasts.at(-1)).toBe(`dashboard: open ${PAGE} in a browser`)
  rec.fail.open = 'deny'
  await dash($)
  expect(rec.toasts.at(-1)).toBe(`dashboard: open ${PAGE} in a browser`)
  expect(status(rec).tasks.length).toBe(4) // status.js written all the same
})

test('a session in no repo uses _none, with no hash asked for', async ($, on) => {
  const rec = world(on, { top: {} })
  await start($)
  expect(await dash($)).toEqual({})
  const none = `${CFG}/junkd/orch/dashboard/_none`
  expect(`${none}/open` in rec.files).toBe(true)
  const s = readStatusJs(rec.files[`${none}/status.js`])!
  expect(s.tasks).toEqual([])
  expect(s.branch).toBe('')
  expect(rec.runs.some(r => r[0] === 'bash')).toBe(false) // no hash asked for _none
})

test('a hash that cannot be made: the answer says so, nothing written', async ($, on) => {
  const rec = world(on)
  rec.fail.hash = true
  await start($)
  expect((await dash($)).text).toMatch(/could not be hashed/)
  expect(Object.keys(rec.files).some(f => f.startsWith(`${CFG}/junkd/orch/dashboard`))).toBe(false)
})

test('in a task worktree: the store is the enclosing checkout\'s, the folder is the worktree\'s own hash', async ($, on) => {
  const WT = `${REPO}/.worktrees/T2`
  const rec = world(on, { cwd: WT, top: { [WT]: WT } })
  await start($, WT)
  await dash($)
  expect(rec.runs.find(r => r[0] === 'bash')!.at(-1)).toBe(WT)
  expect(status(rec).tasks.map(t => t.id)).toEqual(['T1', 'T2', 'T3', 'T10'])
  expect(status(rec).repo).toBe('repo')
})

test('a task store that cannot be listed is an empty board, still written', async ($, on) => {
  const rec = world(on)
  rec.fail.list = true
  await start($)
  await dash($)
  expect(status(rec).tasks).toEqual([])
})

test('the cadence: every 30 s while open, a turn\'s end writes too; close removes the flag and stops both', async ($, on) => {
  const rec = world(on)
  await start($)
  await turnEnd($)
  expect(statusWrites(rec)).toBe(0) // not open: a turn end writes nothing
  await dash($)
  expect(statusWrites(rec)).toBe(1)
  await rec.clock.advance(30 * SEC - 1)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)
  await rec.clock.advance(1)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)
  expect(status(rec).generatedAt).toBe(T0 + 30 * SEC)
  await turnEnd($)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)
  expect(await dash($, 'close')).toEqual({})
  expect(FLAG in rec.files).toBe(false)
  expect(rec.toasts.at(-1)).toBe('dashboard: closed, status.js is no longer written')
  await rec.clock.advance(10 * 60 * SEC)
  await rec.clock.settle()
  await turnEnd($)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)
  expect(STATUS in rec.files).toBe(true) // the page keeps its last data
})

test('a flag left by an earlier session starts the cadence at session start; session.end stops the timer, a turn end restarts it', async ($, on) => {
  const rec = world(on)
  rec.files[FLAG] = ''
  await start($)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  await rec.clock.advance(60 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)
  await turnEnd($)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(4)
})

test('the flag removed by hand (bin/orch-status, another session): the next tick writes nothing and stops', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  delete rec.files[FLAG]
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  rec.files[FLAG] = '' // back: the stopped timer does not see it
  await rec.clock.advance(5 * 60 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)
})

for (const [raw, ms] of [[1, 5], [5, 5], [6, 6], [600, 600], [601, 600], [12.4, 12]] as const)
  test(`orch_dashboard_refresh ${raw} in the options: a write every ${ms} s`, { options: { orch_dashboard_refresh: raw } }, async ($, on) => {
    const rec = world(on)
    await start($)
    await dash($)
    await rec.clock.advance(ms * SEC - 1)
    await rec.clock.settle()
    expect(statusWrites(rec)).toBe(1)
    await rec.clock.advance(1)
    await rec.clock.settle()
    expect(statusWrites(rec)).toBe(2)
  })

// (a string in the options is the engine's to refuse at load: userConfig types the row a number)
for (const [raw, h] of [[-3, 1], [0, 1], [1, 1], [2, 2], [2.6, 3], [168, 168], [500, 168]] as const)
  test(`orch_dashboard_window_h ${raw} in the options: the window is the last ${h} h`, { options: { orch_dashboard_window_h: raw } }, async ($, on) => {
    const rec = world(on)
    await start($)
    await dash($)
    expect(status(rec).window).toEqual({ start: T0 - h * HOUR, end: T0 })
  })

// Another plugin beside junkd: `/frame config <json>` is the /config menu's own path ($.config.set), `/frame set` and
// `/frame get` $.junkd's.
const FRAME: Plugin = {
  name: 'frame',
  register(on) {
    on('command.run', { command: 'frame' }, async ($, e) => {
      const [method = '', ...rest] = e.args.trim().split(/\s+/)
      const input = rest.length ? JSON.parse(rest.join(' ')) : undefined
      try {
        if (method === 'config') return { text: JSON.stringify({ ok: await $.config.set(input) }) }
        if (method === 'set') return { text: JSON.stringify({ ok: await $.junkd.set(input) }) }
        if (method === 'get') return { text: JSON.stringify({ ok: await $.junkd.get(input) }) }
        return { text: JSON.stringify({ error: `no method ${method}` }) }
      } catch (err) {
        return { text: JSON.stringify({ error: String((err as Error).message ?? err) }) }
      }
    })
  },
}
const HOST: Plugin = {
  name: 'host',
  tier: 'prepend',
  register(on) {
    on('config.set', (_$, e, next) => (next.origin.plugin === 'junkd' ? next.to(e, 'append') : next(e)))
  },
}
const W = { plugins: [HOST, FRAME] }
async function frame($: Engine, method: string, input?: unknown): Promise<unknown> {
  const r = await run($, 'frame', input === undefined ? method : `${method} ${JSON.stringify(input)}`)
  const out = JSON.parse(r.text ?? '{}') as { ok?: unknown; error?: string }
  if (out.error !== undefined) throw new Error(out.error)
  return out.ok
}

test('the /config menu, one assertion per spelling: refresh and window clamped and rounded, a non-number refused', W, async ($, on) => {
  const rec = world(on)
  await start($)
  for (const [raw, stored] of [[4, 5], [5, 5], ['30', 30], [' 45 ', 45], [600, 600], [601, 600], [9.6, 10]] as const) {
    const r = (await frame($, 'config', { key: 'junkd.orch_dashboard_refresh', value: raw })) as { value?: unknown }
    expect(r.value, JSON.stringify(raw)).toBe(stored)
    expect(rec.config.at(-1), JSON.stringify(raw)).toEqual({ key: 'junkd.orch_dashboard_refresh', value: stored })
    expect(await frame($, 'get', { key: 'orch_dashboard_refresh' }), JSON.stringify(raw)).toBe(stored)
  }
  for (const [raw, stored] of [[0, 1], [1, 1], ['12', 12], [168, 168], [169, 168]] as const) {
    const r = (await frame($, 'config', { key: 'junkd.orch_dashboard_window_h', value: raw })) as { value?: unknown }
    expect(r.value, JSON.stringify(raw)).toBe(stored)
    expect(await frame($, 'get', { key: 'orch_dashboard_window_h' }), JSON.stringify(raw)).toBe(stored)
  }
  for (const bad of ['soon', '', true]) {
    const r = (await frame($, 'config', { key: 'junkd.orch_dashboard_refresh', value: bad })) as { deny?: string }
    expect(r.deny, JSON.stringify(bad)).toMatch(/is not a valid dashboard_refresh \(a number, 5–600\)/)
  }
  expect(await frame($, 'get', { key: 'orch_dashboard_refresh' })).toBe(10)
  // $.junkd.set takes the same values
  expect(await frame($, 'set', { key: 'orch_dashboard_window_h', value: 1000 })).toBe(168)
})

test('a new refresh through the /config menu retimes the running timer', W, async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  await frame($, 'config', { key: 'junkd.orch_dashboard_refresh', value: 5 })
  await rec.clock.advance(5 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)
  await rec.clock.advance(5 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)
})

test('the window through the /config menu reaches the next write', W, async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  await frame($, 'config', { key: 'junkd.orch_dashboard_window_h', value: 2 })
  await turnEnd($)
  await rec.clock.settle()
  expect(status(rec).window).toEqual({ start: T0 - 2 * HOUR, end: T0 })
})

test('orch_enabled off: /junkd:dashboard says so and writes nothing; spawns and turns write nothing either', { options: { orch_enabled: false } }, async ($, on) => {
  const rec = world(on)
  rec.files[FLAG] = '' // even with a flag left on disk
  await start($)
  expect(await dash($)).toEqual({ text: DASH_OFF })
  expect(await run($, 'junkd:orch', 'dashboard')).toEqual({ text: DASH_OFF })
  await spawn($, { name: 'impl-T3' })
  await turnEnd($)
  await rec.clock.advance(10 * 60 * SEC)
  await rec.clock.settle()
  expect(STATUS in rec.files).toBe(false)
  expect(rec.writes.filter(p => p.startsWith(DIR))).toEqual([])
  expect(rec.runs.some(r => r[0] === 'open')).toBe(false)
})

test('orch_enabled turned off through the /config menu stops the writes at the next tick', W, async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  await frame($, 'config', { key: 'junkd.orch_enabled', value: false })
  await rec.clock.advance(5 * 60 * SEC)
  await rec.clock.settle()
  await turnEnd($)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)
})

test('/junkd:orch dashboard and dashboard close take /junkd:dashboard\'s path; a bad argument is the usage', async ($, on) => {
  const rec = world(on)
  await start($)
  expect(await run($, 'junkd:orch', ' Dashboard ')).toEqual({})
  expect(FLAG in rec.files).toBe(true)
  expect(rec.runs.filter(r => r[0] === 'open').length).toBe(1)
  expect(await run($, 'junkd:orch', 'dashboard open')).toEqual({})
  expect(rec.runs.filter(r => r[0] === 'open').length).toBe(2)
  expect(await run($, 'junkd:orch', 'dashboard close')).toEqual({})
  expect(FLAG in rec.files).toBe(false)
  expect((await run($, 'junkd:orch', 'dashboards')).text).toBe('ran junkd:orch') // no mode of the module's: the skill
  expect(await dash($, 'nope')).toEqual({ text: 'junkd: /junkd:dashboard takes nothing (open) or close' })
  expect(await dash($, 'CLOSE')).toEqual({})
})

test('phases: a spawn opens one on its task (implement), a SubagentStop closes it with the context; a verifier verifies, the next implementer fixes', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 'imp1'
  rec.agents = [{ id: 'imp1', type: 'junkd:implementer', name: 'impl-T3', description: 'T3', status: 'running' }]
  await spawn($, { name: 'impl-T3', description: 'implement T3', model: 'opus' })
  let t3 = task(rec, 'T3')!
  expect(t3.phases).toEqual([{ agent: 'impl-T3', model: 'opus', kind: 'implement', start: T0, end: T0, ctx: '—', id: 'imp1', open: true }])
  expect(t3.implementer).toBe('impl-T3')
  expect(status(rec).events[0]).toEqual({ t: T0, text: 'impl-T3 started', kind: 'info' })
  // drawn live: an open phase ends at each write's time
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(task(rec, 'T3')!.phases![0]!.end).toBe(T0 + 30 * SEC)
  // the SubagentStop record's tokens close it
  await rec.clock.advance(10 * SEC)
  rec.files['/t/imp1.jsonl'] = `${JSON.stringify({ message: { usage: { input_tokens: 148_400 } } })}\n` // orch.tsx reads the tokens there
  await stop($, 'imp1')
  t3 = task(rec, 'T3')!
  expect(t3.phases![0]).toMatchObject({ open: false, end: T0 + 40 * SEC, ctx: '148k' })
  expect(t3.phases![0]!.killed).toBe(undefined)
  expect(status(rec).events[0]).toEqual({ t: T0 + 40 * SEC, text: 'impl-T3 done', kind: 'info' })
  // a verify-coordinator on T3 verifies, and T3 in progress draws as verify while it does
  await rec.clock.advance(SEC)
  rec.nextAgent = 'ver1'
  rec.agents = [...rec.agents.map(a => ({ ...a, status: 'completed' as const })), { id: 'ver1', type: 'junkd:verify-coordinator', name: 'verify-T3', description: 'verify T3', status: 'running' }]
  await spawn($, { name: 'verify-T3', description: 'verify T3', subagentType: 'junkd:verify-coordinator' })
  t3 = task(rec, 'T3')!
  expect(t3.phases!.map(p => p.kind)).toEqual(['implement', 'verify'])
  expect(t3.verifier).toBe('verify-T3')
  // the agent list's `completed` ends it
  await rec.clock.advance(SEC)
  rec.agents = rec.agents.map(a => ({ ...a, status: 'completed' as const }))
  await turnEnd($)
  await rec.clock.settle()
  expect(task(rec, 'T3')!.phases![1]).toMatchObject({ open: false, end: T0 + 42 * SEC })
  // the next implementer on T3 fixes
  await rec.clock.advance(SEC)
  rec.nextAgent = 'imp2'
  rec.agents = [...rec.agents, { id: 'imp2', type: 'junkd:implementer', name: 'impl-T3-r2', description: 'fix T3', status: 'running' }]
  await spawn($, { name: 'impl-T3-r2', description: 'fix T3' })
  t3 = task(rec, 'T3')!
  expect(t3.phases!.map(p => [p.agent, p.kind, p.open])).toEqual([['impl-T3', 'implement', false], ['verify-T3', 'verify', false], ['impl-T3-r2', 'fix', true]])
  expect(t3.implementer).toBe('impl-T3-r2')
  expect(t3.lastActivity).toBe(T0 + 43 * SEC)
})

test('a killed agent: failed or killed in the list, or gone from it with no SubagentStop record, ends killed', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  for (const [id, name] of [['k1', 'impl-T1'], ['k2', 'impl-T2'], ['k3', 'impl-T3'], ['k4', 'impl-T10']] as const) {
    rec.nextAgent = id
    rec.agents = [...rec.agents, { id, type: 'junkd:implementer', name, description: name, status: 'running' }]
    await spawn($, { name, description: name })
  }
  await rec.clock.advance(SEC)
  rec.files[`${RECORDS}/k4.json`] = record(10)
  rec.agents = [
    { id: 'k1', type: 'junkd:implementer', name: 'impl-T1', description: '', status: 'failed' },
    { id: 'k2', type: 'junkd:implementer', name: 'impl-T2', description: '', status: 'killed' },
    // k3 and k4 gone; k4 left its record
  ]
  await turnEnd($)
  await rec.clock.settle()
  const p = (id: string) => task(rec, id)!.phases![0]!
  expect(p('T1')).toMatchObject({ open: false, killed: true, note: 'killed', end: T0 + SEC })
  expect(p('T2')).toMatchObject({ open: false, killed: true, note: 'killed' })
  expect(p('T3')).toMatchObject({ open: false, killed: true, note: 'killed' })
  expect(p('T10')).toMatchObject({ open: false })
  expect(p('T10').killed).toBe(undefined)
  const agents = status(rec).agents
  expect(agents.find(a => a.name === 'impl-T3')).toMatchObject({ status: 'dead', deadNote: 'no SubagentStop record' })
  expect(agents.find(a => a.name === 'impl-T10')).toMatchObject({ status: 'done' })
  expect(agents.find(a => a.name === 'impl-T1')!.status).toBe('dead')
  const texts = status(rec).events.map(e => `${e.kind} ${e.text}`)
  expect(texts).toContain('fail impl-T1 failed')
  expect(texts).toContain('fail impl-T2 killed')
  expect(texts).toContain('fail impl-T3 dead: no SubagentStop record')
  expect(texts).toContain('info impl-T10 done')
})

test('a spawn before the dashboard opened is placed at the open, closed where it already ended; one naming no task is no phase', async ($, on) => {
  const rec = world(on)
  await start($)
  rec.nextAgent = 'early'
  rec.agents = [{ id: 'early', type: 'junkd:implementer', name: 'impl-T2', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T2', cwd: `${REPO}/.worktrees/T2` })
  rec.nextAgent = 'loose'
  rec.agents = [...rec.agents, { id: 'loose', type: 'general-purpose', name: 'scout', description: '', status: 'running' }]
  await spawn($, { name: 'scout', description: 'look around', subagentType: 'general-purpose', model: 'haiku' })
  await rec.clock.advance(5 * SEC)
  await stop($, 'early')
  expect(STATUS in rec.files).toBe(false)
  await rec.clock.advance(5 * SEC)
  await dash($)
  expect(task(rec, 'T2')!.phases).toEqual([{ agent: 'impl-T2', model: 'haiku', kind: 'implement', start: T0, end: T0 + 5 * SEC, ctx: '—', id: 'early', open: false }])
  expect(status(rec).tasks.flatMap(t => t.phases ?? []).map(p => p.agent)).toEqual(['impl-T2'])
  const scout = status(rec).agents.find(a => a.name === 'scout')!
  expect(scout).toMatchObject({ role: 'general-purpose', model: 'haiku', status: 'running', lastCallSec: null, ctx: '—' })
  expect(scout.task).toBe(undefined)
  const early = status(rec).agents.find(a => a.name === 'impl-T2')!
  expect(early).toMatchObject({ task: 'T2', round: 2, worktree: '.worktrees/T2' })
})

test('history across a reload: the phases, events and agents of the status.js on disk are kept and merged', async ($, on) => {
  const rec = world(on)
  const before: Partial<Status> = {
    tasks: [
      { id: 'T1', title: 'old', column: 'done', phases: [phase({ agent: 'impl-T1', id: 'old1', start: T0 - HOUR, end: T0 - HOUR / 2 })] },
      { id: 'T3', title: 'old', column: 'in_progress', phases: [phase({ agent: 'impl-T3', id: 'gone1', start: T0 - 600 * SEC, end: T0 - 300 * SEC, open: true })] },
      { id: 'T99', title: 'removed from the store', column: 'todo', phases: [phase({ start: 1 })] },
    ] as never,
    events: [{ t: T0 - HOUR, text: 'impl-T1 done', kind: 'info' }],
    agents: [
      { id: 'old1', name: 'impl-T1', role: 'implementer', model: 'opus', status: 'done', lastCallSec: 5, ctx: '90k' },
      { id: 'gone1', name: 'impl-T3', role: 'implementer', model: 'opus', status: 'running', lastCallSec: 1, ctx: '12k' },
      { id: 'rec1', name: 'ver-T1', role: 'verify-coordinator', model: 'opus', status: 'running', lastCallSec: 1, ctx: '3k' },
    ],
  }
  rec.files[STATUS] = `window.ORCH = ${JSON.stringify(before)};\n`
  rec.files[`${RECORDS}/rec1.json`] = record(3000)
  await start($)
  await dash($)
  expect(task(rec, 'T1')!.phases).toEqual([phase({ agent: 'impl-T1', id: 'old1', start: T0 - HOUR, end: T0 - HOUR / 2 })])
  // the open phase of an agent this module never saw, and the list does not have: closed, killed (no record)
  expect(task(rec, 'T3')!.phases![0]).toMatchObject({ open: false, killed: true, end: T0 })
  expect(status(rec).tasks.some(t => t.id === 'T99')).toBe(false)
  expect(status(rec).events).toContainEqual({ t: T0 - HOUR, text: 'impl-T1 done', kind: 'info' })
  const agents = status(rec).agents
  expect(agents.find(a => a.name === 'impl-T1')).toMatchObject({ status: 'done', ctx: '90k' })
  expect(agents.find(a => a.name === 'impl-T3')).toMatchObject({ status: 'dead', deadNote: 'gone across a reload, no SubagentStop record' })
  expect(agents.find(a => a.name === 'ver-T1')!.status).toBe('done')
  // a new spawn adds to the kept history
  rec.nextAgent = 'n1'
  rec.agents = [{ id: 'n1', type: 'junkd:implementer', name: 'impl-T1-r2', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T1-r2' })
  expect(task(rec, 'T1')!.phases!.map(p => p.agent)).toEqual(['impl-T1', 'impl-T1-r2'])
  expect(task(rec, 'T1')!.phases![1]!.kind).toBe('implement')
})

test('a status.js that does not parse is no history: the board is rebuilt', async ($, on) => {
  const rec = world(on)
  rec.files[STATUS] = 'window.ORCH = {broken'
  await start($)
  await dash($)
  expect(status(rec).tasks.length).toBe(4)
  expect(status(rec).tasks.every(t => t.phases === undefined)).toBe(true)
})

test('a subagent\'s tool calls: its last step, its last call\'s age and its events; the main loop\'s calls are no agent\'s', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 's1'
  rec.agents = [{ id: 's1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3', cwd: `${REPO}/.worktrees/T3` })
  await $.tool.call({ tool: 'Read', file_path: '/x/y/plan.md', agentId: 's1' } as never)
  await rec.clock.advance(7 * SEC)
  await $.tool.call({ tool: 'Bash', command: 'bun test', agentId: 's1' } as never)
  await $.tool.call({ tool: 'Grep', pattern: 'main-loop' } as never)
  await rec.clock.advance(3 * SEC)
  await turnEnd($)
  await rec.clock.settle()
  const a = status(rec).agents.find(x => x.id === 's1')!
  expect(a).toMatchObject({ lastStep: 'Bash bun test', lastCallSec: 3, task: 'T3', branch: 'task/T19-dashboard', worktree: '.worktrees/T3' })
  expect(a.events).toEqual([{ t: T0 + 7 * SEC, text: 'Bash bun test', kind: 'info' }, { t: T0, text: 'Read plan.md', kind: 'info' }])
  expect(status(rec).agents.length).toBe(1)
})

test('the orch pane\'s `dashboard: open ▸` takes the same open path', async ($, on) => {
  const rec = world(on)
  await start($)
  await run($, 'junkd:orch', 'panel')
  const ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal', component: 'Pane', requestId: 'orch', props: { title: 'orch', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as never)
  try {
    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    expect(texts).toContain('dashboard:')
    const b = await ui.find({ type: 'Button', key: 'orch:dashboard' })
    expect(b?.props.label).toBe('open ▸')
    await ui.press({ key: 'orch:dashboard' })
    await rec.clock.settle()
  } finally {
    await ui.unmount()
  }
  expect(FLAG in rec.files).toBe(true)
  expect(rec.runs.find(r => r[0] === 'open')).toEqual(['open', PAGE])
  expect(rec.toasts).toContain(`✓ dashboard: ${PAGE}`)
  expect(status(rec).tasks.length).toBe(4)
})

// fix round 1: one test per path the round-0 mutants showed unpinned -------------------------------------------------

test('parseVerification: verdicts in any case count (pass, Fail, pm-review); a table with no Verdict column counts nothing', () => {
  const lower = TABLE(1, ['| AC1 a | x | pass |', '| AC2 b | x | Fail: crash |', '| AC3 c | x | pm-review |', '| ACX1 d | x | Pass (note) |'])
  expect(parseVerification(lower)).toEqual({ round: 1, ac: [1, 3], acx: [1, 1], note: 'round 1: FAIL: AC2 · PM-REVIEW: AC3' })
  const noVerdict = ['## Verification round 4', '| Criterion | Evidence |', '|---|---|', '| AC1 a | PASS |', '| ACX1 b | FAIL |'].join('\n')
  expect(parseVerification(noVerdict)).toEqual({ round: 4 })
})

test('one task file that cannot be read is left out, the others are on the board', async ($, on) => {
  const rec = world(on)
  rec.fail.read = `${TASKS}/T3.md`
  await start($)
  expect(await dash($)).toEqual({})
  expect(status(rec).tasks.map(t => t.id)).toEqual(['T1', 'T2', 'T10'])
})

test('an agent list that cannot be read changes nothing: the running agent stays running, its phase open', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 'r1'
  rec.agents = [{ id: 'r1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  rec.fail.agents = true
  await rec.clock.advance(SEC)
  await turnEnd($)
  await rec.clock.settle()
  expect(status(rec).generatedAt).toBe(T0 + SEC) // written all the same
  expect(task(rec, 'T3')!.phases![0]).toMatchObject({ open: true, end: T0 + SEC })
  expect(task(rec, 'T3')!.phases![0]!.killed).toBe(undefined)
  expect(status(rec).agents.find(a => a.id === 'r1')!.status).toBe('running')
  expect(status(rec).events.some(e => e.kind === 'fail')).toBe(false)
})

test('usage that cannot be read: status.js is written with no usage', async ($, on) => {
  const rec = world(on)
  rec.fail.usage = true
  await start($)
  await dash($)
  expect(status(rec).usage).toEqual({})
  expect(status(rec).tasks.length).toBe(4)
})

test('a write that fails is `failed`: the open still answers, the timer keeps going and the next tick writes', async ($, on) => {
  const rec = world(on)
  await start($)
  rec.fail.write = isTmpWrite
  expect(await dash($)).toEqual({})
  expect(STATUS in rec.files).toBe(false)
  expect(rec.toasts).toEqual([`✓ dashboard: ${PAGE}`])
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(STATUS in rec.files).toBe(false) // failed again: still no file, the timer not stopped
  delete rec.fail.write
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(status(rec).generatedAt).toBe(T0 + 60 * SEC)
})

test('a page that cannot be copied: the answer is ✗ dashboard with the error, nothing opened', async ($, on) => {
  const rec = world(on)
  delete rec.files[`${PAGE_SRC}/orch-dashboard.html`]
  await start($)
  const r = await dash($)
  expect(r.text).toMatch(/^✗ dashboard: \S/) // the engine's error for the read, as it words it
  expect(rec.runs.some(x => x[0] === 'open')).toBe(false)
  expect(rec.toasts).toEqual([])
})

test('an mv that throws (no such tool) cleans up the .tmp and never writes status.js non-atomically', async ($, on) => {
  const rec = world(on)
  rec.fail.mv = 'throw'
  await start($)
  await dash($)
  const w = rec.writes.filter(p => p.startsWith(STATUS))
  expect(w.length).toBe(1)
  expect(TMP_RE.test(w[0]!)).toBe(true)
  expect(rec.writes.includes(STATUS)).toBe(false)
  expect(Object.keys(rec.files).some(isTmpWrite)).toBe(false)
  expect(STATUS in rec.files).toBe(false)
})

test('only this folder\'s own flag opens it: another repo\'s open dashboard writes nothing here', async ($, on) => {
  const rec = world(on)
  rec.files[`${CFG}/junkd/orch/dashboard/other123/open`] = ''
  await start($)
  await turnEnd($)
  await rec.clock.advance(10 * 60 * SEC)
  await rec.clock.settle()
  expect(STATUS in rec.files).toBe(false)
  expect(statusWrites(rec)).toBe(0)
})

test('a watchdog death marker (a record with a deadNote) is no SubagentStop record: the agent is dead, not done', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  for (const [id, name] of [['w1', 'impl-T1'], ['w2', 'impl-T2'], ['w3', 'impl-T3']] as const) {
    rec.nextAgent = id
    rec.agents = [...rec.agents, { id, type: 'junkd:implementer', name, description: name, status: 'running' }]
    await spawn($, { name, description: name })
  }
  await rec.clock.advance(SEC)
  rec.files[`${RECORDS}/w1.json`] = `${JSON.stringify({ type: 'junkd:implementer', tokens: null, deadNote: 'stalled 10m' })}\n`
  rec.files[`${RECORDS}/w2.json`] = 'not json\n'
  rec.files[`${RECORDS}/w3.json`] = record(10)
  rec.agents = [] // all gone
  await turnEnd($)
  await rec.clock.settle()
  const agents = status(rec).agents
  expect(agents.find(a => a.name === 'impl-T1')).toMatchObject({ status: 'dead', deadNote: 'no SubagentStop record' })
  expect(agents.find(a => a.name === 'impl-T2')).toMatchObject({ status: 'dead' })
  expect(agents.find(a => a.name === 'impl-T3')).toMatchObject({ status: 'done' })
  expect(task(rec, 'T1')!.phases![0]).toMatchObject({ open: false, killed: true })
  expect(task(rec, 'T3')!.phases![0]!.killed).toBe(undefined)
})

test('reload: an open phase read back whose agent has only a watchdog deadNote record ends killed', async ($, on) => {
  const rec = world(on)
  const before = { tasks: [{ id: 'T3', title: 'old', column: 'in_progress', phases: [phase({ agent: 'impl-T3', id: 'rec3', start: T0 - 600 * SEC, end: T0 - 300 * SEC, open: true })] }] }
  rec.files[STATUS] = `window.ORCH = ${JSON.stringify(before)};\n`
  rec.files[`${RECORDS}/rec3.json`] = `${JSON.stringify({ type: '', tokens: null, deadNote: 'stalled' })}\n`
  await start($)
  await dash($)
  expect(task(rec, 'T3')!.phases![0]).toMatchObject({ open: false, killed: true })
})

test('reload: an open phase read back whose agent left a SubagentStop record ends done, not killed', async ($, on) => {
  const rec = world(on)
  const before = { tasks: [{ id: 'T3', title: 'old', column: 'in_progress', phases: [phase({ agent: 'impl-T3', id: 'rec2', start: T0 - 600 * SEC, end: T0 - 300 * SEC, open: true })] }] }
  rec.files[STATUS] = `window.ORCH = ${JSON.stringify(before)};\n`
  rec.files[`${RECORDS}/rec2.json`] = record(5000)
  await start($)
  await dash($)
  const p = task(rec, 'T3')!.phases![0]!
  expect(p).toMatchObject({ open: false, end: T0 })
  expect(p.killed).toBe(undefined)
  expect(p.note).toBe(undefined)
})

test('reload: an agent read back that the module sees again is listed once, by id and by name', async ($, on) => {
  const rec = world(on)
  const before = {
    agents: [
      { id: 'n1', name: 'renamed-since', role: 'implementer', model: 'opus', status: 'running', lastCallSec: 1, ctx: '1k' },
      { id: 'zz', name: 'impl-T3', role: 'implementer', model: 'opus', status: 'done', lastCallSec: 1, ctx: '1k' },
      { id: 'kept', name: 'ver-T1', role: 'verify-coordinator', model: 'opus', status: 'done', lastCallSec: 1, ctx: '1k' },
    ],
  }
  rec.files[STATUS] = `window.ORCH = ${JSON.stringify(before)};\n`
  await start($)
  rec.nextAgent = 'n1'
  rec.agents = [{ id: 'n1', type: 'junkd:implementer', name: 'impl-T1-r2', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T1-r2' })
  rec.nextAgent = 'n2'
  rec.agents = [...rec.agents, { id: 'n2', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  await dash($)
  const agents = status(rec).agents
  expect(agents.map(a => a.name).sort()).toEqual(['impl-T1-r2', 'impl-T3', 'ver-T1'])
  expect(agents.find(a => a.name === 'impl-T3')!.id).toBe('n2')
})

test('reload: an event both in memory and in the status.js read back is listed once', async ($, on) => {
  const rec = world(on)
  rec.files[STATUS] = `window.ORCH = ${JSON.stringify({ events: [{ t: T0, text: 'impl-T2 started', kind: 'info' }, { t: T0 - 1, text: 'older', kind: 'info' }] })};\n`
  await start($)
  rec.nextAgent = 'e1'
  rec.agents = [{ id: 'e1', type: 'junkd:implementer', name: 'impl-T2', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T2' }) // before the open: its event is in memory only
  await dash($)
  expect(status(rec).events).toEqual([{ t: T0, text: 'impl-T2 started', kind: 'info' }, { t: T0 - 1, text: 'older', kind: 'info' }])
})

test('a spawn killed before the dashboard opened is placed killed', async ($, on) => {
  const rec = world(on)
  await start($)
  rec.nextAgent = 'kb'
  rec.agents = [{ id: 'kb', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  await rec.clock.advance(5 * SEC)
  rec.agents = [{ id: 'kb', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'killed' }]
  await dash($)
  expect(task(rec, 'T3')!.phases).toEqual([{ agent: 'impl-T3', model: 'haiku', kind: 'implement', start: T0, end: T0 + 5 * SEC, ctx: '—', id: 'kb', open: false, killed: true, note: 'killed' }])
})

test('a session moving to another repo starts that folder\'s history afresh: no event of the first repo leaks in', async ($, on) => {
  const OTHER = '/other'
  const rec = world(on, { top: { [REPO]: REPO, [OTHER]: OTHER } })
  rec.hashes[OTHER] = 'eeee0000'
  const OTHER_DIR = `${CFG}/junkd/orch/dashboard/eeee0000`
  rec.files[`${OTHER_DIR}/status.js`] = `window.ORCH = ${JSON.stringify({ events: [{ t: 1, text: 'other repo event', kind: 'info' }] })};\n`
  await start($)
  await dash($)
  rec.nextAgent = 'f1'
  rec.agents = [{ id: 'f1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  expect(status(rec).events.map(e => e.text)).toContain('impl-T3 started')
  rec.cwd = OTHER
  await dash($)
  const s = readStatusJs(rec.files[`${OTHER_DIR}/status.js`])!
  expect(s.events.map(e => e.text)).toEqual(['other repo event'])
})

test('a subagent\'s denied call is a fail event; its events stop at MAX_AGENT_EVENTS, newest first', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 'd1'
  rec.agents = [{ id: 'd1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  await $.tool.call({ tool: 'Denied', agentId: 'd1' } as never)
  await turnEnd($)
  await rec.clock.settle()
  expect(status(rec).agents.find(a => a.id === 'd1')!.events).toEqual([{ t: T0, text: 'Denied', kind: 'fail' }])
  for (let i = 0; i < 45; i++) await $.tool.call({ tool: 'Bash', command: `echo ${i}`, agentId: 'd1' } as never)
  await turnEnd($)
  await rec.clock.settle()
  const evs = status(rec).agents.find(a => a.id === 'd1')!.events!
  expect(evs.length).toBe(MAX_AGENT_EVENTS)
  expect(evs[0]!.text).toBe('Bash echo 44')
  expect(evs.at(-1)!.text).toBe(`Bash echo ${45 - MAX_AGENT_EVENTS}`)
})

// fix round 2 --------------------------------------------------------------------------------------------------------

test('a failed write at session start starts no timer: with the write fixed, nothing writes until a turn ends', async ($, on) => {
  const rec = world(on)
  rec.files[FLAG] = ''
  rec.fail.write = isTmpWrite
  await start($)
  await rec.clock.settle()
  expect(STATUS in rec.files).toBe(false)
  delete rec.fail.write
  await rec.clock.advance(10 * 60 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(0) // no timer was started by the failed write
  await turnEnd($)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2) // the turn's good write started it
})

test('a failed write at a turn\'s end after session.end restarts no timer', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  rec.fail.write = isTmpWrite
  await turnEnd($)
  await rec.clock.settle()
  delete rec.fail.write
  await rec.clock.advance(10 * 60 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1) // the open's write only
})

test('the orch pane\'s dashboard fields: a number is set (clamped), "abc" and "" are refused with a note and no write', async ($, on) => {
  const rec = world(on)
  await start($)
  await run($, 'junkd:orch', 'panel')
  const ui = await $.ui.mount({ plugin: 'junkd', surface: 'terminal', component: 'Pane', requestId: 'orch', props: { title: 'orch', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as never)
  const input = async (field: string, text: string) => {
    const f = (await ui.findAll({ type: 'Input' })).find(i => (i.key ?? '').startsWith(`orch:${field}`))
    expect(f?.key, field).toBeDefined()
    await ui.input({ key: f!.key!, text })
    await rec.clock.settle()
  }
  const texts = async () => (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')
  try {
    await input('dashboard_refresh', '700')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_dashboard_refresh', value: 600 })
    await input('dashboard_refresh', ' 12 ')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_dashboard_refresh', value: 12 })
    await input('dashboard_window_h', '0')
    expect(rec.config.at(-1)).toEqual({ key: 'junkd.orch_dashboard_window_h', value: 1 })
    const writes = rec.config.length
    await input('dashboard_refresh', 'abc')
    expect(await texts()).toContain('✗ dashboard_refresh takes a number 5–600, not "abc"')
    await input('dashboard_window_h', '')
    expect(await texts()).toContain('✗ dashboard_window_h takes a number 1–168, not ""')
    await input('dashboard_window_h', '   ')
    expect(await texts()).toContain('✗ dashboard_window_h takes a number 1–168, not "   "')
    expect(rec.config.length).toBe(writes)
  } finally {
    await ui.unmount()
  }
})

// /clear and /resume survival (ahandoff rotation & manual clear/resume) ------------------------------------------------

test('session.end with reason clear or resume keeps the dashboard open and refreshing on its timer without turn.complete; real exit stops it', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 'c1'
  rec.agents = [{ id: 'c1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  const beforeClear = statusWrites(rec)
  expect(beforeClear).toBe(2)

  // Manual /clear: open flag stays, timer keeps firing without any turn.complete
  await $.session.end({ sessionId: SID, reason: 'clear' } as never)
  expect(FLAG in rec.files).toBe(true)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(beforeClear + 1)
  expect(status(rec).generatedAt).toBe(T0 + 30 * SEC)
  expect(task(rec, 'T3')!.phases![0]!.agent).toBe('impl-T3')

  // /resume: open flag stays, timer keeps firing without any turn.complete
  await $.session.end({ sessionId: SID, reason: 'resume' } as never)
  expect(FLAG in rec.files).toBe(true)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(beforeClear + 2)
  expect(status(rec).generatedAt).toBe(T0 + 60 * SEC)

  // Real session exit (other and prompt_input_exit) stops the timer
  await $.session.end({ sessionId: SID, reason: 'prompt_input_exit' } as never)
  await rec.clock.advance(5 * 60 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(beforeClear + 2)
})

test('active ahandoff /clear rotation keeps the dashboard open, keeps phases, and refreshes status.js on timer ticks without turn.complete', async ($, on) => {
  const rec = world(on)
  const handoffPath = `${CFG}/handoffs/2026-12-18_07-00_abcdef12.md`
  rec.onClear = async () => {
    const oldSid = rec.sid
    rec.sid = 'sess-2'
    await $.session.end({ sessionId: oldSid, reason: 'clear' } as never)
  }
  await start($)
  await dash($)
  rec.nextAgent = 'a1'
  rec.agents = [{ id: 'a1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })

  // Arm ahandoff, hit the 300k threshold, write the handoff file, and end the turn so continueFrom issues /clear
  await run($, 'junkd:ahandoff')
  rec.tokens = 350_000
  await turnEnd($)
  await rec.clock.settle()
  await $.tool.call({ tool: 'Write', file_path: handoffPath, content: '# handoff\n' } as never)
  rec.files[handoffPath] = '# handoff\n'
  await turnEnd($)
  // Let continueFrom's sleep(0) -> /clear -> session.end('clear') -> handon run (no turnEnd after /clear)
  await rec.clock.advance(1)
  await rec.clock.settle()

  expect(rec.sid).toBe('sess-2')
  expect(FLAG in rec.files).toBe(true)
  const afterClear = statusWrites(rec)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(afterClear + 1)
  expect(status(rec).generatedAt).toBe(T0 + 30 * SEC)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(afterClear + 2)
  expect(status(rec).generatedAt).toBe(T0 + 60 * SEC)
  expect(task(rec, 'T3')!.phases![0]!.agent).toBe('impl-T3')

  // An agent from the pre-/clear session whose SubagentStop record sits under the old sid is still recognized as done, not dead
  rec.files[`${CFG}/junkd/orch/_agents/${SID}/a1.json`] = record(42_000)
  rec.agents = []
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(status(rec).agents.find(a => a.id === 'a1')!.status).toBe('done')
})

test('when open exists without an active timer (e.g. external orch-status --open), session.end clear re-arms the timer', async ($, on) => {
  const rec = world(on)
  await start($)
  expect(statusWrites(rec)).toBe(0)
  rec.files[FLAG] = ''
  await $.session.end({ sessionId: SID, reason: 'clear' } as never)
  expect(statusWrites(rec)).toBe(1)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)
})

// debounced dashboardToolCall & single-flight write coalescing --------------------------------------------------------

test('dashboardToolCall triggers debounced 250ms status.js writes for subagent calls and main-loop .orch/ or orch-state calls without waiting 30s', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 's1'
  rec.agents = [{ id: 's1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  expect(statusWrites(rec)).toBe(2)

  // Rapid subagent tool calls coalesce into a single write at 250ms (far sooner than the 30s D.timer)
  await $.tool.call({ tool: 'Read', file_path: '/x/a.ts', agentId: 's1' } as never)
  await rec.clock.advance(100)
  await $.tool.call({ tool: 'Edit', file_path: '/x/b.ts', agentId: 's1' } as never)
  expect(statusWrites(rec)).toBe(2)
  await rec.clock.advance(249)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)
  await rec.clock.advance(1)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)
  expect(status(rec).agents.find(a => a.id === 's1')).toMatchObject({ lastStep: 'Edit b.ts' })

  // Main-loop read outside .orch/ does not trigger unnecessary status.js writes
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/src/app.ts` } as never)
  await rec.clock.advance(500)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)

  // Main-loop Edit to .orch/tasks/T3.md schedules a 250ms write that reflects the updated task status
  rec.files[`${TASKS}/T3.md`] = TASK('T3', 'in_progress')
  await $.tool.call({ tool: 'Edit', file_path: `${TASKS}/T3.md` } as never)
  await rec.clock.advance(250)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(4)
  expect(task(rec, 'T3')!.column).toBe('in_progress')

  // Main-loop Bash invoking orch-state / orch-worktree / gh pr also schedules a 250ms write
  rec.files[`${TASKS}/T3.md`] = TASK('T3', 'done')
  await $.tool.call({ tool: 'Bash', command: './bin/orch-state set T3 done' } as never)
  await rec.clock.advance(250)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(5)
  expect(task(rec, 'T3')!.column).toBe('done')
})

test('concurrent dashboard writes serialize and coalesce cleanly via unique .tmp filenames without racing or truncating', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  expect(statusWrites(rec)).toBe(1)

  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let pausedOnce = false
  rec.onWrite = async p => {
    if (!pausedOnce && isTmpWrite(p)) {
      pausedOnce = true
      markStarted()
      await gate
    }
  }

  rec.nextAgent = 'w1'
  rec.agents = [{ id: 'w1', type: 'junkd:implementer', name: 'impl-T1', description: '', status: 'running' }]
  const p1 = spawn($, { name: 'impl-T1' })
  await started
  expect(pausedOnce).toBe(true)

  // Two overlapping callers arrive while p1 is still paused inside writeAtomic
  rec.nextAgent = 'w2'
  rec.agents = [...rec.agents, { id: 'w2', type: 'junkd:implementer', name: 'impl-T2', description: '', status: 'running' }]
  const p2 = spawn($, { name: 'impl-T2' })
  rec.files['/t/w1.jsonl'] = `${JSON.stringify({ message: { usage: { input_tokens: 12_000 } } })}\n`
  const p3 = stop($, 'w1')

  // Let p2 and p3 finish their pre-write hook calls and queue onto D.writing while p1 holds gate
  await new Promise(resolve => setTimeout(resolve, 25))

  // No overlapping mv occurred while p1 was in flight
  expect(statusWrites(rec)).toBe(1)

  release()
  await Promise.all([p1, p2, p3])
  await rec.clock.settle()

  // Initial dash($) write (1) + p1 write (2) + 1 coalesced trailing write (3) covering both p2 & p3
  expect(statusWrites(rec)).toBe(3)
  const tmpWrites = rec.writes.filter(isTmpWrite)
  expect(tmpWrites.length).toBe(3)
  expect(new Set(tmpWrites).size).toBe(3) // every temp file name is unique
  expect(Object.keys(rec.files).some(isTmpWrite)).toBe(false)
  const s = status(rec)
  expect(s.agents.find(a => a.name === 'impl-T1')!.ctx).toBe('12k')
  expect(s.agents.some(a => a.name === 'impl-T2')).toBe(true)
})

test('r.deny skips redundant debounced writes while mainCallMutatesDashboard triggers on orch-sync, task-from-spec, and git checkout/switch', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  rec.nextAgent = 'r1'
  rec.agents = [{ id: 'r1', type: 'junkd:implementer', name: 'impl-T3', description: '', status: 'running' }]
  await spawn($, { name: 'impl-T3' })
  expect(statusWrites(rec)).toBe(2)

  // Denied main-loop orch-state and .orch/ Edit do not schedule writes
  rec.denyTool = () => true
  await $.tool.call({ tool: 'Bash', command: './bin/orch-state set T3 done' } as never)
  await $.tool.call({ tool: 'Edit', file_path: `${TASKS}/T3.md` } as never)
  // Denied subagent call still records fail event in memory without scheduling a redundant write
  await $.tool.call({ tool: 'Bash', command: 'echo fail', agentId: 'r1' } as never)
  await rec.clock.advance(500)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(2)

  // Allowed orch-sync, task-from-spec, git checkout, and git switch each schedule debounced writes
  rec.denyTool = undefined
  let expected = 2
  for (const command of [
    './bin/orch-sync pull',
    './bin/task-from-spec T3',
    'git checkout -b task/T3',
    'git -C /repo switch main',
  ]) {
    await $.tool.call({ tool: 'Bash', command } as never)
    await rec.clock.advance(250)
    await rec.clock.settle()
    expected++
    expect(statusWrites(rec), command).toBe(expected)
  }
  expect(status(rec).agents.find(a => a.id === 'r1')!.events).toEqual([{ t: T0, text: 'Bash echo fail', kind: 'fail' }])
})

test('D.ended blocks post-exit debounce timers and resets on session.start, clear, or resume', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  expect(statusWrites(rec)).toBe(1)

  // Pending 250ms debounce scheduled before real session.end is cancelled and blocked on exit
  rec.files[`${TASKS}/T3.md`] = TASK('T3', 'in_progress')
  await $.tool.call({ tool: 'Edit', file_path: `${TASKS}/T3.md` } as never)
  await rec.clock.advance(100)
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  await rec.clock.advance(500)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)

  // Post-exit tool.call cannot schedule a debounce write while D.ended is true
  await $.tool.call({ tool: 'Bash', command: './bin/orch-state set T3 done' } as never)
  await rec.clock.advance(500)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(1)

  // session.end('clear') resets D.ended and restarts updates
  await $.session.end({ sessionId: SID, reason: 'clear' } as never)
  expect(statusWrites(rec)).toBe(2)
  await $.tool.call({ tool: 'Bash', command: './bin/orch-state set T3 done' } as never)
  await rec.clock.advance(250)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)

  // Real exit sets D.ended again; session.start resets it
  await $.session.end({ sessionId: SID, reason: 'prompt_input_exit' } as never)
  await $.tool.call({ tool: 'Edit', file_path: `${TASKS}/T3.md` } as never)
  await rec.clock.advance(500)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(3)
  await start($)
  expect(statusWrites(rec)).toBe(4)
  await $.tool.call({ tool: 'Edit', file_path: `${TASKS}/T3.md` } as never)
  await rec.clock.advance(250)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(5)
})

test('rapid close and open while a timer tick is in flight does not kill the new timer', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  expect(statusWrites(rec)).toBe(1)

  let markPaused!: () => void
  const paused = new Promise<void>(resolve => { markPaused = resolve })
  let releaseList!: () => void
  const gate = new Promise<void>(resolve => { releaseList = resolve })
  let pauseNextList = true
  rec.onList = async p => {
    if (pauseNextList && p === `${CFG}/junkd/orch/dashboard`) {
      pauseNextList = false
      markPaused()
      await gate
    }
  }

  // Advance 30s so the initial timer tick starts and pauses inside anyOpen()
  await rec.clock.advance(30 * SEC)
  await paused

  // Close removes open and clears timer, then reopen immediately while the old tick is still in flight
  await dash($, 'close')
  expect(FLAG in rec.files).toBe(false)
  const reopenP = dash($)
  releaseList()
  await reopenP
  await rec.clock.settle()

  const afterReopen = statusWrites(rec)
  expect(FLAG in rec.files).toBe(true)

  // The new timer must still be alive and keep ticking every 30s
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(afterReopen + 1)
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  expect(statusWrites(rec)).toBe(afterReopen + 2)
})

// relay workers integration -----------------------------------------------------------------------------------------

test('relaySocketPath: follows exact RELAY_SOCK > RELAY_STATE_DIR > RELAY_HOME > JUNK_DRAWER_HOME > HOME hierarchy and expands ~/', () => {
  expect(relaySocketPath({ HOME: '/u' })).toBe('/u/.junk-drawer/relay/state/relayd.sock')
  expect(relaySocketPath({ HOME: '/u', JUNK_DRAWER_HOME: '/jd' })).toBe('/jd/relay/state/relayd.sock')
  expect(relaySocketPath({ HOME: '/u', JUNK_DRAWER_HOME: '/jd', RELAY_HOME: '/rh' })).toBe('/rh/state/relayd.sock')
  expect(relaySocketPath({ HOME: '/u', RELAY_HOME: '/rh', RELAY_STATE_DIR: '/sd' })).toBe('/sd/relayd.sock')
  expect(relaySocketPath({ HOME: '/u', RELAY_STATE_DIR: '/sd', RELAY_SOCK: '/custom/r.sock' })).toBe('/custom/r.sock')
  expect(relaySocketPath({ HOME: '/u', RELAY_SOCK: '~/tmp/r.sock' })).toBe('/u/tmp/r.sock')
})

test('mapRelayJobs & isRelayPuppet: maps relay 0.1.1 and 0.2.0 fields, scopes to repo/worktrees, and identifies relay:runner puppets', () => {
  const jobs = [
    {
      job_id: 'job_1', label: 'lint-fix', status: 'running', cwd: '/repo', model: 'swift-qwen4-35b-a3b',
      active_step_label: 'Running eslint', usage: { total_tokens: 14_200 }, started_at: T0 - 30_000, updated_at: T0 - 5_000,
      tool_calls: [{ tool: 'npm run lint', exit_code: 0, started_at: T0 - 10_000 }],
    },
    {
      job_id: 'job_2', status: 'waiting_for_boss', cwd: '/repo/.worktrees/T2', model: 'asv2.5-coder',
      pending_question: 'Proceed with migration?', steps: 2, started_at: T0 - 60_000, updated_at: T0 - 15_000,
    },
    {
      job_id: 'job_3', status: 'failed', cwd: '/repo/pkg', error: 'timeout', started_at: T0 - 90_000, completed_at: T0 - 20_000,
    },
    {
      job_id: 'job_other', status: 'running', cwd: '/other-repo', model: 'x', started_at: T0 - 5_000,
    },
  ]
  const mapped = mapRelayJobs(jobs, { now: T0, roots: ['/repo'] })
  expect(mapped.map(a => a.id)).toEqual(['job_1', 'job_2', 'job_3'])
  expect(mapped[0]).toMatchObject({
    id: 'job_1', name: 'lint-fix', role: 'relay', model: 'swift-qwen4-35b-a3b', status: 'running',
    lastStep: 'Running eslint', tokens: 14_200, ctx: '14k', lastCallSec: 5, source: 'relay',
    events: [{ t: T0 - 10_000, text: 'npm run lint (exit 0)', kind: 'pass' }],
  })
  expect(mapped[1]).toMatchObject({
    id: 'job_2', name: 'job_2', role: 'relay', status: 'waiting', lastStep: 'ask_boss: Proceed with migration?',
  })
  expect(mapped[2]).toMatchObject({
    id: 'job_3', status: 'failed', model: 'relay', deadNote: 'timeout', endedAt: T0 - 20_000,
  })
  const ids = new Set(['job_1', 'job_2'])
  expect(isRelayPuppet({ type: 'relay:runner', prompt: 'Monitor job_1 until done' }, ids)).toBe(true)
  expect(isRelayPuppet({ role: 'relay:runner', description: 'relay worker job_2' }, ids)).toBe(true)
  expect(isRelayPuppet({ type: 'relay:runner', prompt: 'Monitor job_999' }, ids)).toBe(false)
  expect(isRelayPuppet({ type: 'junkd:implementer', prompt: 'Check job_1 output' }, ids)).toBe(false)
})

test('dashboard.tsx skips spawning any relay query process when relayd.sock is absent', async ($, on) => {
  const rec = world(on)
  await start($)
  await dash($)
  expect(rec.runs.some(r => r[0] === 'python3' || r[0] === 'node')).toBe(false)
  expect(rec.runs.some(r => r[0] === 'git' && r.includes('worktree'))).toBe(false)
  expect(status(rec).agents).toEqual([])
})

test('dashboard.tsx merges live relay jobs when relayd.sock exists and deduplicates matching relay:runner puppets across ticks', async ($, on) => {
  const sockPath = `${HOME}/.junk-drawer/relay/state/relayd.sock`
  const rec = world(on)
  rec.files[sockPath] = ''
  rec.worktrees = [REPO, `${REPO}/.worktrees/T2`]
  rec.relayJobs = [
    {
      job_id: 'job_r1', label: 'audit-sql', status: 'running', cwd: REPO, model: 'asv2.5-coder',
      active_step_label: 'Inspect queries', usage: { total_tokens: 22_000 },
      started_at: T0 - 20_000, updated_at: T0 - 3_000,
      tool_calls: [{ id: 'tc1', tool: 'rg SELECT src/', status: 'completed', exit_code: 0, started_at: T0 - 8_000 }],
    },
    {
      job_id: 'job_r2', status: 'waiting_for_boss', cwd: `${REPO}/.worktrees/T2`, model: 'swift-qwen4-35b-a3b',
      pending_question: 'Rewrite index?', started_at: T0 - 40_000, updated_at: T0 - 10_000,
    },
    {
      job_id: 'job_foreign', status: 'running', cwd: '/somewhere-else', model: 'other',
    },
  ]
  await start($)
  await dash($)

  // Spawn a native CC `relay:runner` puppet whose prompt references `job_r1`, plus an unrelated `relay:runner` and a normal implementer
  rec.nextAgent = 'p1'
  rec.agents = [
    { id: 'p1', type: 'relay:runner', name: 'runner-1', description: 'Watch relay job_r1', status: 'running' },
    { id: 'p2', type: 'relay:runner', name: 'runner-unmatched', description: 'Watch relay job_other_99', status: 'running' },
    { id: 'i1', type: 'junkd:implementer', name: 'impl-T2', description: 'Implement T2', status: 'running' },
  ]
  await spawn($, { subagentType: 'relay:runner', name: 'runner-1', description: 'Watch relay job_r1', prompt: 'Track job_r1' })
  rec.nextAgent = 'p2'
  await spawn($, { subagentType: 'relay:runner', name: 'runner-unmatched', description: 'Watch relay job_other_99', prompt: 'Track job_other_99' })
  rec.nextAgent = 'i1'
  await spawn($, { subagentType: 'junkd:implementer', name: 'impl-T2', description: 'Implement T2', prompt: 'Work on T2' })

  // Also advance to a second tick (after place() has already cleared s.spawn) to confirm puppet dedupe persists!
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()

  const agents = status(rec).agents
  expect(agents.some(a => a.id === 'p1' || a.name === 'runner-1')).toBe(false) // puppet replaced by rich relay entry
  expect(agents.some(a => a.id === 'p2' && a.name === 'runner-unmatched')).toBe(true) // unmatched puppet kept
  expect(agents.some(a => a.id === 'i1' && a.name === 'impl-T2')).toBe(true) // normal subagent kept
  expect(agents.some(a => a.id === 'job_foreign')).toBe(false) // foreign repo excluded
  expect(agents.find(a => a.id === 'job_r1')).toMatchObject({
    name: 'audit-sql', role: 'relay', model: 'asv2.5-coder', status: 'running',
    lastStep: 'Inspect queries', tokens: 22_000, ctx: '22k', source: 'relay',
    events: [{ t: T0 - 8_000, text: 'rg SELECT src/ (exit 0)', kind: 'pass' }],
  })
  expect(agents.find(a => a.id === 'job_r2')).toMatchObject({
    name: 'job_r2', role: 'relay', model: 'swift-qwen4-35b-a3b', status: 'waiting',
    lastStep: 'ask_boss: Rewrite index?', source: 'relay',
  })

  // Fail-open when relay query fails: dashboard still writes cleanly with native agents intact
  rec.fail.relay = 'badjson'
  await rec.clock.advance(30 * SEC)
  await rec.clock.settle()
  const afterFail = status(rec).agents
  expect(afterFail.some(a => a.source === 'relay')).toBe(false)
  expect(afterFail.some(a => a.id === 'i1')).toBe(true)
})

test('dashboard.tsx does not resurrect stale source=relay agents from previous status.js as dead across reload', async ($, on) => {
  const rec = world(on)
  rec.files[FLAG] = ''
  rec.files[STATUS] = `window.ORCH = ${JSON.stringify({
    mock: false, generatedAt: T0 - 10_000, repo: 'repo', branch: 'main',
    window: { start: T0 - 24 * HOUR, end: T0 - 10_000 }, tasks: [], events: [], usage: {}, watchdog: {},
    agents: [{ id: 'old_relay', name: 'old-relay', role: 'relay', model: 'asv2.5', status: 'running', lastCallSec: 5, ctx: '10k', source: 'relay' }],
  })};\n`
  await start($)
  await rec.clock.settle()
  expect(status(rec).agents).toEqual([])
})
