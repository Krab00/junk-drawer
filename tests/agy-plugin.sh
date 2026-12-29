#!/usr/bin/env bash
# bin/agy-plugin.sh over isolated temp dirs (including paths with spaces and trailing-slash TMPDIR):
# builds junkd, junk-drawer, and relay native Antigravity CLI packages, verifies manifests, 17+1+1 skills,
# 11 converted agent roles, root hooks.json, zero symlinks, idempotent rebuild/uninstall, source repo
# untouched, and real `agy plugin validate --strict --json` with 0 errors and 0 warnings.
# Run: bash tests/agy-plugin.sh. Every check is an explicit `if`/`[ ]` so `set -e` catches it.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
tmp_raw=$(mktemp -d "${TMPDIR:-/tmp}/AGY-2-plugin-$$.XXXXXX")
tmp=$(cd "$tmp_raw" && pwd -P)
trap 'rm -rf "$tmp"' EXIT

pass_n=0
fail() { echo "agy-plugin tests: FAIL: $*" >&2; exit 1; }
ok() { pass_n=$((pass_n + 1)); }

# Strip all host and Antigravity env vars and isolate HOME so `~/.gemini/config/plugins` is NEVER touched.
fake_home="$tmp/home with spaces"
mkdir -p "$fake_home"
noh=(
    env
    -u CLAUDECODE -u CLAUDE_CONFIG_DIR -u CLAUDE_PLUGIN_ROOT -u CLAUDE_CODE_SESSION_ID
    -u CODEX_HOME -u CODEX_THREAD_ID
    -u KIMI_CODE_HOME -u KIMI_PLUGIN_ROOT
    -u OPENCODE -u JUNK_DRAWER_RUNTIME
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID
    -u ANTIGRAVITY_APP_DATA_DIR -u ANTIGRAVITY_LS_ADDRESS
    -u PLUGIN_ROOT -u PLUGIN_DATA -u AGY_PLUGINS_DIR
    HOME="$fake_home"
)

gen="$root/bin/agy-plugin.sh"
[ -f "$gen" ] && [ -x "$gen" ] || fail "bin/agy-plugin.sh is missing or not executable"
ok

# 1. --help and invalid option handling
help_out=$("${noh[@]}" "$gen" --help) || fail "--help exited non-zero"
rg -qF 'Usage: agy-plugin.sh' <<<"$help_out" || fail "--help output missing Usage header"
if "${noh[@]}" "$gen" --plugin bogus --out "$tmp/never" >/dev/null 2>&1; then
    fail "--plugin bogus succeeded"
fi
if "${noh[@]}" "$gen" --unknown-flag >/dev/null 2>&1; then
    fail "--unknown-flag succeeded"
fi
[ ! -e "$fake_home/.gemini" ] || fail "--help or error path touched HOME/.gemini"
ok

# 2. Build all three packages into a path with spaces (and trailing slash on --out)
out_dir="$tmp/out with spaces"
build_out=$("${noh[@]}" "$gen" --out "$out_dir/" --validate) || fail "build with --out and --validate failed"
[ -d "$out_dir/junkd" ] || fail "junkd package dir was not created"
[ -d "$out_dir/junk-drawer" ] || fail "junk-drawer package dir was not created"
[ -d "$out_dir/relay" ] || fail "relay package dir was not created"
[ ! -e "$fake_home/.gemini" ] || fail "--out build touched HOME/.gemini"
rg -qF "installed $out_dir/junkd" <<<"$build_out" || fail "missing install line for junkd"
rg -qF "installed $out_dir/junk-drawer" <<<"$build_out" || fail "missing install line for junk-drawer"
rg -qF "installed $out_dir/relay" <<<"$build_out" || fail "missing install line for relay"
ok

# 3. Manifest checks: versions match .claude-plugin/plugin.json; no Claude/Codex/Kimi artifacts leaked
jd_ver_expected=$(jq -r .version "$root/plugins/junkd/.claude-plugin/plugin.json")
jdr_ver_expected=$(jq -r .version "$root/plugins/junk-drawer/.claude-plugin/plugin.json")
relay_ver_expected=$(jq -r .version "$root/plugins/relay/.claude-plugin/plugin.json")
jd_manifest="$out_dir/junkd/.antigravity-plugin/plugin.json"
jdr_manifest="$out_dir/junk-drawer/.antigravity-plugin/plugin.json"
relay_manifest="$out_dir/relay/.antigravity-plugin/plugin.json"
[ -f "$jd_manifest" ] || fail "missing $jd_manifest"
[ -f "$jdr_manifest" ] || fail "missing $jdr_manifest"
[ -f "$relay_manifest" ] || fail "missing $relay_manifest"
[ "$(jq -r .name "$jd_manifest")" = "junkd" ] || fail "junkd manifest name mismatch"
[ "$(jq -r .version "$jd_manifest")" = "$jd_ver_expected" ] || fail "junkd manifest version != $jd_ver_expected"
rg -qF '/junkd:junkd' <<<"$(jq -r .description "$jd_manifest")" || fail "junkd manifest description missing /junkd:junkd"
[ "$(jq -r .name "$jdr_manifest")" = "junk-drawer" ] || fail "junk-drawer manifest name mismatch"
[ "$(jq -r .version "$jdr_manifest")" = "$jdr_ver_expected" ] || fail "junk-drawer manifest version != $jdr_ver_expected"
[ "$(jq -r .name "$relay_manifest")" = "relay" ] || fail "relay manifest name mismatch"
[ "$(jq -r .version "$relay_manifest")" = "$relay_ver_expected" ] || fail "relay manifest version != $relay_ver_expected"
for bad_key in agents userConfig types modules; do
    jq -e --arg k "$bad_key" 'has($k) | not' "$jd_manifest" >/dev/null || fail "junkd manifest kept unsupported key $bad_key"
    jq -e --arg k "$bad_key" 'has($k) | not' "$relay_manifest" >/dev/null || fail "relay manifest kept unsupported key $bad_key"
done
for leak in .claude-plugin .codex-plugin .kimi-plugin hooks/index.tsx output-styles hooks hosts bin; do
    [ ! -e "$out_dir/relay/$leak" ] || fail "relay package leaked $leak"
done
for leak in .claude-plugin .codex-plugin .kimi-plugin hooks/index.tsx output-styles; do
    [ ! -e "$out_dir/junkd/$leak" ] || fail "junkd package leaked $leak"
    [ ! -e "$out_dir/junk-drawer/$leak" ] || fail "junk-drawer package leaked $leak"
done
ok

# 4. Skills check: 17 skills in junkd (prefixed junkd:*), 1 skill in junk-drawer (junk-drawer:junk-drawer), exec bits preserved
jd_skill_count=$(find "$out_dir/junkd/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
[ "$jd_skill_count" = "17" ] || fail "expected 17 skills in junkd/skills, got $jd_skill_count"
for s in junkd tldr handoff handon ahandoff orch orch-init ctx-limit ctx-tokens statusline tools explain dashboard direction task-draft deep-research security-audit; do
    [ ! -e "$out_dir/junkd/skills/$s" ] || fail "junkd kept unprefixed skills/$s"
    [ -f "$out_dir/junkd/skills/junkd:$s/SKILL.md" ] || fail "junkd missing skills/junkd:$s/SKILL.md"
    staged_name=$(awk '/^name:[[:space:]]*/ { sub(/^name:[[:space:]]*/, ""); print; exit }' "$out_dir/junkd/skills/junkd:$s/SKILL.md")
    [ "$staged_name" = "junkd:$s" ] || fail "junkd/skills/junkd:$s/SKILL.md name=$staged_name, expected junkd:$s"
    src_name=$(awk '/^name:[[:space:]]*/ { sub(/^name:[[:space:]]*/, ""); print; exit }' "$root/plugins/junkd/skills/$s/SKILL.md")
    [ "$src_name" = "$s" ] || fail "source plugins/junkd/skills/$s/SKILL.md name mutated to $src_name"
done
jdr_skill_count=$(find "$out_dir/junk-drawer/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
[ "$jdr_skill_count" = "1" ] || fail "expected 1 skill in junk-drawer/skills, got $jdr_skill_count"
[ ! -e "$out_dir/junk-drawer/skills/junk-drawer" ] || fail "junk-drawer kept unprefixed skills/junk-drawer"
[ -f "$out_dir/junk-drawer/skills/junk-drawer:junk-drawer/SKILL.md" ] || fail "junk-drawer missing skills/junk-drawer:junk-drawer/SKILL.md"
jdr_staged_name=$(awk '/^name:[[:space:]]*/ { sub(/^name:[[:space:]]*/, ""); print; exit }' "$out_dir/junk-drawer/skills/junk-drawer:junk-drawer/SKILL.md")
[ "$jdr_staged_name" = "junk-drawer:junk-drawer" ] || fail "junk-drawer staged SKILL.md name=$jdr_staged_name"
relay_skill_count=$(find "$out_dir/relay/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
[ "$relay_skill_count" = "1" ] || fail "expected 1 skill in relay/skills, got $relay_skill_count"
[ ! -e "$out_dir/relay/skills/relay" ] || fail "relay kept unprefixed skills/relay"
[ -f "$out_dir/relay/skills/relay:relay/SKILL.md" ] || fail "relay missing skills/relay:relay/SKILL.md"
relay_staged_name=$(awk '/^name:[[:space:]]*/ { sub(/^name:[[:space:]]*/, ""); print; exit }' "$out_dir/relay/skills/relay:relay/SKILL.md")
[ "$relay_staged_name" = "relay:relay" ] || fail "relay staged SKILL.md name=$relay_staged_name"
relay_src_name=$(awk '/^name:[[:space:]]*/ { sub(/^name:[[:space:]]*/, ""); print; exit }' "$root/plugins/relay/skills/relay/SKILL.md")
[ "$relay_src_name" = "relay" ] || fail "source plugins/relay/skills/relay/SKILL.md name mutated to $relay_src_name"
for libf in config.mjs bridge.mjs app-server.mjs discovery.mjs mcp-hub.mjs; do
    [ -f "$out_dir/relay/skills/relay:relay/bin/lib/$libf" ] && [ ! -L "$out_dir/relay/skills/relay:relay/bin/lib/$libf" ] ||
        fail "missing real bin/lib/$libf in staged relay skill"
done

for exe in \
    "$out_dir/junkd/skills/junkd:tldr/bin/tldr-flag" \
    "$out_dir/junkd/skills/junkd:tldr/bin/tldr-hook" \
    "$out_dir/junkd/skills/junkd:ctx-limit/bin/ctx-limit" \
    "$out_dir/junkd/skills/junkd:ctx-limit/bin/ctx-limit-hook" \
    "$out_dir/junkd/skills/junkd:handoff/bin/handoff-path" \
    "$out_dir/junkd/skills/junkd:orch/bin/orch-state" \
    "$out_dir/junkd/skills/junkd:orch-init/bin/orch-state" \
    "$out_dir/junkd/skills/junkd:junkd/bin/junkd-doctor" \
    "$out_dir/junk-drawer/skills/junk-drawer:junk-drawer/bin/junk-drawer" \
    "$out_dir/relay/skills/relay:relay/bin/relayctl" \
    "$out_dir/relay/skills/relay:relay/bin/relayd"; do
    [ -f "$exe" ] && [ ! -L "$exe" ] && [ -x "$exe" ] || fail "expected real executable file: $exe"
done
if command -v node >/dev/null 2>&1; then
    relay_help=$(cd "$out_dir/relay/skills/relay:relay" && "${noh[@]}" ./bin/relayctl --help) ||
        fail "staged relay ./bin/relayctl --help failed"
    rg -qF 'relayctl' <<<"$relay_help" || fail "staged relayctl --help missing header"
fi
ok

# 5. Zero symlinks anywhere in any built package
links=$(find "$out_dir/junkd" "$out_dir/junk-drawer" "$out_dir/relay" -type l)
[ -z "$links" ] || fail "built packages contain symlink(s): $links"
ok

# 6. Agents check: all 11 roles converted with valid agy models, YAML array tools, stripped Claude keys, verbatim bodies
agent_count=$(find "$out_dir/junkd/agents" -mindepth 1 -maxdepth 1 -name '*.md' -type f | wc -l | tr -d ' ')
[ "$agent_count" = "11" ] || fail "expected 11 agent .md files, got $agent_count"

python3 - "$root" "$out_dir/junkd/agents" <<'PY' || fail "agent frontmatter/body verification failed"
import pathlib
import re
import sys

repo_root = pathlib.Path(sys.argv[1])
agents_dir = pathlib.Path(sys.argv[2])
roles_dir = repo_root / "plugins" / "junkd" / "skills" / "orch" / "roles"

EXPECTED_MODELS = {
    "implementer": "pro",
    "lead-implementer": "pro",
    "verify-coordinator": "inherit",
    "task-egm": "inherit",
    "task-elephant": "inherit",
    "ui-reviewer": "flash",
    "test-planner": "flash",
    "task-judge": "flash",
    "orch-ops": "flash_lite",
    "task-goldfish": None,
    "security-auditor": "pro",
}

EXPECTED_TOOLS = {
    "orch-ops": "[Bash, Read, Write]",
    "task-egm": "[Read, Grep, Glob, Write, Edit, Bash, Agent]",
    "task-elephant": "[Read, Write, Edit, Bash, Agent]",
    "task-goldfish": "[]",
    "task-judge": "[]",
    "test-planner": "[Read, Grep, Glob, Bash]",
    "verify-coordinator": "[Read, Grep, Glob, Bash, Write, Edit, Agent]",
    "ui-reviewer": "[Read, Grep, Glob, Bash, mcp__chrome-devtools__*, mcp__plugin_*chrome-devtools*, mcp__playwright__*, mcp__plugin_*playwright*]",
}

FORBIDDEN_KEYS = {"isolation", "color", "permissionMode", "maxTurns", "disallowedTools"}

actual_names = sorted(p.stem for p in agents_dir.glob("*.md"))
if actual_names != sorted(EXPECTED_MODELS.keys()):
    raise AssertionError(f"agent roster mismatch: {actual_names}")

for role_name, expected_model in EXPECTED_MODELS.items():
    src = (roles_dir / f"{role_name}.md").read_text(encoding="utf-8")
    dst = (agents_dir / f"{role_name}.md").read_text(encoding="utf-8")

    src_end = src.find("\n---\n", 4)
    dst_end = dst.find("\n---\n", 4)
    assert src.startswith("---\n") and src_end != -1, f"{role_name}: bad src frontmatter"
    assert dst.startswith("---\n") and dst_end != -1, f"{role_name}: bad dst frontmatter"

    src_body = src[src_end + 5 :]
    dst_body = dst[dst_end + 5 :]
    if src_body != dst_body:
        raise AssertionError(f"{role_name}: markdown prompt body was altered")

    fm_lines = dst[4:dst_end].splitlines()
    fm_map = {}
    for line in fm_lines:
        k, v = line.split(":", 1)
        fm_map[k.strip()] = v.strip()

    for bad in FORBIDDEN_KEYS:
        if bad in fm_map:
            raise AssertionError(f"{role_name}: forbidden key {bad} present in frontmatter")

    if fm_map.get("name") != role_name:
        raise AssertionError(f"{role_name}: name={fm_map.get('name')!r}")
    actual_model = fm_map.get("model")
    if actual_model is not None and actual_model not in {"inherit", "pro", "flash", "flash_lite"}:
        raise AssertionError(f"{role_name}: model={actual_model!r} not in inherit/pro/flash/flash_lite")
    if actual_model != expected_model:
        raise AssertionError(f"{role_name}: model={actual_model!r} != {expected_model!r}")

    if "tools" in fm_map:
        if not (fm_map["tools"].startswith("[") and fm_map["tools"].endswith("]")):
            raise AssertionError(f"{role_name}: tools is not a YAML array: {fm_map['tools']!r}")
    if role_name in EXPECTED_TOOLS and fm_map.get("tools") != EXPECTED_TOOLS[role_name]:
        raise AssertionError(
            f"{role_name}: tools={fm_map.get('tools')!r} != {EXPECTED_TOOLS[role_name]!r}"
        )

# Also verify source repo agents/roles still carry Claude models untouched.
src_impl = (repo_root / "plugins" / "junkd" / "agents" / "implementer.md").read_text(encoding="utf-8")
if not re.search(r"^model:\s*opus$", src_impl, re.M):
    raise AssertionError("source plugins/junkd/agents/implementer.md lost model: opus")
PY
ok

# 7. Root hooks.json check: events, commands, and executable script targets
hooks_json="$out_dir/junkd/hooks.json"
[ -f "$hooks_json" ] || fail "missing $hooks_json"
for ev in SessionStart PreInvocation PreToolUse PostToolUse Stop; do
    jq -e --arg ev "$ev" '.junkd | has($ev)' "$hooks_json" >/dev/null || fail "hooks.json missing event $ev"
done
jq -e '.junkd.SessionStart | map(.command) | any(. == "./skills/junkd:orch/bin/orch-agy-hook session-start")' "$hooks_json" >/dev/null ||
    fail "SessionStart missing ./skills/junkd:orch/bin/orch-agy-hook session-start"
jq -e '.junkd.PreInvocation | map(.command) | any(. == "./skills/junkd:tldr/bin/tldr-hook")' "$hooks_json" >/dev/null ||
    fail "PreInvocation missing ./skills/junkd:tldr/bin/tldr-hook"
jq -e '.junkd.PreInvocation | map(.command) | any(. == "./skills/junkd:ctx-limit/bin/ctx-limit-hook")' "$hooks_json" >/dev/null ||
    fail "PreInvocation missing ./skills/junkd:ctx-limit/bin/ctx-limit-hook"
jq -e '.junkd.PreInvocation | map(.command) | any(. == "./skills/junkd:orch/bin/orch-agy-hook pre-invocation")' "$hooks_json" >/dev/null ||
    fail "PreInvocation missing ./skills/junkd:orch/bin/orch-agy-hook pre-invocation"
jq -e '[.junkd.PreToolUse[].hooks[].command] | any(. == "./skills/junkd:orch/bin/orch-agy-hook pre-tool-use")' "$hooks_json" >/dev/null ||
    fail "PreToolUse missing ./skills/junkd:orch/bin/orch-agy-hook pre-tool-use"
jq -e '[.junkd.PostToolUse[].hooks[].command] | any(. == "./skills/junkd:orch/bin/orch-agy-hook post-tool-use")' "$hooks_json" >/dev/null ||
    fail "PostToolUse missing ./skills/junkd:orch/bin/orch-agy-hook post-tool-use"
jq -e '.junkd.Stop | map(.command) | any(. == "./skills/junkd:orch/bin/orch-agy-hook stop")' "$hooks_json" >/dev/null ||
    fail "Stop missing ./skills/junkd:orch/bin/orch-agy-hook stop"

[ -x "$out_dir/junkd/skills/junkd:orch/bin/orch-agy-hook" ] || fail "orch-agy-hook missing or not executable in built package"
# Smoke-test the hook executable on PreToolUse and SessionStart payloads so it never breaks live agy turns
pre_tool_out=$(printf '{"hookEventName":"PreToolUse"}\n' | "$out_dir/junkd/skills/junkd:orch/bin/orch-agy-hook" pre-tool-use)
jq -e '.decision == "allow"' <<<"$pre_tool_out" >/dev/null || fail "orch-agy-hook pre-tool-use did not return allow JSON"
stop_out=$(printf '{"hookEventName":"Stop"}\n' | "$out_dir/junkd/skills/junkd:orch/bin/orch-agy-hook" stop)
jq -e 'has("decision")' <<<"$stop_out" >/dev/null || fail "orch-agy-hook stop did not return decision JSON"

relay_hooks_json="$out_dir/relay/hooks.json"
[ -f "$relay_hooks_json" ] || fail "missing $relay_hooks_json"
jq -e '.relay.SessionStart[0].command == "./skills/relay:relay/bin/relayctl agy-hook SessionStart"' "$relay_hooks_json" >/dev/null ||
    fail "relay hooks.json SessionStart command mismatch"
ok

# 8. Real `agy plugin validate --strict --json` on all three packages
command -v agy >/dev/null 2>&1 || fail "agy binary not found on PATH"

jd_val=$("${noh[@]}" agy plugin validate "$out_dir/junkd" --strict --json) ||
    fail "agy plugin validate --strict failed on junkd: $jd_val"
jq -e '
    ([.findings[]? | select(.severity == "error")] | length == 0) and
    ([.findings[]? | select(.severity == "warning")] | length == 0) and
    .components.skills == 17 and
    .components.agents == 11 and
    .components.hooks == 1
' <<<"$jd_val" >/dev/null || fail "unexpected junkd validation report: $jd_val"

jdr_val=$("${noh[@]}" agy plugin validate "$out_dir/junk-drawer" --strict --json) ||
    fail "agy plugin validate --strict failed on junk-drawer: $jdr_val"
jq -e '
    ([.findings[]? | select(.severity == "error")] | length == 0) and
    ([.findings[]? | select(.severity == "warning")] | length == 0) and
    .components.skills == 1 and
    .components.agents == 0 and
    .components.hooks == 0
' <<<"$jdr_val" >/dev/null || fail "unexpected junk-drawer validation report: $jdr_val"

relay_val=$("${noh[@]}" agy plugin validate "$out_dir/relay" --strict --json) ||
    fail "agy plugin validate --strict failed on relay: $relay_val"
jq -e '
    ([.findings[]? | select(.severity == "error")] | length == 0) and
    ([.findings[]? | select(.severity == "warning")] | length == 0) and
    .components.skills == 1 and
    .components.agents == 0 and
    .components.hooks == 1
' <<<"$relay_val" >/dev/null || fail "unexpected relay validation report: $relay_val"
ok

# 9. Idempotent rebuild, --plugin selection, default HOME/.gemini/config/plugins, AGY_PLUGINS_DIR, and --uninstall
printf 'stale\n' > "$out_dir/junkd/stale-marker.txt"
mkdir -p "$out_dir/other-plugin"
printf 'keep\n' > "$out_dir/other-plugin/keep.txt"

"${noh[@]}" "$gen" --out "$out_dir" --plugin junkd >/dev/null || fail "rebuild --plugin junkd failed"
[ ! -e "$out_dir/junkd/stale-marker.txt" ] || fail "idempotent rebuild left stale file behind"
[ -f "$out_dir/other-plugin/keep.txt" ] || fail "rebuild touched unrelated sibling plugin"

"${noh[@]}" "$gen" --uninstall --out "$out_dir" --plugin junkd >/dev/null || fail "--uninstall --plugin junkd failed"
[ ! -e "$out_dir/junkd" ] || fail "--uninstall --plugin junkd did not remove junkd"
[ -d "$out_dir/junk-drawer" ] || fail "--uninstall --plugin junkd removed junk-drawer"
[ -f "$out_dir/other-plugin/keep.txt" ] || fail "--uninstall touched unrelated sibling plugin"

"${noh[@]}" "$gen" --clean --out "$out_dir" >/dev/null || fail "--clean failed"
[ ! -e "$out_dir/junk-drawer" ] || fail "--clean did not remove junk-drawer"
[ -f "$out_dir/other-plugin/keep.txt" ] || fail "--clean touched unrelated sibling plugin"
# Second --uninstall is a clean no-op
"${noh[@]}" "$gen" --uninstall --out "$out_dir" >/dev/null || fail "idempotent second --uninstall failed"

# Default install into isolated $HOME/.gemini/config/plugins and AGY_PLUGINS_DIR override
"${noh[@]}" "$gen" --plugin junk-drawer >/dev/null || fail "default HOME install failed"
[ -d "$fake_home/.gemini/config/plugins/junk-drawer" ] || fail "default install did not write to HOME/.gemini/config/plugins"
[ ! -e "$fake_home/.gemini/config/plugins/junkd" ] || fail "--plugin junk-drawer installed junkd too"

env_dir="$tmp/env plugins dir"
"${noh[@]}" env AGY_PLUGINS_DIR="$env_dir" "$gen" --plugin junk-drawer >/dev/null || fail "AGY_PLUGINS_DIR install failed"
[ -d "$env_dir/junk-drawer" ] || fail "AGY_PLUGINS_DIR override was ignored"
"${noh[@]}" env AGY_PLUGINS_DIR="$env_dir" "$gen" --uninstall >/dev/null || fail "AGY_PLUGINS_DIR uninstall failed"
[ ! -e "$env_dir/junk-drawer" ] || fail "AGY_PLUGINS_DIR uninstall left junk-drawer behind"

# --dest alias and --plugin relay selection
dest_dir="$tmp/dest relay dir"
"${noh[@]}" "$gen" --dest "$dest_dir" --plugin relay --validate >/dev/null || fail "--dest --plugin relay failed"
[ -d "$dest_dir/relay" ] && [ ! -e "$dest_dir/junkd" ] && [ ! -e "$dest_dir/junk-drawer" ] ||
    fail "--dest --plugin relay wrote unexpected packages"
"${noh[@]}" "$gen" --uninstall --dest "$dest_dir" --plugin relay >/dev/null || fail "--uninstall --dest --plugin relay failed"
[ ! -e "$dest_dir/relay" ] || fail "--uninstall --dest --plugin relay left relay behind"
ok

echo "agy-plugin tests passed ($pass_n/10 checks)"
