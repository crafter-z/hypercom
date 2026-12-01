#!/usr/bin/env sh
set -eu

SKILL_DIR="${SKILL_DIR:-$HOME/.agents/skills}"
SKIP_SKILL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skill-dir)
      if [ "$#" -lt 2 ]; then
        echo "error: --skill-dir requires a value" >&2
        exit 2
      fi
      SKILL_DIR="$2"
      shift 2
      ;;
    --skip-skill)
      SKIP_SKILL=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--skill-dir DIR] [--skip-skill]"
      exit 0
      ;;
    *)
      echo "error: unknown option $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
KIT_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
BIN_SOURCE="$KIT_ROOT/bin/hypercomctl"
LOCAL_BIN="$HOME/.local/bin"
TARGET_BIN=""

if [ -f "$BIN_SOURCE" ]; then
  mkdir -p "$LOCAL_BIN"
  cp "$BIN_SOURCE" "$LOCAL_BIN/hypercomctl"
  chmod +x "$LOCAL_BIN/hypercomctl"
  TARGET_BIN="$LOCAL_BIN/hypercomctl"
  echo "Installed hypercomctl to $TARGET_BIN"
elif command -v hypercomctl >/dev/null 2>&1; then
  TARGET_BIN=$(command -v hypercomctl)
fi

case ":$PATH:" in
  *":$LOCAL_BIN:"*) ;;
  *)
    echo "Note: $LOCAL_BIN is not currently in your PATH."
    echo "Add it with: export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

SKILL_SOURCE="$KIT_ROOT/skills/hypercom-serial"
if [ "$SKIP_SKILL" -eq 0 ] && [ -d "$SKILL_SOURCE" ]; then
  mkdir -p "$SKILL_DIR"
  rm -rf "$SKILL_DIR/hypercom-serial"
  cp -R "$SKILL_SOURCE" "$SKILL_DIR/hypercom-serial"
  echo "Installed hypercom-serial skill to $SKILL_DIR/hypercom-serial"
fi

if [ -n "$TARGET_BIN" ]; then
  echo ""
  echo "Running hypercomctl doctor..."
  "$TARGET_BIN" doctor || true
fi
