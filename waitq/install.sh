#!/usr/bin/env bash
set -euo pipefail

# Symlink waitq CLI, worker script, and pi /wait extension into place.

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
  "$REPO_DIR/bin/waitq" \
  "$REPO_DIR/scripts/wait-worker.mjs"

link "$REPO_DIR/bin/waitq" "$BIN_DIR/waitq"
link "$REPO_DIR/extension/wait.ts" "$AGENT_DIR/extensions/wait.ts"
link "$REPO_DIR/scripts/wait-worker.mjs" "$AGENT_DIR/scripts/wait-worker.mjs"

printf '\nTo enable the 60s macOS launchd background ticker, run:\n  waitq daemon install\n'
