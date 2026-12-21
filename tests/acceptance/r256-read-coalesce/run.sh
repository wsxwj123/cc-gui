#!/usr/bin/env bash
# r256-read-coalesce 黑盒验收测试入口（24 条：R01-R08 / N01-N06 / T01-T10）
#
# 用法：
#   bash tests/acceptance/r256-read-coalesce/run.sh
#   bash tests/acceptance/r256-read-coalesce/run.sh --test-reporter=spec
#   bash tests/acceptance/r256-read-coalesce/run.sh tests/acceptance/r256-read-coalesce/read-capped.test.mjs
#
# 隔离：HOME / USERPROFILE / TMPDIR 全部指向 /tmp/r256.XXXXXX 并在 EXIT 彻底清理；
#       硬拒受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799；
#       绝不在 tests/acceptance/ 下创建任何持久化产物或 .artifacts 残余文件。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

# 防止外部传入受保护端口
for env_port_var in PORT API_PORT CGUI_TEST_API_PORT R256_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case " 6677 6689 6710 8788 8789 8798 8799 " in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

# 隔离临时目录（固定在 /tmp 下，不在仓库树中生成任何文件）
TMPBASE="/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
SHORT_ROOT="$(mktemp -d "$TMPBASE/r256.XXXXXX")"
if [ ! -d "$SHORT_ROOT" ] || [ -L "$SHORT_ROOT" ]; then
  echo "临时隔离目录不合规: $SHORT_ROOT" >&2
  exit 1
fi
ROOT="$SHORT_ROOT/run"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/tmp"

# 清理干扰环境变量，隔离网络代理与敏感凭证
for v in $(env | sed -n 's/^\(\(CLAUDE_CONFIG_DIR\|ANTHROPIC_\|CLAUDE_CODE_\)[A-Za-z0-9_]*\)=.*/\1/p'); do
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

# 区分用户是否显式传入了测试文件，以便透传 --test-reporter 等参数给 node --test
HAS_TEST_FILE=0
for arg in "$@"; do
  case "$arg" in
    *.test.mjs|*.test.js|*.spec.mjs) HAS_TEST_FILE=1 ;;
  esac
done

DEFAULT_FILES=(
  "$SUITE/read-capped.test.mjs"
  "$SUITE/native-catalog-coalesce.test.mjs"
  "$SUITE/toggle-timeout-guard.test.mjs"
)

cd "$WORKTREE"
export HOME="$ROOT/home"
export USERPROFILE="$ROOT/home"
export TMPDIR="$ROOT/tmp"

if [ "$HAS_TEST_FILE" -eq 1 ]; then
  node --test --test-concurrency=1 "$@"
else
  node --test --test-concurrency=1 "$@" "${DEFAULT_FILES[@]}"
fi
rc=$?
exit "$rc"
