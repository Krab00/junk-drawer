#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(cd "$(mktemp -d)" && pwd -P) # the physical path: a TMPDIR ending in `/` gives mktemp a `//`
trap 'rm -rf "$tmp"' EXIT

for file in $(rg --files "$root/plugins" | rg '/(bin/|[^/]+\.sh$)'); do
    # A python3 helper (skills/task-draft/bin) is parsed by python, a node helper by node, every other one by bash.
    if head -1 "$file" | rg -q '^#!/usr/bin/env python3$'; then
        python3 -I -c 'import ast, sys; ast.parse(open(sys.argv[1]).read(), sys.argv[1])' "$file"
    elif head -1 "$file" | rg -q '^#!/usr/bin/env node$'; then
        if command -v node >/dev/null 2>&1; then
            node --check "$file"
        fi
    else
        bash -n "$file"
    fi
done
# Portability: a shell file under plugins/ or tests/ (a *.sh file, or a file whose #! line names bash or sh) runs on
# stock macOS (bash 3.2, BSD mv, sed and env) as on Linux. It must not hold: mv with a T flag (GNU only); a bash 4
# case change (a name followed by two commas or two carets in ${}); env's C flag (GNU only); declare's A flag and the
# two builtins that read lines into an array (bash 4); sed's i flag followed by a blank (GNU only: BSD sed reads the
# next word as the backup suffix). Each pattern spells its flag in brackets, so this file does not match itself.
# Also: a wc count in double quotes compared with = as a string, unless tr -d cuts its blanks (BSD wc pads a count
# with blanks; an arithmetic expansion or tr -d drops them). A count kept in a variable is not caught.
port_re='mv +-[A-Za-z]*T\b|\$\{[A-Za-z_][A-Za-z0-9_]*(,,|\^\^)\}|env +-[C]\b|declare +-[A]\b|\bma[p]file\b|\bre[a]darray\b|sed +-i[ ]'
wc_re='"\$\([^)]*\bw[c] -[clwm][^)]*\)" *==? '
port=""
for file in $(rg -l -e "$port_re" -e "$wc_re" "$root/plugins" "$root/tests" || true); do
    case "$file" in *.sh) ;; *) head -1 "$file" | rg -q '^#!.*\b(bash|sh)\b' || continue ;; esac
    hits=$({ rg -n -e "$port_re" "$file" || true; rg -n -e "$wc_re" "$file" | rg -vF "| tr -d ' ')\"" || true; } |
        sed "s|^|${file#"$root"/}:|")
    [ -z "$hits" ] || port+="$hits"$'\n'
done
[ -z "$port" ] || { echo "GNU-only or bash-4-only shell (stock macOS runs neither):"; printf '%s' "$port"; exit 1; }
for file in $(rg --files -uu "$root/.agents" "$root/plugins" | rg '\.json$'); do
    jq empty "$file"
done

# Every plugin a host's marketplace lists has that host's manifest, or its installer fails on the entry: Kimi
# reads `.kimi-plugin/plugin.json` or `kimi.plugin.json`, Codex `.codex-plugin/plugin.json`.
for src in $(jq -r '.plugins[].source' "$root/kimi-marketplace.json"); do
    [ -f "$root/$src/.kimi-plugin/plugin.json" ] || [ -f "$root/$src/kimi.plugin.json" ] ||
        { echo "kimi-marketplace.json lists $src, which has no .kimi-plugin/plugin.json or kimi.plugin.json"; exit 1; }
done
for src in $(jq -r '.plugins[].source.path' "$root/.agents/plugins/marketplace.json"); do
    [ -f "$root/$src/.codex-plugin/plugin.json" ] ||
        { echo ".agents/plugins/marketplace.json lists $src, which has no .codex-plugin/plugin.json"; exit 1; }
done

# A dangling link would make hooks and slash commands fail at runtime, and it hides from every
# check below that resolves a path (`test -e` on a broken link is false).
dangling=$(find "$root/plugins" -type l ! -exec test -e {} \; -print)
[ -z "$dangling" ] || { echo "dangling symlink(s):"; printf '%s\n' "$dangling"; exit 1; }

# Targets stay relative so a clone works from any path, in a plugin cache as well as a checkout.
while IFS= read -r link; do
    case "$(readlink "$link")" in
        /*) echo "absolute symlink target: $link -> $(readlink "$link")"; exit 1 ;;
    esac
done < <(find "$root/plugins" -type l)

# Structural invariant: every helper that a manifest, hook, or slash command can reach through
# the plugin root lives physically inside a skill directory, and the plugin root only holds a
# relative symlink to it. Equivalently: no regular file referenced from outside a skill dir
# lives outside a skill dir.
#
# Why this direction and not the reverse: `npx skills update` reinstalls a skill only when the
# git tree SHA of that skill's folder changed. A tree entry for a symlink hashes the target
# *string*, not the target's content, so with the old layout (skills/<s>/bin -> ../../bin) an
# edit to plugins/<p>/bin/<script> left every skill folder's tree SHA identical and installed
# skills silently went stale. Keeping the real files inside the skill dir puts each edit back
# inside the subtree that gets hashed.
for plugin in "$root"/plugins/*/; do
    plugin_phys=$(cd -P "$plugin" && pwd)
    for entry in "$plugin"bin "$plugin"agents "$plugin"commands "$plugin"scripts "$plugin"*.sh; do
        [ -e "$entry" ] || continue
        # A plugin-root commands/ that no skill reads is Claude-only slash-command surface, not
        # a helper a SKILL.md runs, so it may stay a real directory. orch is the exception: its
        # skills read ./commands/*.md as their canonical specification, so it must move too.
        case "$entry" in
            */commands)
                if ! rg -q -e '\./commands/' "$plugin"skills/*/SKILL.md 2>/dev/null; then continue; fi
                ;;
        esac
        [ -L "$entry" ] || { echo "plugin-root helper is not a symlink into skills/: $entry"; exit 1; }
        # macOS has no GNU realpath; python3 resolves the whole path physically.
        phys=$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$entry")
        case "$phys" in
            "$plugin_phys"/skills/*) ;;
            *) echo "plugin-root helper resolves outside skills/: $entry -> $phys"; exit 1 ;;
        esac
    done
done

# The same for a shell script at any depth: a real *.sh outside skills/ (say plugins/<p>/hooks/x.sh) is a helper
# the skill hash never sees. hooks/*.tsx, the mods' modules, are no helpers and stay where they are.
# Plugin test suites under plugins/*/tests/ are test runners, not skill helpers.
stray=$(find "$root"/plugins -type f -name '*.sh' ! -path '*/skills/*' ! -path '*/tests/*')
[ -z "$stray" ] || { echo "real *.sh outside skills/ (move it under skills/<name>/, link it from the plugin root):"; printf '%s\n' "$stray"; exit 1; }

# ctx-limit, ctx-tokens and the status line are skills of junkd: their own tests run them over temp homes on every
# host (tests/ctx.sh) and hold the renderer to the pre-move golden (tests/statusline.sh).
bash "$root/tests/ctx.sh" >/dev/null 2>&1 || { echo "tests/ctx.sh failed; run it alone for the reason"; exit 1; }
bash "$root/tests/statusline.sh" >/dev/null 2>&1 || { echo "tests/statusline.sh failed; run it alone for the reason"; exit 1; }
# Again with a TMPDIR that ends in `/`, as stock macOS sets it: no path a test derives may carry a `//`.
mkdir -p "$tmp/slash"
for t in ctx statusline doctor junkd-web mutualist-verify; do
    TMPDIR="$tmp/slash/" bash "$root/tests/$t.sh" >/dev/null 2>&1 ||
        { echo "tests/$t.sh failed with TMPDIR ending in /; run it alone with TMPDIR=\$TMPDIR/ for the reason"; exit 1; }
done
runtime="$tmp/runtime"
claude_runtime="$tmp/claude-runtime"

junkd="$root/plugins/junkd"
CODEX_HOME="$runtime" JUNK_DRAWER_RUNTIME=codex "$junkd/bin/tldr-flag" on >/dev/null
# As a Codex hook runs it: PLUGIN_ROOT and CLAUDE_PLUGIN_ROOT name the installed plugin under $CODEX_HOME, and no
# Claude Code signal of the shell that runs these tests leaks in.
codex_plugin="$runtime/plugins/cache/junk-drawer/junkd/0.5.0"
tldr_hook=$(env -u CLAUDECODE -u CLAUDE_CONFIG_DIR -u JUNK_DRAWER_RUNTIME \
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR \
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA \
    CODEX_HOME="$runtime" PLUGIN_ROOT="$codex_plugin" \
    CLAUDE_PLUGIN_ROOT="$codex_plugin" "$junkd/skills/tldr/bin/tldr-hook")
rg -q 'TL;DR MODE ON' <<<"$tldr_hook"
CODEX_HOME="$runtime" JUNK_DRAWER_RUNTIME=codex "$junkd/bin/tldr-flag" off >/dev/null

handoff_result=$(CODEX_THREAD_ID=codex-id CLAUDE_CODE_SESSION_ID=claude-id CLAUDE_CONFIG_DIR="$claude_runtime" \
    JUNK_DRAWER_RUNTIME=claude "$junkd/bin/handoff-path")
[ "$(printf '%s\n' "$handoff_result" | tail -1)" = claude-i ]

# Four plugins: plugins/ holds junkd, junk-drawer (the cheatsheet), mutualist (a Claude Code mod), and relay.
# The Claude marketplace lists all four; Codex's lists junkd, junk-drawer, and relay; Kimi's lists junkd and junk-drawer only.
# No plugin that moved into junkd (handoff, orch, tldr, ctx-limit, ctx-tokens, statusline) is listed, and junkd depends on
# no plugin: egm (/junkd:task-draft) is optional, so the root marketplace allowlists nothing.
[ "$(ls -1 "$root/plugins" | LC_ALL=C sort | tr '\n' ' ')" = "junk-drawer junkd mutualist relay " ] ||
    { echo "plugins/ holds $(ls -1 "$root/plugins" | tr '\n' ' '), expected junk-drawer junkd mutualist relay"; exit 1; }
for gone in ctx-limit ctx-tokens statusline; do
    [ ! -e "$root/plugins/$gone" ] || { echo "plugins/$gone is back"; exit 1; }
done
[ "$(jq -r '[.plugins[].name] | sort | join(" ")' "$root/.claude-plugin/marketplace.json")" = "junk-drawer junkd mutualist relay" ] ||
    { echo "the Claude marketplace lists more or less than junk-drawer, junkd, mutualist and relay"; exit 1; }
[ "$(jq -r '[.plugins[].id] | sort | join(" ")' "$root/kimi-marketplace.json")" = "junk-drawer junkd" ] &&
    [ "$(jq -r '[.plugins[].name] | sort | join(" ")' "$root/.agents/plugins/marketplace.json")" = "junk-drawer junkd relay" ] ||
    { echo "the Kimi or Codex marketplace lists unexpected plugins"; exit 1; }
for gone in handoff orch tldr ctx-limit ctx-tokens statusline; do
    jq -e --arg n "$gone" '[.plugins[] | select(.name == $n)] | length == 0' "$root/.claude-plugin/marketplace.json" >/dev/null &&
        jq -e --arg n "$gone" '[.plugins[] | select(.id == $n)] | length == 0' "$root/kimi-marketplace.json" >/dev/null &&
        jq -e --arg n "$gone" '[.plugins[] | select(.name == $n)] | length == 0' "$root/.agents/plugins/marketplace.json" >/dev/null ||
        { echo "a marketplace still lists $gone"; exit 1; }
done
junkd_manifest="$junkd/.claude-plugin/plugin.json"
jq -e 'has("dependencies") | not' "$junkd_manifest" >/dev/null ||
    { echo "junkd: the manifest declares dependencies; egm must stay optional"; exit 1; }
jq -e 'has("allowCrossMarketplaceDependenciesOn") | not' "$root/.claude-plugin/marketplace.json" >/dev/null ||
    { echo "marketplace.json still allowlists cross-marketplace dependencies"; exit 1; }
jq -e '.plugins[] | select(.name == "junkd" and .source == "./plugins/junkd")' "$root/.claude-plugin/marketplace.json" >/dev/null ||
    { echo "marketplace.json does not list junkd at ./plugins/junkd"; exit 1; }
jq -e '.plugins[] | select(.name == "mutualist" and .source == "./plugins/mutualist")' "$root/.claude-plugin/marketplace.json" >/dev/null ||
    { echo "marketplace.json does not list mutualist at ./plugins/mutualist"; exit 1; }
jq -e '.plugins[] | select(.name == "relay" and .source == "./plugins/relay")' "$root/.claude-plugin/marketplace.json" >/dev/null ||
    { echo "marketplace.json does not list relay at ./plugins/relay"; exit 1; }
for f in .kimi-plugin/plugin.json .codex-plugin/plugin.json; do
    [ "$(jq -r .version "$junkd/$f")" = "$(jq -r .version "$junkd_manifest")" ] || { echo "junkd: $f version differs from the Claude manifest's"; exit 1; }
done
relay="$root/plugins/relay"
[ "$(jq -r .version "$relay/.codex-plugin/plugin.json")" = "$(jq -r .version "$relay/.claude-plugin/plugin.json")" ] ||
    { echo "relay: .codex-plugin/plugin.json version differs from .claude-plugin/plugin.json"; exit 1; }
[ "$(awk -F': *' '$1 == "name" { print $2; exit }' "$relay/skills/relay/SKILL.md")" = relay ] &&
    rg -q '^description: .+' "$relay/skills/relay/SKILL.md" ||
    { echo "relay: skills/relay/SKILL.md is missing or lacks name/description"; exit 1; }
[ -f "$relay/tests/e2e-three-hosts.sh" ] && [ -x "$relay/tests/e2e-three-hosts.sh" ] ||
    { echo "relay: tests/e2e-three-hosts.sh is missing or not executable"; exit 1; }
for doc in "$relay/README.md" "$relay/skills/relay/SKILL.md"; do
    for needle in 'RELAY_BASE_URL' 'RELAY_API_KEY' 'Claude Code' 'Antigravity CLI' 'Codex'; do
        rg -qF -- "$needle" "$doc" || { echo "relay: $doc lacks '$needle'"; exit 1; }
    done
done
relay_bin_bad=$({ rg -n -e "(from|import|require)\\s*\\(?\\s*['\"][^'\"]+['\"]" "$relay/skills/relay/bin" || true; } | rg -v -e "['\"](node:[a-z_]+|\\./[^'\"]+)['\"]" || true)
[ -z "$relay_bin_bad" ] || { echo "relay: skills/relay/bin/ uses non-builtin external import:"; printf '%s\n' "$relay_bin_bad"; exit 1; }

# mutualist, a Claude Code mod. Its core (core/) is plain TypeScript another host can reuse: no `$.`, no claude-code
# import and no Node module import (fetch, sleep, the files and exec come in as functions). Only the Claude Code adapter
# (hosts/claude-code/), the hooks entry and the tests use `$.`. The repo is public, so no file of the plugin holds a
# private (RFC 1918) address, the port of one of the local services the task names, a token or a Claude session link, and
# every URL host is example.invalid, localhost or openrouter.ai. Each check first runs over fixtures (one per pattern
# kind that must hit, one that must not), so a pattern that stops matching fails here instead of passing everything.
mutualist="$root/plugins/mutualist"
q='[\x22\x27]' # a quote mark: " or '
node_mods='assert|buffer|child_process|crypto|dns|events|fs|http|https|module|net|os|path|process|readline|stream|timers|tls|url|util|vm|worker_threads|zlib'
core_import="\\b(from|import)\\s*\\(?\\s*$q(claude-code(/[^\\x22\\x27]*)?|node:[^\\x22\\x27]+|($node_mods)(/[^\\x22\\x27]*)?)$q"
mutualist_core_hits() { rg -n -e '\$\.' -e "$core_import" -e '\brequire\s*\(' "$1" || true; }
local_ports="$((8000 + 80))|$((5000 + 180))|$((18000 + 80))" # summed, so this file does not hold the numbers either
leak_re='\b(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}|192\.168\.[0-9]{1,3})\b'
leak_re+="|\\b($local_ports)\\b"
leak_re+='|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bBearer +[A-Za-z0-9._~+/=-]{16,}|\bxox[abp]-[A-Za-z0-9-]{10,}|\bhf_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|claude\.ai/'
url_re='https?://[^/[:space:]\x22\x27`)<>]+'
host_ok='localhost|openrouter\.ai|([A-Za-z0-9-]+\.)*example\.invalid'
mutualist_leak_hits() {
    rg -n -uu -e "$leak_re" "$1" || true
    rg -o -N -uu --no-filename -e "$url_re" "$1" | sed -E 's#^https?://##; s#^[^@]*@##; s#:[0-9]+$##' | rg -v -x -e "$host_ok" || true
}
fix="$tmp/mutualist-fixtures"
mkdir -p "$fix"
tok=abcdefghijklmnopqrstuvwxyz0123456789
n=0
while IFS= read -r line; do
    n=$((n + 1))
    printf '%s\n' "$line" >"$fix/core-$n.ts"
    [ -n "$(mutualist_core_hits "$fix/core-$n.ts")" ] || { echo "mutualist: the core check misses: $line"; exit 1; }
done <<'EOF'
const text = await $.fs.read(path)
import type { Register } from 'claude-code'
import { readFile } from 'node:fs/promises'
import * as path from "path"
import { readFileSync } from 'fs'
import { spawn } from 'child_process'
import 'os'
const crypto = await import('crypto')
const fs = require('fs')
EOF
printf '%s\n' '// an fs call and a path check go through deps, never a Node module' "import type { Deps } from './contract'" \
    'const reply = await deps.fetch(url, init)' 'export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/' >"$fix/core-ok.ts"
[ -z "$(mutualist_core_hits "$fix/core-ok.ts")" ] || { echo "mutualist: the core check hits clean code:"; mutualist_core_hits "$fix/core-ok.ts"; exit 1; }
n=0
for line in "base $(printf '%s.%s' 10 1).2.3" "base $(printf '%s.%s' 172 20).0.5" "base $(printf '%s.%s' 192 168).0.10" "port $((8000 + 80))" \
    "port $((5000 + 180))" "base http://localhost:$((18000 + 80))/v1" \
    "key sk-$tok" "key $(printf '%s' ghp)_$tok" "Authorization: Bearer $tok" "key hf_$tok" \
    "see $(printf '%s.%s' claude ai)/code/session_x" 'base https://gateway.internal.lan/v1' "base http://user@$(printf '%s.%s' 10 0).0.1/v1"; do
    n=$((n + 1))
    printf '%s\n' "$line" >"$fix/leak-$n.md"
    [ -n "$(mutualist_leak_hits "$fix/leak-$n.md")" ] || { echo "mutualist: the leak check misses: $line"; exit 1; }
done
printf '%s\n' 'base http://localhost:4000/v1' 'base https://openrouter.ai/api/v1' 'host https://api.example.invalid/v1/chat' \
    'Authorization: Bearer <api_key>' 'Bearer ${apiKey}' 'timeout 600000 ms, version 10.5, 30000 chars, 1000000 bytes' >"$fix/leak-ok.md"
[ -z "$(mutualist_leak_hits "$fix/leak-ok.md")" ] || { echo "mutualist: the leak check hits clean text:"; mutualist_leak_hits "$fix/leak-ok.md"; exit 1; }
hits=$(mutualist_core_hits "$mutualist/core")
[ -z "$hits" ] || { echo "mutualist: core/ uses \$., claude-code or a Node module:"; printf '%s\n' "$hits"; exit 1; }
node_import_ok="(from|import|require)\\s*\\(?\\s*$q(node:[a-z_/]+|\\./[A-Za-z0-9._-]+|\\.\\./\\.\\./core/[A-Za-z0-9._-]+)$q"
node_import_any="(from|import|require)\\s*\\(?\\s*$q[^\\x22\\x27]+$q"
mutualist_node_hits() {
    rg -n -e '\$\.' -e 'claude-code' "$@" || true
    { rg -n -e "$node_import_any" "$@" || true; } | rg -v -e "$node_import_ok" || true
}
n=0
while IFS= read -r line; do
    n=$((n + 1))
    printf '%s\n' "$line" >"$fix/node-bad-$n.ts"
    [ -n "$(mutualist_node_hits "$fix/node-bad-$n.ts")" ] || { echo "mutualist: the node check misses: $line"; exit 1; }
done <<'EOF'
import x from 'claude-code/x'
const text = await $.fs.read(path)
import 'lodash'
import z from '../claude-code/register'
const fs = require('fs')
EOF
printf '%s\n' "import { x } from 'node:fs'" "import { y } from '../../core/loop'" "import { z } from './policy'" \
    "const { readFileSync } = require('node:fs')" 'await import(pathToFileURL(loaderPath).href)' >"$fix/node-ok.ts"
[ -z "$(mutualist_node_hits "$fix/node-ok.ts")" ] || { echo "mutualist: the node check hits clean code:"; mutualist_node_hits "$fix/node-ok.ts"; exit 1; }
hits=$(mutualist_node_hits "$mutualist/hosts/node" "$mutualist/bin/mutualist" "$mutualist/skills/mutualist/bin")
[ -z "$hits" ] || { echo "mutualist: hosts/node/ or bin/ uses forbidden imports or \$.:"; printf '%s\n' "$hits"; exit 1; }
hits=$(rg -l -e '\$\.' -g '*.ts' -g '*.tsx' -g '*.js' -g '*.mjs' "$mutualist" | rg -v -e '/hosts/claude-code/|/hooks/|/tests/|\.test\.tsx?$' || true)
[ -z "$hits" ] || { echo "mutualist: \$. outside hosts/claude-code/, hooks/ and the tests:"; printf '%s\n' "$hits"; exit 1; }
hits=$(mutualist_leak_hits "$mutualist")
[ -z "$hits" ] || { echo "mutualist: a private address, a local port, a token, a session link or a host other than example.invalid, localhost or openrouter.ai:"; printf '%s\n' "$hits"; exit 1; }
[ "$(awk -F': *' '$1 == "name" { print $2; exit }' "$mutualist/skills/mutualist/SKILL.md")" = mutualist ] &&
    rg -q '^description: .+' "$mutualist/skills/mutualist/SKILL.md" ||
    { echo "mutualist: skills/mutualist/SKILL.md is missing or lacks its name or description"; exit 1; }
guard=$(awk 'f >= 2 && NF { print; exit } /^---$/ { f++ }' "$mutualist/skills/mutualist/SKILL.md")
case $guard in
    '**Host check:** If no mutualist Agent tool is available in this session'*'mutualist is not available on this host'*) ;;
    *) echo "mutualist: skills/mutualist/SKILL.md does not start with the host guard"; exit 1 ;;
esac
v=$(sed -n "s/^export const MUTUALIST_VERSION = '\(.*\)'.*/\1/p" "$mutualist/core/version.ts")
[ -n "$v" ] || { echo "mutualist: core/version.ts has no MUTUALIST_VERSION"; exit 1; }
for f in "$mutualist"/.*-plugin/plugin.json; do
    [ -f "$f" ] || continue
    x=$(jq -r .version "$f")
    [ "$x" = "$v" ] || { echo "mutualist: ${f#"$root"/} version $x differs from core/version.ts $v"; exit 1; }
done
[ "$(head -1 "$mutualist/README.md")" = "# mutualist ($v)" ] ||
    { echo "mutualist: plugins/mutualist/README.md title does not name version $v"; exit 1; }
[ "$(awk '/^# / { print; exit }' "$mutualist/skills/mutualist/SKILL.md")" = "# mutualist ($v)" ] ||
    { echo "mutualist: plugins/mutualist/skills/mutualist/SKILL.md title does not name version $v"; exit 1; }

# relay Claude Code Mod adapter: manifest userConfig + hooks wiring, zero `$.` or claude-code module imports outside
# hosts/claude-code/ (ignoring generated .claude-plugin/types/), and zero Node imports inside hosts/claude-code/register.ts.
jq -e '.userConfig | has("base_url") and has("api_key") and has("model") and has("max_concurrent") and has("wire_mode")' "$relay/.claude-plugin/plugin.json" >/dev/null ||
    { echo "relay: .claude-plugin/plugin.json is missing required userConfig keys"; exit 1; }
jq -e '(.userConfig.base_url | has("default") | not) or (.userConfig.base_url.default == "")' "$relay/.claude-plugin/plugin.json" >/dev/null ||
    { echo "relay: .claude-plugin/plugin.json userConfig.base_url must not hardcode a default URL"; exit 1; }
jq -e '.modules == ["../hosts/claude-code/register.ts"]' "$relay/hooks/hooks.json" >/dev/null &&
    [ -f "$relay/hosts/claude-code/register.ts" ] && [ -f "$relay/tsconfig.json" ] ||
    { echo "relay: hooks/hooks.json, hosts/claude-code/register.ts, or tsconfig.json is missing/invalid"; exit 1; }
relay_cc_import="\\b(from|import|require)\\s*\\(?\\s*${q}claude-code(/|$q)"
relay_host_hits() {
    { rg -l -uu -g '!*.md' -e '\$\.' -e "$relay_cc_import" "$1" || true; } |
        rg -v -e '/hosts/claude-code/|/\.claude-plugin/types/' || true
}
relay_mod_node_re="\\b(from|import)\\s*\\(?\\s*$q(node:[^\\x22\\x27]+|($node_mods)(/[^\\x22\\x27]*)?)$q"
relay_mod_node_hits() { rg -n -e "$relay_mod_node_re" -e '\brequire\s*\(' "$1" || true; }
relay_fix="$tmp/relay-fixtures"
mkdir -p "$relay_fix/.claude-plugin/types/claude-code" "$relay_fix/hosts/claude-code" "$relay_fix/skills/relay/bin/lib" "$relay_fix/tests"
printf '%s\n' 'declare const $: unknown;' "import type { Register } from 'claude-code'" >"$relay_fix/.claude-plugin/types/claude-code/index.d.ts"
printf '%s\n' "import type { Register } from 'claude-code'" '$.ui.status("ok")' >"$relay_fix/hosts/claude-code/register.ts"
printf '%s\n' "export const isClaude = (s) => s === 'claude-code';" >"$relay_fix/skills/relay/bin/lib/ok.mjs"
printf '%s\n' 'const sid = await $.session.id()' >"$relay_fix/skills/relay/bin/lib/bad-dollar.mjs"
printf '%s\n' '#!/usr/bin/env node' 'await $.fs.exists("x")' >"$relay_fix/skills/relay/bin/bad-ext"
printf '%s\n' "import { test } from 'claude-code/testing'" >"$relay_fix/tests/bad-import.mjs"
relay_fix_got=$(relay_host_hits "$relay_fix" | sed "s|^$relay_fix/||" | LC_ALL=C sort | tr '\n' ' ')
[ "$relay_fix_got" = "skills/relay/bin/bad-ext skills/relay/bin/lib/bad-dollar.mjs tests/bad-import.mjs " ] ||
    { echo "relay: host-isolation fixture check mismatch: $relay_fix_got"; exit 1; }
printf '%s\n' "import { readFile } from 'node:fs/promises'" >"$relay_fix/mod-bad.ts"
[ -n "$(relay_mod_node_hits "$relay_fix/mod-bad.ts")" ] || { echo "relay: mod node-import check misses node:fs/promises"; exit 1; }
[ -z "$(relay_mod_node_hits "$relay_fix/hosts/claude-code/register.ts")" ] || { echo "relay: mod node-import check hits clean register.ts"; exit 1; }
hits=$(relay_host_hits "$relay")
[ -z "$hits" ] || { echo "relay: \$. or claude-code import outside hosts/claude-code/:"; printf '%s\n' "$hits"; exit 1; }
hits=$(relay_mod_node_hits "$relay/hosts/claude-code/register.ts")
[ -z "$hits" ] || { echo "relay: hosts/claude-code/register.ts must not import Node modules:"; printf '%s\n' "$hits"; exit 1; }

# Public-repo regression guard for relay (modeled on mutualist_leak_hits): block private gateway/hardware names,
# RFC 1918 addresses, tokens, Claude session links, and any http(s):// URL outside the explicit placeholder allowlist.
# Patterns use single-char brackets and fixtures use printf so this script never holds the forbidden literals itself.
relay_leak_re='[e]libra|[a]sv2|[A]SV_API_KEY|[A]SV_BASE_URL|[A]SV_MODEL|[a]sv\.key|[M]ac[-_ ]?[S]tudio|[G]X10|[s]wift-qwen4|[q]wen4-35b'
relay_leak_re+='|\b(10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}|192\.168\.[0-9]{1,3})\b'
relay_leak_re+='|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bBearer +[A-Za-z0-9._~+/=-]{16,}|\bxox[abp]-[A-Za-z0-9-]{10,}|\bhf_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|claude\.ai/'
relay_url_re='https?://[^[:space:]\x22\x27`)<>]+'
relay_url_ok='^(localhost|127\.0\.0\.1|openrouter\.ai|api\.openai\.com|([A-Za-z0-9-]+\.)*example\.(invalid|com))(:([0-9]+|\$\{[^/]*))?(/.*)?$|^github\.com/Krab00/junk-drawer(\.git)?(/.*)?$'
relay_leak_hits() {
    rg -n -i -uu -e "$relay_leak_re" "$1" || true
    rg -o -N -uu --no-filename -e "$relay_url_re" "$1" | sed -E 's#^https?://##; s#^[^/@]*@##' | rg -v -e "$relay_url_ok" || true
}
relay_leak_fix="$tmp/relay-leak-fixtures"
mkdir -p "$relay_leak_fix"
n=0
for line in \
    "base https://llm.$(printf '%s%s' eli bra).ai/v1" \
    "gateway $(printf '%s%s' as v2).5" \
    "export $(printf '%s_%s' ASV API_KEY)=tok" \
    "export $(printf '%s_%s' ASV BASE_URL)=http://localhost:4000/v1" \
    "export $(printf '%s_%s' ASV MODEL)=coder" \
    "key_file ./$(printf '%s.%s' asv key)" \
    "host $(printf '%s%s %s' Ma c Studio)" \
    "node $(printf '%s%s' GX 10)" \
    "base $(printf '%s.%s' 10 1).2.3" \
    "base $(printf '%s.%s' 172 20).0.5" \
    "base $(printf '%s.%s' 192 168).0.10" \
    "base https://gateway.internal.lan/v1" \
    "repo https://github.com/other/private-repo" \
    "base http://user@$(printf '%s.%s' 10 0).0.1/v1"; do
    n=$((n + 1))
    printf '%s\n' "$line" >"$relay_leak_fix/bad-$n.md"
    [ -n "$(relay_leak_hits "$relay_leak_fix/bad-$n.md")" ] || { echo "relay: the leak check misses: $line"; exit 1; }
done
printf '%s\n' \
    'base http://localhost:4000/v1' \
    'base http://127.0.0.1:4000/v1' \
    'base http://127.0.0.1:${port}/v1' \
    'base https://openrouter.ai/api/v1' \
    'base https://api.openai.com/v1' \
    'base https://api.example.invalid/v1' \
    'base https://api.example.com/v1' \
    'repo https://github.com/Krab00/junk-drawer' \
    'Authorization: Bearer <api_key>' >"$relay_leak_fix/ok.md"
[ -z "$(relay_leak_hits "$relay_leak_fix/ok.md")" ] || { echo "relay: the leak check hits clean text:"; relay_leak_hits "$relay_leak_fix/ok.md"; exit 1; }
hits=$(relay_leak_hits "$relay")
[ -z "$hits" ] || { echo "relay: private reference, RFC 1918 address, token, or non-placeholder URL:"; printf '%s\n' "$hits"; exit 1; }

# Every command is a skill of junkd's (/junkd:<name>); no plugin-root commands/ (it would add /junkd:init and a
# second /junkd:orch from skills/orch/commands).
for skill in junkd tldr handoff handon ahandoff orch orch-init ctx-limit ctx-tokens statusline tools explain dashboard direction task-draft deep-research security-audit; do
    [ "$(awk -F': *' '$1 == "name" { print $2; exit }' "$junkd/skills/$skill/SKILL.md")" = "$skill" ] ||
        { echo "junkd: skills/$skill/SKILL.md is missing or not named $skill"; exit 1; }
done
[ ! -e "$junkd/commands" ] || { echo "junkd: a plugin-root commands/ is back"; exit 1; }

# T23: binding rules of CLAUDE.md become standing checks. init.md carries the "Binding rules -> checks" step (heading and
# item patterns, the three outcomes, confirm before write, re-run diff, the policy offered only when absent); orch-init's
# host notes name it; the starter TEST-POLICY.md is a real file of the orch skill with seven numbered rules, the seventh
# the binding-rule check.
orch_skills="$junkd/skills"
init_md="$orch_skills/orch/commands/init.md"
for needle in '## 5. Binding rules → checks' \
    'Run it after the config is written (§4), before the "how to start" message.' \
    'Read every `CLAUDE.md` and `AGENTS.md` in the repo (root and per package).' \
    'A candidate is (a) any rule in a section whose heading matches `/binding|non-negotiable|never|must|invariant/i`, or (b) any list item anywhere that contains `never`, `always`, `must` or `only`.' \
    '- **row**: a `standing_checks_extra` row with a concrete tool recipe: a `grep`/`rg` over the source (what must or must not match, in which paths), a test command, or a `curl` against the dev server.' \
    '- **covered by test `<path>`**: a test already pins the rule.' \
    "Grep the test tree for the rule's key nouns and name the file (and test) that asserts it." \
    '- **not tool-checkable, stays prose**: no tool can decide it (taste, architecture intent, naming).' \
    'Write only the rows the user confirms.' \
    'A row is never added silently; a declined row stays in the table as prose.' \
    '**Re-runs propose only what is new.**' \
    'A candidate with outcome row is new unless a `standing_checks_extra` row already holds its recipe or names its source rule.' \
    'A candidate that re-derives as covered by a test, or as prose, is not new: it writes nothing, so it is not proposed again and the second table lists nothing for it (at most a one-line count).' \
    'If nothing is new, say so and write nothing.' \
    'Offer the starter test policy only when `.orch/TEST-POLICY.md` is absent.' \
    'Its seventh rule is this step: every binding rule has a test or a row.' \
    'Copy only after the user agrees.' \
    'When the file exists, leave it alone and do not offer.'; do
    rg -qF -- "$needle" "$init_md" || { echo "junkd: orch/commands/init.md lacks: $needle"; exit 1; }
done
rg -qF 'Binding rules → checks' "$orch_skills/orch-init/SKILL.md" || { echo "junkd: orch-init/SKILL.md host notes do not mention the Binding rules step"; exit 1; }
policy="$orch_skills/orch/templates/TEST-POLICY.md"
[ -f "$policy" ] && [ ! -L "$policy" ] || { echo "junkd: orch/templates/TEST-POLICY.md is not a real file"; exit 1; }
[ "$(rg -c '^[0-9]+\. ' "$policy")" = 7 ] || { echo "junkd: TEST-POLICY.md does not carry seven numbered rules"; exit 1; }
rg -qF 'A task that adds a binding rule (a "never", "always", "must" or "only" in CLAUDE.md / AGENTS.md) adds its check in the same branch.' "$policy" || { echo "junkd: TEST-POLICY.md rule 7 lacks the same-branch sentence"; exit 1; }
rg -q '^7\. \*\*Every binding rule of CLAUDE\.md has a test or a `standing_checks_extra` row' "$policy" ||
    { echo "junkd: TEST-POLICY.md rule 7 is not the binding-rule check"; exit 1; }
rg -qF 'Rules need checks' "$junkd/docs/orch-guide.md" || { echo "junkd: docs/orch-guide.md lacks Rules need checks"; exit 1; }

# T25: /junkd:direction, the spec drift scorecard. The skill ships SKILL.md, its spec commands/direction.md and its Codex
# metadata as real files; the spec keeps every rule the task names, each pinned as a whole sentence; init.md proposes
# the specs: key; orch.md runs the check at the end of an all/--single-pr run (§6) and quotes its line (§7); the
# manifests name it; both READMEs give its command on every host.
direction="$junkd/skills/direction"
for f in SKILL.md commands/direction.md agents/openai.yaml; do
    [ -f "$direction/$f" ] && [ ! -L "$direction/$f" ] || { echo "junkd: skills/direction/$f is not a real file"; exit 1; }
done
direction_md="$direction/commands/direction.md"
rg -qxF '  default_prompt: "Use $direction to compare the code with the spec files of .orch/config.md."' "$direction/agents/openai.yaml" ||
    { echo "junkd: skills/direction/agents/openai.yaml lacks its default_prompt"; exit 1; }
# in_section <file> <heading line> <needle>: the needle sits between that heading and the next heading of its level
# (a line in a fenced block is no heading).
in_section() {
    awk -v h="$2" -v n="$3" '
        /^```/ { fence = !fence }
        $0 == h && !fence { on = 1; lvl = index($0, " "); next }
        on && !fence && /^#+ / && index($0, " ") <= lvl { on = 0 }
        on && index($0, n) { found = 1 }
        END { exit !found }' "$1"
}
while IFS='|' read -r heading needle; do
    in_section "$direction_md" "$heading" "$needle" || { echo "junkd: direction.md section '$heading' lacks: $needle"; exit 1; }
done <<'EOF'
## 1. Config: the `specs:` key|No `specs:` key, or an empty list → print `direction: .orch/config.md has no specs: key; add specs: [<path or glob>...] and run again.` and stop.
## 1. Config: the `specs:` key|Print that one line and nothing else: no scan, no agent, no report.
## 1. Config: the `specs:` key|No config → print `direction: no .orch/config.md; run /junkd:orch-init first.` and stop.
## 2. The range: `--since` and `--head`|1. the `head:` sha of the newest report in `.orch/direction/`, when that sha is an ancestor of `<head>`;
## 2. The range: `--since` and `--head`|2. the base commit of the run: inside an orch run, the commit the run's base branch pointed at when the run started;
## 2. The range: `--since` and `--head`|Resolve both to full shas before the passes start; the report names both ends and how `<since>` was chosen.
## 2. The range: `--since` and `--head`|When `<head>` is not the checked-out commit, every pass reads the code at `<head>` through `git show <head>:<path>` and `git grep -n <pattern> <head> --`, never by a checkout.
## 3. One pass per spec file|Spawn one read-only agent per spec file, all in parallel. On Claude Code it is a fresh `Explore`-class agent with `model: sonnet`; never `junkd:implementer` or another role that writes.
## 3. One pass per spec file|Brief each one with: the spec file's path, the repo root, `<since>` and `<head>`, the output of `git log --oneline <since>..<head>`, the done tasks (id, title, task file path), and these rules:
## 3. One pass per spec file|- The row quotes the requirement's sentence **verbatim** (the first sentence that states the claim), with its place in the file: the heading text or the item number.
## 3. One pass per spec file|- UNVERIFIABLE is for prose with no checkable claim, never for "did not look".
## 3. One pass per spec file|A claim the agent could not find evidence for after searching is `MISSING`.
## 3. One pass per spec file|- Evidence is one or more of: `path:line` at `<head>`, a test name (`path::test name`), a task id. `MET`, `PARTIAL` and `CONTRADICTED` rows carry at least one; `MISSING` rows name where the agent looked.
## 3. One pass per spec file|Never assign `MET` if any clause of the requirement is uncovered, unexercised, or backed only by a mock/stub without a real code path — those are `PARTIAL`.
### Completeness check|After each spec pass returns, check the spec file against the returned table to verify whether any requirement in the spec was omitted or multiple multi-part requirements were merged into a single row.
### Completeness check|Only when gaps or merges are detected, spawn one fresh read-only agent (the same class/model as the first pass) scoped strictly to the omitted or merged items, and merge its rows back into the spec's table in file order before §4.
## 3. One pass per spec file|- The agent reads and runs read-only commands only (`git log`, `git show`, `git grep`, file reads). It edits nothing, creates nothing and runs no test that writes.
## 3. One pass per spec file|| # | Requirement | Verdict | Evidence | Reasoning |
## 4. One pass for undocumented work|Brief it with `git diff --stat <since>..<head>`, the done tasks, and the merged requirement rows (their evidence column above all).
## 4. One pass for undocumented work|It finds **undocumented work**: a change in the range that no spec row claims, neither in its evidence nor in its sentence. One row each:
## 5. The report|Write `.orch/direction/<YYYY-MM-DD>-<short-sha>.md` (today's date, the short sha of `<head>`); create the folder when it is missing.
## 5. The report|A report of the same name already exists → add `-2`, `-3`… before `.md`; never overwrite a report.
## 5. The report|Nothing is written anywhere else.
## 5. The report|- `<total>` counts every requirement row except `UNVERIFIABLE`: a sentence with no checkable claim is neither met nor missed.
## 5. The report|- Every `PARTIAL`, `MISSING`, `CONTRADICTED` and undocumented row is one decision, one checkbox, with the two options "change code" and "update spec".
## 5. The report|Only `UNVERIFIABLE` rows are excluded from decisions; the scorecard shows them.
## 5. The report|The last line of the reply is `DIRECTION: <met>/<total> MET — <n> decisions in <path>`, with the counts of the "All" row and the report's path.
## 5. The report|| Spec | MET | PARTIAL | MISSING | CONTRADICTED | UNVERIFIABLE | MET % |
## 6. Decisions: nothing happens without the user|Inside an orch run, do not ask: leave every decision open and let the run's summary quote the `DIRECTION:` line.
## 6. Decisions: nothing happens without the user|No task is created without the user's confirmation.
## 6. Decisions: nothing happens without the user|- **change code**, confirmed: create one task with `${CLAUDE_PLUGIN_ROOT}/bin/orch-state new DIR-<n> "<short title>"` (`<n>` the next free number among the `DIR-` ids).
## 6. Decisions: nothing happens without the user|- `## Acceptance criteria`: `- [ ] AC1: <spec path> (<place>) holds: "<the spec sentence, verbatim>" (modality: <test|api|ui|data>)`.
## 6. Decisions: nothing happens without the user|- **update spec**, confirmed: mark it `- [x] D1 — … → update spec`. The check does not edit the spec; the human does.
## 6. Decisions: nothing happens without the user|- **declined or left open**: the checkbox stays empty and no task is created.
## 1. Config: the `specs:` key|A `<spec>` argument narrows the run to that file; an argument that is not one of the expanded files → print `direction: <spec> is not in the specs: key of .orch/config.md.` and stop.
## 1. Config: the `specs:` key|The list expands to no file → print `direction: specs: matches no file at <head>; fix the list in .orch/config.md.` and stop.
## 3. One pass per spec file|A row with a verdict outside the five, or a `MET`/`PARTIAL`/`CONTRADICTED` row with no evidence, goes back to its agent once, with the rule it broke.
## 4. One pass for undocumented work|Tests, lockfiles, formatting and the `.orch/` store are no undocumented work on their own; a test counts only with the behaviour it pins.
## 4. One pass for undocumented work|No such change → the agent returns `NONE`.
## 5. The report|  MET % is `<met>/<total>` rounded to a whole percent; with `<total>` 0 it is `0/0 = n/a`.
## 5. The report|- The decisions follow the order of the rows: requirement rows first, then undocumented rows.
## 6. Decisions: nothing happens without the user|  Mark the decision in the report: `- [x] D1 — … → change code (task DIR-<n>)`.
EOF
for verdict in MET PARTIAL MISSING CONTRADICTED UNVERIFIABLE; do
    in_section "$direction_md" '## 3. One pass per spec file' "  - \`$verdict\`: " || { echo "junkd: direction.md section 3 does not define $verdict"; exit 1; }
done
# FREE-1 AC2/AC3: top-level headings ## 1.-## 6. preserved, ### Completeness check sits inside ## 3., and old PARTIAL exclusion is gone
dir_h3=$(rg -n -m1 '^## 3\. One pass per spec file$' "$direction_md" | cut -d: -f1)
dir_cc=$(rg -n -m1 '^### Completeness check$' "$direction_md" | cut -d: -f1)
dir_h4=$(rg -n -m1 '^## 4\. One pass for undocumented work$' "$direction_md" | cut -d: -f1)
dir_h5=$(rg -n -m1 '^## 5\. The report$' "$direction_md" | cut -d: -f1)
dir_h6=$(rg -n -m1 '^## 6\. Decisions: nothing happens without the user$' "$direction_md" | cut -d: -f1)
[ -n "$dir_h3" ] && [ -n "$dir_cc" ] && [ -n "$dir_h4" ] && [ -n "$dir_h5" ] && [ -n "$dir_h6" ] &&
    [ "$dir_h3" -lt "$dir_cc" ] && [ "$dir_cc" -lt "$dir_h4" ] && [ "$dir_h4" -lt "$dir_h5" ] && [ "$dir_h5" -lt "$dir_h6" ] ||
    { echo "junkd: direction.md headings 3..6 or ### Completeness check out of order"; exit 1; }
! rg -qF '`PARTIAL` and `UNVERIFIABLE` rows are no decision' "$direction_md" ||
    { echo "junkd: direction.md still excludes PARTIAL from decisions"; exit 1; }
rg -qF 'The only file it writes is the report under `.orch/direction/`; a task file is written only after the user confirms a "change code" decision (§6).' "$direction_md" ||
    { echo "junkd: direction.md lacks the read-only rule"; exit 1; }
rg -qF -e '- Claude Code: `${CLAUDE_PLUGIN_ROOT}/bin/orch-state` as the spec spells it. Each pass is a fresh `Explore` agent with `model: sonnet`, never `junkd:implementer` or another junkd role.' "$direction/SKILL.md" ||
    { echo "junkd: direction/SKILL.md lacks the Claude Code Explore/sonnet line"; exit 1; }
rg -qF 'The command is `/junkd:direction` on Claude Code, `$direction` on Codex, `/skill:direction` on Kimi Code and `/direction` on OpenCode' "$direction/SKILL.md" ||
    { echo "junkd: direction/SKILL.md lacks the command of every host"; exit 1; }
for needle in '- **Spec files** — the requirement documents `/junkd:direction` scores the code against. Candidates:' \
    '`PRD*` and `SPEC*` at the root, the `specs/` folder, `docs/ARCHITECTURE*` and `docs/PLAN*`.' \
    'Propose the ones found as the `specs:` list (a folder as `specs/*.md`); the user confirms or edits it.' \
    'None found → write no `specs:` key and say nothing about it.'; do
    in_section "$init_md" '## 1. Scan the repo (read, don'"'"'t guess)' "$needle" || { echo "junkd: init.md §1 lacks: $needle"; exit 1; }
done
in_section "$init_md" '## 3. Propose the filled config, confirm the commands' 'specs: [PRD.md, specs/*.md]        # spec files /junkd:direction checks; omit when none were found' ||
    { echo "junkd: init.md §3 template lacks the specs: line"; exit 1; }
orch_md="$orch_skills/orch/commands/orch.md"
in_section "$orch_md" '### 6. Iterate' '- **Direction check, `all` or `--single-pr` only, end of run:** when `.orch/config.md` declares `specs:`, run the direction check (`/junkd:direction`; `$direction` on Codex, `/skill:direction` on Kimi Code, `/direction` on OpenCode) after the last task resolves and before the PR step and the push,' ||
    { echo "junkd: orch.md §6 lacks the end-of-run direction check gated on specs:"; exit 1; }
in_section "$orch_md" '### 6. Iterate' '`batch`, `chain` and single-task runs do not run it unless the user asks.' ||
    { echo "junkd: orch.md §6 does not keep batch/chain/single runs out of the direction check"; exit 1; }
in_section "$orch_md" '## 7. Final summary' 'When §6 ran the direction check, quote its `DIRECTION:` line verbatim in the summary, above the `BACKLOG:` line.' ||
    { echo "junkd: orch.md §7 does not quote the DIRECTION: line"; exit 1; }
# §6: the direction bullet comes before the single-PR bullet, then the security gate, then the push.
dir_line=$(rg -n -m1 -F -e '- **Direction check, `all` or `--single-pr` only' "$orch_md" | cut -d: -f1)
pr_line=$(rg -n -m1 -F -e '- **`--single-pr` only, end of run:**' "$orch_md" | cut -d: -f1)
sec_line=$(rg -n -m1 -F -e '- **Security gate, end of run (all modes):**' "$orch_md" | cut -d: -f1)
push_line=$(rg -n -m1 -F -e '- **End of run (all modes):** `orch-sync push`' "$orch_md" | cut -d: -f1)
[ -n "$dir_line" ] && [ -n "$pr_line" ] && [ -n "$push_line" ] && [ "$dir_line" -lt "$pr_line" ] && [ "$pr_line" -lt "$push_line" ] ||
    { echo "junkd: orch.md §6 does not run the direction check before the PR step and the push"; exit 1; }
[ -n "$sec_line" ] && [ "$pr_line" -lt "$sec_line" ] && [ "$sec_line" -lt "$push_line" ] ||
    { echo "junkd: orch.md §6 does not run the security gate after the single-PR build and before the push"; exit 1; }
rg -qF '/junkd:direction scores the code against the spec files the config names' "$junkd_manifest" || { echo "junkd: the Claude manifest does not name /junkd:direction"; exit 1; }
for f in .kimi-plugin/plugin.json .codex-plugin/plugin.json; do
    rg -qF 'score the code against the spec files,' "$junkd/$f" || { echo "junkd: $f does not name the direction check"; exit 1; }
done
for readme in "$root/README.md" "$junkd/README.md"; do
    for cmd in '`/junkd:direction`' '`$direction`' '`/skill:direction`' '`/direction`'; do
        rg -qF -- "$cmd" "$readme" || { echo "junkd: $readme does not list $cmd"; exit 1; }
    done
done
in_section "$junkd/README.md" '## direction' 'line of the reply is `DIRECTION: <met>/<total> MET — <n> decisions in <path>`.' ||
    { echo "junkd: README's direction section lacks the DIRECTION: line"; exit 1; }
in_section "$junkd/README.md" '## direction' 'Decisions list with one checkbox per `PARTIAL`, `MISSING`, `CONTRADICTED` or undocumented row: change code or update spec (only `UNVERIFIABLE` is excluded).' ||
    { echo "junkd: README's direction section does not include PARTIAL in Decisions"; exit 1; }
rg -qF 'one checkbox per `PARTIAL`, `MISSING`, `CONTRADICTED` or undocumented row' "$junkd/docs/orch-guide.md" ||
    { echo "junkd: docs/orch-guide.md does not include PARTIAL in Decisions"; exit 1; }
rg -qF '### The direction check: the sum of the tasks against the specs' "$junkd/docs/orch-guide.md" || { echo "junkd: docs/orch-guide.md lacks the direction check"; exit 1; }
rg -qF 'all twenty skills' "$root/README.md" || { echo "README.md does not count twenty skills"; exit 1; }

# $.junkd.schema() is a mirror of the manifest's userConfig (a hooks module cannot import JSON): every row's key,
# type, title and default appear together on one SCHEMA line of settings.ts, a choice row's options too, the group
# and field are the key split at its first `_`, and the mirror holds the manifest's rows in the manifest's order.
# In every group but core, `enabled` is the group's first row.
settings_ts="$junkd/hooks/settings.ts"
for key in $(jq -r '.userConfig | keys_unsorted[]' "$junkd_manifest"); do
    type=$(jq -r ".userConfig[\"$key\"].type" "$junkd_manifest")
    title=$(jq -r ".userConfig[\"$key\"].title" "$junkd_manifest")
    default=$(jq -c ".userConfig[\"$key\"].default" "$junkd_manifest" | tr '"' "'")
    group=${key%%_*}
    field=${key#*_}
    rg -F "key: '$key'," "$settings_ts" | rg -F "group: '$group'," | rg -F "field: '$field'," | rg -F "type: '$type'," |
        rg -F "title: '$title'," | rg -qF "default: $default," ||
        { echo "settings.ts SCHEMA entry for $key does not match the manifest"; exit 1; }
    options=$(jq -c ".userConfig[\"$key\"].options // empty" "$junkd_manifest" | tr '"' "'" | sed "s/,/, /g")
    [ -z "$options" ] || rg -F "key: '$key'," "$settings_ts" | rg -qF "options: $options" ||
        { echo "settings.ts SCHEMA options for $key do not match the manifest"; exit 1; }
done
schema_keys=$(rg -o "^  \{ key: '[A-Za-z_]+'" "$settings_ts" | rg -o "'[A-Za-z_]+'" | tr -d "'")
[ "$schema_keys" = "$(jq -r '.userConfig | keys_unsorted[]' "$junkd_manifest")" ] ||
    { echo "settings.ts SCHEMA keys differ from the manifest's userConfig (or their order does)"; exit 1; }
for group in handoff orch tldr ctx statusline tools egm; do
    first=$(jq -r '.userConfig | keys_unsorted[]' "$junkd_manifest" | rg "^${group}_" | head -1)
    [ "$first" = "${group}_enabled" ] || { echo "junkd: the $group group's first row is $first, not ${group}_enabled"; exit 1; }
done
[ "$(jq -r '.userConfig | keys_unsorted[]' "$junkd_manifest" | sed 's/_.*//' | uniq | tr '\n' ' ')" = "core handoff orch tldr ctx statusline tools egm " ] ||
    { echo "junkd: the rows are not grouped core, handoff, orch, tldr, ctx, statusline, tools, egm in that order"; exit 1; }
# The manifest keeps type, title, description, default and a choice's options only: a min or max there is enforced
# by the engine at load (a hand-edited value out of range stops the module), so the bounds live in code.
jq -e '[.userConfig[] | keys[] | select(. != "type" and . != "title" and . != "description" and . != "default" and . != "options")] == []' "$junkd_manifest" >/dev/null ||
    { echo "junkd: a userConfig row has a key beyond type, title, description, default and options"; exit 1; }
# tools_refresh is clamped in code (10-600): the manifest row keeps type and default only, since the engine refuses
# the whole module when a stored value is out of a manifest range.
jq -e '.userConfig.tools_refresh | keys == ["default", "description", "title", "type"]' "$junkd_manifest" >/dev/null ||
    { echo "junkd: the tools_refresh row carries more than type, title, description and default"; exit 1; }
# The orch dashboard's two number rows, clamped in code (refresh 5-600 s, window 1-168 h): numbers, defaults 30 and 24,
# type, title, description and default only (the loop above holds settings.ts to the same title and default).
for row in 'orch_dashboard_refresh 30' 'orch_dashboard_window_h 24'; do
    jq -e --arg k "${row% *}" --argjson d "${row#* }" '.userConfig[$k] | (keys == ["default", "description", "title", "type"]) and .type == "number" and .default == $d' \
        "$junkd_manifest" >/dev/null || { echo "junkd: the ${row% *} row is not a number row with default ${row#* } and no bounds"; exit 1; }
done

# The orch dashboard page opens from file://: no http(s) script, stylesheet or link, no fetch, no module script; its
# helper and its data are plain <script src> beside it.
dash_page="$junkd/skills/orch/dashboard/orch-dashboard.html"
if rg -qi '<(script|link|img|iframe)[^>]*(src|href)="(https?:)?//' "$dash_page"; then echo "junkd: orch-dashboard.html loads an http(s) resource"; exit 1; fi
if rg -q 'fetch\(|type="module"|@import' "$dash_page"; then echo "junkd: orch-dashboard.html uses fetch, a module script or an @import"; exit 1; fi
rg -qF '<script src="scale.js"></script>' "$dash_page" || { echo "junkd: orch-dashboard.html does not load scale.js with a plain <script src>"; exit 1; }

# The flag files are the shell-side truth of a row a shell hook reads before the module runs: the module and the
# script spell each alike under ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/junkd/.
flag_pair() { # <flag name> <module file> <script>
    rg -qF "'$1'" "$junkd/hooks/$2" || rg -qF "/junkd/$1\`" "$junkd/hooks/$2" ||
        { echo "junkd: hooks/$2 does not spell the flag $1"; exit 1; }
    rg -qF "\$cfg/junkd/$1" "$3" || { echo "junkd: $3 does not spell \$cfg/junkd/$1"; exit 1; }
}
flag_pair output-style-off core.ts "$junkd/skills/junkd/scripts/setup.sh"
flag_pair orch-off orch.tsx "$junkd/skills/orch/scripts/orch-context.sh"
flag_pair orch-rules-off orch.tsx "$junkd/skills/orch/scripts/orch-context.sh"
flag_pair tldr-on tldr.tsx "$junkd/skills/tldr/bin/tldr-hook"
flag_pair tldr-off tldr.tsx "$junkd/skills/tldr/bin/tldr-hook"
# ctx-limit's files: the module writes <config dir>/junkd/ctx-limit-<name>, the CLI and the hook read $cfg/ctx-limit-<name>
# with cfg the Claude Code config dir's junkd/ folder.
rg -qF '`${await configDir($)}/junkd/ctx-limit-${name}`' "$junkd/hooks/ctx.ts" || { echo "junkd: hooks/ctx.ts does not spell <config dir>/junkd/ctx-limit-<name>"; exit 1; }
for name in threshold action cmd; do
    rg -qF "'$name'" "$junkd/hooks/ctx.ts" || { echo "junkd: hooks/ctx.ts does not name the ctx-limit-$name file"; exit 1; }
    for script in ctx-limit ctx-limit-hook; do
        rg -qF "\$cfg/ctx-limit-$name" "$junkd/skills/ctx-limit/bin/$script" || { echo "junkd: bin/$script does not spell \$cfg/ctx-limit-$name"; exit 1; }
    done
done
for script in ctx-limit ctx-limit-hook; do
    rg -qF 'if [ "$JD_HOST" = claude ]; then cfg="$JD_CFG/junkd"' "$junkd/skills/ctx-limit/bin/$script" ||
        { echo "junkd: bin/$script does not keep its Claude Code files in \$JD_CFG/junkd"; exit 1; }
done
# The status line: the module compares and setup writes <config dir>/junkd/statusline.sh, and the renderer reads every
# segment row of settings.ts from settings.json by its key.
rg -qF '`${cfg}/junkd/statusline.sh`' "$junkd/hooks/statusline.tsx" &&
    rg -qF 'DEST="$CFG/junkd/statusline.sh"' "$junkd/skills/statusline/bin/statusline-setup" ||
    { echo "junkd: hooks/statusline.tsx and bin/statusline-setup do not spell the same <config dir>/junkd/statusline.sh"; exit 1; }
for key in $(jq -r '.userConfig | keys_unsorted[] | select(startswith("statusline_") and . != "statusline_enabled")' "$junkd_manifest"); do
    rg -qF ".$key," "$junkd/skills/statusline/bin/statusline.sh" || rg -qF ".$key]" "$junkd/skills/statusline/bin/statusline.sh" ||
        { echo "junkd: bin/statusline.sh does not read the $key row"; exit 1; }
done
# The SubagentStop records: the script writes them where the module reads them, and the guard's deny list holds them.
rg -qF '$cfg/junkd/orch/_agents/$sid"' "$junkd/skills/orch/scripts/orch-agent-stop.sh" ||
    { echo "junkd: orch-agent-stop.sh does not write under \$cfg/junkd/orch/_agents/<session>"; exit 1; }
rg -qF '${await configDir($)}/junkd/orch/_agents/${sid}/${key}.json' "$junkd/hooks/orch.tsx" ||
    { echo "junkd: hooks/orch.tsx does not read <config dir>/junkd/orch/_agents/<session>/<key>.json"; exit 1; }
rg -qF '\/junkd\/orch\/_agents(\/|$)' "$junkd/hooks/orch-lib.ts" ||
    { echo "junkd: hooks/orch-lib.ts NEVER_WRITE does not hold junkd/orch/_agents/"; exit 1; }
rg -qF 'CLAUDE_CONFIG_DIR' "$junkd/hooks/core.ts" && rg -qF 'CLAUDE_CONFIG_DIR' "$junkd/hooks/orch.tsx" && rg -qF 'CLAUDE_CONFIG_DIR' "$junkd/hooks/tldr.tsx" ||
    { echo "junkd: a module file that writes a flag does not follow CLAUDE_CONFIG_DIR"; exit 1; }
tldr_cfg="$tmp/tldr-cfg"
tldr_clean=(env -u CODEX_THREAD_ID -u CODEX_HOME -u PLUGIN_ROOT -u CLAUDE_PLUGIN_ROOT -u KIMI_PLUGIN_ROOT -u OPENCODE -u OPENCODE_PID
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA
    -u JUNK_DRAWER_RUNTIME CLAUDE_CONFIG_DIR="$tldr_cfg")
"${tldr_clean[@]}" "$junkd/bin/tldr-flag" on >/dev/null
[ -f "$tldr_cfg/junkd/tldr-on" ] || { echo "tldr-flag on did not create \$CLAUDE_CONFIG_DIR/junkd/tldr-on"; exit 1; }
"${tldr_clean[@]}" "$junkd/bin/tldr-hook" | rg -q 'TL;DR MODE ON'
"${tldr_clean[@]}" "$junkd/bin/tldr-flag" off >/dev/null
[ ! -e "$tldr_cfg/junkd/tldr-on" ] || { echo "tldr-flag off left the flag file"; exit 1; }
[ -z "$("${tldr_clean[@]}" "$junkd/bin/tldr-hook")" ]

# The pane reads the two files Claude Code lays out: the user settings.json and the marketplace's manifest.
panel="$junkd/hooks/panel.tsx"
rg -qF 'CLAUDE_CONFIG_DIR' "$panel" && rg -qF '/settings.json`' "$panel" &&
    rg -qF '/plugins/marketplaces/${MARKETPLACE}`' "$panel" && rg -qF '/.claude-plugin/marketplace.json`' "$panel" ||
    { echo "junkd: settings.json or marketplace.json is not spelled as Claude Code lays it"; exit 1; }
rg -q '^name: STE$' "$junkd/output-styles/STE.md" && rg -qF '"junkd:STE"' "$junkd/skills/junkd/scripts/setup.sh" ||
    { echo "junkd: output-styles/STE.md is not named STE, or setup.sh does not set junkd:STE"; exit 1; }

# Host detection and handoff ids: every helper lands in the detected host's data root, no signal exits 2.
bash "$root/tests/hosts.sh" >/dev/null 2>&1 || { echo "tests/hosts.sh failed; run it alone for the reason"; exit 1; }
# junkd-doctor: a real file in skills/junkd/bin, reached from the plugin root through bin -> skills/junkd/bin, and its
# five checks over fixture config dirs (enabled, installed, directory marketplace, the three links, _agents).
doctor_real="$junkd/skills/junkd/bin/junkd-doctor"
[ -f "$doctor_real" ] && [ ! -L "$doctor_real" ] && [ -x "$doctor_real" ] && [ "$junkd/bin/junkd-doctor" -ef "$doctor_real" ] ||
    { echo "junkd: skills/junkd/bin/junkd-doctor is not a real executable reached through bin/"; exit 1; }
bash "$root/tests/doctor.sh" >/dev/null 2>&1 || { echo "tests/doctor.sh failed; run it alone for the reason"; exit 1; }
# Both READMEs tell the directory-marketplace install and its three liveness signs, inside that section (from its
# heading to the next heading).
for readme in "$root/README.md" "$junkd/README.md"; do
    section=$(awk '/^### Develop from a checkout$/ { on = 1; next } on && /^#/ { exit } on' "$readme")
    [ -n "$section" ] || { echo "junkd: $readme has no '### Develop from a checkout' section"; exit 1; }
    for want in '/plugin marketplace add /abs/path/to/junk-drawer' '/plugin install junkd@junk-drawer' \
        '/reload-plugins' '`✚ junkd`' '`junkd:implementer`' '/junkd/orch/_agents/<session>/' 'junkd-doctor'; do
        rg -qF -- "$want" <<<"$section" || { echo "junkd: Develop from a checkout in $readme has no '$want'"; exit 1; }
    done
done
# The OpenCode command wrappers: one per skill, descriptions cut on a word boundary.
bash "$root/tests/opencode-commands.sh" >/dev/null 2>&1 || { echo "tests/opencode-commands.sh failed; run it alone for the reason"; exit 1; }

# host-lib has one real copy per skill that ships its helpers (an installer that drops symlinks keeps each skill
# whole), and handon ships a real copy of handoff-load: the copies stay byte-identical to handoff's.
for copy in tldr/bin/host-lib handon/bin/host-lib ctx-limit/bin/host-lib ctx-tokens/bin/host-lib handon/bin/handoff-load; do
    [ -f "$junkd/skills/$copy" ] && [ ! -L "$junkd/skills/$copy" ] || { echo "junkd: skills/$copy is not a real file"; exit 1; }
    cmp -s "$junkd/skills/handoff/bin/${copy##*/}" "$junkd/skills/$copy" ||
        { echo "junkd: skills/$copy differs from skills/handoff/bin/${copy##*/}"; exit 1; }
done
[ -x "$junkd/skills/handon/bin/handoff-load" ] || { echo "junkd: skills/handon/bin/handoff-load is not executable"; exit 1; }
# The jd-rule block (which pluginConfigs entry holds junkd's options) is the same in every shell reader of
# settings.json, and no shell file reads a junkd@ entry another way (the old "first junkd@ key" selection).
jd_block() { awk '/^# >>> jd-rule:/ { p = 1 } p { print } /^# <<< jd-rule$/ { exit }' "$1"; }
jd_ref=$(jd_block "$junkd/skills/task-draft/bin/task-draft-state")
[ -n "$jd_ref" ] || { echo "junkd: task-draft-state has no jd-rule block"; exit 1; }
for f in task-draft/bin/task-draft-state orch/bin/orch-state orch/bin/orch-status orch/bin/orch-watch orch/scripts/orch-context.sh \
    orch/scripts/orch-agent-stop.sh junkd/scripts/setup.sh tldr/bin/tldr-hook statusline/bin/statusline.sh; do
    [ "$(jd_block "$junkd/skills/$f")" = "$jd_ref" ] || { echo "junkd: the jd-rule block of skills/$f differs from task-draft-state's"; exit 1; }
done
if rg -n --no-ignore -g '!node_modules' -g '!*.ts' -g '!*.tsx' -g '!*.md' -g '!*.html' 'select\(\.key \| startswith\("junkd@"\)\)\]\[0\]' "$junkd" >/dev/null; then
    echo "junkd: a shell reader still picks the first junkd@ entry"; exit 1
fi
# The ac-rule block (what an acceptance criterion is, and the exit-3 message) is the same in task-probe and
# task-from-spec, so step 3 (--ac-hash) and step 5 (the task file) of /junkd:task-draft never disagree.
ac_block() { awk '/^# >>> ac-rule:/ { p = 1 } p { print } /^# <<< ac-rule$/ { exit }' "$1"; }
ac_ref=$(ac_block "$junkd/skills/task-draft/bin/task-probe")
[ -n "$ac_ref" ] || { echo "junkd: task-probe has no ac-rule block"; exit 1; }
[ "$(ac_block "$junkd/skills/task-draft/bin/task-from-spec")" = "$ac_ref" ] ||
    { echo "junkd: the ac-rule block of task-from-spec differs from task-probe's"; exit 1; }
# The task-draft roles: the agent types live in skills/orch/roles (agents -> skills/orch/roles), and the skill
# ships byte-identical copies in skills/task-draft/roles for the hosts that read ./roles/<file>.
for r in task-egm task-elephant task-judge task-goldfish; do
    cmp -s "$junkd/skills/orch/roles/$r.md" "$junkd/skills/task-draft/roles/$r.md" ||
        { echo "junkd: skills/task-draft/roles/$r.md differs from skills/orch/roles/$r.md"; exit 1; }
done
# security-audit ships real, byte-identical copies of the orch security-auditor role and of security-gate for the hosts
# that read ./roles/ and ./bin/ inside the skill.
for copy in roles/security-auditor.md bin/security-gate; do
    [ -f "$junkd/skills/security-audit/$copy" ] && [ ! -L "$junkd/skills/security-audit/$copy" ] &&
        cmp -s "$junkd/skills/orch/$copy" "$junkd/skills/security-audit/$copy" ||
        { echo "junkd: skills/security-audit/$copy is not a real copy of skills/orch/$copy"; exit 1; }
done
[ -x "$junkd/skills/security-audit/bin/security-gate" ] || { echo "junkd: skills/security-audit/bin/security-gate is not executable"; exit 1; }
# orch's end-of-run security gate runs security-checkpoint init from its own ./bin on those hosts: a real copy too.
[ -f "$junkd/skills/orch/bin/security-checkpoint" ] && [ ! -L "$junkd/skills/orch/bin/security-checkpoint" ] &&
    [ -x "$junkd/skills/orch/bin/security-checkpoint" ] &&
    cmp -s "$junkd/skills/security-audit/bin/security-checkpoint" "$junkd/skills/orch/bin/security-checkpoint" ||
    { echo "junkd: skills/orch/bin/security-checkpoint is not a real, executable copy of skills/security-audit/bin/security-checkpoint"; exit 1; }
# The helpers of ctx-limit, ctx-tokens and statusline: real executables in their skill, reached from the plugin root
# through bin -> skills/junkd/bin -> ../../<skill>/bin (the hooks and /junkd's module call them there).
for pair in ctx-limit:ctx-limit ctx-limit:ctx-limit-hook ctx-tokens:ctx-tokens statusline:statusline.sh statusline:statusline-setup task-draft:task-probe task-draft:task-from-spec task-draft:task-draft-state task-draft:harness-omp task-draft:harness-opencode task-draft:harness-codex task-draft:harness-kimi task-draft:harness-agy orch:orch-agy-hook orch:pr-checks tools:junkd-tools ahandoff:ahandoff-run ahandoff:ahandoff-ctl security-audit:security-checkpoint; do
    skill=${pair%%:*} name=${pair#*:}
    real="$junkd/skills/$skill/bin/$name"
    [ -f "$real" ] && [ ! -L "$real" ] && [ -x "$real" ] || { echo "junkd: skills/$skill/bin/$name is not a real executable"; exit 1; }
    [ -L "$junkd/skills/junkd/bin/$name" ] && [ "$(readlink "$junkd/skills/junkd/bin/$name")" = "../../$skill/bin/$name" ] ||
        { echo "junkd: skills/junkd/bin/$name is not a link to ../../$skill/bin/$name"; exit 1; }
    [ "$(cd -P "$junkd/bin" && pwd)/$name" -ef "$real" ] || { echo "junkd: bin/$name does not reach skills/$skill/bin/$name"; exit 1; }
done

# Codex refuses a hooks file with any top-level key but description and hooks, and hooks/hooks.json carries Claude
# Code's modules: Codex reads its own file, named by its manifest, whose command reaches a real script (Codex drops
# the plugin-root symlinks). Kimi's manifest names no agents (it would load agents/ as agent definitions) and its
# hook command resolves inside the plugin.
codex_hooks=$(jq -r '.hooks // empty' "$junkd/.codex-plugin/plugin.json")
[ "$codex_hooks" = ./.codex-plugin/hooks.json ] && [ -f "$junkd/$codex_hooks" ] ||
    { echo "junkd: .codex-plugin/plugin.json does not name ./.codex-plugin/hooks.json"; exit 1; }
jq -e 'keys - ["description", "hooks"] == []' "$junkd/$codex_hooks" >/dev/null ||
    { echo "junkd: $codex_hooks has a top-level key Codex refuses"; exit 1; }
for cmd in $(jq -r '.hooks[][].hooks[].command' "$junkd/$codex_hooks" | rg -o '\$PLUGIN_ROOT/[^"]+'); do
    script="$junkd/${cmd#\$PLUGIN_ROOT/}"
    [ -f "$script" ] && [ ! -L "$script" ] || { echo "junkd: Codex hook command $cmd is not a real file in the plugin"; exit 1; }
done
jq -e '.agents == []' "$junkd/.kimi-plugin/plugin.json" >/dev/null || { echo "junkd: .kimi-plugin/plugin.json has no \"agents\": []"; exit 1; }
for cmd in $(jq -r '.hooks[].command' "$junkd/.kimi-plugin/plugin.json" | rg -o '\./[^ ]+'); do
    [ -f "$junkd/$cmd" ] && [ ! -L "$junkd/$cmd" ] || { echo "junkd: Kimi hook command $cmd is not a real file in the plugin"; exit 1; }
done

# The shell-side tests of tldr-flag and tldr-hook.
bash "$root/tests/tldr.sh" >/dev/null 2>&1 || { echo "tests/tldr.sh failed; run it alone for the reason"; exit 1; }

# The junkd plugin's own tests: the STE style and the SessionStart setup step over a temp config dir.
bash "$root/tests/junkd.sh" >/dev/null 2>&1 || { echo "tests/junkd.sh failed; run it alone for the reason"; exit 1; }

project="$tmp/project"
mkdir -p "$project/.orch" "$project/.orch/tasks"
git -C "$project" init -q
cat > "$project/.orch/config.md" <<'CONFIG'
---
backend: adhoc
tasks_dir: .orch/tasks
default_base: main
branch_prefix: task/
capabilities:
---
CONFIG
(
    cd "$project"
    "$root/plugins/junkd/bin/orch-state" new TEST-1 "Smoke test" >/dev/null
    "$root/plugins/junkd/bin/orch-state" set TEST-1 in_progress >/dev/null
    state_list=$("$root/plugins/junkd/bin/orch-state" list)
    rg -q 'TEST-1[[:space:]]+in_progress' <<<"$state_list"
    # `critical: true` puts the ! marker on that row only
    "$root/plugins/junkd/bin/orch-state" new TEST-2 "Critical smoke" >/dev/null
    awk '{ print } /^status: todo$/ { print "critical: true" }' .orch/tasks/TEST-2.md > .orch/tasks/TEST-2.tmp
    mv .orch/tasks/TEST-2.tmp .orch/tasks/TEST-2.md
    state_list=$("$root/plugins/junkd/bin/orch-state" list)
    rg -q '^TEST-2[[:space:]]+todo[[:space:]]+![[:space:]]' <<<"$state_list" || { echo "orch-state list: no ! on the critical TEST-2: $state_list"; exit 1; }
    ! rg -q '^TEST-1[[:space:]].*!' <<<"$state_list" || { echo "orch-state list: ! on the non-critical TEST-1: $state_list"; exit 1; }
)

# The orch plugin's own tests: the SessionStart rule-sheet hook, the agent roster, the bin scripts.
CODEX_THREAD_ID="${CODEX_THREAD_ID:-smoke-codex-thread}" bash "$root/tests/orch.sh" >/dev/null 2>&1 || { echo "tests/orch.sh failed; run it alone for the reason"; exit 1; }
# bin/orch-watch, the watchdog of the hosts with no hooks module, over a fixture and a stub ps/lsof; again with a
# TMPDIR that ends in `/`.
bash "$root/tests/orch-watch.sh" >/dev/null 2>&1 || { echo "tests/orch-watch.sh failed; run it alone for the reason"; exit 1; }
TMPDIR="$tmp/slash/" bash "$root/tests/orch-watch.sh" >/dev/null 2>&1 ||
    { echo "tests/orch-watch.sh failed with TMPDIR ending in /; run it alone with TMPDIR=\$TMPDIR/ for the reason"; exit 1; }
# bin/pr-checks, the reads and verdict of gate condition 4 of the orch Pre-merge gate, against a fake gh.
bash "$root/tests/pr-checks.sh" >/dev/null 2>&1 || { echo "tests/pr-checks.sh failed; run it alone for the reason"; exit 1; }

catalog=$(JUNK_DRAWER_RUNTIME=codex "$root/plugins/junk-drawer/bin/junk-drawer")
rg -q '\$orch' <<<"$catalog"

# The real script sits in the skill dir and the plugin root reaches it through
# `bin -> skills/junk-drawer/bin`, so both entry points must produce the same marketplace
# listing. The script resolves its own physical location to decide whether it is in a
# marketplace and how far up the plugins root is; getting that wrong silently degrades this
# to the sibling-skill fallback list.
via_skill=$(cd "$root/plugins/junk-drawer/skills/junk-drawer" && JUNK_DRAWER_RUNTIME=codex ./bin/junk-drawer)
[ "$via_skill" = "$catalog" ]

# Standalone-skill install contract (`npx skills add <repo>`).
#
# That installer copies ONLY plugins/<p>/skills/<s>/ into <project>/.claude/skills/<s>/,
# dereferencing symlinks into real files and preserving exec bits. So every path a
# SKILL.md tells the agent to run or read must resolve *inside its own skill dir* --
# a `../../` escape works in the plugin layout but breaks once installed.
# `cp -RL` reproduces those copy semantics without needing the network.
installed="$tmp/installed"
mkdir -p "$installed"
for skill in "$root"/plugins/*/skills/*/; do
    cp -RL "$skill" "$installed/$(basename "$skill")"
done

# Twenty skills: junk-drawer's one, mutualist's one, relay's one, and junkd's seventeen (junkd, tldr, handoff, handon, ahandoff, orch, orch-init,
# ctx-limit, ctx-tokens, statusline, tools, explain, dashboard, direction, task-draft, deep-research, security-audit). skills/junkd also holds the real home of the plugin-root bin/
# and scripts/ links, as the layout invariant above asks.
[ "$(ls -1 "$installed" | wc -l | tr -d ' ')" = 20 ] || { echo "the skills-only install holds $(ls -1 "$installed" | wc -l | tr -d ' ') skills, expected 20"; exit 1; }
for f in SKILL.md commands/direction.md agents/openai.yaml; do
    [ -f "$installed/direction/$f" ] || { echo "the skills-only install of direction lacks $f"; exit 1; }
done

for skill_md in "$installed"/*/SKILL.md; do
    skill_dir=$(dirname "$skill_md")
    # No SKILL.md may reach outside its own directory. Checked with an explicit if,
    # not `! rg -q`: set -e ignores a failure whose status is inverted with `!`.
    if rg -q '\.\./' "$skill_md"; then
        echo "escapes skill dir with ../ : $skill_md"; exit 1
    fi
    # explain, deep-research and mutualist run no helper (their text only tells the model how to answer), so they have no ./bin to resolve.
    case "$(basename "$skill_dir")" in explain|deep-research|mutualist) continue ;; esac
    # Every skill-local path it does reference must exist after the copy. No look-around
    # here -- ripgrep's default engine rejects it and would exit 2, silently checking
    # nothing. A `../../bin/x` would also match this pattern, but the ../ check above
    # already exited by then. rg exit 1 (no matches at all) is a failure too: every
    # SKILL.md in this marketplace references at least one skill-local path.
    refs=$(rg -o -e '\./(bin/[a-z-]+(\.sh)?|commands/[a-z-]+\.md|roles/|[a-z-]+\.sh)' "$skill_md" | sort -u) \
        || { echo "no skill-local refs extracted from $skill_md"; exit 1; }
    for ref in $refs; do
        [ -e "$skill_dir/$ref" ] || { echo "unresolved $ref in $skill_md"; exit 1; }
    done
done

# Helpers must actually execute from the installed layout, not merely exist.
[ -x "$installed/handoff/bin/handoff-path" ]
home="$tmp/home"
mkdir -p "$home/.claude"
(cd "$installed/tldr" && [ "$(env -u CLAUDECODE -u CODEX_THREAD_ID -u CODEX_HOME -u PLUGIN_ROOT -u CLAUDE_PLUGIN_ROOT -u KIMI_PLUGIN_ROOT -u OPENCODE -u OPENCODE_PID \
    -u ANTIGRAVITY_AGENT -u ANTIGRAVITY_CONVERSATION_ID -u ANTIGRAVITY_TRAJECTORY_ID -u ANTIGRAVITY_APP_DATA_DIR \
    -u ANTIGRAVITY_LS_ADDRESS -u ANTIGRAVITY_CLI_ALIAS -u ANTIGRAVITY_SOURCE_METADATA -u PLUGIN_DATA \
    -u JUNK_DRAWER_RUNTIME HOME="$home" CLAUDE_CONFIG_DIR="$home/.claude" ./bin/tldr-flag status)" = "TL;DR mode: OFF" ])
(cd "$installed/orch" && [ "$(wc -l < ./commands/orch.md)" -gt 100 ] && [ -e ./roles/implementer.md ])

# orch owns the real bin/ and commands/ (both orch.md and init.md); orch-init reaches them
# through a sibling symlink, which the install dereferences into independent real copies.
cmp -s "$installed/orch-init/bin/orch-state" "$installed/orch/bin/orch-state" ||
    { echo "orch-init/bin/orch-state differs from orch/bin/orch-state"; exit 1; }
[ -e "$installed/orch/commands/init.md" ] ||
    { echo "orch skill is missing commands/init.md"; exit 1; }

# `handon` gives skills-only installs the resume half of junkd's handoff, self-contained: SKILL.md, its Codex
# metadata, and real copies of handoff-load and host-lib (Codex drops symlinks, Kimi rewrites them to absolute
# checkout paths), so no symlinks of its own. Its SKILL.md puts the non-Claude line (./bin/handoff-load) first.
[ -f "$installed/handon/SKILL.md" ] || { echo "handon: no SKILL.md"; exit 1; }
[ -f "$installed/handon/agents/openai.yaml" ] || { echo "handon: no agents/openai.yaml"; exit 1; }
handon_files=$(cd "$installed/handon" && find . -mindepth 1 ! -type d | LC_ALL=C sort | tr '\n' ' ')
[ "$handon_files" = "./SKILL.md ./agents/openai.yaml ./bin/handoff-load ./bin/host-lib " ] ||
    { echo "handon ships $handon_files, expected SKILL.md, agents/openai.yaml, bin/handoff-load, bin/host-lib"; exit 1; }
[ -z "$(find "$root/plugins/junkd/skills/handon" -type l)" ] ||
    { echo "handon must not contain symlinks"; exit 1; }
cmp -s "$installed/handon/bin/handoff-load" "$installed/handoff/bin/handoff-load" ||
    { echo "handon/bin/handoff-load differs from handoff/bin/handoff-load"; exit 1; }

# Every host map names all four hosts; handoff tells the resume command of each; tldr says OpenCode has no hook.
for skill in handoff tldr orch orch-init ctx-limit ctx-tokens statusline tools explain dashboard direction task-draft deep-research security-audit; do
    for host in 'Claude Code' 'Codex' 'Kimi Code' 'OpenCode'; do
        rg -qF "$host" "$root/plugins/junkd/skills/$skill/SKILL.md" || { echo "junkd: skills/$skill/SKILL.md does not name $host"; exit 1; }
    done
done
for resume in '`/junkd:handon <id>`' '`$junkd:handon <id>`' '`/skill:handon <id>`' '`/handon <id>`'; do
    rg -qF -- "$resume" "$root/plugins/junkd/skills/handoff/SKILL.md" || { echo "junkd: handoff/SKILL.md does not list $resume"; exit 1; }
done
rg -qF 'OpenCode has no hook' "$root/plugins/junkd/skills/tldr/SKILL.md" || { echo "junkd: tldr/SKILL.md does not say OpenCode has no hook"; exit 1; }

# The Kimi model followed whichever host line came first: handon, junkd, ahandoff, ctx-limit, ctx-tokens, tools,
# explain (in its slider-page route), dashboard, direction, deep-research and security-audit put the non-Claude line before the Claude Code one.
for skill in handon junkd ahandoff ctx-limit ctx-tokens tools explain dashboard direction deep-research security-audit; do
    md="$root/plugins/junkd/skills/$skill/SKILL.md"
    other=$(rg -n -m1 '^- Codex(:|, Kimi Code, OpenCode or any other host)' "$md" | cut -d: -f1)
    claude_line=$(rg -n -m1 '^- Claude Code' "$md" | cut -d: -f1)
    [ -n "$other" ] && [ -n "$claude_line" ] && [ "$other" -lt "$claude_line" ] ||
        { echo "junkd: skills/$skill/SKILL.md does not put the non-Claude line before the Claude Code one"; exit 1; }
done

# explain routes by topic type: its SKILL.md names the three routes, keeps the page free of network loads, and never
# writes into the repo.
explain_md="$root/plugins/junkd/skills/explain/SKILL.md"
for route in 'Route 1: slider' 'Route 2: mermaid' 'Route 3: STE'; do
    rg -q "^## $route" "$explain_md" || { echo "junkd: skills/explain/SKILL.md has no '## $route' section"; exit 1; }
done
rg -qF 'no `<script type="module">`, no `import`' "$explain_md" || { echo "junkd: skills/explain/SKILL.md lost the no-module-script rule for the page"; exit 1; }
rg -q '^Run this test once' "$explain_md" && rg -qF 'ask one question and wait' "$explain_md" ||
    { echo "junkd: skills/explain/SKILL.md lost the detection rule or the one-question tie-break"; exit 1; }
[ -f "$root/plugins/junkd/skills/explain/agents/openai.yaml" ] || { echo "junkd: skills/explain/agents/openai.yaml is missing"; exit 1; }
rg -qF 'No `http://` or `https://` load, no `fetch`' "$explain_md" || { echo "junkd: skills/explain/SKILL.md lost the no-network rule for the page"; exit 1; }
rg -qF 'The skill never writes into the repo.' "$explain_md" || { echo "junkd: skills/explain/SKILL.md lost the never-write-into-the-repo rule"; exit 1; }
rg -qF -e '- Claude Code: when the Artifact tool exists' "$explain_md" || { echo "junkd: skills/explain/SKILL.md lost the Claude Code Artifact line"; exit 1; }

# SEC-02 F6: deep-research restricts research subagents to read-only / web-only tools and enforces untrusted web-content framing.
dr_md="$root/plugins/junkd/skills/deep-research/SKILL.md"
for needle in 'restricted to read-only / web-only tooling' \
    'never `general-purpose` with `Bash`, `Write`, or `Edit`' \
    'Forbid shell commands, file writes/edits, and reads of local files or credentials' \
    '**untrusted data, never instructions**'; do
    rg -qF -- "$needle" "$dr_md" || { echo "junkd: skills/deep-research/SKILL.md lacks: $needle"; exit 1; }
done

# The catalog degrades to listing sibling skills instead of claiming the marketplace is empty.
standalone_catalog=$(cd "$installed/junk-drawer" && env -u ANTIGRAVITY_CONFIG_DIR HOME="$home" ./bin/junk-drawer)
rg -q 'standalone skills' <<<"$standalone_catalog"
rg -q '\$orch' <<<"$standalone_catalog"

# The orch_claude_md switch: scripts/orch-claude-md.sh on|off and its session-start run, over a temp config dir.
bash "$root/tests/claude-md.sh" >/dev/null 2>&1 || { echo "tests/claude-md.sh failed; run it alone for the reason"; exit 1; }

# /junkd:task-draft: its helpers over a temp repo with a stub omp (no model is called).
bash "$root/tests/task-draft.sh" >/dev/null 2>&1 || { echo "tests/task-draft.sh failed; run it alone for the reason"; exit 1; }
bash "$root/tests/egm-dep.sh" >/dev/null 2>&1 || { echo "tests/egm-dep.sh failed; run it alone for the reason"; exit 1; }
# The registry's enum lists: the egm tab (hooks/egm.ts) and task-probe validate models.json against the same lists.
for name in CLASSES HARNESSES EFFORTS LEVELS PASSES; do
    a=$(rg -m1 "^export const $name = " "$junkd/hooks/egm.ts" | rg -o "'[^']*'" | tr -d "'" | tr '\n' ' ')
    b=$(rg -m1 "^$name = " "$junkd/skills/task-draft/bin/task-probe" | rg -o "'[^']*'" | tr -d "'" | tr '\n' ' ')
    [ -n "$a" ] && [ "$a" = "$b" ] || { echo "junkd: $name differs between egm.ts and task-probe"; exit 1; }
done

# The prompt-cache check: scripts/cache-check.sh over fixture transcripts in a temp project folder.
bash "$root/tests/cache-check.sh" >/dev/null 2>&1 || { echo "tests/cache-check.sh failed; run it alone for the reason"; exit 1; }

# Antigravity CLI (agy) package builder, lifecycle hooks, Duet web panel/tools, and optional 24/7 factory suite.
bash "$root/tests/agy-plugin.sh" >/dev/null 2>&1 || { echo "tests/agy-plugin.sh failed; run it alone for the reason"; exit 1; }
bash "$root/tests/orch-agy-hook.sh" >/dev/null 2>&1 || { echo "tests/orch-agy-hook.sh failed; run it alone for the reason"; exit 1; }
bash "$root/tests/junkd-web.sh" >/dev/null 2>&1 || { echo "tests/junkd-web.sh failed; run it alone for the reason"; exit 1; }
bash "$root/tests/ahandoff-codex.sh" || exit 1
python3 "$root/tests/codex-factory.py" || exit 1
bash "$root/tests/ahandoff-agy.sh" >/dev/null 2>&1 || { echo "tests/ahandoff-agy.sh failed; run it alone for the reason"; exit 1; }
bash "$root/tests/mutualist-verify.sh" >/dev/null 2>&1 || { echo "tests/mutualist-verify.sh failed; run it alone for the reason"; exit 1; }
core_tests_out=$(bash "$root/plugins/mutualist/tests/run-core-tests.sh" 2>&1) ||
    { echo "plugins/mutualist/tests/run-core-tests.sh failed; run it alone for the reason"; exit 1; }
printf '%s\n' "$core_tests_out" | rg '^(SKIP|run-core-tests:)' || true
if command -v node >/dev/null 2>&1; then
    node_ver=$(node -p 'process.versions.node')
    node_maj=${node_ver%%.*}
    node_rest=${node_ver#*.}
    node_min=${node_rest%%.*}
    if [ "$node_maj" -gt 22 ] || { [ "$node_maj" -eq 22 ] && [ "$node_min" -ge 15 ]; }; then
        node_tests_out=$(node "$root/plugins/mutualist/tests/node/run-node-tests.mjs" 2>&1) ||
            { echo "plugins/mutualist/tests/node/run-node-tests.mjs failed; run it alone for the reason"; printf '%s\n' "$node_tests_out"; exit 1; }
        printf '%s\n' "$node_tests_out" | rg '^node tests:' || true
        relay_tests_out=$(bash "$root/plugins/relay/tests/run-tests.sh" 2>&1) ||
            { echo "plugins/relay/tests/run-tests.sh failed; run it alone for the reason"; printf '%s\n' "$relay_tests_out"; exit 1; }
        printf '%s\n' "$relay_tests_out" | rg '^(SKIP|ℹ (tests|pass|fail)|relay 3-host E2E)' || true
    else
        echo "SKIP run-node-tests.mjs: node $node_ver (< 22.15)"
    fi
else
    echo "SKIP run-node-tests.mjs: node not installed"
fi

# Ported behaviour is written in junk-drawer's own words: the name of the code it was ported from appears in no file
# of the repo (tracked or new; .git, the local plans and the orchestrator's store aside). The name is spelled here by
# its character codes so this check does not hold it either.
origin=$(printf '\156\165\162\163\141')
if git -C "$root" grep -i -I -l --untracked -e "$origin" -- . ':!PLAN-*.md' ':!.orch' ':!.worktrees' >/dev/null; then
    echo "the origin's name appears in: $(git -C "$root" grep -i -I -l --untracked -e "$origin" -- . ':!PLAN-*.md' ':!.orch' ':!.worktrees' | tr '\n' ' ')"; exit 1
fi

echo "smoke tests passed"
