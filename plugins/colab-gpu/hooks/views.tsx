// Pure list-driven TSX views for the colab-gpu Claude Code pane ($-free).
// Every row uses flexDirection="row", explicit unique hotkeys, click support, and Tab/focus highlighting.
// Note: Claude Code compiles TSX with classic jsxFactory `h` and jsxFragmentFactory `Fragment`;
// never name a local variable/parameter `h` or `Fragment` inside functions containing JSX.
import type { ElementTable, RenderInput } from 'claude-code'
import { GPU_SPECS, SPINNER, TABS, fit, formatActiveBudget, formatAge, formatDeployBudgetSummary, formatRelayStatusLine, isLargeCheckpointRecipe, pad, progressBar, recipeAutoGpus, type AuthActionId, type GpuId, type PaneState, type Tab } from './state'

export type Els = Pick<ElementTable<'terminal'>, 'Box' | 'Text' | 'Button' | 'Input'>

export type PaneActs = {
  close(): void
  setTab(tab: Tab): void
  refresh(): void
  refreshServer(): void
  toggleDeployFocus(): void
  pickRecipe(name: string, idx: number): void
  pickGpu(gpu: GpuId, idx: number): void
  setModel(model: string): void
  setPort(port: string): void
  setMaxRuntimeMin(val: string): void
  setMaxCu(val: string): void
  toggleEditFields(): void
  toggleHighMem(): void
  toggleDriveCache(): void
  toggleWaitGpu(): void
  deploy(): void
  cancelDeploy(): void
  selectActive(idx: number): void
  selectServer(idx: number): void
  toggleActiveFocus(): void
  stopOne(session: string): void
  stopRemote(endpoint: string): void
  stopAll(): void
  toggleReveal(): void
  toggleLogs(): void
  syncRelay(): void
  moveSel(delta: number): void
  toggleHistoryFocus(): void
  replayHistory(idx: number): void
  savePresetFromSelected(): void
  runPreset(idx: number): void
  removeSelectedPreset(): void
  runAuthAction(action: AuthActionId, idx?: number): void
  setOauthCode(code: string): void
  submitOauthCode(code: string): void
  cancelOauth(): void
}

const EDGE = 2
const RECIPE_KEYS = ['a', 'b', 'c', 'e', 'f', 'g', 'i', 'l', 'n', 'p'] as const
const GPU_KEYS = ['0', '5', '6', '7', '8', '9'] as const
const P = {
  accent: 'claude',
  secondary: 'inactive',
  dim: 'subtle',
  ok: 'success',
  warn: 'warning',
  bad: 'error',
  bg: 'userMessageBackground',
} as const

export function colabView(els: Els, props: RenderInput<'Pane'>['props'], S: PaneState, act: PaneActs) {
  const { Box, Text, Button, Input } = els
  const cols = Math.max(40, props.bodyColumns - EDGE)

  const rule = (key: string) => (
    <Box key={key} height={1} overflow="hidden">
      <Text color={P.dim}>{'─'.repeat(300)}</Text>
    </Box>
  )

  const hidden = (key: string, hotkey: string, onPress: () => void) => (
    <Box key={`${key}-box`} position="absolute" width={0} height={1} overflow="hidden">
      <Button key={key} plain hotkey={hotkey} label="" onPress={onPress} />
    </Box>
  )

  const tabBar = (
    <Box key="tabs" flexDirection="row" columnGap={2}>
      {TABS.map((t, i) => {
        const active = S.tab === t
        const label = `${i + 1}:${t}`
        return active ? (
          <Box key={`tab-${t}`} flexShrink={0}>
            <Text inverse bold>{` ${label} `}</Text>
          </Box>
        ) : (
          <Button key={`tab-${t}`} plain dimColor hotkey={String(i + 1)} label={label} onPress={() => act.setTab(t)} />
        )
      })}
    </Box>
  )

  const spin = SPINNER[S.spinTick % SPINNER.length]!
  const elapsedSec = S.deployStartedAt > 0 ? Math.max(0, Math.floor((Date.now() - S.deployStartedAt) / 1000)) : 0
  const hasStarting = S.active.some(a => !a.http_ready)

  const header = (
    <Box flexDirection="row">
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate-end">
          <Text bold color={P.accent}>colab-gpu</Text>
          <Text color={P.secondary}>{` · ${S.active.length} active`}</Text>
          {S.deploying || S.busy ? <Text color={P.warn}>{` · ${spin} ${S.deploying ? `deploying (${elapsedSec}s)` : 'working…'}`}</Text> : null}
          {!S.deploying && !S.busy && hasStarting ? <Text color={P.warn}>{` · ${spin} loading model…`}</Text> : null}
        </Text>
      </Box>
      <Box flexShrink={0} flexDirection="row" columnGap={2} marginLeft={2}>
        <Button key="cg-refresh" plain hotkey="r" label="[r] refresh" onPress={act.refresh} />
        <Button key="cg-close" plain hotkey="q" label="[q] ×" dimColor onPress={act.close} />
      </Box>
    </Box>
  )

  const ss = S.serverState
  let serverBarLine: string
  let serverBarColor: typeof P.secondary | typeof P.warn | typeof P.bad | typeof P.ok = P.secondary
  if (ss) {
    if (ss.auth_required) {
      serverBarLine = 'Colab: not logged in — open [4:auth] and press [l] to login'
      serverBarColor = P.warn
    } else if (ss.usage.balance_cu !== null) {
      const balStr = `${ss.usage.balance_cu.toFixed(2)} CU`
      const rateStr = ss.usage.rate_cu_hr !== null ? `${ss.usage.rate_cu_hr.toFixed(2)}/hr` : '?/hr'
      const assignedNum = ss.usage.assignments_count ?? ss.count
      const ageStr = formatAge(ss.age_s)
      const suffix = S.serverRefreshing
        ? ' · refreshing…'
        : ss.stale
          ? ` · stale${ageStr ? ` (${ageStr})` : ''}`
          : ageStr
            ? ` (${ageStr})`
            : ''
      serverBarLine = `Colab: ${balStr} · ${rateStr} · ${assignedNum} assigned${suffix}`
      serverBarColor = ss.billing_warning ? P.bad : (ss.usage.rate_cu_hr ?? 0) > 0 ? P.warn : P.secondary
    } else if (ss.error) {
      serverBarLine = `Colab: ${ss.error}${S.serverRefreshing ? ' · refreshing…' : ''}`
      serverBarColor = P.warn
    } else {
      const ageStr = formatAge(ss.age_s)
      serverBarLine = `Colab: ${ss.count} server session(s)${ageStr ? ` (${ageStr})` : ''}${S.serverRefreshing ? ' · refreshing…' : ''}`
    }
  } else if (S.serverRefreshing) {
    serverBarLine = `Colab: ${spin} checking server status…`
    serverBarColor = P.secondary
  } else {
    serverBarLine = 'Colab: server status pending (press [r] to refresh)'
    serverBarColor = P.secondary
  }

  const serverStatusBar = (
    <Box key="cg-server-bar" flexDirection="row" height={1} overflow="hidden">
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text color={serverBarColor} wrap="truncate-end">{serverBarLine}</Text>
      </Box>
    </Box>
  )

  const billingBanner = ss?.billing_warning ? (
    <Box key="cg-billing-warn" flexDirection="column" borderStyle="single" borderColor={P.bad} paddingX={1} marginTop={1}>
      <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
        <Box flexGrow={1} flexShrink={1}>
          <Text bold color={P.bad} wrap="wrap">
            {`⚠ ${ss.billing_warning_text || 'Unmanaged Colab VM active on server'}`}
          </Text>
        </Box>
        {S.tab !== 'active' ? (
          <Box flexShrink={0}>
            <Button key="cg-warn-active" plain label="[2:active]" onPress={() => act.setTab('active')} />
          </Box>
        ) : null}
      </Box>
    </Box>
  ) : null

  const inDeploy = Boolean(S.deploying || S.progress)
  const progressBanner = inDeploy ? (
    <Box key="cg-progress" flexDirection="column" borderStyle="single" borderColor={P.warn} paddingX={1} marginTop={1}>
      <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
        <Box flexGrow={1} flexShrink={1}>
          <Text bold color={P.warn} wrap="wrap">
            {S.progress
              ? `${spin} [${S.progress.step}/${S.progress.total}] ${progressBar(S.progress.step, S.progress.total)}  ${S.progress.stage}${elapsedSec ? ` (${elapsedSec}s)` : ''}`
              : `${spin} ${progressBar(1, 4)}  Provisioning ${S.draft.gpu} & launching ${S.draft.model}… (${elapsedSec}s)`}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Button key="cg-cancel-deploy" plain hotkey="c" label="[c] Cancel deploy" onPress={act.cancelDeploy} />
        </Box>
      </Box>
    </Box>
  ) : null

  let body: JSX.Element
  let keys: string[] = ['1-4 tabs', 'tab/click select', 'r refresh', 'q close']

  if (S.tab === 'deploy') {
    keys = inDeploy
      ? ['1-4 tabs', 'c cancel deploy', '0/5-9 GPU', 'w wait-gpu', 'h high-mem', 'm drive', 'o edit', 'q close']
      : ['1-4 tabs', 'a-i recipe', '0/5-9 GPU', 'd deploy', 'w wait-gpu', 'h high-mem', 'm drive', 'o edit', 'q close']
    const modelW = Math.max(16, cols - 38)
    const autoOrder = recipeAutoGpus(S.recipes, S.draft.recipe).join('→')
    const activeRecipe = S.recipes.find(r => r.name === S.draft.recipe)
    const showDriveWarn = Boolean(S.draft.driveCache && isLargeCheckpointRecipe(activeRecipe))
    const budgetSummary = formatDeployBudgetSummary(S.draft, S.config)
    body = (
      <Box key="body-deploy" flexDirection="column">
        {!S.showEditFields && hidden('cg-dep-down', 'j', () => act.moveSel(1))}
        {!S.showEditFields && hidden('cg-dep-up', 'k', () => act.moveSel(-1))}
        {!S.showEditFields && hidden('cg-dep-focus', 't', act.toggleDeployFocus)}

        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color={S.deployFocus === 'recipes' ? P.accent : P.secondary}>
            {`${S.deployFocus === 'recipes' ? '▸ ' : '  '}Models / Recipes (click or press key)`}
          </Text>
        </Box>
        {S.recipes.map((r, i) => {
          const picked = r.name === S.draft.recipe
          const hk = !S.showEditFields && !inDeploy ? RECIPE_KEYS[i] : undefined
          const btnKey = `rec-${r.name}`
          const cursor = S.focused === btnKey || (S.deployFocus === 'recipes' && i === S.selRecipe)
          const vram = r.min_vram_gb ? `~${r.min_vram_gb}GB` : ''
          const prefix = hk ? `[${hk}] ` : '    '
          const line = `${prefix}${pad(r.name, 11)} ${pad(r.backend, 8)} ${pad(r.default_model, modelW)} ${vram}`
          return (
            <Box key={`rec-row:${r.name}`} flexDirection="row" height={1} overflow="hidden" backgroundColor={cursor ? P.bg : undefined}>
              <Box width={2} flexShrink={0}>
                <Text color={picked ? P.ok : P.accent}>{picked ? '● ' : cursor ? '▸ ' : '  '}</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1} overflow="hidden">
                <Button key={btnKey} plain hotkey={hk} label={line} onPress={() => act.pickRecipe(r.name, i)} />
              </Box>
            </Box>
          )
        })}

        <Box marginTop={1} flexDirection="row">
          <Text bold color={S.deployFocus === 'gpus' ? P.accent : P.secondary}>
            {`${S.deployFocus === 'gpus' ? '▸ ' : '  '}Colab GPUs (click or press 0, 5-9)`}
          </Text>
        </Box>
        {GPU_SPECS.map((g, i) => {
          const picked = g.id === S.draft.gpu
          const hk = !S.showEditFields ? GPU_KEYS[i] : undefined
          const btnKey = `gpu-${g.id}`
          const cursor = S.focused === btnKey || (S.deployFocus === 'gpus' && i === S.selGpu)
          const prefix = hk ? `[${hk}] ` : '    '
          const busyInfo = S.gpuBusy[g.id]
          const busyTag = busyInfo ? `[busy ${busyInfo.reason || '503'}]` : ''
          const line = g.id === 'AUTO'
            ? `${prefix}${pad('AUTO', 6)} first free (${fit(autoOrder, Math.max(10, cols - 28))})`
            : `${prefix}${pad(g.id, 5)} ${pad(g.vram, 6)} ${pad(g.cu, 13)} ${fit(g.label, Math.max(10, cols - (busyTag ? 46 : 34)))}`
          return (
            <Box key={`gpu-row:${g.id}`} flexDirection="row" height={1} overflow="hidden" backgroundColor={cursor ? P.bg : undefined}>
              <Box width={2} flexShrink={0}>
                <Text color={picked ? P.ok : P.accent}>{picked ? '● ' : cursor ? '▸ ' : '  '}</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1} overflow="hidden">
                <Button key={btnKey} plain hotkey={hk} label={line} onPress={() => act.pickGpu(g.id, i)} />
              </Box>
              {busyTag ? (
                <Box flexShrink={0} marginLeft={1}>
                  <Text bold color={P.warn}>{busyTag}</Text>
                </Box>
              ) : null}
            </Box>
          )
        })}

        <Box flexDirection="row" columnGap={2} marginTop={1}>
          <Button
            key="cg-deploy"
            variant="primary"
            hotkey={S.showEditFields || inDeploy ? undefined : 'd'}
            label={inDeploy ? 'Deploying… (press [c] to cancel)' : `[d] Deploy ${S.draft.recipe} on ${S.draft.gpu}`}
            onPress={act.deploy}
          />
          <Button key="cg-waitgpu" plain hotkey={S.showEditFields ? undefined : 'w'} label={`[w] wait-gpu:${S.draft.waitGpu ? 'ON' : 'off'}`} onPress={act.toggleWaitGpu} />
        </Box>
        <Box flexDirection="row" columnGap={2}>
          <Button key="cg-hm" plain hotkey={S.showEditFields ? undefined : 'h'} label={`[h] high-mem:${S.draft.highMem ? 'ON' : 'off'}`} onPress={act.toggleHighMem} />
          <Button key="cg-drv" plain hotkey={S.showEditFields ? undefined : 'm'} label={`[m] drive:${S.draft.driveCache ? 'ON' : 'off'}`} onPress={act.toggleDriveCache} />
          <Button key="cg-edit" plain hotkey={S.showEditFields ? undefined : 'o'} label={S.showEditFields ? 'done editing' : '[o] override model/port/limits'} onPress={act.toggleEditFields} />
        </Box>
        {showDriveWarn ? (
          <Box key="cg-drive-warn" marginTop={1}>
            <Text bold color={P.warn} wrap="wrap">
              {`⚠ Warning: Drive cache ON for ${activeRecipe?.checkpoint_gb ? `~${activeRecipe.checkpoint_gb} GiB` : 'large'} checkpoint (slow Drive FUSE download & counts against Drive quota)`}
            </Text>
          </Box>
        ) : null}

        {S.showEditFields ? (
          <Box flexDirection="column" marginTop={1}>
            <Box flexDirection="row" columnGap={1}>
              <Text bold color={P.secondary}>Model:</Text>
              <Box flexGrow={1} borderStyle="single" borderColor={S.focused === 'cg-model-in' ? P.accent : P.dim} paddingX={1}>
                <Input key="cg-model-in" value={S.draft.model} onInput={act.setModel} onSubmit={act.setModel} placeholder="Qwen/Qwen4-35B-A3B-FP8" />
              </Box>
            </Box>
            <Box flexDirection="row" columnGap={2}>
              <Box flexDirection="row" columnGap={1}>
                <Text bold color={P.secondary}>Port: </Text>
                <Box width={10} borderStyle="single" borderColor={S.focused === 'cg-port-in' ? P.accent : P.dim} paddingX={1}>
                  <Input key="cg-port-in" value={S.draft.port} onInput={act.setPort} onSubmit={act.setPort} placeholder="8000" />
                </Box>
              </Box>
              <Box flexDirection="row" columnGap={1}>
                <Text bold color={P.secondary}>Max min:</Text>
                <Box width={10} borderStyle="single" borderColor={S.focused === 'cg-maxrt-in' ? P.accent : P.dim} paddingX={1}>
                  <Input key="cg-maxrt-in" value={S.draft.maxRuntimeMin ?? ''} onInput={act.setMaxRuntimeMin} onSubmit={act.setMaxRuntimeMin} placeholder={String(S.config.max_runtime_min)} />
                </Box>
              </Box>
              <Box flexDirection="row" columnGap={1}>
                <Text bold color={P.secondary}>Max CU:</Text>
                <Box width={10} borderStyle="single" borderColor={S.focused === 'cg-maxcu-in' ? P.accent : P.dim} paddingX={1}>
                  <Input key="cg-maxcu-in" value={S.draft.maxCu ?? ''} onInput={act.setMaxCu} onSubmit={act.setMaxCu} placeholder={String(S.config.max_cu)} />
                </Box>
              </Box>
            </Box>
            <Text color={P.secondary} wrap="truncate-end">{`Effective ${budgetSummary} (0 = off, blank = config default)`}</Text>
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1}>
            <Text color={P.secondary} wrap="truncate-end">
              {`Ready to deploy: ${S.draft.model} on ${S.draft.gpu === 'AUTO' ? `AUTO (${autoOrder})` : S.draft.gpu}${S.draft.waitGpu ? ' [wait-gpu]' : ''} -> http://127.0.0.1:${S.draft.port}/v1`}
            </Text>
            <Text color={P.secondary} wrap="truncate-end">{`Guardrail: ${budgetSummary}`}</Text>
          </Box>
        )}
      </Box>
    )
  } else if (S.tab === 'active') {
    const serverSessions = ss?.sessions ?? []
    const focusServer = S.activeFocus === 'server' || (S.active.length === 0 && serverSessions.length > 0)
    const sel = S.active[S.selActive]
    const selSrv = serverSessions[S.selServer]
    const selLogs = sel && Array.isArray(S.remoteLogs[sel.session]) ? S.remoteLogs[sel.session]! : []
    const showLogBox = Boolean(sel && (!sel.http_ready || S.showLogs))
    const relayInfo = formatRelayStatusLine(S.relayStatus, S.config.relay_sync)
    keys = [
      '1-4 tabs',
      'j/k select',
      ...(S.active.length > 0 && serverSessions.length > 0 ? ['t switch section'] : []),
      ...(S.active.length > 0 ? ['l logs', 'v reveal key', 'm sync relay', 'x stop', 'a stop all managed'] : []),
      ...(selSrv ? ['s stop on Colab'] : []),
      'r refresh',
      'q close',
    ]
    body = (
      <Box key="body-active" flexDirection="column" rowGap={1}>
        {hidden('cg-down', 'j', () => act.moveSel(1))}
        {hidden('cg-up', 'k', () => act.moveSel(-1))}
        {S.active.length > 0 && serverSessions.length > 0 ? hidden('cg-act-toggle', 't', act.toggleActiveFocus) : null}

        <Box flexDirection="column">
          <Box flexDirection="row" columnGap={2}>
            <Text bold color={!focusServer ? P.accent : P.secondary}>
              {`${!focusServer ? '▸ ' : '  '}Helper Deployments (${S.active.length})`}
            </Text>
            {S.active.length > 0 && serverSessions.length > 0 ? (
              <Button key="cg-act-sw" plain dimColor label="[t] switch section" onPress={act.toggleActiveFocus} />
            ) : null}
          </Box>
          {S.active.length === 0 ? (
            <Text dimColor>No active Colab deployments. Pick a model &amp; GPU in [1:deploy] or replay in [3:history].</Text>
          ) : (
            [
              ...S.active.map((a, idx) => {
                const btnKey = `act-btn:${idx}:${a.session}`
                const on = S.focused === btnKey || (!focusServer && idx === S.selActive)
                const badge = a.http_ready ? 'READY' : `${spin} STARTING (${a.http_status || 'pending'})`
                const budgetLine = formatActiveBudget(a)
                return (
                  <Box key={`act-row:${idx}`} flexDirection="column" backgroundColor={on ? P.bg : undefined}>
                    <Box flexDirection="row" height={1} overflow="hidden">
                      <Box width={2} flexShrink={0}>
                        <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                      </Box>
                      <Box flexGrow={1} flexShrink={1} overflow="hidden">
                        <Button
                          key={btnKey}
                          plain
                          label={`${a.session || 'session'} [${a.gpu || '-'}] · ${badge}`}
                          onPress={() => act.selectActive(idx)}
                        />
                      </Box>
                    </Box>
                    <Text color={P.secondary} wrap="truncate-end">{`   url   : ${a.url}`}</Text>
                    <Text color={P.secondary} wrap="truncate-end">{`   model : ${a.model}`}</Text>
                    <Text color={P.secondary} wrap="truncate-end">
                      {`   key   : ${S.revealKey && a.api_key_plain ? a.api_key_plain : a.api_key_masked}`}
                    </Text>
                    {budgetLine ? (
                      <Text color={P.secondary} wrap="truncate-end">{`   limit : ${budgetLine}`}</Text>
                    ) : null}
                  </Box>
                )
              }),
              showLogBox ? (
                <Box key="cg-log-box" flexDirection="column" borderStyle="single" borderColor={sel?.http_ready ? P.dim : P.warn} paddingX={1} marginTop={1}>
                  <Text bold color={sel?.http_ready ? P.secondary : P.warn}>
                    {sel?.http_ready ? `Server Log · ${sel.session}` : `${spin} Live Server Progress · ${sel?.session} (auto-refreshing)`}
                  </Text>
                  {selLogs.length === 0 ? (
                    <Text dimColor>  waiting for first log lines from VM…</Text>
                  ) : (
                    selLogs.map((ln, idx) => (
                      <Text key={`log-${idx}`} color={P.secondary} wrap="wrap">{`  ${ln}`}</Text>
                    ))
                  )}
                </Box>
              ) : null,
              <Box key="cg-active-actions" flexDirection="row" columnGap={2} marginTop={1}>
                <Button key="cg-logs" plain hotkey="l" label={S.showLogs ? '[l] hide logs' : '[l] logs'} onPress={act.toggleLogs} />
                <Button key="cg-reveal" plain hotkey="v" label={S.revealKey ? '[v] hide key' : '[v] reveal key'} onPress={act.toggleReveal} />
                <Button key="cg-sync" plain hotkey="m" label="[m] sync relay" onPress={act.syncRelay} />
                {sel ? <Button key="cg-stop1" plain hotkey="x" label={`[x] stop ${sel.session}`} onPress={() => act.stopOne(sel.session)} /> : null}
                <Button key="cg-stopall" plain hotkey="a" label="[a] stop all managed" onPress={act.stopAll} />
              </Box>,
            ]
          )}
        </Box>

        <Box key="cg-server-section" flexDirection="column">
          <Box flexDirection="row" columnGap={2}>
            <Text bold color={focusServer ? P.accent : P.secondary}>
              {`${focusServer ? '▸ ' : '  '}Server Assignments on Colab (${serverSessions.length})`}
            </Text>
            {selSrv ? (
              <Button
                key="cg-stop-remote-sel"
                plain
                hotkey="s"
                label={`[s] stop ${selSrv.endpoint} on Colab`}
                onPress={() => act.stopRemote(selSrv.endpoint)}
              />
            ) : null}
          </Box>
          {serverSessions.length === 0 ? (
            <Text dimColor>  (no active Colab server assignments)</Text>
          ) : (
            serverSessions.map((srv, idx) => {
              const btnKey = `srv-btn:${idx}:${srv.endpoint}`
              const on = S.focused === btnKey || (focusServer && idx === S.selServer)
              const tag = srv.orphan ? '[? ORPHAN]' : srv.managed ? '[MANAGED]' : '[UNMANAGED]'
              const nameLbl = srv.orphan ? '[? ORPHAN]' : `[${srv.name}]`
              const meta = [srv.hardware, srv.shape, srv.variant, srv.status].filter(Boolean).join(' · ')
              const rowLbl = `${nameLbl} ${srv.endpoint} ${srv.orphan ? '' : `${tag} `}${meta ? `· ${meta}` : ''}`.trim()
              return (
                <Box key={`srv-row:${idx}:${srv.endpoint}`} flexDirection="row" height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
                  <Box width={2} flexShrink={0}>
                    <Text color={srv.managed ? P.ok : P.bad}>{on ? '▸ ' : '  '}</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Button key={btnKey} plain label={rowLbl} onPress={() => act.selectServer(idx)} />
                  </Box>
                  <Box flexShrink={0} marginLeft={1}>
                    <Button key={`srv-stop:${idx}`} plain label="Stop on Colab" onPress={() => act.stopRemote(srv.endpoint)} />
                  </Box>
                </Box>
              )
            })
          )}
        </Box>

        <Text
          color={relayInfo.tone === 'ok' ? P.ok : relayInfo.tone === 'warn' ? P.warn : P.secondary}
          wrap="truncate-end"
        >
          {relayInfo.text}
        </Text>
      </Box>
    )
  } else if (S.tab === 'history') {
    keys = ['1-4 tabs', 'j/k select', 't presets/history', 'p replay/run', 's save preset', 'x del preset', 'q close']
    body = (
      <Box key="body-history" flexDirection="column">
        {hidden('cg-h-down', 'j', () => act.moveSel(1))}
        {hidden('cg-h-up', 'k', () => act.moveSel(-1))}
        {hidden('cg-h-toggle', 't', act.toggleHistoryFocus)}
        <Box flexDirection="row" columnGap={2}>
          <Text bold color={S.historyFocus === 'presets' ? P.accent : P.secondary}>
            {`${S.historyFocus === 'presets' ? '▸ ' : '  '}Saved Presets (${S.presets.length})`}
          </Text>
          <Button key="cg-h-sw" plain dimColor label="[t] switch list" onPress={act.toggleHistoryFocus} />
          {S.historyFocus === 'presets'
            ? [
                <Button key="cg-runp" plain hotkey="p" label="[p] run selected" onPress={() => act.runPreset(S.selPreset)} />,
                <Button key="cg-rmp" plain hotkey="x" label="[x] delete" onPress={act.removeSelectedPreset} />,
              ]
            : [
                <Button key="cg-replay" plain hotkey="p" label="[p] replay selected" onPress={() => act.replayHistory(S.selHistory)} />,
                <Button key="cg-savep" plain hotkey="s" label="[s] save as preset" onPress={act.savePresetFromSelected} />,
              ]}
        </Box>
        {S.presets.length === 0 ? (
          <Text dimColor>  (none yet — select a history row below and press s)</Text>
        ) : (
          S.presets.slice(0, 6).map((p, idx) => {
            const btnKey = `pre-btn:${idx}`
            const on = S.focused === btnKey || (S.historyFocus === 'presets' && idx === S.selPreset)
            const row = `${pad(p.name || '-', 14)} [${pad(p.gpu || '-', 4)}] ${pad(p.recipe || '-', 10)} ${fit(p.model || '-', Math.max(12, cols - 38))}`
            return (
              <Box key={`pre-row:${idx}`} flexDirection="row" height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
                <Box width={2} flexShrink={0}>
                  <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1} overflow="hidden">
                  <Button key={btnKey} plain label={row} onPress={() => act.runPreset(idx)} />
                </Box>
              </Box>
            )
          })
        )}

        <Box marginTop={1} flexDirection="row">
          <Text bold color={S.historyFocus === 'history' ? P.accent : P.secondary}>
            {`${S.historyFocus === 'history' ? '▸ ' : '  '}Recent History (${S.history.length}) — click or press p to replay`}
          </Text>
        </Box>
        {S.history.length === 0 ? (
          <Text dimColor>  (no past deployments yet)</Text>
        ) : (
          S.history.slice(0, 10).map((entry, idx) => {
            const btnKey = `his-btn:${idx}`
            const on = S.focused === btnKey || (S.historyFocus === 'history' && idx === S.selHistory)
            const row = `#${pad(String(entry.id), 3)} [${pad(entry.gpu || '-', 4)}] ${pad(entry.recipe || '-', 10)} ${fit(entry.model || '-', Math.max(12, cols - 36))} (${entry.status || 'unknown'})`
            return (
              <Box key={`his-row:${idx}`} flexDirection="row" height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
                <Box width={2} flexShrink={0}>
                  <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1} overflow="hidden">
                  <Button key={btnKey} plain label={row} onPress={() => act.replayHistory(idx)} />
                </Box>
              </Box>
            )
          })
        )}
      </Box>
    )
  } else {
    const inOauth = Boolean(S.oauthUrl)
    keys = inOauth
      ? ['paste code + Enter', 'z cancel', 'q close']
      : ['1-4 tabs', 'i install', 'l login', 'u CU balance', 'm key mode', 'n rotate key', 'g drive', 'y relay', 'b notify', 'o logout', 'q close']
    const webhookState = S.config.notify_webhook ? 'webhook: configured' : 'webhook: unset'
    const authRelayInfo = formatRelayStatusLine(S.relayStatus, S.config.relay_sync)
    const maxRtLabel = S.config.max_runtime_min > 0 ? `${S.config.max_runtime_min}m` : 'off'
    const maxCuLabel = S.config.max_cu > 0 ? `${S.config.max_cu} CU` : 'off'
    const authRows: { id: AuthActionId; label: string; hotkey: string }[] = [
      { id: 'install', label: '[i] Install / update google-colab-cli (isolated venv)', hotkey: 'i' },
      { id: 'login', label: '[l] Login to Google Colab (OAuth2 — generates link right here)', hotkey: 'l' },
      { id: 'usage', label: '[u] Check Colab Compute Units balance (usage)', hotkey: 'u' },
      { id: 'toggle-key-mode', label: `[m] Toggle API key mode (current: ${S.config.api_key_mode})`, hotkey: 'm' },
      { id: 'rotate-key', label: '[n] Rotate fixed API key', hotkey: 'n' },
      { id: 'toggle-drive', label: `[g] Toggle Google Drive HF cache (current: ${S.config.drive_cache ? 'ON' : 'off'})`, hotkey: 'g' },
      { id: 'toggle-relay', label: `[y] Toggle optional relay sync (current: ${S.config.relay_sync ? 'ON' : 'off'})`, hotkey: 'y' },
      { id: 'test-notify', label: `[b] Test notification (${webhookState})`, hotkey: 'b' },
      { id: 'logout', label: '[o] Logout of Google Colab', hotkey: 'o' },
    ]
    body = (
      <Box key="body-auth" flexDirection="column">
        {!inOauth && hidden('cg-a-down', 'j', () => act.moveSel(1))}
        {!inOauth && hidden('cg-a-up', 'k', () => act.moveSel(-1))}
        <Text bold color={P.secondary}>Status</Text>
        {S.checks.length === 0 ? (
          <Text dimColor>  loading checks…</Text>
        ) : (
          S.checks.map((c, idx) => (
            <Box key={`chk-row:${idx}`} flexDirection="row" height={1} overflow="hidden">
              <Text bold color={c.status === 'PASS' ? P.ok : c.status === 'FAIL' ? P.bad : P.warn}>{`  [${c.status}] `}</Text>
              <Text bold>{`${c.name}: `}</Text>
              <Text color={P.secondary} wrap="truncate-end">{c.detail}</Text>
            </Box>
          ))
        )}
        <Box key="cg-auth-cfg" flexDirection="column" marginTop={1}>
          <Text bold color={P.secondary}>Config &amp; Guardrails</Text>
          <Text
            color={authRelayInfo.tone === 'ok' ? P.ok : authRelayInfo.tone === 'warn' ? P.warn : P.secondary}
            wrap="truncate-end"
          >
            {`  relay_sync      : ${S.config.relay_sync ? 'ON' : 'off'} (${authRelayInfo.text.replace(/^relay:\s*/, '')})`}
          </Text>
          <Text color={P.secondary} wrap="truncate-end">
            {`  auto-stop       : max_runtime_min=${maxRtLabel} · max_cu=${maxCuLabel}`}
          </Text>
        </Box>

        {inOauth ? (
          <Box key="cg-oauth-box" flexDirection="column" marginTop={1} borderStyle="single" borderColor={P.accent} paddingX={1}>
            <Text bold color={P.accent}>Google Colab OAuth2 Login</Text>
            <Text color={P.secondary}>1. Open this URL in any browser and approve:</Text>
            <Text wrap="wrap">{S.oauthUrl}</Text>
            <Text color={P.secondary}>2. Paste the authorization code below and press Enter:</Text>
            <Box borderStyle="single" borderColor={S.focused === 'cg-oauth-code' ? P.accent : P.dim} paddingX={1}>
              <Input
                key="cg-oauth-code"
                value={S.oauthCode}
                onInput={act.setOauthCode}
                onSubmit={act.submitOauthCode}
                placeholder="Paste Google authorization code and hit Enter…"
              />
            </Box>
            <Box flexDirection="row" columnGap={2} marginTop={1}>
              <Button key="cg-oauth-submit" variant="primary" label="Submit Code" onPress={() => act.submitOauthCode(S.oauthCode)} />
              <Button key="cg-oauth-cancel" plain hotkey="z" label="[z] Cancel" onPress={act.cancelOauth} />
            </Box>
          </Box>
        ) : (
          [
            <Box key="cg-auth-hdr" marginTop={1} flexDirection="row">
              <Text bold color={P.accent}>▸ Actions (click or press [key])</Text>
            </Box>,
            ...authRows.map((row, idx) => {
              const btnKey = `auth-${row.id}`
              const on = S.focused === btnKey || idx === S.selAuth
              return (
                <Box key={`auth-row:${row.id}`} flexDirection="row" height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
                  <Box width={2} flexShrink={0}>
                    <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                  </Box>
                  <Box flexGrow={1} flexShrink={1} overflow="hidden">
                    <Button
                      key={btnKey}
                      plain
                      hotkey={row.hotkey}
                      label={row.label}
                      onPress={() => act.runAuthAction(row.id, idx)}
                    />
                  </Box>
                </Box>
              )
            }),
          ]
        )}

        {S.usageText ? (
          <Box marginTop={1}>
            <Text color={P.ok} wrap="wrap">{`CU: ${S.usageText}`}</Text>
          </Box>
        ) : null}
      </Box>
    )
  }

  const noteStr = String(S.note ?? '')
  const sign = /^[✓✗⚠]/.exec(noteStr)?.[0]
  const signColor = sign === '✓' ? P.ok : sign === '⚠' ? P.warn : P.bad
  const noteEl = noteStr ? (
    <Box key="cg-note" flexDirection="column">
      <Text color={P.secondary} wrap="wrap">
        {sign ? <Text color={signColor}>{sign}</Text> : null}
        {sign ? noteStr.slice(1) : noteStr}
      </Text>
    </Box>
  ) : null

  return (
    <Box
      key="cg-root"
      flexDirection="column"
      paddingRight={EDGE}
      minHeight={props.placement === 'dock' ? props.scroll.bodyRows : undefined}
    >
      {header}
      {tabBar}
      {rule('rule-top')}
      {serverStatusBar}
      {billingBanner}
      {progressBanner}
      <Box flexDirection="column" flexGrow={1}>
        {body}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {noteEl}
        {rule('rule-bottom')}
        <Box key="cg-keys" height={1} overflow="hidden">
          <Text color={P.secondary} wrap="truncate-end">
            <Text bold>keys</Text>
            {`  ${keys.join('  ')}`}
          </Text>
        </Box>
      </Box>
    </Box>
  )
}
