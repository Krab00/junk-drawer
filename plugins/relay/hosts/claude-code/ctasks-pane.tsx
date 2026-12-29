import type { ElementTable, EngineInterface, On, RenderInput } from 'claude-code'
import {
  CTASKS_PANE_ID,
  formatDurationMs,
  formatElapsed,
  formatTokens,
  humanizeStepLabel,
  isActiveStatus,
  redact,
  safeInvalidateUi,
  shortenModel,
  stripControl,
  truncateText,
  type FilterMode,
  type RelayRuntime,
  type TrackedJob,
} from './types'
import { cancelTrackedJob, reconcileActiveJobs } from './runtime'

export type Els = Pick<ElementTable<'terminal'>, 'Box' | 'Text' | 'Button'>

const P = {
  accent: 'claude',
  secondary: 'inactive',
  dim: 'subtle',
  ok: 'success',
  warn: 'warning',
  err: 'error',
  bg: 'userMessageBackground',
} as const

const EDGE = 2
const FILTER_ORDER: readonly FilterMode[] = ['all', 'active', 'done']

const clean = (text: string, secrets: Iterable<string>): string =>
  stripControl(redact(text, secrets))

const fit = (text: string, width: number): string => {
  const safe = stripControl(text)
  if (width <= 0) return ''
  const chars = [...safe]
  return chars.length > width ? `${chars.slice(0, width - 1).join('')}…` : chars.join('')
}

function statusGlyph(status: string): [glyph: string, color: string] {
  switch (status) {
    case 'running': return ['●', P.ok]
    case 'waiting_for_boss': return ['❓', P.warn]
    case 'queued': return ['⏳', P.warn]
    case 'done': return ['✓', P.ok]
    case 'failed': return ['✗', P.err]
    case 'cancelled': return ['✗', P.secondary]
    default: return ['●', P.secondary]
  }
}

export function sortAndFilterJobs(jobs: Iterable<TrackedJob>, filter: FilterMode): TrackedJob[] {
  const all = [...jobs].sort((a, b) => {
    const aActive = isActiveStatus(a.status) ? 0 : 1
    const bActive = isActiveStatus(b.status) ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    return b.updatedAt - a.updatedAt
  })
  if (filter === 'active') return all.filter(j => isActiveStatus(j.status))
  if (filter === 'done') return all.filter(j => !isActiveStatus(j.status))
  return all
}

export function stopPaneTimer(rt: RelayRuntime): void {
  if (rt.pane.timer) {
    try {
      rt.pane.timer.cancel()
    } catch { /* ignore */ }
    rt.pane.timer = null
  }
}

export function markPaneClosed(rt: RelayRuntime): void {
  rt.pane.open = false
  stopPaneTimer(rt)
}

function startPaneTimer(rt: RelayRuntime, $: EngineInterface): void {
  stopPaneTimer(rt)
  rt.pane.now = Date.now()
  try {
    rt.pane.timer = $.clock.every(1000, () => {
      void (async () => {
        if (!rt.pane.open) {
          stopPaneTimer(rt)
          return
        }
        const panes = await $.ui.panes().catch(() => undefined)
        if (!rt.pane.open) {
          stopPaneTimer(rt)
          return
        }
        if (panes && !panes.some(p => p.id === CTASKS_PANE_ID)) {
          markPaneClosed(rt)
          return
        }
        const now = await $.clock.now().catch(() => Date.now())
        if (!rt.pane.open) {
          stopPaneTimer(rt)
          return
        }
        rt.pane.now = now
        safeInvalidateUi($)
      })()
    })
  } catch {
    rt.pane.timer = null
  }
}

function openCtasksPaneSync(rt: RelayRuntime, $: EngineInterface): Promise<unknown> {
  // Call $.ui.open BEFORE any await so Claude Code counts it as user-initiated at any terminal width.
  const opened = $.ui.open({ id: CTASKS_PANE_ID, title: 'ctasks', focus: true })
  rt.pane.open = true
  rt.pane.now = Date.now()
  startPaneTimer(rt, $)
  void reconcileActiveJobs(rt, $).catch(() => undefined)
  return opened
}

function closeCtasksPaneSync(rt: RelayRuntime, $: EngineInterface): Promise<unknown> {
  // Engine does not invoke our own ui.close hook when we call $.ui.close.
  markPaneClosed(rt)
  return $.ui.close({ id: CTASKS_PANE_ID })
}

export async function initCtasksCommand(rt: RelayRuntime, $: EngineInterface): Promise<void> {
  try {
    await $.command.register({
      name: 'ctasks',
      description: 'Open custom relay agents panel (Ctrl+X T)',
      immediate: true,
      isTerminalOnly: true,
    } as never)
  } catch {
    // Headless / -p / non-terminal sessions degrade gracefully.
  }
  try {
    const panes = await $.ui.panes().catch(() => [])
    if (panes.some(p => p.id === CTASKS_PANE_ID)) {
      rt.pane.open = true
      startPaneTimer(rt, $)
    }
  } catch { /* ignore */ }
}

const Rule = ({ els }: { els: Els }) => (
  <els.Box height={1} overflow="hidden">
    <els.Text color={P.dim}>{'─'.repeat(300)}</els.Text>
  </els.Box>
)

const HiddenHotkey = ({
  els,
  k,
  hotkey,
  onPress,
}: {
  els: Els
  k: string
  hotkey: string
  onPress: () => void
}) => (
  <els.Box position="absolute" width={0} height={1} overflow="hidden">
    <els.Button key={k} plain hotkey={hotkey} label="" onPress={onPress} />
  </els.Box>
)

function FilterPill({ els, active }: { els: Els; active: FilterMode }) {
  const { Box, Text } = els
  return (
    <Box flexDirection="row">
      <Text color={P.dim}>[</Text>
      {FILTER_ORDER.map((mode, idx) => {
        const label = mode === 'all' ? 'All' : mode === 'active' ? 'Active' : 'Done'
        const isCurrent = mode === active
        return (
          <Box key={`filter-${mode}`} flexDirection="row">
            {idx > 0 ? <Text color={P.dim}> | </Text> : null}
            <Text color={isCurrent ? P.accent : P.secondary} bold={isCurrent || undefined} inverse={isCurrent || undefined}>
              {isCurrent ? ` ${label} ` : label}
            </Text>
          </Box>
        )
      })}
      <Text color={P.dim}>]</Text>
    </Box>
  )
}

function WorkerRow({
  els,
  job,
  isSelected,
  cols,
  now,
  secrets,
  onPress,
}: {
  els: Els
  job: TrackedJob
  isSelected: boolean
  cols: number
  now: number
  secrets: Iterable<string>
  onPress: () => void
}) {
  const { Box, Text, Button } = els
  const [glyph, glyphColor] = statusGlyph(job.status)
  const modelBadge = `[${shortenModel(clean(job.model || '', secrets), 18)}]`
  const elapsed = formatElapsed(job.startedAt, job.completedAt ?? now)
  const tok = formatTokens(job.usage)
  const stepText = clean(
    humanizeStepLabel(job.activeStepLabel, job.activeTool, job.activeStep, job.status),
    secrets,
  )
  const labelText = clean(job.label || job.jobId, secrets)

  const rightMeta = [elapsed, tok].filter(Boolean).join(' · ')
  const pointer = isSelected ? '▸ ' : '  '

  // Allocate columns strictly within `cols` so narrow terminals never wrap or blank.
  let room = cols
  const take = (s: string) => {
    const part = fit(s, room)
    room = Math.max(0, room - [...part].length)
    return part
  }

  const lead = take(`${pointer}${glyph} `)
  const reservedRight = rightMeta.length + 2
  const maxBody = Math.max(8, room - reservedRight)
  const labelLimit = Math.max(8, Math.min(34, Math.floor(maxBody * 0.42)))
  const labelPart = take(fit(labelText, labelLimit))
  const modelPart = room > reservedRight + 4 ? take(` ${modelBadge}`) : ''
  const stepRoom = Math.max(0, room - reservedRight - 3)
  const stepPart = stepRoom >= 4 ? take(` · ${fit(stepText, stepRoom)}`) : ''
  const metaPart = room > 2 ? take(` · ${rightMeta}`) : ''

  return (
    <Box key={`row-${job.jobId}`} height={1} overflow="hidden" backgroundColor={isSelected ? P.bg : undefined}>
      <Button key={`job:${job.jobId}`} plain label={fit(labelText, 40)} onPress={onPress}>
        <Text>
          <Text color={glyphColor}>{lead}</Text>
          <Text bold={isSelected || undefined}>{labelPart}</Text>
          {modelPart ? <Text color={P.accent}>{modelPart}</Text> : null}
          {stepPart ? <Text color={P.secondary}>{stepPart}</Text> : null}
          {metaPart ? <Text color={P.dim}>{metaPart}</Text> : null}
        </Text>
      </Button>
    </Box>
  )
}

function DetailPanel({
  els,
  job,
  expanded,
  cols,
  now,
  secrets,
}: {
  els: Els
  job: TrackedJob
  expanded: boolean
  cols: number
  now: number
  secrets: Iterable<string>
}) {
  const { Box, Text } = els
  const [glyph, glyphColor] = statusGlyph(job.status)
  const elapsed = formatElapsed(job.startedAt, job.completedAt ?? now)
  const tokMain = formatTokens(job.usage)
  const tokBreakdown = job.usage
    ? ` (in ${job.usage.input_tokens} / out ${job.usage.output_tokens}${job.usage.cached_tokens ? ` / cached ${job.usage.cached_tokens}` : ''})`
    : ''
  const modelStr = clean(job.model || 'default', secrets)
  const sandboxStr = clean(job.readOnly && job.sandbox !== 'read-only' ? `${job.sandbox} (read-only)` : job.sandbox, secrets)
  const cwdStr = clean(job.cwd || '/', secrets)

  const recentTools = job.toolCalls.slice(expanded ? -12 : -4)
  const rawBody = job.error
    ? redact(job.error, secrets)
    : job.outputText
      ? redact(job.outputText, secrets)
      : ''
  const bodyLines = rawBody
    ? rawBody.split(/\r?\n/).map(l => stripControl(l).trimEnd()).filter(Boolean)
    : []
  const maxBodyLines = expanded ? 16 : 3
  const shownLines = bodyLines.slice(0, maxBodyLines)
  const hasMoreLines = bodyLines.length > maxBodyLines

  return (
    <Box key="detail" flexDirection="column" marginTop={1}>
      <Rule els={els} />
      <Box height={1} overflow="hidden">
        <Text>
          <Text color={glyphColor} bold>{`${glyph} `}</Text>
          <Text bold>{fit(clean(job.jobId, secrets), 24)}</Text>
          <Text color={P.secondary}>{fit(` · ${job.status} · ${modelStr} · ${sandboxStr} · ${elapsed}`, Math.max(0, cols - 26))}</Text>
        </Text>
      </Box>
      <Box height={1} overflow="hidden">
        <Text color={P.dim}>
          {fit(`cwd: ${cwdStr}${tokMain ? ` · ${tokMain}${tokBreakdown}` : ''}`, cols)}
        </Text>
      </Box>

      {job.status === 'waiting_for_boss' && job.pendingQuestion ? (
        <Box key="ask-boss-box" flexDirection="column" marginTop={1} backgroundColor={P.bg}>
          <Box height={1} overflow="hidden">
            <Text color={P.warn} bold>{fit(`❓ ask_boss: ${clean(job.pendingQuestion, secrets)}`, cols)}</Text>
          </Box>
          <Box height={1} overflow="hidden">
            <Text color={P.secondary}>{fit(`   Reply via WorkerSend(job_id="${clean(job.jobId, secrets)}", message="...")`, cols)}</Text>
          </Box>
        </Box>
      ) : null}

      {recentTools.length > 0 ? (
        <Box key="tools-list" flexDirection="column" marginTop={1}>
          <Box height={1} overflow="hidden">
            <Text color={P.secondary} bold>{fit(`Recent tool calls (${job.toolCalls.length})`, cols)}</Text>
          </Box>
          {recentTools.map((tc, idx) => {
            const toolText = truncateText(clean(tc.tool, secrets), Math.max(12, cols - 28))
            const exitPart = tc.exit_code !== undefined ? ` exit=${tc.exit_code}` : ''
            const durPart = formatDurationMs(tc.duration_ms)
            const durSuffix = durPart ? ` (${durPart})` : ''
            const statusColor = tc.status === 'failed' || (tc.exit_code !== undefined && tc.exit_code !== 0)
              ? P.err
              : tc.status === 'completed'
                ? P.ok
                : P.warn
            return (
              <Box key={`tc-${tc.id ?? idx}`} height={1} overflow="hidden">
                <Text>
                  <Text color={statusColor}>{`  ${tc.status === 'completed' ? '✓' : tc.status === 'failed' ? '✗' : '●'} `}</Text>
                  <Text>{fit(`${toolText}${exitPart}${durSuffix}`, Math.max(0, cols - 4))}</Text>
                </Text>
              </Box>
            )
          })}
        </Box>
      ) : null}

      {rawBody ? (
        <Box key="output-preview" flexDirection="column" marginTop={1}>
          <Box height={1} overflow="hidden">
            <Text color={job.error ? P.err : P.secondary} bold>
              {fit(job.error ? 'Error' : `Output${expanded ? ' (expanded)' : ''}`, cols)}
            </Text>
          </Box>
          {shownLines.map((line, idx) => (
            <Box key={`out-${idx}`} height={1} overflow="hidden">
              <Text color={job.error ? P.err : undefined}>{fit(`  ${line}`, cols)}</Text>
            </Box>
          ))}
          {hasMoreLines ? (
            <Box height={1} overflow="hidden">
              <Text color={P.dim}>{fit(`  … ${bodyLines.length - maxBodyLines} more line(s) (press Enter to expand)`, cols)}</Text>
            </Box>
          ) : null}
        </Box>
      ) : null}
    </Box>
  )
}

export function renderCtasksView(
  els: Els,
  props: RenderInput<'Pane'>['props'],
  rt: RelayRuntime,
  handlers: {
    close(): void
    refresh(): void
    cycleFilter(): void
    cancelSelected(): void
    selectAndToggle(jobId: string): void
    moveSelection(delta: number): void
  },
) {
  const { Box, Text, Button } = els
  const cols = Math.max(24, (props.bodyColumns ?? 80) - EDGE)
  const secrets = rt.options.knownSecrets
  const now = rt.pane.now || Date.now()

  const allJobs = [...rt.trackedJobs.values()]
  const activeCount = allJobs.filter(j => isActiveStatus(j.status)).length
  const waitingCount = allJobs.filter(j => j.status === 'waiting_for_boss').length
  const doneCount = allJobs.filter(j => !isActiveStatus(j.status)).length

  const visible = sortAndFilterJobs(allJobs, rt.pane.filter)
  const selected = visible.find(j => j.jobId === rt.pane.selectedJobId) ?? visible[0] ?? null
  if (selected && rt.pane.selectedJobId !== selected.jobId) {
    rt.pane.selectedJobId = selected.jobId
  }

  const countsLine = `${activeCount} active · ${waitingCount} waiting · ${doneCount} done`
  const canCancel = Boolean(selected && isActiveStatus(selected.status))

  return (
    <Box flexDirection="column" paddingRight={EDGE}>
      <HiddenHotkey els={els} k="hotkey-cancel" hotkey="x" onPress={handlers.cancelSelected} />
      <HiddenHotkey els={els} k="hotkey-filter" hotkey="f" onPress={handlers.cycleFilter} />
      <HiddenHotkey els={els} k="hotkey-refresh" hotkey="r" onPress={handlers.refresh} />
      <HiddenHotkey els={els} k="hotkey-down" hotkey="j" onPress={() => handlers.moveSelection(1)} />
      <HiddenHotkey els={els} k="hotkey-up" hotkey="k" onPress={() => handlers.moveSelection(-1)} />

      <Box key="header" flexDirection="row" columnGap={2} flexWrap="wrap">
        <Text bold color={P.accent}>Relay Agents (/ctasks · Ctrl+X T)</Text>
        <Text color={P.secondary}>{countsLine}</Text>
        <Box flexGrow={1} />
        <FilterPill els={els} active={rt.pane.filter} />
        <Button key="close" plain hotkey="q" label="×" dimColor onPress={handlers.close} />
      </Box>
      <Rule els={els} />

      <Box key="list" flexDirection="column" marginTop={1}>
        {visible.length === 0 ? (
          <Box height={1} overflow="hidden">
            <Text color={P.secondary}>
              {fit(
                allJobs.length === 0
                  ? '  No relay workers yet. Launch one with WorkerStart.'
                  : `  No ${rt.pane.filter} relay workers. Press f to change filter.`,
                cols,
              )}
            </Text>
          </Box>
        ) : (
          visible.map(job => (
            <WorkerRow
              key={job.jobId}
              els={els}
              job={job}
              isSelected={selected?.jobId === job.jobId}
              cols={cols}
              now={now}
              secrets={secrets}
              onPress={() => handlers.selectAndToggle(job.jobId)}
            />
          ))
        )}
      </Box>

      {selected ? (
        <DetailPanel
          els={els}
          job={selected}
          expanded={rt.pane.expanded}
          cols={cols}
          now={now}
          secrets={secrets}
        />
      ) : null}

      <Box key="footer" flexDirection="column" marginTop={1}>
        <Rule els={els} />
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          <Text bold color={P.secondary}>keys</Text>
          <Box flexDirection="row"><Text color={P.accent}>↑↓</Text><Text color={P.secondary}> select</Text></Box>
          <Box flexDirection="row"><Text color={P.accent}>enter</Text><Text color={P.secondary}>{rt.pane.expanded ? ' collapse' : ' expand'}</Text></Box>
          {canCancel ? <Box flexDirection="row"><Text color={P.err}>x</Text><Text color={P.secondary}> cancel</Text></Box> : null}
          <Box flexDirection="row"><Text color={P.accent}>f</Text><Text color={P.secondary}> filter</Text></Box>
          <Box flexDirection="row"><Text color={P.accent}>r</Text><Text color={P.secondary}> refresh</Text></Box>
          <Box flexDirection="row"><Text color={P.accent}>q</Text><Text color={P.secondary}> close</Text></Box>
        </Box>
      </Box>
    </Box>
  )
}

export function registerCtasksPane(on: On, rt: RelayRuntime): void {
  // /ctasks slash command: open immediately BEFORE any await (counts as user-initiated at any width).
  on('command.run', { command: 'ctasks' }, async $ => {
    const opened = openCtasksPaneSync(rt, $)
    try {
      await opened
    } catch {
      markPaneClosed(rt)
    }
    return { text: '' }
  })

  // Global shortcut Ctrl+X T: toggle /ctasks pane open/closed without blocking the 50ms ui.key budget.
  on('ui.key', { component: 'Prompt', key: 'ctrl+x t' }, async $ => {
    if (rt.pane.open) {
      const closing = closeCtasksPaneSync(rt, $)
      await closing.catch(() => undefined)
      return {}
    }
    const opened = openCtasksPaneSync(rt, $)
    await opened.catch(() => {
      markPaneClosed(rt)
    })
    return {}
  })

  on('ui.focus', { requestId: 'relay-ctasks' }, ($, e, next) => {
    if (typeof e.element === 'string' && e.element.startsWith('job:')) {
      const id = e.element.slice('job:'.length)
      if (id && rt.pane.selectedJobId !== id) {
        rt.pane.selectedJobId = id
        rt.pane.expanded = false
        safeInvalidateUi($)
      }
    }
    return next(e)
  })

  on('ui.close', { id: 'relay-ctasks' }, async (_$, e, next) => {
    markPaneClosed(rt)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: 'relay-ctasks' }, ($, e: RenderInput<'Pane'>, next) => {
    if (e.surface === 'mobile') return next(e)
    try {
      const els = $.ui.resolve(e) as Els
      return renderCtasksView(els, e.props, rt, {
        close: () => {
          void closeCtasksPaneSync(rt, $).catch(() => undefined)
        },
        refresh: () => {
          void reconcileActiveJobs(rt, $).catch(() => undefined)
        },
        cycleFilter: () => {
          const idx = FILTER_ORDER.indexOf(rt.pane.filter)
          rt.pane.filter = FILTER_ORDER[(idx + 1) % FILTER_ORDER.length]!
          rt.pane.expanded = false
          safeInvalidateUi($)
        },
        cancelSelected: () => {
          const visible = sortAndFilterJobs(rt.trackedJobs.values(), rt.pane.filter)
          const sel = visible.find(j => j.jobId === rt.pane.selectedJobId) ?? visible[0]
          if (!sel || !isActiveStatus(sel.status)) return
          void cancelTrackedJob(rt, $, sel.jobId, 'ctasks').catch(() => undefined)
        },
        selectAndToggle: (jobId: string) => {
          if (rt.pane.selectedJobId === jobId) {
            rt.pane.expanded = !rt.pane.expanded
          } else {
            rt.pane.selectedJobId = jobId
            rt.pane.expanded = true
          }
          safeInvalidateUi($)
        },
        moveSelection: (delta: number) => {
          const visible = sortAndFilterJobs(rt.trackedJobs.values(), rt.pane.filter)
          if (visible.length === 0) return
          const curIdx = Math.max(0, visible.findIndex(j => j.jobId === rt.pane.selectedJobId))
          const nextIdx = Math.max(0, Math.min(visible.length - 1, curIdx + delta))
          const target = visible[nextIdx]
          if (!target) return
          rt.pane.selectedJobId = target.jobId
          rt.pane.expanded = false
          void $.ui.focus({ requestId: CTASKS_PANE_ID, key: `job:${target.jobId}` }).catch(() => undefined)
          safeInvalidateUi($)
        },
      })
    } catch (err) {
      markPaneClosed(rt)
      throw err
    }
  })
}
