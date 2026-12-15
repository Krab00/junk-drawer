// The Markdown report of one call (report_path input, 0.8.2): status, endpoint, model, steps, result, files_changed,
// verify, instructions_loaded and hooks_run when the result has them, and a unified diff per file changed by a built-in
// Edit or Write in this call. Written by the plugin itself after the result is built; redacted like the result.
import type { Deps, FileChange, VerifyResult } from './contract'
import { redact } from './endpoints'
import { isWithinRoot } from './tools'
import { outputTail } from './verify-loop'

// The diff section is cut at this many UTF-8 bytes (200 KiB).
export const REPORT_DIFF_CAP_BYTES = 200 * 1024
export const BASH_CHANGE_NOTE = 'no diff (changed by Bash)'
const OUTSIDE_NOTE = 'no diff (the path leaves write_root now, not read)'
const DIFF_CONTEXT_LINES = 3

export interface ReportState {
  path: string // absolute
  cwd: string
  writeRoot: string // the report and every diffed file must still resolve inside it when the report is written
  realRoot?: string // write_root with every link resolved, taken once at the check before the call (a later swap of write_root itself must not move it)
  before: Map<string, string | null> // absolute path -> content before the first Edit/Write of this call (null: missing)
}

// Called by a built-in Edit/Write (host or portable) after its write_root check passed and before it writes: reads the
// file's content at its first touch in this call. The content is kept only when the returned commit runs, which the
// tool does after a successful write; a refused or failed call leaves nothing behind.
export async function captureBefore(report: ReportState, abs: string, deps: Deps): Promise<() => void> {
  if (report.before.has(abs)) return () => {}
  let text: string | null
  try { text = await deps.readFile(abs) } catch { text = null }
  return () => { if (!report.before.has(abs)) report.before.set(abs, text) }
}

// Lines with their '\n' terminator (the last one may have none).
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

// Above this many cells (middle lines of the old text times those of the new one) the middle is shown as one replaced block.
const LCS_MAX_CELLS = 4_000_000

// Edit script of two line lists: ' ' kept, '-' removed, '+' added. The common head and tail are trimmed first; the middle
// uses a longest common subsequence, so edits far apart do not drag the unchanged lines between them into the diff.
function diffOps(a: string[], b: string[]): { t: ' ' | '-' | '+'; line: string }[] {
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const am = a.slice(p, a.length - s)
  const bm = b.slice(p, b.length - s)
  const ops: { t: ' ' | '-' | '+'; line: string }[] = a.slice(0, p).map(line => ({ t: ' ', line }))
  if (am.length * bm.length > LCS_MAX_CELLS) {
    for (const line of am) ops.push({ t: '-', line })
    for (const line of bm) ops.push({ t: '+', line })
  } else {
    // lcs[i][j]: length of the common subsequence of am[i..] and bm[j..]
    const lcs = Array.from({ length: am.length + 1 }, () => new Uint32Array(bm.length + 1))
    for (let i = am.length - 1; i >= 0; i--) {
      for (let j = bm.length - 1; j >= 0; j--) {
        lcs[i]![j] = am[i] === bm[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < am.length || j < bm.length) {
      if (i < am.length && j < bm.length && am[i] === bm[j]) { ops.push({ t: ' ', line: am[i]! }); i++; j++ }
      else if (i < am.length && (j === bm.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) ops.push({ t: '-', line: am[i++]! })
      else ops.push({ t: '+', line: bm[j++]! })
    }
  }
  for (const line of a.slice(a.length - s)) ops.push({ t: ' ', line })
  return ops
}

// A unified diff of one file with 3 lines of context; changes closer than twice that share a hunk. '' when the two texts are equal.
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  if (before === after) return ''
  const ops = diffOps(splitLines(before ?? ''), splitLines(after ?? ''))
  const out: string[] = ['--- ' + (before === null ? '/dev/null' : 'a' + path), '+++ ' + (after === null ? '/dev/null' : 'b' + path)]
  const emit = (op: { t: string; line: string }) => {
    out.push(op.t + op.line.replace(/\n$/, ''))
    if (!op.line.endsWith('\n')) out.push('\\ No newline at end of file')
  }
  const changed = ops.flatMap((op, i) => (op.t === ' ' ? [] : [i]))
  // line numbers (0-based) in the old and the new text at each op index
  const oldAt: number[] = []
  const newAt: number[] = []
  let o = 0
  let n = 0
  for (const op of ops) {
    oldAt.push(o)
    newAt.push(n)
    if (op.t !== '+') o++
    if (op.t !== '-') n++
  }
  for (let k = 0; k < changed.length;) {
    let last = k
    while (last + 1 < changed.length && changed[last + 1]! - changed[last]! <= 2 * DIFF_CONTEXT_LINES) last++
    const from = Math.max(0, changed[k]! - DIFF_CONTEXT_LINES)
    const to = Math.min(ops.length, changed[last]! + 1 + DIFF_CONTEXT_LINES)
    const slice = ops.slice(from, to)
    const oldCount = slice.filter(x => x.t !== '+').length
    const newCount = slice.filter(x => x.t !== '-').length
    out.push(`@@ -${oldCount === 0 ? oldAt[from] : oldAt[from]! + 1},${oldCount} +${newCount === 0 ? newAt[from] : newAt[from]! + 1},${newCount} @@`)
    for (const op of slice) emit(op)
    k = last + 1
  }
  return out.join('\n') + '\n'
}

const utf8 = new TextEncoder()

// At most capBytes UTF-8 bytes of text, never cutting a character.
function cutBytes(text: string, capBytes: number): string {
  let bytes = 0
  let i = 0
  for (const ch of text) {
    const n = utf8.encode(ch).length
    if (bytes + n > capBytes) break
    bytes += n
    i += ch.length
  }
  return text.slice(0, i)
}

// A code fence longer than any backtick run in the text.
function fenced(text: string, lang = ''): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map(r => r.length))
  const f = '`'.repeat(longest + 1)
  return f + lang + '\n' + text + (text.endsWith('\n') ? '' : '\n') + f
}

// instructions_loaded is { entries, total_tokens }: one line per entry (path or source, kind, tokens, skipped), then the total.
function summarizeInstructions(value: unknown): string {
  const v = value as { entries?: unknown; total_tokens?: unknown } | null
  if (v === null || typeof v !== 'object' || !Array.isArray(v.entries)) return summarize(value)
  if (v.entries.length === 0) return '(none)'
  const lines = v.entries.map((e: { path?: unknown; source?: unknown; kind?: unknown; tokens?: unknown; skipped?: unknown }) => {
    const name = typeof e.path === 'string' ? e.path : typeof e.source === 'string' ? e.source : ''
    const skipped = typeof e.skipped === 'string' ? ', skipped: ' + e.skipped : ''
    return `- ${name} (${String(e.kind)}, ${String(e.tokens)} tokens${skipped})`
  })
  lines.push('', 'Total tokens: ' + String(v.total_tokens))
  return lines.join('\n')
}

function summarize(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return '(none)'
    return value.map(v => '- ' + (typeof v === 'string' ? v : JSON.stringify(v))).join('\n')
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

// The report text for a parsed result (before redaction). afterContent gives each touched file's content now.
export function buildReport(
  r: Record<string, unknown>,
  diffs: { path: string; diff: string }[],
  undiffed: { path: string; note: string }[],
): string {
  const lines: string[] = ['# mutualist report', '']
  const info = r.endpoint_info as { model?: string } | undefined
  lines.push('- status: ' + String(r.status))
  lines.push('- endpoint: ' + String(r.endpoint ?? ''))
  lines.push('- model: ' + String(r.model ?? info?.model ?? ''))
  lines.push('- steps: ' + String(r.steps ?? 0))
  if (typeof r.mutualist_id === 'string') lines.push('- mutualist_id: ' + r.mutualist_id)
  lines.push('', '## Result', '', typeof r.result === 'string' ? r.result : '', '')

  const fc = (Array.isArray(r.files_changed) ? r.files_changed : []) as FileChange[]
  lines.push('## Files changed', '')
  if (fc.length === 0) lines.push('(none)')
  for (const f of fc) lines.push('- ' + f.path + ' (' + f.change + ')')
  lines.push('')

  const v = r.verify as VerifyResult | undefined
  if (v) {
    lines.push('## Verify', '')
    lines.push('- command: ' + v.command)
    lines.push('- exit code: ' + String(v.exit_code))
    if (typeof r.verify_attempts === 'number') lines.push('- attempts: ' + r.verify_attempts)
    if (v.denied) lines.push('- denied: true')
    if (v.error) lines.push('- error: ' + v.error)
    lines.push('', 'Output tail:', '', fenced(outputTail(v.output)), '')
  }
  if (r.instructions_loaded !== undefined) lines.push('## Instructions loaded', '', summarizeInstructions(r.instructions_loaded), '')
  if (r.hooks_run !== undefined) lines.push('## Hooks run', '', summarize(r.hooks_run), '')

  lines.push('## Diffs', '')
  if (diffs.length === 0 && undiffed.length === 0) lines.push('(none)')
  let diffText = diffs.map(d => d.diff).join('')
  const total = utf8.encode(diffText).length
  let cut = false
  if (total > REPORT_DIFF_CAP_BYTES) {
    diffText = cutBytes(diffText, REPORT_DIFF_CAP_BYTES)
    cut = true
  }
  if (diffText !== '') lines.push(fenced(diffText, 'diff'))
  if (cut) {
    lines.push('', `[diff section cut at ${REPORT_DIFF_CAP_BYTES} bytes (200 KB) of ${total} bytes]`)
  }
  for (const u of undiffed) lines.push('- ' + u.path + ': ' + u.note)
  return lines.join('\n') + '\n'
}

// The containment check of the Edit/Write tools (lexical, then the real path), run again at the end of the call against the
// real write_root kept from the check before the call: a Bash command can have swapped a file, a folder or write_root itself
// for a link since then. Like those tools it is a check followed by an open: a swap between the two is not closed.
async function insideWriteRoot(abs: string, report: ReportState, deps: Deps): Promise<boolean> {
  if (!isWithinRoot(abs, report.writeRoot)) return false
  if (!deps.realPath) return true
  const real = await deps.realPath(abs)
  return real !== undefined && report.realRoot !== undefined && isWithinRoot(real, report.realRoot)
}

// After the call: write the report for done / verify_failed / incomplete (never needs_input) and add report_path and
// report_written to the result. A failed write gives report_written: false and a warning; the status stays.
export async function finishReport(resultJson: string, report: ReportState, deps: Deps, keys: string[]): Promise<string> {
  let r: Record<string, unknown>
  try { r = JSON.parse(resultJson) } catch { return resultJson }
  r.report_path = report.path
  if (r.status !== 'done' && r.status !== 'verify_failed' && r.status !== 'incomplete') {
    r.report_written = false
    return JSON.stringify(r)
  }
  const diffs: { path: string; diff: string }[] = []
  const undiffed: { path: string; note: string }[] = []
  for (const f of (Array.isArray(r.files_changed) ? r.files_changed : []) as FileChange[]) {
    if (!report.before.has(f.path)) {
      undiffed.push({ path: f.path, note: BASH_CHANGE_NOTE })
      continue
    }
    if (!await insideWriteRoot(f.path, report, deps)) {
      undiffed.push({ path: f.path, note: OUTSIDE_NOTE })
      continue
    }
    let after: string | null
    try { after = await deps.readFile(f.path) } catch { after = null }
    const d = unifiedDiff(f.path, report.before.get(f.path) ?? null, after)
    if (d !== '') diffs.push({ path: f.path, diff: d })
  }
  const text = redact(buildReport(r, diffs, undiffed), keys)
  try {
    if (!await insideWriteRoot(report.path, report, deps)) throw new Error('the path now leaves write_root (a link was added since the check before the call)')
    await deps.writeFile(report.path, text)
    r.report_written = true
  } catch (err) {
    r.report_written = false
    const warnings = Array.isArray(r.warnings) ? r.warnings as string[] : []
    warnings.push('report not written to ' + report.path + ': ' + String(err))
    r.warnings = warnings
  }
  return JSON.stringify(r)
}
