#!/usr/bin/env bash
# r253-pure-decode-tps 黑盒验收套件启动入口：
#   bash tests/acceptance/r253-pure-decode-tps/run.sh           # 全量 25 条
#   bash tests/acceptance/r253-pure-decode-tps/run.sh -g T01    # 透传参数给 playwright
#
# 安全与隔离约定：
# - 仅在 7800-7999（回退 6700-6999）探测空闲端口，硬拒 6677/6689/6710/8788/8789/8798/8799；
# - HOME / USERPROFILE / CU_TEST_HOME 全部隔离到本套件 .artifacts/runtime-data/home；
# - 后端运行于 sandbox-exec（封锁外网、受保护端口及钥匙串），且预加载 no-outbound 与 cu-preload；
# - 退出时仅按 .artifacts/pids 自记录 PID 清理，绝不 pkill 或按端口批量杀进程。
set -uo pipefail

SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
ROOT="$ART/runtime-data"
PIDFILE="$ART/pids"

# 清理上一次运行的运行时目录，保证每次全量复跑干净可重复
rm -rf "$ROOT" "$ART/fakebin" "$ART/vite-cache"
mkdir -p "$ROOT/home/.claude" "$ROOT/home/.claude-gui" "$ART"

# 在允许范围内动态挑选四个空闲端口（后端 / Vite / 隔离 OpenAI 代理 / 假 OpenAI 上游），硬拒受保护端口
PORTS="$(node -e '
const net = require("node:net");
const DENY = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);
const candidates = [];
for (let p = 7881; p <= 7990; p++) if (!DENY.has(p)) candidates.push(p);
for (let p = 6881; p <= 6990; p++) if (!DENY.has(p)) candidates.push(p);
function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}
(async () => {
  const picked = [];
  for (const p of candidates) {
    if (await canListen(p)) {
      picked.push(p);
      if (picked.length === 4) break;
    }
  }
  if (picked.length < 4) { process.exit(1); }
  console.log(picked.join(" "));
})();
')" || { echo "未能找到四个可用隔离端口" >&2; exit 1; }

read -r BPORT VPORT OAPORT UPORT <<< "$PORTS"

for p in "$BPORT" "$VPORT" "$OAPORT" "$UPORT"; do
  case " 6677 6689 6710 8788 8789 8798 8799 " in *" $p "*) echo "拒绝受保护端口 $p" >&2; exit 1;; esac
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用，退出" >&2; exit 1; }
done

for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*' || true); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy CGUI_TURN_METRICS_DIR CGUI_TAURI
export NO_PROXY="127.0.0.1,localhost"
export no_proxy="127.0.0.1,localhost"

SBPROFILE="$ART/sandbox.sb"
{
  echo '(version 1)'
  echo '(allow default)'
  echo '(deny network-outbound (remote ip "*:*"))'
  echo '(allow network-outbound (remote ip "localhost:*"))'
  for p in 6677 6689 6710 8788 8789 8798 8799; do
    echo "(deny network-outbound (remote ip \"*:$p\"))"
  done
  echo '(deny process-exec (literal "/usr/bin/security"))'
} > "$SBPROFILE"
sandbox-exec -f "$SBPROFILE" /usr/bin/true || { echo "sandbox-exec 不可用，退出" >&2; exit 1; }

node "$SUITE/helpers/fixtures.mjs" >/dev/null || { echo "夹具生成失败" >&2; exit 1; }
: > "$PIDFILE"

cleanup() {
  local name pid i alive
  [ -f "$PIDFILE" ] || return 0
  while read -r name pid; do [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true; done < "$PIDFILE"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    alive=0
    while read -r name pid; do
      if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then alive=1; fi
    done < "$PIDFILE"
    [ "$alive" = 0 ] && break
    sleep 0.4
  done
  while read -r name pid; do
    if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
  done < "$PIDFILE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

set -e
NOOUT_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/no-outbound.mjs")"
CUPRE_URL="$(node -e 'console.log(require("url").pathToFileURL(process.argv[1]).href)' "$WORKTREE/tests/unit/q8-helpers/cu-preload.mjs")"

cd "$ROOT"
# 启动隔离的 OpenAI 兼容转换代理进程（sandbox-exec 断外网并封受保护端口，上游仅连本套件本地回环 UPORT）
env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
  -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY \
  -u NODE_OPTIONS \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" \
  nohup sandbox-exec -f "$SBPROFILE" node --input-type=module -e '
    import path from "node:path";
    const [worktree, oaPort, upPort] = process.argv.slice(1);
    const mod = await import(path.join(worktree, "server", "services", "openai-proxy.js"));
    mod.setOpenAIUpstream({ baseURL: `http://127.0.0.1:${upPort}/v1`, apiKey: "sk-fake-r253-oa", model: "r253-oa-model" });
    await mod.startOpenAIProxy(Number(oaPort));
    console.log("R253_OA_PROXY_READY", oaPort);
  ' "$WORKTREE" "$OAPORT" "$UPORT" > "$ROOT/oa-proxy.log" 2>&1 &
echo "oaproxy $!" >> "$PIDFILE"

for _ in $(seq 1 40); do
  grep -q "R253_OA_PROXY_READY" "$ROOT/oa-proxy.log" 2>/dev/null && break
  sleep 0.25
done
grep -q "R253_OA_PROXY_READY" "$ROOT/oa-proxy.log" 2>/dev/null \
  || { echo "隔离 OpenAI 代理起不来(端口 $OAPORT)，查看 $ROOT/oa-proxy.log" >&2; tail -n 30 "$ROOT/oa-proxy.log" >&2 || true; exit 1; }

env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
  -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u ANTHROPIC_API_KEY \
  -u CLAUDE_CODE_OAUTH_TOKEN -u CGUI_TAURI -u CGUI_TURN_METRICS_DIR \
  HOME="$ROOT/home" USERPROFILE="$ROOT/home" CU_TEST_HOME="$ROOT/home" PORT="$BPORT" \
  PATH="$ART/fakebin:$PATH" \
  CGUI_FAKE_CLAUDE_DIR="$ROOT/home/fake-claude" \
  R253_OA_PROXY_URL="http://127.0.0.1:$OAPORT" \
  CGUI_DISABLE_FILE_WATCHER=1 CGUI_ENABLE_LOCAL_ROUTES=1 \
  NODE_OPTIONS="--import=$NOOUT_URL --import=$CUPRE_URL" \
  nohup sandbox-exec -f "$SBPROFILE" node "$WORKTREE/server/index.js" > "$ROOT/server.log" 2>&1 &
echo "backend $!" >> "$PIDFILE"

for _ in $(seq 1 60); do
  curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null && break
  sleep 0.4
done
curl -sf -m 2 --noproxy '*' "http://127.0.0.1:$BPORT/api/health" >/dev/null \
  || { echo "后端起不来(端口 $BPORT)，查看 $ROOT/server.log" >&2; tail -n 40 "$ROOT/server.log" >&2 || true; exit 1; }

cd "$WORKTREE/client"
env HOME="$ROOT/home" USERPROFILE="$ROOT/home" R253_BACKEND_PORT="$BPORT" \
  nohup node node_modules/vite/bin/vite.js --config "$SUITE/vite.isolated.config.mjs" \
    --host 127.0.0.1 --port "$VPORT" --strictPort > "$ROOT/vite.log" 2>&1 &
echo "vite $!" >> "$PIDFILE"

cd "$WORKTREE"
for _ in $(seq 1 120); do
  curl -sf -m 3 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null && break
  sleep 0.4
done
curl -sf -m 3 --noproxy '*' "http://127.0.0.1:$VPORT/" >/dev/null \
  || { echo "Vite 起不来(端口 $VPORT)，查看 $ROOT/vite.log" >&2; tail -n 40 "$ROOT/vite.log" >&2 || true; exit 1; }

BASE_URL="http://127.0.0.1:$VPORT"
BACKEND_URL="http://127.0.0.1:$BPORT"
echo "$BASE_URL" > "$ART/base-url"
echo "[R253] 隔离实例就绪: UI=$BASE_URL BACKEND=$BACKEND_URL HOME=$ROOT/home"

: > "$ART/results.json"
set +e
BASE_URL="$BASE_URL" R253_BACKEND_URL="$BACKEND_URL" R253_BACKEND_PORT="$BPORT" \
  R253_OA_PROXY_URL="http://127.0.0.1:$OAPORT" R253_OA_UPSTREAM_PORT="$UPORT" R253_HOME="$ROOT/home" \
  NO_PROXY="127.0.0.1,localhost" no_proxy="127.0.0.1,localhost" \
  npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
rc=$?
echo "R253-EXIT $rc"
exit "$rc"
