#!/usr/bin/env bash
set -euo pipefail

# Symlink landq, waitq, q, and pi extensions into place.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BIN_DIR="${HOME}/.local/bin"

link() {
  local src="$1"
  local dst="$2"
  mkdir -p "$(dirname "$dst")"
  ln -sfn "$src" "$dst"
  printf 'linked %s -> %s\n' "$dst" "$src"
}

chmod +x \
  "$REPO_DIR/bin/landq" \
  "$REPO_DIR/bin/unlanded" \
  "$REPO_DIR/bin/q" \
  "$REPO_DIR/waitq/bin/waitq" \
  "$REPO_DIR/waitq/scripts/wait-worker.mjs" \
  "$REPO_DIR/scripts/land-worker.sh"

link "$REPO_DIR/bin/landq" "$BIN_DIR/landq"
link "$BIN_DIR/landq" "$BIN_DIR/land-wait"
link "$REPO_DIR/bin/unlanded" "$BIN_DIR/unlanded"
link "$REPO_DIR/bin/q" "$BIN_DIR/q"
link "$REPO_DIR/waitq/bin/waitq" "$BIN_DIR/waitq"
link "$REPO_DIR/extension/land.ts" "$AGENT_DIR/extensions/land.ts"
link "$REPO_DIR/waitq/extension/wait.ts" "$AGENT_DIR/extensions/wait.ts"
link "$REPO_DIR/scripts/land-worker.sh" "$AGENT_DIR/scripts/land-worker.sh"
link "$REPO_DIR/waitq/scripts/wait-worker.mjs" "$AGENT_DIR/scripts/wait-worker.mjs"
