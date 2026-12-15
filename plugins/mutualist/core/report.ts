// The Markdown report of one call (report_path input, 0.8.2): status, endpoint, model, steps, result, files_changed,
// verify, instructions_loaded and hooks_run when the result has them, and a unified diff per file changed by a built-in
// Edit or Write in this call. Written by the plugin itself after the result is built; redacted like the result.
import type { Deps, FileChange, ToolCall, VerifyResult } from './contract'
import { redact } from './endpoints'
import { resolvePath } from './tools'
import { outputTail } from './verify-loop'

// The diff section is cut at this many UTF-8 bytes (200 KiB).
export const REPORT_DIFF_CAP_BYTES = 200 * 1024
export const BASH_CHANGE_NOTE = 'no diff (changed by Bash)'
const DIFF_CONTEXT_LINES = 3

export interface ReportState {
  path: string // absolute
  before: Map<string, string | null> // absolute path -> content before the first Edit/Write of this call (null: missing)
}

const WRITE_TOOLS: Record<string, string> = { Edit: 'file_path', Write: 'file_path', edit_file: 'path', write_file: 'path' }

// Before a built-in Edit/Write (host or portable) runs: keep the file's content at its first touch in this call.
export async function captureBefore(report: ReportState, call: ToolCall, cwd: string, deps: Deps): Promise<void> {
  const key = WRITE_TOOLS[call.function?.name ?? '']
  if (key === undefined) return
  let p: unknown
  try { p = JSON.parse(call.function.arguments)?.[key] } catch { return }
  if (typeof p !== 'string' || p === '') return
  const abs = resolvePath(cwd, p)
  if (report.before.has(abs)) return
  let text: string | null
  try { text = await deps.readFile(abs) } catch { text = null }
  report.before.set(abs, text)
}

// Lines with their '\n' terminator (the last one may have none).
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

// A unified diff of one file: the common head and tail are trimmed, the rest is one hunk with 3 lines of context.
// '' when the two texts are equal.
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  if (before === after) return ''
  const a = splitLines(before ?? '')
  const b = splitLines(after ?? '')
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const start = Math.max(0, p - DIFF_CONTEXT_LINES)
  const oldEnd = a.length - s
  const newEnd = b.length - s
  const tail = Math.min(s, DIFF_CONTEXT_LINES)
  const oldCount = oldEnd + tail - start
  const newCount = newEnd + tail - start
  const out: string[] = [
    '--- ' + (before === null ? '/dev/null' : 'a' + path),
    '+++ ' + (after === null ? '/dev/null' : 'b' + path),
    `@@ -${oldCount === 0 ? start : start + 1},${oldCount} +${newCount === 0 ? start : start + 1},${newCount} @@`,
  ]
  const emit = (mark: string, line: string) => {
    out.push(mark + line.replace(/\n$/, ''))
    if (!line.endsWith('\n')) out.push('\\ No newline at end of file')
  }
  for (let i = start; i < p; i++) emit(' ', a[i]!)
  for (let i = p; i < oldEnd; i++) emit('-', a[i]!)
  for (let i = p; i < newEnd; i++) emit('+', b[i]!)
  for (let i = oldEnd; i < oldEnd + tail; i++) emit(' ', a[i]!)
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
  bashOnly: string[],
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
  if (r.instructions_loaded !== undefined) lines.push('## Instructions loaded', '', summarize(r.instructions_loaded), '')
  if (r.hooks_run !== undefined) lines.push('## Hooks run', '', summarize(r.hooks_run), '')

  lines.push('## Diffs', '')
  if (diffs.length === 0 && bashOnly.length === 0) lines.push('(none)')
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
  for (const p of bashOnly) lines.push('- ' + p + ': ' + BASH_CHANGE_NOTE)
  return lines.join('\n') + '\n'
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
  const bashOnly: string[] = []
  for (const f of (Array.isArray(r.files_changed) ? r.files_changed : []) as FileChange[]) {
    if (!report.before.has(f.path)) {
      bashOnly.push(f.path)
      continue
    }
    let after: string | null
    try { after = await deps.readFile(f.path) } catch { after = null }
    const d = unifiedDiff(f.path, report.before.get(f.path) ?? null, after)
    if (d !== '') diffs.push({ path: f.path, diff: d })
  }
  const text = redact(buildReport(r, diffs, bashOnly), keys)
  try {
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
