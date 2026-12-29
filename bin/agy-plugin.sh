#!/usr/bin/env bash
# Build and install native Antigravity CLI (agy) plugin packages for junkd, junk-drawer, relay, and colab-gpu.
#
# Usage:
#   bin/agy-plugin.sh [install] [--out <dir>] [--plugin <junkd|junk-drawer|relay|colab-gpu|all>] [--validate]
#   bin/agy-plugin.sh --uninstall [--out <dir>] [--plugin <junkd|junk-drawer|relay|colab-gpu|all>]
#   (--dest <dir> is accepted as an alias for --out <dir>.)
#
# Default target directory: ${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}

set -euo pipefail

usage() {
    cat <<'EOF'
Usage: agy-plugin.sh [install|uninstall] [options]

Build and install native Antigravity CLI (agy) plugin packages for junkd, junk-drawer, relay, and colab-gpu.

Options:
  --out <dir>                                       Write packages into <dir> instead of
                                                    ${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}
                                                    (alias: --dest <dir>)
  --plugin <junkd|junk-drawer|relay|colab-gpu|all>  Select package(s) to build or remove (default: all)
  --validate                        Run `agy plugin validate --strict` on built package(s)
  --uninstall, --clean              Remove selected package(s) from target directory
  -h, --help                        Show this help
EOF
}

die() {
    printf 'agy-plugin.sh: %s\n' "$*" >&2
    exit 2
}

SCRIPT_DIR=$(cd -P "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd -P "$SCRIPT_DIR/.." && pwd)

MODE="install"
OUT_DIR="${AGY_PLUGINS_DIR:-${HOME}/.gemini/config/plugins}"
PLUGIN_SEL="all"
VALIDATE=0

while [ $# -gt 0 ]; do
    case "$1" in
        install|build)
            MODE="install"
            shift
            ;;
        uninstall|clean|--uninstall|--clean)
            MODE="uninstall"
            shift
            ;;
        --out|--dest)
            [ $# -ge 2 ] || die "$1 requires a directory argument"
            OUT_DIR="$2"
            shift 2
            ;;
        --out=*|--dest=*)
            OUT_DIR="${1#*=}"
            shift
            ;;
        --plugin)
            [ $# -ge 2 ] || die "--plugin requires junkd, junk-drawer, relay, colab-gpu, or all"
            PLUGIN_SEL="$2"
            shift 2
            ;;
        --plugin=*)
            PLUGIN_SEL="${1#--plugin=}"
            shift
            ;;
        --validate)
            VALIDATE=1
            shift
            ;;
        -h|--help|help)
            usage
            exit 0
            ;;
        *)
            die "unknown argument: $1 (try --help)"
            ;;
    esac
done

case "$PLUGIN_SEL" in
    junkd|junk-drawer|relay|colab-gpu|all) ;;
    *) die "invalid --plugin '$PLUGIN_SEL' (expected junkd, junk-drawer, relay, colab-gpu, or all)" ;;
esac

[ -n "$OUT_DIR" ] || die "target directory must not be empty"
# Strip trailing slashes (except root /) so derived paths never carry `//`.
while [ "$OUT_DIR" != "/" ] && [ "${OUT_DIR%/}" != "$OUT_DIR" ]; do
    OUT_DIR="${OUT_DIR%/}"
done
[ "$OUT_DIR" != "/" ] || die "refusing to target /"

if [ "$MODE" = "uninstall" ]; then
    for pkg in junkd junk-drawer relay colab-gpu; do
        case "$PLUGIN_SEL" in
            all|"$pkg") ;;
            *) continue ;;
        esac
        target="$OUT_DIR/$pkg"
        if [ -e "$target" ] || [ -L "$target" ]; then
            rm -rf "$target"
            printf 'removed %s\n' "$target"
        fi
    done
    exit 0
fi

if [ "$VALIDATE" -eq 1 ] && ! command -v agy >/dev/null 2>&1; then
    printf 'agy-plugin.sh: --validate requested, but agy is not on PATH\n' >&2
    exit 1
fi

mkdir -p "$OUT_DIR"
OUT_DIR_PHYS=$(cd -P "$OUT_DIR" && pwd)

python3 - "$REPO_ROOT" "$OUT_DIR_PHYS" "$PLUGIN_SEL" "$VALIDATE" <<'PY'
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile

repo_root = pathlib.Path(sys.argv[1])
out_dir = pathlib.Path(sys.argv[2])
plugin_sel = sys.argv[3]
do_validate = sys.argv[4] == "1"

# Static tier fallbacks for agents/*.md frontmatter. `agy plugin validate --strict`
# accepts ONLY these 4 tier values (inherit, pro, flash, flash_lite). Concrete runtime
# models (e.g. `Gemini Helium (High)`, `Gemini Hydrogen (High)`, `relay:<alias>`) are
# passed at runtime via per-stage model configuration (`orch_model_*`, `--models`, `STEER`).
MODEL_MAP = {
    "opus": "pro",
    "sonnet": "flash",
    "haiku": "flash_lite",
    "pro": "pro",
    "flash": "flash",
    "flash_lite": "flash_lite",
    "inherit": "inherit",
}

# Static default fallback overrides: these roles inherit the active session model
# (e.g. Gemini 4 Carbon) when no per-stage runtime model (`orch_model_*`) is configured,
# so verification and spec drafting run on a stronger independent model than the
# `pro` (Gemini 4 Hydrogen XHigh) coding implementers.
ROLE_MODEL_OVERRIDE = {
    "verify-coordinator": "inherit",
    "task-egm": "inherit",
    "task-elephant": "inherit",
}

IGNORE_NAMES = shutil.ignore_patterns(".DS_Store", "__pycache__", "*.pyc")

FALLBACK_ORCH_HOOK = """#!/usr/bin/env sh
# Fallback no-op hook generated by bin/agy-plugin.sh when skills/junkd:orch/bin/orch-agy-hook is absent.
cat >/dev/null 2>&1 || true
case "${1:-}" in
  pre-tool-use) printf '{"decision":"allow"}\\n' ;;
  stop) printf '{"decision":"stop"}\\n' ;;
  *) printf '{}\\n' ;;
esac
"""


def write_json(path: pathlib.Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def unquote_yaml_scalar(raw: str) -> str:
    val = raw.strip()
    if len(val) >= 2 and val[0] == '"' and val[-1] == '"':
        try:
            return json.loads(val)
        except ValueError:
            return val[1:-1]
    if len(val) >= 2 and val[0] == "'" and val[-1] == "'":
        return val[1:-1].replace("''", "'")
    return val


def parse_tools_value(raw: str) -> list[str]:
    val = raw.strip()
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [unquote_yaml_scalar(item) for item in inner.split(",") if item.strip()]
    if not val:
        return []
    return [unquote_yaml_scalar(item) for item in val.split(",") if item.strip()]


def convert_role_to_agy_agent(role_path: pathlib.Path, dst_path: pathlib.Path) -> None:
    content = role_path.read_text(encoding="utf-8")
    if not content.startswith("---\n"):
        raise ValueError(f"{role_path}: missing YAML frontmatter start")
    end_idx = content.find("\n---\n", 4)
    if end_idx == -1:
        raise ValueError(f"{role_path}: missing YAML frontmatter end")

    fm_block = content[4:end_idx]
    body = content[end_idx + 5 :]  # exact bytes/chars after closing `---\n`

    fields: dict[str, str] = {}
    for line in fm_block.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if ":" not in line:
            raise ValueError(f"{role_path}: malformed frontmatter line: {line!r}")
        key, raw_val = line.split(":", 1)
        fields[key.strip()] = raw_val.strip()

    name = unquote_yaml_scalar(fields.get("name", role_path.stem))
    description = unquote_yaml_scalar(fields.get("description", ""))
    raw_model = unquote_yaml_scalar(fields.get("model", ""))
    agy_model: str | None
    if name in ROLE_MODEL_OVERRIDE:
        agy_model = ROLE_MODEL_OVERRIDE[name]
    elif not raw_model:
        # Roles without a pinned model (e.g. task-goldfish) omit `model:` just like
        # Claude Code, letting the caller choose or inherit the session model.
        agy_model = None
    elif raw_model in MODEL_MAP:
        agy_model = MODEL_MAP[raw_model]
    else:
        raise ValueError(f"{role_path}: unsupported model {raw_model!r}")

    out_lines = [
        "---",
        f"name: {name}",
        f"description: {json.dumps(description, ensure_ascii=False)}",
    ]
    if agy_model is not None:
        out_lines.append(f"model: {agy_model}")

    if "tools" in fields:
        tools_list = parse_tools_value(fields["tools"])
        formatted = ", ".join(tools_list)
        out_lines.append(f"tools: [{formatted}]")

    out_lines.append("---")
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_text("\n".join(out_lines) + "\n" + body, encoding="utf-8")


def rewrite_skill_frontmatter_name(skill_md: pathlib.Path, namespaced_name: str) -> None:
    """Rewrite only the YAML frontmatter `name:` field in a staged SKILL.md."""
    content = skill_md.read_text(encoding="utf-8")
    if not content.startswith("---\n"):
        raise ValueError(f"{skill_md}: missing YAML frontmatter start")
    end_idx = content.find("\n---\n", 4)
    if end_idx == -1:
        raise ValueError(f"{skill_md}: missing YAML frontmatter end")
    fm_block = content[4:end_idx]
    body = content[end_idx + 5 :]
    replaced = False
    new_lines = []
    for line in fm_block.splitlines():
        if not replaced and re.match(r"^name:\s*.*$", line):
            new_lines.append(f"name: {namespaced_name}")
            replaced = True
        else:
            new_lines.append(line)
    if not replaced:
        raise ValueError(f"{skill_md}: missing name field in frontmatter")
    skill_md.write_text("---\n" + "\n".join(new_lines) + "\n---\n" + body, encoding="utf-8")


def copy_skills_namespaced(
    src_skills: pathlib.Path, dst_skills: pathlib.Path, plugin_prefix: str
) -> None:
    """Copy skills dereferencing symlinks into `skills/<plugin>:<skill>` with namespaced frontmatter."""
    dst_skills.mkdir(parents=True, exist_ok=True)
    for src_skill in sorted(src_skills.iterdir()):
        if not src_skill.is_dir():
            continue
        namespaced = f"{plugin_prefix}:{src_skill.name}"
        dst_skill = dst_skills / namespaced
        shutil.copytree(src_skill, dst_skill, symlinks=False, ignore=IGNORE_NAMES)
        skill_md = dst_skill / "SKILL.md"
        if skill_md.is_file():
            rewrite_skill_frontmatter_name(skill_md, namespaced)


def build_junkd(stage_pkg: pathlib.Path) -> None:
    src_pkg = repo_root / "plugins" / "junkd"
    claude_manifest = json.loads((src_pkg / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    codex_manifest_path = src_pkg / ".codex-plugin" / "plugin.json"
    codex_manifest = (
        json.loads(codex_manifest_path.read_text(encoding="utf-8"))
        if codex_manifest_path.exists()
        else {}
    )

    manifest = {
        "name": claude_manifest["name"],
        "version": claude_manifest["version"],
        "description": (
            "One plugin for /junkd:* skills (handoff, handon, ahandoff, orch, orch-init, "
            "direction, tldr, ctx-limit, ctx-tokens, statusline, explain, dashboard, tools, "
            "task-draft, deep-research, security-audit, and /junkd:junkd) on Antigravity CLI (agy)."
        ),
        "author": claude_manifest.get("author", {"name": "Krab00"}),
        "license": "MIT",
        "repository": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "homepage": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "keywords": codex_manifest.get(
            "keywords",
            ["handoff", "orchestration", "subagents", "summary", "concise", "context", "tokens"],
        ),
    }
    write_json(stage_pkg / ".antigravity-plugin" / "plugin.json", manifest)

    copy_skills_namespaced(src_pkg / "skills", stage_pkg / "skills", "junkd")

    orch_hook = stage_pkg / "skills" / "junkd:orch" / "bin" / "orch-agy-hook"
    if not orch_hook.exists():
        orch_hook.parent.mkdir(parents=True, exist_ok=True)
        orch_hook.write_text(FALLBACK_ORCH_HOOK, encoding="utf-8")
        orch_hook.chmod(
            stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP | stat.S_IROTH | stat.S_IXOTH
        )

    roles_dir = src_pkg / "skills" / "orch" / "roles"
    agents_dir = stage_pkg / "agents"
    agents_dir.mkdir(parents=True, exist_ok=True)
    role_files = sorted(roles_dir.glob("*.md"))
    if not role_files:
        raise RuntimeError(f"no role files found in {roles_dir}")
    for role_file in role_files:
        convert_role_to_agy_agent(role_file, agents_dir / role_file.name)

    hooks_cfg = {
        "junkd": {
            "SessionStart": [
                {
                    "type": "command",
                    "command": "./skills/junkd:orch/bin/orch-agy-hook session-start",
                }
            ],
            "PreInvocation": [
                {
                    "type": "command",
                    "command": "./skills/junkd:tldr/bin/tldr-hook",
                },
                {
                    "type": "command",
                    "command": "./skills/junkd:ctx-limit/bin/ctx-limit-hook",
                },
                {
                    "type": "command",
                    "command": "./skills/junkd:orch/bin/orch-agy-hook pre-invocation",
                },
            ],
            "PreToolUse": [
                {
                    "matcher": "*",
                    "hooks": [
                        {
                            "type": "command",
                            "command": "./skills/junkd:orch/bin/orch-agy-hook pre-tool-use",
                        }
                    ],
                }
            ],
            "PostToolUse": [
                {
                    "matcher": "*",
                    "hooks": [
                        {
                            "type": "command",
                            "command": "./skills/junkd:orch/bin/orch-agy-hook post-tool-use",
                        }
                    ],
                }
            ],
            "Stop": [
                {
                    "type": "command",
                    "command": "./skills/junkd:orch/bin/orch-agy-hook stop",
                }
            ],
        }
    }
    write_json(stage_pkg / "hooks.json", hooks_cfg)


def build_junk_drawer(stage_pkg: pathlib.Path) -> None:
    src_pkg = repo_root / "plugins" / "junk-drawer"
    claude_manifest = json.loads((src_pkg / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    codex_manifest_path = src_pkg / ".codex-plugin" / "plugin.json"
    codex_manifest = (
        json.loads(codex_manifest_path.read_text(encoding="utf-8"))
        if codex_manifest_path.exists()
        else {}
    )

    manifest = {
        "name": claude_manifest["name"],
        "version": claude_manifest["version"],
        "description": claude_manifest["description"],
        "author": claude_manifest.get("author", {"name": "Krab00"}),
        "license": "MIT",
        "repository": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "homepage": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "keywords": codex_manifest.get("keywords", ["cheatsheet", "catalog", "help"]),
    }
    write_json(stage_pkg / ".antigravity-plugin" / "plugin.json", manifest)
    copy_skills_namespaced(src_pkg / "skills", stage_pkg / "skills", "junk-drawer")


def build_relay(stage_pkg: pathlib.Path) -> None:
    src_pkg = repo_root / "plugins" / "relay"
    claude_manifest = json.loads((src_pkg / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    codex_manifest_path = src_pkg / ".codex-plugin" / "plugin.json"
    codex_manifest = (
        json.loads(codex_manifest_path.read_text(encoding="utf-8"))
        if codex_manifest_path.exists()
        else {}
    )

    manifest = {
        "name": claude_manifest["name"],
        "version": claude_manifest["version"],
        "description": claude_manifest["description"],
        "author": claude_manifest.get("author", {"name": "Krab00"}),
        "license": "MIT",
        "repository": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "homepage": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "keywords": codex_manifest.get("keywords", ["relay", "subagents", "async", "codex", "orchestration"]),
    }
    write_json(stage_pkg / ".antigravity-plugin" / "plugin.json", manifest)
    copy_skills_namespaced(src_pkg / "skills", stage_pkg / "skills", "relay")

    hooks_cfg = {
        "relay": {
            "SessionStart": [
                {
                    "type": "command",
                    "command": "./skills/relay:relay/bin/relayctl agy-hook SessionStart",
                }
            ],
        }
    }
    write_json(stage_pkg / "hooks.json", hooks_cfg)


def build_colab_gpu(stage_pkg: pathlib.Path) -> None:
    src_pkg = repo_root / "plugins" / "colab-gpu"
    claude_manifest = json.loads((src_pkg / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    codex_manifest_path = src_pkg / ".codex-plugin" / "plugin.json"
    codex_manifest = (
        json.loads(codex_manifest_path.read_text(encoding="utf-8"))
        if codex_manifest_path.exists()
        else {}
    )

    manifest = {
        "name": claude_manifest["name"],
        "version": claude_manifest["version"],
        "description": claude_manifest["description"],
        "author": claude_manifest.get("author", {"name": "Krab00"}),
        "license": "MIT",
        "repository": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "homepage": codex_manifest.get("repository", "https://github.com/Krab00/junk-drawer"),
        "keywords": codex_manifest.get("keywords", ["colab", "gpu", "qwen4", "vllm"]),
    }
    write_json(stage_pkg / ".antigravity-plugin" / "plugin.json", manifest)
    copy_skills_namespaced(src_pkg / "skills", stage_pkg / "skills", "colab-gpu")


BUILDERS = {
    "junkd": build_junkd,
    "junk-drawer": build_junk_drawer,
    "relay": build_relay,
    "colab-gpu": build_colab_gpu,
}

selected = ["junkd", "junk-drawer", "relay", "colab-gpu"] if plugin_sel == "all" else [plugin_sel]

stage_parent = pathlib.Path(tempfile.mkdtemp(prefix=".agy-plugin-stage-", dir=str(out_dir)))
try:
    for pkg_name in selected:
        stage_pkg = stage_parent / pkg_name
        stage_pkg.mkdir(parents=True, exist_ok=True)
        BUILDERS[pkg_name](stage_pkg)

        # Ensure zero symlinks anywhere inside the staged package.
        for root, dirs, files in os.walk(stage_pkg, followlinks=False):
            root_path = pathlib.Path(root)
            for entry in dirs + files:
                candidate = root_path / entry
                if candidate.is_symlink():
                    raise RuntimeError(f"unexpected symlink in staged package: {candidate}")

        if do_validate:
            val_home = stage_parent / ".validate-home"
            val_home.mkdir(parents=True, exist_ok=True)
            val_env = dict(os.environ, HOME=str(val_home))
            res = subprocess.run(
                ["agy", "plugin", "validate", str(stage_pkg), "--strict"],
                env=val_env,
                capture_output=True,
                text=True,
            )
            if res.returncode != 0:
                sys.stderr.write(res.stdout)
                sys.stderr.write(res.stderr)
                raise SystemExit(res.returncode)

    for pkg_name in selected:
        stage_pkg = stage_parent / pkg_name
        final_pkg = out_dir / pkg_name
        if final_pkg.exists() or final_pkg.is_symlink():
            if final_pkg.is_dir() and not final_pkg.is_symlink():
                shutil.rmtree(final_pkg)
            else:
                final_pkg.unlink()
        os.rename(stage_pkg, final_pkg)
        print(f"installed {final_pkg}")
finally:
    if stage_parent.exists():
        shutil.rmtree(stage_parent, ignore_errors=True)
PY
