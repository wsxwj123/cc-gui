#!/usr/bin/env bash
# port-in-use-exit 验收入口:node --test 跑本目录的 *.test.mjs,参数原样传给 node
# (例:bash run.sh --test-reporter=spec)。各文件串行,避免同时起多个后端。
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
files=("$here"/*.test.mjs)
exec node --test --test-concurrency=1 "$@" "${files[@]}"
