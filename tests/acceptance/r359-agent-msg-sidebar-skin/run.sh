#!/usr/bin/env bash
# r359-agent-msg-sidebar-skin 纯黑盒验收一键入口（T01–T04）
# 端口硬隔离：独占端口段 6871–6879
set -euo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

resolve_main_repo() {
  local common_dir
  common_dir="$(git -C "$WORKTREE" rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$common_dir" ]; then
    case "$common_dir" in
      /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
      *) common_dir="$WORKTREE/$common_dir" ;;
    esac
    if [ -d "$common_dir" ]; then
      (cd "$common_dir" && cd .. && pwd)
      return 0
    fi
  fi
  printf '%s\n' "$WORKTREE"
}
MAIN_REPO="$(resolve_main_repo)"

LIST_ONLY=0
FILTER_PATTERN=""
EXTRA_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l)
      LIST_ONLY=1
      shift
      ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "错误: --filter 缺少参数" >&2
        exit 2
      fi
      FILTER_PATTERN="$2"
      shift 2
      ;;
    --filter=*)
      FILTER_PATTERN="${1#--filter=}"
      if [ -z "$FILTER_PATTERN" ]; then
        echo "错误: --filter 缺少参数" >&2
        exit 2
      fi
      shift
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

BROWSER="${R359_BROWSER:-chromium}"
PW_RESULTS="$MAIN_REPO/.devflow/pw-results-r359/test-output"
mkdir -p "$PW_RESULTS"

PIDFILE="$(mktemp "${TMPDIR:-/tmp}/cgui-r359-pids.XXXXXX")"
export R359_PIDFILE="$PIDFILE"

cleanup() {
  if [ -f "$PIDFILE" ]; then
    local line pid
    while IFS= read -r line || [ -n "$line" ]; do
      pid="${line##* }"
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      [ "$pid" -gt 1 ] 2>/dev/null || continue
      kill -0 "$pid" 2>/dev/null && kill -TERM "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    sleep 0.3
    while IFS= read -r line || [ -n "$line" ]; do
      pid="${line##* }"
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      [ "$pid" -gt 1 ] 2>/dev/null || continue
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    rm -f "$PIDFILE"
  fi
}
trap cleanup EXIT INT TERM

if [ "$LIST_ONLY" -eq 0 ]; then
  if [ ! -f "$WORKTREE/client/dist/index.html" ] || [ "${R359_FORCE_BUILD:-0}" = "1" ]; then
    (cd "$WORKTREE/client" && npx vite build >/dev/null)
  fi
fi

CMD=(npx playwright test --config "$SUITE/playwright.config.mjs" --output "$PW_RESULTS")
if [ "$LIST_ONLY" -eq 1 ]; then CMD+=(--list); fi
if [ -n "$FILTER_PATTERN" ]; then CMD+=(-g "$FILTER_PATTERN"); fi
if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then CMD+=("${EXTRA_ARGS[@]}"); fi

cd "$WORKTREE"
R359_BROWSER="$BROWSER" "${CMD[@]}"
