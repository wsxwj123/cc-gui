#!/usr/bin/env bash
# r254-perm-hardening 黑盒契约验收测试入口（25 条：T01–T25）
#
# 用法：
#   bash tests/acceptance/r254-perm-hardening/run.sh
#   bash tests/acceptance/r254-perm-hardening/run.sh --test-reporter=spec
#   bash tests/acceptance/r254-perm-hardening/run.sh tests/acceptance/r254-perm-hardening/powershell-nested.test.mjs
#
# 隔离：HOME / USERPROFILE / TMPDIR 全部指向独立短临时目录 /tmp/r254.XXXXXX，
#       退出时彻底清理，不在 tests/acceptance/ 下产生任何持久化产物或 .artifacts 残余。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

TMPBASE="/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
SHORT_ROOT="$(mktemp -d "$TMPBASE/r254.XXXXXX")"
if [ ! -d "$SHORT_ROOT" ] || [ -L "$SHORT_ROOT" ]; then
  echo "临时隔离目录不合规: $SHORT_ROOT" >&2
  exit 1
fi
ROOT="$SHORT_ROOT/run"
mkdir -p "$ROOT/home" "$ROOT/tmp"

for v in $(env | sed -n 's/^\(\(CU_ALLOW_\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY="127.0.0.1,localhost"
export no_proxy="127.0.0.1,localhost"

cleanup() {
  node -e 'for (const p of process.argv.slice(1)) require("fs").rmSync(p, { recursive: true, force: true });' "$SHORT_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

HAS_TEST_FILE=0
for arg in "$@"; do
  case "$arg" in
    *.test.mjs|*.test.js|*.spec.mjs) HAS_TEST_FILE=1 ;;
  esac
done

DEFAULT_FILES=(
  "$SUITE/powershell-nested.test.mjs"
  "$SUITE/bash-find-split.test.mjs"
  "$SUITE/bash-regression.test.mjs"
  "$SUITE/boundaries-perf-env.test.mjs"
)

cd "$WORKTREE"
export HOME="$ROOT/home"
export USERPROFILE="$ROOT/home"
export TMPDIR="$ROOT/tmp"
export R254_WORKTREE="$WORKTREE"

if [ "$HAS_TEST_FILE" -eq 1 ]; then
  node --test --test-concurrency=1 "$@"
else
  node --test --test-concurrency=1 "$@" "${DEFAULT_FILES[@]}"
fi
rc=$?
exit "$rc"
