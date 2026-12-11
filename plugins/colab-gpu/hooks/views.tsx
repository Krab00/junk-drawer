// Pure list-driven TSX views for the colab-gpu Claude Code pane ($-free).
// Every tab is a selectable vertical list (j/k + click/Enter — zero shell commands to type).
import type { ElementTable, RenderInput } from 'claude-code'
import { GPU_SPECS, TABS, fit, pad, type AuthActionId, type GpuId, type PaneState, type Tab } from './state'

export type Els = Pick<ElementTable<'terminal'>, 'Box' | 'Text' | 'Button' | 'Input'>

export type PaneActs = {
  close(): void
  setTab(tab: Tab): void
  refresh(): void
  toggleDeployFocus(): void
  pickRecipe(name: string, idx: number): void
  pickGpu(gpu: GpuId, idx: number): void
  setModel(model: string): void
  setPort(port: string): void
  toggleEditFields(): void
  toggleHighMem(): void
  toggleDriveCache(): void
  deploy(): void
  selectActive(idx: number): void
  stopOne(session: string): void
  stopAll(): void
  toggleReveal(): void
  syncMutualist(): void
  moveSel(delta: number): void
  toggleHistoryFocus(): void
  replayHistory(idx: number): void
  savePresetFromSelected(): void
  runPreset(idx: number): void
  removeSelectedPreset(): void
  runAuthAction(action: AuthActionId, idx?: number): void
}

const EDGE = 2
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
          <Box key={`tab-${t}`}>
            <Text inverse bold>{` ${label} `}</Text>
          </Box>
        ) : (
          <Button key={`tab-${t}`} plain dimColor hotkey={String(i + 1)} label={label} onPress={() => act.setTab(t)} />
        )
      })}
    </Box>
  )

  const header = (
    <Box flexDirection="row">
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate-end">
          <Text bold color={P.accent}>colab-gpu</Text>
          <Text color={P.secondary}>{` · ${S.active.length} active`}</Text>
          {S.busy ? <Text color={P.warn}>{' · working…'}</Text> : null}
        </Text>
      </Box>
      <Box flexShrink={0} flexDirection="row" columnGap={2} marginLeft={2}>
        <Button key="cg-refresh" plain hotkey="r" label="refresh" onPress={act.refresh} />
        <Button key="cg-close" plain hotkey="q" label="×" dimColor onPress={act.close} />
      </Box>
    </Box>
  )

  let body: JSX.Element
  let keys: string[] = ['1-4 tabs', 'j/k move', 'r refresh', 'q close']

  if (S.tab === 'deploy') {
    keys = ['1-4 tabs', 'j/k move', 't recipes/gpus', 'd deploy', 'e edit', 'h high-mem', 'g drive', 'q close']
    const modelW = Math.max(18, cols - 34)
    body = (
      <Box key="body-deploy" flexDirection="column">
        {hidden('cg-dep-down', 'j', () => act.moveSel(1))}
        {hidden('cg-dep-up', 'k', () => act.moveSel(-1))}
        {hidden('cg-dep-focus', 't', act.toggleDeployFocus)}

        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color={S.deployFocus === 'recipes' ? P.accent : P.secondary}>
            {`${S.deployFocus === 'recipes' ? '▸ ' : '  '}Models / Recipes`}
          </Text>
          <Button key="cg-focus-btn" plain dimColor label="switch list [t]" onPress={act.toggleDeployFocus} />
        </Box>
        {S.recipes.map((r, i) => {
          const picked = r.name === S.draft.recipe
          const cursor = S.deployFocus === 'recipes' && i === S.selRecipe
          const vram = r.min_vram_gb ? `~${r.min_vram_gb}GB` : ''
          const line = `${pad(r.name, 11)} ${pad(r.backend, 8)} ${pad(r.default_model, modelW)} ${vram}`
          return (
            <Box key={`rec-row:${r.name}`} height={1} overflow="hidden" backgroundColor={cursor ? P.bg : undefined}>
              <Text color={picked ? P.ok : P.accent}>{picked ? '● ' : cursor ? '▸ ' : '  '}</Text>
              <Button key={`rec-${r.name}`} plain label={line} onPress={() => act.pickRecipe(r.name, i)} />
            </Box>
          )
        })}

        <Box marginTop={1}>
          <Text bold color={S.deployFocus === 'gpus' ? P.accent : P.secondary}>
            {`${S.deployFocus === 'gpus' ? '▸ ' : '  '}Colab GPUs`}
          </Text>
        </Box>
        {GPU_SPECS.map((g, i) => {
          const picked = g.id === S.draft.gpu
          const cursor = S.deployFocus === 'gpus' && i === S.selGpu
          const line = `${pad(g.id, 5)} ${pad(g.vram, 6)} ${pad(g.cu, 13)} ${fit(g.label, Math.max(12, cols - 30))}`
          return (
            <Box key={`gpu-row:${g.id}`} height={1} overflow="hidden" backgroundColor={cursor ? P.bg : undefined}>
              <Text color={picked ? P.ok : P.accent}>{picked ? '● ' : cursor ? '▸ ' : '  '}</Text>
              <Button key={`gpu-${g.id}`} plain label={line} onPress={() => act.pickGpu(g.id, i)} />
            </Box>
          )
        })}

        <Box flexDirection="row" columnGap={2} marginTop={1}>
          <Button key="cg-deploy" hotkey="d" label={`Deploy ${S.draft.recipe} on ${S.draft.gpu}`} onPress={act.deploy} />
          <Button key="cg-hm" plain hotkey="h" label={`high-mem:${S.draft.highMem ? 'ON' : 'off'}`} onPress={act.toggleHighMem} />
          <Button key="cg-drv" plain hotkey="g" label={`drive:${S.draft.driveCache ? 'ON' : 'off'}`} onPress={act.toggleDriveCache} />
          <Button key="cg-edit" plain hotkey="e" label={S.showEditFields ? 'hide override' : 'override model/port'} onPress={act.toggleEditFields} />
        </Box>

        {S.showEditFields ? (
          <Box flexDirection="column" marginTop={1}>
            <Box flexDirection="row" columnGap={1}>
              <Text bold color={P.secondary}>Model:</Text>
              <Box flexGrow={1}>
                <Input key="cg-model-in" value={S.draft.model} onChange={act.setModel} onSubmit={act.setModel} placeholder="Qwen/Qwen4-35B-A3B-FP8" />
              </Box>
            </Box>
            <Box flexDirection="row" columnGap={1}>
              <Text bold color={P.secondary}>Port: </Text>
              <Box width={8}>
                <Input key="cg-port-in" value={S.draft.port} onChange={act.setPort} onSubmit={act.setPort} placeholder="8000" />
              </Box>
            </Box>
          </Box>
        ) : (
          <Text color={P.secondary} wrap="truncate-end">
            {`Selected: ${S.draft.model} · http://127.0.0.1:${S.draft.port}/v1 -> mutualist`}
          </Text>
        )}
      </Box>
    )
  } else if (S.tab === 'active') {
    keys = ['1-4 tabs', 'j/k select', 'v reveal key', 'm sync mutualist', 'x stop', 'a stop all', 'q close']
    const sel = S.active[S.selActive]
    body = (
      <Box key="body-active" flexDirection="column" rowGap={1}>
        {hidden('cg-down', 'j', () => act.moveSel(1))}
        {hidden('cg-up', 'k', () => act.moveSel(-1))}
        {S.active.length === 0 ? (
          <Text dimColor>No active Colab deployments. Pick a model &amp; GPU in [1:deploy] or replay in [3:history].</Text>
        ) : (
          <>
            {S.active.map((a, idx) => {
              const on = idx === S.selActive
              return (
                <Box key={`act-${a.session}`} flexDirection="column" backgroundColor={on ? P.bg : undefined}>
                  <Box flexDirection="row" height={1} overflow="hidden">
                    <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                    <Button
                      key={`act-btn:${a.session}`}
                      plain
                      label={`${a.session} [${a.gpu}] · ${a.http_ready ? 'READY' : a.http_status}`}
                      onPress={() => act.selectActive(idx)}
                    />
                  </Box>
                  <Text color={P.secondary} wrap="truncate-end">{`   url   : ${a.url}`}</Text>
                  <Text color={P.secondary} wrap="truncate-end">{`   model : ${a.model}`}</Text>
                  <Text color={P.secondary} wrap="truncate-end">
                    {`   key   : ${S.revealKey && a.api_key_plain ? a.api_key_plain : a.api_key_masked}`}
                  </Text>
                </Box>
              )
            })}
            <Box flexDirection="row" columnGap={2}>
              <Button key="cg-reveal" plain hotkey="v" label={S.revealKey ? 'hide key' : 'reveal key'} onPress={act.toggleReveal} />
              <Button key="cg-sync" plain hotkey="m" label="sync mutualist" onPress={act.syncMutualist} />
              {sel ? <Button key="cg-stop1" plain hotkey="x" label={`stop ${sel.session}`} onPress={() => act.stopOne(sel.session)} /> : null}
              <Button key="cg-stopall" plain hotkey="a" label="stop all" onPress={act.stopAll} />
            </Box>
          </>
        )}
        <Text color={P.secondary} wrap="truncate-end">{`mutualist endpoints_file: ${S.config.mutualist_endpoints_file || S.mutualistPath}`}</Text>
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
          <Button key="cg-h-sw" plain dimColor label="switch list [t]" onPress={act.toggleHistoryFocus} />
          {S.historyFocus === 'presets' ? (
            <>
              <Button key="cg-runp" plain hotkey="p" label="run selected" onPress={() => act.runPreset(S.selPreset)} />
              <Button key="cg-rmp" plain hotkey="x" label="delete" onPress={act.removeSelectedPreset} />
            </>
          ) : (
            <>
              <Button key="cg-replay" plain hotkey="p" label="replay selected" onPress={() => act.replayHistory(S.selHistory)} />
              <Button key="cg-savep" plain hotkey="s" label="save as preset" onPress={act.savePresetFromSelected} />
            </>
          )}
        </Box>
        {S.presets.length === 0 ? (
          <Text dimColor>  (none yet — highlight a history row below and press s)</Text>
        ) : (
          S.presets.slice(0, 6).map((p, idx) => {
            const on = S.historyFocus === 'presets' && idx === S.selPreset
            const row = `${pad(p.name, 14)} [${pad(p.gpu, 4)}] ${pad(p.recipe, 10)} ${fit(p.model, Math.max(12, cols - 38))}`
            return (
              <Box key={`pre-${p.name}`} height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
                <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                <Button key={`pre-btn:${p.name}`} plain label={row} onPress={() => act.runPreset(idx)} />
              </Box>
            )
          })
        )}

        <Box marginTop={1}>
          <Text bold color={S.historyFocus === 'history' ? P.accent : P.secondary}>
            {`${S.historyFocus === 'history' ? '▸ ' : '  '}Recent History (${S.history.length}) — click or press p to replay`}
          </Text>
        </Box>
        {S.history.length === 0 ? (
          <Text dimColor>  (no past deployments yet)</Text>
        ) : (
          S.history.slice(0, 10).map((h, idx) => {
            const on = S.historyFocus === 'history' && idx === S.selHistory
            const row = `#${pad(String(h.id), 3)} [${pad(h.gpu || '-', 4)}] ${pad(h.recipe, 10)} ${fit(h.model, Math.max(12, cols - 36))} (${h.status})`
            return (
              <Box key={`his-${h.id}`} height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
                <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
                <Button key={`his-btn:${h.id}`} plain label={row} onPress={() => act.replayHistory(idx)} />
              </Box>
            )
          })
        )}
      </Box>
    )
  } else {
    keys = ['1-4 tabs', 'j/k select', 'r refresh', 'q close']
    const authRows: { id: AuthActionId; label: string; hotkey?: string }[] = [
      { id: 'install', label: 'Install / update google-colab-cli (isolated venv + ~/.local/bin)', hotkey: 'i' },
      { id: 'login', label: 'Login to Google Colab (OAuth2)', hotkey: 'l' },
      { id: 'usage', label: 'Check Colab Compute Units balance (usage)', hotkey: 'u' },
      { id: 'toggle-key-mode', label: `Toggle API key mode (current: ${S.config.api_key_mode})`, hotkey: 'm' },
      { id: 'rotate-key', label: 'Rotate fixed API key', hotkey: 'k' },
      { id: 'toggle-drive', label: `Toggle Google Drive HF cache (current: ${S.config.drive_cache ? 'ON' : 'off'})`, hotkey: 'g' },
      { id: 'logout', label: 'Logout of Google Colab' },
    ]
    body = (
      <Box key="body-auth" flexDirection="column">
        {hidden('cg-a-down', 'j', () => act.moveSel(1))}
        {hidden('cg-a-up', 'k', () => act.moveSel(-1))}
        <Text bold color={P.secondary}>Status</Text>
        {S.checks.length === 0 ? (
          <Text dimColor>  loading checks…</Text>
        ) : (
          S.checks.map(c => (
            <Text key={`chk-${c.name}`} wrap="truncate-end">
              <Text bold color={c.status === 'PASS' ? P.ok : c.status === 'FAIL' ? P.bad : P.warn}>{`  [${c.status}] `}</Text>
              <Text bold>{`${c.name}: `}</Text>
              <Text color={P.secondary}>{c.detail}</Text>
            </Text>
          ))
        )}
        <Box marginTop={1}>
          <Text bold color={P.accent}>▸ Actions (pick from list)</Text>
        </Box>
        {authRows.map((row, idx) => {
          const on = idx === S.selAuth
          return (
            <Box key={`auth-row:${row.id}`} height={1} overflow="hidden" backgroundColor={on ? P.bg : undefined}>
              <Text color={P.accent}>{on ? '▸ ' : '  '}</Text>
              <Button
                key={`auth-${row.id}`}
                plain
                hotkey={row.hotkey}
                label={row.label}
                onPress={() => act.runAuthAction(row.id, idx)}
              />
            </Box>
          )
        })}
        {S.usageText ? (
          <Box marginTop={1}>
            <Text color={P.ok} wrap="truncate-end">{`CU: ${S.usageText}`}</Text>
          </Box>
        ) : null}
      </Box>
    )
  }

  const sign = /^[✓✗]/.exec(S.note)?.[0]
  const noteEl = S.note ? (
    <Box key="cg-note" height={1} overflow="hidden">
      <Text color={P.secondary} wrap="truncate-end">
        {sign ? <Text color={sign === '✓' ? P.ok : P.bad}>{sign}</Text> : null}
        {sign ? S.note.slice(1) : S.note}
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
