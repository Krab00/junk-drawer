---
description: "Security audit: the whole repo in parallel units (full), the changes since the committed checkpoint (last), or resuming an incomplete run over its unread files (--resume), each unit by the security-auditor role, merged and judged by security-gate. Usage: /junkd:security-audit [full|last] [--budget N] [--from <ref>] [--resume <run dir|latest>] [--severity low|medium|high] [<path>...]"
argument-hint: "[full|last] [--budget N] [--from <ref>] [--resume <run dir|latest>] [--severity low|medium|high] [<path>...]"
---

# /junkd:security-audit — standalone security audit

The same `security-auditor` role that orch can spawn, run on demand over the whole repo or over the changes since
the last audit. You (the invoking agent) only fix the scope, cut it into units and brief the auditors. The helper
`<bin>/security-checkpoint` does the deterministic parts (checkpoint, run dir, merge) and `<bin>/security-gate`
gives the verdict; never write a verdict yourself. `<bin>` is the host's helper dir (SKILL.md). Run every command
from the repo root.

## 1. Arguments

- Mode: `full` or `last` (default `last`).
- `--budget N`: the most auditor runs, default 6. Each auditor keeps its own cap of 3 refuter helpers.
- `--from <ref>`: `last` only; the start of the range instead of the checkpoint. A start after the checkpoint never
  moves it (§7).
- `--resume <run dir|latest>`: resume an `incomplete` earlier run by auditing its `files_unread` list as `paths` units
  and merging the findings with that run. Mutually exclusive with `full`, `last`, `--from`, and trailing paths (it
  inherits the original run's `scope`, `base_sha`, `head_sha`, `threshold`, and path-restricted status; `--severity`
  overrides the threshold only when given). `latest` uses the newest earlier run dir printed by
  `<bin>/security-checkpoint prev <run>` (after `init` creates `<run>`).
- `--severity low|medium|high`: the gate threshold. Default: `capabilities.security.severity` of `.orch/config.md`
  when it has one, else `high`. Any other value → `high`, said in the reply.
- Trailing paths: restrict the scope of either mode to those paths. A path-restricted run never moves the checkpoint.

## 2. Fix the scope

Pin `head` = `git rev-parse HEAD` now; every unit audits that commit. Uncommitted changes are not audited: say so in
one line when `git status --porcelain` shows any outside `.orch/`.

- `full`: the files of `git ls-files` (under the trailing paths, when given). Skip vendored and third-party
  folders, generated and minified files, lockfiles, binaries and fixtures of test data.
- `last`: run `<bin>/security-checkpoint resolve [--from <ref>]`.
  - exit 3 (no checkpoint, no `--from`): do not guess a range. Stop and offer the two ways on:
    `full`, or `last --from <ref>`.
  - exit 2 (the checkpoint is not valid JSON or lacks a key), exit 4, or exit 6 (the checkpoint is rejected: a malformed sha or date, a future date, or a date after its own
    commit; anyone who can commit can edit the file): print its message and stop the same way.
  - exit 0: line 1 is `<sha> <how>`. Say which start was used: the checkpoint, `--from`, `merge-base` (the
    checkpoint's commit is still here but off this history: where the two meet), or (`fallback:<branch>`)
    the newest commit of that branch at or before the checkpoint's date, because the checkpoint's commit left the
    history (a squash merge or a rebase). Line 2 is the provenance: who last committed the checkpoint and how many
    commits touched it since the start (one is the normal flow). Keep both lines for the reply.
  - The provenance line ends in `; uncommitted local changes`: the checkpoint file was edited and not committed, and
    this run has not written it yet. Say so to the user before auditing.
  - The scope is `git diff --name-only <sha>...<head>` (under the trailing paths), minus the skipped kinds above.
    An empty list: reply `SECURITY: nothing changed since <short sha>` and stop; the checkpoint stays.
  - The run is a partial audit by nature: the auditor reads callers outside the diff only as its traces need them.
- `--resume <run dir|latest>`: read `<prev>/run.json` (for `latest`, resolve `<prev>` in §4; exit 3 means no earlier run —
  stop and offer `full` or `last --from <ref>`). Stop without auditing if `<prev>/run.json` or `<prev>/findings.json` is
  missing or malformed, if `status` is not `incomplete` (an already-complete run needs no resume), if `files_unread` is
  missing or empty (for example a run written before `files_unread` existed, or one incomplete only from an unrefuted
  candidate — never guess file lists from unit slugs; offer `full` or `last --from <ref>`), or if `<prev>.head_sha`
  differs from `head` (carrying forward findings from another commit would skip changes in between — offer `full`,
  `last --from <prev.head_sha>`, or checking out `<prev.head_sha>`). The scope to audit is `<prev>.files_unread`
  (plain repo-relative file paths, not unit slugs), inheriting `<prev>.scope`, `<prev>.base_sha`, `<prev>.threshold`
  (unless `--severity` was given), and whether the original run was path-restricted.

## 3. Units and budget

A unit is one auditor's scope. One auditor cannot read a big repo, so:

- `full`: cut the files into units by subsystem or top-level area (a service, a package, `bin/`, `hooks/`…), each
  small enough for one careful pass (about 60 files or fewer), the areas nearest the entry points first. Name each
  unit with a short slug (`api`, `cli`, `hooks`). More units than the budget: run the first N in that order; the
  rest are **not covered** and the run is incomplete.
- `last`: one unit with scope `diff <sha>...<head>`. A diff too large for one pass (more than about 60 files): split
  it by area into units of scope `paths <changed files of that area>`, within the budget; the rest are not covered.
- `--resume`: cut `<prev>.files_unread` into `paths` units (about 60 files or fewer each), the areas nearest the entry
  points first, within `--budget` (default 6). Give each new unit a slug that does not collide with any
  `<prev>/units/<slug>/` (for example `resume-1`, `resume-2`, …), so merged finding ids never collide with carried-forward
  findings from `<prev>`. Units beyond `--budget` are **not covered** and their files stay in `<run>/run.json`'s
  `files_unread` for the next resume pass.

## 4. The run dir and the known findings

1. `<bin>/security-checkpoint init` creates `.orch/security/runs/<UTC stamp>-<short sha>/` with `units/` and makes
   sure `.orch/security/.gitignore` ignores `runs/` (vulnerability details never land in git). It prints the run
   dir; call it `<run>`.
2. `<bin>/security-checkpoint prev <run>` prints the newest earlier local run, or exits 3 (no earlier run: skip
   this step silently on `full`/`last`; on `--resume latest`, stop and offer `full` or `last --from <ref>`; findings
   are not shared between machines). From `<prev>/findings.json`, give each unit the
   findings whose locations fall in its scope: the `confirmed` and `needs_validation` ones to re-check, the
   `rejected` ones so they are not raised again unless the code on their trace changed. On `--resume`, `<prev>` is also
   the run whose results outside the new units are merged into `<run>` in §6.

## 5. Audit the units in parallel

Spawn one `security-auditor` per unit, all at once (SKILL.md says how on each host). Brief each with exactly:

- scope: `diff <sha>...<head>` or `paths <p1> <p2> ...` (a `full` unit is always `paths`);
- threshold: the severity of §1;
- budget: none for `paths` and `diff` units (the unit size already bounds them);
- out dir: `<run>/units/<slug>/` (absolute);
- the absolute path of `<bin>` (for `security-gate`);
- known findings: the ones of §4 for this unit, or none.

Wait for every auditor. Each returns one `SECURITY:` line; a unit whose auditor failed or returned something else
stays as it is: the merge marks it invalid. Keep the exact repo-relative file list assigned to each unit (and to each
unit left out by `--budget`) so §6 can record `files_unread` if any file goes unread.

## 6. Merge and gate

```bash
<bin>/security-checkpoint merge <run> --kind <repo|diff|paths> --value <scope> --threshold <severity> \
  [--base <sha>] --head <head> [--uncovered <slug>]...
<bin>/security-gate <run> --threshold <severity>
```

- `--kind repo --value .` for an unrestricted `full`; `--kind diff --value <sha>...<head> --base <sha>` for `last`;
  `--kind paths --value "<paths>"` for a path-restricted `full`; on `--resume`, keep `<prev>.scope.kind`,
  `<prev>.scope.value`, and `--base <prev>.base_sha` (when non-null), with `--threshold` set to `<prev>.threshold`
  unless `--severity` was given.
- On `--resume`, carry forward `<prev>`'s prior results into `<run>`:
  - If `<prev>/units/` exists, copy every `<prev>/units/<slug>/` whose `run.json` has `status == "complete"` and
    `head_sha == head` into `<run>/units/<slug>/` before running `merge` (safe because the new unit slugs do not
    collide).
  - Run `security-checkpoint merge` above, passing `--uncovered` only for resumed units left out by `--budget` (not
    `<prev>`'s old `not_covered` slugs).
  - If `<prev>` has findings outside the copied complete unit dirs (either `<prev>` had no `units/` directory, such as
    a standalone `security-auditor` run, or `<prev>/units/` held an `incomplete` unit), after `merge` and before
    `security-gate` merge those remaining findings from `<prev>/findings.json` into `<run>/findings.json` (prefix
    unprefixed ids from a standalone `<prev>` with `prev:`; skip an existing id; drop a carried-forward finding only
    when every file in its `locations` belongs to resumed units that finished `complete`, since those files were passed
    as `known findings` and re-checked), recompute `counts.confirmed`, `counts.needs_validation`, `counts.rejected`, and
    `counts.candidates` (their sum) from `<run>/findings.json`, add those un-copied sources' `counts.hardening` and
    `refuter_calls`, union their `files_reviewed`, and append their report (`security-audit.md` or
    `security-auditor.md`) to `<run>/security-audit.md`. If any carried-forward finding (or the merged run) has
    `verdict == "needs_validation"` (`counts.needs_validation > 0`), restore or keep `<run>/run.json`'s `status` as
    `"incomplete"` and preserve or append an explicit `incomplete_reason` (citing the carried-forward `needs_validation`
    finding ids and/or `<prev>.incomplete_reason`), so `security-gate` emits `SECURITY: INCOMPLETE` (exit 2) and
    `security-checkpoint set` does not advance `.orch/security/checkpoint.json`. With no remaining unread files,
    `files_unread` in `<run>/run.json` becomes `[]` per the next bullet.
- One `--uncovered` per unit the budget left out.
- The merge writes `<run>/findings.json` (ids prefixed `<slug>:`), `<run>/run.json` (counts summed; `incomplete`
  when a unit is incomplete or invalid, audited another head, or was not covered) and `<run>/security-audit.md`
  (the unit reports in order). Because `security-checkpoint merge` only writes `not_covered` unit slugs and not file
  paths, immediately after `merge` and before `security-gate`: compute `files_unread` as the unique sorted array of
  plain repo-relative file paths from (1) each `<run>/units/<slug>/run.json`'s `files_unread` array, (2) the assigned
  file list of every `--uncovered` unit, and (3) the assigned file list of every invalid unit (missing/malformed
  output or wrong `head_sha`). When `<run>/run.json` has `status == "incomplete"`, write that array to `files_unread`
  in `<run>/run.json` via a temp file moved into place (`[]` if only an unrefuted candidate made the run incomplete).
  On `--resume`, this replaces `<prev>`'s `files_unread` with only what remains unread in this run. When `status ==
  "complete"`, omit `files_unread` or set it to `[]`. The gate line is the verdict.

## 7. The checkpoint

`.orch/security/checkpoint.json` is committed, so every machine of the user shares it:
`{"sha", "date" (its committer date, ISO UTC), "mode": "full|last", "base" (the branch the fallback searches)}`.

Run `<bin>/security-checkpoint set <run> --mode <full|last>`, with `--restricted` when trailing paths were given. On
`--resume`, use `--mode full` when `<prev>.scope.kind` is `repo`, `--mode last` when it is `diff`, and pass
`--restricted` whenever the original run was path-restricted (including `<prev>.scope.kind` = `paths`). A resumed run
that covers the whole remaining list and ends `complete` moves the checkpoint under the same rules as a normal complete
run; an `INCOMPLETE` resumed run still exits 5 and leaves the checkpoint unchanged.
A resumed run carrying forward `needs_validation` findings stays `incomplete` even when all `files_unread` are covered,
so `security-gate` reports `INCOMPLETE` and `security-checkpoint set` exits 5 leaving the checkpoint unchanged.
It writes the checkpoint at the audited `head` only when the gate is PASS (not FAIL, so the next `last` run re-audits the same range with the fix), the run was not
path-restricted, and a `last` range starts at or before the existing checkpoint (exit 0); otherwise it exits 5,
leaves the file as it was and prints why. A `--from` after the checkpoint is refused because the commits between the
checkpoint and that start were never audited. On a branch that is not the base, the recorded `date` is the fork point's,
so a later date fallback cannot skip a base commit that landed meanwhile. `init` and `set` refuse (exit 2) to
write through a symlinked `.orch`, `.orch/security`, `runs/`, `.gitignore` or `checkpoint.json`, or into a
`.orch/security` outside the repo. The skill never stages, commits or
pushes: when the checkpoint moved, tell the user the file changed and should be committed.

## 8. The reply

Short, in this order:

1. The gate line, unchanged (`SECURITY: PASS|FAIL|INCOMPLETE ...`).
2. Counts: confirmed (at or above the threshold), needs_validation, rejected, units run / not covered (and, when
   `status` is `incomplete` and `files_unread` is non-empty, the unread file count and the resume command,
   e.g. `/junkd:security-audit --resume <run>` using the host's command from `SKILL.md`).
3. The local report: `<run>/security-audit.md` (and `<run>/findings.json`).
4. For `last`: the resolved start ref, how it was resolved (checkpoint, merge-base, date fallback on `<branch>`, or `--from`) and
   the provenance line of `resolve`, unchanged.
5. The checkpoint: moved to `<short sha>` (commit `.orch/security/checkpoint.json`), or not moved and why (the
   reason `set` printed, e.g. a `--from` after the checkpoint).
6. Every `confirmed` finding at or above the threshold: id, severity, title, `file:line`.

Every `needs_validation` finding (its severity is null) gets one line after them. Nothing else.
