# orch — the full guide

`orch` is a **project-agnostic orchestration loop** for Claude Code. Point it at a repo and it
picks tasks from a canonical store, delegates each one to subagents, verifies **every acceptance
criterion against real tool evidence**, round-caps the fix loop, and opens **draft PRs** (merged only by the opt-in auto-merge,
after its fail-closed gate) — while keeping the base branch untouchable and the heavy build/test/screenshot output out of the
orchestrator's own context.

orch is part of the **junkd** plugin. This is the long-form companion to the orch section of [junkd's README](../README.md#orch), the
cheatsheet; this guide explains *why* the loop is shaped the way it is and walks through it end to
end. Everything here matches the shipped `commands/`, `agents/`, and `bin/` files — no invented
behaviour.

## Contents

1. [The idea — why it exists](#1-the-idea--why-it-exists)
2. [How it works — the loop](#2-how-it-works--the-loop)
3. [The criteria freeze ladder](#3-the-criteria-freeze-ladder)
4. [Standing checks, gated by capabilities](#4-standing-checks-gated-by-capabilities)
5. [Modes & flags](#5-modes--flags)
6. [Setup & usage walkthrough](#6-setup--usage-walkthrough)
7. [Backends](#7-backends)
8. [The bin scripts](#8-the-bin-scripts)
9. [Config reference](#9-config-reference)
10. [Limitations — v0.1 notes](#10-limitations--v01-notes)

---

## 1. The idea — why it exists

A naive "agent, go build my backlog" loop fails in three predictable ways. `orch` is built around
an answer to each.

| The failure mode | What goes wrong | orch's answer |
|---|---|---|
| **Context drift** | One agent implements, verifies, reads build logs, drives the browser, and reflects — all in one context. Heavy output (installs, boot logs, test runs, screenshots) fills the window, and quality degrades task after task. | The **orchestrator never codes or verifies itself.** Implementation goes to an `implementer`; the whole verification goes to a `verify-coordinator`. The noisy output lives in *their* contexts. The orchestrator only ever sees a short plan in and a compact verdict out — so `all` can drain many more tasks before its own window fills. |
| **Tokens burned on unreachable goals** | "Make it work" isn't checkable, so the agent grinds without ever knowing whether it's done — or declares victory on vibes. | Every task's goal is a set of **verifiable acceptance criteria, frozen before any code is written.** A criterion that no tool can check isn't a criterion. A description too thin to derive one goes `blocked` with a question — never implemented on a guess. |
| **Happy-path-only verification** | The gate improvises checks from a *positive* acceptance list, on data that happens to cooperate — so the empty / error / edge branches never get hit, and the task bounces later. | Verification derives its cases from the **diff, not the feature description** (`test-planner`), and runs a set of **standing checks** — real-data provenance, malformed-input handling, FE-actually-calls-the-API, E2E-through-the-UI — that hit exactly the branches a lucky run skips. **No PASS without tool evidence.** |

Two more principles hold the whole thing together:

- **State lives in files + git, so a run is resumable.** Task status is YAML frontmatter in the
  task file; evidence is committed alongside; work happens on real branches in worktrees. A killed
  run leaves a clean, inspectable state you can resume from.
- **Everything ends with a `BACKLOG:` line**, so an outer `/loop` driver can decide whether to keep
  going. That single machine-readable line is what turns `orch` from a one-shot into an autonomous
  drain (`/loop /junkd:orch all`).

---

## 2. How it works — the loop

```
                 read .orch/config.md   (no config → STOP: run /junkd:orch-init)
                              │
                    ┌─────────▼──────────┐
                    │  1. SYNC + SELECT  │  orch-sync pull · reset-stale · pick eligible todo(s)
                    └─────────┬──────────┘
                              │
                    ┌─────────▼──────────┐
                    │  2. FREEZE CRITERIA│  verbatim → checklist → derive(traceable) → blocked
                    └─────────┬──────────┘   (criteria are IMMUTABLE for the whole round loop)
                              │
                    ┌─────────▼──────────┐
                    │  3. PLAN + DELEGATE│  short plan → implementer
                    └─────────┬──────────┘   (or lead-implementer fan-out for a big task)
                              │
                    ┌─────────▼──────────┐
                    │  4. VERIFY (gate)  │  verify-coordinator:
                    │                    │    matrix from the DIFF (test-planner if critical)
                    │                    │    ui-reviewer   → browser, screenshot/criterion
                    │                    │    test-quality audit (≥ 5 own mutants)
                    │                    │    + inline curl/build/test + standing checks
                    └─────────┬──────────┘   → ONE merged verdict + FAILING: list
                              │
                  ┌───────────▼───────────┐
             PASS │  5. RESOLVE           │ FAIL → fix loop, capped at --rounds R
              ────┤   round strategy       ├────  round 1 build · middle rounds same impl.
                  └───────────┬───────────┘        final round FRESH impl. + diff + why
                              │                     still failing after R → blocked + escalate
                    ┌─────────▼──────────┐
                    │  6. DRAFT PR        │  gh pr create --draft  (humans merge; orch only with orch_auto_merge, after its gate)
                    └─────────┬──────────┘
                              │
                  next wave / task (batch/all/chain)  … then  BACKLOG: DRAINED | REMAINING | BLOCKED
```

Step by step, as the shipped `commands/orch.md` runs it:

1. **Sync + select.** `orch-sync pull` refreshes the store from the backend. `orch-state
   reset-stale` returns any leftover `in_progress` task to `todo` (a killed run). A `blocked` task
   stays blocked until the user asks for a retry; then `reset-stale --blocked` gives it a fresh attempt. The selectable pool is every `todo` row whose
   `deps` are all `done`. **Two tasks that touch the same files are never batched in the same parallel wave** —
   they split across waves/batches or fall back to serial `chain` (parallelism is preferred wherever safe). Picked tasks are set `in_progress`.

2. **Freeze the criteria.** Before *any* code, the acceptance criteria are settled once and made
   immutable for the rest of the loop — see [§3](#3-the-criteria-freeze-ladder).

3. **Plan + delegate.** The orchestrator writes a short implementation plan (files to touch,
   contracts, any spec to follow) and hands it to an implementer. It chooses `lead-implementer`
   when the work cuts into ≥2 file-disjoint slices (or `--deep` is passed), else the plain `implementer`. The agent is spawned worktree-isolated and is
   fed the **config facts it needs** — dev-server commands, ports, test commands — because the
   agent itself assumes no stack.

4. **Verify — via `verify-coordinator`.** The orchestrator never verifies; it delegates the whole
   thing. The coordinator builds the verify env, runs the checks, collects evidence, and returns
   **one merged verdict table plus a `FAILING:` list**. See the subagent roles below.

5. **Resolve — round strategy.** All criteria PASS (or PM-REVIEW) → the task is `done` and a
   **draft PR** is opened (merged only with `orch_auto_merge` on, after the pre-merge gate; see Auto-merge below). Any FAIL → the fix loop runs, handing back **only** the failing
   criteria, capped at `--rounds R` (default 3):
   - **Round 1** — the implementer's first build.
   - **Middle rounds** — the **same** implementer, given only the failing criteria.
   - **Final round (R)** — a **FRESH** implementer, handed the diff (`git diff <base>...<branch>`)
     plus a short analysis of *why the previous attempts keep failing* — a new pair of eyes.
   - **Still failing after round R** → the task is `blocked`, the escalation reason is appended,
     and the loop moves on.

6. **Draft PR + iterate.** In `batch` and parallel `all` waves, verdicts are consumed as coordinators
   finish and the next wave starts once newly unblocked, file-disjoint tasks are ready; in serial `chain`
   (or a serial fallback in `all`) the next task branches off the one just finished. At end of run `orch-sync push` reflects
   statuses to the backend, and the run prints its `BACKLOG:` line.

### The subagents — who does what, and what each guarantees

The orchestrator delegates to six subagents. Naming them matters because each one *guarantees* a
specific property the orchestrator then trusts without re-checking.

| Subagent | Role | What it guarantees |
|---|---|---|
| **`implementer`** | Builds exactly one task on its own branch in its own worktree. | Scoped changes only (no architectural decisions, no adjacent "improvements"); authors tests for its change; runs the real build/lint/test before reporting; never touches the base branch. |
| **`lead-implementer`** | Builds one *big* task by fanning out to parallel sub-implementers. | Freezes the shared contract (types/DTOs/signatures) **first**, so no slice guesses another's interface; slices are **file-disjoint**; merges them back and runs the final gate; **falls back to flat** if the task can't be cut cleanly. |
| **`verify-coordinator`** | Owns the entire verification of one task. | Builds and tears down the verify env; audits the shipped tests itself and spawns the reviewers below; runs the inline + standing checks; writes the verdict table + evidence into the task file; returns one compact verdict. **No PASS without tool evidence.** Keeps all the heavy output out of the orchestrator's context. |
| **`test-planner`** | Reads the **diff** and derives the mandatory test matrix; spawned only for a `critical: true` task or on request (the coordinator derives the matrix itself otherwise). | One binding row per changed branch / guard / validation / fallback / boundary — happy **and** edge — each with a *real* induction recipe and a preferred layer (`e2e`/`web`/`api`). A `?state=`-style preview is never accepted as proof of an error/edge row. |
| **`ui-reviewer`** | Verifies the UI/browser criteria by driving the real browser. | One screenshot per criterion via `agent-browser`; every state (default/empty/loading/error/no-permission); data checked against the real account, not a mock; PASS/FAIL/PM-REVIEW — never on the implementer's word. |

A note on **where evidence lives**: the `verify-coordinator` and `ui-reviewer` deliberately run in
the orchestrator's checkout, **not** the throwaway verify worktree, so the screenshots and the
verification table survive when the worktree is torn down.

---

## 3. The criteria freeze ladder

The single most important rule: **the acceptance criteria are settled once, before any code, and
are immutable for the entire round loop.** This is what makes the goal *verifiable* — the fix loop
in [§2](#2-how-it-works--the-loop) grades against a fixed target, not a target that drifts to
whatever the implementer happened to build.

The orchestrator climbs this ladder per task and stops at the first rung that applies:

1. **Structured DoD / acceptance criteria in the task** → copy them **verbatim**.
2. **A checklist / checkboxes in the task** → **verbatim**.
3. **Neither** → **DERIVE**. Each derived criterion must be:
   - **(a) checkable by a tool** — curl / test / browser / build; and
   - **(b) traceable** — it cites the source sentence from the description it came from.

   Untraceable wishes become Open Questions, never criteria. On an interactive single-task run the
   derived criteria are shown for approval before implementing. On an autonomous run (`/loop`) the
   loop proceeds but stamps `criteria_source: derived` and leads the PR body with
   *"Criteria (derived — review these first)"*.
4. **Description too thin to derive anything checkable** → the task goes `blocked` with the reason
   `needs-criteria` and a concrete question, and is reported under `BACKLOG: BLOCKED`. **Never
   implement on vibes.**

---

## 4. Standing checks, gated by capabilities

On top of a task's own acceptance criteria, `verify-coordinator` runs an always-on quality bar.
Each check is **gated by a capability** the project declares in its config — declare `web`, `api`,
`tests` for exactly the layers you have and the loop verifies only those. A capability the project
doesn't declare is **silently skipped**; the loop never invents a check for a layer that doesn't
exist.

| Standing check | Gated on | What it proves |
|---|---|---|
| **Green scoped suite + change covered**, plus the coordinator's own **test-quality audit** (real assertions, modified behaviour re-pinned, ≥ 5 own mutants from the diff's branches; `GAPS` = FAIL) when tests were added/touched | `tests` declared | The change is tested, and the tests are worth keeping — not tautologies, not over-mocked, and modifications really updated the assertions. |
| **Malformed body → clean 4xx naming the field, never a 500** | `api` declared | Every touched write-endpoint validates its input. Happy-path-only is not a pass. |
| **Real-data provenance** — a fresh account created *this run* with **random** values; rendered == returned == stored | `web` + `api` declared | The screen shows *this account's* data from the live API — never a mock/demo seed or a `?preview=` switch a hardcoded value could pass. |
| **FE actually calls the live API** on data-backed routes, verified **E2E through the UI** | `web` + `api` declared | The frontend really consumes the backend end to end — not static content with a silent mock behind it. |
| **`ui-reviewer` drives the real browser** — a screenshot per criterion, every state | `web` declared | Screen/flow/state criteria are proven visually, at the project's target viewport, against the design tokens — not taken on the implementer's word. |
| **Every path from `test-planner`'s matrix** — happy + each edge (empty/loading/error/no-permission/boundary), each induced for real | always (scaled to declared layers) | The branches a lucky random run skips are actually hit. A state that genuinely can't be reached this run is a visible FAIL/PM-REVIEW row with a reason — never a silently missing line. |
| **Everything in `standing_checks_extra`** | project config | Project-specific permanent checks from the config (see *Rules need checks* below and [§9](#9-config-reference)). |

### Break rows

The matrix asks whether each path works; it never asks what happens when two of them happen at
once, in the wrong order, twice, or half way. So after the matrix a **Break**
section from the same diff, over six kinds: **concurrency** (two of the same request at once against
one resource: one wins, no double effect, no 500), **ordering** (steps out of order or repeated: a
clean 4xx/409, state unchanged), **replay** (the identical request again after success: idempotent
or a named conflict), **interrupted flow** (a kill between two writes of one operation: no
half-written state on restart), **resource exhaustion** (the queue, slot, quota or disk full: a named
error, never a hang) and **privilege edge** (the other principal who owns something tries the
operation: denied). A standard task gets ONE row, the cheapest way to break the change. A task with
`critical: true` in its frontmatter gets a row per kind, and a kind that does not apply is written
`n/a: <why>`, never dropped; the section ends with `BREAK <id>: <n> rows (<critical|standard>)`. The
freeze ladder sets `critical: true` when the task names auth, money, deletion, migration,
concurrency or a shared resource (port, lock, file, queue), or when you say so, and an interactive
run shows it with the criteria for approval. `verify-coordinator` executes every Break row for real
(two parallel `curl`s, a repeated step, a kill between writes), never by reading the code; a row it
cannot induce this run is a `PM-REVIEW` with the reason.

### Security

Security is not a standing check of the verify leg: it is one gate at the end of the run, over what the
run delivers. With `capabilities.security: { severity: high }` in the config (`/junkd:orch-init` proposes
it when the repo has a web app, an api, or a file named like
`auth|login|session|token|secret|upload|exec|spawn|sql|query`) and the `security` stage not skipped, the
orchestrator waits until every task of the invocation is verified and `done`, then spawns ONE
`security-auditor` over the combined diff against the base: `<base>...<integration-branch>` with
`--single-pr` in `batch`/`all` (after the single-PR build), `<base>...<last finished branch>` in `chain`, the list
of every done branch's range in a `batch` and non-`--single-pr` `all`, `<base>...<branch>` for one task or a `free` run. Its files go to
the git-ignored `.orch/security/runs/<UTC timestamp>-<short sha>/`, and `bin/security-gate` gives the
verdict: the model never decides pass or fail.

- **PASS**: a `security: PASS` line with the counts in each covered task's verification section.
- **FAIL**: each confirmed finding at or above `severity` goes to the task whose branch changed its file
  (unmappable: the last task). That task goes back from `done` to a security fix round: its implementer
  (fresh past the context cap) gets the full finding from the run dir, a fresh `verify-coordinator`
  re-verifies the task, and the gate runs again. These rounds count against the task's remaining rounds,
  with at least one; still failing, the task is `blocked` with the reason `security`.
- **INCOMPLETE** (the auditor could not run or wrote invalid files): one retry with a fresh auditor; still
  incomplete, the tasks stay `done` but the summary says `SECURITY: INCOMPLETE <reason>` and each PR body
  says "security not verified". It is never a pass.

The summary carries one `SECURITY:` line above `BACKLOG:` (PASS, FAIL, INCOMPLETE or SKIPPED (user)). PR
bodies, tracker comments and task files get only counts, severity, class and file paths; traces, exploit
scenarios and fixes stay in the local run dir. The gate never moves `.orch/security/checkpoint.json`, which
belongs to `/junkd:security-audit`. Without the block there is no security check at all.

The orchestrator session itself runs with `ENABLE_STOP_REVIEW=0`, set by you where the session starts
(`ENABLE_STOP_REVIEW=0 claude`), never by a hook. The variable belongs to the `security-guidance` plugin
and turns off only its Stop-time diff review: in a multi-agent run that review fires in whichever agent
stops, on a diff other agents move, and its findings stay in that agent where nothing blocks on them.
Its commit/push review stays on, because it runs in the implementer at the moment of the commit, on that
commit alone, and is a cheap early warning. The run's security verdict is the end-of-run gate above.

### Rules need checks

A rule written in `CLAUDE.md` ("never", "always", "must", "only", a "Binding rules" section) holds only
on the prompt until a tool checks it. `/junkd:orch-init` scans every `CLAUDE.md`/`AGENTS.md` and
proposes, per rule, a `standing_checks_extra` row with a concrete recipe (grep / test / curl), a pointer
to the test that already pins it, or "stays prose". You confirm each row; re-runs propose only new
rules. The starter `TEST-POLICY.md` it offers makes this a standing rule: a task that adds a binding
rule adds its check in the same branch. The loop never edits the config silently.

---

## 5. Modes & flags

`orch` is one command with several shapes. Parse them from the arguments:

| Invocation | What it does |
|---|---|
| `/junkd:orch "<free text>"` | **Adhoc single task** — creates a canonical task file from your prompt (id `ADHOC-N`), runs the freeze ladder **interactively** (shows the criteria, waits for approval), then the standard loop for that one task. |
| `/junkd:orch free [<text> \| <tracker URL> \| <tracker key> \| <run id>]` | **One-off run** with no backlog entry: no task file in `tasks_dir`, no task drafting, no orch worktree, no task-files PR. Typed text (id `FREE-N`) or one Linear or Jira item (its key; a GitHub issue is refused: paste its text), fetched once and kept in the plan as untrusted text. One gitignored plan file, `.orch/runs/<id>.md`, holds the criteria (verbatim from a checklist, else derived), the plan and the run state, rewritten after every stage; then the standard loop and a draft PR, the end-of-run security gate when `capabilities.security` is declared, and one outcome comment on the tracker item. `/junkd:orch free <id>` resumes it after a `/clear` or handoff; `/junkd:orch free` lists unfinished runs. |
| `/junkd:orch <ID> [<ID>…]` | Run **explicit tasks** already in the store (skips selection; still enforces `deps`). |
| `/junkd:orch batch [N]` | Up to **N independent tasks in parallel** (default N=3). Picks tasks with no unsatisfied deps and no shared files; spawns all implementers, then all verify-coordinators. |
| `/junkd:orch chain [N]` | **Task-by-task**, each branch **stacked** on the previous finished branch. |
| `/junkd:orch all` | **Parallelism-first wave drain** until no eligible `todo` remains — runs **parallel waves** (like repeated `batch` waves over independent, file-disjoint tasks) wherever possible, falling back to serial `chain` only on deps, file overlap, or genuine high risk. |

**Flags** (any mode):

| Flag | Effect |
|---|---|
| `--rounds R` | Fix-loop cap (default **3**). The final round always brings in a fresh implementer. |
| `--base <branch>` | Start point instead of the git default branch. |
| `--deep` | Force the `lead-implementer` contract-freeze + file-disjoint fan-out for a big task. |
| `--skip <ids\|none>` / `--with <ids>` | The run's stages (`test-audit`, `ui`, `e2e`, `test-plan`, `security`, `direction`, `pr-monitor`; `implement` and `verify` are locked on). Without them Claude Code opens the stage picker pane and other hosts ask once; a skipped stage is a `SKIPPED (user)` row, never a pass. |
| `--single-pr[=<branch>]` | Ship the whole run as **one** integration branch + **one** draft PR (each task is still independently verified; only the PR tail changes). |
| `--auto-merge` / `--no-auto-merge` | The run's `orch_auto_merge`, overriding the setting for this run; `--no-auto-merge` beats a setting of true. |

**Auto-merge (opt-in, off by default):** with the `orch_auto_merge` setting on, or `--auto-merge` for one run
(`--no-auto-merge` beats a setting of true), a task PR is marked ready and merged
(`gh pr merge <pr> --<orch_merge_method> --match-head-commit <sha>`, `merge` by default, the task branch kept) only
after a fail-closed pre-merge gate: every criterion PASS (a `PM-REVIEW` row blocks unless
`orch_auto_merge_allow_pm_review` is on), the security gate and the direction check before the merge when the run
has them, `pr-wait` exit 0, and a read of the PR's head sha and merge state after it is marked ready. A PR that
reports no checks, on a base that requires none, skips `pr-wait` and gets the line `checks: none`; a check read that
fails is a gap. `bin/pr-checks` makes that check. On a private GitHub Free repo, whose rulesets read answers 403 with
GitHub's plan-upgrade message, the base requires none only when its branch read shows it unprotected with no required
checks; the line is then `checks: none (no rulesets on this plan)`. Any other 403 or failed read is a gap. Any gap leaves the PR draft, with the reason in the task file and the summary; a merge that fails after ready puts the PR back to
draft. In `chain` and `all` the next task or wave then branches from the refreshed base. The `orch/run` task-files PR is
never merged, and a `free` run never auto-merges.

**Autonomous drain:** `/loop /junkd:orch all` runs a fresh cycle each iteration, keying off the final
`BACKLOG:` line and stopping on `DRAINED` or `BLOCKED`.

### Which invocation for which situation

| Situation | Use |
|---|---|
| One small task, no task file yet | `/junkd:orch "<describe it>"` |
| One big task that splits into layers | `/junkd:orch <ID> --deep` (or `/junkd:orch "<text>" --deep`) |
| Several independent tasks, want speed | `/junkd:orch batch [N]` |
| Several tasks that build on each other | `/junkd:orch chain [N]` |
| Drain the whole backlog (parallel waves where safe), hands-off | `/loop /junkd:orch all` (or `/junkd:orch all`) |
| Everything should land as one PR | add `--single-pr` to any mode |

### The `BACKLOG:` line

Every run ends with **exactly one** of these — an outer `/loop` driver keys off it:

```
BACKLOG: DRAINED   — no todo tasks remain
BACKLOG: REMAINING — <count> (<ids>); resume: /junkd:orch <mode> [N] --base <base | last-finished-branch>
BACKLOG: BLOCKED   — remaining tasks need a human: <ids + one-line reasons>
```

`BLOCKED` (not `REMAINING`) is used when every remaining task is ineligible for a *human* reason —
`blocked` after the round cap, or a `deps` entry that isn't a known task id (a human prerequisite).
A `/loop` driver stops on both `DRAINED` and `BLOCKED`.

### The direction check: the sum of the tasks against the specs

Each task passes its own frozen criteria, and nothing in the loop compares the sum of the tasks with the
project's requirement documents. A long `all` run can drift: a task minted from a wrong recon, a `derived`
criterion nobody read. `/junkd:direction` is that comparison. It reads the spec files of the config's `specs:`
key, sends one read-only agent per file (on Claude Code an `Explore` agent on `model: sonnet`), and gets back one
row per requirement: `MET`, `PARTIAL`, `MISSING`, `CONTRADICTED` or `UNVERIFIABLE` (prose with no checkable claim,
never "did not look"), with evidence (`path:line`, a test, a task id). One more agent lists the undocumented work:
changes in `git diff --stat <since>..<head>` that no spec row claims.

The report, `.orch/direction/<YYYY-MM-DD>-<short-sha>.md`, holds a scorecard per spec, the merged table, the
undocumented-work table and a Decisions list: one checkbox per `PARTIAL`, `MISSING`, `CONTRADICTED` or undocumented row, with
the two options "change code" and "update spec" (only `UNVERIFIABLE` is excluded). The human decides which side moves; a confirmed "change code"
becomes an `orch-state new` task whose criterion quotes the spec sentence verbatim. The reply ends with
`DIRECTION: <met>/<total> MET — <n> decisions in <path>`.

An `all` or `--single-pr` run whose config declares `specs:` runs the check at the end, before the PR step and the
push, and quotes the `DIRECTION:` line in its summary above the `BACKLOG:` line; the decisions stay open for the
human. `batch`, `chain` and single-task runs run it only when asked. `--since` defaults to the head of the newest
report (when it is an ancestor), else to the run's base commit; the report names both ends.

---

## 6. Setup & usage walkthrough

### Install

```
/plugin marketplace add Krab00/junk-drawer
/plugin install junkd@junk-drawer
```

orch ships inside junkd. Coming from the former `orch` plugin: the commands are `/junkd:orch` and
`/junkd:orch-init`, the agent types `junkd:<role>`, the settings
`pluginConfigs["junkd@junk-drawer"].options.orch_<field>` (formerly
`pluginConfigs["orch@junk-drawer"].options.<field>`; set them again in `/config` or `/junkd:orch panel`), and
the rule-sheet flag file `~/.claude/junkd/orch-rules-off` (formerly `~/.claude/orch/rules-off`). The new
`orch_enabled` setting switches the main-loop guard and the rule sheet off whole.

### Initialise the project (once per repo)

```
/junkd:orch-init
```

`/junkd:orch-init` **scans** the repo — it reads rather than guesses:

- the **git default branch** (becomes the `--base` default);
- the **layout + package manager** (workspaces? `package.json` / `go.mod` / `pyproject.toml` /
  `Cargo.toml` / …);
- each **runnable capability** — for every web frontend or api backend, its dev-server script, the
  port it binds, and a health path (`/` for web, `/health` for api);
- the **test runner** per package (a layer with no runner is recorded as absent, never forced to
  grow one).

It then **asks which backend** fits ([§7](#7-backends)), shows you the filled config to confirm the
run/test commands + ports it detected, and on approval writes `.orch/config.md` and creates
`tasks_dir`. If a config already exists it shows a diff and asks
before overwriting — a hand-tuned config is never clobbered silently.

### Draft tasks upfront, then run the 24/7 Factory

To get the most out of unattended runs (`/junkd:ahandoff` or `/junkd:orch all`), separate interactive spec
clarification from autonomous implementation:

1. **Step 1 — Draft tasks interactively upfront (recommended).** While at the keyboard, run
   `/junkd:task-draft <id> [input]` across the tasks you want queued. Answer EGM's design and acceptance-criteria
   questions once — answers are recorded in `.orch/decisions.md` and the spec and reused on later tasks —
   optionally probe the lowest class in `models.json` (`egm_models = true`) for comprehension, and write frozen
   `.orch/tasks/<id>.md` files (with `spec:` and `criteria_source: verbatim`).
2. **Step 2 — Launch the unattended 24/7 Factory (`/junkd:ahandoff` or `/junkd:orch all`).** Start the factory
   over the pre-drafted backlog (`/junkd:ahandoff start "/junkd:orch all"` on Antigravity CLI, or
   `/junkd:ahandoff /junkd:orch all` / `/loop /junkd:orch all` on Claude Code). Because drafted tasks already carry
   `spec:` and frozen acceptance criteria, `orch` skips drafting and runs implementation, independent verification,
   and fix rounds non-stop without pausing on questions.
3. **On-the-fly drafting and EGM settings (`egm_enabled`, `egm_models`, `egm_answers`).**
   - `egm_enabled` (`EGM task drafting`): When `on` (`true`), `orch` automatically runs `/junkd:task-draft <id>`
     before criteria freeze on any picked task that lacks `spec:` and `## Verification`; when `off`, `task-draft`
     runs only when invoked explicitly.
   - `egm_models` (`EGM model comprehension loop`): Requires `egm_enabled = true (on)` — probes the lowest class
     of models in `models.json` for comprehension before writing task files.
   - `egm_answers` (`manual` vs `auto`): With `manual` (default), interactive runs ask you directly, while
     unattended/`batch`/`all`/Factory runs pass `--unattended`, stop cleanly with
     `BACKLOG: WAITING — <id>: <N> questions in .orch/taskdraft/<id>/questions.md`, and wait for `A:` answers
     before resuming; with `auto`, roles answer uncovered questions themselves (recommended option or composed free
     text) and log them to `.orch/decisions.md`, `.orch/taskdraft/<id>/auto-answers.md`, and
     `.orch/taskdraft/<id>/egm/gate_log.md` so unattended runs never pause.

### The canonical task file

Tasks live at `<tasks_dir>/<ID>.md`. **Status is the frontmatter** — there is no separate manifest
to drift out of sync.

```markdown
---
id: TASK-123
title: Fix login redirect
status: todo            # todo | in_progress | done | blocked
deps: [TASK-120]        # this task is eligible only once every dep is done
source: adhoc           # adhoc | linear:ABC-12
source_updated_at:      # the source item's last update, when a sync stamps it
criteria_source: derived # verbatim | derived
critical: false         # true: every break kind gets a Break row (set by the freeze ladder)
---
## Description
<what the task is — describe the desired behaviour>

## Acceptance criteria
- [ ] AC1: <tool-checkable sentence> (modality: ui|api|test|data)

## Verification — <branch>   # appended by verify-coordinator
| Criterion | Tool | Evidence | Verdict |
```

Evidence files land in `<tasks_dir>/<ID>.evidence/`.

### A concrete run: `/junkd:orch "fix login redirect bug"`

1. **Adhoc task created.** `orch-state new ADHOC-1 "fix login redirect bug"` writes the skeleton
   file; the orchestrator fills the description from your prompt.
2. **Criteria frozen (interactively).** No structured DoD exists, so the loop *derives* criteria —
   e.g. *"AC1: after a successful login the user lands on `/dashboard`, not `/login` (modality:
   ui)"* — each traceable to a sentence in your prompt, and shows them to you for approval.
3. **Delegated.** A short plan goes to an `implementer`, spawned in its own
   worktree on branch `task/adhoc-1-fix-login-redirect`, fed the dev-server and test commands from
   the config.
4. **Verified.** `verify-coordinator` boots the app, derives the matrix from the
   diff (including the *failed*-login and *already-logged-in* branches), has `ui-reviewer` drive the
   real browser through the redirect on a fresh random account, runs the standing checks, and
   returns a merged verdict.
5. **Resolved.** All PASS → the task is `done`, a **draft PR** is opened
   (`gh pr create --draft …`). The run prints
   `BACKLOG: DRAINED`.

You review and merge the PR — `orch` never does, unless you turned `orch_auto_merge` on (see Auto-merge above).

---

## 7. Backends

The backend decides where tasks come from and what `orch-sync` does. Set it in the config.

| Backend | Where tasks live | What sync does |
|---|---|---|
| **`adhoc`** | The task files in `tasks_dir` are the whole source of truth; `/junkd:orch "<free text>"` creates them. | `orch-sync` is a **no-op** (the files *are* canon). |
| **`manifest`** | Same as adhoc, but you maintain the task files **by hand**. | No-op. |
| **`linear-mcp`** | Linear, via the Linear MCP. | Sync happens **in-conversation** through the MCP — `/junkd:orch` does the pull/push itself. Thin in v0.1 (see [§10](#10-limitations--v01-notes)). |

A config whose `backend` is anything else stops `orch-state` and `orch-sync` with one line naming the
supported backends. 0.15.0 removed the `github-issues` backend; a config that still names it stops the same way.

---

## 8. The bin scripts

Three small, zero-dependency bash scripts carry the **deterministic mechanics** — the mechanical,
error-prone steps that shouldn't be an LLM's job. Keeping them out of the model's hands is why the
frontmatter never drifts and ports never collide.

- **`orch-state`** — the canonical task-store CRUD and the *only* writer of status:
  `list` (id/status/`!`/deps table; `!` marks a `critical: true` task) · `set <id> <status>` · `reset-stale [--blocked]` (`in_progress`, with `--blocked` also `blocked` →
  `todo`) · `new <id> [title]` (skeleton task file) · `--run <command>` (the same on `.orch/runs/`, a `free` run's
  plan files; `--run new` also writes the folder's `*` `.gitignore`).
- **`orch-worktree`** — per-task git worktrees under `.worktrees/` plus **stable port slots**
  (`port = capability port_base + slot`): `add <id> <branch> [base]` · `remove <id>` · `slot <id>`.
- **`orch-deps`** — cheap worktrees: `reap [--apply] [--branch <b>]` (remove clean, pushed, unlocked
  `.claude/worktrees/agent-*`) · `derived [--apply]` (Xcode DerivedData of gone worktrees). Deps in a worktree
  follow the repo's AGENTS.md (or CLAUDE.md); if it says nothing, no full install (`npm ci`, `pod install`,
  `bundle install`, ...) — ask the orchestrator. `/junkd:orch-init` writes that section; `orch-worktree add`
  symlinks the config's `worktree_links` from the main checkout.
- **`orch-sync`** — the task-store ⇄ backend bridge: `pull` / `push` (`adhoc`/`manifest` no-op;
  `linear-mcp` an in-conversation stub).

---

## 9. Config reference

`/junkd:orch` reads every project fact from `.orch/config.md`. **No config → it stops and tells you
to run `/junkd:orch-init`.** YAML frontmatter + free-form prose notes:

```markdown
---
backend: adhoc            # adhoc | manifest | linear-mcp
tasks_dir: .orch/tasks    # where the canonical task files live
default_base: main        # detected git default branch; --base overrides it
branch_prefix: task/      # per-task branch = <branch_prefix><id>-<slug>
capabilities:
  web:  { run: "npm run dev", port_base: 5180, health: "/" }              # omit if no web app
  api:  { run: "npm run start:dev", port_base: 3180, health: "/health" }  # omit if no api
  tests: { api: "npm test" }   # use `root` for a repo-level suite; omit absent runners
  security: { severity: high } # omit unless there is a web app, an api, or a security-named file
standing_checks_extra: []      # project-specific standing checks (starts empty)
specs: [PRD.md, specs/*.md]    # spec files /junkd:direction checks; omit when none
---
Free-form project notes /junkd:orch should know: conventions, gotchas, where the visual spec lives,
calibration values that must never be guessed, etc.
```

| Field | Meaning |
|---|---|
| `backend` | Which task source drives the run — see [§7](#7-backends). |
| `tasks_dir` | Directory holding the canonical `<ID>.md` task files (default `.orch/tasks`). |
| `default_base` | Detected git default branch; overridden by `--base`. |
| `branch_prefix` | Per-task branch name = `<branch_prefix><id>-<slug>`. |
| `capabilities.web` / `.api` | `run` (dev-server command), `port_base`, `health` path. **Omit the whole block if the layer doesn't exist** — its standing checks are then skipped. |
| `capabilities.tests` | Test command map (`{ pkg: "cmd" }`); use `root` for a repo-level suite. |
| `capabilities.security` | `severity` (`low` / `medium` / `high`, proposed as `high`): the lowest confirmed finding severity that fails the end-of-run security gate; a missing or other value is read as `high`, with a note in the summary. Absent → no security check (see [§4](#4-standing-checks-gated-by-capabilities), *Security*). |
| `standing_checks_extra` | Project-specific standing checks (starts empty); `/junkd:orch-init` proposes rows from the rules in `CLAUDE.md`/`AGENTS.md`. |
| `specs` | Paths or globs of the requirement documents `/junkd:direction` scores the code against. `/junkd:orch-init` proposes them from `PRD*`, `SPEC*`, `specs/`, `docs/ARCHITECTURE*`, `docs/PLAN*` and writes no key when none exist; without it the direction check stops and an `all` run skips it. |
| *(prose below the frontmatter)* | Anything the orchestrator should know: conventions, the visual-spec path, calibration values that must never be guessed. |

`port_base` is the *base* of a per-task range — `orch-worktree` adds a stable slot — so pick bases
far enough apart that a few parallel tasks won't collide (e.g. `5180` web / `3180` api).

---

## 10. Limitations — v0.1 notes

- **`linear-mcp` is thin.** The sync runs in-conversation through the Linear MCP; `bin/orch-sync`
  is only a stub for that backend.
- **No Jira backend** yet.
- **`--single-pr` `batch` / `all` integration resolves only *trivial* structural conflicts** — it keeps
  both sides' entries in a shared registration file (a module registry, router, or barrel
  `index.ts`). Any conflict touching real task logic **stops and is reported, never guessed**.
