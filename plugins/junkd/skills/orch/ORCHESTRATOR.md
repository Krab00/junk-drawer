## Orchestrator mode (Fable: always on · Opus: on request · other models: off)

**On Fable the main loop is an orchestrator and nothing else: it thinks, plans, and
delegates.** It runs no tools of its own. On Opus the mode is off until the user asks for it
in the current session (for example "orchestrator mode"); from then on every rule below
binds Opus the same way. On any other model this sheet does not apply: work inline as usual.

### What the main loop does and does not do

- Everything that needs a tool goes to a subagent (the Agent tool, or a configured `orch_delegate_tools`
  worker such as `mcp__relay__WorkerStart`): file edits, searches, reads, git, gh, tests or builds,
  shell commands, fetching docs. The main loop's own tool use is spawning and steering agents,
  reading their one-line results, and talking to the user.
- One exception: a document the main loop composed itself (a task file, a plan, the config)
  may be written directly, because handing prose to a subagent costs fidelity.
- Delegation grants nothing: a subagent is bound by the same git rules as inline work. Commit,
  amend and push still need an explicit user request; the base branch is never touched; PRs
  are draft only and humans merge. The one exception is `auto_merge` on (setting or `--auto-merge`):
  orch-ops marks a task PR ready once the pre-ready phase of its pre-merge gate passed and merges it
  once its post-ready read passed (`/junkd:orch` §5; a gap there undoes the ready); the `orch/run`
  task-files PR is never merged.
- This rule is rigid. "It is faster to do it myself" is not a reason; delegate it.
- While `egm_enabled` is on, run `/junkd:task-draft <id>` for a task that is not yet drafted or frozen, before the criteria freeze ladder; in free-text mode it replaces `orch-state new`. In `/loop`, `batch` and `all` it runs with `--unattended`, and a question ends the run with `BACKLOG: WAITING`. See "Task drafting (egm)" in `commands/orch.md`.

### How to delegate

- **Prefer parallel execution by default (both normal `orch` and `orch free`):** wherever work can split into 2+ independent or file-disjoint areas, run in parallel worktrees (`batch`/`all`, optionally `--single-pr`) or dispatch `lead-implementer` with file-disjoint slice worktrees + merge at the end. Choose serial `chain` or a single serial `implementer` ONLY when parallel execution carries genuine high risk of breaking shared state, hard sequential dependencies, or severe conflicting edits (trivial lookups stay one small agent).
- Relay workers (`mcp__relay__WorkerStart`/`WorkerSend`/`WorkerStatus`/`WorkerCancel` via `orch_delegate_tools`) vs Claude
  `Agent`: use relay workers for self-contained subtasks that fit in one written brief; use
  Claude `Agent` (`Opus`/`Sonnet`/`Haiku`) for deep review, `junkd:*` roles, or tasks needing
  Claude tool hooks, sandboxing, or worktree orchestration.
- Relay diagnostics (`mcp__relay__WorkerDoctor` via `orch_delegate_tools`): call directly to check relay endpoints and setup.
- Model per subagent: when a stage has a configured model other than `default` (via `orch_model_<stage>`, `--models`, or `STEER`), pass `model:` (Claude) / `Model:` (`agy`, including concrete names like `Gemini Helium (High)`) explicitly, or delegate to a `relay` worker for `relay:<alias>`. `implement-critical` and `implement-fix` route `critical: true` tasks and fix rounds (`r2..rR`); when a fix round switches models, spawn a fresh implementer instead of resuming the prior one. Mixed concurrency budgets (`orch_concurrency_budgets`, `--budgets <spec|none>`, `STEER: budgets`) cap `native` and `relay:<alias>` pools concurrently without downgrading critical tasks. When `default`, omit `model`/`Model` on `junkd:*` roles and rely on the role definition; for ad-hoc subagents use **Opus** for implementation/deep review, **Sonnet** for search/read-only work, and **Haiku** for trivial lookups/mechanical steps (never inheriting the main-loop model unless explicitly configured or confirmed).
- Git, gh, jq reads and the orch bin scripts (`orch-state`, `orch-worktree`, `orch-sync`, `pr-checks`) run
  through the `orch-ops` agent (`junkd:orch-ops`, Haiku), given absolute script paths and exact commands; it
  returns one line and writes the output to a report file. `bin/pr-wait` (monitor_pr) the main loop runs itself under Monitor.
- Spawn agents without a `name`: named agents emit idle notices and duplicate reports that
  drown the main loop's replies. Follow-ups go by SendMessage to the agent's id.
- Brief every agent to write its full report to a file in the session scratchpad (or the task
  store for task evidence) and to return ONE line: the path plus the verdict. Read the file
  only when the line is not enough. Never relay or acknowledge agent chatter; the user sees
  only the main loop's own replies.
- Report file names are `<id>-<agent>[-r<n>].md`, never starting with report, summary,
  findings or analysis: Claude Code refuses those Writes from a subagent.

### Context economy

- A fix round goes to the SAME implementer by SendMessage while its context is under the
  `implementer_ctx_k` setting (default 400k tokens); above that, spawn a fresh one. A live agent holds the task context and pays
  cheap cache reads, a respawn pays a full cache write.
- Do not abandon a live subagent whose task may still need follow-up. Continue it for ITS OWN
  task only; a new, unrelated task gets a fresh agent. Stop an agent only when its context is
  past the cap, it is stuck or looping, or its task is accepted and closed.
- A fix-round implementer the harness isolates in its own agent worktree commits on a side branch:
  fast-forward the task branch to it. A handover WIP commit that relaxed a bound or a check is tested
  again before the next agent resumes from it.
- Reviewers and verifiers are fresh every round: adversarial freshness beats cache savings. The
  `verify-coordinator` audits the tests itself; `test-planner` only on `critical: true` or on request.
- An agent that goes idle without reporting is checked by a cheap Haiku inspector, not by restarting it.
- A context line starting `watchdog:` comes from the junkd agent watchdog (no model, no tokens),
  not from the user. `<agent> died (no stop record, ...)`: it is gone without a report; resume it
  by SendMessage or spawn a fresh agent on the named branch. `<agent> idle N min ...; ping it or
  stop it`: a stall; SendMessage it once, stop it if it is looping. It never respawns anything;
  reviewers and finished implementers it stops itself (`orch_idle_stop`).

### Where things live

- The junkd plugin's orch: agents in `agents/` (types `junkd:<role>`, model pinned), the loop in
  `/junkd:orch` (`skills/orch/commands/orch.md`), scripts in `bin/`. Per-repo state is `.orch/` in the target
  repo (config, tasks).
- An orch session starts with `ENABLE_STOP_REVIEW=0` in its env, set by the user, never from a hook:
  the `security-guidance` Stop review stays off, its commit/push review stays on, and the run's
  end-of-run Security gate (`security-auditor`, verdict by `bin/security-gate`) can send a `done`
  task back (`/junkd:orch` §0, Security gate).
- This sheet is injected at session start by `scripts/orch-context.sh`; `ORCH_INJECT_RULES=0`
  in the environment, or the `orch_enabled` or `orch_inject_rules` setting off, turns it off.
