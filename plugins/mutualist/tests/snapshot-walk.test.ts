import { expect, test } from 'claude-code/testing'
import { commandMayWriteOutsideWriteRoot, recordSnapshotDiff, takeWriteRootSnapshot } from '../core/tools'
import type { ToolRunContext } from '../core/tools'
import type { Deps, FsDirEntry, FsStat } from '../core/contract'

// r8 slice B round 3: the write_root snapshot is the directory walk only. It spawns no process; it
// compares stats, so git state (ignore rules, index, HEAD) cannot hide a change. A fake file system
// with the host's semantics: $.fs.list gives a symbolic link as kind 'other' with isLink, and
// $.fs.stat follows links ("what it leads to, and whether it is itself a symbolic link").

const ROOT = '/w'

interface World {
  files: Map<string, { text: string; mtimeMs: number }>
  dirs: Set<string>
  links: Map<string, string> // link path -> absolute target
  refused: Set<string> // folders whose listing fails (unreadable, refused)
  lists: string[] // every folder listed
  deps: Deps
  write(p: string, text: string, mtimeMs: number): void
}

function world(hostDangling = false): World {
  const files = new Map<string, { text: string; mtimeMs: number }>()
  const dirs = new Set<string>(['/', ROOT])
  const links = new Map<string, string>()
  const refused = new Set<string>()
  const lists: string[] = []
  const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/'
  const resolve = (p: string): string => {
    for (let i = 0; i < 20; i++) {
      if (links.has(p)) { p = links.get(p)!; continue }
      const l = [...links.keys()].find(k => p.startsWith(k + '/'))
      if (!l) break
      p = links.get(l)! + p.slice(l.length)
    }
    return p
  }
  const deps = {
    // No exec, no execArgv, no process runner at all: the snapshot must not need one.
    statFile: async (p: string, o?: { resolve?: boolean }): Promise<FsStat> => {
      const isLink = links.has(p)
      const real = resolve(p)
      const f = files.get(real)
      const extra = o?.resolve ? { realPath: real } : {}
      if (f) return { kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink, ...extra }
      if (dirs.has(real)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink, ...extra }
      // the host's form for a dangling link: no rejection, kind other, no realPath
      if (isLink && hostDangling) return { kind: 'other', size: 0, mtimeMs: 0, isLink: true }
      throw new Error('stat ' + p + ' failed: ENOENT')
    },
    listDir: async (dir0: string): Promise<FsDirEntry[]> => {
      lists.push(dir0)
      if (refused.has(dir0)) throw new Error('EACCES: permission denied')
      const dir = resolve(dir0)
      if (!dirs.has(dir)) throw new Error('ENOENT')
      const out: FsDirEntry[] = []
      const name = (p: string) => p.slice(p.lastIndexOf('/') + 1)
      for (const [p, f] of files) if (parentOf(p) === dir) out.push({ name: name(p), kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false })
      for (const p of dirs) if (p !== dir && p !== '/' && parentOf(p) === dir) out.push({ name: name(p), kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
      for (const p of links.keys()) if (parentOf(p) === dir) out.push({ name: name(p), kind: 'other', size: 0, mtimeMs: 0, isLink: true })
      return out
    },
  } as unknown as Deps
  const w: World = {
    files, dirs, links, refused, lists, deps,
    write(p, text, mtimeMs) {
      for (let d = parentOf(p); d !== '/'; d = parentOf(d)) dirs.add(d)
      files.set(p, { text, mtimeMs })
    },
  }
  return w
}

// a fresh result for the same call: keeps the call-level caches (not-tracked folders, warnings)
const newCtxLike = (ctx: ToolRunContext): ToolRunContext => Object.assign(ctx, { filesChanged: new Map(), filesChangedMeta: new Map() })

const newCtx = (): ToolRunContext => ({
  writeRoot: ROOT, filesRead: new Map(), filesCreated: new Set(), everReadPaths: new Set(), createdMtimes: new Map(),
  filesChanged: new Map(), filesChangedMeta: new Map(), filesChangedComplete: true,
})

async function step(w: World, ctx: ToolRunContext, mutate: () => void, root = ROOT) {
  const pre = await takeWriteRootSnapshot(root, w.deps, ctx)
  mutate()
  const post = await takeWriteRootSnapshot(root, w.deps, ctx)
  recordSnapshotDiff(pre, post, ctx)
  return Object.fromEntries([...ctx.filesChanged!].map(([p, c]) => [p.slice(root.length + 1), c + (ctx.filesChangedMeta?.get(p)?.unread_overwrite ? '!' : '')]))
}

test('walk: created, modified and deleted files are listed whatever .gitignore says, also inside an ignored folder', async () => {
  const w = world()
  w.write(ROOT + '/.gitignore', '*\nbuild/\n', 1)
  w.write(ROOT + '/.git/HEAD', 'ref: refs/heads/main', 1)
  w.write(ROOT + '/keep.txt', 'k', 1)
  w.write(ROOT + '/gone.txt', 'g', 1)
  w.write(ROOT + '/build/x.o', 'o', 1)
  const ctx = newCtx()
  const changes = await step(w, ctx, () => {
    w.write(ROOT + '/new.log', 'n', 2)
    w.write(ROOT + '/keep.txt', 'kk', 2)
    w.files.delete(ROOT + '/gone.txt')
    w.write(ROOT + '/build/x.o', 'oo', 2)
    w.write(ROOT + '/build/y.o', 'y', 2)
    w.write(ROOT + '/.git/index', 'i', 2) // .git is skipped
  })
  expect(changes).toEqual({ 'new.log': 'created', 'keep.txt': 'modified!', 'gone.txt': 'deleted', 'build/x.o': 'modified!', 'build/y.o': 'created' })
  expect(ctx.filesChangedComplete).toBe(true)
  expect(ctx.snapshotWarnings).toBeUndefined()
})

test('walk: a file that changes back (dirty -> clean, as checkout -- / stash / reset --hard do) is a stat change and listed', async () => {
  const w = world()
  w.write(ROOT + '/t.txt', 'dirty edit', 5)
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write(ROOT + '/t.txt', 'one', 9))).toEqual({ 't.txt': 'modified!' })
  // an index-only change (reset --soft, rm --cached) leaves the stats alone: nothing is listed
  const ctx2 = newCtx()
  expect(await step(w, ctx2, () => {})).toEqual({})
})

test('walk: the cap is incomplete with a warning, and later snapshots of the call are not walked again', async () => {
  const w = world()
  for (let i = 0; i < 5; i++) w.write(ROOT + '/f' + i, 'x', 1)
  w.deps.snapshotMaxEntries = 3
  let lists = 0
  const list = w.deps.listDir!
  w.deps.listDir = async d => { lists++; return list(d) }
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write(ROOT + '/f9', 'y', 2))).toEqual({})
  expect(ctx.filesChangedComplete).toBe(false)
  expect(ctx.snapshotWarnings).toEqual(['files_changed may be incomplete: the snapshot entry cap was reached'])
  expect(ctx.snapshotCapExceeded).toBe(true)
  expect(lists).toBe(1)
})

test('walk: deps without any process runner work; the snapshot only lists and stats', async () => {
  const w = world()
  w.write(ROOT + '/a', 'a', 1)
  const calls: string[] = []
  const d = new Proxy(w.deps, { get: (t, k) => { calls.push(String(k)); return (t as unknown as Record<string, unknown>)[k as string] } }) as Deps
  const ctx = newCtx()
  const pre = await takeWriteRootSnapshot(ROOT, d, ctx)
  w.write(ROOT + '/b', 'b', 2)
  const post = await takeWriteRootSnapshot(ROOT, d, ctx)
  recordSnapshotDiff(pre, post, ctx)
  expect([...ctx.filesChanged!.entries()]).toEqual([[ROOT + '/b', 'created']])
  expect(pre.complete && post.complete).toBe(true)
  expect([...new Set(calls)].filter(k => !['listDir', 'statFile', 'snapshotMaxEntries', 'snapshotIgnore'].includes(k))).toEqual([])
})

test('walk (host semantics, stat follows links): a symlinked folder is never walked, inside or outside write_root; a link is compared as a link', async () => {
  const w = world()
  w.write('/outside/ext/q', 'q', 1)
  w.write(ROOT + '/real/r', 'r', 1)
  w.links.set(ROOT + '/lnk', '/outside/ext')
  w.links.set(ROOT + '/inner', ROOT + '/real')
  w.write('/outside/file.txt', 'f', 1)
  w.links.set(ROOT + '/fl', '/outside/file.txt')
  let listedOutside = false
  const list = w.deps.listDir!
  w.deps.listDir = async d => { if (!d.startsWith(ROOT + '/real') && d !== ROOT) listedOutside = true; return list(d) }
  const ctx = newCtx()
  const pre = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
  expect([...pre.files.keys()].sort()).toEqual([ROOT + '/fl', ROOT + '/inner', ROOT + '/lnk', ROOT + '/real/r'])
  expect(pre.files.get(ROOT + '/lnk')).toEqual({ size: 0, mtimeMs: 0, link: '/outside/ext' })
  // writes through links (to their targets) are not changes of write_root's entries; retargeting a link is
  w.write('/outside/ext/q', 'changed', 2)
  w.write('/outside/ext/n', 'new', 2)
  w.write('/outside/file.txt', 'changed target', 2)
  w.links.set(ROOT + '/inner', '/outside/ext')
  w.links.set(ROOT + '/made', ROOT + '/real/r')
  w.links.delete(ROOT + '/fl')
  const post = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
  recordSnapshotDiff(pre, post, ctx)
  expect(listedOutside).toBe(false)
  expect(Object.fromEntries(ctx.filesChanged!)).toEqual({ [ROOT + '/inner']: 'modified', [ROOT + '/made']: 'created', [ROOT + '/fl']: 'deleted' })
  expect(ctx.filesChangedComplete).toBe(true)
})

// ---- r8 round 4 (review3 B3-1 / B3-2 / B3-3 / B3-4 / B3-8) ----

const ntw = (why: 'cap' | 'list', rels: string[], more = 0) => 'files_changed may be incomplete: ' + (rels.length + more) + ' folder(s) not tracked ('
  + (why === 'cap' ? 'snapshot entry cap reached): ' : 'could not be listed): ') + rels.map(r => r + '/').join(', ') + (more > 0 ? ' and ' + more + ' more' : '')
  + (why === 'cap' ? '; add large folders to snapshot_ignore' : '')
const fill = (w: World, dir: string, n: number) => {
  w.dirs.add(dir)
  for (let i = 0; i < n; i++) w.files.set(dir + '/f' + i, { text: 'x', mtimeMs: 1 })
}

test('K1: a folder that cannot be listed is not tracked; edits elsewhere are listed, incomplete, the warning names the folder', async () => {
  const w = world()
  w.write(ROOT + '/keep', 'a', 1)
  w.write(ROOT + '/gone', 'g', 1)
  w.write(ROOT + '/pg/data', 'secret', 1)
  w.refused.add(ROOT + '/pg')
  const ctx = newCtx()
  const changes = await step(w, ctx, () => {
    w.write(ROOT + '/keep', 'changed', 2)
    w.write(ROOT + '/newf', 'n', 2)
    w.files.delete(ROOT + '/gone')
    w.write(ROOT + '/pg/data2', 'x', 2)
  })
  expect(changes).toEqual({ keep: 'modified!', newf: 'created', gone: 'deleted' })
  expect(ctx.filesChangedComplete).toBe(false)
  expect(ctx.snapshotWarnings).toEqual([ntw('list', ['pg'])])
  // cached: the next step does not try to list it again, and the identical warning is not repeated
  w.lists.length = 0
  expect(await step(w, newCtxLike(ctx), () => w.write(ROOT + '/keep', 'again', 3))).toMatchObject({ keep: 'modified!' })
  expect(w.lists.includes(ROOT + '/pg')).toBe(false)
  expect(ctx.snapshotWarnings).toEqual([ntw('list', ['pg'])])
})

test('K1: a folder that vanishes between list and stat is not tracked, not a void snapshot', async () => {
  const w = world()
  w.write(ROOT + '/keep', 'a', 1)
  w.write(ROOT + '/.cache/x', 'c', 1)
  const stat = w.deps.statFile!
  w.deps.statFile = async (p, o) => { if (p === ROOT + '/.cache') throw new Error('stat failed: ENOENT'); return stat(p, o) }
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write(ROOT + '/keep', 'b', 2))).toEqual({ keep: 'modified!' })
  expect(ctx.snapshotWarnings).toEqual([ntw('list', ['.cache'])])
})

test('K1 (hidden folders last): a deep 6000-file .venv and a project file at depth 6: the project file is tracked, .venv folders are not, and the post snapshot does not list them', async () => {
  const w = world()
  // .venv is created first, so without the hidden-last rule its folders would be listed first at every level
  for (let p = 0; p < 60; p++) fill(w, ROOT + '/.venv/lib/py/site/pkg' + String(p).padStart(2, '0'), 100)
  for (const d of ['/.venv', '/.venv/lib', '/.venv/lib/py', '/.venv/lib/py/site']) w.dirs.add(ROOT + d)
  w.write(ROOT + '/src/a/b/c/d/proj.py', 'v1', 1)
  const ctx = newCtx()
  const pre = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
  expect(pre.complete).toBe(true)
  expect(pre.files.has(ROOT + '/src/a/b/c/d/proj.py')).toBe(true)
  const skipped = [...(pre.notTracked ?? new Map()).keys()]
  expect(skipped.length > 0 && skipped.every(p => p.startsWith(ROOT + '/.venv/'))).toBe(true)
  w.write(ROOT + '/src/a/b/c/d/proj.py', 'v2', 2)
  w.lists.length = 0
  const post = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
  expect(w.lists.some(d => skipped.includes(d))).toBe(false)
  recordSnapshotDiff(pre, post, ctx)
  expect(Object.fromEntries(ctx.filesChanged!)).toEqual({ [ROOT + '/src/a/b/c/d/proj.py']: 'modified' })
  expect(ctx.filesChangedComplete).toBe(false)
  expect(ctx.snapshotWarnings?.length).toBe(1)
  expect(ctx.snapshotWarnings![0]).toContain('folder(s) not tracked (snapshot entry cap reached): .venv/lib/py/site/pkg')
  expect(ctx.snapshotCapExceeded).toBeUndefined()
})

test('K1 (R4B-15 scenario 1): a_src with 3000 flat files and vendor with 30 x 100: the edit in a_src is listed', async () => {
  const w = world()
  fill(w, ROOT + '/a_src', 3000)
  for (let v = 0; v < 30; v++) fill(w, ROOT + '/vendor/v' + String(v).padStart(2, '0'), 100)
  w.dirs.add(ROOT + '/vendor')
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write(ROOT + '/a_src/f1', 'edited', 2))).toEqual({ 'a_src/f1': 'modified!' })
  expect(ctx.snapshotWarnings![0]).toContain('vendor/v')
})

test('K1 (R4B-15 scenario 2): src with 2600 flat files and vendor with 100 x 100: the edits in src are listed', async () => {
  const w = world()
  fill(w, ROOT + '/src', 2600)
  for (let v = 0; v < 100; v++) fill(w, ROOT + '/vendor/v' + String(v).padStart(3, '0'), 100)
  w.dirs.add(ROOT + '/vendor')
  const ctx = newCtx()
  const changes = await step(w, ctx, () => { w.write(ROOT + '/src/f7', 'edited', 2); w.write(ROOT + '/src/new.ts', 'n', 2) })
  expect(changes).toEqual({ 'src/f7': 'modified!', 'src/new.ts': 'created' })
  expect(ctx.filesChangedComplete).toBe(false)
})

test('K1: an even 30 x 200 tree: edits in the walked folders are listed, the rest is not tracked, no whole-snapshot fallback', async () => {
  const w = world()
  for (let d = 0; d < 30; d++) fill(w, ROOT + '/d' + String(d).padStart(2, '0'), 200)
  const ctx = newCtx()
  const changes = await step(w, ctx, () => { w.write(ROOT + '/d00/f1', 'e', 2); w.write(ROOT + '/d29/f1', 'e', 2); w.write(ROOT + '/new', 'n', 2) })
  expect(changes).toEqual({ 'd00/f1': 'modified!', new: 'created' })
  expect(ctx.snapshotCapExceeded).toBeUndefined()
  expect(ctx.filesChangedComplete).toBe(false)
  // root (30 + new) then d00..d23 fit (31 + 24 x 200 = 4831); d24 crosses: d24..d29 are not tracked
  expect(ctx.snapshotWarnings).toEqual([ntw('cap', ['d24', 'd25', 'd26', 'd27', 'd28'], 1)])
})

test('K1: boundary 4999 / 5000 / 5001 entries; the entries of the folder that crosses the cap are not recorded', async () => {
  for (const total of [4999, 5000, 5001]) {
    const w = world()
    w.write(ROOT + '/keep', 'k', 1)
    fill(w, ROOT + '/big', total - 2) // keep + big + its files
    const ctx = newCtx()
    const pre = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
    expect(pre.complete).toBe(true)
    expect(pre.notTracked === undefined).toBe(total <= 5000)
    expect([...pre.files.keys()].some(p => p.startsWith(ROOT + '/big/'))).toBe(total <= 5000)
    w.write(ROOT + '/new', 'n', 2) // post holds total + 1 entries
    w.write(ROOT + '/big/f0', 'changed', 2) // nothing may be inferred in a folder that is not tracked
    const post = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
    recordSnapshotDiff(pre, post, ctx)
    expect(Object.fromEntries(ctx.filesChanged!)).toEqual(total < 5000 ? { [ROOT + '/new']: 'created', [ROOT + '/big/f0']: 'modified' } : { [ROOT + '/new']: 'created' })
    expect(ctx.filesChangedComplete).toBe(total < 5000)
    expect(ctx.snapshotWarnings).toEqual(total < 5000 ? undefined : [ntw('cap', ['big'])])
  }
})

test('K1: a folder that outgrows the cap between pre and post gives no false deletions below it; edits elsewhere are listed', async () => {
  const w = world()
  w.deps.snapshotMaxEntries = 100
  for (let i = 0; i < 50; i++) w.write(ROOT + '/big/f' + i, 'x', 1)
  w.write(ROOT + '/keep', 'k', 1)
  w.write(ROOT + '/gone', 'g', 1)
  const ctx = newCtx()
  const changes = await step(w, ctx, () => {
    for (let i = 50; i < 200; i++) w.write(ROOT + '/big/f' + i, 'x', 2)
    w.files.delete(ROOT + '/big/f3')
    w.write(ROOT + '/keep', 'kk', 2)
    w.files.delete(ROOT + '/gone')
  })
  expect(changes).toEqual({ keep: 'modified!', gone: 'deleted' })
  expect(ctx.filesChangedComplete).toBe(false)
  expect(ctx.snapshotWarnings).toEqual([ntw('cap', ['big'])])
})

test('K1 (R4B-10): a not-tracked folder replaced by a link to outside is looked at again: listed, recorded as an outside link, writes through it flagged', async () => {
  const w = world()
  w.deps.snapshotMaxEntries = 100
  fill(w, ROOT + '/.venv', 150)
  w.write(ROOT + '/keep', 'k', 1)
  w.write('/opt/shared/x', 'x', 1)
  const ctx = newCtx()
  const changes = await step(w, ctx, () => {
    for (const p of [...w.files.keys()]) if (p.startsWith(ROOT + '/.venv/')) w.files.delete(p)
    w.dirs.delete(ROOT + '/.venv')
    w.links.set(ROOT + '/.venv', '/opt/shared')
  })
  expect(changes).toEqual({ '.venv': 'created' })
  expect(ctx.snapshotNotTracked?.has(ROOT + '/.venv')).toBe(false)
  expect(ctx.outsideLinks?.get(ROOT + '/.venv')).toBe('/opt/shared')
  expect(commandMayWriteOutsideWriteRoot('pip install --target .venv/lib pkg', ROOT, ROOT, ctx)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('echo x > .venv/a', ROOT, ROOT, ctx)).toBe(true)
})

test('K1 (R4B-10): a not-tracked folder replaced by a file is listed as created', async () => {
  const w = world()
  w.deps.snapshotMaxEntries = 100
  fill(w, ROOT + '/big', 150)
  const ctx = newCtx()
  const changes = await step(w, ctx, () => {
    for (const p of [...w.files.keys()]) if (p.startsWith(ROOT + '/big/')) w.files.delete(p)
    w.dirs.delete(ROOT + '/big')
    w.write(ROOT + '/big', 'now a file', 2)
  })
  expect(changes).toEqual({ big: 'created' })
})

test('K1 (R4B-11): 2400 unreadable folders give one short warning', async () => {
  const w = world()
  for (let i = 0; i < 2400; i++) { w.dirs.add(ROOT + '/vol/d' + i); w.refused.add(ROOT + '/vol/d' + i) }
  w.dirs.add(ROOT + '/vol')
  w.write(ROOT + '/keep', 'k', 1)
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write(ROOT + '/keep', 'kk', 2))).toEqual({ keep: 'modified!' })
  expect(ctx.snapshotWarnings).toEqual([ntw('list', ['vol/d0', 'vol/d1', 'vol/d2', 'vol/d3', 'vol/d4'], 2395)])
  expect(ctx.snapshotWarnings![0]!.length).toBeLessThan(200)
})

test('K1: write_root with more than cap direct entries gives the old whole-snapshot fallback', async () => {
  const w = world()
  for (let i = 0; i < 5001; i++) w.files.set(ROOT + '/f' + i, { text: 'x', mtimeMs: 1 })
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write(ROOT + '/new', 'n', 2))).toEqual({})
  expect(ctx.snapshotCapExceeded).toBe(true)
  expect(ctx.snapshotWarnings).toEqual(['files_changed may be incomplete: the snapshot entry cap was reached'])
})

test('K2: a new link to outside alone is informational (no possible_outside_write); a write through it is flagged', async () => {
  const w = world()
  w.write('/etc/passwd', 'root:x', 1)
  const ctx = newCtx()
  const changes = await step(w, ctx, () => w.links.set(ROOT + '/pw', '/etc/passwd'))
  expect(changes).toEqual({ pw: 'created' })
  expect(ctx.possibleOutsideWrite).toBeUndefined()
  expect(ctx.snapshotWarnings).toEqual(['1 symbolic link(s) to outside write_root created or retargeted: ' + ROOT + '/pw -> /etc/passwd; a later write through them is flagged'])
  expect(commandMayWriteOutsideWriteRoot('ln -s /etc/passwd pw', ROOT, ROOT, ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('ln -s /etc/passwd pw && echo x >> pw', ROOT, ROOT)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('rm pw', ROOT, ROOT, ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('mv pw pw.bak', ROOT, ROOT, ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('unlink pw', ROOT, ROOT, ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('ln -sfn /etc/hosts pw', ROOT, ROOT, ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('echo x >> pw; rm pw', ROOT, ROOT, ctx)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('cp a.txt pw', ROOT, ROOT, ctx)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('mv a.txt pw', ROOT, ROOT, ctx)).toBe(true)
})

test('K2: the link warning is one per step, aggregated (at most 3 shown)', async () => {
  const w = world()
  w.write('/usr/bin/python3', 'elf', 1)
  const ctx = newCtx()
  await step(w, ctx, () => { for (const n of ['a', 'b', 'c', 'd']) w.links.set(ROOT + '/.venv/bin/' + n, '/usr/bin/python3'); w.dirs.add(ROOT + '/.venv'); w.dirs.add(ROOT + '/.venv/bin') })
  expect(ctx.possibleOutsideWrite).toBeUndefined()
  expect(ctx.snapshotWarnings).toEqual(['4 symbolic link(s) to outside write_root created or retargeted: '
    + ['a', 'b', 'c'].map(n => ROOT + '/.venv/bin/' + n + ' -> /usr/bin/python3').join(', ') + ' and 1 more; a later write through them is flagged'])
})

test('K2 (R4B-9): the outside links of every snapshot of the call count: a write through a link the same step removes is flagged', async () => {
  const w = world()
  w.write('/etc/passwd', 'root:x', 1)
  w.links.set(ROOT + '/pw', '/etc/passwd')
  const ctx = newCtx()
  expect(await step(w, ctx, () => { w.write('/etc/passwd', 'root:x\nx', 2); w.links.delete(ROOT + '/pw') })).toEqual({ pw: 'deleted' })
  expect(commandMayWriteOutsideWriteRoot('echo x >> pw; rm pw', ROOT, ROOT, ctx)).toBe(true)
})

test('K2 (R4B-6): an unread regular file replaced by a link keeps unread_overwrite; a link replaced by a link does not', async () => {
  const w = world()
  w.write(ROOT + '/config.json', '{"a":1}', 1)
  w.write(ROOT + '/shared/c.json', '{}', 1)
  const ctx = newCtx()
  expect(await step(w, ctx, () => { w.files.delete(ROOT + '/config.json'); w.links.set(ROOT + '/config.json', ROOT + '/shared/c.json') })).toEqual({ 'config.json': 'modified!' })
  const ctx2 = newCtx()
  w.write(ROOT + '/shared/d.json', '{}', 1)
  expect(await step(w, ctx2, () => w.links.set(ROOT + '/config.json', ROOT + '/shared/d.json'))).toEqual({ 'config.json': 'modified' })
})

test('G2b: an existing link to an outside folder (od -> /srv/shared) and echo x > od/new.txt is flagged from the call context', async () => {
  const w = world()
  w.write('/srv/shared/a', 'a', 1)
  w.links.set(ROOT + '/od', '/srv/shared')
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.write('/srv/shared/new.txt', 'x', 2))).toEqual({})
  expect(ctx.possibleOutsideWrite).toBeUndefined() // not new: no warning from the diff
  expect(ctx.outsideLinks).toEqual(new Map([[ROOT + '/od', '/srv/shared']]))
  expect(commandMayWriteOutsideWriteRoot('echo x > od/new.txt', ROOT, ROOT, ctx)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('cp a.txt od/', ROOT, ROOT, ctx)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('echo x > other/new.txt', ROOT, ROOT, ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('echo x > od/new.txt', ROOT, ROOT)).toBe(false) // without the context the link is unknown
})

test('G2b: an existing link to an outside file (pw -> outside) and echo more >> pw is flagged', async () => {
  const w = world()
  w.write('/outside/file.txt', 'o', 1)
  w.links.set(ROOT + '/pw', '/outside/file.txt')
  const ctx = newCtx()
  await step(w, ctx, () => w.write('/outside/file.txt', 'o more', 2))
  expect(commandMayWriteOutsideWriteRoot('echo more >> pw', ROOT, ROOT, ctx)).toBe(true)
  expect(commandMayWriteOutsideWriteRoot('cd sub && echo more >> ../pw', ROOT, ROOT, ctx)).toBe(true)
})

test('G2: a link that points inside write_root is never flagged, also when write_root itself is reached through a link', async () => {
  const w = world()
  w.write(ROOT + '/real/r', 'r', 1)
  w.links.set('/alias', ROOT) // write_root given as /alias -> /w
  const ctx = newCtx()
  const changes = await step(w, ctx, () => w.links.set(ROOT + '/lk', ROOT + '/real'), '/alias')
  expect(changes).toEqual({ lk: 'created' })
  expect(ctx.possibleOutsideWrite).toBeUndefined()
  expect(ctx.outsideLinks).toEqual(new Map())
  expect(commandMayWriteOutsideWriteRoot('echo x > lk/new.txt', '/alias', '/alias', ctx)).toBe(false)
  expect(commandMayWriteOutsideWriteRoot('ln -s sub/real lk2 && echo x > lk2', '/alias', '/alias', ctx)).toBe(false)
})

test('G3: a retargeted link is modified but never unread_overwrite (the host has no readlink: the value is the resolved target)', async () => {
  const w = world()
  w.write(ROOT + '/t1', 'a', 1)
  w.write(ROOT + '/t2', 'b', 1)
  w.links.set(ROOT + '/L', ROOT + '/t1')
  const ctx = newCtx()
  expect(await step(w, ctx, () => w.links.set(ROOT + '/L', ROOT + '/t2'))).toEqual({ L: 'modified' })
  // deleted then created again as a link in a later step: modified, still no unread flag
  await step(w, ctx, () => w.links.delete(ROOT + '/L'))
  expect(await step(w, ctx, () => w.links.set(ROOT + '/L', ROOT + '/t1'))).toEqual({ L: 'modified' })
})

test('G5 (host form): a dangling link whose stat is {kind other, isLink} without realPath is recorded as a link to nowhere', async () => {
  const w = world(true)
  w.links.set(ROOT + '/d', '/nonexistent')
  w.write(ROOT + '/t', 't', 1)
  const ctx = newCtx()
  const pre = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
  expect(pre.complete).toBe(true)
  expect(pre.files.get(ROOT + '/d')).toEqual({ size: 0, mtimeMs: 0, link: '' })
  w.links.set(ROOT + '/d', ROOT + '/t')
  const post = await takeWriteRootSnapshot(ROOT, w.deps, ctx)
  recordSnapshotDiff(pre, post, ctx)
  expect(Object.fromEntries(ctx.filesChanged!)).toEqual({ [ROOT + '/d']: 'modified' })
  expect(ctx.filesChangedMeta?.get(ROOT + '/d')?.unread_overwrite).toBeUndefined()
  expect(ctx.possibleOutsideWrite).toBeUndefined()
})
