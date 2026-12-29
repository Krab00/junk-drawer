#!/usr/bin/env bash
# The orch dashboard page's timeline scale (plugins/junkd/skills/orch/dashboard/scale.js) under node: the zoom order
# (the overview rectangle read from the new scale), xOf monotonic, tOf(xOf(t)) = t, the idle-gap collapse; then the
# page's own shape: scale.js and status.js by plain <script src>, no module script, no fetch, no http(s) resource, the
# demo data parsing with every section filled.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
dash="$root/plugins/junkd/skills/orch/dashboard"
command -v node >/dev/null || { echo "dashboard.sh: node is needed"; exit 1; }

node - "$dash/scale.js" <<'JS'
const S = require(process.argv[2])
let failed = 0
const ok = (cond, what) => { if (!cond) { failed++; console.log('FAIL', what) } }
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps

// A 24 h window (minutes), busy throughout: no gap. The view is 1000 px wide.
const H = 60, start = 1_000_000, end = start + 24 * H, vis = 1000, viewW = 1000, GAPW = 28
const busy = [{ s: start, e: start }, { s: start, e: end }, { s: end, e: end }]
const noGaps = S.gaps(busy, start, end, 45)
ok(noGaps.length === 0, 'a busy window has no gap')
const build = zoom => S.scale({ start, end, zoom, vis, gaps: S.gaps(busy, start, end, 45), gapW: GAPW })

// The zoom bug: from "all" (the whole window in the view) to 12h, the rectangle covers half the strip, not all of it.
const all = build(0)
ok(near(all.plotW, vis, 1), `all: the strip is the view (${all.plotW})`)
ok(near(S.viewport(all, 0, viewW).width, 100), 'all: the rectangle covers the strip')
const z = S.zoomTo(all, () => build(720), 0, viewW)
ok(z.scale.plotW === 2000, `12h on 24h: the strip is twice the view (${z.scale.plotW})`)
ok(z.vp.width < 100, `12h: the rectangle is narrower than the strip (${z.vp.width})`)
ok(near(z.vp.width, 50, 0.01), `12h: the rectangle is half the strip (${z.vp.width})`)
// the anchor: the time at the view's centre before the zoom stays at its centre after it
const c = all.tOf(viewW / 2)
ok(near(z.scale.tOf(z.left + viewW / 2), c, 1e-6), 'the centre time is kept across the zoom')
ok(near(z.vp.left, 25, 0.01), `12h: the rectangle sits around the old centre (${z.vp.left})`)
// back to all: the whole strip again; 1h: a 24th of it
ok(near(S.zoomTo(z.scale, () => build(0), z.left, viewW).vp.width, 100), '12h then all: the whole strip')
ok(near(S.zoomTo(all, () => build(60), 0, viewW).vp.width, 100 / 24, 0.01), '1h: a 24th of the strip')
// the scroll stays inside the strip at both ends
ok(S.zoomTo(build(720), () => build(720), 1e9, viewW).left === 1000, 'a scroll past the end is the last view')
ok(S.zoomTo(build(720), () => build(720), -500, viewW).left === 0, 'a scroll before the start is 0')
ok(S.viewport({ plotW: 0 }, 0, viewW).width === 0 && S.viewport(undefined, 0, viewW).width === 0, 'no strip: an empty rectangle')

// Two busy islands 5 h apart: one gap, GAPW px wide, between them.
const iv = [{ s: start, e: start }, { s: end, e: end }, { s: start, e: start + 2 * H }, { s: start + 7 * H, e: end }]
const gs = S.gaps(iv, start, end, 45)
ok(gs.length === 1 && gs[0].s === start + 2 * H && gs[0].e === start + 7 * H, `one gap, 2h to 7h (${JSON.stringify(gs)})`)
ok(S.gaps(iv, start, end, 5 * H).length === 0, 'a gap of exactly gapMin is no gap')
ok(S.gaps(iv, start, end, 5 * H - 1).length === 1, 'a gap a minute over gapMin is one')
const sc = S.scale({ start, end, zoom: 0, vis, gaps: gs, gapW: GAPW })
ok(near(sc.xOf(gs[0].e) - sc.xOf(gs[0].s), GAPW), 'the gap is GAPW px wide')
ok(near(sc.gaps[0].x, sc.xOf(gs[0].s)), "the gap's x is where it starts")
ok(near(sc.plotW, vis, 1), `all with a gap: the strip is still the view (${sc.plotW})`)
ok(near(sc.xOf(start + 2 * H) / (sc.plotW - GAPW), 2 / 19, 1e-3), 'the busy time shares what the gap leaves')

// xOf is monotonic and tOf inverts it, gaps, zoom and the edges included.
for (const s2 of [sc, build(720), build(60)]) {
  let last = -Infinity, mono = true, inv = true
  for (let t = start - 30; t <= end + 30; t += 7) {
    const x = s2.xOf(t)
    if (!(x >= last)) mono = false
    last = x
    if (!near(s2.tOf(x), t, 1e-6)) inv = false
  }
  ok(mono, 'xOf is monotonic')
  ok(inv, 'tOf(xOf(t)) = t')
}
// The px-per-minute floor: a view too narrow for its gaps still gives the busy time 60 px in all.
const many = [{ s: start, e: start + H }, { s: start + 3 * H, e: start + 4 * H }, { s: start + 6 * H, e: start + 7 * H }]
const narrow = S.scale({ start, end, zoom: 0, vis: 100, gaps: many, gapW: GAPW })
ok(near(narrow.ppm, 60 / (24 * H - 3 * H)), `the ppm floor: 60 px over the busy minutes (${narrow.ppm})`)
if (failed) { console.log(`${failed} scale check(s) failed`); process.exit(1) }
console.log('scale: all checks passed')
JS

# The page's own zoom handler (orch-dashboard.html, the `#ctl [data-z]` click), its source run as written over the real
# scale.js: render() (stubbed: it rebuilds geom for zoomMin, as the page's does) before the rectangle is read, so 3h ->
# 12h on a 24 h window draws half the strip, not the quarter the 3h scale gave. Then the page's no-status.js prelude
# over a truncated status.js: the script throws, nothing is set, the page takes its empty data and the note.
node - "$dash/scale.js" "$dash/orch-dashboard.html" <<'JS'
const S = require(process.argv[2])
const page = require('fs').readFileSync(process.argv[3], 'utf8')
const vm = require('vm')
let failed = 0
const ok = (cond, what) => { if (!cond) { failed++; console.log('FAIL', what) } }
const near = (a, b, eps = 0.01) => Math.abs(a - b) <= eps

const m = /zb\.forEach\(function\(b\)\{b\.addEventListener\("click",function\(\)\{([\s\S]*?)\}\)\}\);/.exec(page)
ok(m, 'the zoom handler is found in the page')
if (m) {
  const H = 60, start = 1_000_000, end = start + 24 * H, VIEW = 1000
  const ctx = {
    zoomMin: 180, lastH: 0, OrchScale: S, zb: [], rendered: [], scrolls: [], views: [],
    gw: { scrollLeft: 3000, clientWidth: VIEW + 220 },
    viewW() { return VIEW },
    setScroll(l) { ctx.scrolls.push(l) },
    mmView(vp) { ctx.views.push(vp) },
    render() { ctx.rendered.push(ctx.zoomMin); ctx.geom = S.scale({ start, end, zoom: ctx.zoomMin, vis: VIEW, gaps: [], gapW: 28 }) },
  }
  ctx.geom = S.scale({ start, end, zoom: 180, vis: VIEW, gaps: [], gapW: 28 })
  const button = z => ({ dataset: { z }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v } })
  const b = button('720'), others = [button('60'), button('180'), button('0')]
  ctx.zb = [others[0], others[1], b, others[2]]
  ctx.b = b
  const handler = new Function('ctx', `with (ctx) {${m[1]}}`)
  const t0 = Date.now()
  handler(ctx)
  ok(b.attrs['aria-pressed'] === 'true' && others.every(o => o.attrs['aria-pressed'] === 'false'), `the pressed preset is aria-pressed, the others not (${JSON.stringify(ctx.zb.map(x => x.attrs))})`)
  ok(ctx.lastH >= t0 && ctx.lastH <= Date.now(), `the zoom counts as a scroll by hand: lastH is now (${ctx.lastH})`)
  ok(ctx.zoomMin === 720 && ctx.rendered.join() === '720', `the handler renders once, at the new zoom (${ctx.rendered})`)
  ok(ctx.views.length === 1, `the rectangle is drawn once (${ctx.views.length})`)
  const vp = ctx.views[0] || { width: NaN, left: NaN }
  ok(near(vp.width, 50), `3h -> 12h: the rectangle is half the strip, read from the new scale (${vp.width})`)
  // the anchor read on the old (3h) scale: the view's centre, 3500 px of 8000, stays the centre on the 2000 px strip
  ok(near(ctx.scrolls[0], 375) && near(vp.left, 18.75), `the scroll and the rectangle keep the old centre (${ctx.scrolls[0]}, ${vp.left})`)
}

const pre = /var ORCH_UNREACHABLE=!window\.ORCH;\s*if\(!window\.ORCH\)\{[^\n]*\}/.exec(page)
ok(pre, "the page's no-status.js prelude is found")
if (pre) {
  const whole = require('fs').readFileSync(process.argv[3].replace(/orch-dashboard\.html$/, 'status.sample.js'), 'utf8')
  const load = text => {
    const c = vm.createContext({ window: {}, Date })
    try { vm.runInContext(text, c) } catch (e) { if (e.name !== 'SyntaxError') throw e } // as a browser does: the error reported, the page goes on
    vm.runInContext(`${pre[0]}; this.unreachable = ORCH_UNREACHABLE;`, c)
    return c
  }
  const cut = load(whole.slice(0, Math.floor(whole.length / 2)))
  ok(cut.unreachable === true, 'a truncated status.js: the page says unreachable')
  ok(cut.window.ORCH.mock === true && Array.isArray(cut.window.ORCH.tasks) && cut.window.ORCH.tasks.length === 0, 'a truncated status.js: the empty fallback data')
  const full = load(whole)
  ok(full.unreachable === false && full.window.ORCH.tasks.length > 0, 'a whole status.js: its data, no note')
}
if (failed) { console.log(`${failed} page check(s) failed`); process.exit(1) }
console.log('page: zoom handler and prelude checks passed')
JS

# Polling, visibility/focus triggers, busy watchdog recovery, change-aware rendering, and parse-error recovery
# executed directly from orch-dashboard.html's polling block in a simulated DOM/timer context.
node - "$dash/orch-dashboard.html" <<'JS'
const fs = require('fs')
const vm = require('vm')
const page = fs.readFileSync(process.argv[2], 'utf8')
let failed = 0
const ok = (cond, what) => { if (!cond) { failed++; console.log('FAIL', what) } }

const pollBlock = /(function stateSig\(O\)\{[\s\S]*?window\.addEventListener\("focus",poll\);)/.exec(page)
ok(pollBlock, 'poll block found in orch-dashboard.html')
if (pollBlock) {
  let now = 100_000
  let nextTid = 1
  const intervals = []
  const timeouts = new Map()
  const docListeners = {}
  const winListeners = {}
  const appendedScripts = []
  let renderCount = 0
  let tickCount = 0
  const mUn = { hidden: true }
  const mAge = { textContent: '' }
  const initialData = {
    mock: false,
    generatedAt: 99_000,
    repo: 'r',
    branch: 'main',
    window: { start: 99_000 - 3600_000, end: 99_000 },
    tasks: [{ id: 'T1', title: 'one', column: 'todo' }],
    agents: [],
    events: [],
    usage: {},
    watchdog: {},
  }
  const clone = x => JSON.parse(JSON.stringify(x))

  let focusedEl = null
  const akNodes = []
  const sandbox = {
    Date: { now: () => now },
    ORCH_UNREACHABLE: false,
    cur: clone(initialData),
    window: {
      ORCH: clone(initialData),
      addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn) },
    },
    mUn,
    byAk(ak) {
      if (!ak) return null
      return akNodes.find(n => n.getAttribute('data-ak') === ak) || null
    },
    render() {
      renderCount++
      // Verify real render() reads cur even while window.ORCH is null during poll()
      if (!sandbox.cur) throw new Error('render saw blank cur')
      if (sandbox.cur.tasks) {
        sandbox.cur.tasks.forEach(t => { if (t.column === 'in_progress') t.column = 'progress' })
      }
    },
    tickAge() {
      tickCount++
      if (sandbox.cur) mAge.textContent = 'updated ' + Math.round((now - sandbox.cur.generatedAt) / 1000) + ' s ago'
    },
    setInterval(fn, ms) { intervals.push({ fn, ms }); return nextTid++ },
    setTimeout(fn, ms) { const id = nextTid++; timeouts.set(id, { fn, at: now + ms }); return id },
    clearTimeout(id) { timeouts.delete(id) },
    document: {
      hidden: false,
      activeElement: null,
      querySelector() { throw new Error('querySelector should not be called for data-ak') },
      querySelectorAll() { return akNodes },
      addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn) },
      createElement(tag) {
        return {
          tag,
          src: '',
          onload: null,
          onerror: null,
          removed: false,
          remove() { this.removed = true },
        }
      },
      head: {
        appendChild(s) { appendedScripts.push(s) },
      },
    },
  }
  vm.runInNewContext(pollBlock[1], sandbox)

  ok(renderCount === 1, 'initial render runs once')
  ok(intervals.length === 1 && intervals[0].ms > 0 && intervals[0].ms <= 2000, `poll interval <= 2000 ms (got ${intervals[0] && intervals[0].ms})`)
  ok(Array.isArray(docListeners.visibilitychange) && docListeners.visibilitychange.length === 1, 'visibilitychange listener registered')
  ok(Array.isArray(winListeners.focus) && winListeners.focus.length === 1, 'focus listener registered')

  // 1. Change-aware rendering: same state with newer generatedAt & window.end inside SAME minute skips render()
  now = 105_000
  intervals[0].fn()
  ok(appendedScripts.length === 1, 'poll appends script tag')
  ok(/status\.js\?t=\d+&n=1$/.test(appendedScripts[0].src), `poll src has monotonic &n=1 (${appendedScripts[0].src})`)
  ok(sandbox.window.ORCH === null, 'window.ORCH cleared to null sentinel before load')
  // Concurrent poll while busy is ignored; cur remains intact while window.ORCH === null
  intervals[0].fn()
  ok(appendedScripts.length === 1, 'busy prevents concurrent script tag')
  ok(sandbox.cur && sandbox.cur.tasks[0].id === 'T1', 'cur keeps active snapshot while window.ORCH === null')
  sandbox.tickAge()
  sandbox.render()
  ok(renderCount === 2, 'cur lets render() and tickAge() work while window.ORCH === null')
  const sameState = clone(initialData)
  sameState.generatedAt = 105_000
  sameState.window = { start: 105_000 - 3600_000, end: 105_000 }
  sandbox.window.ORCH = sameState
  const ticksBefore = tickCount
  appendedScripts.at(-1).onload()
  ok(renderCount === 2, 'identical state within same minute skips redundant render() DOM rebuild')
  ok(tickCount === ticksBefore + 1 && mAge.textContent === 'updated 0 s ago', 'fresh generatedAt immediately updates freshness badge')
  ok(mUn.hidden === true && appendedScripts.at(-1).removed === true, 'script cleaned up and reachable')

  // 1b. 1-minute window.end rollover triggers render() even if tasks/agents/events are unchanged
  const minSame = clone(sameState)
  minSame.window = { start: 119_000 - 3600_000, end: 119_000 } // still Math.floor(119_000/60000) === 1
  ok(sandbox.stateSig(minSame) === sandbox.stateSig(sameState), 'stateSig unchanged within same minute')
  now = 120_000
  intervals[0].fn()
  const minRoll = clone(sameState)
  minRoll.generatedAt = 120_000
  minRoll.window = { start: 120_000 - 3600_000, end: 120_000 } // Math.floor(120_000/60000) === 2
  ok(sandbox.stateSig(minRoll) !== sandbox.stateSig(sameState), 'stateSig changes across 1-minute window.end rollover')
  sandbox.window.ORCH = minRoll
  appendedScripts.at(-1).onload()
  ok(renderCount === 3, '1-minute window.end rollover triggers render()')

  // 2. State change triggers render() + safe refocus with quoted/backslash data-ak
  const quotedAk = 'bar:T1:impl "a"\\b@1000'
  const akTarget = { dataset: { ak: quotedAk }, getAttribute(k) { return k === 'data-ak' ? quotedAk : null }, focus() { focusedEl = this } }
  akNodes.push(akTarget)
  sandbox.document.activeElement = { dataset: { ak: quotedAk } }
  now = 122_000
  intervals[0].fn()
  const changed = clone(minRoll)
  changed.generatedAt = 122_000
  changed.tasks[0].column = 'in_progress'
  sandbox.window.ORCH = changed
  appendedScripts.at(-1).onload()
  ok(renderCount === 4, 'changed task state triggers render()')
  ok(focusedEl === akTarget, 'quoted/backslash data-ak refocuses without throwing SyntaxError')
  sandbox.document.activeElement = null

  // 3. Parse error / truncated file (onload runs with window.ORCH still null): restores prev, marks unreachable, no crash
  now = 124_000
  intervals[0].fn()
  ok(sandbox.window.ORCH === null, 'sentinel cleared before parse-error load')
  appendedScripts.at(-1).onload()
  ok(sandbox.window.ORCH && sandbox.window.ORCH.tasks[0].id === 'T1', 'parse error restores previous window.ORCH')
  ok(mUn.hidden === false, 'parse error marks status.js unreachable')
  ok(sandbox.ORCH_UNREACHABLE === true, 'parse error sets ORCH_UNREACHABLE = true')
  ok(renderCount === 4, 'parse error does not wipe/rebuild DOM')

  // 4. Busy watchdog recovery & monotonic generation guard against late script callback
  now = 126_000
  intervals[0].fn()
  const hungScript = appendedScripts.at(-1)
  const hungOnload = hungScript.onload
  const hungOnerror = hungScript.onerror
  ok(/&n=5$/.test(hungScript.src), `hung script got monotonic seq (${hungScript.src})`)
  ok(timeouts.size === 1, 'watchdog timeout scheduled for hung script')
  // Advance past 4000 ms and fire watchdog timeout
  now += 4000
  for (const [id, t] of [...timeouts.entries()]) {
    if (t.at <= now) { timeouts.delete(id); t.fn() }
  }
  ok(hungScript.removed === true, 'watchdog removes stalled script tag')
  ok(hungScript.onload === null && hungScript.onerror === null, 'watchdog detaches late callbacks')
  ok(sandbox.window.ORCH && sandbox.window.ORCH.tasks[0].id === 'T1', 'watchdog restores previous window.ORCH')
  ok(mUn.hidden === false, 'watchdog marks unreachable when stalled')
  ok(sandbox.ORCH_UNREACHABLE === true, 'watchdog sets ORCH_UNREACHABLE = true')

  // Polling is un-wedged! visibilitychange (hidden=true ignored, hidden=false triggers) and focus trigger poll()
  sandbox.document.hidden = true
  docListeners.visibilitychange[0]()
  ok(appendedScripts.length === 5, 'visibilitychange while hidden=true does not poll')
  sandbox.document.hidden = false
  docListeners.visibilitychange[0]()
  ok(appendedScripts.length === 6, 'visibilitychange to visible triggers immediate poll() after watchdog recovery')
  ok(/&n=6$/.test(appendedScripts.at(-1).src), `next poll increments monotonic seq (${appendedScripts.at(-1).src})`)
  // Simulate late callback from hung poll #5 firing while poll #6 is active (even if callback wasn't nulled)
  if (hungOnload) hungOnload()
  if (hungOnerror) hungOnerror()
  ok(sandbox.window.ORCH === null, 'late hung script callback cannot clobber subsequent active poll')
  const recovered = clone(minRoll)
  recovered.tasks[0].column = 'in_progress'
  recovered.generatedAt = 130_000
  sandbox.window.ORCH = recovered
  appendedScripts.at(-1).onload()
  ok(mUn.hidden === true && renderCount === 4, 'recovered identical state clears unreachable without extra DOM rebuild')
  ok(sandbox.ORCH_UNREACHABLE === false, 'poll recovery clears ORCH_UNREACHABLE = false')
  winListeners.focus[0]()
  ok(appendedScripts.length === 7, 'window focus triggers immediate poll()')
  appendedScripts.at(-1).onerror()
  ok(mUn.hidden === false && sandbox.window.ORCH && sandbox.window.ORCH.tasks[0].id === 'T1', 'onerror restores prev and clears busy')
  ok(sandbox.ORCH_UNREACHABLE === true, 'onerror sets ORCH_UNREACHABLE = true')
}
if (failed) { console.log(`${failed} poll check(s) failed`); process.exit(1) }
console.log('page: polling, watchdog, change-detection and parse-error checks passed')
JS

# Real closure cur snapshot (zoom, findAgent, tickAge, resize, byAk) verified directly on orch-dashboard.html source
node - "$dash/orch-dashboard.html" <<'JS'
const fs = require('fs')
const page = fs.readFileSync(process.argv[2], 'utf8')
let failed = 0
const ok = (cond, what) => { if (!cond) { failed++; console.log('FAIL', what) } }

ok(/var cur=window\.ORCH;/.test(page), 'page stores active snapshot in closure var cur')
ok(/function findAgent\(name\)\{\s*var O=cur\|\|/.test(page), 'findAgent reads closure var cur')
ok(/function tickAge\(\)\{var O=cur;/.test(page), 'tickAge reads closure var cur')
ok(/function render\(\)\{\s*if\(!cur\)return;\s*var O=norm\(cur\)/.test(page), 'render reads closure var cur')
ok(/function byAk\(ak\)\{[\s\S]*?getAttribute\("data-ak"\)===ak/.test(page), 'byAk compares getAttribute("data-ak") without selector interpolation')
ok(!/querySelector\(['"]\[data-ak=/.test(page), 'no unsafe querySelector("[data-ak=...") remains')
const byAkMatch = /(function byAk\(ak\)\{[\s\S]*?\})\s*function refocus/.exec(page)
ok(byAkMatch, 'byAk helper extracted from page')
if (byAkMatch) {
  let focused = null
  const special = 'bar:T1:agent "q"\\x@123'
  const el = { getAttribute(k) { return k === 'data-ak' ? special : null }, focus() { focused = this } }
  const fn = new Function('document', `${byAkMatch[1]}; return byAk`)({ querySelectorAll() { return [el] } })
  ok(fn(special) === el, 'real byAk matches special chars (" and \\) without throwing SyntaxError')
  ok(fn('missing') === null, 'real byAk returns null on miss')
}
if (failed) { console.log(`${failed} closure/selector check(s) failed`); process.exit(1) }
console.log('page: closure cur & safe data-ak selector checks passed')
JS

page="$dash/orch-dashboard.html"
grep -qF '<script src="status.js"></script>' "$page" && grep -qF '<script src="scale.js"></script>' "$page" ||
    { echo "dashboard.sh: the page does not load status.js and scale.js by <script src>"; exit 1; }
if grep -Eq 'https?://' "$page"; then echo "dashboard.sh: the page names an http(s) resource"; exit 1; fi
if grep -Eq 'type="module"|fetch\(|XMLHttpRequest|import\(' "$page"; then echo "dashboard.sh: the page uses a module, fetch or XHR"; exit 1; fi
grep -qF 'status.js unreachable' "$page" || { echo "dashboard.sh: the page lost the unreachable note"; exit 1; }
if grep -qF 'mockPast' "$page"; then echo "dashboard.sh: the mock data is back in the page"; exit 1; fi
grep -qF 's.src="status.js?t="+Date.now()+"&n="+seq;' "$page" && grep -qF 'setInterval(poll,1500);' "$page" ||
    { echo "dashboard.sh: the page does not re-read status.js every 1.5 s"; exit 1; }
node -e '
  global.window = {}; require(process.argv[1]); const O = window.ORCH
  const need = ["tasks", "agents", "events"].filter(k => !(Array.isArray(O[k]) && O[k].length))
  if (need.length || !O.window || !O.usage || !O.watchdog) { console.log("status.sample.js lacks " + need.join(" ")); process.exit(1) }
' "$dash/status.sample.js"
# Relay workers rendering: role: "relay", status: "waiting" (ask_boss), status: "failed", timeline bars, cards, and detail drawer
node - "$dash/scale.js" "$dash/orch-dashboard.html" <<'JS'
const fs = require('fs')
const vm = require('vm')
const S = require(process.argv[2])
const page = fs.readFileSync(process.argv[3], 'utf8')
let failed = 0
const ok = (cond, what) => { if (!cond) { failed++; console.log('FAIL', what) } }

const scriptMatch = /<script src="scale\.js"><\/script>\s*<script>([\s\S]*?)<\/script>/.exec(page)
ok(scriptMatch, 'inline dashboard script extracted')
if (scriptMatch) {
  function makeNode(tag, id) {
    const listeners = {}
    const classes = new Set()
    const attrs = {}
    const node = {
      tagName: tag.toUpperCase(),
      id: id || '',
      children: [],
      dataset: {},
      style: {
        setProperty(k, v) { this[k] = v },
      },
      hidden: false,
      tabIndex: -1,
      title: '',
      clientWidth: 1000,
      scrollLeft: 0,
      scrollTop: 0,
      offsetTop: 0,
      classList: {
        add(c) { String(c).split(/\s+/).filter(Boolean).forEach(x => classes.add(x)) },
        remove(c) { String(c).split(/\s+/).filter(Boolean).forEach(x => classes.delete(x)) },
        toggle(c, f) { if (f) classes.add(c); else classes.delete(c) },
        contains(c) { return classes.has(c) },
      },
      get className() { return [...classes].join(' ') },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)) },
      _text: '',
      get textContent() {
        if (this.children.length === 0) return this._text
        return this.children.map(c => c.textContent).join('')
      },
      set textContent(v) { this.children = []; this._text = v == null ? '' : String(v) },
      appendChild(ch) { this.children.push(ch); return ch },
      setAttribute(k, v) { attrs[k] = String(v); if (k === 'data-ak') this.dataset.ak = String(v) },
      getAttribute(k) { if (k === 'data-ak' && this.dataset.ak != null) return this.dataset.ak; return attrs[k] ?? null },
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn) },
      click() { (listeners.click || []).forEach(fn => fn({ preventDefault() {} })) },
      focus() {},
      remove() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 56 } },
      querySelectorAll() { return [] },
    }
    return node
  }
  const byId = {}
  for (const id of ['hdr', 'wlbl', 'mm', 'ctl', 'bnow', 'gw', 'gantt', 'legend', 'btog', 'bcnt', 'board', 'events', 'ov', 'otitle', 'oclose', 'agents', 'dt', 'dbd', 'detail', 'dname', 'dtclose', 'dinfo', 'evn', 'evwrap', 'aev']) {
    byId[id] = makeNode('div', id)
  }
  const NOW = 1_800_000_000_000
  const orchData = {
    mock: false,
    generatedAt: NOW,
    repo: 'junk-drawer',
    branch: 'main',
    window: { start: NOW - 3 * 3600_000, end: NOW },
    tasks: [],
    agents: [
      {
        id: 'job_1', name: 'audit-auth', role: 'relay', model: 'coder-35b', status: 'running',
        lastStep: 'Scanning middleware', startedAt: NOW - 120_000, endedAt: null, tokens: 18400, ctx: '18k',
        lastCallSec: 5, worktree: '/repo', source: 'relay',
        events: [
          { t: NOW - 5_000, text: 'rg auth src/ (exit 0)', kind: 'pass' },
          { t: NOW - 15_000, text: 'npm test (exit 1)', kind: 'fail' },
        ],
      },
      {
        id: 'job_2', name: 'job_2', role: 'relay', model: 'openai-compat', status: 'waiting',
        lastStep: 'ask_boss: Drop legacy table?', startedAt: NOW - 240_000, endedAt: null, tokens: 9200, ctx: '9k',
        lastCallSec: 20, worktree: '/repo/.worktrees/T2', source: 'relay', events: [],
      },
      {
        id: 'job_3', name: 'cancelled-job', role: 'relay', model: 'relay', status: 'failed',
        lastStep: 'step 2', startedAt: NOW - 300_000, endedAt: NOW - 180_000, tokens: 3200, ctx: '3k',
        lastCallSec: 180, worktree: '/repo', deadNote: 'Cancelled by user', source: 'relay', events: [],
      },
    ],
    events: [],
    usage: {},
    watchdog: {},
  }
  const win = {
    ORCH: orchData,
    OrchScale: S,
    addEventListener() {},
  }
  const doc = {
    hidden: false,
    activeElement: null,
    body: makeNode('body'),
    head: makeNode('head'),
    documentElement: makeNode('html'),
    getElementById(id) { return byId[id] || null },
    createElement(tag) { return makeNode(tag) },
    createTextNode(txt) { return { textContent: String(txt), children: [] } },
    querySelectorAll() { return [] },
    addEventListener() {},
  }
  const sandbox = {
    window: win,
    document: doc,
    OrchScale: S,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Number,
    String,
    isFinite,
    parseFloat,
    getComputedStyle() { return { getPropertyValue() { return '220' } } },
    localStorage: { getItem() { return null }, setItem() {} },
    setInterval() { return 1 },
    setTimeout() { return 1 },
    clearTimeout() {},
  }
  vm.runInNewContext(scriptMatch[1], sandbox)

  function walk(node, pred, out = []) {
    if (!node) return out
    if (pred(node)) out.push(node)
    for (const ch of node.children || []) walk(ch, pred, out)
    return out
  }

  ok(byId.hdr.textContent.includes('1 running') && byId.hdr.textContent.includes('1 waiting') && byId.hdr.textContent.includes('1 dead'),
    `header shows running, waiting, and dead/failed counts (${byId.hdr.textContent})`)
  ok(byId.otitle.textContent.includes('1 waiting'), `overlay title shows waiting count (${byId.otitle.textContent})`)

  // Timeline renders relay rows & bars even with no orch tasks
  const relayBars = walk(byId.gantt, n => n.classList && n.classList.contains('bar'))
  ok(relayBars.length === 3, `gantt renders 3 relay timeline bars (got ${relayBars.length})`)
  ok(relayBars.some(b => b.classList.contains('relay') && b.classList.contains('live')), 'running relay bar has .relay.live')
  ok(relayBars.some(b => b.classList.contains('relay-wait') && b.classList.contains('live')), 'waiting relay bar has .relay-wait.live')
  ok(relayBars.some(b => b.classList.contains('dead')), 'failed relay bar has .dead')
  ok(!byId.gantt.textContent.includes('no tasks in the store'), 'relay rows suppress empty timeline placeholder')

  // Agents overlay cards
  const cards = walk(byId.agents, n => n.classList && n.classList.contains('agent'))
  ok(cards.length === 3, `agents overlay renders 3 relay cards (got ${cards.length})`)
  const runCard = cards.find(c => c.textContent.includes('audit-auth'))
  const waitCard = cards.find(c => c.textContent.includes('job_2'))
  const failCard = cards.find(c => c.textContent.includes('cancelled-job'))
  ok(runCard && runCard.classList.contains('relay') && walk(runCard, n => n.classList && n.classList.contains('rbadge') && n.classList.contains('relay')).length === 1, 'running relay card has .rbadge.relay')
  ok(runCard && runCard.textContent.includes('coder-35b') && runCard.textContent.includes('18k'), 'running relay card shows model and tokens')
  ok(waitCard && waitCard.classList.contains('waiting') && waitCard.textContent.includes('ask_boss') && waitCard.textContent.includes('Drop legacy table?'), 'waiting relay card shows amber ask_boss badge and question')
  ok(failCard && failCard.classList.contains('failed') && failCard.textContent.includes('✖ failed') && failCard.textContent.includes('Cancelled by user') && !failCard.textContent.includes('SendMessage resumes'), 'failed relay card shows ✖ failed + deadNote without SendMessage hint')

  // Clicking relay card opens detail drawer with model, duration, tokens, and tool_calls events
  runCard.click()
  ok(byId.dt.classList.contains('open'), 'clicking relay card opens detail drawer')
  ok(byId.dname.textContent === 'audit-auth', `detail drawer title is audit-auth (${byId.dname.textContent})`)
  ok(byId.dinfo.textContent.includes('coder-35b') && byId.dinfo.textContent.includes('18400 tok') && byId.dinfo.textContent.includes('2 m'), `detail drawer shows model, tokens, and elapsed duration (${byId.dinfo.textContent})`)
  ok(byId.aev.children.length === 2 && byId.aev.textContent.includes('rg auth src/ (exit 0)') && byId.aev.textContent.includes('npm test (exit 1)'), `detail drawer renders tool_calls events (${byId.aev.textContent})`)
}
if (failed) { console.log(`${failed} relay rendering check(s) failed`); process.exit(1) }
console.log('page: relay workers rendering checks passed')
JS


# ADHOC-6: a done task with no phases draws no forecast bar and no ETA, counts as finished at NOW for its dependents,
# and an empty events list says why it is empty. Tasks with phases and non-done tasks render as before.
node - "$dash/scale.js" "$dash/orch-dashboard.html" <<'JS'
const fs = require('fs')
const vm = require('vm')
const S = require(process.argv[2])
const page = fs.readFileSync(process.argv[3], 'utf8')
let failed = 0
const ok = (cond, what) => { if (!cond) { failed++; console.log('FAIL', what) } }

const scriptMatch = /<script src="scale\.js"><\/script>\s*<script>([\s\S]*?)<\/script>/.exec(page)
ok(scriptMatch, 'inline dashboard script extracted')
if (scriptMatch) {
  function makeNode(tag, id) {
    const listeners = {}, classes = new Set(), attrs = {}
    return {
      tagName: tag.toUpperCase(), id: id || '', children: [], dataset: {},
      style: { setProperty(k, v) { this[k] = v } }, hidden: false, tabIndex: -1, title: '',
      clientWidth: 1000, scrollLeft: 0, scrollTop: 0, offsetTop: 0,
      classList: {
        add(c) { String(c).split(/\s+/).filter(Boolean).forEach(x => classes.add(x)) },
        remove(c) { String(c).split(/\s+/).filter(Boolean).forEach(x => classes.delete(x)) },
        toggle(c, f) { if (f) classes.add(c); else classes.delete(c) },
        contains(c) { return classes.has(c) },
      },
      get className() { return [...classes].join(' ') },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(x => classes.add(x)) },
      _text: '',
      get textContent() { return this.children.length === 0 ? this._text : this.children.map(c => c.textContent).join('') },
      set textContent(v) { this.children = []; this._text = v == null ? '' : String(v) },
      appendChild(ch) { this.children.push(ch); return ch },
      setAttribute(k, v) { attrs[k] = String(v); if (k === 'data-ak') this.dataset.ak = String(v) },
      getAttribute(k) { if (k === 'data-ak' && this.dataset.ak != null) return this.dataset.ak; return attrs[k] ?? null },
      addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn) },
      click() { (listeners.click || []).forEach(fn => fn({ preventDefault() {} })) },
      focus() {}, remove() {}, getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 56 } },
      querySelectorAll() { return [] },
    }
  }
  function walk(node, pred, out = []) {
    if (!node) return out
    if (pred(node)) out.push(node)
    for (const ch of node.children || []) walk(ch, pred, out)
    return out
  }
  function runDashboard(initialOrch) {
    const ids = {}
    for (const id of ['hdr', 'wlbl', 'mm', 'ctl', 'bnow', 'gw', 'gantt', 'legend', 'btog', 'bcnt', 'board', 'events', 'ov', 'otitle', 'oclose', 'agents', 'dt', 'dbd', 'detail', 'dname', 'dtclose', 'dinfo', 'evn', 'evwrap', 'aev']) ids[id] = makeNode('div', id)
    const scripts = []
    let pollFn = null
    const w = { OrchScale: S, addEventListener() {} }
    if (initialOrch !== undefined) w.ORCH = initialOrch
    const head = makeNode('head')
    head.appendChild = ch => { scripts.push(ch); return ch }
    const d = {
      hidden: false, activeElement: null, body: makeNode('body'), head, documentElement: makeNode('html'),
      getElementById(id) { return ids[id] || null }, createElement(tag) { return makeNode(tag) },
      createTextNode(txt) { return { textContent: String(txt), children: [] } }, querySelectorAll() { return [] }, addEventListener() {},
    }
    const sb = {
      window: w, document: d, OrchScale: S, Date, Math, JSON, Object, Array, Number, String, isFinite, parseFloat,
      getComputedStyle() { return { getPropertyValue() { return '220' } } },
      localStorage: { getItem() { return null }, setItem() {} },
      setInterval(fn) { pollFn = fn; return 1 }, setTimeout() { return 1 }, clearTimeout() {},
    }
    vm.runInNewContext(scriptMatch[1], sb)
    return { byId: ids, win: w, scripts, poll: () => pollFn && pollFn() }
  }
  const NOW = 1_800_000_000_000
  const orchData = {
    mock: false, generatedAt: NOW, repo: 'junk-drawer', branch: 'main',
    window: { start: NOW - 3 * 3600_000, end: NOW },
    tasks: [
      { id: 'T1', title: 'done no phases', column: 'done' },
      { id: 'T2', title: 'done no phases dep', column: 'done', deps: ['T1'] },
      { id: 'T3', title: 'todo dependent', column: 'todo', deps: ['T2'] },
      { id: 'T4', title: 'done with phases', column: 'done', phases: [
        { agent: 'a', model: 'm', kind: 'implement', start: NOW - 120_000, end: NOW - 60_000, ctx: '1k' },
        { agent: 'b', model: 'm', kind: 'verify', start: NOW - 60_000, end: NOW - 30_000, ctx: '1k' } ] },
      { id: 'T5', title: 'todo no phases', column: 'todo' },
      { id: 'T6', title: 'progress no phases', column: 'progress' },
      { id: 'T7', title: 'verify no phases', column: 'verify' },
    ],
    agents: [], events: [], usage: {}, watchdog: {},
  }
  const { byId } = runDashboard(orchData)
  const rows = walk(byId.gantt, n => n.classList && n.classList.contains('g-row') && n.dataset && n.dataset.id)
  const row = id => rows.find(r => r.dataset.id === id)
  const bars = r => walk(r, n => n.classList && n.classList.contains('bar'))
  const planBars = r => bars(r).filter(b => b.classList.contains('plan'))
  const eta = r => { const m = /ETA ~/.exec(r.textContent); return m ? m[0] : null }
  const left = b => parseFloat(b.style.left)

  // AC1: done with no phases draws no bar and no ETA
  for (const id of ['T1', 'T2']) {
    const r = row(id)
    ok(r, `row ${id} rendered`)
    ok(r && bars(r).length === 0, `${id}: done with no phases draws no bar (got ${r ? bars(r).length : 'no row'})`)
    ok(r && planBars(r).length === 0, `${id}: done with no phases draws no forecast bar`)
    ok(r && eta(r) === null, `${id}: done with no phases shows no ETA label`)
  }
  // AC2: a done task finishes at NOW, so its dependent is not pushed later
  const t3 = row('T3'), t5 = row('T5')
  ok(t3 && t5, 'dependent and plain todo rows rendered')
  ok(t3 && t5 && planBars(t3).length === 2 && planBars(t5).length === 2, 'todo tasks keep their two forecast bars')
  ok(t3 && t5 && Math.abs(left(planBars(t3)[0]) - left(planBars(t5)[0])) < 0.01,
    `AC2: dependent of a done task starts at NOW like a plain todo (${t3 && left(planBars(t3)[0])} vs ${t5 && left(planBars(t5)[0])})`)
  // AC4: a done task with phases keeps its phase bars and no ETA; non-done tasks keep forecast bars and ETA
  const t4 = row('T4')
  ok(t4 && bars(t4).length === 2 && planBars(t4).length === 0 && eta(t4) === null,
    `AC4: done with phases keeps its two phase bars, no forecast bar, no ETA (${t4 && bars(t4).length} bars, ${t4 && eta(t4)})`)
  ok(t5 && eta(t5) !== null, 'AC4: a todo task still shows an ETA label')
  // M9: progress and verify tasks without phases still get forecast bars and ETA
  for (const id of ['T6', 'T7']) {
    const r = row(id)
    ok(r, `row ${id} rendered`)
    ok(r && planBars(r).length === 2 && eta(r) !== null,
      `${id}: non-done task without phases keeps two forecast bars and ETA (${r && planBars(r).length} plan bars, ${r && eta(r)})`)
  }
  // AC3 / M8: reachable empty events list renders li.none naming the hooks module
  ok(byId.events.children.length === 1 && byId.events.children[0].tagName === 'LI' && byId.events.children[0].className === 'none',
    `M8: reachable empty events renders single li.none (${byId.events.children.map(c => c.tagName + '.' + c.className).join(',')})`)
  ok(byId.events.textContent === 'no events recorded: hooks module not loaded',
    `AC3: empty events state names the hooks module (${byId.events.textContent})`)

  // M6 / recovery transition: initial unreachable omits hooks module note, and poll() recovery updates #events
  const un = runDashboard(undefined)
  const mUnEl = walk(un.byId.hdr, n => n.textContent === 'status.js unreachable')[0]
  ok(mUnEl && mUnEl.hidden === false, 'unreachable initial load shows status.js unreachable badge')
  ok(un.byId.events.children.length === 1 && un.byId.events.children[0].tagName === 'LI' && un.byId.events.children[0].className === 'none',
    `M8: unreachable empty events renders single li.none (${un.byId.events.children.map(c => c.tagName + '.' + c.className).join(',')})`)
  ok(un.byId.events.textContent === 'no events recorded',
    `M6: unreachable empty events omits hooks module suffix (${un.byId.events.textContent})`)
  un.poll()
  ok(un.scripts.length === 1, 'unreachable page polls for status.js')
  un.win.ORCH = { mock: false, generatedAt: NOW, repo: 'junk-drawer', branch: 'main', window: { start: NOW - 3 * 3600_000, end: NOW }, tasks: [], agents: [], events: [], usage: {}, watchdog: {} }
  un.scripts.at(-1).onload()
  ok(mUnEl && mUnEl.hidden === true, 'poll recovery hides status.js unreachable badge')
  ok(un.byId.events.children.length === 1 && un.byId.events.children[0].className === 'none' && un.byId.events.textContent === 'no events recorded: hooks module not loaded',
    `recovery: poll loading valid status.js with events: [] switches #events to hooks module message (${un.byId.events.textContent})`)

  // M7: non-empty events renders event items and no li.none / empty-state message
  const evDash = runDashboard({
    mock: false, generatedAt: NOW, repo: 'junk-drawer', branch: 'main',
    window: { start: NOW - 3 * 3600_000, end: NOW },
    tasks: [], agents: [],
    events: [
      { t: NOW - 60_000, kind: 'pass', text: 'T1 verified' },
      { t: NOW - 30_000, kind: 'fail', text: 'T2 retry' },
    ],
    usage: {}, watchdog: {},
  })
  ok(evDash.byId.events.children.length === 2, `M7: non-empty events renders 2 items (got ${evDash.byId.events.children.length})`)
  ok(evDash.byId.events.children.every(li => !li.classList.contains('none')), 'M7: non-empty events renders no li.none')
  ok(!evDash.byId.events.textContent.includes('no events recorded'), 'M7: non-empty events omits empty-state text')
  ok(evDash.byId.events.textContent.includes('T1 verified') && evDash.byId.events.textContent.includes('T2 retry') &&
    evDash.byId.events.children[0].className === 'pass' && evDash.byId.events.children[1].className === 'fail',
    `M7: non-empty events renders event text and kind classes (${evDash.byId.events.textContent})`)
}
if (failed) { console.log(`${failed} done-without-phases check(s) failed`); process.exit(1) }
console.log('page: done-without-phases and empty-events checks passed')
JS

echo "dashboard tests passed"
