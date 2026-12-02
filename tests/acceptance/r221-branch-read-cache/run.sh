#!/usr/bin/env bash
# 一条命令跑整套 r221-branch-read-cache:
#   bash tests/acceptance/r221-branch-read-cache/run.sh
# 端口 6935(被占则用 6936,都被占就报错退出,不结束别人的进程)。
# 后端、临时家目录、会话文件全部由测试文件自己创建与清理(只删自己 mkdtemp 建的目录);后端只按自己记录的 pid 结束。
# 环境变量 R221_B3_MB 可调 B3 大文件大小(默认 135,单位 MB;R221_B3_REPEAT 调单条消息大小)。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
PORT=""
for p in 6935 6936; do
  if [ -z "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ]; then PORT="$p"; break; fi
  echo "端口 $p 已被占用,不抢" >&2
done
[ -n "$PORT" ] || { echo "6935 与 6936 都被占用,退出" >&2; exit 1; }
cd "$WORKTREE" || exit 1
R221_REPO="$WORKTREE" R221_PORT="$PORT" exec node --test --test-timeout=280000 "$SUITE/r221.test.mjs"
