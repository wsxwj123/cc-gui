#!/usr/bin/env bash
# plugin-install 验收套件(r33,2026-08):在 GUI 里装插件的 22 条黑盒用例,覆盖默认插件载荷、超时、代理环境变量、
# 缓存、结构化错误、脱敏、第三方载荷。
#   bash tests/acceptance/plugin-install/run.sh
#   R33_RUN_NETWORK=1 bash tests/acceptance/plugin-install/run.sh    # 加上 3 条连真实插件市场的用例
#   R33_RUN_LONG=1 bash tests/acceptance/plugin-install/run.sh       # 加上 1 条 120 秒的超时用例
# 本脚本设好后端(R33_BACKEND_BIN / R33_BACKEND_ARGS / R33_BACKEND_CWD)与命令行(R33_CLI_BIN,默认取 PATH 上的 claude),
# 调用方已设的不覆盖。下面几项缺了的,相关用例记 TEST_INFRA 并跳过,不算失败:
#   - 命令行必须恰好是 2.1.240(写死在 public-host.mjs);版本不符时全部用例跳过。
#   - 离线载荷 R33_LOCAL_VALID_PAYLOAD_JSON / R33_SLOW_ADD_PAYLOAD_JSON / R33_ADD_FAILURE_PAYLOAD_JSON /
#     R33_INSTALL_FAILURE_PAYLOAD_JSON,可用 {{TEMP_ROOT}}、{{MARKETPLACE_DIR}} 两个占位。
#   - 取界面默认载荷的用例另需构建好的 client/dist、R33_PLAYWRIGHT_LOADER(Playwright 加载器)与 R33_CHROME_EXECUTABLE。
# 看结果以 pass / fail / skipped 三个计数为准:全部跳过时退出码也是 0。
# 设了 PLUGIN_INSTALL_JUNIT=<文件路径> 时,同时把 junit 报告写到该文件。
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SUITE_DIR/../../.." && pwd)"
cd "$WORKTREE" || exit 1
NODE="${NODE:-$(command -v node)}"

export R33_BACKEND_BIN="${R33_BACKEND_BIN:-$NODE}"
export R33_BACKEND_ARGS="${R33_BACKEND_ARGS:-[\"server/index.js\"]}"
export R33_BACKEND_CWD="${R33_BACKEND_CWD:-$WORKTREE}"
if [ -z "${R33_CLI_BIN:-}" ]; then
  CLAUDE_ON_PATH="$(command -v claude || true)"
  [ -n "$CLAUDE_ON_PATH" ] && export R33_CLI_BIN="$CLAUDE_ON_PATH"
fi

REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${PLUGIN_INSTALL_JUNIT:-}" ]; then
  REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$PLUGIN_INSTALL_JUNIT")
fi

exec "$NODE" --test --test-force-exit "${REPORTERS[@]}" "$@" "$SUITE_DIR/plugin-install.acceptance.test.mjs"
