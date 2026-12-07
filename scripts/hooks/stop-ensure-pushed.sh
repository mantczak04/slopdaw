#!/usr/bin/env sh
# Stop hook for Antigravity and Claude Code.
# Blocks agent stop if there are uncommitted changes or unpushed commits,
# so every completed stage of work is committed and pushed to main.
#
# Usage:
#   stop-ensure-pushed.sh antigravity
#   stop-ensure-pushed.sh claude

set -eu

MODE="${1:-antigravity}"
INPUT="$(cat || true)"

# Prevent infinite continuation loops.
if printf '%s' "$INPUT" | grep -Eq '"(continuationActive|stop_hook_active)"[[:space:]]*:[[:space:]]*true'; then
  [ "$MODE" = "antigravity" ] && printf '{}\n'
  exit 0
fi

# For Antigravity, only enforce on normal turn completion (not errors/cancels/limits).
if [ "$MODE" = "antigravity" ]; then
  if printf '%s' "$INPUT" | grep -Eq '"terminationReason"[[:space:]]*:' && \
     ! printf '%s' "$INPUT" | grep -Eq '"terminationReason"[[:space:]]*:[[:space:]]*"NO_TOOL_CALL"'; then
    printf '{}\n'
    exit 0
  fi
fi

# Resolve repo root from this script's location.
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"

if [ -z "$REPO_ROOT" ]; then
  [ "$MODE" = "antigravity" ] && printf '{}\n'
  exit 0
fi

cd "$REPO_ROOT"

DIRTY="$(git status --porcelain 2>/dev/null || true)"
AHEAD="$(git rev-list --count '@{u}..HEAD' 2>/dev/null || echo 0)"

if [ -z "$DIRTY" ] && [ "${AHEAD:-0}" -eq 0 ]; then
  [ "$MODE" = "antigravity" ] && printf '{}\n'
  exit 0
fi

CHECK_NOTE=""
if [ -x "$REPO_ROOT/scripts/check.sh" ]; then
  CHECK_NOTE="Run scripts/check.sh first, then "
fi

if [ -n "$DIRTY" ] && [ "${AHEAD:-0}" -gt 0 ]; then
  REASON="${CHECK_NOTE}commit your uncommitted changes (Conventional Commit) and push ${AHEAD} unpushed commit(s) to origin/main."
elif [ -n "$DIRTY" ]; then
  REASON="${CHECK_NOTE}commit your uncommitted changes (Conventional Commit) and push to origin/main."
else
  REASON="Push your ${AHEAD} unpushed commit(s) to origin/main."
fi

if [ "$MODE" = "antigravity" ]; then
  printf '{"decision":"continue","reason":"%s"}\n' "$REASON"
  exit 0
else
  printf '%s\n' "$REASON" >&2
  exit 2
fi
