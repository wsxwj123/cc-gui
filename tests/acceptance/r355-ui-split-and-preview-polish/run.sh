#!/usr/bin/env bash
# r355-ui-split-and-preview-polish 纯黑盒验收测试一键入口（T01–T07，覆盖 R355-01..R355-14）
# 端口硬隔离：独占端口段 6841–6859，绝不触碰 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799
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

BROWSER="${R355_BROWSER:-chromium}"
PW_RESULTS="$MAIN_REPO/.devflow/pw-results-r355/test-output"
mkdir -p "$PW_RESULTS"

PIDFILE="$(mktemp "${TMPDIR:-/tmp}/cgui-r355-pids.XXXXXX")"
export R355_PIDFILE="$PIDFILE"

cleanup() {
  if [ -f "$PIDFILE" ]; then
    local line pid
    while IFS= read -r line || [ -n "$line" ]; do
      pid="${line##* }"
      case "$pid" in
        ''|*[!0-9]*) continue ;;
      esac
      [ "$pid" -gt 1 ] 2>/dev/null || continue
      if kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
      fi
    done < "$PIDFILE"
    sleep 0.3
    while IFS= read -r line || [ -n "$line" ]; do
      pid="${line##* }"
      case "$pid" in
        ''|*[!0-9]*) continue ;;
      esac
      [ "$pid" -gt 1 ] 2>/dev/null || continue
      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || true
      fi
    done < "$PIDFILE"
    rm -f "$PIDFILE"
  fi
}
trap cleanup EXIT INT TERM

if [ "$LIST_ONLY" -eq 0 ]; then
  if [ ! -f "$WORKTREE/client/dist/index.html" ] || [ "${R355_FORCE_BUILD:-0}" = "1" ]; then
    (cd "$WORKTREE/client" && npx vite build >/dev/null)
  fi
fi

CMD=(npx playwright test --config "$SUITE/playwright.config.mjs" --output "$PW_RESULTS")
if [ "$LIST_ONLY" -eq 1 ]; then
  CMD+=(--list)
fi
if [ -n "$FILTER_PATTERN" ]; then
  CMD+=(-g "$FILTER_PATTERN")
fi
if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
  CMD+=("${EXTRA_ARGS[@]}")
fi

cd "$WORKTREE"
R355_BROWSER="$BROWSER" "${CMD[@]}"
