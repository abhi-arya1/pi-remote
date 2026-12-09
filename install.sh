#!/usr/bin/env bash
set -euo pipefail

# Standalone installer for pi-remote — works either from a local checkout
# (`./install.sh`) OR via `curl -fsSL ... | bash` with zero git clone needed.
#
# Modes:
#   1. From a running daemon over Tailscale:
#        curl -fsSL http://100.107.86.10:7331/install.sh | bash
#   2. From a local checkout:
#        ./install.sh [--host 100.107.86.10:7331]
#   3. From GitHub (uses `gh` CLI for private repo auth, or tarball if public):
#        PI_REMOTE_HOST=100.107.86.10 ./install.sh

INSTALL_DIR="${PI_REMOTE_INSTALL_DIR:-$HOME/.local/share/pi-remote}"
BIN_DIR="${PI_REMOTE_BIN_DIR:-$HOME/.local/bin}"
CFG_DIR="${PI_REMOTE_CONFIG_DIR:-$HOME/.config/pi-remote}"
DEFAULT_HOST="${PI_REMOTE_HOST:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) DEFAULT_HOST="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: ./install.sh [--host <host[:port]>] [--dir <install-dir>] [--bin-dir <bin-dir>]"
      exit 0
      ;;
    *) shift ;;
  esac
done

mkdir -p "$BIN_DIR" "$CFG_DIR"

SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/bin/pi-remote.mjs" && -d "$SCRIPT_DIR/src" ]]; then
  # Local checkout: symlink directly so edits are live
  chmod +x "$SCRIPT_DIR/bin/pi-remote.mjs"
  ln -sfn "$SCRIPT_DIR/bin/pi-remote.mjs" "$BIN_DIR/pi-remote"
  echo "Linked $BIN_DIR/pi-remote -> $SCRIPT_DIR/bin/pi-remote.mjs"
else
  # Remote install without git clone
  mkdir -p "$INSTALL_DIR"
  if [[ -n "$DEFAULT_HOST" ]]; then
    URL="$DEFAULT_HOST"
    [[ "$URL" != http://* && "$URL" != https://* ]] && URL="http://${URL}"
    [[ "$URL" != *:[0-9]* ]] && URL="${URL}:7331"
    echo "Downloading pi-remote bundle from $URL ..."
    curl -fsSL "$URL/bundle.tar.gz" | tar -xz -C "$INSTALL_DIR"
    mkdir -p "$INSTALL_DIR/ui-cache/themes" "$INSTALL_DIR/ui-cache/extensions"
    curl -fsSL "$URL/ui/clean-dark.json" -o "$INSTALL_DIR/ui-cache/themes/clean-dark.json" 2>/dev/null || true
    curl -fsSL "$URL/ui/compact-ui.ts" -o "$INSTALL_DIR/ui-cache/extensions/compact-ui.ts" 2>/dev/null || true
  elif command -v gh >/dev/null 2>&1; then
    echo "Downloading abhi-arya1/pi-remote archive via gh CLI..."
    gh api repos/abhi-arya1/pi-remote/tarball/main | tar -xz --strip-components=1 -C "$INSTALL_DIR"
  else
    echo "Error: run from a checkout, pass --host <daemon-ip:7331>, or have 'gh' CLI authenticated." >&2
    exit 1
  fi
  chmod +x "$INSTALL_DIR/bin/pi-remote.mjs"
  ln -sfn "$INSTALL_DIR/bin/pi-remote.mjs" "$BIN_DIR/pi-remote"
  echo "Installed $BIN_DIR/pi-remote -> $INSTALL_DIR/bin/pi-remote.mjs"
fi

if [[ -n "$DEFAULT_HOST" && ! -f "$CFG_DIR/config.json" ]]; then
  CLEAN_HOST="${DEFAULT_HOST#http://}"
  CLEAN_HOST="${CLEAN_HOST#https://}"
  printf '{\n  "defaultHost": "%s"\n}\n' "$CLEAN_HOST" > "$CFG_DIR/config.json"
  echo "Saved defaultHost=$CLEAN_HOST to $CFG_DIR/config.json"
fi

if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo ""
  echo "Note: add $BIN_DIR to your PATH:"
  echo "  export PATH=\"$BIN_DIR:\$PATH\""
fi
echo "Done. Run 'pi-remote' to connect."
