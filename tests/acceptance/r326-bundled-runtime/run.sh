#!/usr/bin/env bash
# r326-bundled-runtime 黑盒验收测试入口脚本（T01–T24）
#   bash tests/acceptance/r326-bundled-runtime/run.sh
#   bash tests/acceptance/r326-bundled-runtime/run.sh --test-name-pattern=T17
# 环境变量：
#   R326_JUNIT=<文件路径>  同时写入 junit 报告（建议放在 /private/var/tmp 或主仓 .devflow/）
#   NODE=<路径>            覆盖 node 可执行文件
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKTREE_ROOT="$(cd "$SUITE_DIR/../../.." && pwd)"
cd "$WORKTREE_ROOT" || exit 1
NODE="${NODE:-$(command -v node)}"

REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${R326_JUNIT:-}" ]; then
  REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$R326_JUNIT")
fi

exec env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy -u no_proxy -u NO_PROXY \
  "$NODE" --test --test-force-exit "${REPORTERS[@]}" "$@" \
  "$SUITE_DIR/prepare-cli.test.mjs" "$SUITE_DIR/runtime-api.test.mjs"
