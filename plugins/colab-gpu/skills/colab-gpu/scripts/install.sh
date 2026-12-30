#!/usr/bin/env bash
# Install google-colab-cli into an isolated venv and link colab / colab-gpu / colab-gpu-web into ~/.local/bin.
# Portable across Linux and stock macOS bash 3.2.
set -euo pipefail

SCRIPT_DIR=$(cd -P "$(dirname "$0")" && pwd)
SKILL_DIR=$(cd -P "$SCRIPT_DIR/.." && pwd)
BIN_DIR="${COLAB_GPU_BIN_DIR:-$HOME/.local/bin}"
VENV_DIR="${COLAB_GPU_VENV_DIR:-$HOME/.local/share/colab-gpu/venv}"
PACKAGE="${COLAB_GPU_PACKAGE:-google-colab-cli}"
DRY_RUN=0

while [ $# -gt 0 ]; do
    case "$1" in
        --dry-run) DRY_RUN=1; shift ;;
        --bin-dir) BIN_DIR="$2"; shift 2 ;;
        --venv-dir) VENV_DIR="$2"; shift 2 ;;
        -h|--help)
            cat <<'EOF'
Usage: install.sh [--dry-run] [--bin-dir DIR] [--venv-dir DIR]

Installs google-colab-cli in an isolated Python venv (never touches system Python)
and links colab, colab-gpu, and colab-gpu-web into ~/.local/bin.
EOF
            exit 0
            ;;
        *) echo "install.sh: unknown option: $1" >&2; exit 2 ;;
    esac
done

command -v python3 >/dev/null 2>&1 || { echo "install.sh: python3 is required" >&2; exit 1; }
command -v ssh >/dev/null 2>&1 || { echo "install.sh: warning: ssh not found on PATH (needed for local port forwarding)" >&2; }

if [ "$DRY_RUN" = 1 ]; then
    echo "[dry-run] venv: $VENV_DIR ($PACKAGE)"
    echo "[dry-run] link: $BIN_DIR/colab-gpu -> $SKILL_DIR/bin/colab-gpu"
    echo "[dry-run] link: $BIN_DIR/colab-gpu-web -> $SKILL_DIR/bin/colab-gpu-web"
    echo "[dry-run] link: $BIN_DIR/colab -> $VENV_DIR/bin/colab"
    exit 0
fi

mkdir -p "$BIN_DIR" "$(dirname "$VENV_DIR")"

if [ ! -x "$VENV_DIR/bin/python" ]; then
    if command -v uv >/dev/null 2>&1; then
        uv venv "$VENV_DIR"
    else
        python3 -m venv "$VENV_DIR"
    fi
fi

if command -v uv >/dev/null 2>&1; then
    uv pip install --python "$VENV_DIR/bin/python" --upgrade "$PACKAGE"
else
    "$VENV_DIR/bin/pip" install --quiet --upgrade "$PACKAGE"
fi

ln -sf "$SKILL_DIR/bin/colab-gpu" "$BIN_DIR/colab-gpu"
ln -sf "$SKILL_DIR/bin/colab-gpu-web" "$BIN_DIR/colab-gpu-web"
if [ -x "$VENV_DIR/bin/colab" ]; then
    ln -sf "$VENV_DIR/bin/colab" "$BIN_DIR/colab"
fi

echo "Installed colab-gpu into $BIN_DIR"
case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) echo "Note: add $BIN_DIR to your PATH (export PATH=\"$BIN_DIR:\$PATH\")" ;;
esac
echo "Next step: run 'colab-gpu login' to authenticate with Google Colab."
