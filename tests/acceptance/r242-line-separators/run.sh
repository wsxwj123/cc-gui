#!/usr/bin/env bash
# 一条命令跑整套 r242-line-separators:
#   bash tests/acceptance/r242-line-separators/run.sh
# 端口:后端 7791,假上游 7792(第 10 条用);任一被占就报错退出,不结束别人的进程。
# 后端、临时家目录、会话文件、假上游全部由测试文件自己创建与清理(只删自己 mkdtemp 建的目录);后端只按自己记录的 pid 结束。
# 6b 回退预览用 r217 套件的假命令行(PATH 最前面挂薄壳),不用真实命令行。
# 第 10 条要真实命令行 claude 与 /usr/bin/sandbox-exec(只放行本机 7792);可用 R242_CLAUDE_BIN 指定命令行。
set -uo pipefail
SUITE="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE/../../.." && pwd)"
for p in 7791 7792; do
  if [ -n "$(lsof -nP -iTCP:"$p" -sTCP:LISTEN -t 2>/dev/null || true)" ]; then echo "端口 $p 已被占用,不抢,退出" >&2; exit 1; fi
done
for v in $(env | sed -n 's/^\(ANTHROPIC_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
unset CGUI_ENABLE_LOCAL_ROUTES CLAUDE_CODE_OAUTH_TOKEN || true
cd "$WORKTREE" || exit 1
# 两个文件共用端口 7791,按顺序各跑一遍(node --test 默认并行,不能同时跑);任一有失败则整体退出码非 0
rc=0
for f in r242.test.mjs r242-rewind.test.mjs; do
  R242_REPO="$WORKTREE" R242_PORT=7791 R242_UP_PORT=7792 node --test --test-timeout=280000 "$@" "$SUITE/$f" || rc=1
done
exit $rc
