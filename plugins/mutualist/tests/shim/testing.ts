// Minimal claude-code/testing shim for running core unit tests under Deno without Claude Code.
type TestFn = () => void | Promise<void>

export function test(name: string, fn: TestFn): void
export function test(name: string, _options: unknown, fn: TestFn): void
export function test(name: string, optionsOrFn: unknown, maybeFn?: TestFn): void {
  const fn = typeof optionsOrFn === 'function' ? (optionsOrFn as TestFn) : maybeFn!
  const deno = (globalThis as unknown as {
    Deno: {
      test: (def: {
        name: string
        fn: TestFn
        sanitizeOps: boolean
        sanitizeResources: boolean
        sanitizeExit: boolean
      }) => void
    }
  }).Deno
  deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false, sanitizeExit: false })
}

function fmt(v: unknown): string {
  if (v === undefined) return 'undefined'
  if (typeof v === 'function') return `[Function ${v.name || 'anonymous'}]`
  if (typeof v === 'bigint') return `${v}n`
  try {
    const s = JSON.stringify(v)
    if (s === undefined) return String(v)
    return s.length > 500 ? s.slice(0, 500) + '...' : s
  } catch {
    const s = String(v)
    return s.length > 500 ? s.slice(0, 500) + '...' : s
  }
}

function deepEqual(a: unknown, b: unknown, seen = new WeakMap<object, Set<object>>()): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false

  let seenA = seen.get(a)
  if (seenA?.has(b)) return true
  if (!seenA) {
    seenA = new Set()
    seen.set(a, seenA)
  }
  seenA.add(b)

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime())
  }
  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false
    const bEntries = [...b.entries()]
    const used = new Array<boolean>(bEntries.length).fill(false)
    for (const [ka, va] of a.entries()) {
      const idx = bEntries.findIndex(([kb, vb], i) => !used[i] && deepEqual(ka, kb, seen) && deepEqual(va, vb, seen))
      if (idx === -1) return false
      used[idx] = true
    }
    return true
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false
    const bItems = [...b.values()]
    const used = new Array<boolean>(bItems.length).fill(false)
    for (const va of a.values()) {
      const idx = bItems.findIndex((vb, i) => !used[i] && deepEqual(va, vb, seen))
      if (idx === -1) return false
      used[idx] = true
    }
    return true
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!(Array.isArray(a) && Array.isArray(b)) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i], seen)) return false
    }
    return true
  }
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!(ArrayBuffer.isView(a) && ArrayBuffer.isView(b))) return false
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false
    const va = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
    const vb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return false
    return true
  }

  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA).filter(k => recA[k] !== undefined)
  const keysB = Object.keys(recB).filter(k => recB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, k) || recB[k] === undefined) return false
    if (!deepEqual(recA[k], recB[k], seen)) return false
  }
  return true
}

function matchObject(received: unknown, expected: unknown): boolean {
  if (Object.is(received, expected)) return true
  if (received === null || expected === null || typeof received !== 'object' || typeof expected !== 'object') {
    return deepEqual(received, expected)
  }
  if (expected instanceof Date || expected instanceof RegExp || expected instanceof Map || expected instanceof Set) {
    return deepEqual(received, expected)
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(received) || received.length !== expected.length) return false
    for (let i = 0; i < expected.length; i++) {
      if (!matchObject(received[i], expected[i])) return false
    }
    return true
  }
  if (Array.isArray(received)) return false
  const rec = received as Record<string, unknown>
  const exp = expected as Record<string, unknown>
  for (const k of Object.keys(exp)) {
    if (!(k in rec)) return false
    if (!matchObject(rec[k], exp[k])) return false
  }
  return true
}

function containsItem(received: unknown, item: unknown): boolean {
  if (typeof received === 'string') {
    return typeof item === 'string' && received.includes(item)
  }
  if (received !== null && received !== undefined && typeof (received as Iterable<unknown>)[Symbol.iterator] === 'function') {
    for (const el of received as Iterable<unknown>) {
      if (Object.is(el, item)) return true
    }
  }
  return false
}

export function expect(received: unknown, customMessage?: string) {
  const fail = (matcher: string, expected: unknown, negate: boolean, detail?: string): never => {
    const prefix = customMessage ? `${customMessage}: ` : ''
    const op = negate ? `not.${matcher}` : matcher
    const extra = detail ? ` (${detail})` : ''
    throw new Error(`${prefix}expect(received).${op}(expected) failed${extra}\n  expected: ${fmt(expected)}\n  received: ${fmt(received)}`)
  }

  const check = (matcher: string, pass: boolean, expected: unknown, negate: boolean, detail?: string) => {
    if (negate ? pass : !pass) fail(matcher, expected, negate, detail)
  }

  const makeMatchers = (negate: boolean): Record<string, unknown> => {
    const handlers: Record<string, (...args: unknown[]) => void> = {
      toBe(expected: unknown) {
        check('toBe', Object.is(received, expected), expected, negate)
      },
      toEqual(expected: unknown) {
        check('toEqual', deepEqual(received, expected), expected, negate)
      },
      toMatchObject(expected: unknown) {
        check('toMatchObject', matchObject(received, expected), expected, negate)
      },
      toContain(item: unknown) {
        check('toContain', containsItem(received, item), item, negate)
      },
      toHaveLength(length: unknown) {
        const actual = received !== null && received !== undefined ? (received as { length?: unknown }).length : undefined
        check('toHaveLength', typeof actual === 'number' && actual === length, length, negate)
      },
      toBeUndefined() {
        check('toBeUndefined', received === undefined, undefined, negate)
      },
      toBeDefined() {
        check('toBeDefined', received !== undefined, 'defined', negate)
      },
      toBeNull() {
        check('toBeNull', received === null, null, negate)
      },
      toBeGreaterThan(bound: unknown) {
        const ok = (typeof received === 'number' || typeof received === 'bigint')
          && (typeof bound === 'number' || typeof bound === 'bigint')
          && received > bound
        check('toBeGreaterThan', ok, bound, negate)
      },
      toBeGreaterThanOrEqual(bound: unknown) {
        const ok = (typeof received === 'number' || typeof received === 'bigint')
          && (typeof bound === 'number' || typeof bound === 'bigint')
          && received >= bound
        check('toBeGreaterThanOrEqual', ok, bound, negate)
      },
      toBeLessThan(bound: unknown) {
        const ok = (typeof received === 'number' || typeof received === 'bigint')
          && (typeof bound === 'number' || typeof bound === 'bigint')
          && received < bound
        check('toBeLessThan', ok, bound, negate)
      },
      toBeLessThanOrEqual(bound: unknown) {
        const ok = (typeof received === 'number' || typeof received === 'bigint')
          && (typeof bound === 'number' || typeof bound === 'bigint')
          && received <= bound
        check('toBeLessThanOrEqual', ok, bound, negate)
      },
      toMatch(pattern: unknown) {
        const ok = typeof received === 'string' && (
          typeof pattern === 'string'
            ? received.includes(pattern)
            : pattern instanceof RegExp
              ? new RegExp(pattern.source, pattern.flags.replace('g', '')).test(received)
              : false
        )
        check('toMatch', ok, pattern, negate)
      },
      toThrow(expected?: unknown) {
        if (typeof received !== 'function') {
          throw new Error(`expect(received).toThrow: received is not a function (${fmt(received)})`)
        }
        let threw = false
        let thrown: unknown
        try {
          ;(received as () => unknown)()
        } catch (e) {
          threw = true
          thrown = e
        }
        if (expected === undefined) {
          check('toThrow', threw, 'any error', negate)
          return
        }
        if (!threw) {
          check('toThrow', false, expected, negate, 'did not throw')
          return
        }
        const msg = thrown instanceof Error ? thrown.message : String(thrown)
        let matched = false
        if (typeof expected === 'string') matched = msg.includes(expected)
        else if (expected instanceof RegExp) matched = new RegExp(expected.source, expected.flags.replace('g', '')).test(msg)
        else if (typeof expected === 'function') matched = thrown instanceof (expected as new (...a: unknown[]) => unknown)
        else if (expected && typeof expected === 'object' && 'message' in expected) {
          matched = msg === String((expected as { message: unknown }).message)
        }
        check('toThrow', matched, expected, negate, `threw ${fmt(msg)}`)
      },
    }

    return new Proxy(handlers, {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined
        if (!negate && prop === 'not') return makeMatchers(true)
        if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop]
        throw new Error(`shim: expect().${String(prop)} is not implemented; add it to tests/shim/testing.ts`)
      },
    })
  }

  return makeMatchers(false)
}
