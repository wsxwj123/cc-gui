#!/usr/bin/env bash
# auth-probe 验收套件:Anthropic / OpenAI 两个本地转换代理在上游断开大请求时探测认证,
# 探测得 401 / 403 原样回传并加 x-should-retry:false,连不上回 502(T1–T12、O1–O11)。
#   bash tests/acceptance/auth-probe/run.sh
#   bash tests/acceptance/auth-probe/run.sh --test-name-pattern=T3    # 额外参数原样转给 node --test
# 用例自己起假上游与代理(端口由系统分配),家目录指到临时目录;这里先去掉代理环境变量,免得请求绕到本机代理。
# 输出:每条用例一行 + 末尾 tests / pass / fail 计数;有失败时退出码非 0。
# 设了 AUTH_PROBE_JUNIT=<文件路径> 时,同时把 junit 报告写到该文件。
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SUITE_DIR/../../.." || exit 1
NODE="${NODE:-$(command -v node)}"

REPORTERS=(--test-reporter=spec --test-reporter-destination=stdout)
if [ -n "${AUTH_PROBE_JUNIT:-}" ]; then
  REPORTERS+=(--test-reporter=junit "--test-reporter-destination=$AUTH_PROBE_JUNIT")
fi

exec env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
  "$NODE" --test --test-force-exit "${REPORTERS[@]}" "$@" \
  "$SUITE_DIR/anthropic-proxy.test.mjs" "$SUITE_DIR/openai-proxy.test.mjs"
