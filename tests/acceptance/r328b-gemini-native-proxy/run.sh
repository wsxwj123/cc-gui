#!/usr/bin/env bash
# r328b-gemini-native-proxy 黑盒验收测试入口（29 条：T01–T29）
#
# 用法：
#   bash tests/acceptance/r328b-gemini-native-proxy/run.sh --list
#   bash tests/acceptance/r328b-gemini-native-proxy/run.sh
#   bash tests/acceptance/r328b-gemini-native-proxy/run.sh --filter T15
#   bash tests/acceptance/r328b-gemini-native-proxy/run.sh --test-name-pattern=T20
#   bash tests/acceptance/r328b-gemini-native-proxy/run.sh tests/acceptance/r328b-gemini-native-proxy/01-lifecycle-ports-and-crud.test.mjs
#
# 隔离：HOME / USERPROFILE / TMPDIR 全部指向独立目录 /private/var/tmp/cgui-r328b-*；
#       所有动态端口严格限制在 6741–6769，硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799；
#       不在 tests/acceptance/ 内留存任何日志、临时配置或产物。
set -uo pipefail
umask 077

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"

DEFAULT_FILES=(
  "$SUITE/01-lifecycle-ports-and-crud.test.mjs"
  "$SUITE/02-protocol-and-schema.test.mjs"
  "$SUITE/03-thought-signature-and-thinking.test.mjs"
  "$SUITE/04-auth-failover-and-degrade.test.mjs"
  "$SUITE/05-models-test-count-and-prefs.test.mjs"
)

# 解析 --list / --filter 参数
LIST_ONLY=0
NODE_ARGS=()
HAS_TEST_FILE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --list|-l)
      LIST_ONLY=1
      shift
      ;;
    --filter)
      if [ $# -lt 2 ]; then
        echo "--filter 需要提供匹配模式" >&2
        exit 2
      fi
      NODE_ARGS+=("--test-name-pattern=$2")
      shift 2
      ;;
    --filter=*)
      NODE_ARGS+=("--test-name-pattern=${1#--filter=}")
      shift
      ;;
    *.test.mjs|*.test.js|*.spec.mjs)
      HAS_TEST_FILE=1
      NODE_ARGS+=("$1")
      shift
      ;;
    *)
      NODE_ARGS+=("$1")
      shift
      ;;
  esac
done

if [ "$LIST_ONLY" -eq 1 ]; then
  node -e '
    const fs = require("fs"), path = require("path");
    let count = 0;
    for (const file of process.argv.slice(1)) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.basename(file);
      for (const m of text.matchAll(/^test\(\s*([\x27"])(.+?)\1\s*,/gm)) {
        count += 1;
        console.log(`${String(count).padStart(2, "0")}. [${rel}] ${m[2]}`);
      }
    }
    console.log(`Total: ${count} acceptance cases`);
  ' "${DEFAULT_FILES[@]}"
  exit 0
fi

PROTECTED_PORTS=" 6677 6689 6710 8788 8789 8790 8798 8799 "
for env_port_var in PORT CGUI_PORT API_PORT OPENAI_PROXY_PORT ANTHROPIC_PROXY_PORT GEMINI_PROXY_PORT CGUI_GEMINI_PROXY_PORT PROXY_PORT; do
  val="${!env_port_var:-}"
  if [ -n "$val" ]; then
    case "$PROTECTED_PORTS" in
      *" $val "*) echo "拒绝受保护端口 $env_port_var=$val" >&2; exit 1 ;;
    esac
  fi
done

TMPBASE="/private/var/tmp"
if [ ! -d "$TMPBASE" ] || [ ! -w "$TMPBASE" ]; then
  TMPBASE="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
fi
RUN_ROOT="$(mktemp -d "$TMPBASE/cgui-r328b-XXXXXX")"
if [ ! -d "$RUN_ROOT" ] || [ -L "$RUN_ROOT" ]; then
  echo "临时隔离目录不合规: $RUN_ROOT" >&2
  exit 1
fi
mkdir -p "$RUN_ROOT/home/.claude" "$RUN_ROOT/home/.claude-gui" "$RUN_ROOT/tmp"
PIDFILE="$RUN_ROOT/pids.$$"
: > "$PIDFILE"

# 清理干扰环境变量、宿主代理与敏感凭证
for v in $(env | sed -n 's/^\(\(ANTHROPIC_\|CLAUDE_CODE_\|CGUI_PROXY_\|CGUI_GEMINI_\|GEMINI_PROXY_\|OPENAI_API_KEY\)[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$v"
done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy NODE_USE_ENV_PROXY NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS CGUI_TAURI
export NO_PROXY="127.0.0.1,localhost,::1"
export no_proxy="127.0.0.1,localhost,::1"

cleanup() {
  local _name pid i alive
  if [ -f "$PIDFILE" ]; then
    while read -r _name pid; do
      [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
    done < "$PIDFILE"
    for i in 1 2 3 4 5 6 7 8; do
      alive=0
      while read -r _name pid; do
        if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done < "$PIDFILE"
      [ "$alive" = 0 ] && break
      sleep 0.25
    done
    while read -r _name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    done < "$PIDFILE"
  fi
  node -e 'for (const p of process.argv.slice(1)) { try { require("fs").rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {} }' "$RUN_ROOT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$WORKTREE"
export HOME="$RUN_ROOT/home"
export USERPROFILE="$RUN_ROOT/home"
export TMPDIR="$RUN_ROOT/tmp"
export R328B_RUN_ROOT="$RUN_ROOT"
export R328B_PIDFILE="$PIDFILE"
export R328B_WORKTREE="$WORKTREE"

if [ "$HAS_TEST_FILE" -eq 1 ]; then
  node --test --test-force-exit --test-concurrency=1 "${NODE_ARGS[@]}"
else
  node --test --test-force-exit --test-concurrency=1 "${NODE_ARGS[@]}" "${DEFAULT_FILES[@]}"
fi
rc=$?
exit "$rc"
