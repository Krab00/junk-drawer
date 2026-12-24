# junkd

One plugin for six tools and the frame over them. Every command is a skill of junkd, so on Claude Code each is
`/junkd:<name>`:

| Command | Does |
|---|---|
| `/junkd:handoff` | Save a handoff of the session to disk and print its short id (`panel`, `auto [prompt]`, `off` drive the auto loop on Claude Code) |
| `/junkd:handon [id]` | Resume a handoff in a fresh session (the newest without an id) |
| `/junkd:ahandoff [start [prompt] \| status \| answer \| pause \| resume \| stop \| off \| panel \| web]` | Arm and control the 24/7 auto handoff loop: context-threshold rotation (`handoff` → `handon`) and 5h rate-limit sleep/resume via hooks module (Claude Code) or detached `ahandoff-run`/`ahandoff-ctl` factory supervisor + `junkd-web` Tab 2 (Antigravity CLI) |
| `/junkd:orch …` | The orchestration loop: tasks, implementer and verifier subagents, evidence gates, draft PRs (`panel` opens its settings pane) |
| `/junkd:dashboard [close]` | Open the orch dashboard, a local HTML page with the task board, the agents' timeline and the recent events; `close` stops its writes (`/junkd:orch dashboard` too) |
| `/junkd:orch-init` | Write the project's `.orch/config.md` once, before the first `/junkd:orch` |
| `/junkd:direction [<spec>…] [--since <ref>] [--head <ref>]` | Score the code against the spec files `.orch/config.md` names; one decision per gap: change code or update spec |
| `/junkd:tldr [N \| on \| off \| status]` | Summarize the last substantive reply in at most N sentences, or keep every reply terse |
| `/junkd:ctx-limit [<tokens> \| on \| off \| status \| action <m> \| cmd <shell>]` | A context-size limit a per-prompt hook enforces: block, warn, or run a command |
| `/junkd:ctx-tokens` | How full the context is, from the session transcript |
| `/junkd:statusline [on \| off \| status]` | The colored status line in settings.json, a switch per segment; no argument toggles its pane (Claude Code only) |
| `/junkd:tools [agents \| tools \| mcp \| skills]` | Open or close the tools pane: this session's agents over the repo's worktrees, and the tools, MCP servers and skills it used (Claude Code only) |
| `/junkd:task-draft <id> [input] [--unattended]` | Turn a task into a reviewed EGM spec (the `egm` plugin) and an orch task file; with `egm_models` on, first check that the lowest class of the model registry understands it; off until `egm_enabled` on Claude Code ([egm](#egm)) |
| `/junkd:explain <topic>` | Explain a topic from the repo in the format that fits: a slider page for parameters, a Mermaid diagram for structure or flow, STE text otherwise |
| `/junkd:deep-research <question>` | Research a broad question with parallel research sub-agents, check the key facts against primary sources, and write one cited report (`.orch/research/` when the repo has `.orch/`, else in the reply) |
| `/junkd:security-audit [full\|last] [--budget N] [--from <ref>] [--severity <s>] [<path>...]` | Audit the whole repo in parallel units (`full`) or only the changes since the committed checkpoint (`last`) with the `security-auditor` role; `bin/security-gate` gives the verdict, the report stays local in `.orch/security/runs/` ([security-audit](#security-audit)) |
| `/junkd:junkd` (`/junkd` where the host resolves it) | Open or close the junkd set of panes (Claude Code only) |

On Antigravity CLI (`agy`) the same seventeen skills answer as `/junkd:<name>` (`/junkd:junkd`, `/junkd:handoff`, `/junkd:handon`, `/junkd:ahandoff`,
`/junkd:orch`, `/junkd:orch-init`, `/junkd:direction`, `/junkd:tldr`, `/junkd:ctx-limit`, `/junkd:ctx-tokens`, `/junkd:statusline`, `/junkd:tools`, `/junkd:explain`,
`/junkd:dashboard`, `/junkd:task-draft`, `/junkd:deep-research`, `/junkd:security-audit`; and `/junk-drawer:junk-drawer` for the catalog), installed as a dereferenced native package via `bin/agy-plugin.sh` with 11 converted
`agents/*.md` roles, root `hooks.json` (`orch-agy-hook`, `tldr-hook`, `ctx-limit-hook`), `statusline-setup --agy`, the
detached 24/7 `ahandoff` factory, `core_output_style: "off"` by default, and the Duet UI (`/junkd:junkd` TUI arrow menu +
`/junkd:junkd web` 6-tab `127.0.0.1` panel with automatic SSH tunnel fallback). On Codex the skills answer as `$junkd:handoff`, `$junkd:orch`, `$junkd:tldr`, `$junkd:ctx-limit`… (bare names also work when resolved uniquely), on Kimi
Code as `/skill:<name>`, on OpenCode through the `skill` tool or the `/<name>` wrappers `bin/opencode-commands.sh`
generates. The hooks module (Claude Code only) adds the in-session auto handoff loop, the TSX panes and `$.junkd` for other mods; the skills, the `bin/` helpers and the shell/Python hooks
work across hosts.

handoff, orch, tldr, ctx-limit, ctx-tokens and statusline were six plugins before; see [Moving from the handoff,
orch, tldr, ctx-limit, ctx-tokens and statusline
plugins](#moving-from-the-handoff-orch-tldr-ctx-limit-ctx-tokens-and-statusline-plugins).

## Install

```text
/plugin marketplace add Krab00/junk-drawer
/plugin install junkd@junk-drawer
```

Antigravity CLI (`agy`): run `bin/agy-plugin.sh --validate` from a clone to build and install `junkd` and `junk-drawer`
into `${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}`, `plugins/junkd/bin/statusline-setup --agy on` to wire the
status line into `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/settings.json`, and
`plugins/junkd/bin/junkd-doctor --agy` to verify the installation. Codex: `codex plugin add junkd@junk-drawer`; after an update of a local marketplace, re-run that command
(`codex plugin marketplace upgrade` refreshes only a Git marketplace). Kimi Code installs from a clone, in the TUI:
`/plugins marketplace /abs/path/to/junk-drawer/kimi-marketplace.json`, choose junkd in the picker, then "Trust and
install" (a GitHub URL and a bare `/plugins install junkd` do not work). OpenCode: `npx skills add Krab00/junk-drawer
-a opencode` (or a local path), then `bin/opencode-commands.sh` for the `/<name>` commands. The root
[README](../../README.md) has the details per host.

### Develop from a checkout

Install junkd from a local clone, as a directory marketplace, so the hooks module, the shell hooks and the
`junkd:<role>` agent types run from your working tree:

```text
/plugin marketplace add /abs/path/to/junk-drawer
/plugin install junkd@junk-drawer
/reload-plugins
```

A directory-source plugin loads in place from `/abs/path/to/junk-drawer/plugins/junkd`: an edit there takes effect at
the next session start or `/reload-plugins`, and switching the checkout's branch changes what runs. Where
`junk-drawer` was added from GitHub before, the `marketplace add` re-points it at the folder (the plugins already
installed from it follow), and `claude plugin update junkd@junk-drawer` records the checkout's version. The
`--plugin-dir` flag is not needed. A `--plugin-dir` session next to an installed copy keeps its rows under
`junkd@inline`, the installed one under `junkd@junk-drawer`: the status line reads the entry its command names (see
[statusline](#which-pluginconfigs-entry-the-key)); the pane warns when both exist. Both are named `junkd`, and a
session runs one mod of that name: with `--plugin-dir` it is the folder you pass (on 2.1.305, `/plugin` lists
`1 mod active · junkd` with the marketplace copy installed and enabled), so an old marketplace copy such as 0.4.0
does not draw a status line or write the line's rows next to it. Update or disable the installed copy
(`/plugin disable junkd@junk-drawer`) all the same when you work from `--plugin-dir`: its `pluginConfigs` entry stays in
settings.json, and a shell script run from the checkout merges it with `junkd@inline` ([the shell rule](#settings)).

The install is live when:

- the `✚ junkd` segment shows under the prompt;
- `junkd:implementer` (and the other `junkd:<role>` types) is in the agent list;
- `~/.claude/junkd/orch/_agents/<session>/` fills after a subagent of the session stops (the SubagentStop record
  the main-loop guard reads).

`bin/junkd-doctor` checks the same from a Claude Code shell. One PASS/FAIL line each: junkd enabled in `settings.json`, its
`installed_plugins.json` entry, the `junk-drawer` marketplace a directory source at an existing checkout, the
checkout's plugin-root `bin`, `agents` and `scripts` links resolving, and this session's `_agents` folder (INFO, not a
FAIL, when no subagent stopped yet). It reads `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`, writes nothing and exits 1 on
any FAIL. Run it through the Bash tool of a session, so it sees `CLAUDE_CODE_SESSION_ID`.

### Codex CLI parity

The delegation guard runs against native Codex CLI 0.174.0 and 0.179.0. The native handoff hook suite
uses 0.174.0. Other checks use fixtures. Desktop hook dispatch, settings and factory integration have not been verified. Codex Desktop does not render the native CLI footer.

| Capability | Codex CLI behavior | Verification |
|---|---|---|
| Manual handoff | `$junkd:handoff` saves durable Markdown; `$junkd:handon <id>` loads it in a user-opened fresh thread | `tests/hosts.sh`, `tests/smoke.sh` |
| Context and terse hooks | Trusted `UserPromptSubmit`; context lookup uses the active thread, and lets the prompt through if usage is unavailable | `tests/ctx.sh`, `tests/smoke.sh` |
| Interactive checkpoint | Explicitly armed, enabled root thread requests checkpoint at prompt threshold (300k default) or reminds at `PreCompact`; user opens the fresh thread | `tests/ahandoff-codex.sh` |
| Codex factory | Starts fresh Astra orchestration, checks the active thread context and rotates through a durable checkpoint; verifies the canonical task store before declaring DRAINED | `tests/codex-factory.py` |
| Settings and EGM | Separate Codex settings and model ladder; automatic drafting defaults off | `tests/hosts.sh`, `tests/task-draft.sh` |
| Doctor | Read-only working-directory inventory of listed hooks and trust; unavailable inventory reported as unknown | `tests/doctor.sh`, `tests/ahandoff-codex-native.py` |
| Delegation guard | Trusted `PreToolUse` guards Astra roots by default on ordinary prompts and across turns | `tests/orch-codex-guard.sh`, `tests/orch-codex-native.py` |
| Dashboard and watchdog | Read-only scoped spawn edges (open/closed) and Git metadata for recorded launch cwd; refresh explicitly; no agent control | `tests/dashboard.sh`, `tests/orch-status.sh` |
| Native footer | CLI `tui.status_line` items, optional remaining quota percentages; absent quota snapshot hides the item | `tests/hosts.sh` |
| Cross-host fixture isolation | Smoke runs the orch suite with `CODEX_THREAD_ID` present; fake Antigravity explicitly clears the ambient Codex identity | `tests/smoke.sh`, `tests/orch.sh` |
| CLI-only limits | No Claude hooks module, TSX panes, tools pane, Duet control panel, automatic 5h quota recovery, or Desktop parity claim | `tests/hosts.sh` (documentation contract) |

The plugin hook file declares `UserPromptSubmit`, `PreCompact` and `PreToolUse` only. Codex CLI must trust these plugin hooks before dispatch; interactive sessions can review trust, while `codex exec` does not prompt for trust. `$junkd:junkd doctor` reads the working-directory hook inventory through app-server `hooks/list`, reporting only listed registration, enabled counts and trust statuses, or unknown when the inventory is unavailable. It does not modify trust or prove that a hook has executed.

Shared orch task files, worktrees, role prompts and helpers work across hosts. Codex-specific settings use `${CODEX_HOME:-$HOME/.codex}/junk-drawer/settings.json` via `junkd-cfg --codex`; terse and context-limit flags retain their separate helper files, and the native footer uses `CODEX_HOME/config.toml`. The other hosts' settings stores do not control Codex; UI-only schema options have no corresponding Codex pane. `$junkd:junkd set egm_enabled=true` enables automatic EGM drafting before criteria freeze (default false). Explicit `$junkd:task-draft <id>` works in either state. Codex requires `EGM_ROOT` pointing to the folder containing `skills/egm-draft/SKILL.md`; it does not discover EGM through the Claude plugin inventory. Its model ladder lives at `CODEX_HOME/junk-drawer/egm/models.json`, with `JUNKD_EGM_MODELS=1` and `JUNKD_EGM_ANSWERS=auto` environment overrides.

With `handoff_enabled=true` (the default), for interactive checkpoint requests use `$junkd:ahandoff arm`, `disarm` or `interactive status` in the project. Save a requested checkpoint with `$junkd:handoff checkpoint` and use its `ah-` id with `$junkd:handon <id>` once in a fresh thread in that project. Continue a selected task with `$junkd:orch <id>`. The default checkpoint threshold is 300k tokens, whatever the model's context window. It remains the configured token count on smaller windows, without automatic clamping; normal Codex compaction can occur earlier and trigger the checkpoint reminder. Start the backlog factory explicitly with `$junkd:ahandoff start [--base <branch>]` or the installed ahandoff helper `bin/ahandoff-ctl --repo <project> start [--base <branch>]` in Codex. Bare `$junkd:ahandoff` or the helper without arguments shows status. Use `status`, `pause`, `resume`, or `answer "<text>"` after a completed worker reports BACKLOG: WAITING. The explicit `codex <action>` helper prefix is available from external shells. The factory runs `$junkd:orch all` with `gpt-6.3-astra` by default and rotates automatically at the configured threshold after preserving a durable checkpoint. Set `$junkd:junkd set factory_model=<model-id>` to select the model for backlog workers and checkpoint summaries on the next start or resume. DRAINED requires a successful worker report and verified canonical task state. To operate on one explicit task append `--task <id>`; a fresh replacement uses `resume --task <id> --fresh <checkpoint-id>`. Approval failures require interactive handling before retry; the adapter honors Codex approval and sandbox configuration. No automatic quota sleep or reset is implemented for Codex.

After installing or updating, review and trust the `PreToolUse` hook in an interactive Codex session.
It checks each tool event using the active model and agent identity. The default `orch_guard=fable` setting
selects Astra on Codex, regardless of version or reasoning effort. All child sessions and non-Astra roots pass
under the default. Set `orch_guard=always` to guard every root, or set `orch_guard=off` or `orch_enabled=false`
to disable the guard. Run the installed junkd skill’s `bin/junkd-cfg` by absolute path with
`--codex set orch_guard=off` from the current thread or your shell.

A guarded root can plan, interact with the user and manage native agents. Delegate tool work, including
`.orch/` bookkeeping, to children. Exact installed helper paths permit current-project `ahandoff-ctl` arming,
disarming and status, checkpoint save and load, current-thread `ctx-tokens`, and `junkd-cfg --codex` settings.
Quote literal paths that contain spaces or shell punctuation. The guard checks explicit directory arguments against
the working directory reported by the Codex hook. Run checkpoint save and load from the intended project directory,
since the checkpoint helper uses the working directory where it runs. Use the checkpoint skill’s quoted
`JUNKD_CHECKPOINT` delimiter when saving Markdown. Delegate factory controls and other project or transcript
queries to a child.

`orch_delegate_tools` covers MCP tools (by default the Relay MCP tools `mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor` on Claude Code, or any registered MCP server); CLI `relayctl` on Codex/`agy` still goes through a child agent on a guarded root.
Removing a name disables its MCP entry point. Set `orch_delegate_tools=` to clear the list.
The guard acts on tool events dispatched by Codex and uses the shell command text Codex provides.

### Hosts and data roots

The helpers (`handoff-path`, `handoff-load`, `tldr-flag`, `tldr-hook`, `ctx-limit`, `ctx-limit-hook`, `ctx-tokens`)
detect the host they run on through `skills/handoff/bin/host-lib`, and each host keeps its own data (ctx-limit's
files in a `junkd/` folder beside the terse flag: [ctx-limit and ctx-tokens](#ctx-limit-and-ctx-tokens)):

| Host | Detected by | Handoffs | Terse flag |
|---|---|---|---|
| Claude Code | `CLAUDECODE`, `CLAUDE_PLUGIN_ROOT`, else `CLAUDE_CONFIG_DIR` | `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/handoffs/` | `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/tldr-on` |
| Codex | `CODEX_THREAD_ID`, a `PLUGIN_ROOT` under `.codex` or `$CODEX_HOME`, else `CODEX_HOME` | `${CODEX_HOME:-$HOME/.codex}/junk-drawer/handoffs/` | `${CODEX_HOME:-$HOME/.codex}/junk-drawer/tldr-on` |
| Kimi Code | `KIMI_PLUGIN_ROOT`, the helper under `plugins/managed/`, else `KIMI_CODE_HOME` | `${KIMI_CODE_HOME:-$HOME/.kimi-code}/junk-drawer/handoffs/` | `${KIMI_CODE_HOME:-$HOME/.kimi-code}/junk-drawer/tldr-on` |
| OpenCode | `OPENCODE`, `OPENCODE_PID`, the helper under `.agents/skills/` or `.opencode/` | `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer/handoffs/` | `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer/tldr-on` |
| Antigravity CLI (`agy`) | `ANTIGRAVITY_AGENT`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_LS_ADDRESS`, `PLUGIN_DATA`, `.gemini/config/plugins/`, else `ANTIGRAVITY_APP_DATA_DIR` | `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/handoffs/` | `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/tldr-on` |

`JUNK_DRAWER_RUNTIME=claude|codex|kimi|opencode|agy` overrides the detection. On Antigravity CLI, central settings live in
`${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/settings.json` (managed via `bin/junkd-cfg`, the `/junkd:junkd`
arrow-key menu, or `/junkd:junkd web` via `bin/junkd-web`), with `core_output_style` defaulting to `"off"` and `handoff_threshold`
defaulting to `300` (300k tokens). The EGM model registry lives at
`${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/egm/models.json` (supporting `harness: "agy"` and one-click
Gemini ladder seeding in `junkd-web`), and `/junkd:tools` (`bin/junkd-tools`) maps git worktrees to session subagents and aggregates
tool calls and prompt-cache hit ratios from `brain/<convId>/.system_generated/logs/transcript.jsonl`. The config-dir variables
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `KIMI_CODE_HOME`) count only after every host's own signal, so one a shell
profile exports never pulls another host's helper into it. With no signal at all a helper exits 2 with one line
naming `JUNK_DRAWER_RUNTIME` and writes nothing: it never falls back to `~/.claude` (ctx-limit's hook exits 0
instead, so the guard never blocks a prompt on a guess).

Install quirks: Codex drops every symlink (the plugin-root `bin/`, `agents/`, `scripts/` and orch-init's sibling
links), so the skills run their own `./bin`; its hooks are `.codex-plugin/hooks.json` (Codex refuses the
`modules` key of `hooks/hooks.json`) and runs only after you trust it when a session asks you to review the
plugin's hooks. Kimi Code keeps the symlinks of a local-path install rewritten to absolute paths into your checkout
(the plugin-root `bin/` and `scripts/`, orch-init's `bin/` and `commands/`): moving the checkout breaks them, and
switching its branch changes what they run. Its manifest names no agents (`"agents": []`), so `agents/` is not read
as agent definitions. Skills in `~/.agents/skills` shadow the plugin's on Kimi and on Codex (a stale `npx skills add -g`
copy wins).

## The /junkd frame (Claude Code only)

`/junkd:junkd` (`/junkd` where the host resolves a bare name to the skill), or a click on the `✚ junkd` segment under the prompt, opens a set of panes as tabs and
closes them together:

1. **junkd** — focused, the frame below.
2. **handoff** — handoff's pane ([below](#handoff)).
3. **orch** — orch's settings pane ([below](#orch)).
4. **statusline** — the status line's pane ([below](#statusline)).
5. **tools** — the tools pane ([below](#tools)), only while `tools_enabled` is on.
6. **egm** — the model registry ([below](#the-egm-tab)), only while `egm_enabled` is on.

All six are panes of the one hooks module, so the set opens them directly, marked as the set's. A feature pane
already open on its own closes first and opens again behind junkd's tab, so its tab never comes first, and from
then on it is the set's. The set closes as one: `q` or `×` in any of its panes (the engine draws one on each pane and
gives the module no single control for the set, so the module answers a close of any member by closing every member),
a second `/junkd:junkd`, or closing a tab by hand closes junkd and every feature pane that is still the set's, in one
action, with no leftover and no second press. A feature pane that is not the set's closes alone, and the set stays:
one you closed and opened again on your own (`/junkd:handoff panel`, `/junkd:orch panel`, `/junkd:ahandoff panel`,
`/junkd:statusline`, `/junkd:tools`, the 🪃 click, the egm tab's `settings ▸`), or one a `settings ▸` press left open
(that press closes junkd and the other panes, so the pane left is the only one up). Its own `×` closes just that pane.
The same command that opened a member (`/junkd:orch panel`, say) still toggles that pane alone.

Where the set sits depends on the layout. Only in the fullscreen layout (`"tui": "fullscreen"` in
`settings.json`), from 110 terminal columns, it docks beside the transcript; narrower, and always on the main
screen, it sits above the prompt. The feature panes open after junkd's, and Claude Code counts only the first open
of a press as yours: until you have opened that pane by hand once (`/junkd:handoff panel`, `/junkd:orch panel`),
its tab may wait undrawn below 144 columns. After that, 110 columns are enough.

The header reads `✚ junkd  junk-drawer <sha>`: the short sha of the marketplace checkout (none where it is not
a git checkout). The junkd pane has three sections, their titles in junk-drawer's orange (the theme's accent):

- **Plugins** — every plugin of the marketplace (`.claude-plugin/marketplace.json`: junk-drawer, junkd), on or off at user scope as `enabledPlugins` in `~/.claude/settings.json`
  (`$CLAUDE_CONFIG_DIR/settings.json`) says; the title names the file it writes. A plugin on in this project only
  is marked. Keys `1`–`9` flip one; the pane then says to run `/reload-plugins`. handoff, orch, tldr, ctx-limit and
  statusline are no plugins of their own anymore: each group's `enabled` row in Settings is their on/off.
- **Settings** — the groups core, handoff, orch, tldr, ctx, statusline, tools and egm, in that order, each with its `main` rows and `enabled`
  first, with their current values. A letter flips a boolean; a number is typed and saved with `enter`, a choice
  (`orch_guard`, `core_output_style`, `ctx_action`) is picked with `tab` and `enter`. The group's own rules validate what it
  gets, and a refusal shows in the note line. Each row: the field, its title, the control on the right (a switch
  as an `on`/`off` pill and its letter, a choice as its options with the current one inverse, a number as a
  field). `settings ▸` on handoff, orch, statusline, tools and egm (egm only while `egm_enabled` is on) opens that pane
  (handoff on its Settings tab, tools on its Agents tab), closes junkd and the set's other feature panes (while they are still the set's), then asks again
  for the keys, so the feature pane ends alone with them; it is yours from then on. core, tldr and ctx have no pane
  and no button.
- **Commands** — the enabled plugins' slash commands with their one-line descriptions, as the engine lists them
  (`$.command.list()`, filtered to the plugins on in this session), junkd's `/junkd:*` among them.

### Keys

| Key | Does |
|---|---|
| `1`–`9` | Flip the n-th plugin on or off at user scope, then `/reload-plugins` |
| `a`… | Flip the n-th boolean setting (letters follow the drawn order; `q` is skipped) |
| `tab` | Move between the number fields and the choice buttons |
| `enter` | Save the number field, or pick the focused choice |
| `settings ▸` | Open that group's pane; junkd and the set's other pane close so it can take the keys |
| `q` | Close the set (`/junkd` or the `✚ junkd` segment toggles it; closing junkd's tab closes it too) |

## Settings

Every setting is a `userConfig` row of junkd, keyed `<group>_<field>`, and a `/config` row `junkd.<group>_<field>`
(Claude Code takes only identifier keys in a manifest's `userConfig`, so the group and the field are joined by
`_`). Eight groups, each feature group with its `enabled` row first:

| Group | Rows | Details |
|---|---|---|
| core | `core_output_style`, `core_cache_check_sessions` | [Output style](#output-style-ste), [prompt-cache check](#prompt-cache-check-claude-code-only) |
| handoff | `handoff_enabled`, `handoff_threshold`, `handoff_checkEvery`, `handoff_autoOn`, `handoff_resumeAfterLimit`, `handoff_staleDays`, `handoff_segment` | [handoff settings](#settings-1) |
| orch | `orch_enabled`, `orch_guard`, `orch_allow_fable_agents`, `orch_implementer_ctx_k`, `orch_ui_review`, `orch_monitor_pr`, `orch_inject_rules`, `orch_rounds`, `orch_claude_md`, `orch_dashboard_refresh`, `orch_dashboard_window_h`, `orch_watchdog`, `orch_idle_stop`, `orch_idle_stop_minutes`, `orch_stall_minutes`, `orch_auto_merge`, `orch_merge_method`, `orch_auto_merge_allow_pm_review`, `orch_delegate_tools` | [orch settings](#settings-2), [dashboard](#dashboard), [watchdog settings](#settings-7) |
| tldr | `tldr_enabled`, `tldr_terse`, `tldr_sentences` | [tldr settings](#settings-3) |
| ctx | `ctx_enabled`, `ctx_threshold`, `ctx_action`, `ctx_cmd` | [ctx-limit settings](#settings-4) |
| statusline | `statusline_enabled`, `statusline_ctx`, `statusline_branch`, `statusline_worktree`, `statusline_model`, `statusline_effort`, `statusline_limits` | [statusline settings](#settings-5) |
| tools | `tools_enabled`, `tools_refresh`, `tools_agents_only` | [tools settings](#settings-6) |
| egm | `egm_enabled`, `egm_models`, `egm_answers` | [egm settings](#settings-8) |

The `enabled` rows: `handoff_enabled` off is no auto handoff loop and no 🪃 segment (`/junkd:handoff`,
`/junkd:handon` and the pane still work); `orch_enabled` off is no main-loop guard and no rule sheet at session
start (`/junkd:orch` and its pane still work); `tldr_enabled` off keeps the per-turn terse hook silent
(`/junkd:tldr N` still summarizes); `ctx_enabled` off (the default) is no context limit; `statusline_enabled` off
takes junkd's line out of settings.json; `tools_enabled` off closes the tools pane, takes its tab out of the set and
counts nothing. Scope: user-global; project/session overrides: planned.

A shell hook runs before the hooks module at a session start and reads no plugin setting, so each shell hook reads
its row from `settings.json` itself (`pluginConfigs`, `.options.<row>`), and only where that names no value a flag
file the module mirrors the row into decides. The shell rule for the entry: an installed copy (it runs from
`plugins/cache/<marketplace>/junkd/<version>/`) reads `junkd@<marketplace>` when that entry exists. Else the options
of all `junkd@*` entries merge, `junkd@inline` lowest and the others in file order, a later one over an earlier one.
With more than one `junkd@*` entry, each script prints one `junkd: <n> junkd@* entries in settings.json (...); using
<key or merged>` line to stderr. The
flag files live under `~/.claude/junkd/` (`$CLAUDE_CONFIG_DIR/junkd/`): `output-style-off`, `tldr-on`,
`tldr-off`, `orch-off`, `orch-rules-off`, ctx-limit's `ctx-limit-threshold`, `ctx-limit-action` and
`ctx-limit-cmd`, the status line's copy `statusline.sh`, and the setup stamps `setup-<version>.stamp`.

## Moving from the handoff, orch, tldr, ctx-limit, ctx-tokens and statusline plugins

handoff, orch, tldr, ctx-limit, ctx-tokens and statusline were separate plugins of this marketplace; they are now
part of junkd, which no longer depends on them. Uninstall the old ones (`/plugin uninstall handoff@junk-drawer`,
`orch@junk-drawer`, `tldr@junk-drawer`, `ctx-limit@junk-drawer`, `ctx-tokens@junk-drawer`,
`statusline@junk-drawer`, and the same plugins on Codex and Kimi Code) and install junkd. Nothing is copied over: set the values you had changed again (`/config`,
the junkd pane, a feature pane), or rename the keys in `~/.claude/settings.json` by hand.

| Before | Now |
|---|---|
| `/handoff`, `/handoff:handoff` | `/junkd:handoff` |
| `/handon`, `/handoff:handon` | `/junkd:handon` |
| `/ahandoff` | `/junkd:ahandoff` |
| `/orch`, `/orch:orch` | `/junkd:orch` |
| `/orch:init` | `/junkd:orch-init` |
| `/tldr`, `/tldr:tldr` | `/junkd:tldr` |
| agent types `orch:<role>` (`orch:implementer`, …) | `junkd:<role>` (`junkd:implementer`, …) |
| `pluginConfigs["handoff@junk-drawer"].options.<field>`: `enabled`, `threshold`, `checkEvery`, `autoOn`, `resumeAfterLimit`, `staleDays`, `segment` | `pluginConfigs["junkd@junk-drawer"].options.handoff_<field>` |
| `pluginConfigs["orch@junk-drawer"].options.<field>`: `guard`, `allow_fable_agents`, `implementer_ctx_k`, `ui_review`, `inject_rules`, `rounds` | `pluginConfigs["junkd@junk-drawer"].options.orch_<field>` |
| `pluginConfigs["tldr@junk-drawer"].options.<field>`: `terse`, `sentences` | `pluginConfigs["junkd@junk-drawer"].options.tldr_<field>` |
| `pluginConfigs["junkd@junk-drawer"].options.output_style` | `pluginConfigs["junkd@junk-drawer"].options.core_output_style` |
| `/config` rows `handoff.<field>`, `orch.<field>`, `tldr.<field>`, `junkd.output_style` | `junkd.handoff_<field>`, `junkd.orch_<field>`, `junkd.tldr_<field>`, `junkd.core_output_style` |
| — | new rows `orch_enabled`, `tldr_enabled` (both on by default), `orch_claude_md` (off by default) |
| `~/.claude/tldr-on` | `~/.claude/junkd/tldr-on` (run `/junkd:tldr on` again; the old file is not read) |
| `~/.claude/orch/rules-off` | `~/.claude/junkd/orch-rules-off` (written by the module at the next session start) |
| `$.handoff`, `$.orch`, `$.tldr` | `$.junkd` ([below](#junkd-for-other-mods)) |
| `/ctx-limit`, `/ctx-limit:ctx-limit` | `/junkd:ctx-limit` |
| `ctx-tokens` (the bare command) | `/junkd:ctx-tokens`; `ctx-tokens` stays on the Bash tool's PATH while junkd is on |
| `/statusline:init` | `/junkd:statusline on` (on by default: the first session start wires it) |
| `~/.claude/ctx-limit-threshold`, `-action`, `-cmd` | `~/.claude/junkd/ctx-limit-*`: the module moves them once at session start where the new ones are missing |
| `<home>/junk-drawer/ctx-limit-*` (Codex, Kimi Code) | `<home>/junk-drawer/junkd/ctx-limit-*`: not moved, set the limit again with the skill |
| `~/.claude/junk-drawer-statusline.sh` | `~/.claude/junkd/statusline.sh`: `statusline-setup on` (the first session start, or `/junkd:statusline on`) moves the statusLine and removes the old copy |
| — | new rows `ctx_*` (the guard off by default) and `statusline_*` (all on by default) |

Saved handoffs stay where they were (`~/.claude/handoffs`) and need nothing. Codex and Kimi Code keep their flags
and handoffs under `<home>/junk-drawer/`.

## $.junkd for other mods

The hooks module adds one noun, `$.junkd`, to the engine's `$` (its contract: `types/index.d.ts`, exported as
`Junkd`; list `junkd` under `dependencies` in your plugin.json and the engine lays it beside the API reference). The
host builds a noun as one flat object of methods and refuses an object member, so the former `$.handoff`,
`$.orch` and `$.tldr` are not nested inside it: their settings are rows of the one schema, their panes are
`open`'s `pane`, and their live reads are `handoffStatus` and `orchGuardState`. Every call resolves
asynchronously and takes one object:

- `schema()` — one entry per row: `{ key, group, field, type, title, default, main, options? }`, in manifest order.
- `config()` — every row's current value, by key.
- `get({ key })`, `set({ key, value, scope? })` — one row; `set` validates by the group's rules, writes
  `junkd.<key>` through `$.config`, applies it (flag files included) and resolves to the stored value.
- `open({ pane, route? })` — toggle a pane: `junkd` (the whole set), `handoff` (`route` `auto`, `handoffs` or
  `settings` opens on that tab, or switches to it while the pane is up), `orch`, `tools` (`route` `agents`,
  `tools`, `mcp` or `skills`, the same way). Each pane takes its own routes only: `open({ pane: 'handoff', route:
  'mcp' })` is `junkd: no tab mcp`. While `tools_enabled` is off, `open({ pane: 'tools' })` rejects with the reason.
- `handoffStatus()` — `{ armed, percent, phase }` of the auto handoff loop.
- `orchGuardState()` — `{ active, model }`: whether the main-loop guard holds right now, and the model it judged.

A refused call rejects with the reason: `junkd: no setting <key>`, `junkd: scope <s> is not supported yet`,
`junkd: no pane <pane>`, `junkd: no tab <route>`, or the group's own refusal of a value. The per-feature sections
below detail each group's part.

## Output style (STE)

junkd ships one output style, `junkd:STE` (`output-styles/STE.md`): Simplified Technical English, ASD-STE100.
Short declarative sentences, one word for one meaning, the active voice, a procedure as a numbered list, no
preamble, a two-sentence summary at the end of a turn. Code, logs and paths stay as they are. It is listed by
`/output-style` like any other style once the plugin is on.

A setup step makes it the default for a person who never chose a style, and for nobody else. At session start,
in the main session only, `scripts/setup.sh` looks at `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json`):

- no `outputStyle` key → the key is set to `junkd:STE` (temp file, then `mv`; the other keys and their order
  stay) and one line, `junkd: outputStyle set to junkd:STE in …`, goes into the model's context (a
  SessionStart hook's stdout; it is not shown on screen). A missing or empty file becomes
  `{"outputStyle": "junkd:STE"}`.
- an `outputStyle` key with any value → nothing is written, nothing is added to the context.
- a file that does not parse, or is not a JSON object → nothing is written, nothing is added to the context,
  and the step looks again next session.

The step runs once per plugin version: a stamp, `~/.claude/junkd/setup-<version>.stamp`, is written once the
key is there (set or found). Delete the key later and it stays deleted until the next version. A `/clear`, a
compaction and every subagent are skipped. The hook always exits 0.

**Keep your own style.** Pick it once with `/output-style` (that writes the key) — the step never touches a
key that exists, whatever its value, and `/output-style` changes it any time, `junkd:STE` included.

**Turn the step off.** Set `core_output_style` to `off` in `/config` or in the junkd pane (`ste` is the
default). The shell hook reads the row where Claude Code stores it (`pluginConfigs` in `settings.json`, the entry of
[the shell rule](#settings)), and the hooks module also mirrors it into the flag file `~/.claude/junkd/output-style-off`, at
every write of the row and at session start, so the step is off from the first session on. The row in
`settings.json` wins when it names a value (a hand edit from `off` to `ste` applies at the next session start);
the flag file only stands in where it names none. While it is off no stamp is written, so `ste` again applies
the step at the next session start. The step needs `jq`; without it nothing is written and nothing is stamped.
Removing the plugin stops the step too; a `junkd:STE` already in `settings.json` then names a style that is
gone, so pick another with `/output-style`.

## Prompt-cache check (Claude Code only)

At every main session start (a new session, `/clear`, a resume; not a compaction, not a subagent) the hooks module
(`hooks/cache.tsx`) runs `scripts/cache-check.sh <N> <project folder>` in the background. The project folder is the
one the session's transcript is in, `~/.claude/projects/<project>/`. The script reads the usage lines of the newest
N main transcripts there that hold a request (the new session's own file has none yet) and of their subagents
(`<session>/subagents/agent-*.jsonl`). A message written as several streaming lines counts once (by its message
id). It prints one suggestion line when a threshold is hit, else nothing:

- **Subagent hit ratio under 60%, over at least 50 subagent requests.** The hit ratio is cache read / (cache read +
  cache write + input). The line suggests to reuse implementers with `SendMessage` instead of spawning new ones.
  Under 50 requests nothing is said: the first request of every agent is nearly all cache write and pulls the
  ratio down by itself.
- **Over 30% of main requests came 5–60 min after the previous one** (more than 300 s, at most 3600 s, in the same
  session), counted over the main requests that follow one on the 5-minute cache TTL (a request that wrote 1-hour
  cache has the long TTL already). The line says a 1-hour cache TTL would pay off. When both are hit, the subagent
  line is the one shown.

The line is drawn in a band above the prompt, bold and in the theme's warning colour, with a `✕` button that
dismisses it; the next session start's check replaces it (or clears it, when that check finds nothing). A
transcript over 50 MB is read from its last 50 MB only. The script caps itself at 3 s: it runs itself again in a
process group of its own that a `perl` alarm kills whole (macOS has no `timeout`); a killed run prints nothing and
exits 142. Without `jq` it prints nothing. A run that fails (a non-zero exit, a run that cannot start) goes to the
debug log (`junkd cache check: …`) and draws nothing; nothing reaches the model.

| Key | Type | Default | What it does |
|---|---|---|---|
| `core_cache_check_sessions` | number | `10` | How many of the project's newest sessions the check reads: a whole number 0–30; `0` turns the check off |

It is a `main` row of the core group: the /junkd pane's Settings draws it as a number field, and `/config` has it
as `junkd.core_cache_check_sessions`. A write (the pane, `/config`, `$.junkd.set`) of anything but a whole number
0–30 is refused. The stored option (a hand edit of `settings.json`) is clamped to 0–30 and rounded at load; the
manifest row carries no `min` or `max`, so an out-of-range value never stops the module from loading. Claude Code
does hold the option to the row's type: a string there stops the module from loading.

`tests/cache-check.sh` (run by `tests/smoke.sh`) covers the script over fixture transcripts: both lines, their
bounds, the nothing cases, the one count per message id, the 50 MB tail read and the 3 s cap.

## handoff

Codex: `$junkd:handoff` saves, `$junkd:handon <id>` (or `$handoff resume <id>`) restores in a fresh thread. The user opens the thread and chooses whether to continue after loading. Kimi Code: `/skill:handoff` and
`/skill:handon <id>`. Under `codex exec -s workspace-write`, add `--add-dir "${CODEX_HOME:-$HOME/.codex}/junk-drawer"`
or saving a handoff is refused (the folder is outside the workspace). OpenCode: `/handoff` and `/handon <id>` through the generated wrappers, or "use the handon
skill". Each host keeps its handoffs apart (see [Hosts and data roots](#hosts-and-data-roots)); Claude Code retains
the paths below.

Save the state of a session to disk and pick it up in a fresh one — by id, not copy-paste.

- **`/junkd:handoff`** — writes a handoff to `~/.claude/handoffs/<date>_<id>.md`, prints a short session id and copies it to your clipboard.
- **`/junkd:handon <id>`** — in a new session, loads that handoff as context. No id → loads the newest.

Both are skills of the junkd plugin (`skills/handoff`, `skills/handon`); there are no separate command
files. A skills-only install (`npx skills add Krab00/junk-drawer`) has no plugin namespace, so there the
same skills answer as `handoff` and `handon`: `handon` takes the same optional id and runs its own
`bin/handoff-load`, a byte-identical copy of handoff's (kept so by `tests/smoke.sh`), so it works on a host that
drops symlinks.

The short id is 8 hex characters. On Claude Code it is the start of the session id (a UUIDv4, random from the first
character); every other host hashes its session id (a Codex thread id is a UUIDv7, whose start is a timestamp), or,
with none, the time, the pid and random numbers. `handoff-load` with a fragment that matches several handoffs lists
their ids and titles and exits 1 instead of guessing; a whole id loads the newest handoff with exactly that id.

Files live in `~/.claude/handoffs/` (`$CLAUDE_CONFIG_DIR/handoffs/` when that is set; outside the plugin
cache, so they survive updates). The folder did not move with the plugin: handoffs saved before junkd
took handoff over are listed and loaded as before. The date + id in each filename make old handoffs
greppable.

Session id comes from `$CLAUDE_CODE_SESSION_ID`. The helpers are `skills/handoff/bin/handoff-path` and
`handoff-load`, also reachable as `bin/handoff-path` and `bin/handoff-load` at the plugin root.

### Auto handoff and panel (Claude Code and Antigravity CLI)

On **Claude Code**, the junkd hooks module (`hooks/handoff.tsx`, composed by `hooks/index.tsx`) adds three arguments to
`/junkd:handoff` and, while the loop is armed, resumes a turn that died on the 5h rate limit (below).
Bare `/junkd:handoff` with no argument still saves a handoff as above.

- **`/junkd:handoff auto [prompt]`**: arm the loop and open the pane on the Auto tab. The optional prompt
  is the task to run right now (`/junkd:orch all` runs as a command); without one the loop is only armed.
- **`/junkd:handoff off`**: disarm the loop.
- **`/junkd:handoff panel`**: open the pane, or close it when it is open.
- **`/junkd:ahandoff [prompt] | off | panel | status`** (Claude Code): the short form of the three above, without the pane
  (`/junkd:ahandoff /junkd:orch all` arms the loop and runs the command); `status` prints whether the loop is
  on, the threshold and the limit as they stand, the last measurement and the path of the log (below). Without the
  hooks module loaded on Claude Code, `skills/ahandoff` tells you to run `/reload-plugins` after enabling
  `junkd@junk-drawer`.

On **Antigravity CLI (`agy`)**, `/junkd:ahandoff` runs a detached **24/7 Factory** supervisor (`bin/ahandoff-run`,
controlled via `bin/ahandoff-ctl` or the `/junkd:ahandoff` interactive arrow-key Cockpit) that drives headless
`agy -p --mode auto --output-format stream-json` workers across terminal closures:

- **`/junkd:ahandoff start "<prompt>"`** (or `/junkd:ahandoff /junkd:orch all`): starts the detached daemon, rotating at
  `handoff_threshold` (`300k` by default) via `/junkd:handoff` → fresh `0k` `/junkd:handon <id>`, sleeping until 5h
  quota reset + buffer and resuming with `--resume`, recovering stalled workers (with a 3-retry circuit breaker), and
  handling `WAITING_HUMAN` prompts via `ahandoff-ctl answer "<text>"` (or timing out past `handoff_question_timeout`
  to mark the task `blocked` and continue).
- **`/junkd:ahandoff status` / `pause` / `resume` / `stop` / `threshold <tokens>` / `logs`**: inspects or steers
  `.orch/factory/{state,inbox}.json` and `.orch/factory/factory.log`.
- **`/junkd:ahandoff web`** (and `/junkd:junkd web`): opens `junkd-web` on **Tab 2 (`Handoff / Factory 24/7`)** for
  live `Factory 24/7 Live Telemetry`, one-click Pause/Resume/Stop, pending question replies, and SSH tunnel fallback.

Pair unattended 24/7 Factory runs with interactive upfront `/junkd:task-draft` — see
[Workflow: draft upfront, then run the 24/7 Factory](#workflow-draft-upfront-then-run-the-247-factory). On Codex CLI, use the interactive checkpoint and factory controls in [Codex CLI parity](#codex-cli-parity). Kimi Code and OpenCode support manual `handoff`/`handon`.

Loop: every `checkEvery` tool calls the hook reads context usage. Past `threshold` it denies every tool
except the handoff itself and tells the model to call the `junkd:handoff` skill and write one. When that
turn ends it runs `/clear`, then `/junkd:handon <id>`, with the continuation prompt — `Continue
after the handoff` unless you change it with `p` on the Auto tab — handed to the model inside that same
`/junkd:handon` turn (as the person's instruction, a `/command` as a command to run through the Skill tool), so it
cannot start before the handoff is loaded; only a handon that raises no submission of its own sends it as a prompt
afterwards. It repeats until `/junkd:handoff off`.

The prompt you arm with starts a turn by itself: it is submitted (`$.prompt.submit`) one second after the arming
command ended, because a prompt submitted while the command is still running is parked by the host until you type
something. A prompt the host or a hook refuses is said in a toast, not dropped silently. A fresh window that already starts at or over the threshold hands off
again after that many more tokens of growth.

#### The threshold is a token count

`handoff_threshold` is the used context in thousands of tokens: `300` is 300k, the default. The module compares it with
the host's own used-token figure (`context.tokens` of `$.session.usage()`: the last response's input tokens, uncached,
cache-written and cache-read together, the number the status line shows as `total_input_tokens`), so the same number
means the same size on every model and window. The statusline segment (`🪃 120k/300k`) and the pane show the limit in
tokens too.

**Migration, one release:** a value of 100 or less is what an older config holds (a percent of the window), so it is
still read as a percent: `85` is 85% of the window the host reported (`context.window`), and every log line says
`note=legacy-percent` while it is. Before the first measurement of a session the window is not known and `/junkd:ahandoff
status` shows the limit as `?`. A token count of 100k or less cannot be set meanwhile (`100` is 100%, `101` is 101k); set
`300` or any number above 100 to leave the legacy rule. A value of 0 or less is refused.
On Codex a legacy percent is now a percent of the real window the transcript reports (`model_context_window`), not of a
fixed 1M: an existing percent config hands off earlier on a smaller window (30 on a 272k window is about 82k, not 300k).
On Antigravity CLI an interactive session's legacy percent is now a percent of the window its status line recorded
(`<junkd data>/ctx-window/<conversation id>`), not a fixed 1M; with none recorded (no junkd status line, a render with no
window, or a headless factory worker) it stays of an assumed 1M, marked `~` in the 🪃 segment.

The limit is the threshold itself. Only a window the loop's own handoff started (system prompt and `/junkd:handon`
already fill it) has a baseline: when the threshold sits at or under that fill, the limit is the threshold in tokens
of growth above it. A loop armed in any other window, a fresh session or one that already ran turns, has no
baseline, so threshold 300 at 350k used hands off at the end of that turn. `/junkd:ahandoff off` drops the baseline.
The old window's own last measurement can arrive after the cycle's `/clear` was issued; it is not taken as the baseline: a
measurement while the clear has not answered, or one that still reports the old window's last fill, is logged with
`note=stale-window` and the window stays fresh until its real first fill.

**A threshold change re-arms.** Changing `handoff_threshold` while the loop is armed (`/config`, the Settings tab,
`$.junkd.set`) takes effect at once: the next measurement compares with the new limit, the log gets a line with
`note=rearmed`, and a toast says `ahandoff: threshold now 150k`. The baseline of the window is not reset by the change.

**A handoff this session writes while the loop is armed continues the chain**, whoever asked for it: the loop's own ask,
you telling the model to write one, or `/junkd:handoff` by hand. When the main loop of this session Writes a handoff file
while the loop is idle, the turn end logs `decision=fire:external-handoff` and runs the same `/clear`, `/junkd:handon <id>`
and continuation as after its own ask. The handoffs folder is shared by every session, so a file another session wrote, or
a subagent of this one, is never taken: only the Write the main loop made counts. The 3-tries cap below counts only the
loop's own asks. A handoff written while the loop is off does nothing.

**A `/clear` that does not happen is retried.** The cycle's `/clear` is issued and logged (`decision=cycle:clear-issued`).
If the host does not answer within 10 seconds, the call is rejected (it threw), or it answers with no text (a hook above
refused it and the answer is `{}`; a `/clear` that ran answers `{ text: "" }`), the log says `cycle:clear-failed:timeout`,
`:error` or `:denied`, the loop stays in the clear phase and does not run `/junkd:handon` in the uncleared session. At the
next turn end it logs `cycle:retry-clear` and issues the `/clear` again; after 3 retries that all failed, the next turn end
logs `give-up:clear`, toasts `ahandoff: /clear failed 4 times — disarmed` and disarms the loop. A `/clear` that works resets
the count.

A handoff the model does not write is asked for at most 3 times in all (the firing turn's ask is the first, whether the
firing is a turn end, a tool call's deny or the pane's `n`); after the
third miss the loop disarms, logs `decision=give-up:3-tries` and toasts `ahandoff: handoff not written after 3 tries —
disarmed`. A written handoff gives the next cycle its 3 tries again, and so does arming or disarming the loop.

A threshold the live window cannot hold (for example 300 on a 200k window; the window is whatever the host reports for
the running model) never fires: arming the loop, or the first measurement of a window, says so in a toast (`ahandoff:
threshold 300k is not below the 200k window — it will never fire, lower it`) and in the pane's footer.

A reload of the plugin (a change in the `/config` menu, `/reload-plugins`, a save in a watched `--plugin-dir`
folder) starts the module over; the armed loop, its prompt and its baseline come back from `$.state` (a toast says
so), a new process starts with the loop off.

#### The measurement log

Every measurement the loop makes or skips adds one line to
`${CLAUDE_CONFIG_DIR:-~/.claude}/junkd/handoff/<session>.log` (appended, never read back; a new session, such as
the one after a `/clear`, has its own file):

```
<iso time> <hook> percent=<n> used=<tokens> limit=<tokens> armed=<bool> fresh=<bool> decision=<fire|skip:reason|cycle:step> base=<n> threshold=<n> phase=<p> window=<n> [note=<words>]
```

`hook` is `tool.call` (every `checkEvery` calls, and each call while a handoff is due or the window is fresh),
`turn.complete` (every main turn), `session.measure` (after each turn, once the host reports the fill) or
`session.start` (a loop taken back after a reload) or `config.set` (a threshold change on an armed loop, `note=rearmed`). `decision` is `fire` (the limit is reached; a handoff is
asked for), `skip:below-limit`, `skip:fresh` (the first measurement of the window after a handoff is still
pending), `skip:phase-<phase>` (a handoff is already under way), `skip:disarmed`, `skip:five-hour-limit`,
`skip:measure-only`, `skip:restored`, `skip:threshold-changed`, `cycle:clear-issued`, `cycle:clear-failed:<reason>`, `cycle:retry-clear`, `give-up:clear`, `fire:external-handoff` (a handoff the loop did not ask for was written; the chain follows), or `cycle:ask-handoff` and `cycle:continue` (the model wrote no handoff
that turn, or one was written and the clear starts) or `give-up:3-tries` (the handoff was asked for 3 times and never written;
the loop disarms). `used`, `limit` and `base` are tokens; `window` is the context window the host reported, in tokens; `note=legacy-percent` marks a threshold of 100 or less; `note=stale-window` marks a measurement of the old window that came after the cycle's `/clear`, taken as no baseline. `/junkd:ahandoff status` shows the last line and the path. A loop that "does nothing" shows its reason
on the line of the turn that should have fired it.

#### Resume after the 5h rate limit

An armed loop also survives the 5-hour rate limit. When a turn dies with the window at 100%, the mod
sets one timer for 2 minutes after the window resets (the host reports the reset time with every
measurement) and sends the continuation prompt then — your `/junkd:ahandoff` prompt, or `Continue
where the rate limit stopped you`. No handoff is needed: the session keeps its context. The segment
shows `🪃 limit → 14:32` meanwhile. There is no recurring timer: the next limit hit schedules the next
resume. `/junkd:ahandoff off` or the `handoff_resumeAfterLimit` setting (`l` on the Settings tab) turns
it off. The timer lives in the running session; after a restart you only get a toast that a resume was
pending (re-arm with `/junkd:ahandoff`).

#### Status line segment

The prompt line shows `🪃 120k/300k` beside `✚ junkd`: used tokens over the limit, green below it, yellow within
10% of it, red past it. It shows `🪃 off` while the loop is disarmed and `🪃 handoff…` /
`🪃 resume…` while a handoff is in flight. Clicking the segment opens or closes the pane. Turn it off
with the `handoff_segment` setting.

#### Pane

Tabs switch with `1`, `2` and `3`. `q` closes the pane. `/junkd` opens it as a tab beside the junkd and
orch panes; it also opens on its own (`/junkd:handoff panel`, the segment).

| Tab | Shows | Keys |
|---|---|---|
| 1 Auto | Armed or off, a context bar against the threshold, the continuation prompt, the last handoff and this session's handoffs | `a` arm or `o` off, `p` set prompt, `n` handoff now, `r` resume last |
| 2 Handoffs | Every file in `~/.claude/handoffs`, newest first, with id, time and title; stale ones in yellow | `j`/`k` move, `enter` handon, `v` view (`b` back), `c` copy id, `x` delete (press twice), `f` filter, `m` show more, `n` save now |
| 3 Settings | The settings below, the handoffs folder and its file count, the version | `u` enabled, `t` threshold, `e` check every, `s` arm at start, `l` resume after 5h limit, `a` stale days, `d` delete stale, `o` open folder, `g` segment |

#### Settings

Set them in the Settings tab, in the junkd pane (`/junkd`, the main rows), or in `/config` under plugin
`junkd`. Each is a `userConfig` row of junkd keyed `handoff_<field>`; its `/config` row is
`junkd.handoff_<field>`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `handoff_enabled` | boolean | `true` | The auto handoff at all. Off: the loop cannot be armed (`/junkd:ahandoff` and `/junkd:handoff auto` say so, `handoff_autoOn` is ignored, an armed loop disarms at once and a pending 5h-limit resume is dropped) and the `🪃` segment is hidden. `/junkd:handoff`, `/junkd:handon` and the pane keep working |
| `handoff_threshold` | number | `300` | Context in thousands of tokens that triggers the handoff (`300` = 300k); above 0. 100 or less is read as a percent of the window for one release (above) |
| `handoff_checkEvery` | number | `5` | How often, in tool calls, usage is read mid-turn; a whole number, 1 or more (`2.6` is refused, not rounded) |
| `handoff_autoOn` | boolean | `false` | Arm the loop at every session start |
| `handoff_resumeAfterLimit` | boolean | `true` | Send the continuation prompt 2 minutes after the 5h window resets when a turn died on the limit |
| `handoff_staleDays` | number | `30` | Handoffs older than this are marked stale and removed by `d`; above 0 |
| `handoff_segment` | boolean | `true` | Show the `🪃` segment in the prompt line |

A value outside these is refused by `$.junkd.set` and the `/config` menu alike (the Settings tab is
stricter still: whole numbers); a write from either applies at once. A boolean takes `true`, `'true'` and
`'on'` as on, anything else as off. A refused option at load falls back to its default. Scope:
user-global; project/session overrides: planned.

`ctx-limit` stays a separate, manual safeguard.

#### API for other plugins

The junkd hooks module adds `$.junkd` to the engine's `$`, so another mod calls it instead of reading
junkd's files. The host builds a noun as one flat object of methods, hands each method one input and
answers every call asynchronously. List `junkd` under `dependencies` in your plugin.json and the engine
lays its contract (`types/index.d.ts`, exported as `Junkd`) beside the API reference, typed. The handoff
parts of it:

- `schema()` — one entry per setting of every group: `{ key, group, field, type, title, default, main }`;
  handoff's are the rows with `group: 'handoff'` (`key` `handoff_<field>`); `main` marks
  `handoff_enabled`, `handoff_threshold`, `handoff_autoOn`, `handoff_resumeAfterLimit` and
  `handoff_segment`, the five the junkd pane shows (`handoff_enabled` leads).
- `get({ key })` — the current value of a setting (the `/config` row at load, then every write).
- `config()` — every row's current value, by key.
- `set({ key, value, scope? })` — writes `junkd.<key>` through `$.config` and resolves to the stored
  value; refused (`junkd: no setting <key>`, a value that does not fit, a `config.set` hook's deny) it
  rejects with the reason. `scope` takes only `user` today (`junkd: scope <s> is not supported yet`).
- `open({ pane: 'handoff', route? })` — the same path as `/junkd:handoff panel` and the 🪃 click: toggles
  the pane; with a route (`auto`, `handoffs`, `settings`) it opens on that tab, or switches the tab while
  the pane is up. An unknown route is refused with `junkd: no tab <route>`, an unknown pane with
  `junkd: no pane <pane>`.
- `handoffStatus()` — `{ armed, percent, phase }` of the auto loop.

The former `$.handoff.show` and `hide` are gone from the API: the `/junkd` set of panes opens and closes
the handoff pane inside the module, and closes it with the set only while it is still the one the set
opened (any other open or close since, the person's included, makes it the person's).

Can a mod read junkd's `$.config` rows? Yes. There is no `$.config.get`; `$.config.list()` returns every
row of the `/config` menu, the engine's own and each enabled plugin's `userConfig` fields alike, keyed
`<plugin>.<field>` with its current `value`, `kind`, owner and lock, so a mod reads
`junkd.handoff_threshold` by finding that row (a row a `config.describe` hook hides is left out, a
managed one shows `isLocked`). Writing works the same way:
`$.config.set({ key: 'junkd.handoff_threshold', value })` changes the row as the person would in the
menu, through the plugins' hooks, which may deny it. `$.junkd.get` and `set` are the typed, validated
shortcut over those rows, nothing more.

### Support per harness

| Host | `/junkd:handoff` | `/junkd:handon` | `/junkd:handoff auto`, `/junkd:ahandoff` |
|---|---|---|---|
| Claude Code | yes | yes | yes (hooks module auto-handoff loop) |
| Antigravity CLI (`agy`) | yes | yes | yes (`/junkd:ahandoff`: detached `ahandoff-run`/`ahandoff-ctl` 24/7 factory + `junkd-web` Tab 2) |
| Codex CLI | `$junkd:handoff` | `$junkd:handon <id>` | trusted checkpoint requests; explicit factory controls |
| Kimi Code | `/skill:handoff` | `/skill:handon <id>` | no (manual) |
| OpenCode | `/handoff` (wrapper) or the skill | `/handon <id>` (wrapper) or the skill | no (manual) |

## orch

Part of the **junkd** plugin. Claude Code: `/junkd:orch-init` once per repository, then `/junkd:orch` with a
task id, free text, `batch`, `chain`, or `all`. Codex: install the plugin, open a new task, run `$junkd:orch-init`,
then `$junkd:orch <id>` for a selected task (or the other modes above). Kimi Code: `/skill:orch-init`, then `/skill:orch`. OpenCode: `/orch-init`, then `/orch`
(the generated wrappers), or "use the orch skill". Every host shares `.orch/config.md`, task files, worktrees, and
helper scripts.

A **project-agnostic orchestration loop** for Claude Code. Point it at a repo, and it picks tasks
from a canonical store, delegates each to an `implementer` subagent, verifies **every acceptance
criterion against real tool evidence** (not the implementer's word) through a `verify-coordinator`,
round-caps the fix loop, and opens **draft PRs** (merged only by the opt-in auto-merge) — while keeping the base branch untouchable and
the heavy build/test/screenshot output out of the orchestrator's own context.

It's a portable extraction of a loop proven on a real product backlog. Every project fact (task
backend, branch naming, dev-server commands, ports, test runners) comes from one config file, so
the same loop fits any stack.

**Docs:** this page is the cheatsheet; the long-form companion — the why, the loop end to end, the
subagents, backends, and config reference — is in [`orch-guide.md`](docs/orch-guide.md)
([HTML](docs/orch-guide.html)).

### Install

```
/plugin marketplace add Krab00/junk-drawer
/plugin install junkd@junk-drawer
```

Then, **in the target repo**, generate the adapter once:

```
/junkd:orch-init
```

### Config = the adapter

`/junkd:orch-init` scans the repo and writes `.orch/config.md`. The orchestrator uses it as the primary
config and accepts legacy `.claude/orch.config.md` as a fallback. **No config, no run.** The `capabilities` block **gates**
the checks: declare `web`, `api`, `tests` for exactly the layers you have, and the loop verifies
only those (no api → the malformed-body check is skipped; no web → no browser review; no test
runner → build + behaviour checks stand in).

```markdown
---
backend: adhoc            # adhoc | manifest | linear-mcp
tasks_dir: .orch/tasks    # canonical task files live here
default_base: main        # detected git default branch; --base overrides it
branch_prefix: task/      # per-task branch = <branch_prefix><id>-<slug>
capabilities:
  web:  { run: "npm run dev", port_base: 5180, health: "/" }        # omit if no web app
  api:  { run: "npm run start:dev", port_base: 3180, health: "/health" }  # omit if none
  tests: { api: "npm test" }  # use `root` for a repo-level suite; omit absent runners
  security: { severity: high } # omit unless there is a web app, an api, or a security-named file
standing_checks_extra: []     # project-specific standing checks
specs: [PRD.md, specs/*.md]   # spec files /junkd:direction checks; omit when none
---
Free-form project notes the orchestrator should know (conventions, gotchas, the visual spec path,
calibration values that must never be guessed).
```

`capabilities.security` turns on the end-of-run security gate. `/junkd:orch-init` proposes it with
`severity: high` when the repo has a web app, an api, or a file whose name matches
`auth|login|session|token|secret|upload|exec|spawn|sql|query`. Declared (and the `security` stage not
skipped), once every task of the run is verified and `done`, one `security-auditor` audits the combined
diff against the base (`<base>...<integration-branch>` with `--single-pr` in `batch`/`all`, `<base>...<last branch>` in
`chain`, every done branch's range in a `batch` or non-`--single-pr` `all`, `<base>...<branch>` for one task or a `free` run) and
`bin/security-gate` gives the verdict; the model never decides it. PASS is a line in each task's
verification section. FAIL sends the task that changed the file back from `done` to a security fix round
(same implementer, fresh `verify-coordinator`, the gate again), within the task's rounds and at least one;
still failing, the task is `blocked` with the reason `security`. INCOMPLETE is retried once, then reported
as `SECURITY: INCOMPLETE` and "security not verified" in each PR, never as a pass. The summary has one
`SECURITY:` line above `BACKLOG:`. The run's files stay in the git-ignored `.orch/security/runs/`: PRs,
tracker comments and task files get only counts, severity, class and file paths. The gate never moves
the `/junkd:security-audit` checkpoint. Absent, no security check runs.

### Recommended env for the orchestrator session

Start the session that runs `/junkd:orch` with `ENABLE_STOP_REVIEW=0` in its environment (for example
`ENABLE_STOP_REVIEW=0 claude`). junkd does not set it from a hook. The variable belongs to the `security-guidance` plugin and turns off only its
Stop-time diff review. In an orch run that review fires in whichever agent stops, reads a diff that
other agents change between its turns, and its findings stay in that agent: the orchestrator never sees
them and they block nothing. The commit/push review stays on: it runs in the implementer at the moment
it commits, on that commit alone, so it is still a useful first warning. The end-of-run security gate
above is the run's security verdict.

### Modes

| Command | What it does |
|---|---|
| `/junkd:orch <free text>` | **Adhoc single task** — create a task file from the prompt, freeze criteria interactively, then the loop |
| `/junkd:orch free [<text> \| <tracker URL> \| <tracker key> \| <run id>]` | **One-off run** — no backlog entry, no drafting: one gitignored plan file `.orch/runs/<id>.md` (criteria, plan, run state) that survives `/clear` and handoffs; a Linear / Jira item is fetched once and gets one outcome comment (a GitHub issue is refused: paste its text); resume with `/junkd:orch free <id>` |
| `/junkd:orch <ID> [<ID>…]` | Run explicit tasks from the store |
| `/junkd:orch batch [N]` | Up to N independent tasks in **parallel** (default N=3) |
| `/junkd:orch chain [N]` | Task-by-task, each branch **stacked** on the previous |
| `/junkd:orch all` | **Parallelism-first wave drain** until no eligible `todo` remains — runs parallel waves (like repeated `batch` waves over file-disjoint tasks) wherever possible; serial `chain` only on deps, overlapping files, or high risk |

Flags (any mode): `--rounds R` (fix-loop cap, default the `rounds` setting) · `--base <branch>` · `--deep` (fan-out a
big task via `lead-implementer`) · `--single-pr[=<branch>]` (one integration branch + one draft PR
for the whole run) · `--auto-merge` / `--no-auto-merge` (the run's `orch_auto_merge`, overriding the setting for this
run; `--no-auto-merge` beats a setting of true) · `--skip <ids|none>` / `--with <ids>` (the run's stages: `test-audit`, `ui`, `e2e`, `test-plan`,
`security`, `direction`, `pr-monitor`; without them Claude Code opens the stage picker pane and other hosts ask; a
skipped stage is a `SKIPPED (user)` row, never a pass).

An `all` or `--single-pr` run whose config declares `specs:` ends with the direction check (see
[direction](#direction)) before the PR step and the push, and its summary quotes the `DIRECTION:` line. `batch`,
`chain` and single-task runs skip it unless you ask.

### How a task is driven

1. **Freeze the criteria** before any code: copy a structured DoD / checklist verbatim, else derive
   tool-checkable, traceable criteria (autonomous runs mark them `derived` for review; too-thin
   descriptions go `blocked` with a question — never implemented on vibes).
2. **Implement** on an isolated task branch (`implementer`, or `lead-implementer` for a big task
   that cuts into file-disjoint slices behind a frozen contract).
3. **Verify** the whole task via `verify-coordinator` — it builds the env, derives the mandatory test matrix from the diff (a `test-planner` only for a `critical: true` task
   or on request), spawns `ui-reviewer` (browser criteria), audits the shipped tests itself (test quality),
   runs the standing checks, and returns one merged verdict. **No PASS without tool evidence.**
4. **Resolve:** all-PASS → `done` + draft PR; any FAIL → fix loop, capped at `--rounds`. Round 1
   builds, middle rounds re-run the same implementer on only the failing criteria, the **final
   round hands a FRESH implementer the diff + a why-it-keeps-failing analysis**; still failing →
   `blocked` and escalated.

The base branch is untouchable throughout: all work lands on task branches in worktrees, only draft
PRs are opened, and **humans merge**. The one exception is opt-in: with `orch_auto_merge` on (or `--auto-merge`), a
task PR is marked ready and merged (`gh pr merge <pr> --<orch_merge_method> --match-head-commit <sha>`, the task branch
kept) only after a fail-closed pre-merge gate: every criterion PASS (a `PM-REVIEW` row blocks unless
`orch_auto_merge_allow_pm_review`), the security gate and the direction check before the merge when the run has them,
`pr-wait` exit 0, and a read of the PR's head sha and merge state after it is marked ready (a gap there undoes the
ready). A PR that reports no checks, on a base that requires none, skips `pr-wait` and gets the line `checks: none`;
a check read that fails is a gap. `bin/pr-checks` makes that check. On a private GitHub Free repo, whose rulesets read
answers 403 with GitHub's plan-upgrade message, the base requires none only when its branch read shows it unprotected
with no required checks; the line is then `checks: none (no rulesets on this plan)`. Any other 403 or failed read is a
gap. Any gap leaves the PR draft, with the reason in the task file and the summary; a merge that fails after ready puts the PR back to draft. In `chain` and `all` the next
task or wave then branches from the refreshed base. The `orch/run` task-files PR is never merged, and a `free` run never
auto-merges. Off (the default), nothing changes.

### Autonomous drain

`/junkd:orch` ends every run with exactly one machine-readable line:

```
BACKLOG: DRAINED   — no todo tasks remain
BACKLOG: REMAINING — <count> (<ids>); resume: /junkd:orch <mode> [N] --base <base | last-finished-branch>
BACKLOG: BLOCKED   — remaining tasks need a human: <ids + reasons>
```

Drive a full drain with **`/loop /junkd:orch all`** — it keys off this line and stops on `DRAINED` or
`BLOCKED`.

### Backends

| Backend | Sync behaviour |
|---|---|
| `adhoc` | No tracker; task files are the whole source of truth (`/junkd:orch <free text>` creates them) |
| `manifest` | Same, but you maintain the task files by hand |
| `linear-mcp` | Pull/push via the Linear MCP **in-conversation** — thin in v0.1 (see limitations) |

0.15.0 removed the `github-issues` backend (breaking): a config that still names it, or any other backend, stops
`orch-state` and `orch-sync` with `orch: backend '<name>' is not supported (adhoc | manifest | linear-mcp)`.

### Agents

Each agent pins its model in its frontmatter; spawn them without `model:` and they run on it. Pass
a different model only when the user asked for it.

| Agent | Model | Job |
|---|---|---|
| `orch-ops` | haiku | runs the bin scripts, git, gh and jq reads for the orchestrator; one line back, output in a report file |
| `implementer` | opus | builds one task (or one file-disjoint slice of it) on its own branch in its own worktree, with tests and a mutant sweep |
| `lead-implementer` | opus | one big task: freezes the shared contract, fans out to parallel `implementer` slices, merges them back, runs the final gate |
| `verify-coordinator` | opus | the whole verification of one task: builds the verify env, runs the inline checks, audits the shipped tests itself, spawns `ui-reviewer` (and `test-planner` for a `critical: true` task), writes the verdict table |
| `test-planner` | sonnet | derives the mandatory test matrix from the diff (happy + edge rows with real induction recipes); spawned only for a `critical: true` task or on request |
| `ui-reviewer` | sonnet | drives the browser (chrome-devtools MCP, agent-browser, playwright MCP, agent-device: first found), a screenshot per UI criterion |
| `security-auditor` | opus | spawned by `/junkd:security-audit` and by orch's end-of-run security gate: audits a diff, paths or the repo source-to-sink, has each candidate refuted by at most 3 fresh helpers, writes `findings.json` + `run.json`; `bin/security-gate` decides PASS/FAIL/INCOMPLETE |

On Claude Code each is the agent type `junkd:<role>` (`junkd:implementer`, …). The real files live in
`skills/orch/roles/`; `agents/` at the plugin root is a symlink to them (see the layout note in the repo
README).

### Orchestrator rules, injected at session start

`skills/orch/ORCHESTRATOR.md` is the rule sheet for the main session: on Fable the main loop only
plans and delegates (no tool use of its own, git and the bin scripts through `orch-ops`, one-line
agent results, no agent chatter in the transcript); on Opus the same rules apply only when the user
asks for orchestrator mode; other models work inline. `hooks/hooks.json` registers
`scripts/orch-context.sh` as a `SessionStart` hook that prints the sheet into the context of the
main session only:

- a subagent never gets it: the hook exits silently when `CLAUDE_AGENT_ID` is set or the hook
  input carries an `agent_id`;
- `ORCH_INJECT_RULES=0` in the environment turns the injection off, and so do the `orch_enabled` and
  `orch_inject_rules` settings below. The hook reads them from `settings.json` itself (`pluginConfigs`,
  the entry of [the shell rule](#settings), `.options.orch_enabled` and `.options.orch_inject_rules`; it runs before the
  hooks module at a session start): `true` goes on, any other value skips. Only for a setting with no
  value there (or without `jq`) does its flag file decide, `~/.claude/junkd/orch-off` or
  `~/.claude/junkd/orch-rules-off` (under `CLAUDE_CONFIG_DIR` when set), which the hooks module writes
  while the setting is off;
- `orch_delegate_tools` controls whether the emitted sheet names the relay workers (`mcp__relay__WorkerStart`)
  or diagnostics (`mcp__relay__WorkerDoctor`): when empty (`""` or `"[]"`) or omitting either tool,
  `orch-context.sh` omits that tool's mention (equally on `startup`, `resume`, `clear`, and `compact`);
- the hook always exits 0, so a missing sheet never blocks a session. It is reached through links
  (`scripts/` → `skills/junkd/scripts/`, whose `orch-context.sh` links to `../../orch/scripts/`) and
  follows them to find the sheet beside the real file.

`tests/orch.sh` (run by `tests/smoke.sh`) covers the hook, the agent records hook, the agent roster and the bin scripts.

### The CLAUDE.md pointer block (`orch_claude_md`)

Since the plugin prints the rule sheet itself, a global `CLAUDE.md` that still carries its own
`## Orchestrator mode` section holds the rules twice. The `orch_claude_md` switch (off by default) hands that
section over to the plugin. `scripts/orch-claude-md.sh on|off` works on `~/.claude/CLAUDE.md`
(`$CLAUDE_CONFIG_DIR/CLAUDE.md` when set):

- **on** replaces the `## Orchestrator mode` section (the H2 and its `###` children, up to the next `#` or `##`
  heading) with this block:

  ```markdown
  <!-- junkd:orch start -->
  ## Orchestrator mode
  The junkd plugin prints the orchestrator rules at session start; full text and settings: `/junkd:orch`.
  <!-- junkd:orch end -->
  ```

  A file with neither the section nor the block is left alone; a block already there is written afresh.
- **off** removes the block and the one blank line after it, and nothing else. No block: nothing happens.
  **Off never puts the original section back: the backup does.**

Each change first copies the file to `CLAUDE.md.bak-<date>-<time>-XXXX` beside it; a run that changes nothing
writes nothing and makes no backup. The script never creates `CLAUDE.md` and writes through a symlink to the
real file. Headings and markers inside a ```` ``` ```` or `~~~` fence do not count. A start marker with no end
marker, or (on) a fence left open inside the section, is refused (exit 1) with nothing written. A CRLF file
gets a CRLF block.

It runs at once when the setting is flipped (the pane, `/config`, `$.junkd.set`; the change or the refusal is a
toast), and again at every session start from `scripts/setup.sh`, which reads `orch_claude_md` and
`orch_enabled` from `settings.json` (the `pluginConfigs` entry of [the shell rule](#settings)): on while `orch_claude_md` is
`true`, off otherwise. Neither runs while `orch_enabled` is off (or, where the entry names no `orch_enabled`,
while `junkd/orch-off` is there), nor while `settings.json` is missing or does not parse. `tests/claude-md.sh`
(run by `tests/smoke.sh`) covers both modes and the session-start run.

### The Claude Code hooks-module main-loop guard

For the Codex delegation guard, see [Codex CLI parity](#codex-cli-parity).

`hooks/orch.tsx` is orch's part of junkd's hooks module (`hooks/index.tsx`). On a Fable main loop the rule
sheet says "plan and delegate"; the guard enforces it. It checks the main loop's own tool calls only: a
subagent's calls and another plugin's `$.tool.call` always go through. With `orch_enabled` off there is no
guard at all (every call and spawn passes). Otherwise the `orch_guard` setting says when it is active:

- `fable` (default): while the main-loop model is a Fable. The model is read live, so a `/model`
  switch counts at once (to Opus: the guard is off; back to Fable: on again). A model that cannot
  be read is no Fable: the guard fails open and says so once per session.
- `always`: on every model.
- `off`: never.

Every denial starts with `Orchestrator mode (orch):` and says what to do instead.

| Tool | The main loop may use it… |
|---|---|
| `TaskStop`, `AskUserQuestion`, `ToolSearch`, `Skill`, `CronList`, `CronDelete`, `EnterPlanMode`, `ExitPlanMode`, `PushNotification`, `RemoteTrigger` | always |
| `ReadNotifications` | always: the main loop reads its own inbox (what a peer session or the handoff chain sent it); nothing to delegate |
| `ListAgents` | always: lists the subagents and the peer sessions it can message |
| `Agent` | with `model: opus\|sonnet\|haiku`, or as a `junkd:` agent type with no `model` (theirs is pinned). Never as a fork or with `inherit`. With a Fable model only when `allow_fable_agents` is on. An `agent.spawn` hook checks the resolved model again (a fork, `inherit`, or no model on a non-`junkd:` type would run on the main loop's model). |
| `SendMessage` | to a peer session (a name from `ListAgents`, with or without its ` [ref]`), to `main` or as a protocol reply: always, the engine resolves the name. To a subagent of this session: except to a reviewer (`verify-coordinator`, `ui-reviewer`, `test-planner`, bare or `junkd:`: spawn a new one), to an agent past `implementer_ctx_k` k tokens of context, or to a subagent id nobody knows (`a` and 15 or more hex digits, the shape of a subagent id; any other unknown name is a peer). A stopped agent is known by its `SubagentStop` record (see [Agent records](#agent-records)): its type and the context tokens of its transcript's last usage record, by id and by name. |
| `Read` | in the session scratchpad, the repo's task store `<repo>/.orch/` (`<repo>` = git's toplevel of the session's cwd; none outside a repo) and, in the config dir (`$CLAUDE_CONFIG_DIR`, else `~/.claude`), `orch/`, `handoffs/` and `projects/*/memory/`. The path must be a plain absolute ASCII path (no `~`, no relative path, no surrounding spaces, no non-ASCII letters) with no `..` segment; symlinks and case aliases are resolved first and where it lands must pass too, and a path that cannot be placed is denied. |
| `Write` | in the same places as `Read`, except that in the task store only a `.md` file (task files, notes) and never an existing `.orch/config.md` (its `tasks_dir` steers the bin scripts; a new one passes as any new `.md` does), or to a new `.md` file. Never a path with a `..` segment, never to settings, Claude Code config (`CLAUDE.md`, `AGENTS.md`, `SKILL.md`, anything in a `.claude/` dir, any plugin's `agents`, `commands`, `skills`, `hooks`, `rules`, `output-styles`, a `.claude-plugin/` dir), the module's own control files `junkd/orch-off` and `junkd/orch-rules-off` (or any path under those names), the agent records `junkd/orch/_agents/` (any case, any path under it) or this plugin. The path must be a plain absolute ASCII path; symlinks and case aliases are resolved first, and a path that cannot be placed (a link to nothing, a folder that does not resolve) is denied. |
| `Edit` | only on a `.md` in `<repo>/.orch/taskdraft/<id>/` and on a file in `projects/*/memory/` in the config dir (the memory index `MEMORY.md` and its files), with the conditions `Write` has there: a plain absolute ASCII path, no `..` segment, none of `Write`'s never-written paths, and where symlinks and case aliases land must pass too. Every path where `Write` is refused, and every other path, is refused. |
| `Bash`, `Monitor` | only to run one of this plugin's own `bin/` scripts, by its path under the plugin root, with plain arguments (no quotes, `$`, backticks, `;`, `&`, `\|`, `<`, `>`) |
| `CronCreate`, `ScheduleWakeup` | only to schedule `/junkd:orch` (or bare `/orch`), `/loop` of an allowed prompt, or a plain prompt, or to stop one |
| tools in `orch_delegate_tools` | always when exact tool name matches (`mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor` by default); never bypasses any dedicated built-in rule above |
| anything else (`MultiEdit`, `NotebookEdit`, `Grep`, `Glob`, `WebFetch`, `WebSearch`, `LSP`, unlisted MCP tools, …) | never |

If the guard itself throws, the call is denied (`Orchestrator mode (orch): guard error`). Known
gaps: a `context: fork` skill raises no spawn event, so the guard never sees it; a plugin loaded
from outside a `plugins/` path is not covered by the Write rule. The exact rules are in
`hooks/orch-lib.ts`, the tests in `hooks/orch.test.tsx` (`claude plugin test plugins/junkd`).

#### Agent records

`hooks/hooks.json` registers `scripts/orch-agent-stop.sh` (real file in `skills/orch/scripts/`) as a
`SubagentStop` hook. At every subagent stop it writes the agent's record,
`{"type":"<agent type>","tokens":<n>}`, to
`~/.claude/junkd/orch/_agents/<session id>/<agent id>.json` (under `CLAUDE_CONFIG_DIR` when set), and the same
record to `<name>.json` beside it for a named agent (the name from the `.meta.json` beside its transcript).
`tokens` is the input + cache-write + cache-read tokens of the last usage record in the agent's transcript (its
last iteration when that request ran server tools), `null` when there is none. A session id, agent id or name
that is not plain (`[A-Za-z0-9_-]+`) is ignored, so a record never lands outside its folder. The hook reads
`orch_enabled` and `orch_guard` from `settings.json` (the entry of [the shell rule](#settings)): with `orch_enabled` anything but
`true`, or `orch_guard` `off`, it writes nothing; no file, no entry or no key counts as on. It always exits 0.

The `SendMessage` rule reads the target's record file first (this session's folder, by the agent's id, or by
the name used when the agent list does not know it) and falls back to what the module itself kept at the
`SubagentStop`. So the context cap still holds after `/reload-plugins`, which empties the module's memory. The
main loop may not write into `junkd/orch/_agents/`. Records are never pruned: each is under 100 bytes, and old
session folders can be removed by hand.

##### Notes on the rules

- **Always allowed:** `advisor` is not on the list, so it is denied. It runs on the server and raises no
  tool call, so nothing changes in practice.
- **`ScheduleWakeup`:** not on the always-allowed list. The `CronCreate` row holds for it: only
  `/junkd:orch`, `/loop` of an allowed prompt, a plain prompt, or a stop.
- **`SendMessage`:** `test-planner` counts as a reviewer, so it is spawned fresh
  every time and never messaged. The record file on disk is read first, and the module's own
  `SubagentStop` record is the fallback.
- **`Read`, `Write`:** the task store `<repo>/.orch/` is a root of its own. Writes there take a `.md`
  only and never an existing `config.md`. The config dir's `orch/` stays a root for scratch state.
- **`Write`:** refuses anything in any `.claude/` dir, the records folder `junkd/orch/_agents/`, and
  the control files `junkd/orch-off` and `junkd/orch-rules-off` (and any path under them).
- **`Bash`, `Monitor`:** the script name may not hold a `/`, so a `..` cannot lead out of `bin/`. No
  separate `..` check is needed.

#### Settings

`/junkd:orch panel` toggles the pane: one Settings tab with the nineteen rows (`tab` moves, `enter` saves a
field, a letter flips a switch or focuses a field, the guard's and the merge method's options are buttons, `q` closes) and the
`dashboard: open ▸` line, which opens [the dashboard](#dashboard) as `/junkd:dashboard` does.
The same rows are in `/config` under plugin `junkd` (`junkd.orch_<field>`), and the first four and
`orch_claude_md` in the /junkd pane.

| Key | Type | Default | What it does |
|---|---|---|---|
| `orch_enabled` | boolean | `true` | Off: no main-loop guard and no rule sheet at session start, whatever `orch_guard` and `orch_inject_rules` say (the flag file `junkd/orch-off` while off); `/junkd:orch` and its pane still work |
| `orch_guard` | string (`fable`, `always`, `off`) | `fable` | When the guard holds the main loop: on a Fable model, always, or never |
| `orch_allow_fable_agents` | boolean | `false` | Let the main loop spawn a subagent on an explicit Fable model (the user asked) |
| `orch_implementer_ctx_k` | number | `400` | Reuse an implementer for a fix round only while its context is under this many k tokens (50–1000) |
| `orch_ui_review` | boolean | `true` | Run `ui-reviewer` on the UI criteria when the config declares `web`; off, they are `PM-REVIEW` rows |
| `orch_monitor_pr` | boolean | `false` | After a task's draft PR opens, watch it through CI and review bots with `bin/pr-wait` and fix real findings within the fix-round budget; false positives get a reply and are resolved. The PR stays draft (an auto-merge comes only from `orch_auto_merge` and its gate) |
| `orch_inject_rules` | boolean | `true` | Print `ORCHESTRATOR.md` into the main session at start (the flag file `junkd/orch-rules-off` while off) |
| `orch_rounds` | number | `3` | Fix rounds per task; `--rounds` overrides it for one run (1–10) |
| `orch_claude_md` | boolean | `false` | On: the `## Orchestrator mode` section of `~/.claude/CLAUDE.md` becomes the `junkd:orch` pointer block; off: the block is removed (the original section only from the backup). Runs at once and at every session start while `orch_enabled` is on; see [the CLAUDE.md pointer block](#the-claudemd-pointer-block-orch_claude_md) |
| `orch_dashboard_refresh` | number | `30` | While [the dashboard](#dashboard) is open, write its `status.js` again every N seconds (5–600, clamped and rounded) |
| `orch_dashboard_window_h` | number | `24` | The hours the dashboard's timeline shows, ending now (1–168, clamped and rounded) |
| `orch_watchdog` | boolean | `true` | The [agent watchdog](#watchdog) as a whole; off (or `orch_enabled` off): no timer, no alarms |
| `orch_idle_stop` | boolean | `true` | The watchdog stops idle leftovers; off: it reports them only |
| `orch_idle_stop_minutes` | number | `10` | Idle minutes before a finished agent with no task in progress is stopped (1–120) |
| `orch_stall_minutes` | number | `15` | Minutes without a tool call before a running agent counts as stalled; a reviewer gets 5 more (1–120) |
| `orch_auto_merge` | boolean | `false` | Off: PRs stay draft and orch never merges. On: a task PR is marked ready only after the pre-ready phase of the fail-closed pre-merge gate of `/junkd:orch` passes and merged only after its post-ready read passes; any gap leaves it draft (a gap after ready undoes the ready). `--auto-merge` / `--no-auto-merge` override it for one run. Only a JSON `true` turns it on when read |
| `orch_merge_method` | string (`squash`, `merge`, `rebase`) | `merge` | The `gh pr merge` method of an auto-merge; any other value reads as `merge`. The task branch is never deleted |
| `orch_auto_merge_allow_pm_review` | boolean | `false` | Off: a task with a `PM-REVIEW` row is never auto-merged; its PR stays draft for a human. On: `PM-REVIEW` rows do not block the gate |
| `orch_delegate_tools` | string | `mcp__relay__WorkerStart,mcp__relay__WorkerSend,mcp__relay__WorkerStatus,mcp__relay__WorkerCancel,mcp__relay__WorkerDoctor` | Comma-separated exact external tool names (for example `mcp__relay__WorkerStart,mcp__relay__WorkerDoctor`) that the guarded main loop may call directly as delegation; empty disables external delegate tools, and built-in tool rules above still apply |

Scope: user-global; project/session overrides: planned.

A value that does not fit (a guard word other than the three, a merge method other than the three, a number out of range or not whole, or an invalid delegate tool entry)
is refused on every write path: the pane, `$.junkd.set` and the `/config` menu alike; a switch takes
`true`, `'true'` or `'on'` as on, anything else as off.

#### API for other plugins

orch's settings and pane are on `$.junkd`, the noun junkd's hooks module adds to the engine's `$`, so
another mod calls it instead of reading this plugin's files. The host hands a noun's method one input
and answers every call asynchronously, so each takes one object and returns a promise. List `junkd`
under `dependencies` in your plugin.json and the engine lays its contract (`types/index.d.ts`, exported
as `Junkd`) beside the API reference, typed. The orch part:

- `schema()` — one entry per setting of every group; orch's are `group: 'orch'`, keyed `orch_<field>`:
  `{ key, group, field, type, title, default, main, options? }`; `main` marks `orch_enabled`,
  `orch_guard`, `orch_allow_fable_agents`, `orch_implementer_ctx_k` and `orch_claude_md`; `orch_guard` and `orch_merge_method` carry their `options`.
- `get({ key })` — the current value of a setting (`get({ key: 'orch_rounds' })`).
- `set({ key, value, scope? })` — writes `junkd.orch_<field>` through `$.config` and resolves to the
  stored value; refused (unknown key, a value that does not fit, a `config.set` hook's deny) it rejects
  with the reason. `scope` takes only `user` today.
- `open({ pane: 'orch' })` — the same path as `/junkd:orch panel`: toggles the pane (it has no tabs, so
  a `route` is refused).
- `orchGuardState()` — `{ active, model }`: whether the guard holds the main loop right now (never
  while `orch_enabled` is off), and the main-loop model it was judged on.

The former `$.orch.show` and `hide` are gone from the noun: the /junkd set opens and closes the orch pane
inside the module, marked as its own, and leaves it up when the person reopened it since.

The module is Claude-only. Codex runs shared skills and bin scripts with the native events listed in the [CLI matrix](#codex-cli-parity); it has no junkd SessionStart hook. Kimi runs shared skills and bin scripts.

### Under the hood

Three zero-dependency scripts carry the deterministic mechanics (frontmatter is the single source
of truth — no separate manifest to drift):

- `bin/orch-state` — task-store CRUD (`list` / `set` / `reset-stale [--blocked]` / `new` /
  `cfg <key>` / `id <id>` / `settings`). `settings` prints `enabled`, `rounds`, `ui_review`,
  `monitor_pr`, `implementer_ctx_k`, `inject_rules`, `auto_merge`, `merge_method` and `auto_merge_allow_pm_review` as
  `/junkd:orch` uses them (read from `settings.json`, the `orch_*` options of [the shell rule](#settings)'s entry,
  clamped like the hooks module; on Antigravity CLI from the `junkd-cfg` store `$JD_DATA/settings.json`). The
  auto-merge switches are true only for a JSON `true`, and `merge_method` is `merge` unless it is one of the three.
  All three scripts work on the checkout they run in; from a task worktree (`<project>/.worktrees/<id>`,
  which has no `.orch/`) on the nearest enclosing checkout that has one (`orch-state root` prints it). The config's `tasks_dir` must be a relative path to a folder under the project's `.orch/` (no `..` segment, and its real path, symlinks resolved, below `.orch/`; never `.orch/` itself), or the scripts stop. `list` hides every `_`-prefixed file (they are
  not tasks) and marks a file without a closed frontmatter block `invalid`; `set` refuses it.
- `bin/orch-worktree` — per-task worktrees under `.worktrees/` (excluded from git status) + stable
  port slots (`port = capability port_base + slot`, registry guarded by a lock for parallel
  verifiers). An existing branch is attached detached, so the implementer's checkout may keep it;
  the config's `default_base` is never accepted as a task branch.
- `bin/orch-deps` — cheap worktrees: `reap [--apply] [--branch <b>]` removes `.claude/worktrees/agent-*` worktrees
  that are clean, fully pushed and unlocked (`$ORCH_DEPS_KEEP` names kept ones), `derived [--apply]` drops Xcode
  DerivedData of gone worktrees. Deps in a worktree are set up the way the repo's AGENTS.md (or CLAUDE.md) says;
  if it says nothing, no full install (`npm ci`, `pod install`, `bundle install`, ...) — ask the orchestrator.
  `/junkd:orch-init` writes that AGENTS.md section, and `orch-worktree add` symlinks the config's
  `worktree_links` from the main checkout.
- `bin/pr-wait` — monitor-pr's PR watcher (`orch_monitor_pr`), ported unchanged from
  [t3dotgg/tstack](https://github.com/t3dotgg/tstack) (MIT, Copyright (c) 2026 Theo Browne): one line per new CI,
  review or thread event, exit 0 done, 1 needs action, 2 bad input; state in `~/.local/state/pr-wait/`. Needs
  `python3` and `gh`.
- `bin/pr-checks` — gate condition 4 of auto-merge: reads the PR's check list, the base's required checks and its
  rulesets on the verified head and prints one line, `checks: none` (exit 0), `checks: none (no rulesets on this plan)`
  (exit 4), `checks: required` (exit 3) or `gap: <reason>` (exit 1); 2 bad input.
- `bin/security-gate <out dir> [--threshold <severity>]` — the verdict of a `security-auditor` run: checks the shape
  of `findings.json` and `run.json`, exit 1 FAIL (a confirmed finding at or above the threshold), 2 INCOMPLETE (a file
  missing or invalid, or the run incomplete), 0 PASS; `needs_validation` never fails it. Needs `jq`. The role is
  inspired by [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) (MIT, Copyright (c) 2025-2026 Cloudflare, Inc.).
- `bin/security-checkpoint` — the deterministic half of `/junkd:security-audit` (`get`, `resolve`, `init`, `prev`,
  `merge`, `set`); see [security-audit](#security-audit). orch's end-of-run security gate uses only its `init`.
- `bin/orch-sync` — the task-store ⇄ backend bridge.

`bin/` at the plugin root links into `skills/junkd/bin/`, whose entries link to `../../orch/bin/<script>`;
each script finds its siblings beside the path it was called by, so all three run by any of those paths.
On a Fable main loop the guard runs only `<plugin root>/bin/<script>`.

### v0.1 limitations

- **`linear-mcp` is thin** — the sync happens in-conversation through the MCP; `bin/orch-sync` is a
  stub for that backend.
- **No Jira backend** yet.
- The `--single-pr` `batch` integration resolves only *trivial* structural conflicts (keeps both
  sides in registration files); any real logic conflict stops and is reported, never guessed.

## tldr

Part of the `junkd` plugin. Codex: invoke `$tldr`, optionally with a sentence count or `on|off|status`; Kimi
Code: `/skill:tldr`; OpenCode: `/tldr` (the generated wrapper). Codex stores the persistent flag under
`~/.codex/junk-drawer`, Kimi Code under `~/.kimi-code/junk-drawer`, OpenCode under
`${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer`; Claude Code keeps its flags under `~/.claude/junkd`.
OpenCode has no hook: `/tldr on` only records the flag there and replies do not change. On Codex the hook runs once
you trust the plugin's hooks, and under `codex exec -s workspace-write` `$tldr on|off` needs
`--add-dir "${CODEX_HOME:-$HOME/.codex}/junk-drawer"` to write the flag.

Two things in one command:

- `/junkd:tldr N` — summarize the last **substantive** reply in at most N sentences (default 3). One-shot. Repeated calls always condense the original reply, never a previous TL;DR.
- `/junkd:tldr on` / `/junkd:tldr off` — keep **every** following reply terse, across **all** sessions, until off.

### Usage

```
/junkd:tldr 2      # last reply in ≤2 sentences
/junkd:tldr        # last reply in ≤3 sentences (the `tldr_sentences` setting on Claude Code)
/junkd:tldr on     # terse mode ON — every reply, all sessions
/junkd:tldr off    # back to normal
/junkd:tldr status # is terse mode currently on or off
```

### How persistent mode works

`/junkd:tldr on` writes a global flag (`~/.claude/junkd/tldr-on`, or `$CLAUDE_CONFIG_DIR/junkd/tldr-on`). A
bundled **UserPromptSubmit hook** (`bin/tldr-hook`) checks that flag every turn and, while set, injects a "be
terse" instruction into context — so the terseness is enforced deterministically each turn. A skill couldn't
guarantee that (skills are model-triggered, not per-turn). `/junkd:tldr off` removes the flag. The flag is global
on purpose: turn it on in one tab, every session with the plugin goes terse.

### Settings

Three rows in `/config` on Claude Code (`userConfig` in the manifest; the `/config` key is `junkd.<row>`):

| Row | Type | Default | Meaning |
|---|---|---|---|
| `tldr_enabled` | boolean | `true` | Off: the per-turn hook prints nothing, whatever terse mode says. `/junkd:tldr N` and `on|off|status` still work |
| `tldr_terse` | boolean | `false` | Terse mode, the same switch as `/junkd:tldr on|off` |
| `tldr_sentences` | number | `3` | How many sentences a `/junkd:tldr` without a number may use (a whole number, 1 or more) |

Scope: user-global; project/session overrides: planned.

`tldr_sentences` applies on Claude Code through the hooks module: a `/junkd:tldr` with no argument reaches the
skill with the setting as its number. Other hosts run the markdown alone and keep its default of 3.

The junkd pane (`/junkd`, or ✚ junkd under the prompt) shows the three rows in its tldr group.

**The flag files are the shell-side truth.** The per-turn hook is a shell script, and a shell hook cannot read
`$.config`, so two files under `~/.claude/junkd/` (or `$CLAUDE_CONFIG_DIR/junkd/`) stand in for the rows:

- `tldr-on` decides terse mode. Flipping `tldr_terse` in `/config` or through `$.junkd.set` writes the row *and*
  the flag file (the file first; a row that is refused puts the file back); `/junkd:tldr on|off` writes the flag
  file only. When the two disagree the file wins: `$.junkd.get({ key: 'tldr_terse' })` answers from the file, and
  the next write puts both back in step. A hand edit of `tldr_terse` in settings.json writes the row only: it takes
  effect at the next write through `/config` or `$.junkd.set`.
- `tldr-off` mirrors `tldr_enabled`: there while it is off, removed while it is on. The hooks module writes it at
  every write of the row (`$.junkd.set` and `/config`, the file first as above) and at every session start. The
  hook reads `tldr_enabled` from settings.json itself first (`pluginConfigs`, the entry of
  [the shell rule](#settings), `.options.tldr_enabled`), so a hand edit there counts at once; only where that names no value,
  or `jq` is missing, or the file does not parse, the `tldr-off` file decides.

A flag file that cannot be written (or an `rm` that fails) refuses the write: no row is stored, and `set` rejects
with the reason (`tldr: could not write …` / `tldr: could not remove …`).

#### API for other plugins

The hooks module adds `$.junkd` to the engine's `$` (types: `types/index.d.ts`, exported as `Junkd`); the tldr rows
are three of its settings:

- `schema()` — one entry per row of every group: `{ key, group, field, type, title, default, main }`; the tldr
  rows have `group: 'tldr'` and are all `main`.
- `get({ key })` — `tldr_terse` from the flag file, `tldr_enabled` and `tldr_sentences` as last stored (at load,
  then every write).
- `set({ key, value, scope? })` — writes `junkd.<key>` through `$.config` (and, for `tldr_terse` and
  `tldr_enabled`, the flag file) and resolves to the stored value; `true`, `'true'` and `'on'` are a true for the
  two booleans, anything else a false. Refused (unknown key, a value that does not fit, a `config.set` hook's
  deny, a flag file that could not be written) it rejects with the reason. `scope` takes only `user` today.

There is no tldr pane; `/junkd:tldr` stays the command on Claude Code. The module is Claude-only: Codex and Kimi
run the shell hook and `tldr-flag` as before (OpenCode only `tldr-flag`), and `tldr_enabled` does not apply there.

## ctx-limit and ctx-tokens

Two context tools that work on every host. `ctx-tokens` reads how full the context is from the session transcript;
`ctx-limit` sets a context-size limit that a per-prompt hook enforces.

### Usage

```text
/junkd:ctx-limit 300k          # set the limit and turn the guard on (also 400000, 1m)
/junkd:ctx-limit on            # on at the last threshold (300k by default)
/junkd:ctx-limit               # status (also `status`)
/junkd:ctx-limit off           # off
/junkd:ctx-limit action warn   # block | warn | cmd
/junkd:ctx-limit cmd terminal-notifier -message "ctx limit hit"   # the command, and action cmd
/junkd:ctx-tokens              # how full the context is: ctx 61k (61951) | out 562
```

Past the threshold the hook does one of three things:

- **block** (the default): the prompt is refused until you `/clear`, `/junkd:handoff`, or `/junkd:ctx-limit off`.
- **warn**: a warning goes into the context and the prompt runs.
- **cmd**: your command runs with `CTX_TOKENS` and `CTX_LIMIT` in its environment, and the prompt runs.

The guard never blocks its own way out: `/junkd:ctx-limit`, `/junkd:handoff`, `/junkd:handon`, `/junkd:ahandoff`,
`/clear`, `$ctx-limit`, `$handoff`, `/skill:ctx-limit`, `/skill:handoff`, `/skill:handon` and the OpenCode
wrappers `/ctx-limit`, `/handoff`, `/handon` always pass. Whole names only: `/ctx-limiter` or `$handoffs` is
blocked like any prompt.

`ctx-tokens` keeps its CLI: `ctx-tokens` prints the context tokens as a bare number, `-h` the human form,
`<file.jsonl>` reads that transcript, `--codex`, `--kimi`, `--claude` pick the host, `--cwd <dir>` the project.
Without a flag it finds the session of the host `host-lib` detects; the flags override that. "Context" is the last
turn's input side (input + cache creation + cache read): what fills the window. `-h` and `--json` add the window and
what is left of it when the window is known: Codex from the transcript (`model_context_window`); Claude Code from
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/ctx-window/<session id>`, the live window the junkd hooks module writes on
each measurement (no file, no window shown); Antigravity CLI from `<junkd data>/ctx-window/<conversation id>`, the
window its status line reports, which `statusline.sh` records on each render (the handoff gate, `ahandoff-ctl arm` and
`status` read the same file, so they agree with the 🪃 segment). With no such file (no status line, or a headless
factory worker) 1,000,000 is assumed and marked `(assumed)` in `-h`, `"window_source": "assumed"` in `--json` (`"host"`
and `"transcript"` otherwise), and `~` in the 🪃 segment.

### Settings

Four rows (`/config` key `junkd.<row>`); the junkd pane shows the first three in its ctx group:

| Row | Type | Default | Meaning |
|---|---|---|---|
| `ctx_enabled` | boolean | `false` | The guard on or off, the same switch as `/junkd:ctx-limit on|off` |
| `ctx_threshold` | number | `300000` | The limit in tokens: a whole number, 1000 or more; `300k` and `1m` are read too |
| `ctx_action` | choice | `block` | `block`, `warn` or `cmd` |
| `ctx_cmd` | string | `''` | The shell command of action `cmd` |

**The files are the shell-side truth.** The hook is a shell script and reads no `$.config`, so three files under
`~/.claude/junkd/` (`$CLAUDE_CONFIG_DIR/junkd/`) stand in for the rows: `ctx-limit-threshold` (there while the
guard is on, holding the limit), `ctx-limit-action`, `ctx-limit-cmd` (none while it is empty). A write to a row,
through `/config`, the pane, `$.junkd.set` or `/junkd:ctx-limit`, writes its file first and then the row; a row
that is refused puts the file back. `ctx_threshold` changes the file only while the guard is on (the row keeps the
number `ctx_enabled` writes). `$.junkd.get` answers from the files, so a change made with the skill's CLI
(`./bin/ctx-limit`) shows there too.

### Hosts

| Host | Command | State files | Hook |
|---|---|---|---|
| Claude Code | `/junkd:ctx-limit`, `/junkd:ctx-tokens` | `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/ctx-limit-*` | `hooks/hooks.json`, UserPromptSubmit; block is exit 2 |
| Codex | `$ctx-limit`, `$ctx-tokens` | `${CODEX_HOME:-$HOME/.codex}/junk-drawer/junkd/ctx-limit-*` | `.codex-plugin/hooks.json`, once you trust it; block is `{"continue": false}` |
| Kimi Code | `/skill:ctx-limit`, `/skill:ctx-tokens` | `${KIMI_CODE_HOME:-$HOME/.kimi-code}/junk-drawer/junkd/ctx-limit-*` | the manifest's `hooks`; block is exit 2 |
| OpenCode | `/ctx-limit`, `/ctx-tokens` (the wrappers) | `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer/junkd/ctx-limit-*` | none: the limit is recorded, not enforced |

On every host but Claude Code the skill runs `./bin/ctx-limit` and `./bin/ctx-tokens` from its own folder, and
`host-lib` tells the host (`JUNK_DRAWER_RUNTIME` overrides). The CLI exits 2 on a host it cannot tell and writes
nothing; the hook exits 0 there, so the guard never blocks on a guess. `on` with no threshold set uses 300000 on
Claude Code and 200000 elsewhere. The hook reads `token_count` events on Codex, `step.end` usage records on Kimi
Code (found from the hook's `session_id`), and the usage blocks of `transcript_path` on Claude Code; no usage
record it knows, and it lets the prompt through. Neither the Codex nor the Kimi transcript layout is a stable API:
the host's own context footer is the stable reference.

## statusline

A colored status line for Claude Code. Segments, separated by a dim `│`:

`ctx` (cyan: context free and used) · `branch` (green) · `⑂worktree` (magenta, only in a linked worktree) · `model`
(bold blue) · `effort` (yellow) · `limits` (the 5h and weekly rate-limit use, green, orange past 50%, red past 80%)

### Usage

```text
/junkd:statusline              # toggle the statusline pane
/junkd:statusline on           # wire it into settings.json (the statusline_enabled row)
/junkd:statusline off          # take it out again
/junkd:statusline status       # on, off, or off (<your own command>), and the segments that are off
```

The status line is on by default: the first session start with junkd copies `bin/statusline.sh` to
`~/.claude/junkd/statusline.sh` and points `statusLine` in `~/.claude/settings.json` at that absolute path (a
plugin path is a versioned cache, and `${CLAUDE_PLUGIN_ROOT}` does not resolve in settings.json). It does so only
where settings.json has no `statusLine` (or `null`) or one that is junkd's. A `statusLine` of your own is never replaced:
turning the row on refuses with the reason (`bin/statusline-setup on --force` from the skill folder replaces it),
and `off` leaves it alone. At every session start, while the row is on, a copy that differs from the plugin's (a
plugin update) is copied again. Every write backs settings.json up to `settings.json.bak`, goes through a symlink
to the real file (temp + `mv`), and never touches a settings.json that does not parse.

### Settings

| Row | Type | Default | Meaning |
|---|---|---|---|
| `statusline_enabled` | boolean | `true` | `statusLine` points at junkd's line: true runs `bin/statusline-setup on`, false `off`; a refusal is the deny and the row stays |
| `statusline_ctx` | boolean | `true` | Draw the context segment |
| `statusline_branch` | boolean | `true` | Draw the git branch |
| `statusline_worktree` | boolean | `true` | Draw the linked worktree's folder |
| `statusline_model` | boolean | `true` | Draw the model's name |
| `statusline_effort` | boolean | `true` | Draw the effort level |
| `statusline_limits` | boolean | `true` | Draw the 5h and weekly rate limits |

The renderer reads the segment rows from settings.json itself at every draw (`pluginConfigs`, one entry's
`options.statusline_<segment>`): a missing key or entry, a settings.json that does not parse, or no `jq` draws the
segment. A segment off takes out exactly it and its separator.

#### Which `pluginConfigs` entry (the key)

Claude Code stores a plugin's rows under `pluginConfigs["<plugin>@<source>"]`: `junkd@inline` for a session started
with `--plugin-dir`, `junkd@<marketplace>` (for example `junkd@junk-drawer`) for an installed copy. Both can sit in
one settings.json, and each session writes its toggles to its own entry. The wired command therefore names the entry:

```
statusLine.command = ~/.claude/junkd/statusline.sh --config junkd@inline
```

The renderer reads exactly that entry. With no `--config` (a command from before the key existed) it merges all
`junkd@*` entries by [the shell rule](#settings): the copy under `~/.claude/junkd/` never runs from the plugin cache, so
it knows no marketplace. The
module derives its key from the plugin's folder (`<config>/plugins/cache/<marketplace>/junkd/<version>` is
`junkd@<marketplace>`, any other folder is `junkd@inline`; the engine does not hand a module its own key), and
`statusline-setup on --config <key>` (every `on`, and at session start whenever the command differs, the script is
stale, or `statusLine` is missing or `null`) rewrites the script and the command. Two sessions with different keys
re-point the line at each session start: the one started last wins. The statusline pane shows the key
(`config: pluginConfigs junkd@inline`) and warns `two junkd configs: <key> wins` when another `junkd@` entry exists
in the file or the wired command reads a different one.

#### The line follows the switch

Turning the row off (`/junkd:statusline off`, the `a` key of the pane, `/config` → junkd → `statusline_enabled`, or
`$.junkd.set`) removes `statusLine` from settings.json and the copy `~/.claude/junkd/statusline.sh`; on writes both
again. Claude Code reads `statusLine` from settings.json live: measured on 2.1.306, the line goes or comes back about
a second and a half after the flip, with no prompt sent and no restart. One case waits for the next turn: a line written
for the first time by the session start (a fresh install, or an update that changes the command) is not drawn until
Claude Code has read the file again, which it does at its next turn. junkd calls nothing to make it redraw sooner: the
engine's typings have no call for the status line, and a poll is not added. One trap lived here: Claude Code keeps its own copy of settings.json and writes it back whole when a `/config`
row changes, so a line the script had just removed came back with the row's write (and a line it had just written was
lost), leaving the row off and the line drawn by a script that was gone. The row's write now waits until Claude Code
has read the file the script changed (`$.settings.read` shows its copy; the wait gives up after 5 s), and after the
write the file is checked once more and the script runs again if it does not say what the row says. The same holds at
session start: another writer of settings.json (the output-style step of `setup.sh`, the host's first writes) can drop
the freshly written line, so the start looks again 3 s later and wires it once more if it is gone while the row is on.

The `wired` switch in the pane shows the real `statusLine` in the user's settings.json (junkd's command, with or
without `--config`), not the `statusline_enabled` row: the row can be on while the line is gone, and a press then
wires it, a press while it is wired takes it out. `"statusLine": null` counts as none.

The junkd pane shows `statusline_enabled`; its `settings ▸` opens the statusline pane: the enabled switch (`a`), one
switch per segment (`b`–`g`), and a preview of the line for your choice (the renderer run on a sample session:
model "preview", the project folder, 61k of a 200k context used, the rate limits at 12% and 33%; drawn without its
colors). `q` closes it; `$.junkd.open({ pane: 'statusline' })` toggles it.

#### The pane after a flip

Every write of a row (a click, `a`–`g`, `/config`) makes Claude Code read `pluginConfigs` again and load junkd's module anew
while the pane is still on the screen. The new copy starts with nothing in memory and takes the pane back at once: it finds
`statusline` among the panes Claude Code has up, draws the switches, the key row and the preview from the files, and shows
the note of the flip (kept in the plugin's `$.store` for 10 s, since the copy that wrote the row is cancelled before it can
say how it went). Before 0.11.9 none of this happened: after the first flip the `wired` switch read off while the line was
on, the preview read `(nothing to draw)`, `/junkd:statusline` opened a pane that was already up, and the `config:` row was
gone, so every row below it moved up by one and a click aimed where a row had been hit its neighbour (the last one, nothing).
The `config:` row is now drawn from the first frame, whatever has been read.

A press on a switch is served by the module's `ui.press` hook, not by the closure of the drawing (that closure is gone for
a moment after a reload), and flips the row as it stands when the press is served, not as the drawing held it. It waits for
a script of the session start that is still rewriting settings.json, or its row is lost in the rewrite. While the wired
switch is being applied (it waits up to 5 s for Claude Code to read the file, and the write that ends the wait cancels what
the old copy still waits for) a press on any switch is refused with a note, `press again in a moment`. The limit that is
left is Claude Code's: after a write it takes about a tenth of a second to load the module, and a press that lands in that
moment can be dropped, so two presses less than about 0.3 s apart can lose one. A second click within half a second of
the one before is a double click to the terminal (it selects text), not a press.

### Hosts

The custom line is a Claude Code and Antigravity CLI feature. Codex CLI: the skill (`$junkd:statusline`) proposes the native `[tui].status_line` list in
`config.toml`; Desktop does not render it. Kimi Code: a fixed footer, themes only. OpenCode: no status line to configure (no `/statusline`
wrapper either: `bin/opencode-commands.sh` skips the skill).

## tools

Claude Code only: a pane of the hooks module. `/junkd:tools` opens or closes it; `/junkd:tools agents`, `tools`,
`mcp` or `skills` opens it on that tab, or switches to it while it is up. It is also the fifth tab of the
`/junkd` set, `settings ▸` on the tools group opens it on its Agents tab, and another mod calls
`$.junkd.open({ pane: 'tools', route })`. On Codex, Kimi Code and OpenCode the `tools` skill says in one line that
the pane is a Claude Code mod and the host has none.

The four tabs:

1. **Agents** — a tree of this project's live agents over the repo's worktrees (`git worktree list
   --porcelain`). The root is the main checkout with its branch and is always there. Another worktree is a node,
   by its folder name and branch, only while a live agent sits in it; the rest (finished agents' leftovers,
   detached, `orch/run`, `T<n>` and `agent-*` worktrees) are one dim footer line, `30 worktrees without a live
   agent`. Each agent sits under the worktree its directory is in (the `cwd` its spawn gave it, else the session's
   directory at the spawn); an agent in no worktree, or one spawned before the module loaded, sits under the
   root. A row shows the status glyph (`●` running, `◐` waiting, `○` done, in the theme's success, warning and
   inactive colours), the name, the agent type and the model it got. **Live** is running, or waiting: a prompt,
   or an implementer that reported and waits for its next review or fix round. The agent list calls that one
   completed, so the watchdog's records decide: a stop record, no stop sent and its task still open is `kept`
   (shown as waiting, `◐ ... · idle 4m`); a stopped agent, a reviewer that reported, a task that is done or
   blocked, and a completed, failed, killed or dropped agent are out. With no verdict (the watchdog off, a nested
   agent) the list's status decides. Only this project's agents are listed: the ones whose directory (the
   spawn's `cwd`) is in a worktree of the session's repo, the main checkout included; the records hold no project
   of their own, so the spawn's directory is the match, and an agent with no spawn record counts as this
   project's. The agents of other projects are left out and counted in the footer (`30 worktrees without a live
   agent · 2 other projects`), in both views. `a` shows everything of this project: every worktree and the finished
   agents too (finished rows end in `done`); `a` again goes back to the live view. The choice holds for the
   session, through refreshes, tab switches and `/clear`, and starts as the live view. Outside a repo the root is
   the session's folder.
2. **Tools** — one row per tool the model called: on the main loop (`main`), in subagents (`sub`), and `≈tokens`
   of the results it read (characters ÷ 4). Most calls first. Every MCP tool folds into one `mcp (N servers)` row;
   the MCP tab has them per server.
3. **MCP** — one row per MCP server: calls, tools loaded/total and the schema `≈tokens` from the session's usage
   summary (`$.session.usage({ breakdown: 'summary' })`, estimated locally), and the result `≈tokens`. `no MCP
   server` when the session has none.
4. **Skills** — one row per skill run: `via slash` (you typed `/<skill>`: a plugin's or your own skill or command)
   or `via tool` (the model's `Skill` call), the count, and when it last ran (`3 m ago`). A typed run the model
   also answers with a `Skill` call within 2 seconds counts once. Built-in commands, MCP prompts, another plugin's
   `$.command.run` and the pane toggles are not counted.

What is counted is the model's own calls (another plugin's `$.tool.call` is not); a refused call is not. The
counters start with the session and start over at `/clear` and `/resume`; the folded nodes, the selection and the
tab stay. The tree is read again every `tools_refresh` seconds while the pane is open, at every agent spawn, at
every turn's end, and on `r`. The reading stops when the pane closes (`q`, its `✕`) or when its drawing fails.

### Keys

| Key | Does |
|---|---|
| `1`–`4` | Agents, Tools, MCP, Skills |
| `↑` `↓`, `j` `k` | Move the selection along the tree's rows (the arrows move the focus ring, which is the selection) |
| `enter` | Fold or unfold the selected node (a worktree, the root); the fold is kept per node across refreshes |
| `a` | Agents tab: show everything of this project (every worktree, finished agents), or the live view again (the default); the footer counts the worktrees without a live agent and the other projects' agents |
| `r` | Read the agents, the worktrees and the MCP schemas again now |
| `t` | Show this session's transcript: in Finder on macOS (`open -R`), its folder elsewhere (`xdg-open`); the outcome is a toast |
| `q` | Close the pane |

`space` does not fold: Claude Code presses a focused button with `enter` only, and a button's hotkey is one digit
or one letter. The transcript is the `<session id>.jsonl` (else the newest `.jsonl`) in the project folder Claude
Code keeps for the session's directory, `~/.claude/projects/<the directory, each character not a letter or digit
a dash>/`; `$.session` names no transcript path.

### Settings

| Row | Type | Default | Meaning |
|---|---|---|---|
| `tools_enabled` | boolean | `true` | Off: the pane closes, its tab leaves the `/junkd` set, `/junkd:tools` and `$.junkd.open({ pane: 'tools' })` say it is off, and nothing is counted (what was counted is dropped) |
| `tools_refresh` | number | `60` | Seconds between two reads while the pane is open. Clamped to 10–600 (a value under 10 is 10, over 600 is 600); a value that is no number is refused |
| `tools_agents_only` | boolean | `false` | The Agents tab leaves out the worktrees with no agent of this session (the root stays) |

`tools_enabled` is the group's one row in the junkd pane. `tools_refresh` and `tools_agents_only` are `/config`
rows only (`junkd.tools_refresh`, `junkd.tools_agents_only`), also read and written by `$.junkd.get/set`: the
group has no settings tab of its own, so its `settings ▸` opens the tools pane on its Agents tab. A switch takes
`true`, `'true'` or `'on'` as on, anything else as off, by `$.junkd.set` and by the `/config` menu alike. The
manifest keeps `tools_refresh` to its type and default: Claude Code refuses a whole module whose stored value is
out of a manifest range, so the bounds live in the module.

Hosts: Claude Code only (a hooks-module mod). Codex, Kimi Code and OpenCode have the `tools` skill, which answers
in one line that the pane is a Claude Code mod.

## explain

`/junkd:explain <topic>` explains a topic from the current repo or conversation in one of three formats, picked by
the topic. It is Markdown only: no hook, no setting, no pane, and it never writes into the repo.

| Topic | Route | Result |
|---|---|---|
| Numbers that can change (a config value, a formula with knobs, a rate limit, a threshold) | slider page | One self-contained HTML file with a slider per parameter and a live readout; the reply is its absolute path plus two sentences |
| Structure or flow (modules, call graph, state machine, pipeline, request path) | Mermaid | One inline `mermaid` block of at most 25 nodes plus two sentences |
| Anything else | STE text | At most 12 short sentences, no headers |

The model looks for numbers that can change first, then for "how does X flow / what calls what / which states", else
it writes text. When it cannot tell, it asks one question and never answers in two formats.

The page has no `http(s)` load, no `fetch` and no module script. It lands in the session scratchpad
(`$CLAUDE_SCRATCHPAD`, or the path the host names), elsewhere in `${TMPDIR:-/tmp}/junkd-explain/`. On Claude Code,
when the Artifact tool exists, the page is also published as an Artifact; the other hosts have no such tool and stop
at the path. Hosts: Claude Code (`/junkd:explain`), Codex (`$explain`), Kimi Code (`/skill:explain`) and OpenCode
(`/explain`).

## deep-research

`/junkd:deep-research <question>` researches a broad question on the web. It is Markdown only: no hook, no setting,
no pane. The model acts as the lead researcher: it splits a broad question into 3 to 5 tracks that do not overlap (a
narrow one gets a direct answer or at most 2 tracks), gives each track to a research sub-agent with its own angle, time
frame, source scope and a budget of 8 to 12 searches, and writes one report. The sub-agents check claims against
primary sources and return exact quotes with URLs; on an empty budget they return what they verified plus the open
gaps. The lead allows at most one follow-up pass, and a fresh check of the numbers only for a high-stakes report.

The report opens with a two-sentence summary, cites inline with clickable links and ends with `## Unresolved`. It goes
to `.orch/research/<slug>.md` when the repo has `.orch/` (never overwritten: `-2`, `-3`…), else into the reply. On
Claude Code each track is an `Agent` call with `model: sonnet` (`WebSearch`, `WebFetch`); on Antigravity CLI an
`invoke_subagent` of type `research` (`browser` for full or logged-in pages); a host with no sub-agents runs the tracks
one after the other. Hosts: Claude Code (`/junkd:deep-research`), Codex (`$deep-research`), Kimi Code
(`/skill:deep-research`) and OpenCode (`/deep-research`). The workflow is inspired by the deep-research skill of
google-gemini/demolab (Apache-2.0).

## security-audit

`/junkd:security-audit [full|last] [--budget N] [--from <ref>] [--severity low|medium|high] [<path>...]` runs the
orch `security-auditor` role on demand. The model only fixes the scope, cuts it into units and briefs the auditors;
`bin/security-checkpoint` does the deterministic parts and `bin/security-gate` gives the verdict.

- `full` audits the whole repo. The model cuts `git ls-files` into units by subsystem or top-level area (no vendored,
  generated, lock or binary files) and runs one auditor per unit in parallel on scope `paths`, at most `--budget`
  auditors (default 6; each keeps its own cap of 3 refuter helpers). The units that did not fit are listed as not
  covered and the run is `incomplete`.
- `last` (the default) audits only `git diff <checkpoint>...HEAD`, as a partial audit: usually one auditor, split by
  area within the budget when the diff is large. The findings of the previous local run that are still open are
  re-checked, and the rejected ones are not raised again (skipped when there is no earlier run on this machine).
  `--from <ref>` replaces the checkpoint. No checkpoint and no `--from`: the skill does not guess; it offers `full`
  or `--from <ref>`.
- Trailing paths restrict either mode; `--severity` is the gate threshold (default `capabilities.security.severity`
  of `.orch/config.md`, else `high`).

`security-checkpoint merge` joins the units into one `findings.json` (ids prefixed `<unit>:`), `run.json` and
`security-audit.md` in `.orch/security/runs/<UTC stamp>-<short sha>/`. The runs stay local:
`.orch/security/.gitignore` ignores `runs/`, so vulnerability details never land in git.

The checkpoint `.orch/security/checkpoint.json` (`sha`, `date`, `mode`, `base`) is committed, so it is shared by
every machine of the user. `security-checkpoint set` writes it only after a run whose gate is PASS (not FAIL, so the
next `last` run re-audits the range together with the fix), that was not path-restricted and, for `last`, whose range
starts at or before the existing checkpoint (a `--from` after it would skip unaudited commits); the skill never commits: it tells the user to commit the file.
On a branch that is not `base`, `date` is the fork point's date, so the fallback below never skips a base commit that
landed meanwhile. `resolve` uses `sha` when it
is an ancestor of HEAD, else (after a squash merge or a rebase) the newest commit of `base` at or before `date`, and
says which. Anyone who can commit can edit the file, so `resolve` rejects a malformed sha or date, a future date and a
date after the commit's own, and prints a provenance line (who last committed the checkpoint, how many commits
touched it since the start, uncommitted local edits); a `last` reply repeats it. `init` and `set` never write through
a symlink or outside the repo. Exit codes: 0 done, 2 bad arguments, an unreadable file or a refused write path, 3 no
checkpoint (or no earlier run for `prev`), 4 no commit found, 5 the checkpoint was not moved, 6 the checkpoint was
rejected.

The reply is the gate line, the counts, the local report path, whether the checkpoint moved, and each confirmed
finding at or above the threshold with `file:line`. On Claude Code each auditor is an `Agent` call with
`subagent_type: "junkd:security-auditor"` and `model: "opus"`; on Antigravity CLI an `invoke_subagent` of type
`security-auditor`; other hosts inline `./roles/security-auditor.md` into a sub-agent. Hosts: Claude Code
(`/junkd:security-audit`), Codex (`$security-audit`), Kimi Code (`/skill:security-audit`) and OpenCode
(`/security-audit`). The method is inspired by
[cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) (MIT).

## dashboard

The orch run as a local web page: the task board (todo, in progress, verify, done; blocked under todo) with each
task's round, AC and ACX counts and its last verdict note; a timeline of the phases each agent worked on a task
(implement, verify, fix, done; a killed one hatched), with an overview strip and 1h, 3h, 12h and all zooms; the
agents with their status, model, context, last step and age of their last call; the recent events; the rate-limit
usage. No server and no fetch: the page is a file (`index.html`) that loads
`status.js` (`window.ORCH = {…}`) beside it with a plain `<script>` and reads it again every 5 seconds, so it works
from `file://`. Without a `status.js` it draws an empty board and says `status.js unreachable`.

Both live in `${CLAUDE_CONFIG_DIR:-~/.claude}/junkd/orch/dashboard/<hash>/`: `index.html` and `scale.js` (copied
from `skills/orch/dashboard/` at every open, so a plugin update reaches them), `status.js`, and the `open` flag.
`<hash>` is the handoff ids' rule (`host-lib`'s `jd_hash8`) applied to the session's git toplevel; a session in no
repo uses `_none`. The task store is the orch root's (`.orch/config.md`'s `tasks_dir`), found from inside a task
worktree too.

**Two writers of `status.js`:**

- **The hooks module** (Claude Code). `/junkd:dashboard` (or `/junkd:orch dashboard`, or `dashboard: open ▸` in
  the orch pane) writes the `open` flag, copies the page, writes `status.js`, opens the page (`open` on macOS,
  `xdg-open` elsewhere) and toasts the path. While the flag is there it writes again at every agent spawn, every
  agent's end, every turn's end and every `orch_dashboard_refresh` seconds. `/junkd:dashboard close` removes the
  flag; the page keeps its last data. A flag left by an earlier session starts the writes again at session start.
  Nothing is written while `orch_enabled` is off. Each spawn opens a phase on the task it names (its `.worktrees/<id>`
  folder, else the first task id in its name, description or prompt): `implement` for an implementer, `fix` for one
  on a task that was verified, `verify` for a reviewer. It closes at the agent's SubagentStop (with its context),
  when the agent list says done, or killed when it failed, was killed or left the list with no SubagentStop record.
  The phases live in `status.js` itself: the first write after a `/reload-plugins` reads the file back and merges,
  so the history stays. The write is atomic (`status.js.tmp`, then `mv`).
- **`bin/orch-status`** (any host, bash and jq): `orch-status [--out <dir>] [--sample] [--open]` builds the same
  file from the task store, the SubagentStop records under `junkd/orch/_agents/<session>/` (each agent done, with
  its context), the OAuth usage endpoint when the macOS keychain holds the credentials (else no
  usage) and `git` for the repo and branch. It has no phases: a shell sees no spawns. `--sample` writes the demo
  data as `status.js`, `--open` copies the page beside it, writes the flag and opens it. It exits 0 with a partial
  file rather than nothing (no jq: an empty status and a note). The `dashboard` skill runs it on the other hosts.

**The data contract** (every field optional; the page draws an empty state per section): `generatedAt` epoch ms;
`repo`, `branch`, `mock`; `window {start, end}` epoch ms; `tasks[{id, title, column: todo|in_progress|verify|done|blocked,
round, deps, ac:[pass,total], acx:[pass,total], note, implementer, verifier, worktree, lastActivity, commits,
phases[{agent, model, kind: implement|verify|fix|done, start, end, ctx, killed, note}]}]`; `agents[{name, role,
model, status: running|waiting|done|dead|queued, lastCallSec, ctx, task, round, branch, worktree, lastStep,
deadNote, events[{t, text, kind}]}]`; `events[{t, text, kind: info|pass|fail}]`;
`usage {fiveHour, week}` (percent); `watchdog {on, minutes}`. The comment at the top of
`skills/orch/dashboard/status.sample.js` holds the same, with the time formats the page also takes.

**Hosts:** Claude Code has the live writer. Codex CLI, Kimi Code and OpenCode have the `dashboard` skill (`$dashboard`,
`/skill:dashboard`, `/dashboard`), which runs `orch-status --open`: a snapshot, run it again to refresh. Codex shows the selected thread’s spawn edges (open or closed) and registered Git worktree state; edge status does not establish process liveness. An unavailable database or foreign session produces an empty agent list.

**Settings:** `orch_dashboard_refresh` (seconds between writes while open, default 30, 5–600) and
`orch_dashboard_window_h` (hours the timeline shows, default 24, 1–168), both clamped in the module (the manifest
holds no bounds: Claude Code would refuse the module over a stored value out of range), in `/config`
(`junkd.orch_dashboard_*`) and the orch pane; see [orch settings](#settings-2). `orch-status` reads the window from
`settings.json` (or `ORCH_DASHBOARD_WINDOW_H`).

## watchdog

A watchdog over the agents of this session, part of orch. It costs no tokens: on Claude Code it is engine hooks and
a 30 s timer in the hooks module; on the other hosts it is the bash script `bin/orch-watch`. No model is in the
loop, and it never respawns anything.

### The Claude Code watchdog rules

The watchdog looks at each agent the main loop spawned. An agent spawned by another agent is its parent's
business and is skipped, and the main loop itself is never watched or stopped.

- **Stall**: the agent is `running`, no tool call of its own is in flight, and its last call ended longer ago than
  its role's limit. A permission prompt (`waiting`, `◐` in the tools pane) is never a stall, and neither is a long
  call such as `sleep 90` in Bash.
- **Dead**: the agent was in the agent list at the last tick, it is gone now, and it left no SubagentStop record.
  An agent that is gone with a record finished, even if its report was lost.
- **Idle leftover**: the agent finished (it is done, or it has a stop record newer than its last move) and it is
  still listed. Whether it is stopped depends on its role.

| Role | Stall limit | Idle leftover |
|---|---|---|
| `implementer`, `lead-implementer` | `orch_stall_minutes` | Kept while its task is `in_progress` (a verify or fix round reuses it); stopped once the task is `done` or `blocked`, or after `orch_idle_stop_minutes` when the task is in no other state |
| `verify-coordinator`, `test-planner`, `ui-reviewer` | `orch_stall_minutes` + 5 | Stopped as soon as it reported: a reviewer is never messaged again |
| `orch-ops`, any agent named `pr-…` or `gh-…` | `orch_stall_minutes` | Stopped as soon as it reported |
| Any other agent | `orch_stall_minutes` | Stopped after `orch_idle_stop_minutes` |

The task of an agent is the `T<n>` in its name, else the `T<n>` of its worktree path (`.worktrees/T<n>`). Its
status is the `status:` line of the frontmatter of `.orch/tasks/T<n>.md`, read once per tick. An agent with no
task has the idle rule alone. A task file that cannot be read keeps the last status, and an agent list that cannot
be read keeps the last verdict: neither raises an alarm.

Each alarm is raised once per agent and kind (stall, dead, stopped), and cleared when the agent moves again.
`/clear` and `/resume` start the watchdog over. With `orch_enabled` or `orch_watchdog` off there is no timer and no
alarm.

### What it does (Claude Code)

- **A stop** goes through the engine's `TaskStop` tool with the agent's id (the hooks API has no agent stop
  operation). It shows a toast such as `⚠ stopped verify-T17: reported 12 min ago`. A stop that fails or is
  refused is said once and not tried again. With `orch_idle_stop` off, the leftover is reported once instead.
- **A death** shows a toast and the `⚠ 1 dead` segment under the prompt. It writes a `deadNote` into the agent's
  record (`no SubagentStop record · last: <tool> <argument head>`), so SendMessage still reaches it by id or name.
  At the orchestrator's next turn, one line rides along as context, once:
  `watchdog: impl-T17 died (no stop record, last call Bash tests/smoke.sh 18 min ago); resume it with SendMessage or spawn a fresh agent on task/T17-…`.
- **A stall** shows a toast, the `⚠ 1 stalled` segment and one line at the next turn:
  `watchdog: impl-T19 idle 16 min, last call Edit …; ping it or stop it`. Nothing else happens.
- The segment is red and hidden while nothing is wrong. A press opens the tools pane on its Agents tab, where each
  agent row carries the watchdog's verdict: `⚠ stalled 16m`, `✝ dead`, `· idle 4m` or `· stopped` (a stopped agent is out of the live view, `a` shows it).
- `/junkd:orch watchdog` runs a tick now, prints the verdict table (agent, role, status, idle, verdict) to the
  transcript and shows the counts as a toast. `/junkd:orch watchdog off` and `on` flip `orch_watchdog`.

Every stop, death, stall and reported leftover is also one JSON line `{t, agent, kind, note}` in the watchdog log:

```
${CLAUDE_CONFIG_DIR:-~/.claude}/junkd/orch/watchdog/<session id>.log
```

### Codex CLI: `bin/orch-watch`

`$junkd:orch watchdog` reports the selected project and session’s spawn edges and registered Git worktrees.
It prints agent, role, edge status (`open` or `closed`), worktree, branch and worktree state. Edge status describes
the recorded relationship and cannot establish liveness, idle time or a stop verdict. Select a session with `--session ID`,
`ORCH_SESSION` or `CODEX_THREAD_ID`, in that order. `--once` refreshes the report and exits; otherwise the helper polls
at `--interval` seconds. `--all` retains the same project and session scope. An unavailable database, missing session
or foreign session yields an empty agent list. The Codex path is read-only and has no agent-control commands.

### Process-based hosts: `bin/orch-watch`

On Kimi Code, OpenCode, Antigravity CLI and headless Claude Code, the script uses process and stop-record metadata.

```
orch-watch [--once] [--all] [--interval S] [--idle-minutes N] [--no-stop] [--session ID]
```

It reads the stop records of a session (`junkd/orch/_agents/<session>/*.json` as `scripts/orch-agent-stop.sh`
writes them; the newest session folder of this project unless `--session` names one). It finds the live agents in
the process list: `claude`, `codex` and `kimi` processes whose working directory (`lsof`, else `pwdx`, else `/proc`)
is a task worktree of this project (below the project root: `orch-state root` without its `/.worktrees/...` tail). A
process whose directory cannot be read is listed by name only. It prints one table, agent, role, status, idle and
verdict, by the rules above.

The records hold no project, so a session belongs to the project whose folder in `projects/` holds its transcript
(`<session>.jsonl`): this project's folder or one of its worktrees'; a session with no transcript found counts as this
project's. By default the table has the live agents of this project only (status `idle`, `running`, `alive`), the
ones marked `stop, report only` included. Those verdicts are available only in the process-based report; the
separate Codex graph report has no stop verdicts. A last line counts the finished ones (`done`, `gone` rows) and the live agents of other
projects (`5 finished · 2 other projects`). A process in a task worktree belongs to the task's implementer record
when it has one, not to a newer reviewer record of the same task (a fix round). `--all` lists everything: the
finished agents, the live agents of other projects
and the newest session of any project (no footer count). `--active`, the old name of the default, is still
accepted. `--once` prints it and exits 0; otherwise it prints one every
`--interval` seconds (1–3600, default 60) until Ctrl-C. `--idle-minutes` defaults to the `orch_idle_stop_minutes`
row of `settings.json`, else 10. Without `jq` it says so and exits 0.

| Host | Watches with | Stops idle leftovers |
|---|---|---|
| Claude Code | the hooks module (and `bin/orch-watch` in a headless run) | Yes, through `TaskStop`, while `orch_idle_stop` is on |
| Codex CLI | `bin/orch-watch` (scoped spawn edges and registered worktrees) | Report only; no agent control in junkd |
| Kimi Code, OpenCode, Antigravity CLI | `bin/orch-watch` (the `orch` skill's `./bin/orch-watch`) | Report only |

`--no-stop` says the same on any host. On Claude Code the plugin root's `bin/orch-watch` is the same script.

### Settings

| Row | Type | Default | Meaning |
|---|---|---|---|
| `orch_watchdog` | boolean | `true` | The whole watchdog. Off: no timer, no alarms, no segment; `/junkd:orch watchdog` says it is off |
| `orch_idle_stop` | boolean | `true` | Stop the idle leftovers the rules above name. Off: report them only (a toast and a log line, once) |
| `orch_idle_stop_minutes` | number | `10` | Idle minutes before a finished agent with no task in progress is stopped. Clamped to 1–120 |
| `orch_stall_minutes` | number | `15` | Minutes without a tool call before a running agent is stalled; a reviewer gets 5 more. Clamped to 1–120 |

The four rows are in the orch pane (`/junkd:orch panel`) and in `/config` (`junkd.orch_watchdog`, …). A switch
takes `true`, `'true'` or `'on'` as on. A minutes value is rounded and clamped in the module, and a value that is
no number is refused; the manifest keeps the rows to their type and default.

## direction

`/junkd:direction [<spec>…] [--since <ref>] [--head <ref>]` scores the code against the project's requirement
documents: the files of the `specs:` key in `.orch/config.md` (`/junkd:orch-init` proposes it from `PRD*`, `SPEC*`,
`specs/`, `docs/ARCHITECTURE*` and `docs/PLAN*`). With no `specs:` key it says so in one line and stops.

One read-only agent per spec file (on Claude Code an `Explore` agent on `model: sonnet`, never `junkd:implementer`)
gets the file, the repo root, `git log --oneline <since>..<head>` and the `done` tasks of the range. It returns one
row per requirement (heading or numbered item) with the sentence verbatim, a verdict, the evidence (`path:line`, a
test name or a task id) and one line of reasoning:

| Verdict | Means |
|---|---|
| `MET` | The code satisfies every clause of the sentence with real code-path evidence (never partial or mock/stub-only) |
| `PARTIAL` | Part of it holds; the reasoning names the rest |
| `MISSING` | Nothing in the code does it |
| `CONTRADICTED` | The code does the opposite |
| `UNVERIFIABLE` | Prose with no checkable claim, never "did not look" |

One more agent reads `git diff --stat <since>..<head>` and the done tasks for **undocumented work**: changes no spec
row claims (after a conditional completeness check that re-runs a fresh read-only pass only if any spec requirement was omitted or multiple multi-part requirements were merged). The report lands in `.orch/direction/<YYYY-MM-DD>-<short-sha>.md`: a scorecard per spec (counts per
verdict, MET over the rows that are not `UNVERIFIABLE`), the merged table, the undocumented-work table, and a
Decisions list with one checkbox per `PARTIAL`, `MISSING`, `CONTRADICTED` or undocumented row: change code or update spec (only `UNVERIFIABLE` is excluded).
Nothing else is written. A confirmed "change code" becomes an `orch-state new` task (`DIR-<n>`) whose criterion
quotes the spec sentence verbatim; "update spec" is left to you; nothing happens without your confirmation. The last
line of the reply is `DIRECTION: <met>/<total> MET — <n> decisions in <path>`.

`--head` is the code under review (default `HEAD`), read through `git show`/`git grep` when it is not checked out.
`--since` defaults to the head of the newest report when it is an ancestor of `--head`, else to the run's base
commit (outside a run, the merge-base with `default_base`); the report names both ends. Hosts: Claude Code and Antigravity CLI
(`/junkd:direction`), Codex (`$direction`), Kimi Code (`/skill:direction`) and OpenCode (`/direction`).

## egm

The egm group turns on EGM-backed task drafting: `/junkd:task-draft` drafts and reviews a task as an EGM spec with
the [egm plugin](https://github.com/google/elephant-goldfish-model) (optional; without it everything else in junkd works and `/junkd:task-draft` stops with the install line), checks, when
`egm_models` is on, that the lowest class of the model registry understands it, and writes the orch task file. With
`egm_enabled` on, `/junkd:orch` runs it before the criteria freeze of a task that is not drafted yet. The egm tab
(Claude Code, `~/.claude/junkd/models.json`) and Tab 6 (`EGM models.json`) of `junkd-web` (Antigravity CLI,
`${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/egm/models.json`) edit the model registry.

### Workflow: draft upfront, then run the 24/7 Factory

1. **Step 1 — Draft tasks interactively upfront (recommended):** Run `/junkd:task-draft <id> [input]` for several tasks
   while you are at the keyboard. Answer EGM's design and acceptance-criteria questions once — answers are recorded in
   `.orch/decisions.md` and the spec and reused across tasks — optionally probe the lowest class in `models.json`
   (`egm_models = true`), and write frozen `.orch/tasks/<id>.md` files (with `spec:` and `criteria_source: verbatim`).
2. **Step 2 — Launch the unattended 24/7 Factory (`/junkd:ahandoff` or `/junkd:orch all`):** Start the factory over the
   pre-drafted `.orch/tasks/` backlog (`/junkd:ahandoff start "/junkd:orch all"` on Antigravity CLI, or
   `/junkd:ahandoff /junkd:orch all` / `/loop /junkd:orch all` on Claude Code). Because drafted tasks already carry
   `spec:` and frozen criteria, `orch` skips drafting and runs implementation, verification, and fix rounds non-stop
   without pausing on questions.
3. **On-the-fly drafting (`egm_enabled` + `egm_answers`):** When `egm_enabled` (`EGM task drafting`) is `true`, `orch`
   runs `/junkd:task-draft <id>` before criteria freeze on undrafted tasks. With `egm_answers` = `manual` (default),
   unattended/`batch`/`all`/Factory runs pass `--unattended` and stop cleanly with `BACKLOG: WAITING`, writing
   `.orch/taskdraft/<id>/questions.md` (`A:` lines) to answer and resume; with `egm_answers` = `auto`, roles answer
   uncovered questions themselves (using the recommended option or composed free text) and log them to
   `.orch/decisions.md`, `auto-answers.md`, and `egm/gate_log.md` so unattended runs never pause.

### Settings

| Row | Type | Default | Meaning |
|---|---|---|---|
| `egm_enabled` | boolean | `false` | **EGM task drafting.** On: `/junkd:orch` runs `/junkd:task-draft <id>` before the criteria freeze of a task that is not yet drafted (EGM draft + review), and shows the `egm` tab in `/junkd` (Claude Code) or Tab 6 `EGM models.json` in `junkd-web` (Antigravity CLI). Off: `orch` writes task files as before, and `/junkd:task-draft` on Claude Code prints `task-draft is off: turn on egm_enabled in the /junkd pane (Settings, egm) or /config` and stops |
| `egm_models` | boolean | `false` | **EGM model comprehension loop.** Requires `egm_enabled = true (on)` — `/junkd:task-draft` checks that the first model of each class in `models.json` understands the spec before the task file is written (the comprehension sub-loop). Off: EGM only |
| `egm_answers` | choice | `manual` | **Questions.** Who answers the questions of `/junkd:task-draft`. `manual`: you do (AskUserQuestion/`ask_question`, or `questions.md` under `--unattended`). `auto`: nobody is asked anything; the roles answer every EGM question themselves and the skill takes the safe choice, `skip non-local`, at the inline-file confirmation; each answer is logged and listed in the closing reply ([Auto answers](#auto-answers)) |

All three are main rows of the `/junkd` pane (Settings, egm, last, after tools; `egm.enabled` takes the letter `n`,
`egm.models` the letter `o`, `egm.answers` is a choice of two buttons, `manual` and `auto`), `/config` rows on Claude
Code (`junkd.egm_enabled`, `junkd.egm_models`, `junkd.egm_answers`), and rows in `junkd-cfg` / `junkd-web` Tab 6 on
Antigravity CLI (`agy`). `true`, `'true'` and `'on'` are on, and `egm_answers` takes `manual` or `auto` in any case
(anything else is refused with `junkd: <value> is not a valid egm_answers (manual or auto)`); it is stored whether
`egm_enabled` is on or off. While `egm_enabled` is off, the `egm.models` row is dim with the title suffix
` · requires enabled` (or ` · requires egm_enabled` in `junkd-web`), its pill shows the stored value, and a flip (pane,
`/config`, or `junkd-cfg`/`junkd-web`) is refused with `egm.models requires egm.enabled = on`. Turning `egm_enabled` off
keeps the stored `egm_models`, but every reader takes `egm_models` as off while `egm_enabled` is off
(`task-draft-state settings` prints `models=false`). The skill reads the rows with `bin/task-draft-state settings`
from `settings.json` on Claude Code (`pluginConfigs`, the entry of [the shell rule](#settings), `.options.egm_enabled` /
`.options.egm_models` / `.options.egm_answers`) and from
`${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/settings.json` on Antigravity CLI (it prints
`answers=auto` only for `auto` in any case, else `answers=manual`). Codex reads its separate store using `junkd-cfg --codex`; Kimi Code and OpenCode use environment overrides.
See [Hosts](#hosts-2).

### The egm tab

The tab is the `junkd-egm` pane, titled `egm`, the last tab of the `/junkd` set on Claude Code, open only while
`egm_enabled` is on (on Antigravity CLI, **Tab 6: `EGM models.json`** in `junkd-web` provides the browser UI for
`egm_*` settings and `models.json`). Turning `egm_enabled` on while the set is open adds the tab without focus (the
junkd pane keeps the keys); turning it off closes the tab wherever it is. `settings ▸` on the egm group header opens the
pane (drawn only while `egm_enabled` is on). On a terminal narrower than 144 columns, a tab opened this way may stay
undrawn until the next frame.

Three views:

- **List** — the header `egm · models ~/.claude/junkd/models.json` with the buttons `s: settings ▸`,
  `n: Add model` and `q: ×`; one row per entry (columns `class`, `id`, `harness`, `effort`, `thinking`), the
  selected row marked `▸` with the action line `enter: Edit   x: Delete` under it (`x: Delete (confirm)` when pending);
  the dim line `D, E: reserved · classes: A haiku · B sonnet · C opus · F frontier (kimi, fable)`, and the effective
  `egm_models` value: `egm.models = true: comprehension loop uses models from this list` or
  `egm.models = false: EGM drafts tasks without models from this list`. An empty list reads
  `no models · n adds the first`.
- **Form** (`mode: form`) — `Add model` or `Edit model`: `a: class` (A B C F), `b: id`, `c: harness`
  (`claude omp opencode codex kimi agy`), `d: effort` (`default none low medium high xhigh max`), `e: thinking`
  (`— off on low medium high`), and `f: how to pass` (`suffix :level` or `param`, drawn only for thinking `on`, `low`,
  `medium` or `high`). A new entry starts as class B, harness `claude`, effort `default`, thinking `—`. An empty id is
  refused with `✗ id is empty: enter id (b)`.
- **JSON** (`mode: paste JSON`) — one object in a one-line input, prefilled for a new entry with
  `{"class":"B","id":"openrouter/<vendor>/<model>","harness":"omp","effort":"default","thinking":{"level":"high","pass":"suffix"}}`,
  with legend `class: A B C F (D, E reserved) · harness: claude omp opencode codex kimi agy · pass: suffix | param` and
  note `click or tab into field, paste · esc exits field · s parses JSON and appends row`. A multi-line paste is joined
  to one line before it is parsed, so a pretty-printed object works. A bad object shows one `✗ JSON: …` note and the
  view stays open.

The add key is `n` and the cancel key `z`, not `+` and `esc`: a Button's `hotkey` takes one digit or one lowercase
letter.

| Key | View | Does |
|---|---|---|
| `j` / `k`, arrows | list | Move the selection |
| `enter` | list | Edit the selected entry (the form) |
| `x` | list | Start a delete (`press x again to remove <id>`); a second `x` on the same row deletes it (`✓ removed <id>`) |
| `n` | list | Add an entry (the form) |
| `s` | list | `settings ▸`: focus the junkd pane of the set, or open the set |
| `a`–`f` | form | Move that field's choice to its next option (`b` focuses the id field) |
| `s` | form, JSON | Validate and save (`✓ added <id> (class <class>) in ~/.claude/junkd/models.json`; `✓ saved …` for an edit; `… from JSON in …` from the JSON view) |
| `z` | form, JSON | Cancel (`cancelled`), nothing written |
| `q` | all | Close the set, or the pane alone when it is not the set's |

| Label | Means |
|---|---|
| `class` | the capability class: A haiku-class, B sonnet-class, C opus-class, F frontier; D and E are reserved (`D, E: reserved`) |
| `harness` | the CLI that runs the model (`how junkd invokes other harnesses · keys and endpoints stay in the harness`) |
| `effort` | the reasoning effort passed to the harness (`default: per harness · none: off`) |
| `thinking` | the thinking level; `—` = the model has no thinking control (`— = unsupported`) |
| `how to pass` | how the level is passed: `suffix :level` (`<id>:<level>`) or `param` (`request parameter`) |
| `mode` | the form (`form`) or a pasted object (`paste JSON`) |

### models.json

`${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/models.json` (on Antigravity CLI:
`${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/egm/models.json`) is a flat JSON array of
entries, with no wrapper object, written as `JSON.stringify(list, null, 2)` plus a newline. Every key is written:

```json
{"class":"A|B|C|F","id":"<non-empty string>","harness":"claude|omp|opencode|codex|kimi|agy",
 "effort":"default|none|low|medium|high|xhigh|max",
 "thinking":{"level":"-|off|on|low|medium|high","pass":"suffix|param"}}
```

- **Seed.** When the file is missing, the first show of the egm tab creates the folder and writes A haiku, B sonnet,
  C opus, each with harness `claude`, effort `default` and thinking `{"level":"-","pass":"suffix"}`. A deleted file
  is seeded again on the next show. An entry with harness `claude` ignores `effort` and `thinking`. On Antigravity CLI,
  `junkd-web` Tab 6 also offers one-click Gemini ladder seeding (`flash-lite`, `flash`, `pro`).
- **Sort.** The list and the file are sorted by class (A, B, C, F), then by `id`. Two entries may share a class; an
  entry with the same `class`, `id` and `harness` as another is refused
  (`✗ duplicate model entry: <id> (class <class>, <harness>)`).
- **Validation.** The form and the JSON view share one function (`parseEntry` in `hooks/egm.ts`, mirrored in `junkd-web`);
  a missing `effort` is `default`, a missing `thinking` is `{"level":"-","pass":"suffix"}`, and a bare string `"high"` is
  `{"level":"high","pass":"suffix"}`. Each error is one `✗ JSON: …` note.
- **`.bak`.** Every write (add, edit, delete) copies the old file to `models.json.bak`, then moves a temp file onto
  `models.json`.
- **A broken file is never overwritten.** A file that does not parse or validate stays as it is; the list shows
  `✗ models.json: <reason> · fix the file manually` and refuses `n`, `enter` and `x` with the same note.
- **The fence.** A `models.json` link is resolved first, and the write is refused
  (`✗ models.json points outside <cfg>/junkd: <real>`) when the real path is not inside `<config dir>/junkd/`.

The skill reads the ladder with `bin/task-draft-state models`: for A, B, C and F, the first entry in sorted order,
one JSON line each. The registry is plain JSON, readable on every host; outside Claude Code and `junkd-web` (Antigravity
CLI) you edit it by hand.

### The optional egm plugin

egm is optional: junkd's `plugin.json` declares no dependency on it, so junkd loads, and everything but the EGM
features works, without the `egm` marketplace. To use `/junkd:task-draft`, install egm:

```bash
# Claude Code:
claude plugin marketplace add google/elephant-goldfish-model && claude plugin install egm@egm
# Antigravity CLI (`agy`):
agy plugin install https://github.com/google/elephant-goldfish-model
```

The EGM skills appear in a new session or after `/reload-plugins`. Nothing is printed at session start on any host,
and nothing in junkd installs egm: without it, `/junkd:task-draft` prints the install hint below and stops, and an
orch run with `egm_enabled` on sets the task `blocked` (`needs-spec`) with that line. The egm tab, `junkd-web` Tab 6,
and their settings edit only junkd's own files (`models.json`, the settings rows), so they work with or without egm.

`bin/task-draft-state egm` finds the EGM root with one rule:

1. On **Claude Code**, **Kimi Code** and **OpenCode**: `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json`,
   `.plugins["egm@egm"]` (the record with `"scope":"user"`, else the first), when `<installPath>/skills/egm-draft/SKILL.md`
   exists; on **Antigravity CLI (`agy`)**: `$EGM_ROOT`, `${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/egm`, or
   `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/plugins/egm`.
2. On **Codex**, only `$EGM_ROOT` is consulted. On the other hosts it is also the fallback. The file `$EGM_ROOT/skills/egm-draft/SKILL.md` must exist.
3. Else one hint line, exit 1.

Found, it prints `egm: installed` and `root=<abs>` (exit 0). The hint line per host:

| Host | Line |
|---|---|
| Claude Code | `egm is not installed: claude plugin marketplace add google/elephant-goldfish-model && claude plugin install egm@egm` |
| Antigravity CLI (`agy`) | `egm is not installed: agy plugin install https://github.com/google/elephant-goldfish-model (or git clone it and set EGM_ROOT to the folder that holds skills/egm-draft/SKILL.md)` |
| Codex | `egm is not installed: codex plugin marketplace add google/elephant-goldfish-model && codex plugin add egm@egm, then set EGM_ROOT to the folder that holds skills/egm-draft/SKILL.md` |
| Kimi Code | `junkd: egm has no Kimi package; set EGM_ROOT to an EGM checkout (git clone https://github.com/google/elephant-goldfish-model)` |
| OpenCode | `junkd: egm has no OpenCode package; set EGM_ROOT to an EGM checkout (git clone https://github.com/google/elephant-goldfish-model)` |

### Hosts

| Capability | Claude Code | Antigravity CLI (`agy`) | Codex, Kimi Code, OpenCode |
|---|---|---|---|
| `egm_enabled`, `egm_models`, `egm_answers` | userConfig rows, `/junkd` pane and `/config` | `settings.json` under `ANTIGRAVITY_APP_DATA_DIR/junk-drawer`, managed via `junkd-cfg`, `/junkd:junkd` or `junkd-web` Tab 6 (`JUNKD_EGM_MODELS=1` / `JUNKD_EGM_ANSWERS=auto` also override) | Codex: settings under `CODEX_HOME/junk-drawer` via `junkd-cfg --codex`. Kimi and OpenCode: env overrides only. An explicit run skips the gate; `JUNKD_EGM_MODELS=1` and `JUNKD_EGM_ANSWERS=auto` can override defaults on all three hosts. Codex reads persisted `egm_models` only while `egm_enabled=true` |
| `egm` tab / UI | yes (`egm` tab in `/junkd`) | `junkd-web` Tab 6 (`EGM models.json`, including Gemini ladder seeding) | no |
| `models.json` | edited in the tab (`~/.claude/junkd/models.json`) | edited in `junkd-web` Tab 6 or by hand (`egm/models.json`, supports `harness: "agy"`) | Codex: `CODEX_HOME/junk-drawer/egm/models.json`; other hosts: user edits the file by hand |
| EGM detection | `installed_plugins.json`, else `EGM_ROOT` | `$EGM_ROOT`, `${AGY_PLUGINS_DIR:-~/.gemini/config/plugins}/egm`, or `ANTIGRAVITY_APP_DATA_DIR/plugins/egm` | Codex: `EGM_ROOT`; others: `installed_plugins.json` (when Claude Code is also installed), else `EGM_ROOT` |
| Roles | agent types `junkd:task-egm`, `junkd:task-elephant`, `junkd:task-judge`, `junkd:task-goldfish` | `invoke_subagent` with native `TypeName` (`task-egm`, `task-elephant`, `task-judge`, `task-goldfish`) when installed via `bin/agy-plugin.sh` (else `self` with `./roles/<file>` inlined), resumed via `send_message` | the skill reads `./roles/<file>` and inlines its text into a generic subagent; with no subagents, it follows the role in its own thread |
| EGM reviewers | agent types `egm:egm-*` | `invoke_subagent` (`TypeName: "self"` with `<root>/agents/<file>.md` inlined, or native EGM agents if installed) | generic subagents with `<root>/agents/<file>.md` inlined |
| Harness `claude` entries | `junkd:task-goldfish` with `model: <id>` | skipped, no message (`agy` entries run via `./bin/harness-agy`) | skipped, no message |
| orch rule | yes | yes (`orch` checks `task-draft-state settings`) | Codex: opt in with `egm_enabled=true`; Kimi and OpenCode: explicit task-draft only |
| helper path | `${CLAUDE_PLUGIN_ROOT}/bin/<name>` | `./bin/<name>` inside the skill folder (including `./bin/harness-agy`) | `./bin/<name>` inside the skill folder |

The four roles live in `skills/orch/roles/` (the plugin-root `agents/` link); `skills/task-draft/roles/` holds
byte-identical copies for the hosts that read `./roles/<file>`, and `tests/smoke.sh` checks them with `cmp`.

### /junkd:task-draft

`/junkd:task-draft <id> [input] [--unattended]` (`$task-draft` on Codex, `/skill:task-draft` on Kimi Code,
`/task-draft` on OpenCode). The skill runs in the main loop: it runs the helpers, dispatches the roles, asks the user,
and writes only through the helpers. With no input and an existing `.orch/taskdraft/<id>/input.md`, that file is the
input. An input under `docs/designs/` is taken as an EGM spec (review only); any other input is context for a new
draft.

1. **Gate.** `task-draft-state settings` (off on Claude Code: one line, stop), `task-draft-state egm` (absent: the
   hint line, stop), then the resume check of `questions.md` (below).
2. **EGM spec.** One `junkd:task-egm` reads EGM's `SKILL.md` and persona files from the EGM root and follows them (it
   never calls an EGM skill through the Skill tool): it drafts or reviews the spec under `docs/designs/` and
   dispatches the EGM reviewers. Its artifacts go to `.orch/taskdraft/<id>/egm/`. It ends with `spec <path>` or
   `failed: <reason>`.
3. **Acceptance criteria.** The spec must have `## Acceptance criteria` with items
   `- AC<n>: … (modality: ui|api|test|data)`. This is the form to write. Both helpers also accept the bare
   `AC<n>: …` line, an indented item, and the markers `* `, `+ `, `<n>. `, `<n>) ` (and a `[ ]` checkbox); a line
   with no `AC<n>:` is no item. `task-probe <spec> --ac-hash` keeps the hash of the items: each item with its indent,
   marker and checkbox stripped and its trailing space trimmed (an indented line that is no item joins the item
   above), joined by newlines. Blank lines and prose do not count, so a format-only fix (bare to `- `) keeps the
   hash. `task-probe --ac-hash` and `task-from-spec` read the items by one rule (the `ac-rule` block, the same in
   both; `tests/smoke.sh` checks it) and both exit 3 when the section is missing or has no item.
4. **Comprehension sub-loop** (only with `egm_models` on). The ladder is the first registry entry per class. Before a
   non-claude harness gets the spec, the skill lists the repo files the prompt would inline
   (`task-probe --list`, `inline-files.txt`) and asks `Send these <n> files to non-local harnesses?` (`send` or
   `skip non-local`) on every such run. One `junkd:task-elephant` runs the probes up the ladder: the goldfish (a
   model with no tools and no history) answers five questions on the spec (what changes, where, which tests, what is
   out of scope, what is unclear), and `junkd:task-judge` scores the answer against the acceptance criteria
   (`understood N/M`). The elephant may add a `## Clarifications` section or split the task (`<id>a`, `<id>b`), never
   change an acceptance criterion; when one must change, it appends `## Unresolved comprehension` and stops. A
   changed acceptance criteria hash also stops the run.
5. **Task file.** `task-from-spec <spec> <id> [--probe <answer>] [--worker-class <X>] [--understood N/M] [--deps <ids>] [--root <dir>] [--force]`
   writes `.orch/tasks/<id>.md` (or the config's `tasks_dir`) in the format `orch-state new` writes: frontmatter with
   `status: todo`, `criteria_source: verbatim`, `spec:` and, with `--worker-class`, `worker_class:` (the class that understood it),
   `## Description`, `## Acceptance criteria` (`- [ ] AC<n>: ...`), `## Test matrix` when the spec has one, and, with `--probe`,
   `## Evidence: comprehension`. `--root` names the repo root (default: the git top level, else the current folder).
   `--force` keeps `deps`, `status`, `critical`, `source`, `source_updated_at` and the
   `## Verification` section of an existing file. It refuses (exit 4) while `questions.md` exists. The run ends
   with `task-draft <id>: <understood N/M on class X | EGM only> -> <task file>` and the host's orch command.

The files under `.orch/taskdraft/<id>/`: `input.md` (the free-text input orch writes), `egm/` (EGM's
artifacts and `gate_log.md`), `inline-files.txt`, the probes `probe-r<n>-<class>-<model>.prompt.md`, `.md`,
`.meta.json` and `.judge.md`, `questions.md` while a question is open, and `answers.md` and `blocks.md` (the input
files of `decisions add --file` and `questions put --file`). Git ignores the whole of `.orch/taskdraft/` in any repo:
`task-draft-state questions` (the run's first `answers` call, and every `put`) writes `.orch/taskdraft/.gitignore`
with the line `*` when that file is not there.

**Every question reaches the user** (with `egm_answers` = `manual`, the default). The skill never answers a question for the user and never takes a default: an
EGM draft gate, the review preset, an egm-resolve choice, a comprehension clarification and the inline-file
confirmation all go to the user (AskUserQuestion on Claude Code, a plain question on the other hosts), and the run
waits. In `/loop`, `batch` and `all`, orch passes `--unattended`, which changes only where a question goes, never its
answer: the open questions go to `.orch/taskdraft/<id>/questions.md` (each `## Q<n>` with its question, context and
options, and an empty `A:` line), no task file is written, and the orch run ends with
`BACKLOG: WAITING — <id>: <N> questions in .orch/taskdraft/<id>/questions.md`. You answer on the `A:` line under each
question (one of the options, your own text, or `ok` for the proposed answer, the first option), then run the orch
command or `/junkd:task-draft <id>` again: the next run reads the answers, hands them to the role, continues, and
deletes `questions.md` once the role has consumed them.

#### Auto answers

With `egm_answers` = `auto` nobody is asked anything, `--unattended` or not: no AskUserQuestion, no `WAITING <N>`, no
`questions.md`. After the decisions register, the role answers each question itself (the first option, its proposed
answer; for a `(free text)` question, an answer it composes), applies it, logs
`answered auto: <question> => <answer>` in `.orch/taskdraft/<id>/egm/gate_log.md`, and returns the block with an
`ANSWER:` line; its final line carries the count, e.g. `spec <path> (auto-answered 5)`. The skill records the
answers with `task-draft-state decisions add <id> --source auto` (`source: auto (task <id>)`) and writes them, in the
`questions.md` layout with every `A:` filled, to `.orch/taskdraft/<id>/auto-answers.md`, a review file no helper reads
(a `questions.md` would block `task-from-spec`). The step-4 confirmation takes the safe choice, `skip non-local`, the same way (logged,
listed and in `auto-answers.md`, never in `.orch/decisions.md`). The closing reply lists every auto answer as
`<n>. <question> => <answer>`, under a `<gate>:` line per gate, then the three file paths.

**D7b (2026-11-10).** D7 ("every question reaches the user", 2026-11-08) stays the default: `egm_answers` = `manual`
is the D7 behaviour. `auto` reverses it only for those who turn it on in the settings: it asks nothing, including the
step-4 confirmation (the step-4 confirmation takes the safe choice, `skip non-local`), and every answer it takes is logged in `gate_log.md`, `auto-answers.md` and `.orch/decisions.md`
(step 4 excepted) and listed in the closing reply.

**The decisions register.** A point that is already decided is not asked again. The register has two parts: the
`## Decisions` section of the task's own spec, and the file `.orch/decisions.md`. junkd does not git-ignore
`.orch/decisions.md` or `.orch/tasks/`: they are ordinary repo files that you may commit. The file holds one block
per decision:

    ## R<n> (<YYYY-MM-DD>) <the question, one line>
    A: <the answer>
    source: <spec D<n> | questions.md of task <id> | chat | auto (task <id>)>

Before a role returns a question, it checks the register (the spec's `## Decisions` first, then
`task-draft-state decisions --match "<key words>"`). A covered question is answered from that decision and logged as
`answered from <decision id>: <question>` in `.orch/taskdraft/<id>/egm/gate_log.md`; when the spec and the file
disagree, the spec wins; when in doubt, the question is not covered. The open questions of one gate come as one
batch: one structured question per block (AskUserQuestion on Claude Code, at most 4 per call), its proposed answer
first as the `(Recommended)` option; the user picks an option or types an own answer. Every answer is appended to `.orch/decisions.md`: a session's answers with
`task-draft-state decisions add <id> --source chat --file .orch/taskdraft/<id>/answers.md`, the answers of `questions.md` by `task-draft-state questions <id> done`
before it deletes the file. The roles only read the register. The inline-file confirmation is never answered from
the register and never recorded in it. `task-draft-state` writes `questions.md` and `.orch/decisions.md` through one
checked safe-write function: a failed step exits 2 and leaves the target unchanged.

### Harnesses

`task-probe` runs a non-claude entry through `bin/harness-<name>` in an empty temp folder, under `--timeout` seconds
(default 300), with `CLAUDE*`, `ORCA_*`, `AWS_*`, `HF_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`,
`GOOGLE_APPLICATION_CREDENTIALS` and `SSH_AUTH_SOCK` removed from the environment. An adapter writes the answer, then
one JSON line (`wall_s`, `tokens_in`, `tokens_out`, `cost`). No adapter reads a credential file. Harness `claude` has
no adapter: `task-probe` writes the prompt file and exits 10, and the elephant hands it to a `junkd:task-goldfish`
(`tools: []`) with the entry's model (haiku, sonnet, opus or fable).

| | omp | opencode | codex | kimi |
|---|---|---|---|---|
| base argv | `omp -p --no-tools --no-session --no-title --no-extensions --no-skills --no-rules --no-lsp --no-context-files --cwd .` | `opencode run --pure --dir .` | `codex exec --skip-git-repo-check --sandbox read-only -C .` | Kimi Code 2.4.1: `kimi --agent-file ./kimi-goldfish.md --skills-dir ./kimi-skills -m <id> --output-format text -p <prompt> </dev/null` (`-p` is prompt mode, no TUI; `./kimi-skills` is an empty dir; kimi-cli, the legacy CLI, is not supported) |
| model | `--model=<id>` | `-m <id>` | `-m <id>` | `-m <id>` |
| prompt | `@prompt.md` | `-f prompt.md` plus the message `Answer as the attached file asks.` | stdin (`-`) | the `-p` argument (the docs do not say `-p` reads stdin; kimi's stdin is `/dev/null`); the prompt is passed in argv; visible to local users in the process list; a prompt above 120 KiB exits 2 before `kimi` is called (an argv string is capped at 128 KiB) |
| thinking `on` | `--thinking=auto` | `--variant high` | ignored | ignored |
| thinking low/medium/high | `pass=suffix`: model `<id>:<level>`; `pass=param`: `--thinking=<level>` | `--variant <level>` | ignored | ignored |
| thinking `off` | `--thinking=off` | nothing | ignored | ignored |
| effort (not `default`, not `none`) | `--thinking=<effort>` only when thinking is `-` | `--variant <effort>` only when thinking is `-` or `off` | `-c model_reasoning_effort="<effort>"` | ignored |
| "no tools" | enforced (`--no-tools`) | enforced by config, no live call: `OPENCODE_CONFIG_CONTENT` with `"permission":{"*":"deny",…}` and `"tools":{"*":false,…}` | best effort, not a guarantee: `--sandbox read-only --disable shell_tool,unified_exec,apps,browser_use,computer_use,image_generation -c tools.web_search=false -c 'mcp_servers={}'` | agent file allows no tools; MCP from the user's config is not isolated; advisory. Live (2026-11-09): kimi accepted the agent file and the model stated that it has no shell or file tools; MCP isolation is not confirmed. The adapter passes a temporary Markdown agent file `./kimi-goldfish.md` with `--agent-file`: frontmatter `name`, `description`, `tools: []` (the docs: "disables all tools") and `disallowedTools` listing the 23 built-in tools of the tools page plus `mcp__*`; the body is the whole system prompt. No flag turns MCP off: servers from `~/.kimi-code/mcp.json` and plugins may still connect, their tools cut by the agent file. `-p` runs under the `auto` permission policy (no approval) |
| tokens / cost | null / null | null / null | null / null | null / null |
| test status | flags checked against `omp --help` (v18.17.0); stub test | flags checked against `opencode run --help`; stub test; the no-tools config has had no live call | written from `codex exec --help`; stub test; **no live call** | argv and agent file from the Kimi Code docs and `kimi --help` (2.4.1); stub test; two live runs failed (the TUI, then `unknown option '--quiet'`); the 2.4.1 argv was confirmed live on 2026-11-09 |

The codex flags are given in short form: the adapter passes each `--disable` on its own, and also
`-c 'web_search="disabled"'`. Codex may add a tool surface these flags do not cover, so its answer is untrusted text:
`task-probe` only writes it to a file for the judge and never runs it.

`bin/harness-agy` handles `harness: "agy"` (Antigravity CLI 1.5.18) with
`agy --sandbox --disable-slash-commands --agent agy-goldfish --output-format text --model <id> [--effort <lvl>] -p <prompt> </dev/null`
plus a local `.agents/hooks.json` `PreToolUse` deny hook and `tools: []` agent definition (prompt capped at 120 KiB,
stub-tested in `tests/task-draft.sh`).

### Untested

`tests/task-draft.sh` runs every harness through a stub, and no test calls a model. Live calls so far: omp was
confirmed live (no tools, the answer in prose). kimi (Kimi Code 2.4.1) was called live twice before the current argv:
the first run had no print flag and opened its interactive UI (the TUI bug the `tui output` check now answers), the
second used kimi-cli flags and stopped at `error: unknown option '--quiet'`. The 2.4.1 argv (`-p` prompt mode, a
Markdown agent file with `tools: []`) is confirmed live: on 2026-11-09, run
through `task-probe`, it exited 0. The answer was plain text in transcript style (a `• ` prefix, wrapped lines
indented by two spaces), with no TUI output; thinking went to stderr; the relative `--agent-file` and `--skills-dir`
paths worked. The model stated that it has no shell or file tools: it did not create the file the test spec asked
it to create and printed no directory listing. MCP isolation is not confirmed: MCP servers from the user's config
are still not isolated, so kimi's no-tools stays advisory. Kimi Code stores a session for every run in the
user's Kimi home (stderr prints `To resume this session: kimi -r session_<id>`), so the prompt text stays there; the
adapter does not delete it, because adapters never handle the user's home or credential files. opencode and codex
have had no live call. The omp, opencode and codex flags come from each CLI's `--help` (omp v18.17.0,
`opencode run`, `codex exec`), the kimi argv and agent file from the Kimi Code docs and `kimi --help` of 2.4.1; the
opencode no-tools settings, the codex tool switches and kimi's MCP isolation are unchecked until a live run. The
whole agent flow (EGM gates, the comprehension sub-loop, the `questions.md` resume) is checked by hand, not by a
test.

## Files

- `hooks/index.tsx` — the one hooks module: `$.junkd` and the hooks more than one feature needs (session start,
  `tool.call`, `command.run`, the prompt hint line); it composes the feature files below.
- `hooks/settings.ts` — the mirror of the manifest's `userConfig` rows (checked against it by `tests/smoke.sh`);
  `hooks/dispatch.ts` from a row or a pane to its feature; `hooks/feature.ts` the shapes they share.
- `hooks/core.ts` — the core rows: `core_output_style` and its flag file, `core_cache_check_sessions`.
- `hooks/cache.tsx`, `cache-lib.ts` — the prompt-cache check at session start (`scripts/cache-check.sh`) and its
  band above the prompt.
- `hooks/handoff.tsx`, `handoff-lib.ts`, `handoff-ui.tsx`, `handoff-views.tsx` — handoff: the auto loop, the 🪃
  segment, its pane.
- `hooks/orch.tsx`, `orch-lib.ts`, `orch-views.tsx` — orch: the main-loop guard, its pane.
- `hooks/watchdog.ts`, `watchdog.tsx` — the agent watchdog: the rules and the tick, `$`-free; the timer, the stops,
  the ⚠ segment, the log and the line at the next turn.
- `hooks/tldr.tsx` — tldr: the sentences default and the flag files `tldr-on`, `tldr-off`.
- `hooks/ctx.ts` — ctx: the rows, their files `ctx-limit-*`, `/junkd:ctx-limit`, the move of the old files.
- `hooks/statusline.tsx`, `statusline-views.tsx` — statusline: the rows, `statusline-setup` on|off, the refresh at
  session start, `/junkd:statusline`, its pane.
- `hooks/tools-pane.tsx`, `tools.ts`, `tools-views.tsx` — tools: the pane, its poll and the settings group; the
  counters, the worktree parser and the agents tree; the four tabs.
- `hooks/panel.tsx`, `junkd-views.tsx` — the /junkd frame and the set.
- `hooks/egm.ts` — the egm registry schema, `parseEntry`, sort and seed, and the tab state (`$`-free).
- `hooks/egm-views.tsx` — the egm tab's list, form and JSON views (`$`-free).
- `hooks/egm-pane.tsx` — the egm settings group and the egm tab: get/set, show/hide/open, `models.json` reads and writes.
- `hooks/dashboard.tsx`, `dashboard.ts` — the orch dashboard: `/junkd:dashboard`, the phases, `status.js`; the task
  store's parsers and the status builder.
- `skills/orch/dashboard/` — the dashboard page (`orch-dashboard.html`), its timeline scale (`scale.js`) and the
  demo data with the data contract (`status.sample.js`); `skills/orch/bin/orch-status` its shell writer.
- `skills/<name>/SKILL.md` — one per command (`junkd`, `handoff`, `handon`, `ahandoff`, `orch`, `orch-init`,
  `tldr`, `ctx-limit`, `ctx-tokens`, `statusline`, `tools`, `explain`, `dashboard`, `direction`, `task-draft`, `deep-research`, `security-audit`); the real helpers live inside their skill (`skills/handoff/bin`, `skills/task-draft/bin`, `skills/security-audit/bin`,
  `skills/orch/bin` (with `orch-watch`), `skills/orch/scripts`, `skills/orch/roles`, `skills/tldr/bin`, `skills/ctx-limit/bin`
  (`ctx-limit`, `ctx-limit-hook`), `skills/ctx-tokens/bin`, `skills/statusline/bin` (`statusline.sh`,
  `statusline-setup`), `skills/junkd/scripts/setup.sh`, `skills/junkd/scripts/cache-check.sh`). `host-lib` has a
  real copy in each skill that sources it (handoff, handon, tldr, ctx-limit, ctx-tokens); `skills/security-audit`
  ships real copies of `security-gate` and `roles/security-auditor.md` from `skills/orch`, and `skills/orch/bin` a real
  copy of `security-checkpoint` from `skills/security-audit`.
- `bin/`, `scripts/`, `agents/` at the plugin root — links: `bin -> skills/junkd/bin` and `scripts ->
  skills/junkd/scripts` (each entry a link to its skill's real file), `agents -> skills/orch/roles`, as the
  layout invariant of `tests/smoke.sh` asks.
- `output-styles/STE.md` — the `junkd:STE` output style. `docs/orch-guide.md` (and `.html`) — orch's long guide.
- Tests: `hooks/*.test.ts(x)` (`claude plugin test plugins/junkd`), `tests/junkd.sh`, `tests/orch.sh`,
  `tests/tldr.sh`, `tests/cache-check.sh`, `tests/ctx.sh`, `tests/statusline.sh` (its golden line in
  `tests/statusline/`), `tests/orch-watch.sh`, all run by `tests/smoke.sh`; `tests/dashboard.sh` (the page's scale
  under node and its file:// shape) and `tests/orch-status.sh` (the shell writer over fixture task stores).
