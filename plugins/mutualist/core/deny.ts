// deny_commands: a list of JavaScript regular expression sources tested against the full command text of the built-in
// Bash tool and of the portable shell tool. A guard against mistakes of the model, not a security boundary: a pattern
// list does not stop a determined bypass such as `bash -c`. No imports: core/endpoints.ts and core/tools.ts use it.

// The same encoding as snapshot_ignore: a comma-separated string, or an array of strings. Each entry is trimmed;
// empty entries are dropped. (A comma inside a pattern needs the array form of the endpoints file.)
export function isValidDenyCommands(v: unknown): v is string | string[] {
  return typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'))
}

export function parseDenyCommands(v: unknown): string[] {
  if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean)
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string').map(s => s.trim()).filter(Boolean)
  return []
}

// The first pattern that is not a valid regular expression, with the reason; undefined when all are valid.
export function invalidDenyPattern(patterns: readonly string[]): { pattern: string; reason: string } | undefined {
  for (const pattern of patterns) {
    try {
      new RegExp(pattern)
    } catch (e) {
      return { pattern, reason: e instanceof Error ? e.message : String(e) }
    }
  }
  return undefined
}

// The first pattern that matches the command text; undefined when none does. A pattern that does not compile never matches
// (the configuration check refuses it before a call starts).
export function matchDenyCommand(patterns: readonly string[], command: string): string | undefined {
  for (const pattern of patterns) {
    let re: RegExp
    try {
      re = new RegExp(pattern)
    } catch {
      continue
    }
    if (re.test(command)) return pattern
  }
  return undefined
}

export function denyCommandText(toolName: string, pattern: string): string {
  return `error: tool ${toolName} denied by deny_commands: ${pattern}`
}
