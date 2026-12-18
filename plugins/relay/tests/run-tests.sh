#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
unit_only=0
if [ "${1:-}" = "--unit-only" ]; then
    unit_only=1
fi

if ! command -v node >/dev/null 2>&1; then
    echo "SKIP relay tests: node not installed"
    exit 0
fi

node_ver=$(node -p 'process.versions.node')
node_maj=${node_ver%%.*}
node_rest=${node_ver#*.}
node_min=${node_rest%%.*}
if [ "$node_maj" -lt 22 ] || { [ "$node_maj" -eq 22 ] && [ "$node_min" -lt 15 ]; }; then
    echo "SKIP relay tests: node $node_ver (< 22.15)"
    exit 0
fi

node --test "$here/unit.test.mjs" "$here/discovery.test.mjs" "$here/mcp-hub.test.mjs" "$here/security-hardening.test.mjs" "$here/cli-config-hardening.test.mjs"

if [ "$unit_only" -eq 0 ]; then
    if command -v codex >/dev/null 2>&1; then
        node --test "$here/integration.test.mjs"
        if command -v agy >/dev/null 2>&1 && command -v jq >/dev/null 2>&1; then
            bash "$here/e2e-three-hosts.sh"
        else
            echo "SKIP relay 3-host E2E tests: agy or jq not on PATH"
        fi
    else
        echo "SKIP relay integration tests: codex not on PATH"
    fi
fi
