// The verify completion condition (0.8.2): the model is told the command, the plugin runs it after the final answer,
// and a failing run starts a repair round (a user-role message) while retries and steps remain.
import type { VerifyResult } from './contract'

export const DEFAULT_VERIFY_RETRIES = 2
export const MAX_VERIFY_RETRIES = 5
// The repair message carries at most this many last lines of the (already 8000-character capped) verify output.
export const VERIFY_TAIL_LINES = 80

// undefined when the value is a valid verify_retries input (absent counts as valid), else the error text.
export function verifyRetriesError(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_VERIFY_RETRIES) return undefined
  return `verify_retries must be an integer between 0 and ${MAX_VERIFY_RETRIES}`
}

// The first user message of a new conversation: the prompt, plus the verify command when verify is set.
export function withVerifyStart(prompt: string, verify: string | undefined): string {
  if (verify === undefined) return prompt
  return prompt + '\n\n' + 'Completion check: when you give your final answer, the plugin runs this exact shell command: ' +
    verify + '\nThe work is complete only when this command exits with code 0.'
}

// The last VERIFY_TAIL_LINES lines of a text.
export function outputTail(output: string): string {
  const lines = output.split('\n')
  return lines.length <= VERIFY_TAIL_LINES ? output : lines.slice(lines.length - VERIFY_TAIL_LINES).join('\n')
}

// done only on exit code 0; a refused run, a non-zero code and a run without an exit code are verify_failed.
export function verifyStatus(v: VerifyResult | undefined): 'done' | 'verify_failed' {
  return v === undefined || v.exit_code === 0 ? 'done' : 'verify_failed'
}

// A repair round starts only after a run that exited with a non-zero code, and only while retries remain
// (attempts = runs so far, this one included).
export function shouldRepair(v: VerifyResult, attempts: number, retries: number): boolean {
  return v.denied !== true && typeof v.exit_code === 'number' && v.exit_code !== 0 && attempts <= retries
}

export function repairMessage(v: VerifyResult): string {
  return 'The completion check failed: the command ' + v.command + ' exited with code ' + v.exit_code +
    '. Fix the problem, then give your final answer again; the work is complete only when the command exits with code 0.' +
    '\nLast ' + VERIFY_TAIL_LINES + ' lines of its output:\n' + outputTail(v.output)
}
