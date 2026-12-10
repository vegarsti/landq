#!/usr/bin/env bash
set -euo pipefail

# Symlink landq CLI, worker daemon, pi /land extension, and SwiftBar plugin into place.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
BIN_DIR="${HOME}/.local/bin"
SWIFTBAR_DIR="${HOME}/.config/swiftbar"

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
  "$REPO_DIR/scripts/land-worker.sh" \
  "$REPO_DIR/swiftbar/landq.3s.sh"

link "$REPO_DIR/bin/landq" "$BIN_DIR/landq"
link "$BIN_DIR/landq" "$BIN_DIR/land-wait"
link "$REPO_DIR/bin/unlanded" "$BIN_DIR/unlanded"
link "$REPO_DIR/extension/land.ts" "$AGENT_DIR/extensions/land.ts"
link "$REPO_DIR/scripts/land-worker.sh" "$AGENT_DIR/scripts/land-worker.sh"
link "$REPO_DIR/swiftbar/landq.3s.sh" "$SWIFTBAR_DIR/landq.3s.sh"
