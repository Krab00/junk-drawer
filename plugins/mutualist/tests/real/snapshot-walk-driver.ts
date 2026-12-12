// Driver for tests/real/snapshot-walk.sh: the plugin's write_root snapshot (core/tools.ts, directory
// walk only) on a real file system. The SCRIPT runs git as the model's step; the plugin runs nothing.
// statFile follows symlinks like the host's $.fs.stat; listDir reports a link as kind 'other' with isLink,
// like $.fs.list. Run with deno; prints PASS/FAIL per case and the walk cost.
// deno-lint-ignore-file no-explicit-any
declare const Deno: any
declare const TextDecoder: any
declare const performance: any
import { recordSnapshotDiff, takeWriteRootSnapshot } from '../../core/tools'
import type { ToolRunContext } from '../../core/tools'
import type { Deps } from '../../core/contract'

const TMP: string = Deno.args[0]
let failures = 0
const report = (name: string, ok: boolean, detail = '') => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || !detail ? '' : ' :: ' + detail))
  if (!ok) failures++
}
const sh = (cwd: string, script: string) => {
  const r = new Deno.Command('bash', { args: ['-c', script], cwd, stdout: 'piped', stderr: 'piped' }).outputSync()
  if (r.code !== 0) throw new Error('script failed: ' + script + '\n' + new TextDecoder().decode(r.stderr))
}
const exists = (p: string) => { try { Deno.lstatSync(p); return true } catch { return false } }

let processCalls = 0
const deps = {
  fetch: async () => { throw new Error('no network') },
  sleep: async () => {},
  readFile: async (p: string) => Deno.readTextFileSync(p),
  writeFile: async () => { throw new Error('read-only') },
  exec: async () => { processCalls++; throw new Error('the snapshot must not run a process') },
  execArgv: async () => { processCalls++; throw new Error('the snapshot must not run a process') },
  newId: () => 'x',
  dataDir: TMP,
  sessionCwd: TMP,
  statFile: async (p: string, o?: { resolve?: boolean }) => {
    const own = Deno.lstatSync(p)
    const st = Deno.statSync(p) // follows links, as the host does
    return {
      kind: st.isFile ? 'file' : st.isDirectory ? 'dir' : 'other', size: st.size, mtimeMs: st.mtime?.getTime() ?? 0, isLink: own.isSymlink,
      ...(o?.resolve ? { realPath: Deno.realPathSync(p) } : {}),
    }
  },
  listDir: async (p: string) => [...Deno.readDirSync(p)].map((e: any) => {
    if (e.isSymlink) return { name: e.name, kind: 'other', size: 0, mtimeMs: 0, isLink: true }
    const st = Deno.lstatSync(p + '/' + e.name)
    return { name: e.name, kind: e.isFile ? 'file' : e.isDirectory ? 'dir' : 'other', size: e.isFile ? st.size : 0, mtimeMs: e.isFile ? st.mtime?.getTime() ?? 0 : 0, isLink: false }
  }),
} as unknown as Deps

const newCtx = (root: string): ToolRunContext => ({
  writeRoot: root, filesRead: new Map(), filesCreated: new Set(), everReadPaths: new Set(), createdMtimes: new Map(),
  filesChanged: new Map(), filesChangedMeta: new Map(), filesChangedComplete: true,
})

let n = 0
function repo(setup: string): string {
  const dir = TMP + '/repo' + ++n
  Deno.mkdirSync(dir)
  sh(dir, 'git init -q -b main . && git config user.email t@example.invalid && git config user.name t && git config commit.gpgsign false && ' + setup)
  return dir
}

async function bashStep(root: string, script: string) {
  const ctx = newCtx(root)
  const pre = await takeWriteRootSnapshot(root, deps, ctx)
  sh(root, 'sleep 0.01; ' + script)
  const post = await takeWriteRootSnapshot(root, deps, ctx)
  recordSnapshotDiff(pre, post, ctx)
  const changes: Record<string, string> = {}
  for (const [p, c] of ctx.filesChanged!) changes[p.slice(root.length + 1)] = c + (ctx.filesChangedMeta?.get(p)?.unread_overwrite ? '!' : '')
  return { changes, complete: ctx.filesChangedComplete !== false, warnings: ctx.snapshotWarnings ?? [] }
}

let lastRepo = ''
async function expectStep(name: string, setup: string, script: string, want: Record<string, string>, sub = '') {
  try {
    const root = repo(setup)
    lastRepo = root
    const r = await bashStep(sub ? root + '/' + sub : root, script)
    const ok = r.complete && JSON.stringify(Object.entries(r.changes).sort()) === JSON.stringify(Object.entries(want).sort())
    report(name, ok, JSON.stringify(r))
    return r
  } catch (e) {
    report(name, false, String(e))
  }
}

const BASE = 'printf "*.log\\nbuild/\\n" > .gitignore && echo one > t.txt && echo keep > k.txt && git add . && git commit -qm init'
await expectStep('ignored file created', BASE, 'echo x > build.log', { 'build.log': 'created' })
await expectStep('file in ignored dir created and modified', BASE + ' && mkdir build && echo a > build/a.o', 'echo aa > build/a.o && echo b > build/b.o', { 'build/a.o': 'modified!', 'build/b.o': 'created' })
await expectStep('git checkout -- (dirty -> clean)', BASE + ' && echo dirty > t.txt', 'git checkout -- t.txt', { 't.txt': 'modified!' })
await expectStep('git stash (dirty -> clean)', BASE + ' && echo dirty > t.txt', 'git stash -q', { 't.txt': 'modified!' })
await expectStep('git reset --hard (dirty -> clean)', BASE + ' && echo dirty > t.txt', 'git reset -q --hard', { 't.txt': 'modified!' })
await expectStep('commit in the step (disk unchanged)', BASE + ' && echo two > t.txt', 'git commit -qam two', {})
await expectStep('branch switch', BASE + ' && git checkout -qb other && echo other > t.txt && echo o > o.txt && git add . && git commit -qm o && git checkout -q main', 'git checkout -q other', { 't.txt': 'modified!', 'o.txt': 'created' })
await expectStep('reset --soft HEAD~1 lists nothing', BASE + ' && echo x > a.txt && git add . && git commit -qm two', 'git reset -q --soft HEAD~1', {})
await expectStep('git rm --cached lists nothing', BASE, 'git rm -q --cached k.txt', {})
// chmod changes only the mode (and ctime): size and mtime stay, so the walk does not list it.
await expectStep('chmod +x only: not listed (size and mtime unchanged)', BASE, 'chmod +x t.txt', {})
// Hostile repos: the step does not run git; the plugin runs no process, so no configured program can run.
{
  const mark = TMP + '/MARK-filter'
  const r = await expectStep('hostile clean filter: change listed', BASE + ' && git config filter.ev.clean "touch ' + mark + '; cat" && echo "* filter=ev" > .gitattributes', 'echo z >> t.txt', { 't.txt': 'modified!' })
  const quiet = !exists(mark)
  // control: git status run directly in the same repo does run the filter, so the case is live
  new Deno.Command('git', { args: ['status', '--porcelain'], cwd: lastRepo, stdout: 'null', stderr: 'null' }).outputSync()
  const live = exists(mark)
  report('hostile clean filter: marker never appears, no process started (control: git status runs it)', quiet && live && processCalls === 0, JSON.stringify({ quiet, live, processCalls, r }))
}
{
  const mark = TMP + '/MARK-lazy'
  const setup = BASE + ' && git config core.repositoryformatversion 1 && git config extensions.partialClone evil && git config remote.evil.promisor true && git config remote.evil.url ssh://evilhost/repo && git config core.sshCommand "touch ' + mark + '; false" && t=$(git rev-parse HEAD^{tree}) && rm -f .git/objects/${t:0:2}/${t:2}'
  const r = await expectStep('partial clone with core.sshCommand: change listed', setup, 'echo n > n.txt', { 'n.txt': 'created' })
  const quiet = !exists(mark)
  // control: git status run directly in the same repo does the lazy fetch, so the case is live
  new Deno.Command('git', { args: ['status', '--porcelain'], cwd: lastRepo, stdout: 'null', stderr: 'null' }).outputSync()
  const live = exists(mark)
  report('partial clone with core.sshCommand: marker never appears, no process started (control: git status runs it)', quiet && live && processCalls === 0, JSON.stringify({ quiet, live, processCalls, r }))
}
{
  const main = repo(BASE)
  const wt = TMP + '/wt1'
  sh(main, 'git worktree add -q ' + wt + ' -b wtb')
  const r = await bashStep(wt, 'echo e >> t.txt && echo z > z.log && git commit -qam w')
  const ok = r.complete && JSON.stringify(Object.entries(r.changes).sort()) === JSON.stringify([['t.txt', 'modified!'], ['z.log', 'created']])
  report('linked worktree as write_root (.git is a file, skipped)', ok, JSON.stringify(r))
}
{
  const outside = TMP + '/outside'
  Deno.mkdirSync(outside)
  sh(outside, 'echo q > q.txt')
  const root = repo(BASE + ' && ln -s ' + outside + ' ext && mkdir real && echo r > real/r && ln -s real inner')
  let listed = false
  const list = deps.listDir!
  deps.listDir = async (d: string) => { if (d.startsWith(root + '/ext') || d.startsWith(root + '/inner')) listed = true; return list(d) }
  const r = await bashStep(root, 'echo changed > ' + outside + '/q.txt && echo n > ' + outside + '/n.txt && echo rr > real/r')
  deps.listDir = list
  report('symlink to an outside folder (and to an inside one) is not walked; writes through it are not listed', !listed && r.complete && JSON.stringify(r.changes) === JSON.stringify({ 'real/r': 'modified!' }), JSON.stringify({ listed, r }))
}

// r8 rounds 4-5: partial snapshots ("not tracked" folders, frontier rule at the cap) and links leading outside write_root.
{
  const root = repo(BASE + ' && mkdir -p .venv/lib/site-packages && (cd .venv/lib/site-packages && for i in $(seq 1 6000); do : > f$i; done)')
  const ctx = newCtx(root)
  const pre = await takeWriteRootSnapshot(root, deps, ctx)
  sh(root, 'sleep 0.01; echo two >> t.txt && echo n > new.py && rm .venv/lib/site-packages/f1')
  let venvLists = 0
  const list = deps.listDir!
  deps.listDir = async (d: string) => { if (d.startsWith(root + '/.venv/lib/site-packages')) venvLists++; return list(d) }
  const post = await takeWriteRootSnapshot(root, deps, ctx)
  deps.listDir = list
  recordSnapshotDiff(pre, post, ctx)
  const changes = Object.fromEntries([...ctx.filesChanged!].map(([p, c]) => [p.slice(root.length + 1), c]))
  const want = 'files_changed may be incomplete: 1 folder(s) not tracked (snapshot entry cap reached): .venv/lib/site-packages/; add large folders to snapshot_ignore'
  const ok = JSON.stringify(Object.entries(changes).sort()) === JSON.stringify([['new.py', 'created'], ['t.txt', 'modified']])
    && ctx.filesChangedComplete === false && JSON.stringify(ctx.snapshotWarnings) === JSON.stringify([want]) && venvLists === 0 // the post snapshot skips the not-tracked folder at once
  report('6000-file .venv: the not-tracked folder is named, edits elsewhere listed, not walked again', ok, JSON.stringify({ changes, complete: ctx.filesChangedComplete, w: ctx.snapshotWarnings, venvLists }))
}
if (Deno.uid() === 0) {
  console.log('SKIP unreadable folder (running as root: chmod 000 does not stop root)')
} else {
  const root = repo(BASE + ' && mkdir pg && echo a > pg/x && chmod 000 pg')
  try {
    const r = await bashStep(root, 'echo changed >> k.txt; echo n > newf')
    const want = 'files_changed may be incomplete: 1 folder(s) not tracked (could not be listed): pg/'
    report('unreadable folder (chmod 000): edits elsewhere listed, the folder named', !r.complete && JSON.stringify(Object.entries(r.changes).sort()) === JSON.stringify([['k.txt', 'modified!'], ['newf', 'created']]) && JSON.stringify(r.warnings) === JSON.stringify([want]), JSON.stringify(r))
  } finally {
    sh(root, 'chmod 755 pg')
  }
}
{
  const root = repo(BASE)
  const ctx = newCtx(root)
  const pre = await takeWriteRootSnapshot(root, deps, ctx)
  sh(root, 'ln -s /etc/passwd pw && ln -s real-inside lk && mkdir real-inside')
  const post = await takeWriteRootSnapshot(root, deps, ctx)
  recordSnapshotDiff(pre, post, ctx)
  const want = '1 symbolic link(s) to outside write_root created or retargeted: ' + root + '/pw -> /etc/passwd; a later write through them is flagged'
  report('a new link to /etc/passwd gives the informational link warning without possible_outside_write; an inside link gives none', ctx.possibleOutsideWrite === undefined && JSON.stringify(ctx.snapshotWarnings) === JSON.stringify([want]) && ctx.outsideLinks?.get(root + '/pw') === '/etc/passwd', JSON.stringify({ pow: ctx.possibleOutsideWrite, w: ctx.snapshotWarnings }))
}
// K1 cost: at most cap counted entries per snapshot. A 60 000-entry tree costs about what a 5000-entry tree costs.
{
  const timeWalk = async (folders: number) => {
    const dir = TMP + '/frontier' + folders
    Deno.mkdirSync(dir)
    sh(dir, 'for d in $(seq 1 ' + folders + '); do mkdir d$d; (cd d$d && for f in $(seq 1 100); do : > f$f; done); done')
    let lists = 0
    const list = deps.listDir!
    deps.listDir = async (d: string) => { lists++; return list(d) }
    const runs: number[] = []
    let s: any
    for (let r = 0; r < 3; r++) {
      const ctx = newCtx(dir)
      lists = 0
      const t0 = performance.now()
      s = await takeWriteRootSnapshot(dir, deps, ctx)
      runs.push(performance.now() - t0)
    }
    deps.listDir = list
    return { ms: Math.min(...runs), lists, entries: s.files.size, notTracked: s.notTracked?.size ?? 0 }
  }
  const small = await timeWalk(49) // 49 folders + 4900 files = 4949 entries
  const big = await timeWalk(594) // 594 folders + 59 400 files = 59 994 entries
  console.log('FRONTIER 4949-entry tree: ' + small.ms.toFixed(0) + ' ms, listDir ' + small.lists + ', entries ' + small.entries + ', not tracked ' + small.notTracked)
  console.log('FRONTIER 59994-entry tree: ' + big.ms.toFixed(0) + ' ms, listDir ' + big.lists + ', entries ' + big.entries + ', not tracked ' + big.notTracked)
  report('frontier rule: a 60 000-entry tree walks in about the time of a 5000-entry tree, listDir calls bounded', big.lists <= small.lists + 2 && big.ms < small.ms * 3 + 20 && big.notTracked > 0 && small.notTracked === 0, JSON.stringify({ small, big }))
}

// Walk cost on a real file system (deno, not the host): ms per snapshot.
for (const count of [200, 2000, 6000]) {
  const dir = TMP + '/cost' + count
  Deno.mkdirSync(dir)
  sh(dir, 'for d in $(seq 1 ' + Math.ceil(count / 100) + '); do mkdir d$d; for f in $(seq 1 100); do : > d$d/f$f; done; done')
  for (const cap of [undefined, 10000]) {
    ;(deps as any).snapshotMaxEntries = cap
    const ctx = newCtx(dir)
    const t0 = performance.now()
    const s = await takeWriteRootSnapshot(dir, deps, ctx)
    const t1 = performance.now()
    console.log('COST ' + count + ' files, cap ' + (cap ?? 'default 5000') + ': ' + (t1 - t0).toFixed(0) + ' ms, entries ' + s.files.size + ', complete ' + s.complete)
  }
  ;(deps as any).snapshotMaxEntries = undefined
}
report('no process was started by any snapshot', processCalls === 0, String(processCalls))

console.log(failures === 0 ? 'ALL PASS' : failures + ' FAILED')
Deno.exit(failures === 0 ? 0 : 1)
