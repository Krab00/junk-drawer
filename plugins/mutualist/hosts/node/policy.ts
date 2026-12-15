import type { AgentInput, DoctorPermissionVerdict } from '../../core/contract'
import { isWithinRoot } from '../../core/tools'

export interface Policy {
  allowWrite: boolean
  writeRoot?: string
  allowShell: boolean
  allowRunners: boolean
  allowUnsandboxedShell?: boolean
  allowUnsandboxedRunners?: boolean
  configPath: string
}

export type PolicyDecision =
  | { allow: true; input: AgentInput }
  | { allow: false; key: 'allow_write' | 'write_root' | 'allow_shell'; message: string }

export async function checkPolicy(
  input: AgentInput,
  policy: Policy,
  realPath: (p: string) => Promise<string | undefined>,
): Promise<PolicyDecision> {
  const rawMode = (input as { mode?: unknown }).mode
  const next: AgentInput = rawMode === undefined ? { ...input, mode: 'read_only' } : { ...input }

  if (next.mode === 'write') {
    if (!policy.allowWrite) {
      return {
        allow: false,
        key: 'allow_write',
        message: `mutualist: mode write is off; set "allow_write": true in ${policy.configPath} to allow it`,
      }
    }
    if (!policy.writeRoot) {
      return {
        allow: false,
        key: 'write_root',
        message: `mutualist: mode write needs "write_root" (an absolute folder) in ${policy.configPath}`,
      }
    }
    if (next.write_root !== undefined) {
      if (typeof next.write_root !== 'string' || !next.write_root.startsWith('/')) {
        return {
          allow: false,
          key: 'write_root',
          message: `mutualist: write_root must be an absolute path inside "write_root" of ${policy.configPath}`,
        }
      }
      const [realPolicyRoot, realInputRoot] = await Promise.all([
        realPath(policy.writeRoot),
        realPath(next.write_root),
      ])
      if (!realPolicyRoot || !realInputRoot || !isWithinRoot(realInputRoot, realPolicyRoot)) {
        return {
          allow: false,
          key: 'write_root',
          message: `mutualist: write_root must be an absolute path inside "write_root" of ${policy.configPath}`,
        }
      }
      next.write_root = realInputRoot
    } else {
      next.write_root = policy.writeRoot
    }
  }

  if (next.verify !== undefined && !policy.allowShell) {
    return {
      allow: false,
      key: 'allow_shell',
      message: `mutualist: verify runs a shell command; set "allow_shell": true in ${policy.configPath} to allow it`,
    }
  }

  if (next.hooks === 'repo' && !policy.allowShell) {
    return {
      allow: false,
      key: 'allow_shell',
      message: `mutualist: hooks "repo" runs shell commands from the repository; set "allow_shell": true in ${policy.configPath} to allow it`,
    }
  }

  return { allow: true, input: next }
}

export function shellRefusal(policy: Policy): string | undefined {
  return policy.allowShell
    ? undefined
    : `mutualist: shell commands are off; set "allow_shell": true in ${policy.configPath} to allow them`
}

export function runnerRefusal(
  policy: Policy,
  runner: 'opencode' | 'pi',
): { allowed: true } | { allowed: false; reason: string } {
  return policy.allowRunners
    ? { allowed: true }
    : {
        allowed: false,
        reason: `mutualist: CLI runner ${runner} is off; set "allow_runners": true in ${policy.configPath} to allow it`,
      }
}

export function policyDenyJson(decision: Extract<PolicyDecision, { allow: false }>): string {
  return JSON.stringify({
    kind: 'permission_denied',
    retryable: false,
    message: decision.message,
    config_key: decision.key,
  })
}

export function permissionSample(policy: Policy): {
  Read: DoctorPermissionVerdict
  Edit: DoctorPermissionVerdict
  Bash: DoctorPermissionVerdict
} {
  return {
    Read: { decision: 'allow' },
    Edit: policy.allowWrite && policy.writeRoot
      ? { decision: 'allow' }
      : { decision: 'deny', reason: 'allow_write' },
    Bash: policy.allowShell
      ? { decision: 'allow' }
      : { decision: 'deny', reason: 'allow_shell' },
  }
}

export async function checkWriteRootOverlap(
  writeRoot: string,
  paths: readonly string[],
  realPath: (p: string) => Promise<string | undefined>,
): Promise<{ ok: true } | { error: string }> {
  const realRoot = (await realPath(writeRoot)) ?? writeRoot
  for (const p of paths) {
    if (!p) continue
    const realP = (await realPath(p)) ?? p
    if (
      isWithinRoot(realRoot, realP) ||
      isWithinRoot(realP, realRoot) ||
      isWithinRoot(writeRoot, p) ||
      isWithinRoot(p, writeRoot)
    ) {
      return {
        error: `mutualist: write_root ${writeRoot} may not contain or lie inside ${p}`,
      }
    }
  }
  return { ok: true }
}
