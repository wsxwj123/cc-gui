#!/usr/bin/env bash
# r63-npm 验收套件:npm 分发通道(包结构、平台分包、组装脚本报错、启动器、安装与版本判断、锁与运行中检测、
# CI 工作流、更新检查接口),t01–t14。
#   bash tests/acceptance/r63-npm/run.sh
#   只跑一个文件:node tests/acceptance/r63-npm/t09-install-happy.mjs
# 执行 run-all.mjs:逐个跑 t*.mjs,末尾「共 N 个测试文件,失败 M 个」;有失败时退出码非 0。
# 会写盘的用例把子进程 HOME 指到临时目录,前后核对真实 ~/Applications 与 ~/.claude-gui 没被动过。
# t14 要请求一个正在运行的 CC-GUI(CGUI_BASE;用例自己的默认值是 http://127.0.0.1:6677,即本机正式版)。
# 为了不碰受保护端口,本脚本把 CGUI_BASE 默认设成连不上的 http://127.0.0.1:9,t14 因此整体跳过;
# 要测 t14,另起一个不在受保护端口上的实例,再设 CGUI_BASE 指向它。
# 第二层:在 macOS 上再用 sandbox-exec 拒绝连接 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799;
# 调用方已经在 sandbox-exec 里时无法再套一层,这时直接运行。
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SUITE_DIR/../../.." || exit 1
NODE="${NODE:-$(command -v node)}"
export CGUI_BASE="${CGUI_BASE:-http://127.0.0.1:9}"

if [ -x /usr/bin/sandbox-exec ]; then
  SB="$(mktemp "${TMPDIR:-/tmp}/r63-npm-sb-XXXXXX")" || exit 1
  trap 'rm -f "$SB"' EXIT
  {
    echo '(version 1)'
    echo '(allow default)'
    for port in 6677 6689 6710 8788 8789 8798 8799; do
      echo "(deny network-outbound (remote ip \"*:$port\"))"
    done
  } > "$SB"
  if /usr/bin/sandbox-exec -f "$SB" /usr/bin/true 2>/dev/null; then
    /usr/bin/sandbox-exec -f "$SB" "$NODE" "$SUITE_DIR/run-all.mjs"
    exit $?
  fi
  echo "[r63-npm] 已在沙箱里运行,不再套一层(t14 仍指向 $CGUI_BASE)" >&2
fi
"$NODE" "$SUITE_DIR/run-all.mjs"
