#!/usr/bin/env bash
# r309-proxy-headers-timeout 验收套件：两路本地代理响应头超时放宽至 300s、环境变量覆写、清晰文案与相邻回归。
#   bash tests/acceptance/r309-proxy-headers-timeout/run.sh
#   bash tests/acceptance/r309-proxy-headers-timeout/run.sh --test-name-pattern=T1
# 全程动态分配临时端口（port=0），不碰 6677/8788/8789/8798/8799，不连外网。
set -u
SUITE="$(cd "$(dirname "$0")" && pwd)"
NODE="${NODE:-$(command -v node)}"
cd "$SUITE/../../.." || exit 1
exec env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy -u NODE_USE_ENV_PROXY \
  "$NODE" --test --test-concurrency=1 \
  --test-reporter=spec --test-reporter-destination=stdout \
  "$@" \
  "$SUITE/headers-timeout.test.mjs"
