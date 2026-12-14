#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: update-local.sh [options]

Export plugins/mutualist from a git ref or working tree into a local directory
marketplace, verify the plugin version was bumped, run:
  claude plugin marketplace update <marketplace>
  claude plugin update <plugin>@<marketplace>
and verify installed_plugins.json matches the exported version.

Options:
  --source <dir>        Source junk-drawer checkout (default: repo root of this script)
  --ref <git-ref>       Git ref to archive (default: HEAD)
  --working-tree        Copy uncommitted working tree instead of git archive
  --dest <dir>          Local marketplace dir (default: ${MUTUALIST_LOCAL_DIR:-$HOME/.local/share/mutualist-local})
  --marketplace <name>  Marketplace name (default: mutualist-local)
  --plugin <name>       Plugin name (default: mutualist)
  --allow-same-version  Allow update even if installed_plugins.json has the same version
  --dry-run             Print actions without modifying dest or running claude
  -h, --help            Show this help
EOF
}

script_dir=$(cd "$(dirname "$0")" && pwd -P)
default_source=$(cd "$script_dir/../../../../.." && pwd -P)

source_dir="$default_source"
git_ref="HEAD"
use_working_tree=0
dest_dir="${MUTUALIST_LOCAL_DIR:-$HOME/.local/share/mutualist-local}"
marketplace="mutualist-local"
plugin_name="mutualist"
allow_same=0
dry_run=0

need_arg() {
  [ "$#" -ge 2 ] || { echo "Option $1 requires an argument" >&2; usage >&2; exit 2; }
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --source) need_arg "$@"; source_dir="$2"; shift 2 ;;
    --ref) need_arg "$@"; git_ref="$2"; shift 2 ;;
    --working-tree) use_working_tree=1; shift ;;
    --dest) need_arg "$@"; dest_dir="$2"; shift 2 ;;
    --marketplace) need_arg "$@"; marketplace="$2"; shift 2 ;;
    --plugin) need_arg "$@"; plugin_name="$2"; shift 2 ;;
    --allow-same-version) allow_same=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

for cmd in jq tar claude; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required tool: $cmd" >&2; exit 1; }
done

[ -d "$source_dir/plugins/$plugin_name/.claude-plugin" ] || {
  echo "Source checkout does not contain plugins/$plugin_name/.claude-plugin: $source_dir" >&2
  exit 1
}

claude_cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
installed_json="$claude_cfg/plugins/installed_plugins.json"
known_json="$claude_cfg/plugins/known_marketplaces.json"
plugin_id="${plugin_name}@${marketplace}"

tmp_dir=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$tmp_dir"' EXIT
stage="$tmp_dir/stage"
mkdir -p "$stage"

if [ "$use_working_tree" -eq 1 ]; then
  mkdir -p "$stage/plugins"
  (cd "$source_dir/plugins" && tar --exclude='.claude-plugin/types' --exclude='node_modules' -cf - "$plugin_name") | tar -xf - -C "$stage/plugins"
else
  command -v git >/dev/null 2>&1 || { echo "git is required unless --working-tree is set" >&2; exit 1; }
  if [ -n "$(git -C "$source_dir" status --porcelain -- "plugins/$plugin_name" 2>/dev/null || true)" ]; then
    echo "Warning: $source_dir has uncommitted changes in plugins/$plugin_name (archiving $git_ref only; pass --working-tree to include uncommitted edits)." >&2
  fi
  git -C "$source_dir" archive "$git_ref" "plugins/$plugin_name" | tar -xf - -C "$stage"
fi

manifest="$stage/plugins/$plugin_name/.claude-plugin/plugin.json"
[ -f "$manifest" ] || { echo "Exported plugin missing manifest: $manifest" >&2; exit 1; }
new_ver=$(jq -r '.version // empty' "$manifest")
[ -n "$new_ver" ] || { echo "Could not read version from $manifest" >&2; exit 1; }

installed_ver=""
if [ -f "$installed_json" ]; then
  installed_ver=$(jq -r --arg k "$plugin_id" '.plugins[$k][0].version // empty' "$installed_json")
fi

if [ -n "$installed_ver" ] && [ "$new_ver" = "$installed_ver" ] && [ "$allow_same" -eq 0 ]; then
  echo "Refusing local update: $plugin_id is already at version $installed_ver in $installed_json." >&2
  echo "Bump MUTUALIST_VERSION in plugins/$plugin_name/core/version.ts and \"version\" in plugins/$plugin_name/.claude-plugin/plugin.json and the README and SKILL.md titles (or pass --allow-same-version)." >&2
  exit 1
fi

echo "Exported $plugin_id version $new_ver (installed: ${installed_ver:-none}) from $source_dir"

if [ "$dry_run" -eq 1 ]; then
  echo "[dry-run] Would sync $stage/plugins/$plugin_name -> $dest_dir/plugins/$plugin_name"
  echo "[dry-run] Would run: claude plugin marketplace update $marketplace"
  echo "[dry-run] Would run: claude plugin update $plugin_id"
  exit 0
fi

mkdir -p "$dest_dir/.claude-plugin" "$dest_dir/plugins"
if [ ! -f "$dest_dir/.claude-plugin/marketplace.json" ]; then
  jq -n --arg mkt "$marketplace" --arg name "$plugin_name" \
    '{ name: $mkt, owner: { name: "Krab00" }, plugins: [{ name: $name, source: ("./plugins/" + $name), description: "Local test install of mutualist" }] }' \
    >"$dest_dir/.claude-plugin/marketplace.json"
fi

rm -rf "$dest_dir/plugins/$plugin_name"
(cd "$stage/plugins" && tar -cf - "$plugin_name") | tar -xf - -C "$dest_dir/plugins"

has_mkt=0
if [ -f "$known_json" ] && jq -e --arg m "$marketplace" 'has($m)' "$known_json" >/dev/null 2>&1; then
  has_mkt=1
fi
if [ "$has_mkt" -eq 1 ]; then
  claude plugin marketplace update "$marketplace"
else
  claude plugin marketplace add "$dest_dir"
fi

if [ -n "$installed_ver" ]; then
  claude plugin update "$plugin_id"
else
  claude plugin install "$plugin_id"
fi

[ -f "$installed_json" ] || { echo "Missing $installed_json after plugin update" >&2; exit 1; }
actual_ver=$(jq -r --arg k "$plugin_id" '.plugins[$k][0].version // empty' "$installed_json")
actual_path=$(jq -r --arg k "$plugin_id" '.plugins[$k][0].installPath // empty' "$installed_json")

if [ "$actual_ver" != "$new_ver" ]; then
  echo "Error: installed_plugins.json has version '${actual_ver:-none}' for $plugin_id, expected '$new_ver'" >&2
  exit 1
fi

echo "Updated $plugin_id to $actual_ver (installPath: $actual_path)"
echo "Next: run /reload-plugins inside Claude Code (or restart your session)."
echo "Note: do NOT also pass --plugin-dir for mutualist; that loads a separate mutualist@inline plugin with its own empty options."
