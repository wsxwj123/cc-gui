#!/usr/bin/env bash
# r237-effort-native 验收套件,一条命令:
#   bash tests/acceptance/r237-effort-native/run.sh                                  # 全量(阶段一 effort.test.mjs + 阶段二 reject.test.mjs)
#   bash tests/acceptance/r237-effort-native/run.sh --test-name-pattern='行为1'       # 额外参数原样转给 node --test
# 环境变量 R237_JUNIT:设了就同时把 junit 报告写到该路径前缀(各阶段加 -1 / -2 后缀)。
# 阶段一:真实命令行直接由后端起;阶段二:PATH 最前面放一层薄壳(claude-wrapper.mjs),拒绝/吞掉「思考强度热切」控制请求,其余透传给真实命令行。
# 端口:后端 7771、假上游 7772(写死;启动前 lsof 确认空闲,被占就退出)。硬拒 6677 6689 6710 8788 8789 8798 8799;不连 7890 / 7897。
# 隔离:家目录与临时目录都在系统临时目录的物理路径下(不在项目目录树下);后端连同它起的真实命令行一起套 sandbox-exec,
#       默认禁一切出站,只放行本机假上游端口 7772 与后端端口 7771。
# 收尾:只按记录的 pid 结束自己起的后端;另按「本次运行专属标记」结束用例造出的后台 sleep;不删任何目录(留给系统清理)。不要和别的验收套件同时跑,也不要同时跑两份。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd -P)"
WORKTREE="$(cd "$SUITE/../../.." && pwd -P)"
BPORT=7771
UPORT=7772
CLAUDE_BIN="${R237_CLAUDE_BIN:-/Users/wsxwj/.npm-global/bin/claude}"

for p in "$BPORT" "$UPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 7890 7897 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用,不抢,退出" >&2; exit 1; }
done
[ -x "$CLAUDE_BIN" ] || { echo "环境不满足:找不到真实命令行 $CLAUDE_BIN" >&2; exit 1; }
[ -x /usr/bin/sandbox-exec ] || { echo "环境不满足:没有 sandbox-exec,拒绝裸跑真实命令行" >&2; exit 1; }
for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

NODE_BIN="$(command -v node)"
TMPREAL="$("$NODE_BIN" -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
ROOT="$(mktemp -d "$TMPREAL/r237-effort-native.XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/ws" "$ROOT/tmp" "$ROOT/wrapbin"
# 后端起命令行时的环境取自家目录 settings.json 的 env;permissions.allow 放行 Bash(后台命令用例要自动执行)。
cat > "$ROOT/home/.claude/settings.json" <<STEOF
{ "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:$UPORT", "ANTHROPIC_API_KEY": "sk-ant-fake-r237", "DISABLE_AUTOUPDATER": "1" }, "permissions": { "allow": ["Bash"] } }
STEOF
cat > "$ROOT/sandbox.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$UPORT"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF
cat > "$ROOT/wrapbin/claude" <<WREOF
#!/bin/bash
export R237_ROOT="$ROOT" R237_REAL_CLAUDE="$CLAUDE_BIN"
exec "$NODE_BIN" "$SUITE/claude-wrapper.mjs" "\$@"
WREOF
chmod +x "$ROOT/wrapbin/claude"
echo pass > "$ROOT/wrapper-mode"

BACKEND_PID=""
stop_backend() {
  if [ -n "$BACKEND_PID" ]; then
    kill "$BACKEND_PID" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$BACKEND_PID" 2>/dev/null || break; perl -e 'select(undef,undef,undef,0.5)'; done
    kill -0 "$BACKEND_PID" 2>/dev/null && kill -9 "$BACKEND_PID" 2>/dev/null || true
    BACKEND_PID=""
  fi
  # 用例造出的后台 sleep:命令行里带本次运行专属标记,只按这个标记结束
  for p in $(pgrep -f "r237bg-$(basename "$ROOT")" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
}
trap stop_backend EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

start_backend() { # $1 = 额外放在 PATH 最前面的目录(可空)
  local extra="$1"
  cd "$ROOT"
  env HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" TMPDIR="$ROOT/tmp/" CGUI_DISABLE_FILE_WATCHER=1 \
    PATH="${extra:+$extra:}$(dirname "$CLAUDE_BIN"):$(dirname "$NODE_BIN"):/usr/bin:/bin:/usr/sbin:/sbin" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:$UPORT" ANTHROPIC_API_KEY="sk-ant-fake-r237" DISABLE_AUTOUPDATER=1 \
    nohup sandbox-exec -f "$ROOT/sandbox.sb" "$NODE_BIN" --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" >> "$ROOT/server.stdout.log" 2>> "$ROOT/server.stderr.log" &
  BACKEND_PID=$!
  for _ in $(seq 1 60); do curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
  curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.stderr.log" >&2; return 1; }
  echo "[R237] 隔离后端就绪 127.0.0.1:$BPORT(pid $BACKEND_PID;PATH 前缀 ${extra:-无});数据根 $ROOT"
}

run_phase() { # $1 = 阶段号  $2 = 测试文件  其余 = 额外参数
  local n="$1" file="$2"; shift 2
  local reporters=(--test-reporter=spec --test-reporter-destination=stdout)
  if [ -n "${R237_JUNIT:-}" ]; then reporters+=(--test-reporter=junit "--test-reporter-destination=${R237_JUNIT}-$n"); fi
  cd "$WORKTREE"
  R237_ROOT="$ROOT" HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" TMPDIR="$ROOT/tmp/" \
    "$NODE_BIN" --test --test-concurrency=1 "${reporters[@]}" "$@" "$SUITE/$file"
}

rc_all=0
start_backend "" || exit 1
run_phase 1 effort.test.mjs "$@"; rc1=$?
stop_backend
start_backend "$ROOT/wrapbin" || exit 1
run_phase 2 reject.test.mjs "$@"; rc2=$?
[ "$rc1" -ne 0 ] && rc_all="$rc1"; [ "$rc2" -ne 0 ] && rc_all="$rc2"
echo "[R237] 阶段一退出码 $rc1,阶段二退出码 $rc2(后端日志 $ROOT/server.stderr.log)"
exit "$rc_all"
