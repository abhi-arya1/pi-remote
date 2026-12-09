#!/usr/bin/env bash
set -euo pipefail

# Standalone installer for pi-remote — no git clone or npm install required.
#
# Usage:
#   curl -fsSL https://abhi-arya1.github.io/pi-remote/install.sh | bash
#   curl -fsSL https://abhi-arya1.github.io/pi-remote/install.sh | bash -s -- --host my-box:7331
#   ./install.sh [--host <host[:port]>] [--dir <install-dir>] [--bin-dir <bin-dir>]

REPO="${PI_REMOTE_REPO:-abhi-arya1/pi-remote}"
EXT_REPO="${PI_EXTENSIONS_REPO:-abhi-arya1/pi-extensions}"
REF="${PI_REMOTE_REF:-main}"
INSTALL_DIR="${PI_REMOTE_INSTALL_DIR:-$HOME/.local/share/pi-remote}"
BIN_DIR="${PI_REMOTE_BIN_DIR:-$HOME/.local/bin}"
CFG_DIR="${PI_REMOTE_CONFIG_DIR:-$HOME/.config/pi-remote}"
DEFAULT_HOST="${PI_REMOTE_HOST:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) DEFAULT_HOST="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: install.sh [--host <host[:port]>] [--dir <install-dir>] [--bin-dir <bin-dir>]"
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
  # Standalone install without git clone
  rm -rf "$INSTALL_DIR.tmp"
  mkdir -p "$INSTALL_DIR.tmp"

  if [[ -n "$DEFAULT_HOST" && "${PI_REMOTE_SOURCE:-github}" == "daemon" ]]; then
    URL="$DEFAULT_HOST"
    [[ "$URL" != http://* && "$URL" != https://* ]] && URL="http://${URL}"
    [[ "$URL" != *:[0-9]* ]] && URL="${URL}:7331"
    echo "Downloading pi-remote from $URL ..."
    curl -fsSL "$URL/bundle.tar.gz" | tar -xz -C "$INSTALL_DIR.tmp"
    mkdir -p "$INSTALL_DIR.tmp/ui-cache/themes" "$INSTALL_DIR.tmp/ui-cache/extensions" "$INSTALL_DIR.tmp/ui-cache/lib"
    curl -fsSL "$URL/ui/clean-dark.json" -o "$INSTALL_DIR.tmp/ui-cache/themes/clean-dark.json" 2>/dev/null || true
    curl -fsSL "$URL/ui/compact-ui.ts" -o "$INSTALL_DIR.tmp/ui-cache/extensions/compact-ui.ts" 2>/dev/null || true
    curl -fsSL "$URL/ui/tui-turbo-core.ts" -o "$INSTALL_DIR.tmp/ui-cache/lib/tui-turbo-core.ts" 2>/dev/null || true
  else
    TARBALL_URL="https://github.com/${REPO}/archive/refs/heads/${REF}.tar.gz"
    echo "Downloading pi-remote (${REPO}@${REF})..."
    curl -fsSL "$TARBALL_URL" | tar -xz --strip-components=1 -C "$INSTALL_DIR.tmp"

    # Cache UI extensions (clean-dark theme, compact-ui, tui-turbo) from pi-extensions
    RAW_EXT="https://raw.githubusercontent.com/${EXT_REPO}/main"
    mkdir -p "$INSTALL_DIR.tmp/ui-cache/themes" "$INSTALL_DIR.tmp/ui-cache/extensions" "$INSTALL_DIR.tmp/ui-cache/lib"
    curl -fsSL "${RAW_EXT}/themes/clean-dark.json" -o "$INSTALL_DIR.tmp/ui-cache/themes/clean-dark.json" 2>/dev/null || true
    curl -fsSL "${RAW_EXT}/extensions/compact-ui.ts" -o "$INSTALL_DIR.tmp/ui-cache/extensions/compact-ui.ts" 2>/dev/null || true
    curl -fsSL "${RAW_EXT}/lib/tui-turbo-core.ts" -o "$INSTALL_DIR.tmp/ui-cache/lib/tui-turbo-core.ts" 2>/dev/null || true
  fi

  rm -rf "$INSTALL_DIR"
  mv "$INSTALL_DIR.tmp" "$INSTALL_DIR"
  chmod +x "$INSTALL_DIR/bin/pi-remote.mjs"
  ln -sfn "$INSTALL_DIR/bin/pi-remote.mjs" "$BIN_DIR/pi-remote"
  echo "Installed $BIN_DIR/pi-remote -> $INSTALL_DIR/bin/pi-remote.mjs"
fi

if [[ -n "$DEFAULT_HOST" ]]; then
  CLEAN_HOST="${DEFAULT_HOST#http://}"
  CLEAN_HOST="${CLEAN_HOST#https://}"
  printf '{\n  "defaultHost": "%s"\n}\n' "$CLEAN_HOST" > "$CFG_DIR/config.json"
  echo "Saved defaultHost=$CLEAN_HOST to $CFG_DIR/config.json"
fi

if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo ""
  echo "Add to PATH:"
  echo "  export PATH=\"$BIN_DIR:\$PATH\""
fi

echo ""
echo "Next:"
echo "  On your remote box:   pi-remote daemon   (or: pi-remote service install)"
echo "  On your laptop:       pi-remote connect <host>"
