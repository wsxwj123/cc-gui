#!/usr/bin/env bash
# win-bat-chcp 验收套件:后端为 Windows 生成的安装脚本(.bat)在「@echo off」后紧跟「chcp 65001 >nul」(W1–W10),
# macOS / Linux 生成的脚本不变(P1、P2)。
#   bash tests/acceptance/win-bat-chcp/run.sh
# 用例把后端路由挂到本地 express(端口由系统分配),只经 HTTP 调用;靠 PATH 最前面的假 cmd / open / 终端截获启动参数,
# 再读生成的脚本字节。脚本写在系统临时目录。
# 输出:每条用例一行 + 末尾 tests / pass / fail 计数;有失败时退出码非 0。
# 设了 WIN_BAT_CHCP_JUNIT=<文件路径> 时,同时把 junit 报告写到该文件。
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SUITE_DIR/../../.." || exit 1
NODE="${NODE:-$(command -v node)}"

REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${WIN_BAT_CHCP_JUNIT:-}" ]; then
  REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$WIN_BAT_CHCP_JUNIT")
fi

exec "$NODE" --test --test-force-exit "${REPORTERS[@]}" "$@" "$SUITE_DIR/win-bat-chcp.test.mjs"
