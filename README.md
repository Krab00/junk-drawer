# junk-drawer

A multi-host marketplace of independently installable plugins for **Claude Code, Antigravity CLI (`agy`), Codex, and Kimi
Code CLI** — plus a skills-only install path for **OpenCode** and other agents. It holds four plugins: **junkd**, one
plugin with durable handoffs (an automatic context-limit continuation and 5h-rate-limit resume on Claude Code and
Antigravity CLI), a project-agnostic task orchestrator (*orch*) that delegates implementation and verification to subagents and gates
acceptance criteria on real tool evidence, TL;DR summaries and terse mode, a context-size guard (*ctx-limit*) and
reader (*ctx-tokens*), a colored status line for Claude Code and Antigravity CLI, and the `/junkd` frame and Duet UI over the marketplace;
**junk-drawer**, the marketplace's cheatsheet; **relay**, a non-blocking async worker daemon (`relayd`/`relayctl`) multiplexing `codex app-server` threads with mid-turn steering, `ask_boss` callbacks, and a streaming `/v1/responses <-> /v1/chat/completions` bridge (for any OpenAI-compatible gateway, see `plugins/relay/README.md`); and **mutualist** (Claude Code only), an `Agent` tool that hands a
self-contained subtask to a non-Anthropic model over an OpenAI-format endpoint (see `plugins/mutualist/README.md`).

## Install in Antigravity CLI (`agy`)

Build and install the native Antigravity CLI packages (`junkd`, `junk-drawer`, and `relay`) from a local clone into
`${AGY_PLUGINS_DIR:-~/.gemini/config/plugins}`:

```bash
git clone https://github.com/Krab00/junk-drawer.git ~/src/junk-drawer
~/src/junk-drawer/bin/agy-plugin.sh --validate
# optional colored status line stacked beneath agy's default bar:
~/src/junk-drawer/plugins/junkd/bin/statusline-setup --agy on
# verify installation health:
~/src/junk-drawer/plugins/junkd/bin/junkd-doctor --agy
```

`bin/agy-plugin.sh` builds dereferenced native bundles (`.antigravity-plugin/plugin.json`, root `hooks.json`, all
nineteen skills across all three plugins, and all 11 orchestrator roles converted into `agents/*.md` with `inherit` / `pro` /
`flash` / `flash_lite` tiers and YAML array `tools: [...]` validated by `agy plugin validate --strict`).

Antigravity CLI notes:

- **All 19 skills** are namespaced as `/junkd:<name>` (`/junkd:junkd`, `/junkd:handoff`, `/junkd:handon`, `/junkd:ahandoff`, `/junkd:orch`, `/junkd:orch-init`, `/junkd:direction`, `/junkd:tldr`, `/junkd:ctx-limit`, `/junkd:ctx-tokens`, `/junkd:statusline`, `/junkd:tools`, `/junkd:explain`, `/junkd:dashboard`, `/junkd:task-draft`, `/junkd:deep-research`, `/junkd:security-audit`), `/junk-drawer:junk-drawer`, and `/relay:relay`.
- **Default `core_output_style: "off"`**: unlike Claude Code, Antigravity CLI leaves Simplified Technical English off by
  default so non-English sessions are never forced into English prose; enable it anytime with
  `junkd-cfg set core_output_style=ste` or `/junkd:junkd`.
- **Duet UI (`/junkd:junkd` and `/junkd:tools`)**: `/junkd:junkd` opens a fast arrow-key menu in the TUI via `ask_question` + `junkd-cfg`
  (works over SSH with no browser), while `/junkd:junkd web` (and `/junkd:tools web`, `/junkd:ahandoff web`) starts `junkd-web`, a
  100% offline 6-tab localhost panel on `127.0.0.1` (`Junkd`, `Handoff / Factory 24/7`, `Orch`, `Statusline`, `Tools`,
  `EGM models.json`). Over SSH or headless Linux, `junkd-web` never calls `open`/`xdg-open` and prints a ready-to-copy
  `ssh -L <port>:127.0.0.1:<port> <user>@<host>` tunnel command.
- **Full `/junkd:orch` runtime & 24/7 Factory (`/junkd:ahandoff`)**: `orch-agy-hook` enforces main-loop `orchGuard` on `PreToolUse`
  (blocking main-loop code edits, reviewer reuse, and `>400k` implementer resumes), injects `ORCHESTRATOR.md` and runs
  the subagent prompt-cache check via zero-token `metadata.user_markdown` on `SessionStart`, watches subagents on
  `PreInvocation`, and records subagent token usage on `Stop`. `ahandoff` runs a detached 24/7 supervisor
  (`ahandoff-run`) over `agy -p --mode auto --output-format stream-json` with 300k context handoff rotation, 5h quota
  sleep + `--resume`, question timeouts, and a 3-retry circuit breaker via `.orch/factory/{state,inbox}.json`.
- **Isolated data root**: Antigravity CLI keeps all state under
  `${ANTIGRAVITY_APP_DATA_DIR:-$HOME/.gemini/antigravity-cli}/junk-drawer/` (`settings.json`, `handoffs/`,
  `egm/models.json`, `orch/_agents/`, `orch/dashboard/`), never touching `~/.claude/`.

## Install in Kimi Code CLI

Kimi installs from a local checkout. A GitHub URL does not work: the repo root has no Kimi manifest, and a Kimi URL
cannot point at a subfolder. Clone, then, inside Kimi (the install is TUI-only):

```text
git clone https://github.com/Krab00/junk-drawer.git ~/src/junk-drawer
/plugins marketplace /abs/path/to/junk-drawer/kimi-marketplace.json
```

The marketplace command opens a picker: choose the plugin, then "Trust and install" (the dialog's default is Exit).
One plugin without the marketplace: `/plugins install /abs/path/to/junk-drawer/plugins/junkd`. A bare id
(`/plugins install junkd`) is not a Kimi command.

Plugins install per user into `$KIMI_CODE_HOME/plugins/managed/<id>/`. Run `/reload` (or start a
new session) after installing or updating. Invoke workflows as skills, for example `/skill:orch-init`,
`/skill:orch`, `/skill:tldr`, or `/skill:handoff` — or just describe the task and let the model
invoke them.

Kimi notes:

- `commands/` are Claude-only (Kimi uses the skills); junkd's hooks (tldr's terse mode, ctx-limit's guard) are
  declared in its manifest and active while the plugin is enabled; the `statusline` skill only documents Kimi's
  fixed footer (theme via `/theme`), it does not install a script.
- A local-path install keeps the plugin's symlinks, rewritten to absolute paths into your checkout (junkd's
  plugin-root `bin/` and `scripts/`, orch-init's `bin/` and `commands/`). Moving the checkout breaks them, and
  switching its branch changes what they run. The skills' own `bin/` are real copies and do not move.
- Skills in `~/.agents/skills` shadow a plugin's skills of the same name, on Kimi and on Codex: a stale
  `npx skills add -g` copy wins over the installed plugin. Remove it (or `npx skills update -g`) when you switch to
  the plugin.

## Install in Codex

```bash
codex plugin marketplace add Krab00/junk-drawer
codex plugin add junk-drawer@junk-drawer
codex plugin add junkd@junk-drawer
codex plugin add relay@junk-drawer
```

For local development, run `codex plugin marketplace add .` from the repository root. After an update,
re-run `codex plugin add junkd@junk-drawer` (and any other changed plugin), then open a new task so Codex loads the
new skills and hooks. `codex plugin marketplace upgrade junk-drawer` refreshes only a Git marketplace; for a local
source it fails with "not configured as a Git marketplace".

Invoke Codex workflows by their qualified skill names, for example `$junkd:orch-init`, `$junkd:orch`, `$junkd:tldr`,
or `$junkd:handoff` (bare names also work when resolved uniquely). Save an interactive checkpoint with `$junkd:handoff checkpoint`, open a fresh thread, and invoke
`$junkd:handon <id>` to load it. Resume a selected orch task with `$junkd:orch <id>` when ready. For detached backlog orchestration, use `$junkd:ahandoff start [--base <branch>]`; bare `$junkd:ahandoff` shows status. The host parity baseline is Codex CLI 0.174.0, with native delegation guard coverage on 0.179.0 as well. See the
[junkd host parity matrix](plugins/junkd/README.md#codex-cli-parity) for tests and limits. Desktop integration
is unverified, and Desktop does not render the native CLI footer.

Codex notes:

- Codex's installer drops every symlink: junkd's plugin-root `bin/`, `agents/` and `scripts/`, and orch-init's
  sibling links. The skills' own `bin/` are real files and work; orch-init falls back to the `orch` skill's copies.
- junkd's hooks are in `.codex-plugin/hooks.json` (the manifest names it): `UserPromptSubmit`, `PreCompact` and
  `PreToolUse` (all tool events exposed to the hook).
  Codex refuses the Claude Code-only `modules` key of `hooks/hooks.json`. Review and trust the plugin hooks in
  an interactive session ("Trust all and continue"), including the updated `PreToolUse` entry after upgrading.
  `codex exec` does not prompt for trust and only runs previously trusted hooks.
- Skills in `~/.agents/skills` shadow the plugin's skills of the same name here too: a stale `npx skills add -g`
  copy wins over the installed plugin.
- junkd keeps its Codex data (handoffs, the terse flag, ctx-limit's `junkd/ctx-limit-*`) in
  `${CODEX_HOME:-$HOME/.codex}/junk-drawer`, outside the workspace: `codex exec -s workspace-write` refuses writes
  there unless you add `--add-dir "${CODEX_HOME:-$HOME/.codex}/junk-drawer"`.

## Install in Claude Code

```text
/plugin marketplace add Krab00/junk-drawer
/plugin install junk-drawer@junk-drawer
/plugin install junkd@junk-drawer
/plugin install relay@junk-drawer
```

mutualist is optional and installed on purpose: its agent writes files and runs shell commands, and prompts and file
content go to the endpoint you configure. Read [`plugins/mutualist/README.md`](plugins/mutualist/README.md), then
`/plugin install mutualist@junk-drawer`.

handoff, orch, tldr, ctx-limit, ctx-tokens and statusline are part of junkd; every command is `/junkd:<name>`
(`/junkd:handoff`, `/junkd:handon`, `/junkd:ahandoff`, `/junkd:orch`, `/junkd:orch-init`, `/junkd:tldr`,
`/junkd:ctx-limit`, `/junkd:ctx-tokens`, `/junkd:statusline`, `/junkd:direction`, `/junkd:tools`, `/junkd:dashboard`,
`/junkd:explain`, `/junkd:task-draft`, `/junkd:deep-research`, `/junkd:security-audit`). Coming from the separate `handoff`, `orch`, `tldr`,
`ctx-limit`, `ctx-tokens` or `statusline` plugins: uninstall them and see "Moving from the handoff, orch, tldr,
ctx-limit, ctx-tokens and statusline plugins" in [`plugins/junkd/README.md`](plugins/junkd/README.md) for the renamed
commands, settings keys and state files.

After installing or updating: `/plugin marketplace update junk-drawer`, then `/reload-plugins`.

`/junkd:task-draft <id>` (off until `egm_enabled` on Claude Code) turns a task into a reviewed EGM spec and an orch task file, and with `egm_models` on checks that the lowest class of the model registry understands it (with `egm_answers` = `auto` it asks nothing and lists the answers it took); it needs the `egm` plugin, which is optional: junkd loads and works without it, and only task-draft stops with the install line (`claude plugin marketplace add google/elephant-goldfish-model && claude plugin install egm@egm`), see [egm](plugins/junkd/README.md#egm).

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
`--plugin-dir` flag is not needed.

The install is live when:

- the `✚ junkd` segment shows under the prompt;
- `junkd:implementer` (and the other `junkd:<role>` types) is in the agent list;
- `~/.claude/junkd/orch/_agents/<session>/` fills after a subagent of the session stops (the SubagentStop record
  the main-loop guard reads).

`plugins/junkd/bin/junkd-doctor` checks the same from a Claude Code shell. One PASS/FAIL line each: junkd enabled in `settings.json`, its
`installed_plugins.json` entry, the `junk-drawer` marketplace a directory source at an existing checkout, the
checkout's plugin-root `bin`, `agents` and `scripts` links resolving, and this session's `_agents` folder (INFO, not a
FAIL, when no subagent stopped yet). It reads `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`, writes nothing and exits 1 on
any FAIL. Run it through the Bash tool of a session, so it sees `CLAUDE_CODE_SESSION_ID`.

On Codex, `$junkd doctor` queries the configured hooks and their trust status for the current working directory.
Unavailable inventory is reported as unknown. `$junkd set egm_enabled=true` enables automatic EGM drafting before
criteria freeze (default off). Codex requires `EGM_ROOT` pointing to the folder holding `skills/egm-draft/SKILL.md`.
The settings file is `${CODEX_HOME:-$HOME/.codex}/junk-drawer/settings.json`, managed by
`junkd-cfg --codex`. Explicit `$task-draft` works in either state.
Trusted Codex hooks guard Astra root sessions by default, including ordinary prompts and later turns.
The guard permits planning, user interaction and native agent management. Delegate direct reads, shell work,
patches, tests and other MCP calls to a child agent. To guard all root models, run
`junkd-cfg --codex set orch_guard=always` from your shell. Set `orch_guard=off` or `orch_enabled=false` to
disable the guard. See the [Codex delegation settings](plugins/junkd/README.md#codex-cli-parity) for
Mutualist exceptions. Interactive checkpoint requests require explicit
arming with `$junkd:ahandoff arm`; inspect it with `$junkd:ahandoff interactive status`. Control the detected Codex factory with `start`, `status`, `pause`, `resume` or `answer "<text>"` after a recorded worker question. Automatic
quota recovery is unavailable on Codex. The dashboard and watchdog report scoped spawn edges and Git metadata from recorded launch directories,
with explicit refresh.

## junkd

One plugin for handoff, orch, tldr, ctx-limit, ctx-tokens and the status line, and the frame over the marketplace.
Its skills (`handoff`, `handon`, `ahandoff`, `orch`, `orch-init`, `direction`, `tldr`, `ctx-limit`, `ctx-tokens`, `statusline`,
`junkd`, `tools`, `explain`, `dashboard`, `task-draft`, `deep-research`, `security-audit`) run on every host; on Claude Code each is `/junkd:<name>`, and the hooks module adds
the automatic handoff loop, the orch main-loop guard, the panes (the tools pane among them: this session's agents over
the repo's worktrees, and the tools, MCP servers and skills it used), the live orch dashboard (a local page with the
task board and the agents' timeline; `bin/orch-status` writes a snapshot of it on the other hosts), the status
line's wiring and `$.junkd` for other mods.

- Claude Code: `/plugin install junkd@junk-drawer`, then `/reload-plugins`.
- Antigravity CLI (`agy`): `bin/agy-plugin.sh --validate` installs `junkd` and `junk-drawer` into
  `${AGY_PLUGINS_DIR:-~/.gemini/config/plugins}`; skills answer as `/junkd:<name>` (and `/junk-drawer:junk-drawer`), `statusline-setup --agy on` wires the
  status line, `/junkd:junkd` drives the Duet UI (arrow menu or `/junkd:junkd web`), and `/junkd:ahandoff` runs the 24/7 factory.
- Codex: `codex plugin add junkd@junk-drawer`; the skills answer as `$handoff`, `$ahandoff`, `$orch-init`, `$orch`, `$direction`,
  `$tldr`, `$ctx-limit`, `$ctx-tokens`, `$statusline`.
- Kimi: `/plugins marketplace /abs/path/to/junk-drawer/kimi-marketplace.json` from a clone (see "Install in Kimi
  Code CLI"); the skills answer as `/skill:<name>`, and its manifest declares tldr's terse-mode hook and
  ctx-limit's guard.
- OpenCode: `npx skills add Krab00/junk-drawer -a opencode` (see "Install in OpenCode"); the skills answer through
  the skill tool or the `/<name>` command wrappers. OpenCode has no hook, so terse mode and ctx-limit only record
  their files there.

The direction check answers as `/junkd:direction` on Claude Code and Antigravity CLI, `$direction` on Codex, `/skill:direction` on Kimi
Code and `/direction` on OpenCode: it scores the code against the spec files of `.orch/config.md`'s `specs:` key.

The TSX in-process mod panes are Claude Code only; Antigravity CLI (`agy`) provides native hooks (`hooks.json` +
`orch-agy-hook`), the detached `ahandoff` factory, `statusline-setup --agy`, and the Duet UI (`ask_question` arrow menu
plus the 6-tab localhost `junkd-web` panel with automatic SSH tunnel fallback).

`/junkd`, or a click on the `✚ junkd` segment under the prompt, opens a set of panes as tabs (junkd, handoff's,
orch's, statusline's and tools') and closes them together: `×` or `q` in any pane of the set closes the whole set at once, while
a pane opened on its own (`/junkd:orch panel`, a `settings ▸` jump) closes alone. The junkd pane has three sections:

- **Plugins**: every plugin of the marketplace, on or off at user scope; a number flips one, then
  `/reload-plugins`.
- **Settings**: junkd's setting groups (core, handoff, orch, tldr, ctx, statusline), each with its `enabled` switch
  first, edited in place and validated by the group's rules; `settings ▸` jumps into the handoff, orch or
  statusline pane.
- **Commands**: the enabled plugins' slash commands with their descriptions.

junkd also ships the `junkd:STE` output style (Simplified Technical English). At session start it
becomes the default once, and only when `~/.claude/settings.json` has no `outputStyle` yet; a style you
chose is never touched. To skip that step set `core_output_style` to `off` in `/config` under plugin
`junkd`, or pick any style with `/output-style`. Details in
[`plugins/junkd/README.md`](plugins/junkd/README.md).

### Draft upfront, then run the 24/7 Factory

For unattended runs (`/junkd:ahandoff` or `/junkd:orch all`), separate interactive spec clarification from autonomous execution:

1. **Step 1 — Draft tasks interactively upfront (recommended):** Run `/junkd:task-draft <id> [input]` for several tasks while you are at the keyboard. Answer EGM's design and acceptance-criteria questions once — answers are saved in `.orch/decisions.md` and the spec and reused across tasks — optionally probe the lowest class in `models.json` (`egm_models = true`), and write frozen `.orch/tasks/<id>.md` files (with `spec:` and `criteria_source: verbatim`).
2. **Step 2 — Launch the unattended 24/7 Factory (`/junkd:ahandoff` or `/junkd:orch all`):** Start the factory over the pre-drafted `.orch/tasks/` backlog (`/junkd:ahandoff start "/junkd:orch all"` on Antigravity CLI, or `/junkd:ahandoff /junkd:orch all` / `/loop /junkd:orch all` on Claude Code). Because drafted tasks already carry `spec:` and frozen acceptance criteria, `orch` skips drafting and runs implementation, independent verification, and fix rounds non-stop without blocking on questions.
3. **On-the-fly drafting & EGM settings (`egm_enabled`, `egm_models`, `egm_answers`):**
   - `egm_enabled` (`EGM task drafting`): When `on` (`true`), `orch` automatically runs `/junkd:task-draft <id>` on undrafted tasks before criteria freeze (and shows the `egm` tab in `/junkd` on Claude Code); when `off`, `task-draft` runs only when explicitly invoked (on Claude Code, `egm_enabled` must be `on` for `/junkd:task-draft` too).
   - `egm_models` (`EGM model comprehension loop`): Requires `egm_enabled = true (on)` — probe the lowest class of models in `models.json` for comprehension before writing task files.
   - `egm_answers` (`manual` vs `auto`): `manual` asks you interactively, or in unattended/`batch`/`all`/Factory runs stops cleanly with `BACKLOG: WAITING` and writes `.orch/taskdraft/<id>/questions.md` (`A:` lines) to answer and resume; `auto` lets roles answer uncovered questions using the recommended option (or composed free text) and log them to `.orch/decisions.md`, `.orch/taskdraft/<id>/auto-answers.md`, and `.orch/taskdraft/<id>/egm/gate_log.md` so unattended runs never pause.

## Install in OpenCode

OpenCode has no plugin layer for this marketplace, but it discovers Agent Skills natively. Install
them into a project with:

```bash
npx skills add Krab00/junk-drawer -a opencode
npx skills add /abs/path/to/junk-drawer -a opencode    # from a local checkout
```

Skills land in `.agents/skills/<name>/`, one of the directories OpenCode scans (alongside
`.opencode/skills/`); add `-g` for a per-user install. The agent sees them via its native `skill`
tool — invoke one by describing the task or asking for it by name ("use the orch skill"). The
limits of a skills-only install (next section) apply: no slash commands, no lifecycle hooks, and
`statusline` does not apply to OpenCode's TUI (its skill says so).

To get slash-command autocomplete anyway, generate thin command wrappers (one per installed
skill) into OpenCode's commands directory:

```bash
bin/opencode-commands.sh   # from a checkout: ~/.agents/skills -> ~/.config/opencode/commands
# without a checkout (arguments: [skills-dir] [commands-dir]):
curl -fsSL https://raw.githubusercontent.com/Krab00/junk-drawer/main/bin/opencode-commands.sh | sh -s -- .agents/skills .opencode/commands
```

Re-run it after `npx skills add`/`update`. It only overwrites files it generated itself, and
skips `statusline` (OpenCode has no status line to configure); `ctx-limit` and `ctx-tokens` get `/ctx-limit` and
`/ctx-tokens`. Each wrapper's description is the skill's first sentence, or its first whole words with
`...`, never cut inside a word.

junkd's helpers detect OpenCode themselves and keep its data apart from every other host, under
`${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer/` (`handoffs/`, `tldr-on`, `junkd/ctx-limit-*`). OpenCode
has no hook, so `/tldr on` and `/ctx-limit` only record their files; replies and prompts do not change.

## Install the skills only (any agent)

The workflows are also installable as plain agent skills with
[`npx skills`](https://github.com/vercel-labs/skills), which works across ~70 agents rather than the
three hosts above. This installs the skills **without** the plugins — no slash commands and no
lifecycle hooks, so `tldr` and `ctx-limit` lose their automatic hook behavior and you drive
them explicitly instead.

```bash
npx skills add Krab00/junk-drawer                     # all twenty skills
npx skills add Krab00/junk-drawer --skill orch        # just one
npx skills add Krab00/junk-drawer --list              # preview, install nothing
```

Skills land in the target agent's project directory, e.g. `.claude/skills/<name>/` for Claude Code
or `.agents/skills/<name>/` for Codex and Cursor. Add `-g` for a global install.

Each skill directory owns its files. The real helpers live inside it and the plugin root reaches
them through relative symlinks: `plugins/<p>/bin -> skills/<p>/bin`, and for junkd `bin -> skills/junkd/bin`
and `scripts -> skills/junkd/scripts` (each entry a link to the real file in its own skill: `skills/handoff/bin`,
`skills/orch/bin`, `skills/tldr/bin`, `skills/ctx-limit/bin`, `skills/ctx-tokens/bin`, `skills/statusline/bin`,
`skills/orch/scripts`) and `agents -> skills/orch/roles`.
Plugin manifests, hooks, and slash commands therefore keep resolving `${CLAUDE_PLUGIN_ROOT}/bin/...`
unchanged, `npx skills add` dereferences the links into real files with executable bits intact, and
every SKILL.md addresses its helpers as `./bin/<script>`, never `../../bin/<script>`, because a path
that escapes the skill directory breaks once the skill is copied out on its own. The direction also
matters for updates: editing a helper now changes a file inside the skill folder, so the folder's
git tree hash moves and `npx skills update` reinstalls. The reverse layout hid every such change,
because a git tree entry hashes a symlink's target text rather than the target's content.
`tests/smoke.sh` enforces the layout.

junkd's handoff ships its resume half as its own skill (`handon`), so a skills-only
install can resume a handoff by id: `/handon <id>` in Claude Code, and in OpenCode through the
wrapper `bin/opencode-commands.sh` generates.

Known limits of the skills-only install:

- `$junk-drawer` catalogs sibling skills instead of plugins, since no plugin manifests are present,
  so it cannot report versions or slash commands.
- `orch-init` and `dashboard` borrow `orch`'s helpers through a sibling symlink, so their own tree
  hashes do not move when those helpers change. Once `npx skills update` has refreshed `orch`, refresh
  them explicitly with `npx skills add Krab00/junk-drawer --skill orch-init --skill dashboard`; `add`
  always reinstalls. `dashboard`'s `orch-status` takes the page from the sibling `orch` skill.
- Codex's plugin installer drops every symlink (the plugin-root `bin/`, `agents/` and `scripts/` too).
  Under the previous layout that left Codex plugin installs with no `bin/` inside the skills at all;
  now the skills carry real files and work. `orch-init`'s sibling symlinks are still dropped there,
  which is why its SKILL.md says to fall back to the `orch` skill's copies. `handon` carries a real
  copy of `handoff-load` (and of `host-lib`, the host detection it sources), kept byte-identical by
  `tests/smoke.sh`, so it resumes a handoff on its own; `tldr`, `ctx-limit` and `ctx-tokens` carry their own
  `host-lib` copies the same way.
- The symlinks are stored in git as symlinks. A Windows clone without `core.symlinks=true` writes
  them as plain text files, which breaks the plugin-root paths, so hooks and slash commands fail for
  a plugin install made from such a clone. The skills themselves are real files, so a skills-only
  install is unaffected.

## Plugins

| Plugin | What it does | Codex / Kimi entry point |
|---|---|---|
| `junk-drawer` | Runtime catalog of the marketplace | `/junk-drawer:junk-drawer` (`agy`) / `$junk-drawer` / `/skill:junk-drawer` |
| `junkd` | handoff (`/junkd:handoff`, `/junkd:handon`; `/junkd:ahandoff` continues past a context threshold and resumes after the 5h rate limit on Claude Code and Antigravity CLI), orch (`/junkd:orch-init`, then `/junkd:orch`: implementation and independent verification through subagents; `/junkd:direction` scores the code against the spec files), tldr (`/junkd:tldr`: summarize on demand, optional persistent terse mode), ctx-limit (`/junkd:ctx-limit`: a context threshold hook that blocks, warns or runs a command), ctx-tokens (`/junkd:ctx-tokens`: context usage from Claude, Antigravity CLI, Codex or Kimi transcripts), statusline (`/junkd:statusline`: the Claude Code and Antigravity CLI status line with a switch per segment; Codex footer configuration; Kimi footer notes), on Claude Code the `/junkd` frame, and on Antigravity CLI the `/junkd:junkd` Duet UI (arrow menu + 6-tab `junkd-web` panel with SSH tunnel fallback) | `/junkd:<name>` (`agy`), `$handoff`, `$orch-init`, `$orch`, `$direction`, `$tldr`, `$ctx-limit`, `$ctx-tokens`, `$statusline` / `/skill:<name>` |
| `relay` | Non-blocking async worker daemon (`relayd`/`relayctl`) multiplexing `codex app-server` threads with mid-turn steering, `ask_boss` callbacks, and streaming `/v1/responses <-> /v1/chat/completions` translation for any OpenAI-compatible gateway | `/relay:relay` (`agy`) / `$relay` (Codex) |

## Layout

```text
.claude-plugin/marketplace.json       # Claude Code marketplace
.agents/plugins/marketplace.json      # Codex marketplace
kimi-marketplace.json                 # Kimi Code marketplace
plugins/<plugin>/
  .claude-plugin/plugin.json          # Claude Code manifest
  .codex-plugin/plugin.json           # Codex manifest and UI metadata
  .codex-plugin/hooks.json            # junkd: Codex's hooks file (hooks/hooks.json carries Claude Code's modules)
  .kimi-plugin/plugin.json            # Kimi Code manifest (skills + hooks)
  commands/<name>.md                  # Claude Code slash commands
  skills/<name>/SKILL.md              # Codex, Kimi, and shared workflows
  skills/<name>/bin/                  # real helper scripts, hashed with the skill folder
  bin -> skills/<name>/bin            # symlink, so manifests and hooks keep one stable path
  hooks/hooks.json                    # optional shared lifecycle hooks
```

junkd has several skills with helpers, so its plugin-root `bin/` and `scripts/` link to a folder of links in
`skills/junkd/`, each to the real file in its own skill, and `agents -> skills/orch/roles`. It has no plugin-root
`commands/`: every junkd command is a skill.


Codex hooks get `${PLUGIN_ROOT}` and the alias `${CLAUDE_PLUGIN_ROOT}`, its bash tool `CODEX_THREAD_ID`; Kimi
plugin hooks get `${KIMI_PLUGIN_ROOT}` and `${KIMI_CODE_HOME}`; OpenCode's bash tool gets `OPENCODE` and
`OPENCODE_PID`. Scripts that persist state separate Codex data under `${CODEX_HOME:-$HOME/.codex}/junk-drawer`, Kimi
data under `${KIMI_CODE_HOME:-$HOME/.kimi-code}/junk-drawer`, OpenCode data under
`${XDG_DATA_HOME:-$HOME/.local/share}/opencode/junk-drawer`, and Claude Code data under
`${CLAUDE_CONFIG_DIR:-$HOME/.claude}`. junkd's helpers detect the host from these (`skills/handoff/bin/host-lib`);
`JUNK_DRAWER_RUNTIME=claude|codex|kimi|opencode` overrides the detection, and a helper that finds no signal exits 2
naming that variable instead of writing into `~/.claude` (ctx-limit's hook exits 0 instead: a guard never blocks
on a guess). junk-drawer's cheatsheet does not detect the host: its skill sets `JUNK_DRAWER_RUNTIME=codex|kimi`, and
Claude Code needs no variable.

Codex and Kimi transcript parsing in `ctx-tokens` and `ctx-limit` is best effort because
neither transcript layout is a stable API. The native CLI context footer is the stable visual
indicator; transcript hooks fail open if they cannot recognize a usage record.

Claude Code still puts a plugin's `bin/` on the Bash tool's PATH. Codex and Kimi skills invoke
helpers by paths relative to their installed skill directory.
