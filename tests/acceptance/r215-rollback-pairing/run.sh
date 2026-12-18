#!/usr/bin/env bash
# r215-rollback-pairing 验收套件:一条命令跑完,自己起隔离后端,跑完只按记录的 pid 结束自己起的进程。
#
#   bash tests/acceptance/r215-rollback-pairing/run.sh                       # 全量(接口黑盒 + 续接 + 转换代理)
#   bash tests/acceptance/r215-rollback-pairing/run.sh path/to/api.test.mjs  # 只跑指定文件(参数都是 *.test.mjs 文件路径)
#   bash tests/acceptance/r215-rollback-pairing/run.sh --collect             # 只检查用例能否被完整收集(不起后端、不跑用例)
#
# 端口:后端 6915、假上游 6916(写死;启动前 lsof 确认空闲,被占就退出,不去抢)。硬拒 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
# 隔离:家目录与工作区都在系统临时目录的物理路径下(不在项目目录树下:真实命令行会读上级目录里的私有说明文件);
#       后端 HOME / USERPROFILE / CU_TEST_HOME 指向该家目录,后端外面套沙箱(默认禁出站,只放行后端端口);
#       真实命令行由 resume.test.mjs 在 strict.sb 沙箱里起(默认禁出站,只放行假上游端口 6916),env -i 级别的干净环境。
# 需要真实命令行(claude)与 sandbox-exec;找不到会让续接用例失败并写明「环境不满足」,不会静默通过。
# 本套件不要和别的验收套件同时运行,也不要同时跑两份。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
BPORT=6915
UPORT=6916

if [ "${1:-}" = "--collect" ]; then
  # 收集检查:逐个文件加载、统计登记的用例数,不执行用例体(node --test 的名称过滤给一个匹配不到的名字)。
  for f in "$SUITE"/*.test.mjs; do
    n=$(grep -cE "^test\(" "$f")
    out=$(R215_COLLECT_ONLY=1 R215_ROOT=/nonexistent-collect-only node --test --test-name-pattern='^__r215_collect_nothing__$' "$f" 2>&1) || { echo "加载失败: $f"; echo "$out" | head -20; exit 1; }
    echo "$(basename "$f"): 登记用例 $n 条,可被收集"
  done
  exit 0
fi

for p in "$BPORT" "$UPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用,不抢,退出" >&2; exit 1; }
done
for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

mkdir -p "$ART"
TMPREAL="$(node -e 'const fs=require("fs"),os=require("os");process.stdout.write(fs.realpathSync(os.tmpdir()))')"
ROOT="$(mktemp -d "$TMPREAL/r215-rollback-pairing.XXXXXX")"
ROOT="$(cd "$ROOT" && pwd -P)"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ROOT/ws" "$ROOT/tmp"
printf '{ "model": "claude-opus-4-6" }\n' > "$ROOT/home/.claude/settings.json"
# r249c:后端第一次启动前,把测试工作区登记为已信任(隔离家目录的 .claude.json;后端用真实命令行的 workspace-trust 读这份记录)
node --input-type=module -e 'const m = await import(process.argv[1]); m.pretrustWorkspace(process.argv[2], process.argv[3]);' "$SUITE/../pretrust.mjs" "$ROOT/home" "$ROOT/ws"
echo "$ROOT" > "$ART/last-root"
PIDFILE="$ART/pids"; : > "$PIDFILE"
cat > "$ART/sandbox.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:$BPORT"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF

cleanup() {
  local name pid i alive
  [ -f "$PIDFILE" ] || return 0
  while read -r name pid; do [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true; done < "$PIDFILE"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    alive=0
    while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi; done < "$PIDFILE"
    [ "$alive" = 0 ] && break
    perl -e 'select(undef,undef,undef,0.5)'
  done
  while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi; done < "$PIDFILE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$ROOT"
env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" TMPDIR="$ROOT/tmp/" CGUI_DISABLE_FILE_WATCHER=1 \
  nohup sandbox-exec -f "$ART/sandbox.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" > "$ROOT/server.stdout.log" 2> "$ROOT/server.stderr.log" &
echo "backend $!" >> "$PIDFILE"
for _ in $(seq 1 60); do curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null && break; perl -e 'select(undef,undef,undef,0.5)'; done
curl -sf -m 2 "http://127.0.0.1:$BPORT/api/health" >/dev/null || { echo "后端起不来(端口 $BPORT):看 $ROOT/server.stderr.log" >&2; exit 1; }
echo "[R215] 隔离后端就绪 127.0.0.1:$BPORT;数据根 $ROOT"

if [ "$#" -gt 0 ]; then FILES=("$@"); else FILES=("$SUITE"/*.test.mjs); fi
cd "$WORKTREE"
R215_ROOT="$ROOT" HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" TMPDIR="$ROOT/tmp/" \
  node --test --test-concurrency=1 "${FILES[@]}"
rc=$?
echo "R215-EXIT $rc(后端 stderr 里 [history-op] 行见 $ROOT/server.stderr.log)"
exit "$rc"
