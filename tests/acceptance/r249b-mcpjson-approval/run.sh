#!/usr/bin/env bash
# r249b .mcp.json 服务器逐个批准验收,一条命令:
#   bash tests/acceptance/r249b-mcpjson-approval/run.sh                 # 全量
#   bash .../run.sh -g 'T08'                                            # 额外参数原样转给 playwright
#   R249B_HOLD=1 bash .../run.sh                                         # 只起假上游与 dev server,不跑用例(调试用)
# 端口:后端 7871(由每条用例自己起停)、dev server 7872、假上游 7873;启动前确认空闲,被占就退出。
# 隔离:每条用例在系统临时目录的物理路径下建全新家目录(HOME / USERPROFILE 都指向它),后端与命令行都套 sandbox-exec(禁连受保护端口)。
# 收尾:只按自己记录的 pid 收进程。不要与别的验收套件同时跑。结果:.artifacts/results.json(playwright json 报告)与末尾计数。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
ART="$SUITE/.artifacts"
SB="$SUITE/fixtures/deny-protected-ports.sb"
for p in 7871 7872 7873; do
  [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ] || { echo "端口 $p 已被占用,不抢,退出" >&2; exit 1; }
done
mkdir -p "$ART"
: > "$ART/results.json"
export R249B_CLAUDE_REAL="$(command -v claude)"
[ -n "$R249B_CLAUDE_REAL" ] || { echo "PATH 里没有 claude" >&2; exit 1; }
for v in $(env | grep -oE '^(CU_ALLOW_|ANTHROPIC_|CLAUDE_CODE_)[A-Za-z0-9_]*'); do unset "$v"; done
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do
    [ -n "$p" ] || continue
    for c in $(pgrep -P "$p" 2>/dev/null); do kill "$c" 2>/dev/null || true; done
    kill "$p" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
wait_http() { for _ in $(seq 1 120); do curl -sf -m 2 --noproxy '*' "$1" >/dev/null && return 0; perl -e 'select(undef,undef,undef,0.5)'; done; return 1; }

( cd "$ART" && nohup node "$SUITE/fixtures/fake-upstream.mjs" 7873 "$ART" "$ART/upstream.log" > "$ART/upstream.out" 2>&1 & echo $! > "$ART/upstream.pid" )
PIDS+=("$(cat "$ART/upstream.pid")")
( cd "$WORKTREE/client" && nohup node "$WORKTREE/client/node_modules/vite/bin/vite.js" --config "$SUITE/vite.dev.config.mjs" > "$ART/vite.log" 2>&1 & echo $! > "$ART/vite.pid" )
PIDS+=("$(cat "$ART/vite.pid")")
wait_http "http://127.0.0.1:7872/" || { echo "dev server 没起来:看 $ART/vite.log" >&2; exit 1; }
echo "[r249b] 假上游 7873、dev server 7872 就绪"
if [ -n "${R249B_HOLD:-}" ]; then while :; do perl -e 'select(undef,undef,undef,2)'; done; fi

cd "$WORKTREE"
npx playwright test -c "$SUITE/playwright.config.mjs" "$@"
rc=$?
node -e '
const fs=require("fs");let r;try{r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{console.log("[r249b] 没有 json 报告");process.exit(0)}
const s=r.stats||{};console.log(`[r249b] 通过 ${s.expected||0} / 失败 ${(s.unexpected||0)} / 跳过 ${s.skipped||0} / 不稳 ${s.flaky||0}`);
' "$ART/results.json" || true
echo "R249B-EXIT $rc"
exit "$rc"
