// MUT-15: the repo's instruction files (AGENTS.md, CLAUDE.md and their @imports), the rules in .claude/rules/, explicit
// skills and the standing prompt. Plain TypeScript: every file access goes through Deps.
import type {
  Deps,
  Endpoint,
  InstructionsLoaded,
  InstructionsLoadedEntry,
  InstructionsState,
  Settings,
} from './contract'
import { utf8Bytes } from './history'
import { checkReadDeny, globToRegex, isRefusedStatSentinel, isWithinRoot, resolvePath } from './tools'

export const INSTRUCTIONS_TOKEN_CAP = 30_000
export const MAX_IMPORT_DEPTH = 5
export const MAX_SKILLS = 8
export const SKILL_NAME_RE = /^[A-Za-z0-9._-]+$/
const INSTRUCTION_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const
const OVER_CAP = `over the ${INSTRUCTIONS_TOKEN_CAP}-token cap`

// AC6: the one fixed paragraph the system prompt gains once at least one file (start or lazy) is loaded.
export const INSTRUCTIONS_PARAGRAPH = "The labelled sections ([instructions: ...], [rule: ...], [skill: ...]) in the user message before the task, and any appended to a tool result, are the repo's rules for this work. The caller's prompt wins when they conflict. They were written for another agent: ignore the parts that name tools you do not have."

// The plugin's token estimate (as for compaction): UTF-8 bytes / 4, rounded up.
export const estimateTokens = (text: string): number => Math.ceil(utf8Bytes(text) / 4)

// AC1 + AC12: "auto" (default), "off", or an array of non-empty path strings.
export function validateInstructionsInput(v: unknown): string | undefined {
  if (v === undefined || v === 'auto' || v === 'off') return undefined
  if (Array.isArray(v) && v.every(p => typeof p === 'string' && p !== '')) return undefined
  return 'instructions must be "auto", "off", or an array of non-empty path strings'
}

// AC29: 1 to 8 names, each [A-Za-z0-9._-]+ and not only dots (a name of dots would leave the skills folder).
export function validateSkillsInput(v: unknown): string | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_SKILLS) {
    return `skills must be an array of 1 to ${MAX_SKILLS} skill names`
  }
  for (const n of v) {
    if (typeof n !== 'string' || !SKILL_NAME_RE.test(n) || /^\.+$/.test(n)) {
      return `skills: invalid skill name ${JSON.stringify(n)} (a name matches [A-Za-z0-9._-]+ and is not only dots)`
    }
  }
  return undefined
}

// AC26: the endpoint's own standing_prompt replaces the plugin option; an empty per-endpoint value means none.
export function standingPromptFor(
  ep: Pick<Endpoint, 'name' | 'standingPrompt'> | undefined,
  settings: Pick<Settings, 'standingPrompt'>,
): { text: string; source: string } | undefined {
  if (!ep) return undefined
  if (ep.standingPrompt !== undefined) return ep.standingPrompt.trim() !== '' ? { text: ep.standingPrompt, source: ep.name } : undefined
  const opt = settings.standingPrompt
  return opt !== undefined && opt.trim() !== '' ? { text: opt, source: 'plugin option' } : undefined
}

// The lines the system prompt gains: the AC6 paragraph, then the standing prompt (AC27).
export function systemExtraLines(state: InstructionsState | undefined, standing: { text: string } | undefined): string[] {
  const out: string[] = []
  if (state?.entries.some(e => e.skipped === undefined)) out.push(INSTRUCTIONS_PARAGRAPH)
  if (standing) out.push(standing.text)
  return out
}

// AC14 + AC28: the result field. The standing prompt is named by its source; its text never appears.
export function instructionsTrace(state: InstructionsState | undefined, standing?: { text: string; source: string }): InstructionsLoaded {
  const entries: InstructionsLoadedEntry[] = (state?.entries ?? []).map(e => ({ ...e }))
  if (standing) entries.push({ kind: 'standing_prompt', source: standing.source, tokens: estimateTokens(standing.text) })
  const total = entries.reduce((n, e) => n + (e.skipped === undefined ? e.tokens : 0), 0)
  return { entries, total_tokens: total }
}

// AC10: the start sections are the user message right after the system message.
export function splitInstructionsMessage<T extends { role: string }>(
  messages: T[],
  state: InstructionsState | undefined,
): { message?: T; rest: T[] } {
  if (!state?.message || messages[0]?.role !== 'system' || messages[1]?.role !== 'user') return { rest: messages }
  return { message: messages[1], rest: [messages[0], ...messages.slice(2)] }
}

// ---- file system helpers (every one degrades to "nothing found" when a Deps function is missing) ----

const dirOf = (p: string): string => {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}
const join = (dir: string, name: string): string => (dir === '/' ? '/' + name : dir + '/' + name)

async function readText(deps: Deps, path: string): Promise<string | undefined> {
  try {
    return await deps.readFile(path)
  } catch {
    return undefined
  }
}

// The real path (every link resolved), or undefined when it cannot be resolved: the callers then fail closed.
async function realOf(deps: Deps, path: string): Promise<string | undefined> {
  if (!deps.realPath) return undefined
  try {
    return (await deps.realPath(path)) ?? undefined
  } catch {
    return undefined
  }
}

// Does a file exist, without reading its content (used before a refusal, so a refused file is never read)?
async function existsNoRead(deps: Deps, path: string): Promise<boolean> {
  if (deps.statFile) {
    try {
      const st = await deps.statFile(path, { resolve: true })
      return !isRefusedStatSentinel(st) && st.kind === 'file'
    } catch {
      return false
    }
  }
  if (deps.fileExists) return deps.fileExists(path).catch(() => false)
  return false
}

async function hasGitMarker(deps: Deps, dir: string): Promise<boolean> {
  const p = join(dir, '.git')
  if (deps.statFile) {
    try {
      return !isRefusedStatSentinel(await deps.statFile(p))
    } catch {
      return false
    }
  }
  return (await readText(deps, p)) !== undefined // a worktree's .git file
}

// AC2: the nearest folder from cwd upward that holds .git; undefined outside a repository.
export async function findGitRoot(deps: Deps, cwd: string): Promise<string | undefined> {
  let d = resolvePath('/', cwd)
  for (;;) {
    if (await hasGitMarker(deps, d)) return d
    if (d === '/') return undefined
    d = dirOf(d)
  }
}

// ---- @imports (AC3) ----

// The @path tokens of a text outside fenced code blocks and inline code spans.
export function importTokens(text: string): string[] {
  const out: string[] = []
  let fence: string | undefined
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line)
    if (m) {
      if (fence === undefined) fence = m[1]![0]!
      else if (m[1]![0] === fence) fence = undefined
      continue
    }
    if (fence !== undefined) continue
    const plain = line.replace(/(`+)[\s\S]*?\1/g, ' ')
    for (const t of plain.matchAll(/(?:^|\s)@(\S+)/g)) out.push(t[1]!)
  }
  return out
}

// ---- rules (AC17-AC24) ----

const unquote = (s: string): string => {
  const t = s.trim()
  return t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'")) ? t.slice(1, -1) : t
}
// Splits at commas outside quotes and outside {a,b}.
function splitTop(s: string, quotes: boolean): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | undefined
  let cur = ''
  for (const c of s) {
    if (quote !== undefined) {
      if (c === quote) quote = undefined
    } else if (quotes && (c === '"' || c === "'")) quote = c
    else if (c === '{') depth++
    else if (c === '}' && depth > 0) depth--
    else if (c === ',' && depth === 0) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  out.push(cur)
  return out
}
// A comma-separated scalar or the inside of an inline list: items may be quoted, and a quoted item may hold more globs.
const splitGlobs = (s: string): string[] => splitTop(s, true).flatMap(it => splitTop(unquote(it), false)).map(g => g.trim()).filter(g => g !== '')

// The frontmatter of a rule: { body } without frontmatter (AC21), globs when it has paths:, or an error (AC22).
export function parseRule(raw: string): { body: string; globs?: string[] } | { error: string } {
  const text = raw.replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  if (lines[0]?.trimEnd() !== '---') return { body: text }
  const close = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  if (close === -1) return { error: 'frontmatter has no closing ---' }
  let key: string | undefined
  let keyEmpty = false
  let block = false
  let globs: string[] | undefined
  for (let i = 1; i < close; i++) {
    const line = lines[i]!
    if (block && (/^\s/.test(line) || line.trim() === '')) continue
    block = false
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(line.trimEnd())
    if (kv) {
      key = kv[1]!
      const v = (kv[2] ?? '').trim()
      keyEmpty = v === ''
      if (/^[|>][+-]?$/.test(v)) block = true
      if (key === 'paths' && !keyEmpty) {
        if (v.startsWith('[')) {
          if (!v.endsWith(']')) return { error: `frontmatter line ${i + 1}: paths list has no closing ]` }
          globs = splitGlobs(v.slice(1, -1))
        } else {
          globs = splitGlobs(v)
        }
      } else if (key === 'paths') {
        globs = []
      }
      continue
    }
    const item = /^\s*-\s+(.*)$/.exec(line) ?? /^\s*-$/.exec(line)
    if (item && key !== undefined && keyEmpty) {
      if (key === 'paths') {
        const g = unquote(item[1] ?? '')
        if (g !== '') globs!.push(g)
      }
      continue
    }
    return { error: `frontmatter line ${i + 1} cannot be parsed` }
  }
  if (globs !== undefined && globs.length === 0) return { error: 'paths: has no glob' }
  const body = lines.slice(close + 1).join('\n').replace(/^\n+/, '')
  return globs !== undefined ? { body, globs } : { body }
}

// {a,b} expansion (nested braces too); a brace without a top-level comma stays literal.
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{')
  if (open === -1) return [glob]
  let depth = 0
  const commas: number[] = []
  let close = -1
  for (let i = open; i < glob.length; i++) {
    const c = glob[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) { close = i; break }
    } else if (c === ',' && depth === 1) commas.push(i)
  }
  if (close === -1) return [glob]
  const head = glob.slice(0, open)
  const tail = glob.slice(close + 1)
  if (commas.length === 0) return expandBraces(tail).map(t => head + glob.slice(open, close + 1) + t)
  const cuts = [open, ...commas, close]
  const alts: string[] = []
  for (let k = 0; k + 1 < cuts.length; k++) alts.push(glob.slice(cuts[k]! + 1, cuts[k + 1]!))
  return alts.flatMap(a => expandBraces(head + a + tail))
}

// AC20: does a git-root-relative path match one of the globs (*, **, {a,b})?
export function matchesGlobs(relPath: string, globs: readonly string[]): boolean {
  for (const g of globs) {
    for (const one of expandBraces(g.replace(/^\.\//, ''))) {
      if (globToRegex(one).test(relPath)) return true
    }
  }
  return false
}

// ---- loading ----

interface Section {
  kind: 'instructions' | 'rule' | 'skill'
  label: string // the repo-relative path (or ~/... or absolute)
  name?: string // a skill's name
  text: string
  tokens: number
}

interface Ctx {
  deps: Deps
  root: string
  rootReal: string | undefined
  seen: Set<string>
  entries: InstructionsLoadedEntry[]
}

function labelOf(ctx: Pick<Ctx, 'root' | 'deps'>, path: string): string {
  if (isWithinRoot(path, ctx.root)) {
    const rel = path.slice(ctx.root === '/' ? 1 : ctx.root.length + 1)
    return rel === '' ? '.' : rel
  }
  const home = ctx.deps.homeDir
  if (home && isWithinRoot(path, home)) return '~' + path.slice(home.replace(/\/+$/, '').length)
  return path
}

// AC4: why a file may not be loaded (outside the root, or under a read deny root), or undefined.
// Fails closed: a path (or root) whose real path cannot be resolved is refused, so a link is never taken on trust.
async function refusal(ctx: Ctx, path: string, real: string | undefined, checkRoot: boolean): Promise<string | undefined> {
  if (checkRoot) {
    if (real === undefined || ctx.rootReal === undefined) return 'the real path cannot be resolved'
    if (!isWithinRoot(real, ctx.rootReal)) return 'outside the git root'
  }
  if (await checkReadDeny(path, ctx.deps)) return 'under a read deny root'
  return undefined
}

// One instruction file and (depth first, each after its importer) its imports.
async function collectInstruction(
  ctx: Ctx,
  path: string,
  depth: number,
  when: 'start' | 'lazy',
  out: Section[],
): Promise<void> {
  const realPath = await realOf(ctx.deps, path)
  const real = realPath ?? path
  if (ctx.seen.has(real)) return
  const why = await refusal(ctx, path, realPath, true)
  if (why) {
    if (!(await existsNoRead(ctx.deps, path))) return
    ctx.seen.add(real)
    ctx.entries.push({ path: labelOf(ctx, path), kind: 'instructions', tokens: 0, when, skipped: why })
    return
  }
  const text = await readText(ctx.deps, path)
  if (text === undefined) return
  ctx.seen.add(real)
  out.push({ kind: 'instructions', label: labelOf(ctx, path), text, tokens: estimateTokens(text) })
  if (depth >= MAX_IMPORT_DEPTH) return
  const home = ctx.deps.homeDir
  for (const tok of importTokens(text)) {
    if (tok.startsWith('~/') && !home) continue
    const target = tok.startsWith('~/') ? resolvePath(home!, tok.slice(2)) : resolvePath(dirOf(path), tok)
    await collectInstruction(ctx, target, depth + 1, when, out)
  }
}

async function listRuleFiles(deps: Deps, dir: string, out: string[], depth = 0): Promise<void> {
  if (!deps.listDir || depth > 32) return
  let items
  try {
    items = await deps.listDir(dir)
  } catch {
    return
  }
  for (const it of items) {
    const p = join(dir, it.name)
    if (it.kind === 'dir' && !it.isLink) await listRuleFiles(deps, p, out, depth + 1)
    else if (it.kind === 'file' && it.name.endsWith('.md')) out.push(p)
  }
}

export interface StartLoadInput {
  cwd: string
  instructions?: unknown // validated: "auto" | "off" | string[]
  skills?: unknown // validated: string[]
}

// The start chain of a new conversation (AC2-AC7, AC12, AC17, AC18, AC24, AC30-AC34). A deny is an input error.
export async function loadStartInstructions(
  deps: Deps,
  input: StartLoadInput,
): Promise<{ deny: string } | { state: InstructionsState; message?: string }> {
  const mode: InstructionsState['mode'] = Array.isArray(input.instructions) ? 'list' : input.instructions === 'off' ? 'off' : 'auto'
  const skills = Array.isArray(input.skills) ? (input.skills as string[]) : []
  const cwd = resolvePath('/', input.cwd)
  if (mode === 'off' && skills.length === 0) return { state: { mode, root: cwd, seen: [], entries: [] } }
  const gitRoot = await findGitRoot(deps, cwd)
  const root = gitRoot ?? cwd
  const ctx: Ctx = { deps, root, rootReal: await realOf(deps, root), seen: new Set(), entries: [] }
  const instr: Section[] = []
  const rules: Section[] = []
  const pending: NonNullable<InstructionsState['pending_rules']> = []

  if (mode === 'list') {
    // AC12: exactly these paths, relative to cwd; a missing one is an input error before any request.
    const paths = (input.instructions as string[]).map(p => resolvePath(cwd, p))
    for (const p of paths) {
      const exists = deps.statFile || deps.fileExists ? await existsNoRead(deps, p) : (await readText(deps, p)) !== undefined
      if (!exists) {
        return { deny: `instructions: ${p} does not exist` }
      }
    }
    for (const p of paths) await collectInstruction(ctx, p, 0, 'start', instr)
  } else if (mode === 'auto') {
    // AC2: from the root down to cwd, AGENTS.md then CLAUDE.md in each folder.
    const dirs: string[] = []
    for (let d = cwd; ; d = dirOf(d)) {
      dirs.unshift(d)
      if (d === root || d === '/') break
    }
    for (const d of dirs) for (const n of INSTRUCTION_NAMES) await collectInstruction(ctx, join(d, n), 0, 'start', instr)
    // AC17: every *.md under <root>/.claude/rules/, at any depth.
    const files: string[] = []
    await listRuleFiles(deps, join(root, '.claude/rules'), files)
    files.sort()
    for (const p of files) {
      const realPath = await realOf(deps, p)
      const real = realPath ?? p
      if (ctx.seen.has(real)) continue
      const label = labelOf(ctx, p)
      const why = await refusal(ctx, p, realPath, true)
      if (why) {
        ctx.seen.add(real)
        ctx.entries.push({ path: label, kind: 'rule', tokens: 0, when: 'start', skipped: why })
        continue
      }
      const raw = await readText(deps, p)
      if (raw === undefined) continue
      const parsed = parseRule(raw)
      if ('error' in parsed) {
        ctx.seen.add(real)
        ctx.entries.push({ path: label, kind: 'rule', tokens: 0, when: 'start', skipped: 'frontmatter cannot be parsed: ' + parsed.error })
        continue
      }
      if (parsed.globs) {
        pending.push({ path: p, globs: parsed.globs }) // AC19: loaded when a matching file is touched
        continue
      }
      ctx.seen.add(real)
      rules.push({ kind: 'rule', label, text: parsed.body, tokens: estimateTokens(parsed.body) })
    }
  }

  // AC30 + AC31: <root>/.claude/skills, <root>/.agents/skills, ~/.claude/skills; the first file that exists.
  const skillSecs: Section[] = []
  for (const name of skills) {
    const bases = [join(root, '.claude/skills'), join(root, '.agents/skills'), ...(deps.homeDir ? [join(resolvePath('/', deps.homeDir), '.claude/skills')] : [])]
    const tried: string[] = []
    let found: Section | undefined
    for (const [bi, b] of bases.entries()) {
      const p = join(join(b, name), 'SKILL.md')
      const why = await checkReadDeny(p, deps)
      if (why) {
        tried.push(p + ' (under a read deny root)')
        continue
      }
      if (!(await existsNoRead(deps, p))) {
        tried.push(p)
        continue
      }
      // A linked SKILL.md, skill folder or skills folder must not lead outside the git root (the two repo folders) or
      // outside ~/.claude/skills (the home folder); fails closed when a real path cannot be resolved.
      const real = await realOf(deps, p)
      const allowed = bi < 2 ? ctx.rootReal : await realOf(deps, b)
      if (real === undefined || allowed === undefined || !isWithinRoot(real, allowed)) {
        tried.push(p + ' (resolves outside ' + (bi < 2 ? 'the git root' : b) + ')')
        continue
      }
      tried.push(p)
      const text = await readText(deps, p)
      if (text === undefined) continue
      found = { kind: 'skill', name, label: labelOf(ctx, p), text, tokens: estimateTokens(text) }
      break
    }
    if (!found) return { deny: `skills: no SKILL.md found for ${name}; tried ${tried.join(', ')}` }
    skillSecs.push(found)
  }

  // AC7 + AC18 + AC33: the 30000-token cap; rules go first, then the instruction files farthest from cwd.
  const sum = (xs: Section[]) => xs.reduce((n, s) => n + s.tokens, 0)
  const skillTokens = sum(skillSecs)
  if (skillTokens > INSTRUCTIONS_TOKEN_CAP) {
    return {
      deny: `skills exceed the ${INSTRUCTIONS_TOKEN_CAP}-token cap: ${skillSecs.map(s => `${s.name} ${s.tokens} tokens`).join(', ')} (total ${skillTokens} tokens)`,
    }
  }
  const dropped: Section[] = []
  while (sum(instr) + sum(rules) + skillTokens > INSTRUCTIONS_TOKEN_CAP) {
    if (rules.length > 0) dropped.push(rules.pop()!)
    else dropped.push(instr.shift()!)
  }

  const entries: InstructionsLoadedEntry[] = []
  for (const s of [...instr, ...rules]) entries.push({ path: s.label, kind: s.kind, tokens: s.tokens, when: 'start' })
  for (const s of skillSecs) entries.push({ path: s.label, kind: 'skill', tokens: s.tokens, when: 'start' })
  for (const s of dropped) entries.push({ path: s.label, kind: s.kind, tokens: s.tokens, when: 'start', skipped: OVER_CAP })
  entries.push(...ctx.entries)

  const sections = [...instr, ...rules, ...skillSecs]
  const state: InstructionsState = {
    mode,
    root,
    seen: [...ctx.seen],
    entries,
    ...(pending.length > 0 ? { pending_rules: pending } : {}),
    ...(sections.length > 0 ? { message: true as const } : {}),
  }
  return sections.length > 0 ? { state, message: sections.map(formatSection).join('\n\n') } : { state }
}

function formatSection(s: Section): string {
  const head = s.kind === 'skill' ? `[skill: ${s.name} (${s.label})]` : `[${s.kind === 'rule' ? 'rule' : 'instructions'}: ${s.label}]`
  return head + '\n' + s.text
}

const LAZY_TOOLS = new Set(['Read', 'Edit', 'Write', 'read_file', 'edit_file', 'write_file'])

// AC8 + AC19: the text to append to a built-in file tool's result (before redaction), '' when nothing applies.
// Changes state (once per conversation per file). Only for instructions: "auto".
export async function lazyInstructions(
  deps: Deps,
  state: InstructionsState | undefined,
  cwd: string,
  toolName: string,
  argsJson: string,
): Promise<string> {
  if (!state || state.mode !== 'auto' || !LAZY_TOOLS.has(toolName)) return ''
  let args: Record<string, unknown>
  try {
    args = JSON.parse(argsJson)
  } catch {
    return ''
  }
  const raw = typeof args?.file_path === 'string' ? args.file_path : typeof args?.path === 'string' ? args.path : undefined
  if (raw === undefined || raw === '') return ''
  const file = resolvePath(cwd, raw)
  const ctx: Ctx = { deps, root: state.root, rootReal: await realOf(deps, state.root), seen: new Set(state.seen), entries: [] }
  const secs: Section[] = []
  const lazyEntries: InstructionsLoadedEntry[] = []

  // AC8: AGENTS.md / CLAUDE.md in each folder from below cwd down to the file's folder.
  const base = resolvePath('/', cwd)
  const fileDir = dirOf(file)
  if (file !== base && isWithinRoot(file, base) && fileDir !== base) {
    const dirs: string[] = []
    for (let d = fileDir; d !== base && d !== '/'; d = dirOf(d)) dirs.unshift(d)
    for (const d of dirs) {
      for (const n of INSTRUCTION_NAMES) {
        const before = secs.length
        await collectInstruction(ctx, join(d, n), 0, 'lazy', secs)
        for (const s of secs.slice(before)) lazyEntries.push({ path: s.label, kind: 'instructions', tokens: s.tokens, when: 'lazy' })
      }
    }
  }

  // AC19: the path rules whose globs match the git-root-relative path of the file.
  const keep: NonNullable<InstructionsState['pending_rules']> = []
  const rel = isWithinRoot(file, state.root) && file !== state.root ? labelOf(ctx, file) : undefined
  for (const r of state.pending_rules ?? []) {
    if (rel === undefined || !matchesGlobs(rel, r.globs)) {
      keep.push(r)
      continue
    }
    const label = labelOf(ctx, r.path)
    const realPath = await realOf(deps, r.path)
    ctx.seen.add(realPath ?? r.path)
    // The rule file may have changed since the start: check AC4 again at read time.
    const why = await refusal(ctx, r.path, realPath, true)
    if (why) {
      ctx.entries.push({ path: label, kind: 'rule', tokens: 0, when: 'lazy', skipped: why })
      continue
    }
    const raw = await readText(deps, r.path)
    const parsed = raw === undefined ? undefined : parseRule(raw)
    if (!parsed || 'error' in parsed) {
      ctx.entries.push({ path: label, kind: 'rule', tokens: 0, when: 'lazy', skipped: parsed ? 'frontmatter cannot be parsed: ' + parsed.error : 'cannot be read' })
      continue
    }
    secs.push({ kind: 'rule', label, text: parsed.body, tokens: estimateTokens(parsed.body) })
    lazyEntries.push({ path: label, kind: 'rule', tokens: estimateTokens(parsed.body), when: 'lazy', matched_path: rel })
  }

  // AC7: lazy text counts toward the same cap; a section that would pass it is listed as skipped, not appended.
  let used = state.entries.reduce((n, e) => n + (e.skipped === undefined ? e.tokens : 0), 0)
  for (let i = 0; i < secs.length; i++) {
    if (used + secs[i]!.tokens <= INSTRUCTIONS_TOKEN_CAP) {
      used += secs[i]!.tokens
      continue
    }
    const { matched_path: _m, ...rest } = lazyEntries[i]!
    ctx.entries.push({ ...rest, skipped: OVER_CAP })
    secs.splice(i, 1)
    lazyEntries.splice(i, 1)
    i--
  }

  const changed = secs.length > 0 || ctx.entries.length > 0
  if (!changed) return ''
  state.seen = [...ctx.seen]
  state.entries.push(...lazyEntries, ...ctx.entries)
  if (keep.length > 0) state.pending_rules = keep
  else delete state.pending_rules
  if (secs.length === 0) return ''
  return '\n\n[repo rules that apply to this path]\n' + secs.map(formatSection).join('\n\n')
}
