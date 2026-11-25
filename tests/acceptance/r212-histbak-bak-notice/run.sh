#!/usr/bin/env bash
# 一条命令跑整套 r212(设置「存储清理」删除前写明其中有几份 .jsonl.bak):
#   bash tests/acceptance/r212-histbak-bak-notice/run.sh              # 全量(B1–B5)
#   bash tests/acceptance/r212-histbak-bak-notice/run.sh -g B3        # 额外参数原样转给 playwright
# 隔离后端:端口 6909(开发服务器 6910),自动清理首轮延迟 2147483647 ms(用例期间不会自己清)。
# 隔离:HOME 与 USERPROFILE 都指到 .artifacts/runtime-data/home;后端带 tests/unit/q8-helpers/cu-preload.mjs,CU_TEST_HOME 指向同一处;
#       PATH 最前面挂假 claude;ANTHROPIC_* / CU_ALLOW_* / CLAUDE_CODE_* / CGUI_HISTBAK_* 与代理变量一律剥掉;文件监听关闭;
#       sandbox-exec 挡一切对外网络(只放行本机后端端口)与 /usr/bin/security。
# 收尾:只按 .artifacts/pids 里记录的 pid 结束进程,不 pkill、不按端口或进程名杀。
# 本套件不要和别的验收套件同时运行,也不要同时跑两份。
set -uo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
ART="$SUITE/.artifacts"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"
APORT=6909
VPORT=6910
for p in "$APORT" "$VPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用(lsof 查到监听者),不抢,退出" >&2; exit 1; }
done

for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_|CGUI_HISTBAK_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost

# 套件自己的 .artifacts 是可重建的临时目录:每次从干净状态开始(只删这一个固定子目录,且先确认路径形态)
case "$ART" in */tests/acceptance/r212-histbak-bak-notice/.artifacts) rm -rf "$ROOT" "$ART/playwright";; *) echo "路径异常,退出" >&2; exit 1;; esac
mkdir -p "$ART" "$ROOT"
cat > "$ART/sandbox-A.sb" <<SBEOF
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:${APORT}"))
(deny process-exec (literal "/usr/bin/security"))
SBEOF
: > "$PIDFILE"

cleanup() {
  local name pid i alive
  [ -f "$PIDFILE" ] || return 0
  while read -r name pid; do [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true; done < "$PIDFILE"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    alive=0
    while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi; done < "$PIDFILE"
    [ "$alive" = 0 ] && break
    sleep 0.5
  done
  while read -r name pid; do if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi; done < "$PIDFILE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

node "$SUITE/helpers/fixtures.mjs" >/dev/null || { echo "夹具生成失败" >&2; exit 1; }

HOME_DIR="$ROOT/home"
cd "$ROOT"
env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN \
  HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" CU_TEST_HOME="$HOME_DIR" PORT="$APORT" PATH="$ART/fakebin:$PATH" \
  CGUI_FAKE_CLAUDE_DIR="$HOME_DIR/fake-claude" CGUI_DISABLE_FILE_WATCHER=1 CGUI_HISTBAK_SWEEP_DELAY_MS=2147483647 \
  nohup sandbox-exec -f "$ART/sandbox-A.sb" node --import "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs" "$WORKTREE/server/index.js" \
  > "$ROOT/server.stdout.log" 2> "$ROOT/server.stderr.log" &
echo "backend $!" >> "$PIDFILE"
for _ in $(seq 1 60); do curl -sf -m 2 "http://127.0.0.1:$APORT/api/health" >/dev/null && break; sleep 0.5; done
curl -sf -m 2 "http://127.0.0.1:$APORT/api/health" >/dev/null || { echo "后端起不来(端口 $APORT):看 $ROOT/server.*.log" >&2; exit 1; }

cd "$WORKTREE/client"
env HOME="$HOME_DIR" USERPROFILE="$HOME_DIR" R212_BACKEND_PORT="$APORT" \
  nohup node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" --host 127.0.0.1 --port "$VPORT" --strictPort > "$ROOT/vite.log" 2>&1 &
echo "vite $!" >> "$PIDFILE"
cd "$WORKTREE"
for _ in $(seq 1 120); do curl -sf -m 3 "http://127.0.0.1:$VPORT/" >/dev/null && break; sleep 0.5; done
curl -sf -m 3 "http://127.0.0.1:$VPORT/" >/dev/null || { echo "Vite 起不来(端口 $VPORT):看 $ROOT/vite.log" >&2; exit 1; }

echo "[R212] 后端=$APORT 页面 http://127.0.0.1:$VPORT(数据根 $ROOT)"
set +e
BASE_URL="http://127.0.0.1:$VPORT" R212_BACKEND_URL="http://127.0.0.1:$APORT" npx playwright test -c "$SUITE/playwright.config.mjs" --pass-with-no-tests "$@"
rc=$?
echo "R212-EXIT rc=$rc"
exit "$rc"
