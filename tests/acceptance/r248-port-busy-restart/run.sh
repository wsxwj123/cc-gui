#!/usr/bin/env bash
# r248 验收入口:node --test 跑本目录的 *.test.mjs,参数原样传给 node(例:bash run.sh --test-reporter=spec)。
# 各用例文件各用 7841-7849 里一个空闲端口(文件锁),并行度限 4;整套约 5~6 分钟。
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
files=("$here"/*.test.mjs)
exec node --test --test-concurrency=4 "$@" "${files[@]}"
