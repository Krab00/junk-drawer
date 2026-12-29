---
description: "Scan this repo and generate .orch/config.md — the adapter /junkd:orch reads for every project fact (task backend, branch naming, dev-server run commands, ports, test runners). Run once before /junkd:orch."
argument-hint: "(no arguments)"
allowed-tools: Bash(git:*), Bash(cat:*), Bash(ls:*), Bash(test:*), Bash(cp:*), Bash(${CLAUDE_PLUGIN_ROOT}/bin/orch-state:*), Read, Write, Glob, Grep
---

# /junkd:orch-init — generate the project config for `/junkd:orch`

Produce `.orch/config.md` in this repo: the single adapter that makes the
project-agnostic `/junkd:orch` loop fit THIS stack. Scan, propose, confirm, write — don't invent
facts you can read from the repo, and don't ask the user things the repo already answers.

## 1. Scan the repo (read, don't guess)

Gather, quietly:
- **Git default branch** — `git symbolic-ref --quiet refs/remotes/origin/HEAD` or the current
  branch; this becomes the `--base` default.
- **Layout + package manager** — root `package.json` (workspaces?), `pnpm-workspace.yaml`,
  `go.mod`, `pyproject.toml`, `Cargo.toml`, etc. Note the monorepo apps if any.
- **Runnable capabilities** — for each app that is a **web** frontend or an **api** backend:
  its dev-server script (`package.json` → `scripts.dev` / `start:dev` / `start`), the port it
  binds (script args, `vite.config`, `.env`, framework default), and a health path (`/` for web,
  `/health` or `/healthz` or `/` for api).
- **Test runners** — per package: the `test` script, else the runner in use (jest / vitest /
  mocha / pytest / `go test` / `cargo test`). A layer with **no** runner is recorded as absent,
  never forced to grow one.
- **Security surface** — does the repo have a **web** app, an **api**, or any file whose name matches
  `auth|login|session|token|secret|upload|exec|spawn|sql|query` (case-insensitive, `git ls-files`)?
  Any one of the three → propose the `security` block (step 3); none → leave it out.
- **Spec files** — the requirement documents `/junkd:direction` scores the code against. Candidates:
  `PRD*` and `SPEC*` at the root, the `specs/` folder, `docs/ARCHITECTURE*` and `docs/PLAN*`.
  Propose the ones found as the `specs:` list (a folder as `specs/*.md`); the user confirms or edits it.
  None found → write no `specs:` key and say nothing about it.
- **Worktree links** — the heavy, git-ignored install dirs this repo actually has (step 6).

## 2. Pick the backend (ask — this is a real choice)

Show the three options and ask which fits; default to `adhoc` if the user just wants to start:
- **`adhoc`** — no external tracker; task files in `tasks_dir` are the whole source of truth
  (`/junkd:orch <free text>` creates them). Simplest; `orch-sync` is a no-op.
- **`manifest`** — same as adhoc but the user maintains the task files by hand.
- **`linear-mcp`** — sync through the Linear MCP in-conversation (thin in v0.1: `/junkd:orch` does the
  pull/push via MCP; the `orch-sync` script is a stub for this backend).

## 3. Propose the filled config, confirm the commands

Show the user the file you're about to write and confirm the run/test commands + ports you
detected (these are the ones that most often need a human correction). Omit any capability the
project doesn't have — **do not** write a `web`/`api`/`tests` block for a layer that isn't there;
`/junkd:orch` gates its checks on exactly what's declared here. The same holds for `security`: propose
it with `severity: high` only when the scan found its surface (step 1), and say which hit (the web app,
the api, or the file names); the user may lower it to `medium` or `low`. Declared, it makes the end of
every run audit the run's combined diff with the `security-auditor` role, gated by `bin/security-gate`
(`capabilities.security`, see `/junkd:orch` **Security gate**); without it no security check runs.
When the written `.orch/config.md` leaves `capabilities.security` out (no surface found, or declined by the
user), state in the closing summary (the "how to start" message after §4–§6) that the end-of-run security
gate is off and no security audit will run, and show how to turn it on by adding
`security: { severity: high }` (or `medium` / `low`) under `capabilities:` in `.orch/config.md`.

```markdown
---
backend: adhoc            # adhoc | manifest | linear-mcp
tasks_dir: .orch/tasks    # canonical task files live here
default_base: main        # detected git default branch; --base overrides it
branch_prefix: task/      # per-task branch = <branch_prefix><id>-<slug>
capabilities:
  web:  { run: "<dev-server cmd>", port_base: 5180, health: "/" }        # omit if no web app
  api:  { run: "<dev-server cmd>", port_base: 3180, health: "/health" }  # omit if no api
  tests: { <pkg>: "<test cmd>" }   # use key `root` for a repo-level suite; omit absent runners
  security: { severity: high }     # only with a web app, an api, or a security-named file; omit otherwise
standing_checks_extra: []          # project-specific standing checks (starts empty)
specs: [PRD.md, specs/*.md]        # spec files /junkd:direction checks; omit when none were found
worktree_links: [mobile/node_modules, mobile/ios/Pods]   # step 6; omit when none were approved
---
Free-form project notes /junkd:orch should know: conventions, gotchas, where the visual spec lives,
calibration values that must never be guessed, etc.
```

`port_base` values are the *base* of a per-task port range (`orch-worktree` adds a stable slot),
so pick bases far enough apart that a few parallel tasks won't collide (e.g. 5180 web / 3180 api).

## 4. Write + scaffold

After the user confirms:
1. Create `.orch/` if needed, then write `.orch/config.md`.
2. Create `tasks_dir`.
3. Confirm `${CLAUDE_PLUGIN_ROOT}/bin/orch-state list` runs clean against the new config (empty
   store is fine), then tell the user how to start: `/junkd:orch <free text>` for an adhoc task, or
   `/junkd:orch batch` once tasks exist (when `capabilities.security` was left out, include the
   security-gate-off notice and how to turn it on from §3). If `.orch/config.md` already exists, show the diff and
   ask before overwriting — never clobber a hand-tuned config silently.

## 5. Binding rules → checks

A rule written into CLAUDE.md holds only on the prompt until a tool checks it.
This step turns each written rule into a row of `standing_checks_extra`, a pointer to a test that already pins it, or an explicit "prose".
Run it after the config is written (§4), before the "how to start" message.

1. **Find the candidates.**
   Read every `CLAUDE.md` and `AGENTS.md` in the repo (root and per package).
   A candidate is (a) any rule in a section whose heading matches `/binding|non-negotiable|never|must|invariant/i`, or (b) any list item anywhere that contains `never`, `always`, `must` or `only`.
   Keep the file, the heading and the rule text for each.
2. **Pick one outcome per candidate:**
   - **row**: a `standing_checks_extra` row with a concrete tool recipe: a `grep`/`rg` over the source (what must or must not match, in which paths), a test command, or a `curl` against the dev server.
     The recipe states the expected result, so the verify-coordinator can run it and show the output.
   - **covered by test `<path>`**: a test already pins the rule.
     Grep the test tree for the rule's key nouns and name the file (and test) that asserts it.
     No row is written.
   - **not tool-checkable, stays prose**: no tool can decide it (taste, architecture intent, naming).
     No row is written.
3. **Show the table** (`rule | source | outcome | row or test path`).
   Write only the rows the user confirms.
   A row is never added silently; a declined row stays in the table as prose.
4. **Re-runs propose only what is new.**
   A candidate with outcome row is new unless a `standing_checks_extra` row already holds its recipe or names its source rule.
   A candidate that re-derives as covered by a test, or as prose, is not new: it writes nothing, so it is not proposed again and the second table lists nothing for it (at most a one-line count).
   If nothing is new, say so and write nothing.
5. **Offer the starter test policy only when `.orch/TEST-POLICY.md` is absent.**
   Then offer to copy the orch skill's `templates/TEST-POLICY.md` there (`${CLAUDE_PLUGIN_ROOT}/skills/orch/templates/TEST-POLICY.md` on Claude Code, the sibling `orch` skill's `./templates/TEST-POLICY.md` elsewhere).
   Its seventh rule is this step: every binding rule has a test or a row.
   Copy only after the user agrees.
   When the file exists, leave it alone and do not offer.

## 6. Worktree links

A worktree that installs its own dependencies costs GBs each time. Run this after §5, before the "how to start" message.

1. **Detect.** From the languages and frameworks the scan found, list the heavy, git-ignored install dirs a worktree should link from the main checkout instead of installing, e.g. `mobile/node_modules`, `mobile/ios/Pods`, `packages/*/node_modules`, `.venv`, `vendor/bundle`.
   You decide from the repo; there is no fixed table.
   List only dirs that exist in the main checkout (or that its install creates) and that `git check-ignore` reports as ignored.
   Never list build outputs or caches (`build/`, `dist/`, `.next`, `DerivedData`, `target/`).
2. **Show the list** and write only what the user approves. Nothing approved → skip the rest of this step.
3. **Write a short "Worktrees" section** in the repo's `AGENTS.md` (create the file if it is missing; if the repo keeps its agent rules only in `CLAUDE.md`, follow that convention).
   The section says: link these dirs from the main checkout (list them); never run a full install (`npm ci`, `pod install`, `bundle install`, ...) in a worktree.
   On a re-run, update that section; do not add a second one.
4. **Write the same list as `worktree_links:`** in `.orch/config.md` (diff + confirm, as in §4).
   `orch-worktree add` links each listed path from the main checkout when the main checkout has it and gitignores it, and the new worktree does not have it yet.
5. **Offer `worktree.symlinkDirectories`.** Ask whether to add the same paths to the project's `.claude/settings.json`, so Claude Code's own agent worktrees (`.claude/worktrees/agent-*`) get the links before the agent starts:
   `{ "worktree": { "symlinkDirectories": ["mobile/node_modules", "mobile/ios/Pods"] } }`.
   Expand globs to concrete paths there. Merge into an existing file, keep its other keys, and write only after an explicit yes.
